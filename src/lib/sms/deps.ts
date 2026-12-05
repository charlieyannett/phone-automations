import { addOptOut, isOptedOut, removeOptOut } from "@/lib/compliance/opt-outs";
import { logEvent, wasTextedSince } from "@/lib/events/log";
import { sendSms } from "@/lib/twilio/send-sms";

import type { MessagingDeps } from "./messaging";

/** Production wiring: Supabase for state, Twilio for texts. */
export const liveMessagingDeps: MessagingDeps = {
  isOptedOut,
  addOptOut,
  removeOptOut,
  wasTextedSince,
  sendSms,
  logEvent,
  now: () => new Date(),
};
