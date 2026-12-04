import type { Client } from "@/lib/clients/types";
import { isTextablePhone, normalizePhone } from "@/lib/phone";
import { getTemplate, renderTemplate } from "@/lib/templates";
import { VoiceResponse, type VoiceResponseType } from "@/lib/twilio/twiml";

export const DIAL_ACTION_PATH = "/api/twilio/voice/dial-status";
export const SCREEN_PATH = "/api/twilio/voice/screen";
export const SCREEN_RESULT_PATH = "/api/twilio/voice/screen-result";

function withQuery(path: string, query: Record<string, string>) {
  return `${path}?${new URLSearchParams(query).toString()}`;
}

/**
 * TwiML for an inbound call: ring the owner's cell for the client's timeout.
 * When the dial ends, Twilio posts the result to the dial-status route,
 * which decides answered vs missed. URLs are relative; Twilio resolves them
 * against the URL it just requested.
 */
export function buildForwardTwiml(client: Client, call: { callSid: string; from: string | null }): VoiceResponseType {
  const response = new VoiceResponse();

  // Show the real caller on the owner's phone when we have a real number,
  // so they recognize customers and can call back directly.
  const callerId = isTextablePhone(call.from) ? normalizePhone(call.from) ?? undefined : undefined;

  const dial = response.dial({
    timeout: client.ring_timeout_seconds,
    action: DIAL_ACTION_PATH,
    method: "POST",
    answerOnBridge: true,
    ...(callerId ? { callerId } : {}),
  });

  if (client.screen_calls) {
    dial.number(
      { url: withQuery(SCREEN_PATH, { clientId: client.id, parentCallSid: call.callSid }), method: "POST" },
      client.owner_cell,
    );
  } else {
    dial.number(client.owner_cell);
  }

  return response;
}

/** Whisper played to the owner on a screened call: press 1 or it counts as missed. */
export function buildScreenTwiml(client: Client, parentCallSid: string): VoiceResponseType {
  const response = new VoiceResponse();
  const gather = response.gather({
    numDigits: 1,
    timeout: 6,
    action: withQuery(SCREEN_RESULT_PATH, { clientId: client.id, parentCallSid }),
    method: "POST",
  });
  gather.say(renderTemplate(getTemplate(client, "screen_prompt"), { business_name: client.business_name }));
  // No key pressed (e.g. carrier voicemail picked up): drop the owner leg.
  response.hangup();
  return response;
}

/** What a caller still on the line hears after the ring timeout. */
export function buildMissedCallTwiml(client: Client, textSent: boolean): VoiceResponseType {
  const response = new VoiceResponse();
  const key = textSent ? "missed_call_voice" : "missed_call_voice_no_text";
  response.say(renderTemplate(getTemplate(client, key), { business_name: client.business_name }));
  response.hangup();
  return response;
}
