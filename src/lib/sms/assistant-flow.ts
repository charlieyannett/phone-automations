import { forAssistant, MAX_AI_TURNS, type AssistantDecision } from "@/lib/ai/assistant";
import type { Client } from "@/lib/clients/types";
import { markSummaryDelivered } from "@/lib/conversations/pending";
import { summarizeForOwner } from "@/lib/conversations/summary";
import type { Conversation, ConversationDeps } from "@/lib/conversations/types";
import { formatPhoneForDisplay } from "@/lib/phone";

import { hoursAgo, notifyOwner, sendAndLog, type MessagingDeps } from "./messaging";

/** A customer with no texts either way for this long starts a fresh conversation with the assistant. */
export const CONVERSATION_RESET_DAYS = 7;

/** How far back the assistant reads: the whole current conversation. */
export const HISTORY_WINDOW_HOURS = CONVERSATION_RESET_DAYS * 24;

export type InboundDeps = MessagingDeps & ConversationDeps;

/**
 * - replied / handed_off: the assistant answered (or summarized for the owner).
 * - superseded: the customer has texted again since; that newer text is
 *   either answered by the assistant (which reads this one too) or forwarded
 *   together with this one, so nothing more to do here.
 * - not_used: forward the text to the owner as usual.
 */
export type AssistantOutcome = "replied" | "handed_off" | "superseded" | "not_used";

export type AssistantRequest = {
  client: Client;
  /** The customer, normalized. */
  from: string;
  body: string;
  messageSid: string;
  mediaCount?: number;
  smsStatusCallbackUrl?: string;
};

/** No conversation yet, or none in the last CONVERSATION_RESET_DAYS: the assistant starts over. */
export function isFresh(existing: Conversation | null, deps: InboundDeps): boolean {
  return !existing || existing.updated_at < hoursAgo(deps, CONVERSATION_RESET_DAYS * 24);
}

/**
 * Let the AI assistant answer a customer's text, if it's on for this client
 * and this customer. Returns "not_used" when the text should be forwarded to
 * the owner (the forward also carries any earlier unseen texts), including
 * whenever Claude fails, so a customer's text is never lost. Throws only
 * before anything was sent (the caller then forwards).
 *
 * The owner hears about every conversation: a heads-up on the first reply,
 * then a summary at handoff, when a photo arrives, or when the customer goes
 * quiet (the stalled-conversation job).
 */
export async function answerWithAssistant(req: AssistantRequest, deps: InboundDeps): Promise<AssistantOutcome> {
  const { client, from } = req;
  const text = req.body.trim();
  const media = req.mediaCount ?? 0;
  if (!client.active || !client.ai_enabled || (!text && media === 0)) {
    return "not_used";
  }
  if (await deps.isOptedOut(client.id, from)) {
    return "not_used";
  }

  const existing = await deps.getConversation(client.id, from);
  if (existing?.mode === "off") {
    return "not_used";
  }
  const fresh = isFresh(existing, deps);
  if (existing && !fresh && existing.mode === "owner") {
    return "not_used";
  }

  if (media > 0) {
    // Photos need a person. Mid-conversation, hand over with a summary of
    // what the assistant gathered; otherwise just forward it.
    if (existing && !fresh && existing.mode === "ai" && existing.ai_turns > 0) {
      return handOffForPhoto(req, existing, deps);
    }
    return "not_used";
  }

  const aiTurns = fresh || !existing ? 0 : existing.ai_turns;
  const transcript = await deps.conversationHistory(client.id, from, hoursAgo(deps, HISTORY_WINDOW_HOURS));

  let decision: AssistantDecision;
  try {
    decision = await deps.askAssistant({ client, transcript: forAssistant(transcript), aiTurns });
  } catch (error) {
    await deps.logEvent({
      client_id: client.id,
      type: "system.error",
      contact_phone: from,
      twilio_sid: req.messageSid,
      body: error instanceof Error ? error.message : String(error),
      metadata: { stage: "assistant" },
    });
    return supersededOr("not_used", req, deps);
  }

  // Claude takes a few seconds: check nothing changed meanwhile.
  if (await deps.isOptedOut(client.id, from)) {
    return "not_used";
  }
  if (await deps.newerInboundExists(client.id, from, req.messageSid)) {
    // The newer text's turn covers this one: the assistant reads both, a
    // handoff summary includes both, and a forward carries this one along.
    return "superseded";
  }
  const now = await deps.getConversation(client.id, from);
  if (now && now.updated_at_raw !== existing?.updated_at_raw && now.mode !== "ai") {
    // The owner took over (or switched the assistant off): they get this text.
    return "not_used";
  }

  const turn = aiTurns + 1;
  const handoff = decision.action === "handoff" || decision.urgent || turn >= MAX_AI_TURNS;
  const summary = handoff ? decision.summary || `Texted: "${text.slice(0, 200)}"` : null;

  // Claim the turn before sending: fails if anything changed the conversation
  // since it was read. Then the owner gets the text instead of a stale reply.
  // A handoff is stored with its summary pending until the owner has it.
  const claimed = await deps.claimConversation(
    {
      client_id: client.id,
      phone: from,
      mode: handoff ? "owner" : "ai",
      ai_turns: turn,
      ...(handoff
        ? { summary: decision.urgent ? `URGENT: ${summary}` : summary, handed_off_at: null }
        : fresh
          ? { summary: null, handed_off_at: null }
          : {}),
    },
    existing?.updated_at_raw ?? null,
  );
  if (!claimed) {
    // e.g. a newer text's turn claimed first: it covers this one.
    return supersededOr("not_used", req, deps);
  }

  const sent = await sendAndLog(deps, {
    client,
    to: from,
    body: decision.message,
    purpose: "ai_reply",
    statusCallback: req.smsStatusCallbackUrl,
    metadata: { in_reply_to: req.messageSid, ai_turn: turn, action: handoff ? "handoff" : "reply" },
  });
  if (sent.status !== "sent" && !handoff) {
    // Couldn't reach the customer: let the owner see their text instead.
    return "not_used";
  }

  // From here on, never throw: a retry or a forward would duplicate texts.
  const shown = formatPhoneForDisplay(from);
  await notifySafely(req, deps, async () => {
    if (handoff) {
      // Sent even if the closing text to the customer failed: the owner must get the details.
      const delivered = await sendSummary(req, deps, {
        body: `${decision.urgent ? "🚨 URGENT " : "🔥 "}${decision.label}: ${shown}\n${summary}\n\nReply here to text them, or CALL to ring them now.`,
        metadata: { label: decision.label, urgent: decision.urgent, ai_turns: turn },
      });
      // Otherwise it stays pending: the next forward carries it, and the stalled job re-sends it.
      if (delivered) await markSummaryDelivered(deps, client.id, from);
    } else if (aiTurns === 0) {
      await notifyOwner(deps, {
        client,
        body: `New text from ${shown}:\n${text.slice(0, 300)}\n\nThe assistant is replying and will send you a summary. Reply here to take over.`,
        purpose: "customer_forward",
        statusCallback: req.smsStatusCallbackUrl,
        metadata: { customer_phone: from, in_reply_to: req.messageSid, assistant: true },
      });
    }
  });
  return handoff ? "handed_off" : "replied";
}

