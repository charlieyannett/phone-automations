import type { TranscriptLine } from "@/lib/ai/assistant";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";

import type { Conversation, ConversationUpdate } from "./types";

export async function getConversation(clientId: string, phone: string): Promise<Conversation | null> {
  const supabase = createSupabaseAdminClient();
  const { data, error } = await supabase
    .from("conversations")
    .select("client_id, phone, mode, ai_turns, summary, handed_off_at, updated_at")
    .eq("client_id", clientId)
    .eq("phone", phone)
    .maybeSingle();

  if (error) {
    throw new Error(`Conversation lookup failed: ${error.message}`);
  }
  if (!data) {
    return null;
  }
  return {
    ...data,
    handed_off_at: data.handed_off_at ? new Date(data.handed_off_at as string) : null,
    updated_at: new Date(data.updated_at as string),
  } as Conversation;
}

export async function saveConversation(update: ConversationUpdate): Promise<void> {
  const supabase = createSupabaseAdminClient();
  const row: Record<string, unknown> = {
    client_id: update.client_id,
    phone: update.phone,
    mode: update.mode,
    ai_turns: update.ai_turns,
  };
  if (update.summary !== undefined) row.summary = update.summary;
  if (update.handed_off_at !== undefined) row.handed_off_at = update.handed_off_at?.toISOString() ?? null;

  const { error } = await supabase.from("conversations").upsert(row, { onConflict: "client_id,phone" });
  if (error) {
    throw new Error(`Saving conversation failed: ${error.message}`);
  }
}

/** Texts the business sent this customer that belong in the assistant's view of the conversation. */
const BUSINESS_PURPOSES = new Set([
  "missed_call_textback",
  "lead_reply",
  "ai_reply",
  "owner_reply",
  "help_reply",
  "start_confirmation",
]);

export async function conversationHistory(clientId: string, phone: string, since: Date): Promise<TranscriptLine[]> {
  const supabase = createSupabaseAdminClient();
  const { data, error } = await supabase
    .from("events")
    .select("type, status, body, metadata, created_at")
    .eq("client_id", clientId)
    .eq("contact_phone", phone)
    .in("type", ["sms.inbound", "sms.outbound", "lead.received"])
    .gte("created_at", since.toISOString())
    .order("created_at", { ascending: false })
    .limit(30);

  if (error) {
    throw new Error(`Conversation history lookup failed: ${error.message}`);
  }

  const lines: TranscriptLine[] = [];
  for (const row of [...(data ?? [])].reverse()) {
    const body = typeof row.body === "string" ? row.body.trim() : "";
    if (!body) continue;
    if (row.type === "sms.inbound") {
      lines.push({ from: "customer", text: body });
      continue;
    }
    if (row.type === "lead.received") {
      lines.push({ from: "customer", text: `(Website form) ${body}` });
      continue;
    }
    const purpose = (row.metadata as Record<string, unknown> | null)?.purpose;
    if (row.status !== "failed" && typeof purpose === "string" && BUSINESS_PURPOSES.has(purpose)) {
      lines.push({ from: "business", text: body });
    }
  }
  return lines;
}
