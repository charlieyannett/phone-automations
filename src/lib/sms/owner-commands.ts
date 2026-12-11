import type { Client } from "@/lib/clients/types";
import { formatPhoneForDisplay, isTextablePhone, normalizePhone } from "@/lib/phone";
import { getTemplate, renderTemplate, withOptOutFooter } from "@/lib/templates";

import { hoursAgo, notifyOwner, sendAndLog, type MessagingDeps } from "./messaging";
import { commandArgument } from "./owner-text-guards";

/** Don't send the same customer a review request more than once in this window. */
export const REVIEW_REQUEST_COOLDOWN_HOURS = 30 * 24;

export type OwnerCommand = { name: "DONE"; argument: string };

/**
 * `DONE 912-555-1234` (any case, optional colon or dash), or a bare `DONE`.
 * "Done, see you Tuesday" or "Done, 12/21 between 8:00-10:00" are replies to
 * a customer: only a bare phone number may follow (see commandArgument).
 */
export function parseOwnerCommand(body: string | null | undefined): OwnerCommand | null {
  const match = /^\s*done\b[\s:,-]*([\s\S]*)$/i.exec(body ?? "");
  const argument = match ? commandArgument(match[1]) : null;
  return argument === null ? null : { name: "DONE", argument };
}

export type DoneResult =
  | "sent"
  | "failed"
  | "invalid_number"
  | "client_inactive"
  | "no_review_link"
  | "opted_out"
  | "recently_sent";

export type OwnerCommandRequest = {
  client: Client;
  command: OwnerCommand;
  messageSid: string;
  rawBody: string;
  smsStatusCallbackUrl?: string;
};

/**
 * `DONE <phone>`: text that customer the review request, then tell the
 * owner what happened. Every outcome is logged as `command.received`.
 */
export async function handleDoneCommand(req: OwnerCommandRequest, deps: MessagingDeps): Promise<DoneResult> {
  const { client } = req;
  const customer = normalizePhone(req.command.argument);
  const shown = customer ? formatPhoneForDisplay(customer) : null;

  let result: DoneResult;
  let notice: string;

  if (!customer || !isTextablePhone(customer) || customer === normalizePhone(client.owner_cell)) {
    result = "invalid_number";
    notice = "Couldn't read that number. Text DONE and the customer's 10-digit number, like: DONE 9125551234";
  } else if (!client.active) {
    result = "client_inactive";
    notice = `Automated texts are paused for ${client.business_name}, so no review request was sent to ${shown}.`;
  } else if (!client.google_review_link) {
    result = "no_review_link";
    notice = `No Google review link is set up for ${client.business_name}, so no review request was sent to ${shown}.`;
  } else if (await deps.isOptedOut(client.id, customer)) {
    result = "opted_out";
    notice = `${shown} has opted out of texts from ${client.business_name}, so no review request was sent.`;
  } else if (
    await deps.wasTextedSince(client.id, customer, "review_request", hoursAgo(deps, REVIEW_REQUEST_COOLDOWN_HOURS))
  ) {
    result = "recently_sent";
    notice = `${shown} already got a review request in the last 30 days, so it wasn't sent again.`;
  } else {
    const body = withOptOutFooter(
      renderTemplate(getTemplate(client, "review_request"), {
        business_name: client.business_name,
        review_link: client.google_review_link,
      }),
    );
    const sent = await sendAndLog(deps, {
      client,
      to: customer,
      body,
      purpose: "review_request",
      statusCallback: req.smsStatusCallbackUrl,
      metadata: { command_sid: req.messageSid },
    });
    result = sent.status === "sent" ? "sent" : "failed";
    notice =
      result === "sent"
        ? `Review request sent to ${shown}.`
        : `Couldn't send the review request to ${shown}. Check that the number is right and try again.`;
  }

  await deps.logEvent({
    client_id: client.id,
    type: "command.received",
    contact_phone: customer,
    twilio_sid: req.messageSid,
    status: result,
    body: req.rawBody,
    metadata: { command: req.command.name, argument: req.command.argument },
  });

  await notifyOwner(deps, {
    client,
    body: notice,
    purpose: "owner_notice",
    statusCallback: req.smsStatusCallbackUrl,
    metadata: { command_sid: req.messageSid },
  });
  return result;
}
