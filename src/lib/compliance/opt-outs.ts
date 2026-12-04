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
