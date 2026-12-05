import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  handleCallOutcome,
  handleTextConsent,
  type CallOutcomeRequest,
  type MissedCallDeps,
  type TextConsentRequest,
} from "@/lib/calls/missed-call";
import type { NewEvent } from "@/lib/events/types";

import { makeClient } from "./fixtures";

const NOW = new Date("2026-12-04T15:00:00Z");
const CALLER = "+19125551234";

function makeDeps(overrides: Partial<MissedCallDeps> = {}) {
  const events: NewEvent[] = [];
  const outcomes = new Set<string>();

  const deps: MissedCallDeps = {
    hasOwnerAccepted: vi.fn(async () => false),
    recordCallOutcome: vi.fn(async (event: NewEvent) => {
      const key = `${event.client_id}:${event.twilio_sid}`;
      if (outcomes.has(key)) {
        return "duplicate" as const;
      }
      outcomes.add(key);
      events.push(event);
      return "inserted" as const;
    }),
    isOptedOut: vi.fn(async () => false),
    wasTextedSince: vi.fn(async () => false),
    sendSms: vi.fn(async () => ({ status: "sent" as const, sid: "SM123", twilioStatus: "queued", error: null })),
    logEvent: vi.fn(async (event: NewEvent) => {
      events.push(event);
    }),
    now: () => NOW,
    ...overrides,
  };

  return { deps, events };
}

function request(overrides: Partial<CallOutcomeRequest> = {}): CallOutcomeRequest {
  return {
    client: makeClient(),
    callSid: "CA123",
    callerRaw: CALLER,
    source: "dial_action",
    dialCallStatus: "no-answer",
    ...overrides,
  };
}

function consent(overrides: Partial<TextConsentRequest> = {}): TextConsentRequest {
  return {
    client: makeClient(),
    callSid: "CA123",
    callerRaw: CALLER,
    digits: "1",
    smsStatusCallbackUrl: "https://app.example.com/api/twilio/sms/status",
    ...overrides,
  };
}

describe("handleCallOutcome", () => {
  let harness: ReturnType<typeof makeDeps>;

  beforeEach(() => {
    harness = makeDeps();
  });

  it("answered call: logs call.answered and sends nothing", async () => {
    const result = await handleCallOutcome(request({ dialCallStatus: "completed" }), harness.deps);

    expect(result).toEqual({ outcome: "answered", duplicate: false, text: "not_needed" });
    expect(harness.deps.sendSms).not.toHaveBeenCalled();
    expect(harness.events.map((e) => e.type)).toEqual(["call.answered"]);
  });

  it("missed call with the caller on the line: asks them to press 1 and texts nothing yet", async () => {
    const result = await handleCallOutcome(request(), harness.deps);

    expect(result).toEqual({ outcome: "missed", duplicate: false, text: "ask_consent" });
    expect(harness.deps.sendSms).not.toHaveBeenCalled();
    expect(harness.events.map((e) => e.type)).toEqual(["call.missed"]);
  });

  it("records the outcome before anything else, so a failed claim never asks or texts", async () => {
    const { deps } = makeDeps({
      recordCallOutcome: vi.fn(async () => {
        throw new Error("db down");
      }),
    });

    await expect(handleCallOutcome(request(), deps)).rejects.toThrow("db down");
    expect(deps.sendSms).not.toHaveBeenCalled();
  });

  it("a duplicate webhook for the same call is ignored", async () => {
    await handleCallOutcome(request(), harness.deps);
    const second = await handleCallOutcome(request({ source: "status_callback", dialCallStatus: null }), harness.deps);

    expect(second).toEqual({ outcome: "missed", duplicate: true, text: "not_needed" });
    expect(harness.deps.sendSms).not.toHaveBeenCalled();
  });

  it("status-callback fallback: caller hung up while ringing -> missed, never asked, not texted", async () => {
    const result = await handleCallOutcome(
      request({ source: "status_callback", dialCallStatus: null, forwardedLegAnswered: false }),
      harness.deps,
    );

    expect(result).toEqual({ outcome: "missed", duplicate: false, text: "suppressed", reason: "no_consent" });
    expect(harness.deps.sendSms).not.toHaveBeenCalled();
    expect(harness.events.at(-1)).toMatchObject({
      type: "sms.suppressed",
      metadata: { reason: "no_consent", asked: false, call_sid: "CA123" },
    });
  });

  it("never texts an opted-out caller", async () => {
    const { deps, events } = makeDeps({ isOptedOut: vi.fn(async () => true) });
    const result = await handleCallOutcome(request(), deps);

    expect(result).toEqual({ outcome: "missed", duplicate: false, text: "suppressed", reason: "opted_out" });
    expect(deps.sendSms).not.toHaveBeenCalled();
    expect(events.at(-1)).toMatchObject({ type: "sms.suppressed", metadata: { reason: "opted_out" } });
  });

  it("does not text the same caller twice within the cooldown", async () => {
    const { deps } = makeDeps({ wasTextedSince: vi.fn(async () => true) });
    const result = await handleCallOutcome(request(), deps);

    expect(result).toMatchObject({ text: "suppressed", reason: "recently_texted" });
    expect(deps.wasTextedSince).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      CALLER,
      "missed_call_textback",
      new Date("2026-12-04T03:00:00Z"),
    );
    expect(deps.sendSms).not.toHaveBeenCalled();
  });

  it("logs but does not text when the client is inactive", async () => {
    const result = await handleCallOutcome(request({ client: makeClient({ active: false }) }), harness.deps);

    expect(result).toMatchObject({ outcome: "missed", text: "suppressed", reason: "client_inactive" });
    expect(harness.events.map((e) => e.type)).toEqual(["call.missed", "sms.suppressed"]);
    expect(harness.deps.isOptedOut).not.toHaveBeenCalled();
  });

  it("does not text a withheld caller ID", async () => {
    const result = await handleCallOutcome(request({ callerRaw: "+266696687" }), harness.deps);

    expect(result).toMatchObject({ text: "suppressed", reason: "caller_not_textable" });
    expect(harness.deps.sendSms).not.toHaveBeenCalled();
  });

  it("screened call answered by voicemail (owner never pressed 1) is missed", async () => {
    const client = makeClient({ screen_calls: true });
    const result = await handleCallOutcome(request({ client, dialCallStatus: "completed" }), harness.deps);

    expect(harness.deps.hasOwnerAccepted).toHaveBeenCalledWith(client.id, "CA123");
    expect(result).toMatchObject({ outcome: "missed", text: "ask_consent" });
  });

  it("screened call the owner accepted is answered", async () => {
    const { deps } = makeDeps({ hasOwnerAccepted: vi.fn(async () => true) });
    const client = makeClient({ screen_calls: true });
    const result = await handleCallOutcome(request({ client, dialCallStatus: "completed" }), deps);

    expect(result).toMatchObject({ outcome: "answered" });
    expect(deps.sendSms).not.toHaveBeenCalled();
  });

});

