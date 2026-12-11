import type { Client } from "@/lib/clients/types";
import { classifyKeyword } from "@/lib/compliance/keywords";
import { formatPhoneForDisplay, normalizePhone } from "@/lib/phone";
import { getTemplate, renderTemplate, type TemplateKey } from "@/lib/templates";

import { answerWithAssistant, type AssistantOutcome, type InboundDeps } from "./assistant-flow";
import { hoursAgo, notifyOwner, sendAndLog, type MessagingDeps } from "./messaging";
import { handleDoneCommand, parseOwnerCommand, type DoneResult } from "./owner-commands";
import { handleOwnerReply, makeTell, type OwnerReplyResult } from "./owner-reply";
import { isReaction, malformedCommand } from "./owner-text-guards";
import {
  handleAiCommand,
  handleCallCommand,
  parseAiCommand,
  parseCallCommand,
  type AiCommandResult,
  type CallResult,
} from "./owner-tools";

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
  /** This app's public base URL (for calls the CALL command places). */
  publicBaseUrl?: string;
};

export type InboundSmsResult =
  | { kind: "stop" | "start" }
  | { kind: "help"; replied: boolean }
  | { kind: "owner_command"; result: DoneResult }
  | { kind: "owner_reply"; result: OwnerReplyResult }
  | { kind: "owner_reaction" }
  | { kind: "owner_call"; result: CallResult }
  | { kind: "owner_ai"; result: AiCommandResult }
  | { kind: "assistant"; result: Exclude<AssistantOutcome, "not_used"> }
  | { kind: "message"; forwarded: boolean }
  | { kind: "ignored"; reason: "sender_unreadable" };

/**
 * A text arrived on a client's number. Order matters:
 * 1. compliance keywords (STOP / START / HELP) from anyone, including the owner;
 * 2. from the owner's cell: `DONE <phone>`, `CALL [phone]`, `AI ON/OFF [phone]`,
 *    otherwise a reply passed on to a customer from the business number;
 * 3. anything else from a customer: the AI assistant answers it if it's on
 *    for this client and this customer, otherwise it's forwarded to the owner.
 */
export async function handleInboundSms(req: InboundSmsRequest, deps: InboundDeps): Promise<InboundSmsResult> {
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
    // A tapback on one of our texts quotes it (possibly another customer's
    // details). It's already logged as sms.inbound; never pass it on.
    if (isReaction(body)) {
      return { kind: "owner_reaction" };
    }
    const command = parseOwnerCommand(body);
    if (command) {
      const result = await handleDoneCommand(
        { client, command, messageSid, rawBody: body, smsStatusCallbackUrl: req.smsStatusCallbackUrl },
        deps,
      );
      return { kind: "owner_command", result };
    }
    const context = {
      client,
      messageSid,
      rawBody: body,
      smsStatusCallbackUrl: req.smsStatusCallbackUrl,
      publicBaseUrl: req.publicBaseUrl,
    };
    const call = parseCallCommand(body);
    if (call) {
      return { kind: "owner_call", result: await handleCallCommand({ ...context, ...call }, deps) };
    }
    const ai = parseAiCommand(body);
    if (ai) {
      return { kind: "owner_ai", result: await handleAiCommand({ ...context, ...ai }, deps) };
    }
    const malformed = malformedCommand(body);
    if (malformed) {
      // e.g. "DONE 9125559876 thanks": never pass a command with a customer's number on to someone else.
      await makeTell(deps, client, { messageSid, smsStatusCallbackUrl: req.smsStatusCallbackUrl })(
        `Nothing was sent. To use ${malformed}, text just ${malformed} and the number, like: ${malformed} 9125551234. To give a customer a number, start your reply with their number first.`,
        { reason: "malformed_command" },
      );
      return { kind: "owner_reply", result: "malformed_command" };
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

  try {
    const outcome = await answerWithAssistant(
      { client, from, body, messageSid, mediaCount: req.mediaCount, smsStatusCallbackUrl: req.smsStatusCallbackUrl },
      deps,
    );
    if (outcome !== "not_used") {
      return { kind: "assistant", result: outcome };
    }
  } catch (error) {
    // Never lose a customer's text: log it and forward as usual.
    await deps.logEvent({
      client_id: client.id,
      type: "system.error",
      contact_phone: from,
      twilio_sid: messageSid,
      body: error instanceof Error ? error.message : String(error),
      metadata: { stage: "assistant_flow" },
    });
  }

  const forwarded = await forwardToOwner(req, from, deps);
  if (body.trim() || (req.mediaCount ?? 0) > 0) {
    await settleAfterForward(client, from, messageSid, deps);
  }
  return { kind: "message", forwarded };
}

/**
 * The owner now has this customer's text, so they're handling the
 * conversation: an assistant conversation becomes the owner's, and the
 * conversation's last-activity time moves on (the 7-day reset and the
 * stalled-conversation job both count from it). A customer set to AI OFF
 * stays off. Never throws: the text has already been forwarded.
 */
async function settleAfterForward(client: Client, from: string, messageSid: string, deps: InboundDeps): Promise<void> {
  try {
    const existing = await deps.getConversation(client.id, from);
    if (existing) {
      await deps.saveConversation({
        client_id: client.id,
        phone: from,
        mode: existing.mode === "off" ? "off" : "owner",
        ai_turns: existing.ai_turns,
      });
    }
  } catch (error) {
    await deps.logEvent({
      client_id: client.id,
      type: "system.error",
      contact_phone: from,
      twilio_sid: messageSid,
      body: error instanceof Error ? error.message : String(error),
      metadata: { stage: "settle_after_forward" },
    });
  }
}

/**
 * Pass a customer's text on to the owner, so a reply to the missed-call or
 * lead text doesn't die in the logs. Sent even when the client is inactive:
 * like call forwarding, it's the owner's own line, not an automated text to
 * the customer.
 */
async function forwardToOwner(req: InboundSmsRequest, from: string, deps: InboundDeps): Promise<boolean> {
  const text = req.body.trim();
  const media = req.mediaCount ?? 0;
  if (!text && media === 0) {
    return false;
  }

  // Earlier texts nobody has answered or seen yet (e.g. one the assistant
  // set aside for this newer text) travel with this one, so none is lost.
  let earlier: string[] = [];
  try {
    earlier = await deps.unansweredTexts(req.client.id, from, req.messageSid);
  } catch (error) {
    await deps.logEvent({
      client_id: req.client.id,
      type: "system.error",
      contact_phone: from,
      twilio_sid: req.messageSid,
      body: error instanceof Error ? error.message : String(error),
      metadata: { stage: "unanswered_texts" },
    });
  }

  const lines = [`Text from ${formatPhoneForDisplay(from)}:`];
  const combined = [...earlier, text].filter(Boolean).join("\n");
  if (combined) {
    lines.push(combined.length > MAX_FORWARDED_CHARS ? `${combined.slice(0, MAX_FORWARDED_CHARS).trimEnd()}…` : combined);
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
