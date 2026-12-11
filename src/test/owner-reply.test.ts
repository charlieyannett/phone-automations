import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ThreadActivity } from "@/lib/events/types";
import { handleInboundSms, type InboundSmsRequest } from "@/lib/sms/inbound";
import { parseLeadingNumber } from "@/lib/sms/owner-reply";

import { makeClient } from "./fixtures";
import { makeMessagingDeps, NOW } from "./messaging-harness";

const client = makeClient();
const OWNER = client.owner_cell;
const ALICE = "+19125551234";
const BOB = "+19125559876";

function text(from: string, body: string, overrides: Partial<InboundSmsRequest> = {}): InboundSmsRequest {
  return {
    client,
    messageSid: `SM-${from}-${body.length}`,
    fromRaw: from,
    body,
    smsStatusCallbackUrl: "https://app.example.com/api/twilio/sms/status",
    ...overrides,
  };
}

const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60 * 1000);

describe("parseLeadingNumber", () => {
  it.each([
    ["9125559876 On my way", "9125559876", "On my way"],
    ["912-555-9876 On my way", "912-555-9876", "On my way"],
    ["(912) 555-9876: be there at 3", "(912) 555-9876", "be there at 3"],
    ["+1 912 555 9876 - hi", "+1 912 555 9876", "hi"],
    ["19125559876 hi", "19125559876", "hi"],
    ["912.555.9876", "912.555.9876", ""],
  ])("%j", (body, number, message) => {
    expect(parseLeadingNumber(body)).toEqual({ number, message });
  });

  it.each(["On my way", "3pm works", "2 people coming", "912555 hi", "91255598761 hi"])("%j has no leading number", (body) => {
    expect(parseLeadingNumber(body)).toBeNull();
  });
});

