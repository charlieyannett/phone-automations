import type { Client } from "@/lib/clients/types";
import { classifyKeyword } from "@/lib/compliance/keywords";
import { formatPhoneForDisplay, normalizePhone } from "@/lib/phone";
import { getTemplate, renderTemplate, type TemplateKey } from "@/lib/templates";

import { hoursAgo, sendAndLog, type MessagingDeps } from "./messaging";
import { handleDoneCommand, parseOwnerCommand, type DoneResult } from "./owner-commands";

/** At most one HELP reply per number in this window, so two auto-responders can't loop. */
export const HELP_REPLY_COOLDOWN_HOURS = 1 / 6; // 10 minutes

export type InboundSmsRequest = {
  client: Client;
  messageSid: string;
  /** Raw `From` of the inbound text. */
  fromRaw: string | null;
  body: string;
  /** Absolute URL for SMS delivery callbacks. */
  smsStatusCallbackUrl?: string;
};

export type InboundSmsResult =
  | { kind: "stop" | "start" }
  | { kind: "help"; replied: boolean }
  | { kind: "owner_command"; result: DoneResult }
  | { kind: "message" }
  | { kind: "ignored"; reason: "sender_unreadable" };

/**
 * A text arrived on a client's number. Order matters:
 * 1. compliance keywords (STOP / START / HELP) from anyone, including the owner;
 * 2. `DONE <phone>` from the owner's cell;
 * 3. anything else is a customer message: logged only, for now.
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
    metadata: { from_raw: req.fromRaw },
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
  }

  return { kind: "message" };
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
