import { getClientById } from "@/lib/clients/repository";
import { logEvent } from "@/lib/events/log";
import { handleLead } from "@/lib/leads/lead-reply";
import { parseLead, readLeadBody } from "@/lib/leads/parse";
import { createRateLimiter, getClientIp } from "@/lib/rate-limit";
import { liveMessagingDeps } from "@/lib/sms/deps";
import { isUuid } from "@/lib/validation";
import { getPublicBaseUrl } from "@/lib/twilio/webhook";

export const runtime = "nodejs";

// Any site may post: the form lives on each client's own website. This is
// not an authorization boundary (curl ignores CORS); abuse is limited by the
// honeypot, the per-IP limit and the per-number reply cooldown.
const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400",
};

const limiter = createRateLimiter({ limit: 5, windowMs: 10 * 60 * 1000 });

function json(body: Record<string, unknown>, status = 200, headers: Record<string, string> = {}) {
  return Response.json(body, { status, headers: { ...CORS_HEADERS, ...headers } });
}

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

/** Website form webhook: `{ name, phone, message }` as JSON or form fields. Texts the lead right away. */
export async function POST(request: Request, context: { params: Promise<{ clientId: string }> }) {
  const { clientId } = await context.params;
  if (!isUuid(clientId)) {
    return json({ ok: false, error: "Not found." }, 404);
  }

  const limit = limiter.check(`${clientId}:${getClientIp(request)}`);
  if (!limit.ok) {
    return json({ ok: false, error: "Too many requests. Try again later." }, 429, {
      "Retry-After": String(limit.retryAfterSeconds),
    });
  }

  const fields = await readLeadBody(request);
  if (!fields) {
    return json({ ok: false, error: "Send JSON or form fields: name, phone, message." }, 400);
  }

  const lead = parseLead(fields);
  if (!lead.ok) {
    return json({ ok: false, error: lead.error }, 400);
  }
  if (lead.spam) {
    // Look successful so the bot moves on.
    return json({ ok: true });
  }

  const client = await getClientById(clientId).catch((error: unknown) => {
    console.error("Lead client lookup failed:", error);
    return undefined;
  });
  if (client === undefined) {
    return json({ ok: false, error: "Something went wrong. Please call us instead." }, 500);
  }
  if (!client) {
    return json({ ok: false, error: "Not found." }, 404);
  }

  try {
    await handleLead(
      {
        client,
        name: lead.name,
        phone: lead.phone,
        message: lead.message,
        smsStatusCallbackUrl: `${getPublicBaseUrl(request)}/api/twilio/sms/status`,
      },
      liveMessagingDeps,
    );
  } catch (error) {
    console.error("Lead handling failed:", error);
    await logEvent({
      client_id: client.id,
      type: "system.error",
      contact_phone: lead.phone,
      body: error instanceof Error ? error.message : String(error),
      metadata: { stage: "lead_reply", name: lead.name, message: lead.message },
    });
    return json({ ok: false, error: "Something went wrong. Please call us instead." }, 500);
  }

  // Same answer whether or not a text went out, so the form can't be used
  // to find out who has opted out.
  return json({ ok: true });
}
