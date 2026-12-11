import { beforeEach, describe, expect, it, vi } from "vitest";

import { handleInboundSms, type InboundSmsRequest } from "@/lib/sms/inbound";
import { parseOwnerCommand } from "@/lib/sms/owner-commands";

import { makeClient } from "./fixtures";
import { makeMessagingDeps } from "./messaging-harness";

const client = makeClient();
const CUSTOMER = "+19125551234";
const OWNER = client.owner_cell;

function inbound(body: string, overrides: Partial<InboundSmsRequest> = {}): InboundSmsRequest {
  return {
    client,
    messageSid: "SMin1",
    fromRaw: CUSTOMER,
    body,
    smsStatusCallbackUrl: "https://app.example.com/api/twilio/sms/status",
    ...overrides,
  };
}

describe("handleInboundSms: compliance keywords", () => {
  let h: ReturnType<typeof makeMessagingDeps>;

  beforeEach(() => {
    h = makeMessagingDeps();
  });

  it("logs every inbound text first", async () => {
    await handleInboundSms(inbound("Is Tuesday ok?"), h.deps);

    expect(h.events[0]).toMatchObject({
      type: "sms.inbound",
      contact_phone: CUSTOMER,
      twilio_sid: "SMin1",
      body: "Is Tuesday ok?",
    });
  });

  it("STOP: adds to the opt-out list, logs it and sends one confirmation", async () => {
    const result = await handleInboundSms(inbound("Stop"), h.deps);

    expect(result).toEqual({ kind: "stop" });
    expect(h.deps.addOptOut).toHaveBeenCalledWith(client.id, CUSTOMER, "STOP");
    expect(h.ofType("optout.stop")).toHaveLength(1);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toMatchObject({ to: CUSTOMER, from: client.twilio_number });
    expect(h.sent[0].body).toContain("unsubscribed");
    expect(h.ofType("sms.outbound")[0].metadata).toMatchObject({ purpose: "stop_confirmation" });
  });

  it("STOP from the owner's cell is still a STOP", async () => {
    await handleInboundSms(inbound("STOP", { fromRaw: OWNER }), h.deps);
    expect(h.deps.addOptOut).toHaveBeenCalledWith(client.id, OWNER, "STOP");
  });

  it("STOP confirmation blocked by Twilio (21610) is not a system error", async () => {
    h = makeMessagingDeps({
      sendSms: vi.fn(async () => ({
        status: "failed" as const,
        sid: null,
        twilioStatus: null,
        error: "Twilio 21610: Attempt to send to unsubscribed recipient",
        errorCode: 21610,
      })),
    });

    await handleInboundSms(inbound("STOP"), h.deps);

    expect(h.ofType("sms.outbound")[0]).toMatchObject({ status: "failed" });
    expect(h.ofType("system.error")).toHaveLength(0);
  });

  it("START: removes the opt-out and confirms", async () => {
    h.optOuts.add(`${client.id}:${CUSTOMER}`);

    const result = await handleInboundSms(inbound("start"), h.deps);

    expect(result).toEqual({ kind: "start" });
    expect(h.optOuts.size).toBe(0);
    expect(h.ofType("optout.start")).toHaveLength(1);
    expect(h.sent[0].body).toContain("subscribed to texts again");
  });

  it("YES re-subscribes someone who is opted out", async () => {
    h.optOuts.add(`${client.id}:${CUSTOMER}`);
    expect(await handleInboundSms(inbound("Yes"), h.deps)).toEqual({ kind: "start" });
    expect(h.optOuts.size).toBe(0);
  });

  it("YES from someone who isn't opted out is an ordinary reply", async () => {
    expect(await handleInboundSms(inbound("yes"), h.deps)).toEqual({ kind: "message", forwarded: true });
    expect(h.deps.removeOptOut).not.toHaveBeenCalled();
    expect(h.sent.map((text) => text.to)).toEqual([OWNER]);
  });

  it("HELP: replies with the help template, including the business number", async () => {
    const result = await handleInboundSms(inbound("HELP"), h.deps);

    expect(result).toEqual({ kind: "help", replied: true });
    expect(h.ofType("optout.help")).toHaveLength(1);
    expect(h.sent[0].body).toBe(
      "Coastal Plumbing: reply here with any question or call us at (912) 555-0199. Msg & data rates may apply. Reply STOP to opt out.",
    );
    expect(h.ofType("sms.outbound")[0].metadata).toMatchObject({ purpose: "help_reply", in_reply_to: "SMin1" });
  });

  it("HELP: doesn't reply twice within 10 minutes", async () => {
    h = makeMessagingDeps({ wasTextedSince: vi.fn(async () => true) });

    expect(await handleInboundSms(inbound("help"), h.deps)).toEqual({ kind: "help", replied: false });
    expect(h.sent).toHaveLength(0);
    expect(h.ofType("optout.help")).toHaveLength(1);
  });

  it("compliance replies still go out when the client is inactive", async () => {
    await handleInboundSms(inbound("HELP", { client: makeClient({ active: false }) }), h.deps);
    expect(h.sent).toHaveLength(1);
  });

  it("uses the client's own template override", async () => {
    const custom = makeClient({ templates: { help: "{business_name} help desk. Reply STOP to opt out." } });
    await handleInboundSms(inbound("info", { client: custom }), h.deps);
    expect(h.sent[0].body).toBe("Coastal Plumbing help desk. Reply STOP to opt out.");
  });

  it("DONE from a customer is just a message", async () => {
    expect(await handleInboundSms(inbound("DONE 9125557777"), h.deps)).toEqual({ kind: "message", forwarded: true });
    expect(h.sent.map((text) => text.to)).toEqual([OWNER]);
  });

  it("ignores a sender it can't read", async () => {
    const result = await handleInboundSms(inbound("hi", { fromRaw: "Anonymous" }), h.deps);
    expect(result).toEqual({ kind: "ignored", reason: "sender_unreadable" });
    expect(h.ofType("sms.inbound")[0].contact_phone).toBeNull();
  });
});

