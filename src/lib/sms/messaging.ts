import type { Client } from "@/lib/clients/types";
import type { NewEvent, SmsPurpose, ThreadActivity } from "@/lib/events/types";
import { normalizePhone } from "@/lib/phone";
import type { SendSmsInput, SendSmsResult } from "@/lib/twilio/send-sms";

/** Everything the lead, inbound-SMS and owner-command handlers need from the outside world. */
export type MessagingDeps = {
  isOptedOut(clientId: string, phone: string): Promise<boolean>;
  addOptOut(clientId: string, phone: string, keyword: string): Promise<void>;
  removeOptOut(clientId: string, phone: string): Promise<boolean>;
  wasTextedSince(clientId: string, phone: string, purpose: SmsPurpose, since: Date): Promise<boolean>;
  /** Forwards and owner replies since `since`, newest first. */
  recentThreads(clientId: string, since: Date): Promise<ThreadActivity[]>;
  sendSms(input: SendSmsInput): Promise<SendSmsResult>;
  logEvent(event: NewEvent): Promise<void>;
  now(): Date;
};

/** Twilio refuses to text a number that has opted out at the carrier/Twilio level. Expected, not an error. */
export const TWILIO_OPTED_OUT_ERROR = 21610;

export function hoursAgo(deps: Pick<MessagingDeps, "now">, hours: number): Date {
  return new Date(deps.now().getTime() - hours * 60 * 60 * 1000);
}

/**
 * Send a text from the client's own number and log it as `sms.outbound`
 * (plus `system.error` if Twilio refused it). Does not check opt-outs:
 * callers decide whether a text is allowed before calling this.
 */
export async function sendAndLog(
  deps: Pick<MessagingDeps, "sendSms" | "logEvent">,
  input: {
    client: Client;
    to: string;
    body: string;
    purpose: SmsPurpose;
    statusCallback?: string;
    metadata?: Record<string, unknown>;
  },
): Promise<SendSmsResult> {
  const { client, to, body, purpose } = input;
  const result = await deps.sendSms({
    to,
    from: client.twilio_number,
    body,
    statusCallback: input.statusCallback,
  });

  await deps.logEvent({
    client_id: client.id,
    type: "sms.outbound",
    contact_phone: to,
    twilio_sid: result.sid,
    status: result.status === "sent" ? result.twilioStatus : "failed",
    body,
    metadata: { purpose, ...input.metadata, ...(result.error ? { error: result.error } : {}) },
  });

  if (result.status !== "sent" && result.errorCode !== TWILIO_OPTED_OUT_ERROR) {
    await deps.logEvent({
      client_id: client.id,
      type: "system.error",
      contact_phone: to,
      body: result.error,
      metadata: { purpose, stage: "send_sms" },
    });
  }

  return result;
}

/**
 * Text the client's owner from the business number. Skipped (returns null)
 * if the owner's own cell is on the opt-out list.
 */
export async function notifyOwner(
  deps: MessagingDeps,
  input: {
    client: Client;
    body: string;
    purpose: "owner_notice" | "customer_forward" | "lead_summary";
    statusCallback?: string;
    metadata?: Record<string, unknown>;
  },
): Promise<SendSmsResult | null> {
  const { client } = input;
  const owner = normalizePhone(client.owner_cell);
  if (!owner || (await deps.isOptedOut(client.id, owner))) {
    return null;
  }
  return sendAndLog(deps, { ...input, to: owner });
}
