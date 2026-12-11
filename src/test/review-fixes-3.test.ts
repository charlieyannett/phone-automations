/**
 * Regression tests for the third review (of the second review's fixes), 2026-12-11.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { handOffStalledConversations, type StalledDeps } from "@/lib/conversations/stalled";
import { collectUnanswered } from "@/lib/conversations/store";
import { handleInboundSms, type InboundSmsRequest } from "@/lib/sms/inbound";

import { makeClient } from "./fixtures";
import { ASK_REPLY, makeMessagingDeps, NOW } from "./messaging-harness";

const client = makeClient({ ai_enabled: true });
const OWNER = client.owner_cell;
const JANE = "+19125551234";
const BOB = "+19125559876";

let sid = 0;
const req = (from: string, body: string, overrides: Partial<InboundSmsRequest> = {}): InboundSmsRequest => ({
  client,
  messageSid: `SMt${++sid}`,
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
const failOwnerTextsOnce = () =>
  vi.mocked(h.deps.sendSms).mockImplementationOnce(async () => ({ status: "failed", sid: null, twilioStatus: null, error: "20429" }));

beforeEach(() => {
  h = makeMessagingDeps();
});

describe("another customer's number never reaches the latest customer", () => {
  beforeEach(async () => {
    // Bob texted the business last week: a known customer, but not a recent thread.
    await h.deps.logEvent({ client_id: client.id, type: "sms.inbound", contact_phone: BOB, twilio_sid: "SMold", body: "Thanks for coming out" });
    // Jane's text is forwarded (assistant off), so a plain reply goes to her.
    await send(JANE, "Are you free Friday?", { client: makeClient({ ai_enabled: false }) });
  });

  it.each([
    "Done with 9125559876",
    "DONE for 912-555-9876 thanks",
    "Done. 9125559876 thanks",
    "Done! (912) 555-9876 thx",
    "DONE #9125559876",
    "Done 5559876 thanks",
    "AI off for 9125559876",
    "Call 9125559876 back please",
  ])("%j is refused with a note", async (body) => {
    expect(await send(OWNER, body)).toEqual({ kind: "owner_reply", result: "malformed_command" });
    expect(sentTo(JANE)).toHaveLength(0);
    expect(sentTo(OWNER).at(-1)?.body).toMatch(/^Nothing was sent\./);
  });

  it("a plain reply naming another customer's number is refused", async () => {
    expect(await send(OWNER, "Sure. Also tell 912-555-9876 I said hi")).toEqual({
      kind: "owner_reply",
      result: "other_customer_number",
    });
    expect(sentTo(JANE)).toHaveLength(0);
    expect(sentTo(OWNER).at(-1)?.body).toContain("another customer's number in it, (912) 555-9876");
  });

  it("the last 7 digits of another customer's number are refused too", async () => {
    expect(await send(OWNER, "Ask 555-9876 about us")).toEqual({ kind: "owner_reply", result: "other_customer_number" });
    expect(sentTo(JANE)).toHaveLength(0);
  });

  it.each([
    "Done! Call me at 912-555-0100 if anything leaks", // the owner's own cell
    "Yes, Friday works. Our office line is 912-555-4444", // nobody the business has dealt with
    "Is 912-555-1234 the best number for you?", // Jane's own number
  ])("%j goes through", async (body) => {
    expect(await send(OWNER, body)).toEqual({ kind: "owner_reply", result: "sent" });
    expect(sentTo(JANE).at(-1)?.body).toBe(body);
  });

  it("starting with the customer's number is a deliberate choice, so other numbers may follow", async () => {
    expect(await send(OWNER, "9125551234 Bob at 912-555-9876 can vouch for us")).toEqual({ kind: "owner_reply", result: "sent" });
  });
});

describe("reactions in locales with other quote marks", () => {
  beforeEach(async () => {
    await send(OWNER, "DONE 9125559876");
    await send(JANE, "Hi");
  });

  const notice = "Review request sent to (912) 555-9876.";
  it.each([
    `„${notice}“ gefällt mir`,
    `Gillade ”${notice}”`,
    `Polubiono „${notice}”`,
    `「${notice}」に“いいね！”しました`,
    `‹${notice}› aimé`,
  ])("%j is refused", async (reaction) => {
    expect(sentTo(OWNER).some((t) => t.body === notice)).toBe(true);
    expect(await send(OWNER, reaction)).toEqual({ kind: "owner_reply", result: "quoted" });
    expect(sentTo(JANE).filter((t) => t.body.includes("555-9876"))).toHaveLength(0);
  });

  it("a German reaction to the latest customer's own forward is refused", async () => {
    const forward = sentTo(OWNER).at(-1)!.body;
    expect(await send(OWNER, `„${forward}“ gefällt mir`)).toEqual({ kind: "owner_reply", result: "quoted" });
  });
});

describe("normal replies that repeat a customer's words go through", () => {
  it("quoting the customer's address back", async () => {
    await send(JANE, "My address is 123 Oak Street, see you then");
    const body = 'Confirming "123 Oak Street" - see you then';
    expect(await send(OWNER, body)).toEqual({ kind: "owner_reply", result: "sent" });
    expect(sentTo(JANE).at(-1)?.body).toBe(body);
  });

  it("a common phrase another customer used earlier", async () => {
    await send(JANE, "Sounds good, see you tomorrow!");
    await send(BOB, "Can you come Thursday at 10?");
    // Jane's conversation was days ago; Bob is the only recent one.
    vi.mocked(h.deps.recentThreads).mockResolvedValueOnce([{ phone: BOB, at: NOW, kind: "customer" }]);
    expect(await send(OWNER, "Sounds good, see you tomorrow!")).toEqual({ kind: "owner_reply", result: "sent" });
    expect(sentTo(BOB).at(-1)?.body).toBe("Sounds good, see you tomorrow!");
  });
});

describe("no customer text is lost or forwarded out of order", () => {
  const FIRST = "Water heater leaking at 12 Oak St";

  it("a set-aside text still reaches the owner when the owner replied before the newer text was forwarded", async () => {
    await send(JANE, "Hi");
    vi.mocked(h.deps.askAssistant)
      .mockImplementationOnce(async () => {
        await send(JANE, "Please hurry");
        return ASK_REPLY;
      })
      .mockImplementationOnce(async () => {
        await send(OWNER, "Hi Jane, Mike here");
        return ASK_REPLY;
      });

    expect(await send(JANE, FIRST)).toEqual({ kind: "assistant", result: "superseded" });
    const forward = ownerForwards().at(-1)?.body ?? "";
    expect(forward).toContain(`${FIRST}\nPlease hurry`);
  });

  it("a blank text doesn't take over answering the text before it", async () => {
    vi.mocked(h.deps.askAssistant).mockImplementationOnce(async () => {
      await send(JANE, "", { mediaCount: 0 });
      return ASK_REPLY;
    });
    expect(await send(JANE, "Need someone today, basement flooding")).toEqual({ kind: "assistant", result: "replied" });
    expect(sentTo(JANE).at(-1)?.body).toBe(ASK_REPLY.message);
  });

  it("a forward never includes texts newer than the one it's for, and the next forward doesn't repeat it", () => {
    const rows = [
      { type: "sms.inbound", contact_phone: JANE, twilio_sid: "SMB", body: "BBB second" },
      { type: "sms.inbound", contact_phone: JANE, twilio_sid: "SMA", body: "AAA first" },
      { type: "sms.outbound", contact_phone: JANE, metadata: { purpose: "ai_reply", in_reply_to: "SM0" } },
      { type: "sms.inbound", contact_phone: JANE, twilio_sid: "SM0", body: "Hi" },
    ];
    expect(collectUnanswered(rows, JANE, "SMA")).toEqual([]);
    const afterForwardA = [
      { type: "sms.outbound", contact_phone: OWNER, metadata: { purpose: "customer_forward", customer_phone: JANE, in_reply_to: "SMA" } },
      ...rows,
    ];
    expect(collectUnanswered(afterForwardA, JANE, "SMB")).toEqual([]);
  });

  it("two texts during a Claude outage reach the owner once, in order", async () => {
    vi.mocked(h.deps.askAssistant)
      .mockImplementationOnce(async () => {
        // The second text arrives while the first is still with Claude.
        await h.deps.logEvent({ client_id: client.id, type: "sms.inbound", contact_phone: JANE, twilio_sid: "SMB", body: "BBB second" });
        throw new Error("timeout");
      })
      .mockRejectedValueOnce(new Error("timeout"));

    expect(await send(JANE, "AAA first")).toEqual({ kind: "assistant", result: "superseded" });
    await send(JANE, "BBB second", { messageSid: "SMB" });
    expect(ownerForwards().map((t) => t.body.split("\n\n")[0])).toEqual(["Text from (912) 555-1234:\nAAA first\nBBB second"]);
  });

  it("a long earlier text can't push the newest one out of the forward", async () => {
    const long = "x".repeat(1100);
    vi.mocked(h.deps.askAssistant)
      .mockImplementationOnce(async () => {
        await send(JANE, "URGENT: gas smell now");
        return ASK_REPLY;
      })
      .mockRejectedValueOnce(new Error("down"));

    await send(JANE, long);
    const forward = ownerForwards().at(-1)?.body ?? "";
    expect(forward).toContain("URGENT: gas smell now");
    expect(forward.length).toBeLessThan(1600);
  });

  it("a newer text's urgent handoff covers the older one: no stray forward", async () => {
    await send(JANE, "Hi");
    vi.mocked(h.deps.askAssistant)
      .mockImplementationOnce(async () => {
        await send(JANE, "BBB it's flooding");
        return ASK_REPLY;
      })
      .mockResolvedValueOnce({ ...ASK_REPLY, action: "handoff", urgent: true, summary: "AAA leak and BBB flooding", label: "Leak" });

    expect(await send(JANE, "AAA leak in kitchen")).toEqual({ kind: "assistant", result: "superseded" });
    expect(sentTo(OWNER).at(-1)?.body).toMatch(/^🚨 URGENT Leak/);
    expect(ownerForwards()).toHaveLength(0);
  });
});

describe("a bare Yes is an ordinary reply", () => {
  it("a quick Yes after another text takes over answering it, and the assistant keeps the conversation", async () => {
    await send(JANE, "Hi");
    vi.mocked(h.deps.askAssistant).mockImplementationOnce(async () => {
      expect(await send(JANE, "Yes")).toEqual({ kind: "assistant", result: "replied" });
      return ASK_REPLY;
    });
    expect(await send(JANE, "Tuesday at 3 works")).toEqual({ kind: "assistant", result: "superseded" });
    expect(conversation()).toMatchObject({ mode: "ai" });
    expect(ownerForwards()).toHaveLength(0);
  });

  it("a Yes set aside for a newer text is carried in that text's forward", async () => {
    vi.mocked(h.deps.askAssistant)
      .mockImplementationOnce(async () => {
        await send(JANE, "but only after 2pm");
        return ASK_REPLY;
      })
      .mockRejectedValueOnce(new Error("down"));

    expect(await send(JANE, "Yes")).toEqual({ kind: "assistant", result: "superseded" });
    expect(ownerForwards().at(-1)?.body).toContain("Yes\nbut only after 2pm");
  });

  it("a YES that re-subscribed an opted-out customer isn't forwarded later", async () => {
    await send(JANE, "STOP");
    await send(JANE, "YES");
    vi.mocked(h.deps.askAssistant).mockRejectedValueOnce(new Error("down"));
    await send(JANE, "hello");
    expect(ownerForwards().at(-1)?.body.split("\n\n")[0]).toBe("Text from (912) 555-1234:\nhello");
  });
});

describe("the owner gets the conversation when the assistant drops out partway", () => {
  beforeEach(async () => {
    await send(JANE, "Hi my water heater is leaking");
    await send(JANE, "12 Oak St, Pooler, gate code 4455");
  });

  it("a Claude failure mid-conversation forwards what the customer told the assistant", async () => {
    vi.mocked(h.deps.askAssistant).mockRejectedValueOnce(new Error("timeout"));
    await send(JANE, "Tomorrow morning works");

    const forward = ownerForwards().at(-1)?.body ?? "";
    expect(forward).toContain("Tomorrow morning works");
    expect(forward).toContain("The assistant had been texting them.");
    expect(forward).toContain("gate code 4455");
    expect(conversation()).toMatchObject({ mode: "owner" });
    expect(conversation()?.summary).toContain("gate code 4455");
  });

  it("switching the line's assistant off mid-conversation does the same", async () => {
    await send(JANE, "Tomorrow morning works", { client: makeClient({ ai_enabled: false }) });
    expect(ownerForwards().at(-1)?.body).toContain("gate code 4455");
  });

  it("if that forward fails, the conversation stays with the assistant so the stalled job sends a summary", async () => {
    vi.mocked(h.deps.askAssistant).mockRejectedValueOnce(new Error("timeout"));
    failOwnerTextsOnce();
    expect(await send(JANE, "Tomorrow morning works")).toEqual({ kind: "message", forwarded: false });
    expect(conversation()).toMatchObject({ mode: "ai", ai_turns: 2 });

    const deps: StalledDeps = {
      ...h.deps,
      getClient: vi.fn(async () => makeClient({ ai_enabled: false })),
      ...h.stalledLookups,
    };
    expect(await handOffStalledConversations(deps)).toEqual({ handedOff: 1, skipped: 0, failed: 0 });
    expect(sentTo(OWNER).at(-1)?.body).toContain("Tomorrow morning works");
  });
});

describe("conversation state after a forward", () => {
  it("a new customer whose first text is a photo is handed to the owner", async () => {
    await send(JANE, "", { mediaCount: 1 });
    expect(conversation()).toMatchObject({ mode: "owner" });
    expect(await send(JANE, "Can you fix this?")).toEqual({ kind: "message", forwarded: true });
    expect(sentTo(JANE)).toHaveLength(0);
  });

  it("AI ON <number> sent while the line's assistant is off survives that customer's forwarded texts", async () => {
    const off = makeClient({ ai_enabled: false });
    await send(OWNER, "AI ON 9125551234", { client: off });
    expect(conversation()).toMatchObject({ mode: "ai", ai_turns: 0 });

    expect(await send(JANE, "hello?", { client: off })).toEqual({ kind: "message", forwarded: true });
    expect(conversation()).toMatchObject({ mode: "ai", ai_turns: 0 });

    expect(await send(JANE, "anyone there?")).toEqual({ kind: "assistant", result: "replied" });
  });
});

describe("handoff summaries reach the owner", () => {
  it("a failed summary text is tried once more", async () => {
    vi.mocked(h.deps.askAssistant).mockResolvedValueOnce({ ...ASK_REPLY, action: "handoff", summary: "Leak at 12 Oak St, wants 9am", label: "Repair" });
    vi.mocked(h.deps.sendSms)
      .mockImplementationOnce(async (input) => {
        h.sent.push(input); // the closing text to Jane goes out
        return { status: "sent", sid: "SMx", twilioStatus: "queued", error: null };
      })
      .mockImplementationOnce(async () => ({ status: "failed", sid: null, twilioStatus: null, error: "20429" }));

    expect(await send(JANE, "Leak at 12 Oak St")).toEqual({ kind: "assistant", result: "handed_off" });
    expect(sentTo(OWNER).at(-1)?.body).toContain("Leak at 12 Oak St, wants 9am");
  });

  it("if it never gets through, that's logged", async () => {
    vi.mocked(h.deps.askAssistant).mockResolvedValueOnce({ ...ASK_REPLY, action: "handoff", summary: "Leak", label: "Repair" });
    vi.mocked(h.deps.sendSms).mockImplementation(async (input) =>
      input.to === OWNER
        ? { status: "failed", sid: null, twilioStatus: null, error: "20429" }
        : { status: "sent", sid: "SMx", twilioStatus: "queued", error: null },
    );
    await send(JANE, "Leak at 12 Oak St");
    expect(h.ofType("system.error").map((e) => e.metadata?.stage)).toContain("owner_summary_undelivered");
  });
});

describe("stalled-conversation job", () => {
  let deps: StalledDeps;
  beforeEach(async () => {
    deps = {
      ...h.deps,
      getClient: vi.fn(async () => client),
      ...h.stalledLookups,
    };
    await send(JANE, "Need a fence quote");
  });

  it("an error after the handoff (owner opt-out lookup times out) leaves the summary pending, and the next run sends it", async () => {
    vi.mocked(h.deps.isOptedOut).mockRejectedValueOnce(new Error("Supabase timeout"));
    expect(await handOffStalledConversations(deps)).toEqual({ handedOff: 0, skipped: 0, failed: 1 });
    expect(conversation()).toMatchObject({ mode: "owner", handed_off_at: null });
    expect(await handOffStalledConversations(deps)).toEqual({ handedOff: 1, skipped: 0, failed: 0 });
    expect(sentTo(OWNER).at(-1)?.body).toContain("Need a fence quote");
  });

  it("a customer text while the summary is failing carries the summary to the owner", async () => {
    await send(JANE, "45 Oak St, gate code 4455");
    let forwarded = "";
    vi.mocked(h.deps.sendSms).mockImplementationOnce(async () => {
      // The customer texts while the summary send is failing.
      await send(JANE, "Hello?");
      forwarded = sentTo(OWNER).at(-1)?.body ?? "";
      return { status: "failed", sid: null, twilioStatus: null, error: "20429" };
    });
    expect(await handOffStalledConversations(deps)).toEqual({ handedOff: 0, skipped: 0, failed: 1 });
    expect(forwarded).toContain("Hello?");
    expect(forwarded).toContain("gate code 4455");
    expect(conversation()).toMatchObject({ mode: "owner", handed_off_at: NOW });
    // Delivered with the forward, so nothing left to re-send.
    expect(await handOffStalledConversations(deps)).toEqual({ handedOff: 0, skipped: 0, failed: 0 });
  });

  it("stops taking new conversations when it runs out of time", async () => {
    await send(BOB, "Need a gutter quote");
    let clock = NOW.getTime();
    vi.mocked(h.deps.sendSms).mockImplementation(async (input) => {
      clock += 250_000; // each summary text takes "250 seconds"
      h.sent.push(input);
      return { status: "sent", sid: `SM${h.sent.length}`, twilioStatus: "queued", error: null };
    });
    const result = await handOffStalledConversations({ ...deps, now: () => new Date(clock) });
    expect(result).toEqual({ handedOff: 1, skipped: 0, failed: 0 });
    expect([...h.conversations.values()].filter((c) => c.mode === "ai")).toHaveLength(1);
  });
});
