import { beforeEach, describe, expect, it, vi } from "vitest";

import { handOffStalledConversations, type StalledDeps } from "@/lib/conversations/stalled";
import { handleInboundSms } from "@/lib/sms/inbound";

import { makeClient } from "./fixtures";
import { makeMessagingDeps, NOW } from "./messaging-harness";

const client = makeClient({ ai_enabled: true });
const OWNER = client.owner_cell;
const JANE = "+19125551234";

describe("conversations the customer stopped replying to", () => {
  let h: ReturnType<typeof makeMessagingDeps>;
  let deps: StalledDeps;

  beforeEach(async () => {
    h = makeMessagingDeps();
    deps = {
      ...h.deps,
      getClient: vi.fn(async (id: string) => (id === client.id ? client : null)),
      findStalledConversations: vi.fn(async () =>
        [...h.conversations.values()].filter((c) => c.mode === "ai" && c.ai_turns > 0),
      ),
    };
    // Jane starts a conversation, gives details, then goes quiet.
    await handleInboundSms({ client, messageSid: "SM1", fromRaw: JANE, body: "Need a quote for a fence" }, h.deps);
    await handleInboundSms({ client, messageSid: "SM2", fromRaw: JANE, body: "45 Oak St, Pooler, Saturday?" }, h.deps);
    vi.mocked(h.deps.askAssistant).mockClear();
  });

  it("sends the owner a summary, texts nothing to the customer, and hands it over", async () => {
    vi.mocked(h.deps.askAssistant).mockResolvedValueOnce({
      action: "handoff",
      message: "(not sent)",
      summary: "Fence quote at 45 Oak St, Pooler. Wants Saturday.",
      urgent: false,
      label: "Fence quote",
    });
    const toJaneBefore = h.sent.filter((t) => t.to === JANE).length;

    expect(await handOffStalledConversations(deps)).toEqual({ handedOff: 1, skipped: 0, failed: 0 });
    expect(h.sent.filter((t) => t.to === JANE)).toHaveLength(toJaneBefore);
    expect(h.sent.at(-1)).toMatchObject({ to: OWNER });
    expect(h.sent.at(-1)?.body).toBe(
      "⏸ Fence quote: (912) 555-1234 (stopped replying)\nFence quote at 45 Oak St, Pooler. Wants Saturday.\n\nReply here to text them, or CALL to ring them now.",
    );
    expect(h.conversations.get(`${client.id}:${JANE}`)).toMatchObject({ mode: "owner", handed_off_at: NOW });
    expect(vi.mocked(h.deps.askAssistant).mock.calls[0][0].aiTurns).toBe(5);
  });

  it("looks for conversations quiet for 30 minutes, 20 at a time", async () => {
    await handOffStalledConversations(deps);
    expect(deps.findStalledConversations).toHaveBeenCalledWith(new Date(NOW.getTime() - 30 * 60 * 1000), 20);
  });

  it("if Claude fails, the owner still gets what the customer said", async () => {
    vi.mocked(h.deps.askAssistant).mockRejectedValueOnce(new Error("overloaded"));
    expect(await handOffStalledConversations(deps)).toEqual({ handedOff: 1, skipped: 0, failed: 0 });
    expect(h.sent.at(-1)?.body).toContain('They said: "Need a quote for a fence / 45 Oak St, Pooler, Saturday?"');
  });

  it("skips a conversation that changed since it was found (no double summary)", async () => {
    const [stale] = await deps.findStalledConversations(NOW, 20);
    vi.mocked(deps.findStalledConversations).mockResolvedValueOnce([{ ...stale, updated_at_raw: "older" }]);
    const before = h.sent.length;
    expect(await handOffStalledConversations(deps)).toEqual({ handedOff: 0, skipped: 1, failed: 0 });
    expect(h.sent.length).toBe(before);
  });

  it("a failure on one conversation is logged and the rest carry on", async () => {
    vi.mocked(h.deps.conversationHistory).mockRejectedValueOnce(new Error("db down"));
    expect(await handOffStalledConversations(deps)).toEqual({ handedOff: 0, skipped: 0, failed: 1 });
    expect(h.ofType("system.error").at(-1)).toMatchObject({ metadata: { stage: "stalled_handoff" } });
  });
});