describe("parseOwnerCommand", () => {
  it.each([
    ["DONE 9125551234", "9125551234"],
    ["done (912) 555-1234", "(912) 555-1234"],
    ["Done: 912-555-1234", "912-555-1234"],
    ["  DONE   +19125551234  ", "+19125551234"],
    ["DONE", ""],
  ])("%j -> argument %j", (body, argument) => {
    expect(parseOwnerCommand(body)).toEqual({ name: "DONE", argument });
  });

  it.each(["Doneski", "All done 9125551234", "hello", "", "Done, see you Tuesday", "done!"])("%j is not a command", (body) => {
    expect(parseOwnerCommand(body)).toBeNull();
  });
});

describe("handleInboundSms: owner DONE <phone>", () => {
  let h: ReturnType<typeof makeMessagingDeps>;

  const fromOwner = (body: string, overrides: Partial<InboundSmsRequest> = {}) =>
    inbound(body, { fromRaw: OWNER, ...overrides });

  beforeEach(() => {
    h = makeMessagingDeps();
  });

  it("texts the customer the review request, then confirms to the owner", async () => {
    const result = await handleInboundSms(fromOwner("DONE (912) 555-1234"), h.deps);

    expect(result).toEqual({ kind: "owner_command", result: "sent" });
    expect(h.sent).toHaveLength(2);
    expect(h.sent[0]).toMatchObject({ to: CUSTOMER, from: client.twilio_number });
    expect(h.sent[0].body).toBe(
      "Thanks for choosing Coastal Plumbing! If you have a minute, we'd really appreciate a quick review: https://g.page/r/coastal/review Reply STOP to opt out.",
    );
    expect(h.sent[1]).toMatchObject({ to: OWNER, body: "Review request sent to (912) 555-1234." });

    expect(h.ofType("command.received")[0]).toMatchObject({
      contact_phone: CUSTOMER,
      status: "sent",
      twilio_sid: "SMin1",
      metadata: { command: "DONE" },
    });
    expect(h.ofType("sms.outbound").map((event) => event.metadata?.purpose)).toEqual(["review_request", "owner_notice"]);
  });

  it.each([
    ["DONE", "invalid_number", "Couldn't read that number"],
    ["DONE 5551234", "invalid_number", "Couldn't read that number"],
    ["DONE 9125550100", "invalid_number", "Couldn't read that number"], // the owner's own cell
  ])("%j -> %s", async (body, status, notice) => {
    const result = await handleInboundSms(fromOwner(body), h.deps);

    expect(result).toEqual({ kind: "owner_command", result: status });
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].to).toBe(OWNER);
    expect(h.sent[0].body).toContain(notice);
  });

  it("no review link: tells the owner instead of sending", async () => {
    const noLink = makeClient({ google_review_link: null });
    const result = await handleInboundSms(fromOwner("DONE 9125551234", { client: noLink }), h.deps);

    expect(result).toEqual({ kind: "owner_command", result: "no_review_link" });
    expect(h.sent.map((text) => text.to)).toEqual([OWNER]);
    expect(h.sent[0].body).toContain("No Google review link");
  });

  it("opted-out customer: tells the owner instead of sending", async () => {
    h.optOuts.add(`${client.id}:${CUSTOMER}`);
    const result = await handleInboundSms(fromOwner("DONE 9125551234"), h.deps);

    expect(result).toEqual({ kind: "owner_command", result: "opted_out" });
    expect(h.sent.map((text) => text.to)).toEqual([OWNER]);
  });

  it("already asked in the last 30 days: doesn't send again", async () => {
    h = makeMessagingDeps({ wasTextedSince: vi.fn(async () => true) });
    const result = await handleInboundSms(fromOwner("DONE 9125551234"), h.deps);

    expect(result).toEqual({ kind: "owner_command", result: "recently_sent" });
    expect(h.deps.wasTextedSince).toHaveBeenCalledWith(
      client.id,
      CUSTOMER,
      "review_request",
      new Date("2026-11-05T15:00:00Z"),
    );
    expect(h.sent.map((text) => text.to)).toEqual([OWNER]);
  });

  it("inactive client: tells the owner texts are paused", async () => {
    const paused = makeClient({ active: false });
    const result = await handleInboundSms(fromOwner("DONE 9125551234", { client: paused }), h.deps);

    expect(result).toEqual({ kind: "owner_command", result: "client_inactive" });
    expect(h.sent[0].body).toContain("paused");
  });

  it("send failure: logs a system error and tells the owner", async () => {
    h = makeMessagingDeps({
      sendSms: vi
        .fn()
        .mockResolvedValueOnce({ status: "failed", sid: null, twilioStatus: null, error: "Twilio 30034: blocked", errorCode: 30034 })
        .mockResolvedValue({ status: "sent", sid: "SM2", twilioStatus: "queued", error: null }),
    });

    const result = await handleInboundSms(fromOwner("DONE 9125551234"), h.deps);

    expect(result).toEqual({ kind: "owner_command", result: "failed" });
    expect(h.ofType("system.error")).toHaveLength(1);
    expect(vi.mocked(h.deps.sendSms).mock.calls[1][0].body).toContain("Couldn't send the review request");
  });

  it("an ordinary text from the owner is a reply, never forwarded to themselves", async () => {
    const result = await handleInboundSms(fromOwner("thanks"), h.deps);
    expect(result).toEqual({ kind: "owner_reply", result: "no_recent_customer" });
    expect(h.sent.map((text) => text.to)).toEqual([OWNER]);
    expect(h.sent[0].body).not.toContain("Text from");
  });
});

