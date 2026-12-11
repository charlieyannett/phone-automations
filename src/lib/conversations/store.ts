import type { TranscriptLine } from "@/lib/ai/assistant";
import { classifyKeyword } from "@/lib/compliance/keywords";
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
    .select("body")
    .eq("client_id", clientId)
    .eq("type", "sms.inbound")
    .eq("contact_phone", phone)
    .gt("created_at", ownAt)
    .neq("twilio_sid", messageSid)
    .limit(10);
  if (error) {
    throw new Error(`Inbound lookup failed: ${error.message}`);
  }
  // STOP / HELP / START are answered by the compliance handler, never by the
  // assistant, so they don't take over answering this text.
  return (data ?? []).some((row) => !classifyKeyword(row.body as string | null));
}

/** How far back a forward looks for the customer's earlier, unseen texts. */
const UNANSWERED_WINDOW_HOURS = 24;

/**
 * The customer's texts since the business last replied to them or the owner
 * last saw their messages (a forward or a summary), oldest first, leaving out
 * `excludeSid` and compliance keywords. A forward includes these, so a text
 * the assistant set aside for a newer one is never lost.
 */
export async function unansweredTexts(clientId: string, phone: string, excludeSid: string): Promise<string[]> {
  const supabase = createSupabaseAdminClient();
  const since = new Date(Date.now() - UNANSWERED_WINDOW_HOURS * 60 * 60 * 1000);
  const { data, error } = await supabase
    .from("events")
    .select("type, status, body, twilio_sid, contact_phone, metadata")
    .eq("client_id", clientId)
    .in("type", ["sms.inbound", "sms.outbound"])
    .or(`contact_phone.eq.${phone},metadata->>customer_phone.eq.${phone}`)
    .gte("created_at", since.toISOString())
    .order("created_at", { ascending: false })
    .limit(40);
  if (error) {
    throw new Error(`Unanswered texts lookup failed: ${error.message}`);
  }
  return collectUnanswered(data ?? [], phone, excludeSid);
}

/** Shared with the test harness: walk events newest first until the customer was last answered or seen. */
export function collectUnanswered(
  rowsNewestFirst: { type: string; status?: string | null; body?: string | null; twilio_sid?: string | null; contact_phone?: string | null; metadata?: Record<string, unknown> | null }[],
  phone: string,
  excludeSid: string,
): string[] {
  const texts: string[] = [];
  for (const row of rowsNewestFirst) {
    const metadata = row.metadata ?? {};
    if (row.type === "sms.inbound" && row.contact_phone === phone) {
      if (row.twilio_sid === excludeSid) continue;
      const body = (row.body ?? "").trim();
      if (classifyKeyword(body)) continue;
      const media = Number(metadata.media_count ?? 0);
      const note = media > 0 ? `[sent ${media === 1 ? "a photo or file" : `${media} photos or files`}]` : "";
      const text = [body, note].filter(Boolean).join(" ");
      if (text) texts.push(text);
      continue;
    }
    if (row.type !== "sms.outbound" || row.status === "failed") continue;
    const purpose = typeof metadata.purpose === "string" ? metadata.purpose : "";
    const answered = row.contact_phone === phone && BUSINESS_PURPOSES.has(purpose);
    const seenByOwner = metadata.customer_phone === phone && (purpose === "customer_forward" || purpose === "lead_summary");
    if (answered || seenByOwner) break;
  }
  return texts.reverse();
}

/** Bodies of texts sent to the owner recently, to recognize reactions to and copies of them. */
export async function recentOwnerTexts(clientId: string, ownerPhone: string, since: Date): Promise<string[]> {
  const supabase = createSupabaseAdminClient();
  const { data, error } = await supabase
    .from("events")
    .select("body")
    .eq("client_id", clientId)
    .eq("type", "sms.outbound")
    .eq("contact_phone", ownerPhone)
    .gte("created_at", since.toISOString())
    .order("created_at", { ascending: false })
    .limit(100);
  if (error) {
    throw new Error(`Owner texts lookup failed: ${error.message}`);
  }
  return (data ?? []).map((row) => (row.body as string | null) ?? "").filter(Boolean);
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
