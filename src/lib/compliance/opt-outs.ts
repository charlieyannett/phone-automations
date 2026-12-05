import { createSupabaseAdminClient } from "@/lib/supabase/admin";

/**
 * True if this number texted STOP to this client. Throws if the lookup
 * fails: when in doubt, callers must not send.
 */
export async function isOptedOut(clientId: string, phone: string): Promise<boolean> {
  const supabase = createSupabaseAdminClient();
  const { data, error } = await supabase
    .from("opt_outs")
    .select("phone")
    .eq("client_id", clientId)
    .eq("phone", phone)
    .limit(1);

  if (error) {
    throw new Error(`Opt-out lookup failed: ${error.message}`);
  }
  return (data?.length ?? 0) > 0;
}

/** Record a STOP. Idempotent: a repeat STOP keeps the original row. Throws on failure. */
export async function addOptOut(clientId: string, phone: string, keyword: string): Promise<void> {
  const supabase = createSupabaseAdminClient();
  const { error } = await supabase
    .from("opt_outs")
    .upsert({ client_id: clientId, phone, keyword }, { onConflict: "client_id,phone", ignoreDuplicates: true });

  if (error) {
    throw new Error(`Opt-out insert failed: ${error.message}`);
  }
}

/** Undo a STOP. Returns true if the number was opted out. Throws on failure. */
export async function removeOptOut(clientId: string, phone: string): Promise<boolean> {
  const supabase = createSupabaseAdminClient();
  const { data, error } = await supabase
    .from("opt_outs")
    .delete()
    .eq("client_id", clientId)
    .eq("phone", phone)
    .select("phone");

  if (error) {
    throw new Error(`Opt-out removal failed: ${error.message}`);
  }
  return (data?.length ?? 0) > 0;
}
