import { liveMissedCallDeps } from "@/lib/calls/deps";
import { buildMissedCallTwiml } from "@/lib/calls/forward";
import { handleTextConsent } from "@/lib/calls/missed-call";
import { getClientByTwilioNumber } from "@/lib/clients/repository";
import { logEvent } from "@/lib/events/log";
import { hangupTwiml, twimlResponse } from "@/lib/twilio/twiml";
import { verifyTwilioWebhook } from "@/lib/twilio/webhook";

export const runtime = "nodejs";

/** <Gather action> from the missed-call prompt. "1" -> text the caller; anything else -> goodbye. */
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
    const result = await handleTextConsent(
      {
        client,
        callSid: params.CallSid,
        callerRaw: params.From ?? null,
        digits: params.Digits ?? null,
        smsStatusCallbackUrl: `${baseUrl}/api/twilio/sms/status`,
      },
      liveMissedCallDeps,
    );
    return twimlResponse(buildMissedCallTwiml(client, result.text === "sent"));
  } catch (error) {
    console.error("Text consent handling failed:", error);
    await logEvent({
      client_id: client.id,
      type: "system.error",
      twilio_sid: params.CallSid,
      body: error instanceof Error ? error.message : String(error),
      metadata: { stage: "text_consent" },
    });
    return twimlResponse(buildMissedCallTwiml(client, false));
  }
}
