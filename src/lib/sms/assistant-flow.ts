import { MAX_AI_TURNS } from "@/lib/ai/assistant";
import type { Client } from "@/lib/clients/types";
import type { ConversationDeps } from "@/lib/conversations/types";
import { formatPhoneForDisplay } from "@/lib/phone";

import { hoursAgo, notifyOwner, sendAndLog, type MessagingDeps } from "./messaging";

/** A customer who's been quiet this long starts a fresh conversation with the assistant. */
export const CONVERSATION_RESET_DAYS = 7;

/** How far back the assistant reads the conversation. */
export const HISTORY_WINDOW_HOURS = 72;

export type InboundDeps = MessagingDeps & ConversationDeps;

export type AssistantOutcome = "replied" | "handed_off" | "not_used";

export type AssistantRequest = {
  client: Client;
  /** The customer, normalized. */
  from: string;
  body: string;
  messageSid: string;
  smsStatusCallbackUrl?: string;
};

/**
 * Let the AI assistant answer a customer's text, if it's on for this client
 * and the owner hasn't taken this customer over. Returns "not_used" when the
 * text should be forwarded to the owner as usual, including when Claude
 * fails, so a customer's text is never lost.
 *
 * The owner hears about every new conversation: a heads-up on the first
 * reply, and a summary at handoff (or straight away if it's urgent).
 */
export async function answerWithAssistant(req: AssistantRequest, deps: InboundDeps): Promise<AssistantOutcome> {
  const { client, from } = req;
  const text = req.body.trim();
  if (!client.active || !client.ai_enabled || !text) {
    return "not_used";
  }
  if (await deps.isOptedOut(client.id, from)) {
    return "not_used";
  }

  const existing = await deps.getConversation(client.id, from);
  const resetBefore = hoursAgo(deps, CONVERSATION_RESET_DAYS * 24);
  const fresh = !existing || existing.updated_at < resetBefore;
  if (!fresh && existing.mode === "owner") {
    return "not_used";
  }
  const aiTurns = fresh ? 0 : existing.ai_turns;

  const transcript = await deps.conversationHistory(client.id, from, hoursAgo(deps, HISTORY_WINDOW_HOURS));

  let decision;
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

  const turn = aiTurns + 1;
  const handoff = decision.action === "handoff" || decision.urgent || turn >= MAX_AI_TURNS;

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

  const shown = formatPhoneForDisplay(from);

  if (handoff) {
    const summary = decision.summary || `Texted: "${text.slice(0, 200)}"`;
    await notifyOwner(deps, {
      client,
      body: `${decision.urgent ? "🚨 URGENT " : "🔥 "}${decision.label}: ${shown}\n${summary}\n\nReply here to text them, or CALL to ring them now.`,
      purpose: "lead_summary",
      statusCallback: req.smsStatusCallbackUrl,
      metadata: { customer_phone: from, label: decision.label, urgent: decision.urgent, ai_turns: turn },
    });
    await deps.saveConversation({
      client_id: client.id,
      phone: from,
      mode: "owner",
      ai_turns: turn,
      summary,
      handed_off_at: deps.now(),
    });
    return "handed_off";
  }

  if (aiTurns === 0) {
    await notifyOwner(deps, {
      client,
      body: `New text from ${shown}:\n${text.slice(0, 300)}\n\nThe assistant is replying and will send you a summary. Reply here to take over.`,
      purpose: "customer_forward",
      statusCallback: req.smsStatusCallbackUrl,
      metadata: { customer_phone: from, in_reply_to: req.messageSid, assistant: true },
    });
  }
  await deps.saveConversation({
    client_id: client.id,
    phone: from,
    mode: "ai",
    ai_turns: turn,
    ...(fresh ? { summary: null, handed_off_at: null } : {}),
  });
  return "replied";
}
