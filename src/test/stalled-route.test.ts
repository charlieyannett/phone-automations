import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const handOff = vi.hoisted(() => vi.fn(async () => ({ handedOff: 2, skipped: 0, failed: 0 })));
vi.mock("@/lib/conversations/stalled", () => ({ handOffStalledConversations: handOff }));
vi.mock("@/lib/sms/deps", () => ({ liveMessagingDeps: {} }));
vi.mock("@/lib/conversations/store", () => ({ findStalledConversations: vi.fn(), findPendingSummaries: vi.fn() }));
vi.mock("@/lib/clients/repository", () => ({ getClientById: vi.fn() }));

const { GET } = await import("@/app/api/cron/stalled-conversations/route");

const call = (authorization?: string) =>
  GET(
    new Request("https://app.example.com/api/cron/stalled-conversations", {
      headers: authorization ? { authorization } : {},
    }),
  );

describe("GET /api/cron/stalled-conversations", () => {
  beforeEach(() => vi.stubEnv("CRON_SECRET", "s3cret-value-for-tests"));
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  it("runs the handoff with Vercel's secret", async () => {
    const response = await call("Bearer s3cret-value-for-tests");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ handedOff: 2, skipped: 0, failed: 0 });
    expect(handOff).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, "Bearer wrong", "s3cret-value-for-tests"])("refuses %j", async (authorization) => {
    expect((await call(authorization)).status).toBe(401);
    expect(handOff).not.toHaveBeenCalled();
  });

  it("refuses everything when CRON_SECRET isn't set", async () => {
    vi.stubEnv("CRON_SECRET", "");
    expect((await call("Bearer ")).status).toBe(401);
  });
});
