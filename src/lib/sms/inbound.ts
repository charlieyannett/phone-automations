import type { Client } from "@/lib/clients/types";
import { classifyKeyword } from "@/lib/compliance/keywords";
import { formatPhoneForDisplay, normalizePhone } from "@/lib/phone";
import { getTemplate, renderTemplate, type TemplateKey } from "@/lib/templates";

import { hoursAgo, notifyOwner, sendAndLog, type MessagingDeps } from "./messaging";
import { handleDoneCommand, parseOwnerCommand, type DoneResult } from "./owner-commands";
import { handleOwnerReply, type OwnerReplyResult } from "./owner-reply";

/** At most one HELP reply per number in this window, so two auto-responders can't loop. */
export const HELP_REPLY_COOLDOWN_HOURS = 1 / 6; // 10 minutes

/** Longest customer message forwarded to the owner; the full text is always in events. */
export const MAX_FORWARDED_CHARS = 1000;

export type InboundSmsRequest = {
  client: Client;
  messageSid: string;
  /** Raw `From` of the inbound text. */
  fromRaw: string | null;
  body: string;
  /** Twilio's NumMedia: photos or files attached to the text. */
  mediaCount?: number;
  /** Absolute URL for SMS delivery callbacks. */
  smsStatusCallbackUrl?: string;
};

export type InboundSmsResult =
  | { kind: "stop" | "start" }
  | { kind: "help"; replied: boolean }
  | { kind: "owner_command"; result: DoneResult }
  | { kind: "owner_reply"; result: OwnerReplyResult }
  | { kind: "message"; forwarded: boolean }
  | { kind: "ignored"; reason: "sender_unreadable" };

/**
 * A text arrived on a client's number. Order matters:
 * 1. compliance keywords (STOP / START / HELP) from anyone, including the owner;
 * 2. from the owner's cell: `DONE <phone>`, otherwise a reply passed on to a
 *    customer from the business number;
 * 3. anything else from a customer is forwarded to the owner's cell.
 */
export async function handleInboundSms(req: InboundSmsRequest, deps: MessagingDeps): Promise<InboundSmsResult> {
  const { client, messageSid, body } = req;
  const from = normalizePhone(req.fromRaw);

  await deps.logEvent({
    client_id: client.id,
    type: "sms.inbound",
    contact_phone: from,
    twilio_sid: messageSid,
    body,
    metadata: { from_raw: req.fromRaw, ...(req.mediaCount ? { media_count: req.mediaCount } : {}) },
  });

  if (!from) {
    return { kind: "ignored", reason: "sender_unreadable" };
  }

  const keyword = classifyKeyword(body);

  if (keyword?.kind === "stop") {
    await deps.addOptOut(client.id, from, keyword.word);
    await deps.logEvent({ client_id: client.id, type: "optout.stop", contact_phone: from, twilio_sid: messageSid, metadata: { keyword: keyword.word } });
    // The one text allowed after STOP. If Twilio already blocked the number
    // (error 21610) it simply isn't delivered, so the customer never gets two.
    await reply(client, from, "stop_confirmation", "stop_confirmation", req, deps);
    return { kind: "stop" };
  }

  if (keyword?.kind === "start" || (keyword?.kind === "yes" && (await deps.isOptedOut(client.id, from)))) {
    await deps.removeOptOut(client.id, from);
    await deps.logEvent({ client_id: client.id, type: "optout.start", contact_phone: from, twilio_sid: messageSid, metadata: { keyword: keyword.word } });
    await reply(client, from, "start_confirmation", "start_confirmation", req, deps);
    return { kind: "start" };
  }

  if (keyword?.kind === "help") {
    await deps.logEvent({ client_id: client.id, type: "optout.help", contact_phone: from, twilio_sid: messageSid, metadata: { keyword: keyword.word } });
    if (await deps.wasTextedSince(client.id, from, "help_reply", hoursAgo(deps, HELP_REPLY_COOLDOWN_HOURS))) {
      return { kind: "help", replied: false };
    }
    await reply(client, from, "help", "help_reply", req, deps);
    return { kind: "help", replied: true };
  }

  if (from === normalizePhone(client.owner_cell)) {
    const command = parseOwnerCommand(body);
    if (command) {
      const result = await handleDoneCommand(
        { client, command, messageSid, rawBody: body, smsStatusCallbackUrl: req.smsStatusCallbackUrl },
        deps,
      );
      return { kind: "owner_command", result };
    }
    const result = await handleOwnerReply(
      {
        client,
        body,
        messageSid,
        mediaCount: req.mediaCount,
        smsStatusCallbackUrl: req.smsStatusCallbackUrl,
      },
      deps,
    );
    return { kind: "owner_reply", result };
  }

  return { kind: "message", forwarded: await forwardToOwner(req, from, deps) };
}

/**
 * Pass a customer's text on to the owner, so a reply to the missed-call or
 * lead text doesn't die in the logs. Sent even when the client is inactive:
 * like call forwarding, it's the owner's own line, not an automated text to
 * the customer.
 */
async function forwardToOwner(req: InboundSmsRequest, from: string, deps: MessagingDeps): Promise<boolean> {
  const text = req.body.trim();
  const media = req.mediaCount ?? 0;
  if (!text && media === 0) {
    return false;
  }

  const lines = [`Text from ${formatPhoneForDisplay(from)}:`];
  if (text) {
    lines.push(text.length > MAX_FORWARDED_CHARS ? `${text.slice(0, MAX_FORWARDED_CHARS).trimEnd()}…` : text);
  }
  if (media > 0) {
    lines.push(media === 1 ? "[sent a photo or file]" : `[sent ${media} photos or files]`);
  }
  lines.push("", "Reply here to answer them.");

  const result = await notifyOwner(deps, {
    client: req.client,
    body: lines.join("\n"),
    purpose: "customer_forward",
    statusCallback: req.smsStatusCallbackUrl,
    metadata: { customer_phone: from, in_reply_to: req.messageSid },
  });
  return result?.status === "sent";
}

/** Compliance replies go out even to opted-out numbers and inactive clients: carriers require them. */
async function reply(
  client: Client,
  to: string,
  template: TemplateKey,
  purpose: "stop_confirmation" | "start_confirmation" | "help_reply",
  req: InboundSmsRequest,
  deps: MessagingDeps,
): Promise<void> {
  const body = renderTemplate(getTemplate(client, template), {
    business_name: client.business_name,
    business_phone: formatPhoneForDisplay(client.twilio_number),
  });
  await sendAndLog(deps, {
    client,
    to,
    body,
    purpose,
    statusCallback: req.smsStatusCallbackUrl,
    metadata: { in_reply_to: req.messageSid },
  });
}
