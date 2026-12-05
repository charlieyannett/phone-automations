import type { Client } from "@/lib/clients/types";
import type { NewEvent, SmsPurpose } from "@/lib/events/types";
import { normalizePhone } from "@/lib/phone";
import { getTemplate, renderTemplate, withOptOutFooter } from "@/lib/templates";
import type { SendSmsInput, SendSmsResult } from "@/lib/twilio/send-sms";

import { decideCallOutcome, getStaticTextBackBlocker, type CallOutcome, type TextBackBlocker } from "./outcome";

/** Don't text the same caller about missed calls more than once in this window. */
export const MISSED_CALL_TEXT_COOLDOWN_HOURS = 12;

/** The key a caller presses to agree to the missed-call text. */
export const TEXT_CONSENT_DIGIT = "1";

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

/** Why a missed caller wasn't texted. `no_consent`: they didn't press 1, or hung up before being asked. */
export type SuppressReason = TextBackBlocker | "no_consent";

export type CallOutcomeRequest = {
  client: Client;
  callSid: string;
  /** Raw `From` of the inbound call. */
  callerRaw: string | null;
  source: "dial_action" | "status_callback";
  dialCallStatus?: string | null;
  dialCallDuration?: string | null;
  forwardedLegAnswered?: boolean | null;
};

export type CallOutcomeResult =
  | { outcome: CallOutcome; duplicate: true; text: "not_needed" }
  | { outcome: "answered"; duplicate: false; text: "not_needed" }
  /** The caller is still on the line: play the press-1 prompt. */
  | { outcome: "missed"; duplicate: false; text: "ask_consent" }
  | { outcome: "missed"; duplicate: false; text: "suppressed"; reason: SuppressReason };

/**
 * Record whether a forwarded call was answered. A missed call is never texted
 * from here: carriers only count a caller's keypress as consent, so a caller
 * still on the line is asked to press 1 (handleTextConsent sends the text),
 * and one who already hung up is not texted. Safe to call more than once for
 * the same call: only the first call records an outcome.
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
  // can never ask twice or text.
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

  // Don't offer a text we wouldn't send.
  const blocker = await findTextBackBlocker(client, callerPhone, deps);
  if (blocker) {
    await logSuppressed(deps, client, callerPhone, callSid, blocker);
    return { outcome, duplicate: false, text: "suppressed", reason: blocker };
  }

  if (req.source === "status_callback") {
    // The caller hung up while it was ringing, so they were never asked.
    await logSuppressed(deps, client, callerPhone, callSid, "no_consent", { asked: false });
    return { outcome, duplicate: false, text: "suppressed", reason: "no_consent" };
  }

  return { outcome, duplicate: false, text: "ask_consent" };
}

export type TextConsentRequest = {
  client: Client;
  callSid: string;
  callerRaw: string | null;
  /** Twilio's `Digits` from the press-1 prompt; empty when nothing was pressed. */
  digits: string | null;
  /** Absolute URL for SMS delivery callbacks. */
  smsStatusCallbackUrl?: string;
};

export type TextConsentResult =
  | { text: "sent" | "failed" }
  | { text: "suppressed"; reason: SuppressReason };

/**
 * The caller answered the press-1 prompt. Text them only if they pressed 1,
 * and keep the keypress with the text as the record of their consent.
 */
export async function handleTextConsent(req: TextConsentRequest, deps: MissedCallDeps): Promise<TextConsentResult> {
  const { client, callSid } = req;
  const callerPhone = normalizePhone(req.callerRaw);
  const digits = (req.digits ?? "").trim();

  if (digits !== TEXT_CONSENT_DIGIT) {
    await logSuppressed(deps, client, callerPhone, callSid, "no_consent", { asked: true, digits: digits || null });
    return { text: "suppressed", reason: "no_consent" };
  }

  // Checked again: an opt-out or another text may have landed while they listened.
  const blocker = await findTextBackBlocker(client, callerPhone, deps);
  if (blocker) {
    await logSuppressed(deps, client, callerPhone, callSid, blocker);
    return { text: "suppressed", reason: blocker };
  }

  // findTextBackBlocker guarantees callerPhone is a textable number here.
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
    metadata: {
      purpose: PURPOSE,
      call_sid: callSid,
      consent: {
        method: "keypress",
        digit: TEXT_CONSENT_DIGIT,
        prompt: renderTemplate(getTemplate(client, "missed_call_consent_prompt"), {
          business_name: client.business_name,
        }),
        at: deps.now().toISOString(),
      },
      ...(result.error ? { error: result.error } : {}),
    },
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

  return { text: result.status === "sent" ? "sent" : "failed" };
}

async function logSuppressed(
  deps: MissedCallDeps,
  client: Client,
  callerPhone: string | null,
  callSid: string,
  reason: SuppressReason,
  extra: Record<string, unknown> = {},
): Promise<void> {
  await deps.logEvent({
    client_id: client.id,
    type: "sms.suppressed",
    contact_phone: callerPhone,
    metadata: { purpose: PURPOSE, reason, call_sid: callSid, ...extra },
  });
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