describe("handleTextConsent", () => {
  let harness: ReturnType<typeof makeDeps>;

  beforeEach(() => {
    harness = makeDeps();
  });

  it("pressed 1: texts the caller from the client's number and stores the consent", async () => {
    const client = makeClient({ templates: { missed_call: "Hey! {business_name} missed you." } });
    const result = await handleTextConsent(consent({ client }), harness.deps);

    expect(result).toEqual({ text: "sent" });
    expect(harness.deps.sendSms).toHaveBeenCalledWith({
      to: CALLER,
      from: client.twilio_number,
      body: "Hey! Coastal Plumbing missed you. Reply STOP to opt out.",
      statusCallback: "https://app.example.com/api/twilio/sms/status",
    });
    expect(harness.events).toHaveLength(1);
    expect(harness.events[0]).toMatchObject({
      type: "sms.outbound",
      contact_phone: CALLER,
      twilio_sid: "SM123",
      status: "queued",
      metadata: {
        purpose: "missed_call_textback",
        call_sid: "CA123",
        consent: { method: "keypress", digit: "1", at: NOW.toISOString() },
      },
    });
    expect((harness.events[0].metadata?.consent as { prompt: string }).prompt).toContain("Press 1");
  });

  it.each([
    ["nothing pressed", null],
    ["empty Digits", ""],
    ["another key", "2"],
  ])("%s: no text, logged as no_consent", async (_label, digits) => {
    const result = await handleTextConsent(consent({ digits }), harness.deps);

    expect(result).toEqual({ text: "suppressed", reason: "no_consent" });
    expect(harness.deps.sendSms).not.toHaveBeenCalled();
    expect(harness.events).toEqual([
      expect.objectContaining({
        type: "sms.suppressed",
        metadata: expect.objectContaining({ reason: "no_consent", asked: true, digits: digits || null }),
      }),
    ]);
  });

  it("checks opt-outs again before texting", async () => {
    const { deps } = makeDeps({ isOptedOut: vi.fn(async () => true) });
    const result = await handleTextConsent(consent(), deps);

    expect(result).toEqual({ text: "suppressed", reason: "opted_out" });
    expect(deps.sendSms).not.toHaveBeenCalled();
  });

  it("a failed send is logged as failed plus a system.error", async () => {
    const { deps, events } = makeDeps({
      sendSms: vi.fn(async () => ({
        status: "failed" as const,
        sid: null,
        twilioStatus: null,
        error: "Twilio 21610: unsubscribed recipient",
      })),
    });
    const result = await handleTextConsent(consent(), deps);

    expect(result).toEqual({ text: "failed" });
    expect(events.map((e) => [e.type, e.status])).toEqual([
      ["sms.outbound", "failed"],
      ["system.error", undefined],
    ]);
  });
});
