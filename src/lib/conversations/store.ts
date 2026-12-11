import type { TranscriptLine } from "@/lib/ai/assistant";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";

import { BUSINESS_PURPOSES, type Conversation, type ConversationUpdate } from "./types";

const UNIQUE_VIOLATION = "23505";
const COLUMNS = "client_id, phone, mode, ai_turns, summary, handed_off_at, updated_at";

function toConversation(row: Record<string, unknown>): Conversation {
  return {
    client_id: row.client_id as string,
    phone: row.phone as string,
    mode: row.mode as Conversation["mode"],
    ai_turns: Number(row.ai_turns),
    summary: (row.summary as string | null) ?? null,
    handed_off_at: row.handed_off_at ? new Date(row.handed_off_at as string) : null,
    updated_at: new Date(row.updated_at as string),
    updated_at_raw: row.updated_at as string,
  };
}

function toRow(update: ConversationUpdate): Record<string, unknown> {
  const row: Record<string, unknown> = {
    client_id: update.client_id,
    phone: update.phone,
    mode: update.mode,
    ai_turns: update.ai_turns,
  };
  if (update.summary !== undefined) row.summary = update.summary;
  if (update.handed_off_at !== undefined) row.handed_off_at = update.handed_off_at?.toISOString() ?? null;
  return row;
}

export async function getConversation(clientId: string, phone: string): Promise<Conversation | null> {
  const supabase = createSupabaseAdminClient();
  const { data, error } = await supabase
    .from("conversations")
    .select(COLUMNS)
    .eq("client_id", clientId)
    .eq("phone", phone)
    .maybeSingle();

  if (error) {
    throw new Error(`Conversation lookup failed: ${error.message}`);
  }
  return data ? toConversation(data) : null;
}

export async function saveConversation(update: ConversationUpdate): Promise<void> {
  const supabase = createSupabaseAdminClient();
  const { error } = await supabase.from("conversations").upsert(toRow(update), { onConflict: "client_id,phone" });
  if (error) {
    throw new Error(`Saving conversation failed: ${error.message}`);
  }
}

export async function claimConversation(update: ConversationUpdate, expectedUpdatedAt: string | null): Promise<boolean> {
  const supabase = createSupabaseAdminClient();

  if (expectedUpdatedAt === null) {
    // There was no row: only one webhook may create it.
    const { error } = await supabase.from("conversations").insert(toRow(update));
    if (!error) return true;
    if (error.code === UNIQUE_VIOLATION) return false;
    throw new Error(`Claiming conversation failed: ${error.message}`);
  }

  const { data, error } = await supabase
    .from("conversations")
    .update(toRow(update))
    .eq("client_id", update.client_id)
    .eq("phone", update.phone)
    .eq("updated_at", expectedUpdatedAt)
    .select("phone");
  if (error) {
    throw new Error(`Claiming conversation failed: ${error.message}`);
  }
  return (data?.length ?? 0) > 0;
}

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
    const metadata = (row.metadata as Record<string, unknown> | null) ?? {};
    const body = typeof row.body === "string" ? row.body.trim() : "";
    if (row.type === "sms.inbound") {
      const media = Number(metadata.media_count ?? 0);
      const note = media > 0 ? `[sent ${media === 1 ? "a photo" : `${media} photos`}]` : "";
      const text = [body, note].filter(Boolean).join(" ");
      if (text) lines.push({ from: "customer", text });
      continue;
    }
    if (!body) continue;
    if (row.type === "lead.received") {
      lines.push({ from: "customer", text: `(Website form) ${body}` });
      continue;
    }
    if (row.status !== "failed" && typeof metadata.purpose === "string" && BUSINESS_PURPOSES.has(metadata.purpose)) {
      lines.push({ from: "business", text: body });
    }
  }
  return lines;
}

export async function newerInboundExists(clientId: string, phone: string, messageSid: string): Promise<boolean> {
  const supabase = createSupabaseAdminClient();
  const { data: own, error: ownError } = await supabase
    .from("events")
    .select("created_at")
    .eq("client_id", clientId)
    .eq("type", "sms.inbound")
    .eq("twilio_sid", messageSid)
    .order("created_at", { ascending: true })
    .limit(1);
  if (ownError) {
    throw new Error(`Inbound lookup failed: ${ownError.message}`);
  }
  // If our own text wasn't logged we can't compare: assume nothing newer, so it still gets answered.
  const ownAt = own?.[0]?.created_at as string | undefined;
  if (!ownAt) return false;

  const { data, error } = await supabase
    .from("events")
    .select("id")
    .eq("client_id", clientId)
    .eq("type", "sms.inbound")
    .eq("contact_phone", phone)
    .gt("created_at", ownAt)
    .neq("twilio_sid", messageSid)
    .limit(1);
  if (error) {
    throw new Error(`Inbound lookup failed: ${error.message}`);
  }
  return (data?.length ?? 0) > 0;
}

/** Assistant conversations with no activity since `before`: the customer stopped replying before handoff. */
export async function findStalledConversations(before: Date, limit: number): Promise<Conversation[]> {
  const supabase = createSupabaseAdminClient();
  const { data, error } = await supabase
    .from("conversations")
    .select(COLUMNS)
    .eq("mode", "ai")
    .gt("ai_turns", 0)
    .lt("updated_at", before.toISOString())
    .order("updated_at", { ascending: true })
    .limit(limit);

  if (error) {
    throw new Error(`Stalled conversation lookup failed: ${error.message}`);
  }
  return (data ?? []).map(toConversation);
}
