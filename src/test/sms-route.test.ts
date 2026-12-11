import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { makeClient } from "./fixtures";
import { signedTwilioRequest, TEST_AUTH_TOKEN } from "./signed-request";

const client = makeClient();

const handleInboundSms = vi.hoisted(() => vi.fn());
const logEvent = vi.hoisted(() => vi.fn());
vi.mock("@/lib/sms/inbound", () => ({ handleInboundSms }));
vi.mock("@/lib/sms/deps", () => ({ liveMessagingDeps: {} }));
vi.mock("@/lib/events/log", () => ({ logEvent }));
vi.mock("@/lib/clients/repository", () => ({
  getClientByTwilioNumber: vi.fn(async (number: string) => (number === client.twilio_number ? client : null)),
}));

const { POST } = await import("@/app/api/twilio/sms/route");

const PUBLIC_URL = "https://app.example.com/api/twilio/sms";
const EMPTY = '<?xml version="1.0" encoding="UTF-8"?><Response/>';

function sms(params: Record<string, string>, options?: Parameters<typeof signedTwilioRequest>[2]) {
  return POST(
    signedTwilioRequest(
      PUBLIC_URL,
      { MessageSid: "SMin1", From: "+19125551234", To: client.twilio_number, Body: "STOP", ...params },
      options,
    ),
  );
}

describe("POST /api/twilio/sms", () => {
  beforeEach(() => {
    vi.stubEnv("TWILIO_ACCOUNT_SID", "ACtest");
    vi.stubEnv("TWILIO_AUTH_TOKEN", TEST_AUTH_TOKEN);
    vi.stubEnv("PUBLIC_BASE_URL", "");
    handleInboundSms.mockResolvedValue({ kind: "stop" });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  it("hands the text to the handler and answers with empty TwiML", async () => {
    const response = await sms({});

    expect(response.headers.get("content-type")).toContain("text/xml");
    expect(await response.text()).toBe(EMPTY);
    expect(handleInboundSms).toHaveBeenCalledWith(
      {
        client,
        messageSid: "SMin1",
        fromRaw: "+19125551234",
        body: "STOP",
        mediaCount: 0,
        smsStatusCallbackUrl: "https://app.example.com/api/twilio/sms/status",
        publicBaseUrl: "https://app.example.com",
      },
      {},
    );
  });

  it("passes the attachment count through", async () => {
    await sms({ NumMedia: "2" });
    expect(handleInboundSms).toHaveBeenCalledWith(expect.objectContaining({ mediaCount: 2 }), {});
  });

  it("rejects unsigned and tampered requests before doing any work", async () => {
    expect((await sms({}, { noSignature: true })).status).toBe(403);
    expect((await sms({}, { tamper: { Body: "START" } })).status).toBe(403);
    expect(handleInboundSms).not.toHaveBeenCalled();
  });

  it("number with no client: empty TwiML, nothing handled", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await (await sms({ To: "+19125550000" })).text()).toBe(EMPTY);
    expect(handleInboundSms).not.toHaveBeenCalled();
  });

  it("handler crash: still 200 for Twilio, and logs a system error", async () => {
    handleInboundSms.mockRejectedValue(new Error("db down"));
    vi.spyOn(console, "error").mockImplementation(() => {});

    const response = await sms({});

    expect(response.status).toBe(200);
    expect(logEvent).toHaveBeenCalledWith(expect.objectContaining({ type: "system.error", client_id: client.id }));
  });
});
