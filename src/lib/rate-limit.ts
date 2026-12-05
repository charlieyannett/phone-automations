/**
 * Fixed-window, in-memory rate limiter. Each server instance keeps its own
 * counts, so on Vercel this caps bursts per instance rather than globally:
 * enough to stop a script hammering a form, which is all it's for.
 */
export function createRateLimiter(options: { limit: number; windowMs: number; maxKeys?: number }) {
  const { limit, windowMs, maxKeys = 10_000 } = options;
  const windows = new Map<string, { start: number; count: number }>();

  return {
    /** Count one request for `key`. */
    check(key: string, now = Date.now()): { ok: true } | { ok: false; retryAfterSeconds: number } {
      if (windows.size >= maxKeys) {
        for (const [k, w] of windows) {
          if (now - w.start >= windowMs) windows.delete(k);
        }
        if (windows.size >= maxKeys) windows.clear();
      }

      const current = windows.get(key);
      if (!current || now - current.start >= windowMs) {
        windows.set(key, { start: now, count: 1 });
        return { ok: true };
      }
      if (current.count >= limit) {
        return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((current.start + windowMs - now) / 1000)) };
      }
      current.count += 1;
      return { ok: true };
    },
  };
}

/** Best-effort client IP from the proxy headers Vercel and ngrok set. */
export function getClientIp(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return forwarded || request.headers.get("x-real-ip")?.trim() || "unknown";
}
