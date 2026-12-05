import { createClient } from "@supabase/supabase-js";

import { getSupabaseServiceRoleKey, getSupabaseUrl } from "@/lib/env";

/**
 * Longest any single database request may take. Normal requests take
 * ~200 ms. Twilio abandons a webhook after 15 s, and one webhook makes
 * several requests, so a stalled connection must fail fast instead of
 * hanging the call or text.
 */
export const SUPABASE_REQUEST_TIMEOUT_MS = 3_000;

/** fetch that aborts after `timeoutMs`, while still honouring any signal the caller passed. */
export function fetchWithTimeout(timeoutMs: number, baseFetch: typeof fetch = fetch): typeof fetch {
  return (input, init) => {
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    return baseFetch(input, { ...init, signal });
  };
}

/** Service-role client: bypasses RLS. Server-side only (webhooks, API routes). */
export function createSupabaseAdminClient() {
  return createClient(getSupabaseUrl(), getSupabaseServiceRoleKey(), {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
    global: { fetch: fetchWithTimeout(SUPABASE_REQUEST_TIMEOUT_MS) },
  });
}
