import { insertEventOnce } from "@/lib/events/log";
import { hangupTwiml, twimlResponse, VoiceResponse } from "@/lib/twilio/twiml";
import { verifyTwilioWebhook } from "@/lib/twilio/webhook";
import { isUuid } from "@/lib/validation";

export const runtime = "nodejs";

/** <Gather action> from the screening prompt. "1" connects; anything else drops the owner leg. */
export async function POST(request: Request) {
  const verified = await verifyTwilioWebhook(request);
  if (!verified.ok) {
    return verified.response;
  }
  const { params } = verified.webhook;

  const query = new URL(request.url).searchParams;
  const clientId = query.get("clientId") ?? "";
  const parentCallSid = query.get("parentCallSid") ?? "";

  if (!isUuid(clientId) || !parentCallSid || params.Digits !== "1") {
    return twimlResponse(hangupTwiml());
  }

  // Must be stored before we connect: the outcome check reads it.
  await insertEventOnce({
    client_id: clientId,
    type: "call.owner_accepted",
    twilio_sid: parentCallSid,
    metadata: { owner_leg_sid: params.CallSid ?? null },
  });

  // Empty TwiML ends the whisper and bridges the owner to the caller.
  return twimlResponse(new VoiceResponse());
}
