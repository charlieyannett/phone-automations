import { liveMissedCallDeps } from "@/lib/calls/deps";
import { buildMissedCallTwiml, buildTextConsentTwiml } from "@/lib/calls/forward";
import { handleCallOutcome } from "@/lib/calls/missed-call";
import { getClientByTwilioNumber } from "@/lib/clients/repository";
import { logEvent } from "@/lib/events/log";
import { hangupTwiml, twimlResponse } from "@/lib/twilio/twiml";
import { verifyTwilioWebhook } from "@/lib/twilio/webhook";

export const runtime = "nodejs";

/** <Dial action>: the owner's phone stopped ringing. Answered, or missed -> ask the caller to press 1 for a text. */
export async function POST(request: Request) {
  const verified = await verifyTwilioWebhook(request);
  if (!verified.ok) {
    return verified.response;
  }
  const { params } = verified.webhook;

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
      },
      liveMissedCallDeps,
    );

    if (result.outcome === "answered" || result.duplicate) {
      return twimlResponse(hangupTwiml());
    }
    // The caller is still on the line: offer a text, which needs their keypress.
    if (result.text === "ask_consent") {
      return twimlResponse(buildTextConsentTwiml(client));
    }
    return twimlResponse(buildMissedCallTwiml(client, false));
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
