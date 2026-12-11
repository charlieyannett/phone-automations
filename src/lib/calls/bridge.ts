import type { Client } from "@/lib/clients/types";
import { VoiceResponse, type VoiceResponseType } from "@/lib/twilio/twiml";

/** Twilio fetches this when the owner answers a CALL-command call. */
export const BRIDGE_PATH = "/api/twilio/voice/bridge";

/** Seconds the owner has to press 1 before the call is dropped. */
export const BRIDGE_CONFIRM_TIMEOUT_SECONDS = 8;

function bridgeQuery(clientId: string, to: string): string {
  return new URLSearchParams({ clientId, to }).toString();
}

export function bridgeUrl(baseUrl: string, clientId: string, to: string): string {
  return `${baseUrl}${BRIDGE_PATH}?${bridgeQuery(clientId, to)}`;
}

/** +19125551234 -> "9 1 2, 5 5 5, 1 2 3 4" so the voice reads it digit by digit. */
export function spokenNumber(e164: string): string {
  const match = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(e164);
  const groups = match ? match.slice(1) : [e164.replace(/\D/g, "")];
  return groups.map((group) => group.split("").join(" ")).join(", ");
}

/**
 * The owner picked up. Ask them to press 1 first, so their voicemail can
 * never be connected to the customer (voicemail can't press 1).
 */
export function buildBridgePromptTwiml(clientId: string, to: string): VoiceResponseType {
  const response = new VoiceResponse();
  const gather = response.gather({
    numDigits: 1,
    timeout: BRIDGE_CONFIRM_TIMEOUT_SECONDS,
    action: `${BRIDGE_PATH}?${bridgeQuery(clientId, to)}`,
    method: "POST",
  });
  gather.say(`Press 1 to call ${spokenNumber(to)}.`);
  response.say("No problem. Goodbye.");
  response.hangup();
  return response;
}

/** Owner pressed 1: ring the customer, showing the business number. */
export function buildBridgeDialTwiml(client: Client, to: string): VoiceResponseType {
  const response = new VoiceResponse();
  response.say("Connecting you now.");
  const dial = response.dial({ callerId: client.twilio_number, answerOnBridge: true, timeout: 30 });
  dial.number(to);
  return response;
}
