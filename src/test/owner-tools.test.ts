import { beforeEach, describe, expect, it, vi } from "vitest";

import { spokenNumber } from "@/lib/calls/bridge";
import { handleInboundSms, type InboundSmsRequest } from "@/lib/sms/inbound";
import { parseAiCommand, parseCallCommand } from "@/lib/sms/owner-tools";

import { makeClient } from "./fixtures";
import { makeMessagingDeps } from "./messaging-harness";

const client = makeClient({ ai_enabled: true });
const OWNER = client.owner_cell;
const JANE = "+19125551234";
const BOB = "+19125559876";

let sid = 0;
function text(from: string, body: string, overrides: Partial<InboundSmsRequest> = {}): InboundSmsRequest {
  sid += 1;
  return {
    client,
    messageSid: `SM${sid}`,
    fromRaw: from,
    body,
    smsStatusCallbackUrl: "https://app.example.com/api/twilio/sms/status",
    publicBaseUrl: "https://app.example.com",
    ...overrides,
  };
}

describe("parseCallCommand / parseAiCommand", () => {
  it.each([
    ["CALL", ""],
    ["call", ""],
    ["Call 912-555-1234", "912-555-1234"],
    ["CALL: (912) 555-1234", "(912) 555-1234"],
  ])("%j is CALL %j", (body, argument) => {
    expect(parseCallCommand(body)).toEqual({ argument });
  });

  it.each(["Call me when you're free", "Calling you now", "I'll call tomorrow"])("%j is a reply", (body) => {
    expect(parseCallCommand(body)).toBeNull();
  });

  it.each([
    ["AI ON", true, ""],
    ["ai off", false, ""],
    ["AI on 9125551234", true, "9125551234"],
  ])("%j", (body, on, argument) => {
    expect(parseAiCommand(body)).toEqual({ on, argument });
  });

  it.each(["AI is great", "ai on it", "Aiden"])("%j is a reply", (body) => {
    expect(parseAiCommand(body)).toBeNull();
  });

  it("reads numbers out digit by digit", () => {
    expect(spokenNumber("+19125551234")).toBe("9 1 2, 5 5 5, 1 2 3 4");
  });
});

describe("owner CALL and AI commands", () => {
  let h: ReturnType<typeof makeMessagingDeps>;
  const fromOwner = (body: string, overrides: Partial<InboundSmsRequest> = {}) =>
    handleInboundSms(text(OWNER, body, overrides), h.deps);
  const fromCustomer = (phone: string, body = "Can you come Tuesday?") => handleInboundSms(text(phone, body), h.deps);
  const lastNotice = () => h.sent.filter((t) => t.to === OWNER).at(-1)?.body ?? "";

  beforeEach(() => {
    h = makeMessagingDeps({ askAssistant: vi.fn(async () => ({ action: "reply" as const, message: "Hi!", summary: "", urgent: false, label: "" })) });
  });

  it("CALL rings the owner from the business number and bridges to the latest customer", async () => {
    await fromCustomer(JANE);
    expect(await fromOwner("CALL")).toEqual({ kind: "owner_call", result: "calling" });

    expect(h.calls).toEqual([
      {
        to: OWNER,
        from: client.twilio_number,
        url: `https://app.example.com/api/twilio/voice/bridge?clientId=${client.id}&to=%2B19125551234`,
      },
    ]);
    expect(h.conversations.get(`${client.id}:${JANE}`)).toMatchObject({ mode: "owner" });
    expect(h.ofType("command.received").at(-1)).toMatchObject({
      contact_phone: JANE,
      status: "calling",
      metadata: { command: "CALL", argument: "" },
    });
  });

  it("CALL with a number calls that customer", async () => {
    expect(await fromOwner("call 912-555-9876")).toEqual({ kind: "owner_call", result: "calling" });
    expect(h.calls[0].url).toContain("to=%2B19125559876");
  });

  it("CALL with two customers close together asks which one", async () => {
    await fromCustomer(JANE);
    await fromCustomer(BOB);
    expect(await fromOwner("CALL")).toEqual({ kind: "owner_call", result: "ambiguous" });
    expect(h.calls).toHaveLength(0);
    expect(lastNotice()).toContain("Text CALL and their number: (912) 555-9876 or (912) 555-1234");
  });

  it("CALL with a number it can't read says how to use it", async () => {
    expect(await fromOwner("CALL 91255512")).toEqual({ kind: "owner_call", result: "invalid_number" });
    expect(h.calls).toHaveLength(0);
    expect(lastNotice()).toContain("CALL 9125551234");
  });

  it("a call that can't be started is reported and logged", async () => {
    vi.mocked(h.deps.startCall).mockResolvedValueOnce({ ok: false, error: "21215 geo permission" });
    expect(await fromOwner("CALL 9125559876")).toEqual({ kind: "owner_call", result: "failed" });
    expect(lastNotice()).toContain("Couldn't start the call to (912) 555-9876");
    expect(h.ofType("system.error").at(-1)).toMatchObject({ body: "21215 geo permission" });
  });

  it("\"Call me when you can\" is passed on as a reply, not a call", async () => {
    await fromCustomer(JANE);
    expect(await fromOwner("Call me when you can")).toEqual({ kind: "owner_reply", result: "sent" });
    expect(h.calls).toHaveLength(0);
  });

  it("AI OFF / AI ON switch the assistant for the whole line", async () => {
    expect(await fromOwner("AI OFF")).toEqual({ kind: "owner_ai", result: "off" });
    expect(h.deps.setAiEnabled).toHaveBeenLastCalledWith(client.id, false);
    expect(lastNotice()).toContain("The assistant is off");

    expect(await fromOwner("ai on")).toEqual({ kind: "owner_ai", result: "on" });
    expect(h.deps.setAiEnabled).toHaveBeenLastCalledWith(client.id, true);
    expect(lastNotice()).toContain("The assistant is on");
  });

  it("AI ON <number> hands a customer back to the assistant", async () => {
    await h.deps.saveConversation({ client_id: client.id, phone: JANE, mode: "owner", ai_turns: 4 });
    expect(await fromOwner("AI ON 9125551234")).toEqual({ kind: "owner_ai", result: "customer_on" });
    expect(h.conversations.get(`${client.id}:${JANE}`)).toMatchObject({ mode: "ai", ai_turns: 0 });

    expect(await fromCustomer(JANE, "Still there?")).toEqual({ kind: "assistant", result: "replied" });
  });

  it("AI OFF <number> keeps the assistant away from one customer", async () => {
    expect(await fromOwner("AI OFF 9125551234")).toEqual({ kind: "owner_ai", result: "customer_off" });
    expect(await fromCustomer(JANE)).toEqual({ kind: "message", forwarded: true });
  });
});
