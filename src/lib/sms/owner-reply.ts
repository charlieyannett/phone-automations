import type { Client } from "@/lib/clients/types";
import { formatPhoneForDisplay, isTextablePhone, normalizePhone } from "@/lib/phone";

import { hoursAgo, notifyOwner, sendAndLog, type MessagingDeps } from "./messaging";

/** A plain reply goes to the most recent conversation in this window. */
export const REPLY_WINDOW_HOURS = 72;

/**
 * If another customer was active this close to the latest forward, a plain
 * reply is ambiguous: the owner must start with the customer's number.
 */
export const CLOSE_TOGETHER_MINUTES = 30;

/** Longest reply passed on (Twilio's hard limit is 1,600 characters). */
export const MAX_REPLY_CHARS = 1000;

/** `912-555-1234 On my way` → the number, then the message. Needs a full 10-digit number. */
const LEADING_NUMBER = /^\s*(\+?1?[\s.-]?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4})(?!\d)[\s:,-]*([\s\S]*)$/;

export function parseLeadingNumber(body: string): { number: string; message: string } | null {
  const match = LEADING_NUMBER.exec(body);
  return match ? { number: match[1], message: match[2].trim() } : null;
}

export type OwnerReplyResult =
  | "sent"
  | "failed"
  | "invalid_number"
  | "no_recent_customer"
  | "ambiguous"
  | "empty"
  | "too_long"
  | "opted_out";

export type OwnerReplyRequest = {
  client: Client;
  body: string;
  messageSid: string;
  /** Photos or files attached to the owner's text. They aren't passed on. */
  mediaCount?: number;
  smsStatusCallbackUrl?: string;
};

const HOW_TO = "Start with their number, like: 9125551234 On my way";

/**
 * The owner texted the business number (and it wasn't STOP/HELP or DONE).
 * Pass it on to a customer from the business number, so customers only ever
 * see one number. Starting with a phone number picks the customer; a plain
 * reply goes to whoever the owner was last texting with, unless two customers
 * were active close together. Anything not sent gets a note back to the owner.
 */
export async function handleOwnerReply(req: OwnerReplyRequest, deps: MessagingDeps): Promise<OwnerReplyResult> {
  const { client } = req;
  const media = req.mediaCount ?? 0;
  const tell = (body: string, metadata: Record<string, unknown> = {}) =>
    notifyOwner(deps, {
      client,
      body,
      purpose: "owner_notice",
      statusCallback: req.smsStatusCallbackUrl,
      metadata: { in_reply_to: req.messageSid, ...metadata },
    });

  let target: string;
  let message: string;
  let routedBy: "number" | "latest";

  const addressed = parseLeadingNumber(req.body);
  if (addressed) {
    const phone = normalizePhone(addressed.number);
    if (
      !phone ||
      !isTextablePhone(phone) ||
      phone === normalizePhone(client.owner_cell) ||
      phone === normalizePhone(client.twilio_number)
    ) {
      await tell(`Couldn't read that number, so nothing was sent. ${HOW_TO}`, { reason: "invalid_number" });
      return "invalid_number";
    }
    target = phone;
    message = addressed.message;
    routedBy = "number";
  } else {
    const threads = await deps.recentThreads(client.id, hoursAgo(deps, REPLY_WINDOW_HOURS));
    const latest = threads[0];
    if (!latest) {
      await tell(`No customer has texted in the last ${REPLY_WINDOW_HOURS / 24} days, so that wasn't sent. ${HOW_TO}`, {
        reason: "no_recent_customer",
      });
      return "no_recent_customer";
    }

    if (latest.kind === "customer") {
      const cutoff = latest.at.getTime() - CLOSE_TOGETHER_MINUTES * 60 * 1000;
      const others = [
        ...new Set(threads.filter((t) => t.at.getTime() >= cutoff && t.phone !== latest.phone).map((t) => t.phone)),
      ];
      if (others.length > 0) {
        const choices = [latest.phone, ...others].slice(0, 3).map(formatPhoneForDisplay).join(" or ");
        await tell(
          `More than one customer texted around the same time, so that wasn't sent. Start your message with their number: ${choices}`,
          { reason: "ambiguous" },
        );
        return "ambiguous";
      }
    }

    target = latest.phone;
    message = req.body.trim();
    routedBy = "latest";
  }

  const shown = formatPhoneForDisplay(target);

  if (!message) {
    await tell(
      media > 0
        ? `Photos can't be passed on to customers yet, so nothing was sent to ${shown}. Text it instead.`
        : `Add your message after the number, like: 9125551234 On my way`,
      { reason: "empty" },
    );
    return "empty";
  }
  if (message.length > MAX_REPLY_CHARS) {
    await tell(`That's too long to send as one text (${MAX_REPLY_CHARS} characters max), so nothing was sent to ${shown}.`, {
      reason: "too_long",
    });
    return "too_long";
  }
  if (await deps.isOptedOut(client.id, target)) {
    await tell(`${shown} has opted out of texts (they replied STOP), so your message wasn't sent. Call them instead.`, {
      reason: "opted_out",
    });
    return "opted_out";
  }

  const sent = await sendAndLog(deps, {
    client,
    to: target,
    body: message,
    purpose: "owner_reply",
    statusCallback: req.smsStatusCallbackUrl,
    metadata: { in_reply_to: req.messageSid, routed_by: routedBy },
  });

  if (sent.status !== "sent") {
    await tell(`Couldn't send your text to ${shown}. Try again, or call them.`, { reason: "failed" });
    return "failed";
  }
  if (media > 0) {
    await tell(`Sent your text to ${shown}. Photos can't be passed on yet, so the photo wasn't included.`, {
      reason: "media_dropped",
    });
  }
  return "sent";
}
