import type { Client } from "@/lib/clients/types";
import { formatPhoneForDisplay } from "@/lib/phone";
import { HISTORY_WINDOW_HOURS, type InboundDeps } from "@/lib/sms/assistant-flow";
import { hoursAgo, notifyOwner } from "@/lib/sms/messaging";

import { hasPendingSummary, markSummaryDelivered } from "./pending";
import { summarizeForOwner } from "./summary";
import type { Conversation } from "./types";

/** A conversation with the assistant and no texts for this long is handed to the owner. */
export const STALLED_AFTER_MINUTES = 30;

/** Conversations handled per run; the rest wait for the next run. */
export const STALLED_BATCH = 20;

/** Stop starting new conversations after this long, well inside the route's 300-second limit. */
export const STALLED_TIME_BUDGET_MS = 200_000;

/** A pending summary is re-sent once its conversation has been untouched this long (the handoff that set it may still be sending). */
export const PENDING_SUMMARY_GRACE_MINUTES = 2;

export type StalledDeps = InboundDeps & {
  findStalledConversations(before: Date, limit: number): Promise<Conversation[]>;
  findPendingSummaries(before: Date, limit: number): Promise<Conversation[]>;
  getClient(id: string): Promise<Client | null>;
};

export type StalledResult = { handedOff: number; skipped: number; failed: number };

/**
 * Every run:
 * 1. Re-send summaries that never reached the owner (a handoff whose
 *    summary text failed, or a run that died halfway). See pending.ts.
 * 2. The customer stopped replying before the assistant handed off, so the
 *    owner never got the details they gave: send the owner a summary
 *    (nothing goes to the customer) and hand the conversation over. The
 *    handoff is a compare-and-set, so overlapping runs, or a text arriving
 *    meanwhile, can't cause a second summary. It's stored as pending first,
 *    so if the summary isn't delivered, step 1 of a later run re-sends it,
 *    and any forward of the customer's texts carries it meanwhile.
 */
export async function handOffStalledConversations(
  deps: StalledDeps,
  options: { smsStatusCallbackUrl?: string; timeBudgetMs?: number } = {},
): Promise<StalledResult> {
  const result: StalledResult = { handedOff: 0, skipped: 0, failed: 0 };
  const startedAt = deps.now().getTime();
  const budget = options.timeBudgetMs ?? STALLED_TIME_BUDGET_MS;
  const outOfTime = () => deps.now().getTime() - startedAt > budget;
  const logError = (conversation: Conversation, error: unknown, stage: string) =>
    deps.logEvent({
      client_id: conversation.client_id,
      type: "system.error",
      contact_phone: conversation.phone,
      body: error instanceof Error ? error.message : String(error),
      metadata: { stage },
    });

  const pending = await deps.findPendingSummaries(
    new Date(startedAt - PENDING_SUMMARY_GRACE_MINUTES * 60 * 1000),
    STALLED_BATCH,
  );
  for (const conversation of pending) {
    if (outOfTime()) break;
    try {
      const client = await deps.getClient(conversation.client_id);
      if (!client || !hasPendingSummary(conversation)) {
        result.skipped += 1;
        continue;
      }
      const urgent = conversation.summary.startsWith("URGENT");
      const sent = await notifyOwner(deps, {
        client,
        body: `${urgent ? "🚨" : "🔥"} Lead: ${formatPhoneForDisplay(conversation.phone)}\n${conversation.summary}\n\nReply here to text them, or CALL to ring them now.`,
        purpose: "lead_summary",
        statusCallback: options.smsStatusCallbackUrl,
        metadata: { customer_phone: conversation.phone, resent: true, ai_turns: conversation.ai_turns },
      });
      if (sent?.status !== "sent") {
        result.failed += 1;
        continue;
      }
      await markSummaryDelivered(deps, client.id, conversation.phone);
      result.handedOff += 1;
    } catch (error) {
      result.failed += 1;
      await logError(conversation, error, "pending_summary");
    }
  }

  const before = new Date(startedAt - STALLED_AFTER_MINUTES * 60 * 1000);
  const stalled = await deps.findStalledConversations(before, STALLED_BATCH);
  for (const conversation of stalled) {
    if (outOfTime()) {
      // The rest are still mode "ai" and stalled: the next run picks them up.
      break;
    }
    try {
      const client = await deps.getClient(conversation.client_id);
      if (!client) {
        result.skipped += 1;
        continue;
      }

      const transcript = await deps.conversationHistory(client.id, conversation.phone, hoursAgo(deps, HISTORY_WINDOW_HOURS));
      const newestText = transcript.filter((line) => line.from === "customer" && line.sid).at(-1)?.sid;
      // No Claude call if the owner has switched the assistant (or the client) off.
      const { summary, label } = await summarizeForOwner(
        { client, phone: conversation.phone, transcript, useClaude: client.active && client.ai_enabled },
        deps,
      );

      // The customer texted while the summary was being written: they're
      // active again, and that text's own turn handles the conversation.
      if (newestText && (await deps.newerInboundExists(client.id, conversation.phone, newestText))) {
        result.skipped += 1;
        continue;
      }

      const claimed = await deps.claimConversation(
        {
          client_id: client.id,
          phone: conversation.phone,
          mode: "owner",
          ai_turns: conversation.ai_turns,
          summary,
          handed_off_at: null,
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
        metadata: {
          customer_phone: conversation.phone,
          label,
          stalled: true,
          ai_turns: conversation.ai_turns,
          // The summary covers this text and everything before it.
          ...(newestText ? { in_reply_to: newestText } : {}),
        },
      });
      if (sent?.status !== "sent") {
        // Stays pending: a later run re-sends it.
        result.failed += 1;
        continue;
      }
      await markSummaryDelivered(deps, client.id, conversation.phone);
      result.handedOff += 1;
    } catch (error) {
      result.failed += 1;
      await logError(conversation, error, "stalled_handoff");
    }
  }
  return result;
}
