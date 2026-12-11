import { addOptOut, isOptedOut, removeOptOut } from "@/lib/compliance/opt-outs";
import { logEvent, recentThreads, wasTextedSince } from "@/lib/events/log";
import { sendSms } from "@/lib/twilio/send-sms";

import type { MessagingDeps } from "./messaging";

/** Production wiring: Supabase for state, Twilio for texts. */
export const liveMessagingDeps: MessagingDeps = {
  isOptedOut,
  addOptOut,
  removeOptOut,
  wasTextedSince,
  recentThreads,
  sendSms,
  logEvent,
  now: () => new Date(),
};
