import twilio from "twilio";

import { getPublicBaseUrlOverride, getTwilioConfig } from "@/lib/env";

export type TwilioWebhook = {
  /** Form fields Twilio posted (CallSid, From, To, ...). */
  params: Record<string, string>;
  /** The exact URL Twilio requested, as signed. */
  publicUrl: string;
  /** Origin Twilio can reach us at, for building callback URLs. */
  baseUrl: string;
};

function firstHeaderValue(value: string | null) {
  return value?.split(",")[0]?.trim() || null;
}

/**
 * The public base URL Twilio used to reach us. Inside Vercel (or behind ngrok)
 * request.url can differ from what Twilio signed, so prefer PUBLIC_BASE_URL,
 * then the forwarded host headers, then request.url.
 */
export function getPublicBaseUrl(request: Request): string {
  const override = getPublicBaseUrlOverride();
  if (override) {
    return override;
  }

  const url = new URL(request.url);
  const host = firstHeaderValue(request.headers.get("x-forwarded-host")) ?? request.headers.get("host");
  const proto = firstHeaderValue(request.headers.get("x-forwarded-proto")) ?? url.protocol.replace(/:$/, "");

  return host ? `${proto}://${host}` : url.origin;
}

export function getPublicRequestUrl(request: Request): string {
  const url = new URL(request.url);
  return `${getPublicBaseUrl(request)}${url.pathname}${url.search}`;
}

/**
 * Read a Twilio webhook and verify its X-Twilio-Signature. Fails closed:
 * a missing auth token or a bad signature never reaches route logic.
 */
export async function verifyTwilioWebhook(
  request: Request,
): Promise<{ ok: true; webhook: TwilioWebhook } | { ok: false; response: Response }> {
  const config = getTwilioConfig();
  if (!config) {
    console.error("Twilio webhook rejected: TWILIO_AUTH_TOKEN is not configured.");
    return { ok: false, response: new Response("Server misconfigured", { status: 500 }) };
  }

  const signature = request.headers.get("x-twilio-signature");
  if (!signature) {
    return { ok: false, response: new Response("Forbidden", { status: 403 }) };
  }

  let params: Record<string, string>;
  try {
    const form = await request.formData();
    params = {};
    for (const [key, value] of form.entries()) {
      if (typeof value === "string") {
        params[key] = value;
      }
    }
  } catch {
    return { ok: false, response: new Response("Bad request", { status: 400 }) };
  }

  const publicUrl = getPublicRequestUrl(request);
  if (!twilio.validateRequest(config.authToken, signature, publicUrl, params)) {
    console.warn(`Twilio webhook rejected: invalid signature for ${publicUrl}`);
    return { ok: false, response: new Response("Forbidden", { status: 403 }) };
  }

  return { ok: true, webhook: { params, publicUrl, baseUrl: getPublicBaseUrl(request) } };
}
