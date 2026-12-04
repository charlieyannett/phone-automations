import twilio from "twilio";

import { getTwilioConfig } from "@/lib/env";

let cached: { key: string; client: twilio.Twilio } | null = null;

/** Shared REST client, or null when TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN are missing. */
export function getTwilioClient(): twilio.Twilio | null {
  const config = getTwilioConfig();
  if (!config) {
    return null;
  }

  const key = `${config.accountSid}:${config.authToken}`;
  if (cached?.key !== key) {
    cached = { key, client: twilio(config.accountSid, config.authToken) };
  }
  return cached.client;
}
