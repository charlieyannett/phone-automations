import type { Client } from "@/lib/clients/types";
import { formatPhoneForDisplay } from "@/lib/phone";
import { HISTORY_WINDOW_HOURS, type InboundDeps } from "@/lib/sms/assistant-flow";
import { hoursAgo, notifyOwner } from "@/lib/sms/messaging";

import { summarizeForOwner } from "./summary";
import type { Conversation } from "./types";

/** A conversation with the assistant and no texts for this long is handed to the owner. */
export const STALLED_AFTER_MINUTES = 30;

/** Conversations handled per run; the rest wait for the next run. */
export const STALLED_BATCH = 20;

export type StalledDeps = InboundDeps & {
  findStalledConversations(before: Date, limit: number): Promise<Conversation[]>;
  getClient(id: string): Promise<Client | null>;
};

export type StalledResult = { handedOff: number; skipped: number; failed: number };

/**
 * The customer stopped replying before the assistant handed off, so the
 * owner never got the details they gave. Send the owner a summary (nothing
 * goes to the customer) and hand the conversation over. The handoff is a
 * compare-and-set, so overlapping runs, or a text arriving meanwhile, can't
 * cause a second summary; if the summary can't be delivered the handoff is
 * undone so the next run tries again.
 */
export async function handOffStalledConversations(
  deps: StalledDeps,
  options: { smsStatusCallbackUrl?: string } = {},
): Promise<StalledResult> {
  const result: StalledResult = { handedOff: 0, skipped: 0, failed: 0 };
  const before = new Date(deps.now().getTime() - STALLED_AFTER_MINUTES * 60 * 1000);
  const stalled = await deps.findStalledConversations(before, STALLED_BATCH);

  for (const conversation of stalled) {
    try {
      const client = await deps.getClient(conversation.client_id);
      if (!client) {
        result.skipped += 1;
        continue;
      }

      const transcript = await deps.conversationHistory(client.id, conversation.phone, hoursAgo(deps, HISTORY_WINDOW_HOURS));
      // No Claude call if the owner has switched the assistant (or the client) off.
      const { summary, label } = await summarizeForOwner(
        { client, phone: conversation.phone, transcript, useClaude: client.active && client.ai_enabled },
        deps,
      );

      const claimed = await deps.claimConversation(
        {
          client_id: client.id,
          phone: conversation.phone,
          mode: "owner",
          ai_turns: conversation.ai_turns,
          summary,
          handed_off_at: deps.now(),
        },
        conversation.updated_at_raw,
      );
      if (!claimed) {
        result.skipped += 1;
        continue;
      }

      const sent = await notifyOwner(deps, {
        client,
        body: `⏸ ${label}: ${formatPhoneForDisplay(conversation.phone)} (stopped replying)\n${summary}\n\nReply here to text them, or CALL to ring them now.`,
        purpose: "lead_summary",
        statusCallback: options.smsStatusCallbackUrl,
        metadata: { customer_phone: conversation.phone, label, stalled: true, ai_turns: conversation.ai_turns },
      });
      if (sent && sent.status !== "sent") {
        // Undo the handoff so the next run retries the summary.
        await deps.saveConversation({
          client_id: client.id,
          phone: conversation.phone,
          mode: "ai",
          ai_turns: conversation.ai_turns,
          summary: null,
          handed_off_at: null,
        });
        result.failed += 1;
        continue;
      }
      result.handedOff += 1;
    } catch (error) {
      result.failed += 1;
      await deps.logEvent({
        client_id: conversation.client_id,
        type: "system.error",
        contact_phone: conversation.phone,
        body: error instanceof Error ? error.message : String(error),
        metadata: { stage: "stalled_handoff" },
      });
    }
  }
  return result;
}
