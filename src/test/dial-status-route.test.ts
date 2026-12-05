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

const { POST } = await import("@/app/api/twilio/voice/dial-status/route");

const PUBLIC_URL = "https://app.example.com/api/twilio/voice/dial-status";

function dialStatus(params: Record<string, string>, options?: Parameters<typeof signedTwilioRequest>[2]) {
  return POST(
    signedTwilioRequest(
      PUBLIC_URL,
      { CallSid: "CA123", From: "+19125551234", To: client.twilio_number, ...params },
      options,
    ),
  );
}

describe("POST /api/twilio/voice/dial-status", () => {
  beforeEach(() => {
    vi.stubEnv("TWILIO_ACCOUNT_SID", "ACtest");
    vi.stubEnv("TWILIO_AUTH_TOKEN", TEST_AUTH_TOKEN);
    vi.stubEnv("PUBLIC_BASE_URL", "");
    fakeDeps.hasOwnerAccepted.mockResolvedValue(false);
    fakeDeps.recordCallOutcome.mockResolvedValue("inserted");
    fakeDeps.isOptedOut.mockResolvedValue(false);
    fakeDeps.wasTextedSince.mockResolvedValue(false);
    fakeDeps.sendSms.mockResolvedValue({ status: "sent", sid: "SM1", twilioStatus: "queued", error: null });
    fakeDeps.logEvent.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  it("no-answer: asks the caller to press 1 for a text and texts nothing yet", async () => {
    const response = await dialStatus({ DialCallStatus: "no-answer" });
    const xml = await response.text();

    expect(response.headers.get("content-type")).toContain("text/xml");
    expect(xml).toContain('action="/api/twilio/voice/text-consent"');
    expect(xml).toContain('actionOnEmptyResult="true"');
    expect(xml).toContain("Press 1 and we'll text you");
    expect(fakeDeps.sendSms).not.toHaveBeenCalled();
  });

  it("no-answer from an opted-out caller: no prompt, no text", async () => {
    fakeDeps.isOptedOut.mockResolvedValue(true);
    const xml = await (await dialStatus({ DialCallStatus: "no-answer" })).text();

    expect(xml).not.toContain("Gather");
    expect(xml).toContain("Please try us again shortly");
    expect(fakeDeps.sendSms).not.toHaveBeenCalled();
  });

  it("completed: hangs up without texting", async () => {
    const xml = await (await dialStatus({ DialCallStatus: "completed" })).text();

    expect(xml).toBe('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
    expect(fakeDeps.sendSms).not.toHaveBeenCalled();
  });

  it("rejects an unsigned request before doing any work", async () => {
    const response = await dialStatus({ DialCallStatus: "no-answer" }, { noSignature: true });

    expect(response.status).toBe(403);
    expect(fakeDeps.recordCallOutcome).not.toHaveBeenCalled();
    expect(fakeDeps.sendSms).not.toHaveBeenCalled();
  });

  it("still answers Twilio with TwiML if the database is down", async () => {
    fakeDeps.recordCallOutcome.mockRejectedValue(new Error("db down"));
    vi.spyOn(console, "error").mockImplementation(() => {});

    const response = await dialStatus({ DialCallStatus: "no-answer" });
    const xml = await response.text();

    expect(response.status).toBe(200);
    expect(xml).toContain("Please try us again shortly");
    expect(fakeDeps.sendSms).not.toHaveBeenCalled();
  });
});
