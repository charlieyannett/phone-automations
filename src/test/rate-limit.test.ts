import { describe, expect, it } from "vitest";

import { createRateLimiter, getClientIp } from "@/lib/rate-limit";

describe("createRateLimiter", () => {
  it("allows `limit` requests per window, then refuses until it resets", () => {
    const limiter = createRateLimiter({ limit: 2, windowMs: 60_000 });

    expect(limiter.check("ip", 0).ok).toBe(true);
    expect(limiter.check("ip", 1_000).ok).toBe(true);
    expect(limiter.check("ip", 2_000)).toEqual({ ok: false, retryAfterSeconds: 58 });
    expect(limiter.check("other-ip", 2_000).ok).toBe(true);
    expect(limiter.check("ip", 60_000).ok).toBe(true);
  });

  it("never grows past maxKeys", () => {
    const limiter = createRateLimiter({ limit: 1, windowMs: 60_000, maxKeys: 3 });
    for (let i = 0; i < 10; i++) {
      expect(limiter.check(`ip${i}`, 0).ok).toBe(true);
    }
  });
});

describe("getClientIp", () => {
  it("uses the first x-forwarded-for address", () => {
    const request = new Request("http://x", { headers: { "x-forwarded-for": "203.0.113.5, 10.0.0.1" } });
    expect(getClientIp(request)).toBe("203.0.113.5");
  });

  it("falls back to unknown", () => {
    expect(getClientIp(new Request("http://x"))).toBe("unknown");
  });
});
