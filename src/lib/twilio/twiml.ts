import twilio from "twilio";

export const VoiceResponse = twilio.twiml.VoiceResponse;
export type VoiceResponseType = InstanceType<typeof VoiceResponse>;

export function twimlResponse(twiml: { toString(): string }) {
  return new Response(twiml.toString(), {
    status: 200,
    headers: { "Content-Type": "text/xml; charset=utf-8" },
  });
}

export function hangupTwiml() {
  const response = new VoiceResponse();
  response.hangup();
  return response;
}

/** Empty messaging TwiML: we send replies through the REST API so every one is logged. */
export function emptyMessagingTwiml() {
  return new twilio.twiml.MessagingResponse();
}
