import { getClientById } from "@/lib/clients/repository";
import { findPendingSummaries, findStalledConversations } from "@/lib/conversations/store";
import { handOffStalledConversations } from "@/lib/conversations/stalled";
import { liveMessagingDeps } from "@/lib/sms/deps";
import { getPublicBaseUrl } from "@/lib/twilio/webhook";

export const runtime = "nodejs";
// Up to 20 conversations, each with one Claude call.
export const maxDuration = 300;

/**
 * Vercel schedule "stalled-conversations" (vercel.json): every 10 minutes,
 * re-send summaries that never reached the owner, and hand conversations
 * the customer stopped replying to over to the owner.
 * Public route, so it only runs with Vercel's CRON_SECRET.
 */
export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) {
    return new Response("Unauthorized", { status: 401 });
  }

  const result = await handOffStalledConversations(
    { ...liveMessagingDeps, findStalledConversations, findPendingSummaries, getClient: getClientById },
    { smsStatusCallbackUrl: `${getPublicBaseUrl(request)}/api/twilio/sms/status` },
  );
  return Response.json(result);
}
