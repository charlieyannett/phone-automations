import type { Client } from "@/lib/clients/types";
import { classifyKeyword } from "@/lib/compliance/keywords";
import { hasPendingSummary } from "@/lib/conversations/pending";
import { fallbackSummary } from "@/lib/conversations/summary";
import { formatPhoneForDisplay, normalizePhone } from "@/lib/phone";
import { getTemplate, renderTemplate, type TemplateKey } from "@/lib/templates";

import {
  answerWithAssistant,
  HISTORY_WINDOW_HOURS,
  isFresh,
  type AssistantOutcome,
  type InboundDeps,
} from "./assistant-flow";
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

/** Longest "what they told the assistant" note added to a forward (a text can be at most 1,600 characters). */
const MAX_CONTEXT_CHARS = 400;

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
    const ownNumbers = [normalizePhone(client.owner_cell), normalizePhone(client.twilio_number)].filter((p): p is string => Boolean(p));
    const malformed = malformedCommand(body, ownNumbers);
    if (malformed) {
      // e.g. "DONE with 9125559876": never pass a command with a customer's number on to someone else.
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

  const forward = await forwardToOwner(req, from, deps);
  if (forward.sent) {
    await settleAfterForward(client, from, messageSid, deps, forward.summary);
  }
  return { kind: "message", forwarded: forward.sent };
}

/**
 * The owner now has this customer's text, so they're handling the
 * conversation: it becomes the owner's (created if needed, so the assistant
 * doesn't start answering someone the owner was just told to answer), and
 * its last-activity time moves on (the 7-day reset and the stalled job both
 * count from it). A customer set to AI OFF stays off, and one set to
 * AI ON <number> while the line's assistant is off keeps waiting for it.
 * Not called when the forward failed: an assistant conversation then stays
 * the assistant's, so the stalled-conversation job still sends the owner a
 * summary. Never throws: the text has already been forwarded.
 */
async function settleAfterForward(
  client: Client,
  from: string,
  messageSid: string,
  deps: InboundDeps,
  summary: string | null,
): Promise<void> {
  try {
    const existing = await deps.getConversation(client.id, from);
    const assistantOn = client.active && client.ai_enabled;
    if (!existing) {
      if (assistantOn) {
        await deps.saveConversation({ client_id: client.id, phone: from, mode: "owner", ai_turns: 0 });
      }
      return;
    }
    if (existing.mode === "off" || (existing.mode === "ai" && existing.ai_turns === 0 && !assistantOn)) {
      await deps.saveConversation({ client_id: client.id, phone: from, mode: existing.mode, ai_turns: existing.ai_turns });
      return;
    }
    await deps.saveConversation({
      client_id: client.id,
      phone: from,
      mode: "owner",
      ai_turns: existing.ai_turns,
      ...(summary ? { summary, handed_off_at: deps.now() } : {}),
    });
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

/** Keep the first `max` characters, marking the cut. */
function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max).trimEnd()}…` : text;
}

/**
 * Pass a customer's text on to the owner, so a reply to the missed-call or
 * lead text doesn't die in the logs. Sent even when the client is inactive:
 * like call forwarding, it's the owner's own line, not an automated text to
 * the customer. If the assistant was partway through a conversation with
 * them, the owner also gets what the customer told it so far (`summary`).
 */
async function forwardToOwner(
  req: InboundSmsRequest,
  from: string,
  deps: InboundDeps,
): Promise<{ sent: boolean; summary: string | null }> {
  const text = req.body.trim();
  const media = req.mediaCount ?? 0;
  if (!text && media === 0) {
    return { sent: false, summary: null };
  }

  const logError = (error: unknown, stage: string) =>
    deps.logEvent({
      client_id: req.client.id,
      type: "system.error",
      contact_phone: from,
      twilio_sid: req.messageSid,
      body: error instanceof Error ? error.message : String(error),
      metadata: { stage },
    });

  // Earlier texts nobody has answered or seen yet (e.g. one the assistant
  // set aside for this newer text) travel with this one, so none is lost.
  let earlier: string[] = [];
  try {
    earlier = await deps.unansweredTexts(req.client.id, from, req.messageSid);
  } catch (error) {
    await logError(error, "unanswered_texts");
  }

  // The forward only carries texts since the assistant's last reply, so the
  // owner also gets what the customer told the assistant when:
  // - it was partway through (it failed, lost a race, or was switched off);
  // - it handed off but its summary hasn't reached the owner yet.
  let summary: string | null = null;
  let context = "";
  try {
    const conversation = await deps.getConversation(req.client.id, from);
    if (hasPendingSummary(conversation)) {
      summary = conversation.summary;
      context = `From the assistant: ${summary}`;
    } else if (conversation && conversation.mode === "ai" && conversation.ai_turns > 0 && !isFresh(conversation, deps)) {
      summary = fallbackSummary(await deps.conversationHistory(req.client.id, from, hoursAgo(deps, HISTORY_WINDOW_HOURS)));
      context = `The assistant had been texting them. ${summary}`;
    }
  } catch (error) {
    await logError(error, "forward_context");
  }

  // The newest text always fits whole; older ones are shortened first.
  const current = clip(text, MAX_FORWARDED_CHARS);
  const older = earlier.length > 0 ? clip(earlier.join("\n"), Math.max(MAX_FORWARDED_CHARS - current.length - 1, 80)) : "";

  const lines = [`Text from ${formatPhoneForDisplay(from)}:`];
  const combined = [older, current].filter(Boolean).join("\n");
  if (combined) {
    lines.push(combined);
  }
  if (media > 0) {
    lines.push(media === 1 ? "[sent a photo or file]" : `[sent ${media} photos or files]`);
  }
  if (context) {
    lines.push("", clip(context, MAX_CONTEXT_CHARS));
  }
  lines.push("", "Reply here to answer them.");

  const result = await notifyOwner(deps, {
    client: req.client,
    body: lines.join("\n"),
    purpose: "customer_forward",
    statusCallback: req.smsStatusCallbackUrl,
    metadata: { customer_phone: from, in_reply_to: req.messageSid },
  });
  return { sent: result?.status === "sent", summary };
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
