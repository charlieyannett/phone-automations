import { liveMissedCallDeps } from "@/lib/calls/deps";
import { buildMissedCallTwiml } from "@/lib/calls/forward";
import { handleCallOutcome } from "@/lib/calls/missed-call";
import { getClientByTwilioNumber } from "@/lib/clients/repository";
import { logEvent } from "@/lib/events/log";
import { hangupTwiml, twimlResponse } from "@/lib/twilio/twiml";
import { verifyTwilioWebhook } from "@/lib/twilio/webhook";

export const runtime = "nodejs";

/** <Dial action>: the owner's phone stopped ringing. Answered, or missed -> text back. */
export async function POST(request: Request) {
  const verified = await verifyTwilioWebhook(request);
  if (!verified.ok) {
    return verified.response;
  }
  const { params, baseUrl } = verified.webhook;

  const client = await getClientByTwilioNumber(params.To ?? "");
  if (!client || !params.CallSid) {
    return twimlResponse(hangupTwiml());
  }

  try {
    const result = await handleCallOutcome(
      {
        client,
        callSid: params.CallSid,
        callerRaw: params.From ?? null,
        source: "dial_action",
        dialCallStatus: params.DialCallStatus ?? null,
        dialCallDuration: params.DialCallDuration ?? null,
        smsStatusCallbackUrl: `${baseUrl}/api/twilio/sms/status`,
      },
      liveMissedCallDeps,
    );

    if (result.outcome === "answered" || result.duplicate) {
      return twimlResponse(hangupTwiml());
    }
    // If the caller is still on the line (ring timeout), tell them what happens next.
    return twimlResponse(buildMissedCallTwiml(client, result.text === "sent"));
  } catch (error) {
    console.error("Missed-call handling failed:", error);
    await logEvent({
      client_id: client.id,
      type: "system.error",
      twilio_sid: params.CallSid,
      body: error instanceof Error ? error.message : String(error),
      metadata: { stage: "dial_status" },
    });
    return twimlResponse(buildMissedCallTwiml(client, false));
  }
}
