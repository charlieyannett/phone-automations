import type { Client } from "@/lib/clients/types";
import { normalizePhone } from "@/lib/phone";
import { hoursAgo, sendAndLog, type MessagingDeps } from "@/lib/sms/messaging";
import { getTemplate, renderTemplate, withOptOutFooter } from "@/lib/templates";

/** Don't send the same number more than one lead reply in this window (stops form abuse). */
export const LEAD_REPLY_COOLDOWN_HOURS = 12;

export type LeadRequest = {
  client: Client;
  name: string | null;
  /** E.164, already checked with isTextablePhone. */
  phone: string;
  message: string | null;
  smsStatusCallbackUrl?: string;
};

export type LeadSuppressReason = "client_inactive" | "lead_is_owner" | "opted_out" | "recently_texted";

export type LeadResult = { text: "sent" | "failed" } | { text: "suppressed"; reason: LeadSuppressReason };

/** Log a website lead and text them from the client's number. */
export async function handleLead(req: LeadRequest, deps: MessagingDeps): Promise<LeadResult> {
  const { client, phone } = req;

  await deps.logEvent({
    client_id: client.id,
    type: "lead.received",
    contact_phone: phone,
    body: req.message,
    metadata: { source: "website_form", name: req.name, message: req.message },
  });

  const reason = await findBlocker(req, deps);
  if (reason) {
    await deps.logEvent({
      client_id: client.id,
      type: "sms.suppressed",
      contact_phone: phone,
      metadata: { purpose: "lead_reply", reason },
    });
    return { text: "suppressed", reason };
  }

  const body = withOptOutFooter(
    renderTemplate(getTemplate(client, "lead_reply"), {
      business_name: client.business_name,
      name: firstName(req.name),
      message: req.message,
    }),
  );
  const result = await sendAndLog(deps, {
    client,
    to: phone,
    body,
    purpose: "lead_reply",
    statusCallback: req.smsStatusCallbackUrl,
  });
  return { text: result.status === "sent" ? "sent" : "failed" };
}

async function findBlocker(req: LeadRequest, deps: MessagingDeps): Promise<LeadSuppressReason | null> {
  const { client, phone } = req;
  if (!client.active) return "client_inactive";
  if (phone === normalizePhone(client.owner_cell)) return "lead_is_owner";
  if (await deps.isOptedOut(client.id, phone)) return "opted_out";
  if (await deps.wasTextedSince(client.id, phone, "lead_reply", hoursAgo(deps, LEAD_REPLY_COOLDOWN_HOURS))) {
    return "recently_texted";
  }
  return null;
}

/** "jane DOE" -> "Jane", so the greeting reads naturally. */
export function firstName(name: string | null): string | null {
  const first = name?.trim().split(/\s+/)[0];
  if (!first) return null;
  return first.charAt(0).toUpperCase() + first.slice(1).toLowerCase();
}
