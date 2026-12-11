/**
 * Regression tests for the second review (of the first review's fixes), 2026-12-11.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { handOffStalledConversations, type StalledDeps } from "@/lib/conversations/stalled";
import { handleInboundSms, type InboundSmsRequest } from "@/lib/sms/inbound";
import { isReaction, quotesRecentOwnerText } from "@/lib/sms/owner-text-guards";

import { makeClient } from "./fixtures";
import { ASK_REPLY, makeMessagingDeps, NOW } from "./messaging-harness";

const client = makeClient({ ai_enabled: true });
const OWNER = client.owner_cell;
const JANE = "+19125551234";
const DAY = 24 * 60 * 60 * 1000;

let sid = 0;
const req = (from: string, body: string, overrides: Partial<InboundSmsRequest> = {}): InboundSmsRequest => ({
  client,
  messageSid: `SMs${++sid}`,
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
const conversation = (phone = JANE) => h.conversations.get(`${client.id}:${phone}`);

beforeEach(() => {
  h = makeMessagingDeps();
});

describe("a text the assistant sets aside for a newer one is never lost", () => {
  const FIRST = "Water heater leaking at 12 Oak St, need someone today";

  it("newer text is a photo: the forward carries the first text too", async () => {
    vi.mocked(h.deps.askAssistant).mockImplementationOnce(async () => {
      expect(await send(JANE, "", { mediaCount: 1 })).toEqual({ kind: "message", forwarded: true });
      return ASK_REPLY;
    });
    expect(await send(JANE, FIRST)).toEqual({ kind: "assistant", result: "superseded" });

    const forward = sentTo(OWNER).at(-1)?.body ?? "";
    expect(forward).toContain(FIRST);
    expect(forward).toContain("[sent a photo or file]");
    expect(sentTo(JANE)).toHaveLength(0);
  });

  it("newer text's Claude call fails: the forward carries both", async () => {
    vi.mocked(h.deps.askAssistant)
      .mockImplementationOnce(async () => {
        await send(JANE, "Please hurry");
        return ASK_REPLY;
      })
      .mockRejectedValueOnce(new Error("overloaded"));

    expect(await send(JANE, FIRST)).toEqual({ kind: "assistant", result: "superseded" });
    expect(sentTo(OWNER).at(-1)?.body).toBe(`Text from (912) 555-1234:\n${FIRST}\nPlease hurry\n\nReply here to answer them.`);
  });

  it("a HELP sent meanwhile doesn't take the first text's place", async () => {
    vi.mocked(h.deps.askAssistant).mockImplementationOnce(async () => {
      await send(JANE, "HELP");
      return ASK_REPLY;
    });
    expect(await send(JANE, FIRST)).toEqual({ kind: "assistant", result: "replied" });
    expect(sentTo(JANE).map((t) => t.body)).toContain(ASK_REPLY.message);
  });

  it("the owner replies while Claude is thinking: the first text goes to the owner", async () => {
    await send(JANE, "Hi");
    vi.mocked(h.deps.askAssistant).mockImplementationOnce(async () => {
      await send(OWNER, "Hi Jane, Mike here");
      return ASK_REPLY;
    });
    expect(await send(JANE, FIRST)).toEqual({ kind: "message", forwarded: true });
    expect(sentTo(OWNER).at(-1)?.body).toContain(FIRST);
  });

  it("the forward doesn't repeat texts the owner already saw", async () => {
    await send(JANE, "First question");
    vi.mocked(h.deps.askAssistant).mockRejectedValueOnce(new Error("down"));
    await send(JANE, "Second question");
    // The texts block has only the new text (what the assistant heard so far follows separately).
    expect(sentTo(OWNER).at(-1)?.body.split("\n\n")[0]).toBe("Text from (912) 555-1234:\nSecond question");
  });
});

describe("reactions and copies in any language", () => {
  it("a Spanish tapback quoting an owner notice is refused, not passed on", async () => {
    await send(OWNER, "DONE 9125559876");
    await send(JANE, "Hi");
    const notice = sentTo(OWNER).find((t) => t.body.startsWith("Review request sent"))!.body;
    const reaction = `Le gusta “${notice}”`;

    expect(await send(OWNER, reaction)).toEqual({ kind: "owner_reply", result: "quoted" });
    expect(sentTo(JANE).filter((t) => t.body.includes("555-9876"))).toHaveLength(0);
  });

  it("a truncated quote still counts", () => {
    expect(quotesRecentOwnerText('A aimé « Text from (912) 555-1111: My address is 14 Oak…»', ["Text from (912) 555-1111:\nMy address is 14 Oak St, gate code 4455"])).toBe(true);
  });

  it.each([
    'Next to “Publix” on Abercorn',
    'Moved to "Thursday 9am" per your request',
    'Up to “$200” depending on size',
    'OK to "leave it at the door"?',
  ])("%j is a normal reply", async (body) => {
    expect(isReaction(body)).toBe(false);
    await send(JANE, "Where are you?");
    expect(await send(OWNER, body)).toEqual({ kind: "owner_reply", result: "sent" });
    expect(sentTo(JANE).at(-1)?.body).toBe(body);
  });

  it("a real Android emoji reaction is still ignored", async () => {
    await send(JANE, "Hi");
    const quoted = sentTo(OWNER).at(-1)!.body;
    expect(await send(OWNER, `👍 to "${quoted}"`)).toEqual({ kind: "owner_reaction" });
  });
});

describe("conversation state", () => {
  it("texts forwarded while the assistant is off for the line keep the owner's conversation active", async () => {
    await send(JANE, "Hi");
    await send(OWNER, "Hi Jane, Mike here");
    await send(OWNER, "AI OFF");
    h.conversations.get(`${client.id}:${JANE}`)!.updated_at = new Date(NOW.getTime() - 6 * DAY);

    const off = makeClient({ ai_enabled: false });
    expect(await send(JANE, "Still coming Tuesday?", { client: off })).toEqual({ kind: "message", forwarded: true });
    expect(conversation()).toMatchObject({ mode: "owner" });
    expect(conversation()!.updated_at).toEqual(NOW);
  });

  it("a text forwarded during an assistant conversation hands it to the owner", async () => {
    await send(JANE, "Hi");
    expect(conversation()).toMatchObject({ mode: "ai" });
    vi.mocked(h.deps.askAssistant).mockRejectedValueOnce(new Error("down"));
    await send(JANE, "Hello?");
    expect(conversation()).toMatchObject({ mode: "owner" });
  });

  it("a blank text changes nothing", async () => {
    await send(JANE, "Hi");
    const before = { ...conversation()! };
    expect(await send(JANE, "  ")).toEqual({ kind: "message", forwarded: false });
    expect(conversation()).toEqual(before);
  });

  it("if the customer's closing text fails at handoff, the owner still gets the summary", async () => {
    vi.mocked(h.deps.askAssistant).mockResolvedValueOnce({ ...ASK_REPLY, action: "handoff", summary: "Leak at 12 Oak", label: "Repair" });
    vi.mocked(h.deps.sendSms).mockResolvedValueOnce({ status: "failed", sid: null, twilioStatus: null, error: "30006" });
    expect(await send(JANE, "Leak at 12 Oak")).toEqual({ kind: "assistant", result: "handed_off" });
    expect(sentTo(OWNER).at(-1)?.body).toContain("Leak at 12 Oak");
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
    vi.mocked(h.deps.askAssistant).mockClear();
  });

  it("a failed summary text stays pending, so the next run re-sends it", async () => {
    vi.mocked(h.deps.sendSms).mockResolvedValueOnce({ status: "failed", sid: null, twilioStatus: null, error: "20429" });
    expect(await handOffStalledConversations(deps)).toEqual({ handedOff: 0, skipped: 0, failed: 1 });
    expect(conversation()).toMatchObject({ mode: "owner", handed_off_at: null });
    expect(conversation()?.summary).toBeTruthy();

    expect(await handOffStalledConversations(deps)).toEqual({ handedOff: 1, skipped: 0, failed: 0 });
    expect(sentTo(OWNER).at(-1)?.body).toContain("Need a fence quote");
    expect(conversation()).toMatchObject({ mode: "owner", handed_off_at: NOW });
  });

  it("doesn't call Claude for a client whose assistant is off, but still tells the owner", async () => {
    vi.mocked(deps.getClient).mockResolvedValue(makeClient({ ai_enabled: false }));
    expect(await handOffStalledConversations(deps)).toEqual({ handedOff: 1, skipped: 0, failed: 0 });
    expect(h.deps.askAssistant).not.toHaveBeenCalled();
    expect(sentTo(OWNER).at(-1)?.body).toContain('They said: "Need a fence quote"');
  });
});
