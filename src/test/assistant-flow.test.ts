import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AssistantDecision } from "@/lib/ai/assistant";
import { handleInboundSms, type InboundSmsRequest } from "@/lib/sms/inbound";

import { makeClient } from "./fixtures";
import { ASK_REPLY, makeMessagingDeps, NOW } from "./messaging-harness";

const client = makeClient({ ai_enabled: true, ai_profile: { owner_name: "Mike" } });
const OWNER = client.owner_cell;
const JANE = "+19125551234";

const HANDOFF: AssistantDecision = {
  action: "handoff",
  message: "Thanks! I'll have Mike reach out this evening.",
  summary: "Selling a 3-bed in Pooler in about 2 months. Not working with an agent. Evenings after 5.",
  urgent: false,
  label: "Seller lead",
};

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

describe("the AI assistant answers customer texts", () => {
  let h: ReturnType<typeof makeMessagingDeps>;
  const fromJane = (body: string, overrides: Partial<InboundSmsRequest> = {}) =>
    handleInboundSms(text(JANE, body, overrides), h.deps);
  const fromOwner = (body: string) => handleInboundSms(text(OWNER, body), h.deps);
  const toJane = () => h.sent.filter((t) => t.to === JANE);
  const toOwner = () => h.sent.filter((t) => t.to === OWNER);
  const conversation = () => h.conversations.get(`${client.id}:${JANE}`);

  beforeEach(() => {
    h = makeMessagingDeps();
  });

  it("first text: replies from the business number and gives the owner a heads-up", async () => {
    expect(await fromJane("Hi, I'm thinking of selling my house")).toEqual({ kind: "assistant", result: "replied" });

    expect(h.deps.askAssistant).toHaveBeenCalledWith({
      client,
      transcript: [{ from: "customer", text: "Hi, I'm thinking of selling my house" }],
      aiTurns: 0,
    });
    expect(toJane()).toEqual([expect.objectContaining({ from: client.twilio_number, body: ASK_REPLY.message })]);
    expect(h.ofType("sms.outbound").find((e) => e.contact_phone === JANE)?.metadata).toMatchObject({
      purpose: "ai_reply",
      ai_turn: 1,
    });

    expect(toOwner()).toHaveLength(1);
    expect(toOwner()[0].body).toContain("New text from (912) 555-1234:\nHi, I'm thinking of selling my house");
    expect(toOwner()[0].body).toContain("Reply here to take over");
    expect(conversation()).toMatchObject({ mode: "ai", ai_turns: 1 });
  });

  it("later texts: no second heads-up, and the assistant sees the whole conversation", async () => {
    await fromJane("Hi, I'm thinking of selling my house");
    await fromJane("Pooler");

    expect(toOwner()).toHaveLength(1);
    expect(vi.mocked(h.deps.askAssistant).mock.calls[1][0]).toMatchObject({
      aiTurns: 1,
      transcript: [
        { from: "customer", text: "Hi, I'm thinking of selling my house" },
        { from: "business", text: ASK_REPLY.message },
        { from: "customer", text: "Pooler" },
      ],
    });
    expect(conversation()).toMatchObject({ mode: "ai", ai_turns: 2 });
  });

  it("handoff: closing text to the customer, summary to the owner, then the owner handles them", async () => {
    await fromJane("Hi, I'm thinking of selling my house");
    vi.mocked(h.deps.askAssistant).mockResolvedValueOnce(HANDOFF);

    expect(await fromJane("Evenings after 5")).toEqual({ kind: "assistant", result: "handed_off" });
    expect(toJane().at(-1)?.body).toBe(HANDOFF.message);
    expect(toOwner().at(-1)?.body).toBe(
      `🔥 Seller lead: (912) 555-1234\n${HANDOFF.summary}\n\nReply here to text them, or CALL to ring them now.`,
    );
    expect(h.ofType("sms.outbound").at(-1)?.metadata).toMatchObject({ purpose: "lead_summary", customer_phone: JANE });
    expect(conversation()).toMatchObject({ mode: "owner", ai_turns: 2, summary: HANDOFF.summary, handed_off_at: NOW });

    // Her next text goes straight to the owner.
    expect(await fromJane("Great, thanks!")).toEqual({ kind: "message", forwarded: true });
    expect(h.deps.askAssistant).toHaveBeenCalledTimes(2);
  });

  it("an urgent text is handed off straight away, flagged for the owner", async () => {
    vi.mocked(h.deps.askAssistant).mockResolvedValueOnce({
      ...HANDOFF,
      action: "reply",
      urgent: true,
      label: "Burst pipe",
      message: "That sounds urgent. I'm getting Mike now.",
    });

    expect(await fromJane("Pipe burst, water everywhere!!")).toEqual({ kind: "assistant", result: "handed_off" });
    expect(toOwner()).toHaveLength(1);
    expect(toOwner()[0].body).toMatch(/^🚨 URGENT Burst pipe: \(912\) 555-1234/);
  });

  it("hands off after the sixth reply even if the assistant wants to keep going", async () => {
    await h.deps.saveConversation({ client_id: client.id, phone: JANE, mode: "ai", ai_turns: 5 });
    expect(await fromJane("one more thing")).toEqual({ kind: "assistant", result: "handed_off" });
    expect(toOwner().at(-1)?.body).toContain('Texted: "one more thing"');
  });

  it("once the owner replies, the assistant stays quiet for that customer", async () => {
    await fromJane("Hi, I'm thinking of selling my house");
    expect(await fromOwner("Hi Jane, it's Mike. Free to chat at 5?")).toEqual({ kind: "owner_reply", result: "sent" });
    expect(conversation()).toMatchObject({ mode: "owner" });

    expect(await fromJane("Yes 5 works")).toEqual({ kind: "message", forwarded: true });
    expect(h.deps.askAssistant).toHaveBeenCalledTimes(1);
  });

  it("a customer the owner took over gets the assistant again after a quiet week", async () => {
    await h.deps.saveConversation({ client_id: client.id, phone: JANE, mode: "owner", ai_turns: 3 });
    h.conversations.get(`${client.id}:${JANE}`)!.updated_at = new Date(NOW.getTime() - 8 * 24 * 60 * 60 * 1000);

    expect(await fromJane("Hi again, I'm ready to list")).toEqual({ kind: "assistant", result: "replied" });
    expect(vi.mocked(h.deps.askAssistant).mock.calls[0][0].aiTurns).toBe(0);
    expect(conversation()).toMatchObject({ mode: "ai", ai_turns: 1 });
  });

  it("if Claude fails, the text is forwarded to the owner as usual and the error logged", async () => {
    vi.mocked(h.deps.askAssistant).mockRejectedValueOnce(new Error("timeout"));

    expect(await fromJane("Hello?")).toEqual({ kind: "message", forwarded: true });
    expect(toJane()).toHaveLength(0);
    expect(toOwner()[0].body).toContain("Text from (912) 555-1234:\nHello?");
    expect(h.ofType("system.error")[0]).toMatchObject({ body: "timeout", metadata: { stage: "assistant" } });
  });

  it("if the conversation store fails, the text is still forwarded", async () => {
    vi.mocked(h.deps.getConversation).mockRejectedValueOnce(new Error("db down"));
    expect(await fromJane("Hello?")).toEqual({ kind: "message", forwarded: true });
    expect(h.ofType("system.error")[0]).toMatchObject({ metadata: { stage: "assistant_flow" } });
  });

  it("if the reply can't be sent, the owner gets the customer's text instead", async () => {
    vi.mocked(h.deps.sendSms).mockResolvedValueOnce({ status: "failed", sid: null, twilioStatus: null, error: "30006" });
    expect(await fromJane("Hello?")).toEqual({ kind: "message", forwarded: true });
    expect(toOwner().at(-1)?.body).toContain("Text from (912) 555-1234");
  });

  it.each([
    ["the assistant is off", { client: makeClient({ ai_enabled: false }) }],
    ["the client is paused", { client: makeClient({ ai_enabled: true, active: false }) }],
    ["the text is only a photo", { body: "", mediaCount: 1 }],
  ])("forwards instead when %s", async (_label, overrides) => {
    const result = await fromJane((overrides as { body?: string }).body ?? "Hello?", overrides as Partial<InboundSmsRequest>);
    expect(result).toEqual({ kind: "message", forwarded: true });
    expect(h.deps.askAssistant).not.toHaveBeenCalled();
  });

  it("never lets the assistant text someone who opted out", async () => {
    h.optOuts.add(`${client.id}:${JANE}`);
    expect(await fromJane("Hello?")).toEqual({ kind: "message", forwarded: true });
    expect(h.deps.askAssistant).not.toHaveBeenCalled();
    expect(toJane()).toHaveLength(0);
  });

  it("STOP still wins over the assistant", async () => {
    expect(await fromJane("STOP")).toEqual({ kind: "stop" });
    expect(h.deps.askAssistant).not.toHaveBeenCalled();
  });

  it("a plain owner reply after a summary goes to that customer", async () => {
    vi.mocked(h.deps.askAssistant).mockResolvedValueOnce(HANDOFF);
    await fromJane("I'm selling in Pooler, evenings are best");
    expect(await fromOwner("Hi Jane, Mike here. 5:30 ok?")).toEqual({ kind: "owner_reply", result: "sent" });
    expect(toJane().at(-1)?.body).toBe("Hi Jane, Mike here. 5:30 ok?");
  });
});
