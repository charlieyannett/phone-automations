import { isOptedOut } from "@/lib/compliance/opt-outs";
import { hasEvent, insertEventOnce, logEvent, wasTextedSince } from "@/lib/events/log";
import { sendSms } from "@/lib/twilio/send-sms";

import type { MissedCallDeps } from "./missed-call";

/** Production wiring: Supabase for state, Twilio for texts. */
export const liveMissedCallDeps: MissedCallDeps = {
  hasOwnerAccepted: (clientId, callSid) => hasEvent(clientId, "call.owner_accepted", callSid),
  recordCallOutcome: insertEventOnce,
  isOptedOut,
  wasTextedSince,
  sendSms,
  logEvent,
  now: () => new Date(),
};