describe("handleInboundSms: customer messages are forwarded to the owner", () => {
  let h: ReturnType<typeof makeMessagingDeps>;

  beforeEach(() => {
    h = makeMessagingDeps();
  });

  it("forwards the text with the customer's number, from the business number", async () => {
    const result = await handleInboundSms(inbound("  Can you come Tuesday?  "), h.deps);

    expect(result).toEqual({ kind: "message", forwarded: true });
    expect(h.sent).toEqual([
      {
        to: OWNER,
        from: client.twilio_number,
        body: "Text from (912) 555-1234:\nCan you come Tuesday?\n\nReply here to answer them.",
        statusCallback: "https://app.example.com/api/twilio/sms/status",
      },
    ]);
    expect(h.ofType("sms.outbound")[0]).toMatchObject({
      contact_phone: OWNER,
      metadata: { purpose: "customer_forward", customer_phone: CUSTOMER, in_reply_to: "SMin1" },
    });
  });

  it("mentions attachments, and forwards a photo with no text", async () => {
    await handleInboundSms(inbound("", { mediaCount: 1 }), h.deps);
    await handleInboundSms(inbound("Here's the leak", { mediaCount: 3 }), h.deps);

    expect(h.sent[0].body).toBe("Text from (912) 555-1234:\n[sent a photo or file]\n\nReply here to answer them.");
    expect(h.sent[1].body).toContain("Here's the leak\n[sent 3 photos or files]");
    expect(h.ofType("sms.inbound")[0].metadata).toMatchObject({ media_count: 1 });
  });

  it("doesn't forward an empty text", async () => {
    expect(await handleInboundSms(inbound("   "), h.deps)).toEqual({ kind: "message", forwarded: false });
    expect(h.sent).toHaveLength(0);
  });

  it("shortens very long messages", async () => {
    await handleInboundSms(inbound("x".repeat(1500)), h.deps);
    expect(h.sent[0].body).toContain(`${"x".repeat(1000)}…`);
    expect(h.sent[0].body).not.toContain("x".repeat(1001));
  });

  it("still forwards when the client is inactive", async () => {
    await handleInboundSms(inbound("hello", { client: makeClient({ active: false }) }), h.deps);
    expect(h.sent.map((text) => text.to)).toEqual([OWNER]);
  });

  it("skips the forward if the owner's cell has opted out", async () => {
    h.optOuts.add(`${client.id}:${OWNER}`);
    expect(await handleInboundSms(inbound("hello"), h.deps)).toEqual({ kind: "message", forwarded: false });
    expect(h.sent).toHaveLength(0);
  });

  it("a failed forward is logged as a system error", async () => {
    h = makeMessagingDeps({
      sendSms: vi.fn(async () => ({ status: "failed" as const, sid: null, twilioStatus: null, error: "Twilio 30034: blocked", errorCode: 30034 })),
    });
    expect(await handleInboundSms(inbound("hello"), h.deps)).toEqual({ kind: "message", forwarded: false });
    expect(h.ofType("system.error")).toHaveLength(1);
  });

  it("STOP and HELP are not forwarded", async () => {
    await handleInboundSms(inbound("STOP"), h.deps);
    await handleInboundSms(inbound("HELP"), h.deps);
    expect(h.sent.every((text) => text.to === CUSTOMER)).toBe(true);
  });
});
