/**
 * Regression tests for the issues found in the pre-launch review of the AI
 * assistant, owner replies and CALL (2026-12-11).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AssistantDecision } from "@/lib/ai/assistant";
import { handleInboundSms, type InboundSmsRequest } from "@/lib/sms/inbound";
import { commandArgument, isReaction, quotesOurMessage } from "@/lib/sms/owner-text-guards";

import { makeClient } from "./fixtures";
import { ASK_REPLY, makeMessagingDeps, NOW } from "./messaging-harness";

const client = makeClient({ ai_enabled: true, google_review_link: "https://g.page/r/coastal/review" });
const OWNER = client.owner_cell;
const JANE = "+19125551234";
const BOB = "+19125559876";
const DAY = 24 * 60 * 60 * 1000;

let sid = 0;
function text(from: string, body: string, overrides: Partial<InboundSmsRequest> = {}): InboundSmsRequest {
  sid += 1;
  return {
    client,
    messageSid: `SMr${sid}`,
    fromRaw: from,
    body,
    smsStatusCallbackUrl: "https://app.example.com/api/twilio/sms/status",
    publicBaseUrl: "https://app.example.com",
    ...overrides,
  };
}

let h: ReturnType<typeof makeMessagingDeps>;
const send = (from: string, body: string, overrides: Partial<InboundSmsRequest> = {}) =>
  handleInboundSms(text(from, body, overrides), h.deps);
const sentTo = (phone: string) => h.sent.filter((t) => t.to === phone);
const conversation = (phone = JANE) => h.conversations.get(`${client.id}:${phone}`);
const age = (phone: string, days: number) => {
  conversation(phone)!.updated_at = new Date(NOW.getTime() - days * DAY);
};

beforeEach(() => {
  h = makeMessagingDeps();
});

describe("owner commands only take a bare phone number", () => {
  it.each([
    ["Done, 12/21 between 8:00-10:00", "+12218001000"],
    ["Done 12/18 8:30-10:00", "+12188301000"],
    ["Done - 2/14 9:30-11:45", null],
  ])("%j is a reply to the customer, never a review request to a stranger", async (body, stranger) => {
    await send(JANE, "Can you book me in?");
    const result = await send(OWNER, body);

    expect(result).toEqual({ kind: "owner_reply", result: "sent" });
    expect(sentTo(JANE).at(-1)?.body).toBe(body);
    expect(h.ofType("command.received")).toHaveLength(0);
    if (stranger) expect(sentTo(stranger)).toHaveLength(0);
  });

  it("DONE with a number (and a trailing period) is still the review command", async () => {
    expect(await send(OWNER, "DONE 912-555-1234.")).toEqual({ kind: "owner_command", result: "sent" });
    expect(sentTo(JANE)[0].body).toContain("review");
  });

  it.each(["Call 911 if it floods", "Call 911!", "Done 2-3 days"])("%j is passed on as a reply", async (body) => {
    await send(JANE, "How do I book?");
    expect(await send(OWNER, body)).toEqual({ kind: "owner_reply", result: "sent" });
    expect(h.calls).toHaveLength(0);
    expect(sentTo(JANE).at(-1)?.body).toBe(body);
  });

  it.each([
    ["DONE 9125559876 thanks", "DONE"],
    ["CALL 9125559876 now", "CALL"],
    ["AI OFF 9125559876 please", "AI OFF"],
    ["Call (912) 555-0187, ask for Sarah", "CALL"],
  ])("%j (a command, a full number and more words) is refused, never sent to a customer", async (body, command) => {
    await send(JANE, "Hi");
    const toJane = sentTo(JANE).length;
    expect(await send(OWNER, body)).toEqual({ kind: "owner_reply", result: "malformed_command" });
    expect(sentTo(JANE)).toHaveLength(toJane);
    expect(sentTo(BOB)).toHaveLength(0);
    expect(h.calls).toHaveLength(0);
    expect(sentTo(OWNER).at(-1)?.body).toContain(`text just ${command} and the number`);
  });

  it.each([
    ["", ""],
    ["9125551234", "9125551234"],
    ["(912) 555-1234.", "(912) 555-1234"],
    ["12/21 8:00", null],
    ["!", null],
    ["me later", null],
  ])("commandArgument(%j) = %j", (rest, expected) => {
    expect(commandArgument(rest)).toBe(expected);
  });
});

describe("the owner's phone reactions are never passed on", () => {
  const quoted = "“Text from (912) 555-1111:\nMy address is 14 Oak St, gate code 4455\n\nReply here to answer them.”";

  it.each([
    `Liked ${quoted}`,
    `Loved ${quoted}`,
    `Emphasized ${quoted}`,
    `Laughed at ${quoted}`,
    `Reacted 🔥 to ${quoted}`,
    `Removed a heart from ${quoted}`,
    `👍 to "${quoted.slice(1, -1)}"`,
  ])("%j is ignored", async (body) => {
    await send(JANE, "Can you come Tuesday?");
    const before = h.sent.length;
    expect(await send(OWNER, body)).toEqual({ kind: "owner_reaction" });
    expect(h.sent.length).toBe(before);
    expect(isReaction(body)).toBe(true);
  });

  it("a pasted or forwarded copy of one of our texts is refused, with a note", async () => {
    await send(BOB, "Hi");
    expect(await send(OWNER, quoted.slice(1, -1))).toEqual({ kind: "owner_reply", result: "quoted" });
    expect(sentTo(BOB).filter((t) => t.body.includes("gate code"))).toHaveLength(0);
    expect(sentTo(OWNER).at(-1)?.body).toContain("looks like a copy of one of my messages");
    expect(quotesOurMessage("Reply here to text them")).toBe(true);
  });

  it("ordinary replies aren't mistaken for reactions", () => {
    expect(isReaction("Liked the photos, see you Tuesday")).toBe(false);
    expect(isReaction("Questioned whether it needs a permit")).toBe(false);
  });
});

describe("taking over and AI OFF <number> don't quietly expire", () => {
  const aiClient = { ...client };

  it("a customer the owner is texting with isn't grabbed by the assistant after 7 days", async () => {
    vi.mocked(h.deps.askAssistant).mockResolvedValueOnce({ ...ASK_REPLY, action: "handoff", summary: "Sell", label: "Lead" });
    await send(JANE, "I want to sell");
    expect(conversation()).toMatchObject({ mode: "owner" });

    // Six days of back-and-forth: every text keeps the conversation active.
    age(JANE, 6);
    expect(await send(JANE, "Still on for Tuesday?", { client: aiClient })).toEqual({ kind: "message", forwarded: true });
    expect(conversation()!.updated_at).toEqual(NOW);

    age(JANE, 6);
    expect(await send(OWNER, "9125551234 Yes, see you then")).toEqual({ kind: "owner_reply", result: "sent" });
    expect(conversation()).toMatchObject({ mode: "owner" });
    expect(conversation()!.updated_at).toEqual(NOW);

    expect(h.deps.askAssistant).toHaveBeenCalledTimes(1);
  });

  it("AI OFF <number> sticks, however long they're quiet, until AI ON <number>", async () => {
    expect(await send(OWNER, "AI OFF 9125551234")).toEqual({ kind: "owner_ai", result: "customer_off" });
    age(JANE, 30);
    expect(await send(JANE, "Hey it's mom")).toEqual({ kind: "message", forwarded: true });
    expect(h.deps.askAssistant).not.toHaveBeenCalled();

    // Replying to them keeps them off.
    await send(OWNER, "9125551234 Hi mom");
    expect(conversation()).toMatchObject({ mode: "off" });

    expect(await send(OWNER, "AI ON 9125551234")).toEqual({ kind: "owner_ai", result: "customer_on" });
    expect(await send(JANE, "Hello?")).toEqual({ kind: "assistant", result: "replied" });
  });
});

describe("texts that overlap with the assistant thinking", () => {
  it("if the owner takes over while Claude is thinking, the AI reply is dropped and the takeover kept", async () => {
    await send(JANE, "Hi");
    vi.mocked(h.deps.askAssistant).mockImplementationOnce(async () => {
      await send(OWNER, "Hi Jane, Mike here, call you at 5?");
      return ASK_REPLY;
    });

    expect(await send(JANE, "Pooler")).toEqual({ kind: "message", forwarded: true });
    const toJane = sentTo(JANE).map((t) => t.body);
    expect(toJane.at(-1)).toBe("Hi Jane, Mike here, call you at 5?");
    expect(conversation()).toMatchObject({ mode: "owner" });
  });

  it("two quick texts get one reply: the older one steps aside for the newer", async () => {
    vi.mocked(h.deps.askAssistant).mockImplementationOnce(async () => {
      // The customer's second text arrives (and is answered) while the first is still with Claude.
      await send(JANE, "my water heater is leaking");
      return { ...ASK_REPLY, message: "Hi! What can we help with?" };
    });

    expect(await send(JANE, "Hi")).toEqual({ kind: "assistant", result: "superseded" });
    expect(sentTo(JANE).map((t) => t.body)).toEqual([ASK_REPLY.message]);
    expect(sentTo(OWNER)).toHaveLength(1);
    expect(conversation()).toMatchObject({ mode: "ai", ai_turns: 1 });
  });

  it("a STOP that lands while Claude is thinking blocks the reply", async () => {
    vi.mocked(h.deps.askAssistant).mockImplementationOnce(async () => {
      h.optOuts.add(`${client.id}:${JANE}`);
      return ASK_REPLY;
    });
    expect(await send(JANE, "Hi")).toEqual({ kind: "message", forwarded: true });
    expect(sentTo(JANE)).toHaveLength(0);
  });
});

describe("other review fixes", () => {
  it("after the reply is sent, a failure telling the owner doesn't forward the text again", async () => {
    vi.mocked(h.deps.isOptedOut).mockImplementation(async (clientId, phone) => {
      if (phone === OWNER) throw new Error("db blip");
      return h.optOuts.has(`${clientId}:${phone}`);
    });

    expect(await send(JANE, "Hi")).toEqual({ kind: "assistant", result: "replied" });
    expect(sentTo(JANE)).toHaveLength(1);
    expect(h.ofType("system.error").at(-1)).toMatchObject({ metadata: { stage: "assistant_notify" } });
  });

  it("a photo mid-conversation hands it to the owner with a summary of what was gathered", async () => {
    await send(JANE, "Need a fence quote");
    vi.mocked(h.deps.askAssistant).mockResolvedValueOnce({
      ...ASK_REPLY,
      action: "handoff",
      summary: "Fence quote, 45 Oak St Pooler, Saturday morning",
      label: "Fence quote",
    });
    expect(await send(JANE, "Here's the old fence", { mediaCount: 2 })).toEqual({ kind: "assistant", result: "handed_off" });
    expect(sentTo(OWNER).at(-1)?.body).toBe(
      '📷 Fence quote: (912) 555-1234 sent 2 photos with: "Here\'s the old fence"\nFence quote, 45 Oak St Pooler, Saturday morning\n\nReply here to text them, or CALL to ring them now.',
    );
    // The summary was written from a transcript that mentions the photos; nothing was sent to Jane.
    expect(vi.mocked(h.deps.askAssistant).mock.calls[1][0].transcript.at(-1)?.text).toContain("Here's the old fence");
    expect(sentTo(JANE)).toHaveLength(1);
    expect(conversation()).toMatchObject({ mode: "owner", summary: "Fence quote, 45 Oak St Pooler, Saturday morning" });
  });

  it("a photo as the first text is simply forwarded", async () => {
    expect(await send(JANE, "", { mediaCount: 1 })).toEqual({ kind: "message", forwarded: true });
    expect(sentTo(OWNER).at(-1)?.body).toContain("[sent a photo or file]");
    expect(h.deps.askAssistant).not.toHaveBeenCalled();
  });

  it("the assistant reads the whole 7-day conversation", async () => {
    await send(JANE, "Hi");
    expect(h.deps.conversationHistory).toHaveBeenCalledWith(client.id, JANE, new Date(NOW.getTime() - 7 * DAY));
  });

  it("a reply to a review request is shown to the assistant with the request", async () => {
    await send(OWNER, "DONE 9125551234");
    const decision: AssistantDecision = { ...ASK_REPLY, action: "handoff", summary: "Thanked us", label: "Review reply" };
    vi.mocked(h.deps.askAssistant).mockResolvedValueOnce(decision);
    await send(JANE, "Done! You guys were great");

    const transcript = vi.mocked(h.deps.askAssistant).mock.calls[0][0].transcript;
    expect(transcript[0]).toMatchObject({ from: "business" });
    expect(transcript[0].text).toContain("review");
    expect(transcript.at(-1)).toEqual({ from: "customer", text: "Done! You guys were great" });
  });
});
