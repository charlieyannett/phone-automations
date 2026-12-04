import { after } from "next/server";

import { buildForwardTwiml } from "@/lib/calls/forward";
import { getClientByTwilioNumber } from "@/lib/clients/repository";
import { logEvent } from "@/lib/events/log";
import { normalizePhone } from "@/lib/phone";
import { VoiceResponse, twimlResponse } from "@/lib/twilio/twiml";
import { verifyTwilioWebhook } from "@/lib/twilio/webhook";

export const runtime = "nodejs";

/** Twilio number -> "A call comes in". Forwards the call to the owner's cell. */
export async function POST(request: Request) {
  const verified = await verifyTwilioWebhook(request);
  if (!verified.ok) {
    return verified.response;
  }
  const { params } = verified.webhook;

  // If this lookup throws, the 500 makes Twilio use the number's
  // "Primary handler fails" fallback (see README), which still rings the owner.
  const client = await getClientByTwilioNumber(params.To ?? "");

  if (!client) {
    console.warn(`Inbound call to unassigned number ${params.To}`);
    const response = new VoiceResponse();
    response.say("Sorry, this number is not in service.");
    response.hangup();
    return twimlResponse(response);
  }

  after(() =>
    logEvent({
      client_id: client.id,
      type: "call.inbound",
      contact_phone: normalizePhone(params.From),
      twilio_sid: params.CallSid,
      status: params.CallStatus ?? null,
      metadata: {
        from_raw: params.From ?? null,
        caller_name: params.CallerName ?? null,
        from_city: params.FromCity ?? null,
        from_state: params.FromState ?? null,
        client_active: client.active,
      },
    }),
  );

  return twimlResponse(buildForwardTwiml(client, { callSid: params.CallSid ?? "", from: params.From ?? null }));
}
