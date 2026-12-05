import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { MissedCallDeps } from "@/lib/calls/missed-call";

import { makeClient } from "./fixtures";
import { signedTwilioRequest, TEST_AUTH_TOKEN } from "./signed-request";

const client = makeClient();

const fakeDeps = vi.hoisted(() => ({
  hasOwnerAccepted: vi.fn(),
  recordCallOutcome: vi.fn(),
  isOptedOut: vi.fn(),
  wasTextedSince: vi.fn(),
  sendSms: vi.fn(),
  logEvent: vi.fn(),
  now: () => new Date("2026-12-04T15:00:00Z"),
}));

vi.mock("@/lib/calls/deps", () => ({ liveMissedCallDeps: fakeDeps as MissedCallDeps }));
vi.mock("@/lib/clients/repository", () => ({
  getClientByTwilioNumber: vi.fn(async (number: string) => (number === client.twilio_number ? client : null)),
}));
vi.mock("@/lib/events/log", () => ({ logEvent: vi.fn() }));

const { POST } = await import("@/app/api/twilio/voice/text-consent/route");

const PUBLIC_URL = "https://app.example.com/api/twilio/voice/text-consent";

function consent(params: Record<string, string>, options?: Parameters<typeof signedTwilioRequest>[2]) {
  return POST(
    signedTwilioRequest(
      PUBLIC_URL,
      { CallSid: "CA123", From: "+19125551234", To: client.twilio_number, ...params },
      options,
    ),
  );
}

describe("POST /api/twilio/voice/text-consent", () => {
  beforeEach(() => {
    vi.stubEnv("TWILIO_ACCOUNT_SID", "ACtest");
    vi.stubEnv("TWILIO_AUTH_TOKEN", TEST_AUTH_TOKEN);
    vi.stubEnv("PUBLIC_BASE_URL", "");
    fakeDeps.isOptedOut.mockResolvedValue(false);
    fakeDeps.wasTextedSince.mockResolvedValue(false);
    fakeDeps.sendSms.mockResolvedValue({ status: "sent", sid: "SM1", twilioStatus: "queued", error: null });
    fakeDeps.logEvent.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  it("pressed 1: texts the caller and confirms it", async () => {
    const xml = await (await consent({ Digits: "1" })).text();

    expect(xml).toContain("sent you a text");
    expect(fakeDeps.sendSms).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "+19125551234",
        from: client.twilio_number,
        statusCallback: "https://app.example.com/api/twilio/sms/status",
      }),
    );
  });

  it("nothing pressed: no text, polite goodbye", async () => {
    const xml = await (await consent({})).text();

    expect(xml).toContain("Please try us again shortly");
    expect(fakeDeps.sendSms).not.toHaveBeenCalled();
  });

  it("rejects an unsigned request before doing any work", async () => {
    const response = await consent({ Digits: "1" }, { noSignature: true });

    expect(response.status).toBe(403);
    expect(fakeDeps.sendSms).not.toHaveBeenCalled();
  });

  it("still answers Twilio with TwiML if the database is down", async () => {
    fakeDeps.isOptedOut.mockRejectedValue(new Error("db down"));
    vi.spyOn(console, "error").mockImplementation(() => {});

    const response = await consent({ Digits: "1" });
    const xml = await response.text();

    expect(response.status).toBe(200);
    expect(xml).toContain("Please try us again shortly");
    expect(fakeDeps.sendSms).not.toHaveBeenCalled();
  });
});
