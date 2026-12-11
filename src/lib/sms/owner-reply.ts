import type { Client } from "@/lib/clients/types";
import type { ConversationDeps } from "@/lib/conversations/types";
import { formatPhoneForDisplay, isTextablePhone, normalizePhone } from "@/lib/phone";

import { hoursAgo, notifyOwner, sendAndLog, type MessagingDeps } from "./messaging";
import { phoneDigitRuns, quotesOurMessage, quotesRecentOwnerText, runMatchesPhone } from "./owner-text-guards";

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
  | "quoted"
  | "malformed_command"
  | "other_customer_number"
  | "failed"
  | "invalid_number"
  | "no_recent_customer"
  | "ambiguous"
  | "empty"
  | "too_long"
  | "opted_out";

export type OwnerDeps = MessagingDeps &
  Pick<ConversationDeps, "saveConversation" | "getConversation" | "recentOwnerTexts" | "matchingContacts">;

/** Text the owner a note from the business number (only when something needs their attention). */
export function makeTell(
  deps: MessagingDeps,
  client: Client,
  context: { messageSid: string; smsStatusCallbackUrl?: string },
) {
  return (body: string, metadata: Record<string, unknown> = {}) =>
    notifyOwner(deps, {
      client,
      body,
      purpose: "owner_notice",
      statusCallback: context.smsStatusCallbackUrl,
      metadata: { in_reply_to: context.messageSid, ...metadata },
    });
}

export type Target = { phone: string; routedBy: "number" | "latest"; rest: string };

/**
 * Work out which customer the owner means. Starting with a phone number picks
 * that customer; otherwise it's whoever the owner was last dealing with,
 * unless two customers were active close together. On a refusal the owner
 * has already been told why, with `hint.example` (how to name a customer) or
 * `hint.pick` followed by the numbers to choose from.
 */
export async function resolveTarget(
  client: Client,
  body: string,
  deps: MessagingDeps,
  tell: ReturnType<typeof makeTell>,
  hint: { example: string; pick: string },
): Promise<Target | "invalid_number" | "no_recent_customer" | "ambiguous"> {
  const addressed = parseLeadingNumber(body);
  if (addressed) {
    const phone = normalizePhone(addressed.number);
    if (
      !phone ||
      !isTextablePhone(phone) ||
      phone === normalizePhone(client.owner_cell) ||
      phone === normalizePhone(client.twilio_number)
    ) {
      await tell(`Couldn't read that number, so nothing was sent. ${hint.example}`, { reason: "invalid_number" });
      return "invalid_number";
    }
    return { phone, routedBy: "number", rest: addressed.message };
  }

  const threads = await deps.recentThreads(client.id, hoursAgo(deps, REPLY_WINDOW_HOURS));
  const latest = threads[0];
  if (!latest) {
    await tell(`No customer has texted in the last ${REPLY_WINDOW_HOURS / 24} days, so that wasn't sent. ${hint.example}`, {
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
      await tell(`More than one customer texted around the same time, so that wasn't sent. ${hint.pick}: ${choices}`, {
        reason: "ambiguous",
      });
      return "ambiguous";
    }
  }

  return { phone: latest.phone, routedBy: "latest", rest: body.trim() };
}

const REPLY_HINT = {
  example: "Start with their number, like: 9125551234 On my way",
  pick: "Start your message with their number",
};

export type OwnerReplyRequest = {
  client: Client;
  body: string;
  messageSid: string;
  /** Photos or files attached to the owner's text. They aren't passed on. */
  mediaCount?: number;
  smsStatusCallbackUrl?: string;
};

/**
 * The owner texted the business number (and it wasn't a keyword or command).
 * Pass it on to a customer from the business number, so customers only ever
 * see one number, and take that conversation over from the assistant.
 * Anything not sent gets a note back to the owner.
 */
export async function handleOwnerReply(req: OwnerReplyRequest, deps: OwnerDeps): Promise<OwnerReplyResult> {
  const { client } = req;
  const media = req.mediaCount ?? 0;
  const tell = makeTell(deps, client, req);

  const sentToOwner = await deps.recentOwnerTexts(client.id, client.owner_cell, hoursAgo(deps, 7 * 24));
  if (quotesOurMessage(req.body) || quotesRecentOwnerText(req.body, sentToOwner)) {
    // A copy, forward or reaction (in any language) quoting one of our texts:
    // it may carry another customer's number and message, so it must never
    // reach a customer.
    await tell("That looks like a copy of one of my messages, so it wasn't sent to a customer. Type your reply instead.", {
      reason: "quoted",
    });
    return "quoted";
  }

  const target = await resolveTarget(client, req.body, deps, tell, REPLY_HINT);
  if (typeof target === "string") {
    return target;
  }

  const message = target.rest;
  const shown = formatPhoneForDisplay(target.phone);

  if (target.routedBy === "latest") {
    const other = await otherCustomerNumber(client, target.phone, message, deps);
    if (other) {
      // e.g. "Done with 9125559876", or a reaction (in any language) to a
      // notice naming another customer: it would hand them that number.
      await tell(
        `Nothing was sent. Your text has another customer's number in it, ${formatPhoneForDisplay(other)}, and would have gone to ${shown}. To text a customer, start with their number, like: 9125551234 On my way. For a review request, text just DONE and their number.`,
        { reason: "other_customer_number" },
      );
      return "other_customer_number";
    }
  }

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
  if (await deps.isOptedOut(client.id, target.phone)) {
    await tell(`${shown} has opted out of texts (they replied STOP), so your message wasn't sent. Call them instead.`, {
      reason: "opted_out",
    });
    return "opted_out";
  }

  const sent = await sendAndLog(deps, {
    client,
    to: target.phone,
    body: message,
    purpose: "owner_reply",
    statusCallback: req.smsStatusCallbackUrl,
    metadata: { in_reply_to: req.messageSid, routed_by: target.routedBy },
  });

  if (sent.status !== "sent") {
    await tell(`Couldn't send your text to ${shown}. Try again, or call them.`, { reason: "failed" });
    return "failed";
  }

  await takeOver(client, target.phone, deps);

  if (media > 0) {
    await tell(`Sent your text to ${shown}. Photos can't be passed on yet, so the photo wasn't included.`, {
      reason: "media_dropped",
    });
  }
  return "sent";
}

/**
 * A number in the owner's text (in full, or its last 7-9 digits) that belongs
 * to someone this business has dealt with, other than the customer it's going
 * to. The business's own numbers don't count.
 */
async function otherCustomerNumber(client: Client, to: string, message: string, deps: OwnerDeps): Promise<string | null> {
  const own = [to, normalizePhone(client.owner_cell), normalizePhone(client.twilio_number)].filter((p): p is string => Boolean(p));
  const runs = phoneDigitRuns(message).filter((digits) => !own.some((phone) => runMatchesPhone(digits, phone)));
  if (runs.length === 0) return null;
  const matches = await deps.matchingContacts(client.id, runs);
  return matches.find((phone) => !own.includes(phone)) ?? null;
}

/**
 * The owner is now handling this customer: the assistant stays quiet for
 * them. Always written, so the 7-day reset counts from the owner's latest
 * reply or call. A customer set to AI OFF stays off.
 */
export async function takeOver(client: Client, phone: string, deps: OwnerDeps): Promise<void> {
  const existing = await deps.getConversation(client.id, phone);
  await deps.saveConversation({
    client_id: client.id,
    phone,
    mode: existing?.mode === "off" ? "off" : "owner",
    ai_turns: existing?.ai_turns ?? 0,
  });
}
