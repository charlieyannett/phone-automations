import { createSupabaseAdminClient } from "@/lib/supabase/admin";

import type { NewEvent, SmsPurpose } from "./types";

const UNIQUE_VIOLATION = "23505";

/** Append an event. Never throws: logging must not break a live call or text. */
export async function logEvent(event: NewEvent): Promise<void> {
  try {
    const supabase = createSupabaseAdminClient();
    const { error } = await supabase.from("events").insert({ metadata: {}, ...event });
    if (error) {
      console.error(`Failed to log ${event.type} event:`, error.message, event);
    }
  } catch (error) {
    console.error(`Failed to log ${event.type} event:`, error, event);
  }
}

/**
 * Insert an event guarded by a unique index (e.g. one outcome per call).
 * Returns "duplicate" when it already exists; throws on any other error so
 * callers never act (e.g. send a text) without a durable record.
 */
export async function insertEventOnce(event: NewEvent): Promise<"inserted" | "duplicate"> {
  const supabase = createSupabaseAdminClient();
  const { error } = await supabase.from("events").insert({ metadata: {}, ...event });

  if (!error) {
    return "inserted";
  }
  if (error.code === UNIQUE_VIOLATION) {
    return "duplicate";
  }
  throw new Error(`Failed to insert ${event.type} event: ${error.message}`);
}

export async function hasEvent(clientId: string, type: NewEvent["type"], twilioSid: string): Promise<boolean> {
  const supabase = createSupabaseAdminClient();
  const { data, error } = await supabase
    .from("events")
    .select("id")
    .eq("client_id", clientId)
    .eq("type", type)
    .eq("twilio_sid", twilioSid)
    .limit(1);

  if (error) {
    throw new Error(`Event lookup failed: ${error.message}`);
  }
  return (data?.length ?? 0) > 0;
}

export async function hasCallOutcome(clientId: string, callSid: string): Promise<boolean> {
  const supabase = createSupabaseAdminClient();
  const { data, error } = await supabase
    .from("events")
    .select("id")
    .eq("client_id", clientId)
    .eq("twilio_sid", callSid)
    .in("type", ["call.answered", "call.missed"])
    .limit(1);

  if (error) {
    throw new Error(`Call outcome lookup failed: ${error.message}`);
  }
  return (data?.length ?? 0) > 0;
}

/** Did we successfully send this number a text for this purpose since `since`? */
export async function wasTextedSince(
  clientId: string,
  phone: string,
  purpose: SmsPurpose,
  since: Date,
): Promise<boolean> {
  const supabase = createSupabaseAdminClient();
  const { data, error } = await supabase
    .from("events")
    .select("id")
    .eq("client_id", clientId)
    .eq("type", "sms.outbound")
    .eq("contact_phone", phone)
    .eq("metadata->>purpose", purpose)
    .neq("status", "failed")
    .gte("created_at", since.toISOString())
    .limit(1);

  if (error) {
    throw new Error(`Recent text lookup failed: ${error.message}`);
  }
  return (data?.length ?? 0) > 0;
}