describe("owner replies go out from the business number", () => {
  let h: ReturnType<typeof makeMessagingDeps>;

  beforeEach(() => {
    h = makeMessagingDeps();
  });

  const customerTexts = (from: string, body = "Can you come Tuesday?") => handleInboundSms(text(from, body), h.deps);
  const ownerTexts = (body: string, overrides: Partial<InboundSmsRequest> = {}) =>
    handleInboundSms(text(OWNER, body, overrides), h.deps);
  const sentTo = (phone: string) => h.sent.filter((t) => t.to === phone);
  const lastNotice = () => sentTo(OWNER).at(-1)?.body ?? "";

  it("a plain reply goes to the customer who just texted, from the business number", async () => {
    await customerTexts(ALICE);
    const result = await ownerTexts("Yes, Tuesday at 10 works");

    expect(result).toEqual({ kind: "owner_reply", result: "sent" });
    expect(sentTo(ALICE)).toEqual([
      expect.objectContaining({ from: client.twilio_number, body: "Yes, Tuesday at 10 works" }),
    ]);
    expect(h.ofType("sms.outbound").at(-1)).toMatchObject({
      contact_phone: ALICE,
      metadata: { purpose: "owner_reply", routed_by: "latest", in_reply_to: expect.any(String) },
    });
    // Only the forward reached the owner: no confirmation on success.
    expect(sentTo(OWNER)).toHaveLength(1);
  });

  it("starting with a number sends to that number, without the number", async () => {
    const result = await ownerTexts("(912) 555-9876: On my way, there at 3");

    expect(result).toEqual({ kind: "owner_reply", result: "sent" });
    expect(sentTo(BOB)).toEqual([expect.objectContaining({ body: "On my way, there at 3" })]);
    expect(h.ofType("sms.outbound").at(-1)).toMatchObject({ metadata: { routed_by: "number" } });
  });

  it("a reply that starts with \"Done\" is passed on, not treated as the DONE command", async () => {
    await customerTexts(ALICE);
    expect(await ownerTexts("Done, see you Tuesday")).toEqual({ kind: "owner_reply", result: "sent" });
    expect(sentTo(ALICE)[0].body).toBe("Done, see you Tuesday");
    expect(h.ofType("command.received")).toHaveLength(0);
  });

  it("with no recent customer, tells the owner how to address one", async () => {
    expect(await ownerTexts("hello?")).toEqual({ kind: "owner_reply", result: "no_recent_customer" });
    expect(h.sent.map((t) => t.to)).toEqual([OWNER]);
    expect(lastNotice()).toContain("Start with their number");
  });

  it("two customers close together: doesn't guess, lists both numbers", async () => {
    await customerTexts(ALICE);
    await customerTexts(BOB);
    const result = await ownerTexts("Yes that works");

    expect(result).toEqual({ kind: "owner_reply", result: "ambiguous" });
    expect(sentTo(ALICE)).toHaveLength(0);
    expect(sentTo(BOB)).toHaveLength(0);
    expect(lastNotice()).toContain("(912) 555-9876 or (912) 555-1234");

    expect(await ownerTexts("9125551234 Yes that works")).toEqual({ kind: "owner_reply", result: "sent" });
    expect(sentTo(ALICE)[0].body).toBe("Yes that works");
  });

  it("after the owner picks a customer, plain replies keep going to them", async () => {
    const threads: ThreadActivity[] = [
      { phone: ALICE, at: minutesAgo(1), kind: "owner" },
      { phone: BOB, at: minutesAgo(3), kind: "customer" },
      { phone: ALICE, at: minutesAgo(5), kind: "customer" },
    ];
    vi.mocked(h.deps.recentThreads).mockResolvedValue(threads);

    expect(await ownerTexts("See you then")).toEqual({ kind: "owner_reply", result: "sent" });
    expect(sentTo(ALICE)).toHaveLength(1);
  });

  it("an older conversation more than 30 minutes before the latest text doesn't block a plain reply", async () => {
    vi.mocked(h.deps.recentThreads).mockResolvedValue([
      { phone: BOB, at: minutesAgo(2), kind: "customer" },
      { phone: ALICE, at: minutesAgo(45), kind: "customer" },
    ]);

    expect(await ownerTexts("Hi Bob")).toEqual({ kind: "owner_reply", result: "sent" });
    expect(sentTo(BOB)).toHaveLength(1);
  });

  it("looks back 72 hours", async () => {
    await ownerTexts("hi");
    expect(h.deps.recentThreads).toHaveBeenCalledWith(client.id, new Date("2026-12-02T15:00:00Z"));
  });

  it("never texts a customer who opted out", async () => {
    await customerTexts(ALICE);
    h.optOuts.add(`${client.id}:${ALICE}`);

    expect(await ownerTexts("Still need us?")).toEqual({ kind: "owner_reply", result: "opted_out" });
    expect(sentTo(ALICE)).toHaveLength(0);
    expect(lastNotice()).toContain("opted out");
  });

  it.each([
    ["9125550100 hi", "the owner's own cell"],
    ["9125550199 hi", "the business number"],
    ["1235551234 hi", "an area code starting with 1"],
  ])("%j (%s) is refused", async (body) => {
    expect(await ownerTexts(body)).toEqual({ kind: "owner_reply", result: "invalid_number" });
    expect(h.sent.map((t) => t.to)).toEqual([OWNER]);
  });

  it("a number with no message is not sent", async () => {
    expect(await ownerTexts("912-555-9876")).toEqual({ kind: "owner_reply", result: "empty" });
    expect(sentTo(BOB)).toHaveLength(0);
    expect(lastNotice()).toContain("Add your message after the number");
  });

  it("a very long reply is not sent", async () => {
    await customerTexts(ALICE);
    expect(await ownerTexts("x".repeat(1001))).toEqual({ kind: "owner_reply", result: "too_long" });
    expect(sentTo(ALICE)).toHaveLength(0);
  });

  it("sends the words of a text with a photo, and says the photo wasn't included", async () => {
    await customerTexts(ALICE);
    expect(await ownerTexts("Here's the quote", { mediaCount: 1 })).toEqual({ kind: "owner_reply", result: "sent" });
    expect(sentTo(ALICE)[0].body).toBe("Here's the quote");
    expect(lastNotice()).toContain("photo wasn't included");
  });

  it("a photo with no words is not sent", async () => {
    await customerTexts(ALICE);
    expect(await ownerTexts("", { mediaCount: 1 })).toEqual({ kind: "owner_reply", result: "empty" });
    expect(sentTo(ALICE)).toHaveLength(0);
    expect(lastNotice()).toContain("Photos can't be passed on");
  });

  it("a failed send is reported to the owner", async () => {
    await customerTexts(ALICE);
    vi.mocked(h.deps.sendSms).mockImplementationOnce(async () => ({
      status: "failed" as const,
      sid: null,
      twilioStatus: null,
      error: "Twilio 30006: landline",
    }));

    expect(await ownerTexts("hello")).toEqual({ kind: "owner_reply", result: "failed" });
    expect(lastNotice()).toContain("Couldn't send your text to (912) 555-1234");
  });

  it("STOP and DONE from the owner still work", async () => {
    expect(await ownerTexts("DONE 9125551234")).toMatchObject({ kind: "owner_command" });
    expect(await ownerTexts("STOP")).toEqual({ kind: "stop" });
  });
});
