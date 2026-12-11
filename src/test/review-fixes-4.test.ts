/**
 * Regression tests for the fourth review (of the third review's fixes), 2026-12-11.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { handOffStalledConversations, type StalledDeps } from "@/lib/conversations/stalled";
import { handleInboundSms, type InboundSmsRequest } from "@/lib/sms/inbound";
import { malformedCommand, phoneCandidatesIn } from "@/lib/sms/owner-text-guards";

import { makeClient } from "./fixtures";
import { ASK_REPLY, makeMessagingDeps, NOW } from "./messaging-harness";

const client = makeClient({ ai_enabled: true });
const off = makeClient({ ai_enabled: false });
const OWNER = client.owner_cell;
const JANE = "+19125551234";
const BOB = "+19125559876";

let sid = 0;
const req = (from: string, body: string, overrides: Partial<InboundSmsRequest> = {}): InboundSmsRequest => ({
  client,
  messageSid: `SMf${++sid}`,
  fromRaw: from,
  body,
  smsStatusCallbackUrl: "https://app.example.com/api/twilio/sms/status",
  publicBaseUrl: "https://app.example.com",
  ...overrides,
});

let h: ReturnType<typeof makeMessagingDeps>;
const send = (from: string, body: string, overrides: Partial<InboundSmsRequest> = {}) =>
  handleInboundSms(req(from, body, overrides), h.deps);
const sentTo = (phone: string) => h.sent.filter((t) => t.to === phone);
const ownerForwards = () => sentTo(OWNER).filter((t) => t.body.startsWith("Text from"));
const conversation = (phone = JANE) => h.conversations.get(`${client.id}:${phone}`);
const failed = { status: "failed" as const, sid: null, twilioStatus: null, error: "20429" };
const stalledDeps = (): StalledDeps => ({ ...h.deps, ...h.stalledLookups, getClient: vi.fn(async () => client) });

beforeEach(() => {
  h = makeMessagingDeps();
});

describe("phone numbers are found in any format, next to other numbers", () => {
  it.each([
    ["Text Mike 912-555-9876 9am", "+19125559876"],
    ["Bob is at 912 555 9876 2nd floor", "+19125559876"],
    ["Unit 5 (912) 555-9876", "+19125559876"],
    ["Ref +1 912 555 9876 2pm", "+19125559876"],
    ["Ref  912  555  9876", "+19125559876"],
    ["Ref: 912 - 555 - 9876", "+19125559876"],
    ["Ref: 912/555/9876", "+19125559876"],
    ["Ref: 912–555–9876", "+19125559876"],
    ["Ref: 912‑555‑9876", "+19125559876"],
    ["Ref 912.555.9876.", "+19125559876"],
    ["Our numbers:\n912-555-0100\n912-555-9876", "+19125559876"],
    ["ref 91255598769", "+19125559876"],
  ])("%j contains %s", (text, phone) => {
    expect(phoneCandidatesIn(text).exact).toContain(phone);
  });

  it("a 7-digit number next to another number", () => {
    expect(phoneCandidatesIn("Ask 555-9876 3 times").suffixes).toContain("5559876");
  });

  it.each(["Gate code 4455", "ZIP 31405-1234", "See you 12/21 at 8:00-10:00", "$1,250.00 total", "Lot 12, unit 3"])(
    "%j has no phone number",
    (text) => {
      const found = phoneCandidatesIn(text);
      expect([...found.exact, ...found.suffixes]).toEqual([]);
    },
  );
});

describe("another customer's number never reaches the latest customer", () => {
  beforeEach(async () => {
    await h.deps.logEvent({ client_id: client.id, type: "sms.inbound", contact_phone: BOB, twilio_sid: "SMold", body: "Thanks!" });
    await send(JANE, "Are you free Friday?", { client: off });
  });

  it.each([
    "Text Mike 912-555-9876 9am",
    "Sure, Friday. Bob is at 912 555 9876 2nd floor if you need a reference",
    "Ask 555-9876 3 times",
    "Sure. Ref +1 912 555 9876 2pm",
    "Ref  912  555  9876 for a reference",
    "Ref: 912 - 555 - 9876",
    "Ref: 912/555/9876",
    "Ref: 912–555–9876",
    "Our numbers:\n912-555-0100\n912-555-9876",
  ])("%j is refused", async (body) => {
    expect(await send(OWNER, body)).toEqual({ kind: "owner_reply", result: "other_customer_number" });
    expect(sentTo(JANE)).toHaveLength(0);
  });

  it.each([
    "Done! Call me at 912-555-0100\n912-555-9876",
    "Call  912  555  9876 for a reference",
    "Done9125557777",
    "DONE9125557777",
    "Call9125557777",
    "AIOFF9125557777",
  ])("%j is refused as a malformed command", async (body) => {
    expect(await send(OWNER, body)).toEqual({ kind: "owner_reply", result: "malformed_command" });
    expect(sentTo(JANE)).toHaveLength(0);
  });

  it.each([
    "Done! Call me at 912-555-0100 or the office at 912-555-0199",
    "Done! Call me at 912-555-0100 9am-5pm",
    "Gate code 4455, ZIP 31405-1234, see you 12/21 at 8:00-10:00",
    "Calling you in 5",
  ])("%j goes through", async (body) => {
    expect(await send(OWNER, body)).toEqual({ kind: "owner_reply", result: "sent" });
    expect(sentTo(JANE).at(-1)?.body).toBe(body);
  });

  it("the malformed-command note names the command", () => {
    expect(malformedCommand("AIOFF9125557777")).toBe("AI OFF");
  });
});

describe("a newer text covers an older one whose Claude call failed", () => {
  it("the newer text was answered: no forward, the assistant keeps the conversation", async () => {
    await send(JANE, "Hi");
    vi.mocked(h.deps.askAssistant).mockImplementationOnce(async () => {
      await send(JANE, "kitchen sink, 12 Oak St");
      throw new Error("timeout");
    });
    expect(await send(JANE, "water everywhere under the sink")).toEqual({ kind: "assistant", result: "superseded" });
    expect(ownerForwards()).toHaveLength(0);
    expect(conversation()).toMatchObject({ mode: "ai" });
  });

  it("the newer text was an urgent handoff: no stray forward after the summary", async () => {
    await send(JANE, "Hi");
    vi.mocked(h.deps.askAssistant)
      .mockImplementationOnce(async () => {
        await send(JANE, "BBB it's flooding");
        throw new Error("timeout");
      })
      .mockResolvedValueOnce({ ...ASK_REPLY, action: "handoff", urgent: true, summary: "AAA leak and BBB flooding", label: "Leak" });
    expect(await send(JANE, "AAA leak in kitchen")).toEqual({ kind: "assistant", result: "superseded" });
    expect(sentTo(OWNER).at(-1)?.body).toMatch(/^🚨 URGENT Leak/);
    expect(ownerForwards()).toHaveLength(0);
  });

  it("the newer text was a photo: the owner gets the first text once", async () => {
    vi.mocked(h.deps.askAssistant).mockImplementationOnce(async () => {
      await send(JANE, "", { mediaCount: 1 });
      throw new Error("timeout");
    });
    await send(JANE, "AAA what's wrong with this?");
    expect(ownerForwards()).toHaveLength(1);
    expect(ownerForwards()[0].body).toContain("AAA what's wrong with this?\n[sent a photo or file]");
  });
});

describe("a YES that only re-subscribed doesn't take over answering", () => {
  it("a text sent just before STOP then YES is still answered", async () => {
    vi.mocked(h.deps.askAssistant).mockImplementationOnce(async () => {
      await send(JANE, "STOP");
      await send(JANE, "YES");
      return ASK_REPLY;
    });
    expect(await send(JANE, "need a quote for a fence")).toEqual({ kind: "assistant", result: "replied" });
    expect(sentTo(JANE).at(-1)?.body).toBe(ASK_REPLY.message);
  });
});

describe("a handoff summary that never got through is not lost", () => {
  const HANDOFF = { ...ASK_REPLY, action: "handoff" as const, urgent: true, summary: "Burst pipe at 12 Oak St, gate code 4455", label: "Burst pipe" };
  const ownerTexts = (working: boolean) =>
    vi.mocked(h.deps.sendSms).mockImplementation(async (input) => {
      if (input.to === OWNER && !working) return failed;
      h.sent.push(input);
      return { status: "sent", sid: `SM${h.sent.length}`, twilioStatus: "queued", error: null };
    });

  it("it stays pending and rides along with the customer's next forwarded text", async () => {
    vi.mocked(h.deps.askAssistant).mockResolvedValueOnce(HANDOFF);
    ownerTexts(false);
    expect(await send(JANE, "Pipe burst, water everywhere")).toEqual({ kind: "assistant", result: "handed_off" });
    expect(conversation()).toMatchObject({ mode: "owner", handed_off_at: null, summary: `URGENT: ${HANDOFF.summary}` });
    expect(h.ofType("system.error").map((e) => e.metadata?.stage)).toContain("owner_summary_undelivered");

    ownerTexts(true);
    await send(JANE, "Is he on the way?");
    const forward = ownerForwards().at(-1)?.body ?? "";
    expect(forward).toContain("Is he on the way?");
    expect(forward).toContain("From the assistant: URGENT: Burst pipe at 12 Oak St, gate code 4455");
    expect(conversation()).toMatchObject({ handed_off_at: NOW });
  });

  it("or the stalled job re-sends it", async () => {
    vi.mocked(h.deps.askAssistant).mockResolvedValueOnce(HANDOFF);
    ownerTexts(false);
    await send(JANE, "Pipe burst, water everywhere");
    ownerTexts(true);

    expect(await handOffStalledConversations(stalledDeps())).toEqual({ handedOff: 1, skipped: 0, failed: 0 });
    expect(sentTo(OWNER).at(-1)?.body).toMatch(/^🚨 Lead: \(912\) 555-1234\nURGENT: Burst pipe/);
    expect(conversation()).toMatchObject({ handed_off_at: NOW });
    expect(await handOffStalledConversations(stalledDeps())).toEqual({ handedOff: 0, skipped: 0, failed: 0 });
  });

  it("a photo summary that fails is carried by the photo's forward", async () => {
    await send(JANE, "My fence is leaning, 45 Oak St");
    vi.mocked(h.deps.askAssistant).mockResolvedValueOnce({ ...ASK_REPLY, action: "handoff", summary: "Leaning fence at 45 Oak St", label: "Fence" });
    vi.mocked(h.deps.sendSms).mockResolvedValueOnce(failed).mockResolvedValueOnce(failed);
    expect(await send(JANE, "", { mediaCount: 1 })).toEqual({ kind: "message", forwarded: true });
    expect(ownerForwards().at(-1)?.body).toContain("From the assistant: Leaning fence at 45 Oak St");
    expect(conversation()).toMatchObject({ mode: "owner", handed_off_at: NOW });
  });
});

describe("stalled-conversation job", () => {
  beforeEach(async () => {
    await send(JANE, "Need a fence quote");
  });

  it("skips a conversation the customer texts again while the summary is being written", async () => {
    vi.mocked(h.deps.askAssistant).mockImplementationOnce(async () => {
      await h.deps.logEvent({ client_id: client.id, type: "sms.inbound", contact_phone: JANE, twilio_sid: "SMA", body: "120 feet of chain link" });
      return { ...ASK_REPLY, action: "handoff", summary: "Wants a fence quote", label: "Fence" };
    });
    expect(await handOffStalledConversations(stalledDeps())).toEqual({ handedOff: 0, skipped: 1, failed: 0 });
    expect(conversation()).toMatchObject({ mode: "ai" });
    expect(sentTo(OWNER).filter((t) => t.body.startsWith("⏸"))).toHaveLength(0);

    // That text's own turn then answers it as usual.
    expect(await send(JANE, "120 feet of chain link", { messageSid: "SMA" })).toEqual({ kind: "assistant", result: "replied" });
  });

  it("records which text its summary covers, so a later text still reaches the owner", async () => {
    expect(await handOffStalledConversations(stalledDeps())).toEqual({ handedOff: 1, skipped: 0, failed: 0 });
    const summary = h.events.find((e) => e.metadata?.stalled === true)!;
    const firstText = h.events.find((e) => e.type === "sms.inbound" && e.body === "Need a fence quote")!;
    expect(summary.metadata?.in_reply_to).toBe(firstText.twilio_sid);
  });

  it("a handoff saved just before a timeout is still sent by the next run", async () => {
    const claim = h.deps.claimConversation;
    h.deps.claimConversation = vi.fn(async (update, expected) => {
      await claim(update, expected);
      throw new Error("This operation was aborted");
    });
    expect(await handOffStalledConversations(stalledDeps())).toEqual({ handedOff: 0, skipped: 0, failed: 1 });
    expect(conversation()).toMatchObject({ mode: "owner", handed_off_at: null });

    h.deps.claimConversation = claim;
    expect(await handOffStalledConversations(stalledDeps())).toEqual({ handedOff: 1, skipped: 0, failed: 0 });
    expect(sentTo(OWNER).at(-1)?.body).toContain("Need a fence quote");
  });
});
