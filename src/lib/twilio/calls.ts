import { getTwilioClient } from "./client";

/**
 * Ask Twilio whether the forwarded (child) leg of a call was picked up.
 * Used only by the status-callback fallback, when the <Dial> action never
 * reported an outcome. Returns null when we can't tell.
 */
export async function wasForwardedLegAnswered(parentCallSid: string): Promise<boolean | null> {
  const client = getTwilioClient();
  if (!client) {
    return null;
  }

  const children = await client.calls.list({ parentCallSid, limit: 20 });
  return children.some((call) => call.status === "completed" || call.status === "in-progress");
}
