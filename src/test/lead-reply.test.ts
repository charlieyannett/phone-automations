import { beforeEach, describe, expect, it, vi } from "vitest";

import { firstName, handleLead, type LeadRequest } from "@/lib/leads/lead-reply";
import { parseLead } from "@/lib/leads/parse";

import { makeClient } from "./fixtures";
import { makeMessagingDeps } from "./messaging-harness";

const client = makeClient();
const LEAD = "+19125551234";

function lead(overrides: Partial<LeadRequest> = {}): LeadRequest {
  return {
    client,
    name: "jane doe",
    phone: LEAD,
    message: "Kitchen sink is leaking",
    smsStatusCallbackUrl: "https://app.example.com/api/twilio/sms/status",
    ...overrides,
  };
}

describe("handleLead", () => {
  let h: ReturnType<typeof makeMessagingDeps>;

  beforeEach(() => {
    h = makeMessagingDeps();
  });

  it("logs the lead and texts them from the client's number", async () => {
    expect(await handleLead(lead(), h.deps)).toEqual({ text: "sent" });

    expect(h.ofType("lead.received")[0]).toMatchObject({
      contact_phone: LEAD,
      body: "Kitchen sink is leaking",
      metadata: { name: "jane doe", message: "Kitchen sink is leaking" },
    });
    expect(h.sent[0]).toEqual({
      to: LEAD,
      from: client.twilio_number,
      body: "Hi Jane, thanks for contacting Coastal Plumbing! We got your message and will get back to you shortly. Reply STOP to opt out.",
      statusCallback: "https://app.example.com/api/twilio/sms/status",
    });
    expect(h.ofType("sms.outbound")[0]).toMatchObject({ status: "queued", metadata: { purpose: "lead_reply" } });
  });

  it("reads naturally without a name", async () => {
    await handleLead(lead({ name: null }), h.deps);
    expect(h.sent[0].body).toMatch(/^Hi, thanks for contacting Coastal Plumbing!/);
  });

  it.each([
    ["client_inactive", { client: makeClient({ active: false }) }],
    ["lead_is_owner", { phone: client.owner_cell }],
  ] as const)("%s: logs the lead, sends nothing", async (reason, overrides) => {
    expect(await handleLead(lead(overrides), h.deps)).toEqual({ text: "suppressed", reason });
    expect(h.ofType("lead.received")).toHaveLength(1);
    expect(h.ofType("sms.suppressed")[0].metadata).toEqual({ purpose: "lead_reply", reason });
    expect(h.sent).toHaveLength(0);
  });

  it("opted_out: sends nothing", async () => {
    h.optOuts.add(`${client.id}:${LEAD}`);
    expect(await handleLead(lead(), h.deps)).toEqual({ text: "suppressed", reason: "opted_out" });
    expect(h.sent).toHaveLength(0);
  });

  it("recently_texted: one lead reply per number per 12 hours", async () => {
    h = makeMessagingDeps({ wasTextedSince: vi.fn(async () => true) });
    expect(await handleLead(lead(), h.deps)).toEqual({ text: "suppressed", reason: "recently_texted" });
    expect(h.deps.wasTextedSince).toHaveBeenCalledWith(client.id, LEAD, "lead_reply", new Date("2026-12-05T03:00:00Z"));
  });

  it("send failure is logged as a system error", async () => {
    h = makeMessagingDeps({
      sendSms: vi.fn(async () => ({ status: "failed" as const, sid: null, twilioStatus: null, error: "boom" })),
    });
    expect(await handleLead(lead(), h.deps)).toEqual({ text: "failed" });
    expect(h.ofType("system.error")).toHaveLength(1);
  });
});

describe("parseLead", () => {
  it("normalizes the phone and trims fields", () => {
    expect(parseLead({ name: "  Jane ", phone: "(912) 555-1234", message: " hi " })).toEqual({
      ok: true,
      spam: false,
      name: "Jane",
      phone: LEAD,
      message: "hi",
    });
  });

  it("name and message are optional; unknown fields are ignored", () => {
    expect(parseLead({ phone: "9125551234", email: "x@example.com" })).toMatchObject({ ok: true, name: null, message: null });
  });

  it.each([
    [{}, "Phone number is required."],
    [{ phone: "" }, "Phone number is required."],
    [{ phone: "12345" }, "Enter a valid US or Canadian mobile number."],
    [{ phone: "+442071234567" }, "Enter a valid US or Canadian mobile number."],
    [{ phone: "9125551234", name: "x".repeat(101) }, "Name is too long."],
    [{ phone: 9125551234 }, "Phone number is required."],
  ])("rejects %j", (fields, error) => {
    expect(parseLead(fields as Record<string, unknown>)).toEqual({ ok: false, error });
  });

  it("flags the honeypot as spam", () => {
    expect(parseLead({ phone: "9125551234", website: "http://spam.example" })).toEqual({ ok: true, spam: true });
  });
});

describe("firstName", () => {
  it.each([
    ["jane doe", "Jane"],
    ["  BOB ", "Bob"],
    ["", null],
    [null, null],
  ])("%j -> %j", (input, expected) => {
    expect(firstName(input)).toBe(expected);
  });
});
