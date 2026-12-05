import { afterEach, describe, expect, it, vi } from "vitest";

import { fetchWithTimeout } from "@/lib/supabase/admin";

/** A fetch that never answers until its signal aborts. */
const hangingFetch = vi.fn(
  (_input: RequestInfo | URL, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    }),
);

describe("fetchWithTimeout", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("aborts a request that takes longer than the timeout", async () => {
    const started = Date.now();
    await expect(fetchWithTimeout(50, hangingFetch)("https://db.example.com")).rejects.toMatchObject({
      name: "TimeoutError",
    });
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("passes a fast response straight through", async () => {
    const ok = new Response("[]");
    const response = await fetchWithTimeout(1_000, vi.fn(async () => ok))("https://db.example.com", { method: "GET" });
    expect(response).toBe(ok);
  });

  it("keeps the caller's own abort signal working", async () => {
    const controller = new AbortController();
    const pending = fetchWithTimeout(10_000, hangingFetch)("https://db.example.com", { signal: controller.signal });
    controller.abort(new Error("caller cancelled"));
    await expect(pending).rejects.toThrow("caller cancelled");
  });

  it("keeps the other request options", async () => {
    const base = vi.fn(async () => new Response("ok"));
    await fetchWithTimeout(1_000, base)("https://db.example.com", { method: "POST", body: "x" });
    expect(base).toHaveBeenCalledWith("https://db.example.com", expect.objectContaining({ method: "POST", body: "x" }));
  });
});
