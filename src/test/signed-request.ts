import twilio from "twilio";

export const TEST_AUTH_TOKEN = "test-auth-token-0123456789abcdef";

/**
 * Build a request the way Twilio sends it to a Vercel deployment: signed
 * against the public URL, while request.url is the internal one.
 */
export function signedTwilioRequest(
  publicUrl: string,
  params: Record<string, string>,
  options: { authToken?: string; tamper?: Record<string, string>; noSignature?: boolean } = {},
) {
  const url = new URL(publicUrl);
  const signature = twilio.getExpectedTwilioSignature(options.authToken ?? TEST_AUTH_TOKEN, publicUrl, params);
  const body = new URLSearchParams({ ...params, ...options.tamper });

  return new Request(`http://localhost:3000${url.pathname}${url.search}`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "x-forwarded-host": url.host,
      "x-forwarded-proto": url.protocol.replace(":", ""),
      ...(options.noSignature ? {} : { "x-twilio-signature": signature }),
    },
    body,
  });
}
