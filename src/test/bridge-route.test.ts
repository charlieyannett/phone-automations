import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { makeClient } from "./fixtures";
import { signedTwilioRequest, TEST_AUTH_TOKEN } from "./signed-request";

const client = makeClient();

vi.mock("@/lib/clients/repository", () => ({
  getClientById: vi.fn(async (id: string) => (id === client.id ? client : null)),
}));

const { POST } = await import("@/app/api/twilio/voice/bridge/route");

const url = (to: string, clientId = client.id) =>
  `https://app.example.com/api/twilio/voice/bridge?${new URLSearchParams({ clientId, to })}`;

function bridge(params: Record<string, string>, to = "+19125551234", options?: Parameters<typeof signedTwilioRequest>[2]) {
  return POST(signedTwilioRequest(url(to), { CallSid: "CA1", To: client.owner_cell, ...params }, options));
}

const HANGUP = '<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>';

describe("POST /api/twilio/voice/bridge", () => {
  beforeEach(() => {
    vi.stubEnv("TWILIO_ACCOUNT_SID", "ACtest");
    vi.stubEnv("TWILIO_AUTH_TOKEN", TEST_AUTH_TOKEN);
    vi.stubEnv("PUBLIC_BASE_URL", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("asks the owner to press 1 before connecting", async () => {
    const xml = await (await bridge({})).text();
    expect(xml).toContain('numDigits="1"');
    expect(xml).toContain("Press 1 to call 9 1 2, 5 5 5, 1 2 3 4.");
    expect(xml).toContain(`action="/api/twilio/voice/bridge?clientId=${client.id}&amp;to=%2B19125551234"`);
    expect(xml).not.toContain("<Dial");
  });

  it("pressing 1 dials the customer showing the business number", async () => {
    const xml = await (await bridge({ Digits: "1" })).text();
    expect(xml).toContain(`<Dial callerId="${client.twilio_number}" answerOnBridge="true" timeout="30"><Number>+19125551234</Number></Dial>`);
  });

  it("any other key hangs up", async () => {
    expect(await (await bridge({ Digits: "2" })).text()).toBe(HANGUP);
  });

  it("never dials the owner's own cell", async () => {
    expect(await (await bridge({ Digits: "1" }, client.owner_cell)).text()).toBe(HANGUP);
  });

  it("rejects an unsigned request", async () => {
    expect((await bridge({ Digits: "1" }, "+19125551234", { noSignature: true })).status).toBe(403);
  });
});
