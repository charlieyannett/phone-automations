import twilio from "twilio";

import { getTwilioConfig } from "@/lib/env";

/**
 * Twilio REST requests (sending a text, looking up a call) give up after
 * this long instead of the SDK's 30 s default, so a webhook can still
 * answer Twilio within its 15 s limit.
 */
export const TWILIO_REQUEST_TIMEOUT_MS = 8_000;

let cached: { key: string; client: twilio.Twilio } | null = null;

/** Shared REST client, or null when TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN are missing. */
export function getTwilioClient(): twilio.Twilio | null {
  const config = getTwilioConfig();
  if (!config) {
    return null;
  }

  const key = `${config.accountSid}:${config.authToken}`;
  if (cached?.key !== key) {
    cached = { key, client: twilio(config.accountSid, config.authToken, { timeout: TWILIO_REQUEST_TIMEOUT_MS }) };
  }
  return cached.client;
}
