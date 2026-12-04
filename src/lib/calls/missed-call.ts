import type { Client } from "@/lib/clients/types";
import type { NewEvent, SmsPurpose } from "@/lib/events/types";
import { normalizePhone } from "@/lib/phone";
import { getTemplate, renderTemplate, withOptOutFooter } from "@/lib/templates";
import type { SendSmsInput, SendSmsResult } from "@/lib/twilio/send-sms";

import { decideCallOutcome, getStaticTextBackBlocker, type CallOutcome, type TextBackBlocker } from "./outcome";

/** Don't text the same caller about missed calls more than once in this window. */
export const MISSED_CALL_TEXT_COOLDOWN_HOURS = 12;

const PURPOSE: SmsPurpose = "missed_call_textback";

export type MissedCallDeps = {
  hasOwnerAccepted(clientId: string, callSid: string): Promise<boolean>;
  /** Insert the call outcome guarded by the one-outcome-per-call index. */
  recordCallOutcome(event: NewEvent): Promise<"inserted" | "duplicate">;
  isOptedOut(clientId: string, phone: string): Promise<boolean>;
  wasTextedSince(clientId: string, phone: string, purpose: SmsPurpose, since: Date): Promise<boolean>;
  sendSms(input: SendSmsInput): Promise<SendSmsResult>;
  logEvent(event: NewEvent): Promise<void>;
  now(): Date;
};

export type CallOutcomeRequest = {
  client: Client;
  callSid: string;
  /** Raw `From` of the inbound call. */
  callerRaw: string | null;
  source: "dial_action" | "status_callback";
  dialCallStatus?: string | null;
  dialCallDuration?: string | null;
  forwardedLegAnswered?: boolean | null;
  /** Absolute URL for SMS delivery callbacks. */
  smsStatusCallbackUrl?: string;
};

export type CallOutcomeResult =
  | { outcome: CallOutcome; duplicate: true; text: "not_needed" }
  | { outcome: "answered"; duplicate: false; text: "not_needed" }
  | { outcome: "missed"; duplicate: false; text: "sent" | "failed" }
  | { outcome: "missed"; duplicate: false; text: "suppressed"; reason: TextBackBlocker };

/**
 * Record whether a forwarded call was answered and, if it was missed, text
 * the caller from the client's number. Safe to call more than once for the
 * same call: only the first call records an outcome and may send a text.
 */
export async function handleCallOutcome(req: CallOutcomeRequest, deps: MissedCallDeps): Promise<CallOutcomeResult> {
  const { client, callSid } = req;
  const callerPhone = normalizePhone(req.callerRaw);

  const ownerAccepted = client.screen_calls ? await deps.hasOwnerAccepted(client.id, callSid) : false;
  const outcome = decideCallOutcome({
    dialCallStatus: req.dialCallStatus,
    forwardedLegAnswered: req.forwardedLegAnswered,
    screening: client.screen_calls,
    ownerAccepted,
  });

  // Claim the outcome before doing anything else, so a duplicate webhook
  // can never send a second text.
  const claim = await deps.recordCallOutcome({
    client_id: client.id,
    type: outcome === "answered" ? "call.answered" : "call.missed",
    contact_phone: callerPhone,
    twilio_sid: callSid,
    status: req.dialCallStatus ?? null,
    metadata: {
      source: req.source,
      from_raw: req.callerRaw,
      dial_call_status: req.dialCallStatus ?? null,
      dial_call_duration: req.dialCallDuration ?? null,
      forwarded_leg_answered: req.forwardedLegAnswered ?? null,
      screening: client.screen_calls,
      owner_accepted: ownerAccepted,
    },
  });

  if (claim === "duplicate") {
    return { outcome, duplicate: true, text: "not_needed" };
  }
  if (outcome === "answered") {
    return { outcome, duplicate: false, text: "not_needed" };
  }

  const blocker = await findTextBackBlocker(client, callerPhone, deps);
  if (blocker) {
    await deps.logEvent({
      client_id: client.id,
      type: "sms.suppressed",
      contact_phone: callerPhone,
      metadata: { purpose: PURPOSE, reason: blocker, call_sid: callSid },
    });
    return { outcome, duplicate: false, text: "suppressed", reason: blocker };
  }

  // getStaticTextBackBlocker guarantees callerPhone is a textable number here.
  const to = callerPhone as string;
  const body = withOptOutFooter(
    renderTemplate(getTemplate(client, "missed_call"), {
      business_name: client.business_name,
      review_link: client.google_review_link,
    }),
  );

  const result = await deps.sendSms({
    to,
    from: client.twilio_number,
    body,
    statusCallback: req.smsStatusCallbackUrl,
  });

  await deps.logEvent({
    client_id: client.id,
    type: "sms.outbound",
    contact_phone: to,
    twilio_sid: result.sid,
    status: result.status === "sent" ? result.twilioStatus : "failed",
    body,
    metadata: { purpose: PURPOSE, call_sid: callSid, ...(result.error ? { error: result.error } : {}) },
  });

  if (result.status !== "sent") {
    await deps.logEvent({
      client_id: client.id,
      type: "system.error",
      contact_phone: to,
      twilio_sid: callSid,
      body: result.error,
      metadata: { purpose: PURPOSE, stage: "send_sms" },
    });
  }

  return { outcome, duplicate: false, text: result.status === "sent" ? "sent" : "failed" };
}

async function findTextBackBlocker(
  client: Client,
  callerPhone: string | null,
  deps: MissedCallDeps,
): Promise<TextBackBlocker | null> {
  const staticBlocker = getStaticTextBackBlocker(client, callerPhone);
  if (staticBlocker || !callerPhone) {
    return staticBlocker ?? "caller_not_textable";
  }

  if (await deps.isOptedOut(client.id, callerPhone)) {
    return "opted_out";
  }

  const since = new Date(deps.now().getTime() - MISSED_CALL_TEXT_COOLDOWN_HOURS * 60 * 60 * 1000);
  if (await deps.wasTextedSince(client.id, callerPhone, PURPOSE, since)) {
    return "recently_texted";
  }

  return null;
}
