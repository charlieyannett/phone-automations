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

/**
 * Place an outbound call. Twilio fetches TwiML from `url` (POST, signed)
 * once the callee answers. Used by the owner's CALL command.
 */
export async function startCall(input: {
  to: string;
  from: string;
  url: string;
}): Promise<{ ok: true; sid: string } | { ok: false; error: string }> {
  const client = getTwilioClient();
  if (!client) {
    return { ok: false, error: "Twilio is not configured" };
  }
  try {
    const call = await client.calls.create({ to: input.to, from: input.from, url: input.url, method: "POST", timeout: 25 });
    return { ok: true, sid: call.sid };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
