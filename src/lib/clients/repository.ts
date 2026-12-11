import { normalizePhone } from "@/lib/phone";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";

import { CLIENT_COLUMNS, type Client } from "./types";

/** Find the client that owns a Twilio number (the `To` of an inbound call or text). */
export async function getClientByTwilioNumber(twilioNumber: string): Promise<Client | null> {
  const normalized = normalizePhone(twilioNumber);
  if (!normalized) {
    return null;
  }

  const supabase = createSupabaseAdminClient();
  const { data, error } = await supabase
    .from("clients")
    .select(CLIENT_COLUMNS)
    .eq("twilio_number", normalized)
    .maybeSingle();

  if (error) {
    throw new Error(`Client lookup failed: ${error.message}`);
  }

  return (data as Client | null) ?? null;
}

export async function getClientById(id: string): Promise<Client | null> {
  const supabase = createSupabaseAdminClient();
  const { data, error } = await supabase.from("clients").select(CLIENT_COLUMNS).eq("id", id).maybeSingle();

  if (error) {
    throw new Error(`Client lookup failed: ${error.message}`);
  }

  return (data as Client | null) ?? null;
}

/** Turn the AI assistant on or off for a client (owner's AI ON / AI OFF). */
export async function setAiEnabled(clientId: string, enabled: boolean): Promise<void> {
  const supabase = createSupabaseAdminClient();
  const { error } = await supabase.from("clients").update({ ai_enabled: enabled }).eq("id", clientId);
  if (error) {
    throw new Error(`Updating ai_enabled failed: ${error.message}`);
  }
}
