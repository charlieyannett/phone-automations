import type { Conversation, ConversationDeps } from "./types";

/**
 * A handoff is recorded in two steps: the conversation becomes the owner's
 * with the assistant's summary but no `handed_off_at` ("summary pending"),
 * then `handed_off_at` is set once the owner has the summary. While it's
 * pending, the summary rides along with the next forward of the customer's
 * texts, and the stalled-conversation job re-sends it. So a summary that
 * Twilio failed to send, or a run that died halfway, is never lost.
 */
export function hasPendingSummary(conversation: Conversation | null): conversation is Conversation & { summary: string } {
  return Boolean(conversation && conversation.mode === "owner" && conversation.summary && !conversation.handed_off_at);
}

/**
 * The owner now has the summary: set handed_off_at, unless something else
 * already did (e.g. a forward that carried it). A compare-and-set against
 * the row as just read, tried twice in case of a concurrent write.
 */
export async function markSummaryDelivered(
  deps: Pick<ConversationDeps, "getConversation" | "claimConversation"> & { now(): Date },
  clientId: string,
  phone: string,
): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const current = await deps.getConversation(clientId, phone);
    if (!hasPendingSummary(current)) return;
    const done = await deps.claimConversation(
      { client_id: clientId, phone, mode: "owner", ai_turns: current.ai_turns, handed_off_at: deps.now() },
      current.updated_at_raw,
    );
    if (done) return;
  }
}
