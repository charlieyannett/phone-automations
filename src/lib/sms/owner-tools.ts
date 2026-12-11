import { bridgeUrl } from "@/lib/calls/bridge";
import type { Client } from "@/lib/clients/types";
import type { ConversationDeps } from "@/lib/conversations/types";
import { formatPhoneForDisplay } from "@/lib/phone";

import type { MessagingDeps } from "./messaging";
import { makeTell, parseLeadingNumber, resolveTarget, takeOver } from "./owner-reply";
import { commandArgument } from "./owner-text-guards";

export type OwnerToolDeps = MessagingDeps & ConversationDeps;

type CommandContext = {
  client: Client;
  messageSid: string;
  rawBody: string;
  smsStatusCallbackUrl?: string;
  /** This app's public URL, for the call Twilio places. */
  publicBaseUrl?: string;
};

/** `CALL` or `CALL 912-555-1234`. "Call me later" or "Call 911 if it floods" are replies. */
export function parseCallCommand(body: string): { argument: string } | null {
  const match = /^\s*call\b[\s:,-]*([\s\S]*)$/i.exec(body);
  const argument = match ? commandArgument(match[1]) : null;
  return argument === null ? null : { argument };
}

/** `AI ON`, `AI OFF`, `AI ON 912-555-1234`, `AI OFF 912-555-1234`. */
export function parseAiCommand(body: string): { on: boolean; argument: string } | null {
  const match = /^\s*ai\s+(on|off)\b[\s:,-]*([\s\S]*)$/i.exec(body);
  const argument = match ? commandArgument(match[2], { bareWithPunctuation: true }) : null;
  return argument === null || !match ? null : { on: match[1].toLowerCase() === "on", argument };
}

export type CallResult = "calling" | "failed" | "invalid_number" | "no_recent_customer" | "ambiguous";

const CALL_HINT = { example: "Text CALL and their number, like: CALL 9125551234", pick: "Text CALL and their number" };

/**
 * `CALL [number]`: ring the owner from the business number; when they press
 * 1, connect them to the customer, who sees the business number too.
 */
export async function handleCallCommand(
  req: CommandContext & { argument: string },
  deps: OwnerToolDeps,
): Promise<CallResult> {
  const { client } = req;
  const tell = makeTell(deps, client, req);

  let result: CallResult;
  let customer: string | null = null;

  if (req.argument && !parseLeadingNumber(req.argument)) {
    await tell(`Couldn't read that number. ${CALL_HINT.example}`, { reason: "invalid_number" });
    result = "invalid_number";
  } else {
    const target = await resolveTarget(client, req.argument, deps, tell, CALL_HINT);
    if (typeof target === "string") {
      result = target;
    } else {
      customer = target.phone;
      const started = req.publicBaseUrl
        ? await deps.startCall({
            to: client.owner_cell,
            from: client.twilio_number,
            url: bridgeUrl(req.publicBaseUrl, client.id, target.phone),
          })
        : ({ ok: false, error: "No public URL for the call" } as const);

      if (started.ok) {
        result = "calling";
        await takeOver(client, target.phone, deps);
      } else {
        result = "failed";
        await tell(`Couldn't start the call to ${formatPhoneForDisplay(target.phone)}. Try again, or call them directly.`, {
          reason: "failed",
        });
        await deps.logEvent({
          client_id: client.id,
          type: "system.error",
          contact_phone: target.phone,
          body: started.error,
          metadata: { stage: "call_command" },
        });
      }
    }
  }

  await deps.logEvent({
    client_id: client.id,
    type: "command.received",
    contact_phone: customer,
    twilio_sid: req.messageSid,
    status: result,
    body: req.rawBody,
    metadata: { command: "CALL", argument: req.argument },
  });
  return result;
}

export type AiCommandResult = "on" | "off" | "customer_on" | "customer_off" | "invalid_number";

/** `AI ON/OFF` for the whole line, or `AI ON/OFF <number>` for one customer. */
export async function handleAiCommand(
  req: CommandContext & { on: boolean; argument: string },
  deps: OwnerToolDeps,
): Promise<AiCommandResult> {
  const { client } = req;
  const tell = makeTell(deps, client, req);
  let result: AiCommandResult;
  let customer: string | null = null;

  if (!req.argument) {
    await deps.setAiEnabled(client.id, req.on);
    result = req.on ? "on" : "off";
    await tell(
      req.on
        ? "The assistant is on. It will answer new customer texts and send you a summary. Text AI OFF to turn it off."
        : "The assistant is off. Customer texts will be forwarded to you. Text AI ON to turn it back on.",
    );
  } else {
    const parsed = parseLeadingNumber(req.argument);
    const target = parsed && !parsed.message ? await resolveTarget(client, req.argument, deps, tell, { example: "", pick: "" }) : null;
    if (!target || typeof target === "string") {
      if (!target) {
        await tell("Couldn't read that number. Text AI ON or AI OFF, optionally with a customer's number.", {
          reason: "invalid_number",
        });
      }
      result = "invalid_number";
    } else {
      customer = target.phone;
      const shown = formatPhoneForDisplay(target.phone);
      if (req.on) {
        await deps.saveConversation({ client_id: client.id, phone: target.phone, mode: "ai", ai_turns: 0 });
        result = "customer_on";
        await tell(
          client.ai_enabled
            ? `The assistant will answer ${shown}'s next text.`
            : `The assistant will answer ${shown}'s next text once it's on. Text AI ON to turn it on.`,
        );
      } else {
        const existing = await deps.getConversation(client.id, target.phone);
        await deps.saveConversation({
          client_id: client.id,
          phone: target.phone,
          mode: "off",
          ai_turns: existing?.ai_turns ?? 0,
        });
        result = "customer_off";
        await tell(`The assistant won't reply to ${shown}. Their texts will come to you until you text AI ON ${target.phone.slice(2)}.`);
      }
    }
  }

  await deps.logEvent({
    client_id: client.id,
    type: "command.received",
    contact_phone: customer,
    twilio_sid: req.messageSid,
    status: result,
    body: req.rawBody,
    metadata: { command: req.on ? "AI ON" : "AI OFF", argument: req.argument },
  });
  return result;
}
