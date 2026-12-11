import { MAX_AI_TURNS, type AssistantDecision } from "@/lib/ai/assistant";
import type { Client } from "@/lib/clients/types";
import type { Conversation, ConversationDeps } from "@/lib/conversations/types";
import { formatPhoneForDisplay } from "@/lib/phone";

import { hoursAgo, notifyOwner, sendAndLog, type MessagingDeps } from "./messaging";

/** A customer with no texts either way for this long starts a fresh conversation with the assistant. */
export const CONVERSATION_RESET_DAYS = 7;

/** How far back the assistant reads: the whole current conversation. */
export const HISTORY_WINDOW_HOURS = CONVERSATION_RESET_DAYS * 24;

export type InboundDeps = MessagingDeps & ConversationDeps;

/**
 * - replied / handed_off: the assistant answered.
 * - superseded: a newer text from the same customer will be answered instead
 *   (its conversation includes this one), so nothing more to do here.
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

function isFresh(existing: Conversation | null, deps: InboundDeps): boolean {
  return !existing || existing.updated_at < hoursAgo(deps, CONVERSATION_RESET_DAYS * 24);
}

/**
 * Let the AI assistant answer a customer's text, if it's on for this client
 * and this customer. Returns "not_used" when the text should be forwarded to
 * the owner, including whenever Claude fails, so a customer's text is never
 * lost. Throws only before anything was sent (the caller then forwards).
 *
 * The owner hears about every conversation: a heads-up on the first reply,
 * then a summary at handoff (or straight away if it's urgent). Conversations
 * that go quiet before handoff are summarized by the stalled-conversation job.
 */
export async function answerWithAssistant(req: AssistantRequest, deps: InboundDeps): Promise<AssistantOutcome> {
  const { client, from } = req;
  const text = req.body.trim();
  if (!client.active || !client.ai_enabled) {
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
    // The owner is handling them: keep the conversation "active" so the
    // 7-day reset counts from their last text, not from the handoff.
    await deps.saveConversation({ client_id: client.id, phone: from, mode: "owner", ai_turns: existing.ai_turns });
    return "not_used";
  }

  if ((req.mediaCount ?? 0) > 0 || !text) {
    // Photos need a person: forward it and let the owner take over.
    await deps.saveConversation({
      client_id: client.id,
      phone: from,
      mode: "owner",
      ai_turns: fresh ? 0 : (existing?.ai_turns ?? 0),
    });
    return "not_used";
  }

  const aiTurns = fresh || !existing ? 0 : existing.ai_turns;
  const transcript = await deps.conversationHistory(client.id, from, hoursAgo(deps, HISTORY_WINDOW_HOURS));

  let decision: AssistantDecision;
  try {
    decision = await deps.askAssistant({ client, transcript, aiTurns });
  } catch (error) {
    await deps.logEvent({
      client_id: client.id,
      type: "system.error",
      contact_phone: from,
      twilio_sid: req.messageSid,
      body: error instanceof Error ? error.message : String(error),
      metadata: { stage: "assistant" },
    });
    return "not_used";
  }

  // Claude takes a few seconds: check nothing changed meanwhile.
  if (await deps.newerInboundExists(client.id, from, req.messageSid)) {
    // The customer texted again; that text's turn sees both and answers once.
    return "superseded";
  }
  if (await deps.isOptedOut(client.id, from)) {
    return "not_used";
  }

  const turn = aiTurns + 1;
  const handoff = decision.action === "handoff" || decision.urgent || turn >= MAX_AI_TURNS;
  const summary = handoff ? decision.summary || `Texted: "${text.slice(0, 200)}"` : null;

  // Claim the turn before sending: fails if the owner took over, or another
  // text was answered, while Claude was thinking.
  const claimed = await deps.claimConversation(
    {
      client_id: client.id,
      phone: from,
      mode: handoff ? "owner" : "ai",
      ai_turns: turn,
      ...(handoff ? { summary, handed_off_at: deps.now() } : fresh ? { summary: null, handed_off_at: null } : {}),
    },
    existing?.updated_at_raw ?? null,
  );
  if (!claimed) {
    const now = await deps.getConversation(client.id, from);
    return now?.mode === "ai" ? "superseded" : "not_used";
  }

  const sent = await sendAndLog(deps, {
    client,
    to: from,
    body: decision.message,
    purpose: "ai_reply",
    statusCallback: req.smsStatusCallbackUrl,
    metadata: { in_reply_to: req.messageSid, ai_turn: turn, action: handoff ? "handoff" : "reply" },
  });
  if (sent.status !== "sent") {
    // Couldn't reach the customer: let the owner see their text instead.
    return "not_used";
  }

  // The reply is out. From here on, never throw: a retry or a forward would
  // duplicate texts the customer and owner already have.
  try {
    const shown = formatPhoneForDisplay(from);
    if (handoff) {
      await notifyOwner(deps, {
        client,
        body: `${decision.urgent ? "🚨 URGENT " : "🔥 "}${decision.label}: ${shown}\n${summary}\n\nReply here to text them, or CALL to ring them now.`,
        purpose: "lead_summary",
        statusCallback: req.smsStatusCallbackUrl,
        metadata: { customer_phone: from, label: decision.label, urgent: decision.urgent, ai_turns: turn },
      });
    } else if (aiTurns === 0) {
      await notifyOwner(deps, {
        client,
        body: `New text from ${shown}:\n${text.slice(0, 300)}\n\nThe assistant is replying and will send you a summary. Reply here to take over.`,
        purpose: "customer_forward",
        statusCallback: req.smsStatusCallbackUrl,
        metadata: { customer_phone: from, in_reply_to: req.messageSid, assistant: true },
      });
    }
  } catch (error) {
    await deps.logEvent({
      client_id: client.id,
      type: "system.error",
      contact_phone: from,
      twilio_sid: req.messageSid,
      body: error instanceof Error ? error.message : String(error),
      metadata: { stage: "assistant_notify" },
    });
  }
  return handoff ? "handed_off" : "replied";
}
