import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { verifyTwilioWebhook } from "@/lib/twilio/webhook";

import { signedTwilioRequest, TEST_AUTH_TOKEN } from "./signed-request";

const URL_ = "https://app.example.com/api/twilio/voice?foo=bar";
const PARAMS = { CallSid: "CA123", From: "+19125551234", To: "+19125550199" };

describe("verifyTwilioWebhook", () => {
  beforeEach(() => {
    vi.stubEnv("TWILIO_ACCOUNT_SID", "ACtest");
    vi.stubEnv("TWILIO_AUTH_TOKEN", TEST_AUTH_TOKEN);
    vi.stubEnv("PUBLIC_BASE_URL", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("accepts a correctly signed request (public URL from forwarded headers)", async () => {
    const result = await verifyTwilioWebhook(signedTwilioRequest(URL_, PARAMS));

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.webhook.params).toEqual(PARAMS);
      expect(result.webhook.publicUrl).toBe(URL_);
      expect(result.webhook.baseUrl).toBe("https://app.example.com");
    }
  });

  it("uses PUBLIC_BASE_URL when set", async () => {
    vi.stubEnv("PUBLIC_BASE_URL", "https://custom.example.com/");
    const signed = signedTwilioRequest("https://custom.example.com/api/twilio/voice", PARAMS);
    // Even if the forwarded host says something else.
    signed.headers.set("x-forwarded-host", "other.vercel.app");

    const result = await verifyTwilioWebhook(signed);
    expect(result.ok).toBe(true);
  });

  it("rejects a tampered body", async () => {
    const result = await verifyTwilioWebhook(signedTwilioRequest(URL_, PARAMS, { tamper: { From: "+15555550000" } }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.response.status).toBe(403);
    }
  });

  it("rejects a signature made with another account's token", async () => {
    const result = await verifyTwilioWebhook(signedTwilioRequest(URL_, PARAMS, { authToken: "someone-elses-token" }));
    expect(result.ok).toBe(false);
  });

  it("rejects a missing signature", async () => {
    const result = await verifyTwilioWebhook(signedTwilioRequest(URL_, PARAMS, { noSignature: true }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.response.status).toBe(403);
    }
  });

  it("fails closed when the auth token isn't configured", async () => {
    vi.stubEnv("TWILIO_AUTH_TOKEN", "");
    const result = await verifyTwilioWebhook(signedTwilioRequest(URL_, PARAMS));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.response.status).toBe(500);
    }
  });
});