/** A photo arrived mid-conversation: summarize what the assistant gathered and hand it to the owner. */
async function handOffForPhoto(req: AssistantRequest, existing: Conversation, deps: InboundDeps): Promise<AssistantOutcome> {
  const { client, from } = req;
  const transcript = await deps.conversationHistory(client.id, from, hoursAgo(deps, HISTORY_WINDOW_HOURS));
  const { summary, label } = await summarizeForOwner({ client, phone: from, transcript, useClaude: true }, deps);

  const claimed = await deps.claimConversation(
    { client_id: client.id, phone: from, mode: "owner", ai_turns: existing.ai_turns, summary, handed_off_at: null },
    existing.updated_at_raw,
  );
  if (!claimed) {
    return supersededOr("not_used", req, deps);
  }

  const media = req.mediaCount ?? 0;
  const photos = media === 1 ? "a photo" : `${media} photos`;
  const caption = req.body.trim() ? ` with: "${req.body.trim().slice(0, 200)}"` : "";
  let delivered = false;
  await notifySafely(req, deps, async () => {
    delivered = await sendSummary(req, deps, {
      body: `📷 ${label}: ${formatPhoneForDisplay(from)} sent ${photos}${caption}\n${summary}\n\nReply here to text them, or CALL to ring them now.`,
      metadata: { label, photo: true, ai_turns: existing.ai_turns },
    });
    if (delivered) await markSummaryDelivered(deps, client.id, from);
  });
  // If the owner couldn't be told, forward the text the usual way: the
  // forward carries the pending summary.
  return delivered ? "handed_off" : "not_used";
}

/**
 * This text can't be answered here. If the customer has texted again since,
 * that newer text's turn covers this one (the assistant reads both, a
 * summary includes both, a forward carries this one), so don't forward it
 * on its own as well.
 */
async function supersededOr(
  fallback: AssistantOutcome,
  req: AssistantRequest,
  deps: InboundDeps,
): Promise<AssistantOutcome> {
  return (await deps.newerInboundExists(req.client.id, req.from, req.messageSid)) ? "superseded" : fallback;
}

/**
 * Send the owner a handoff summary, trying once more if Twilio fails (the
 * conversation is already theirs, so nothing else will send it). An owner
 * who can't be texted at all isn't retried. Logs when it never got through.
 */
async function sendSummary(
  req: AssistantRequest,
  deps: InboundDeps,
  input: { body: string; metadata: Record<string, unknown> },
): Promise<boolean> {
  const send = () =>
    notifyOwner(deps, {
      client: req.client,
      body: input.body,
      purpose: "lead_summary",
      statusCallback: req.smsStatusCallbackUrl,
      // in_reply_to: this summary covers that text and everything before it.
      metadata: { customer_phone: req.from, in_reply_to: req.messageSid, ...input.metadata },
    });
  let result = await send();
  if (result && result.status !== "sent") {
    result = await send();
  }
  if (result?.status === "sent") {
    return true;
  }
  await deps.logEvent({
    client_id: req.client.id,
    type: "system.error",
    contact_phone: req.from,
    twilio_sid: req.messageSid,
    body: result ? `Owner summary not delivered: ${result.error}` : "Owner can't be texted",
    metadata: { stage: "owner_summary_undelivered" },
  });
  return false;
}

async function notifySafely(req: AssistantRequest, deps: InboundDeps, run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (error) {
    await deps.logEvent({
      client_id: req.client.id,
      type: "system.error",
      contact_phone: req.from,
      twilio_sid: req.messageSid,
      body: error instanceof Error ? error.message : String(error),
      metadata: { stage: "assistant_notify" },
    });
  }
}
