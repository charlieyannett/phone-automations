import type { TranscriptLine } from "@/lib/ai/assistant";
import { isComplianceKeyword } from "@/lib/compliance/keywords";
import type { PhoneCandidates } from "@/lib/sms/owner-text-guards";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";

import { BUSINESS_PURPOSES, type Conversation, type ConversationUpdate } from "./types";

const UNIQUE_VIOLATION = "23505";

/** Logged (with the text's MessageSid) when a text was handled as STOP, START (including YES) or HELP. */
const COMPLIANCE_EVENTS = ["optout.stop", "optout.start", "optout.help"];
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

export async function claimConversation(update: ConversationUpdate, expectedUpdatedAt: string | null): Promise<string | null> {
  const supabase = createSupabaseAdminClient();

  if (expectedUpdatedAt === null) {
    // There was no row: only one webhook may create it.
    const { data, error } = await supabase.from("conversations").insert(toRow(update)).select("updated_at");
    if (!error) return (data?.[0]?.updated_at as string | undefined) ?? null;
    if (error.code === UNIQUE_VIOLATION) return null;
    throw new Error(`Claiming conversation failed: ${error.message}`);
  }

  const { data, error } = await supabase
    .from("conversations")
    .update(toRow(update))
    .eq("client_id", update.client_id)
    .eq("phone", update.phone)
    .eq("updated_at", expectedUpdatedAt)
    .select("updated_at");
  if (error) {
    throw new Error(`Claiming conversation failed: ${error.message}`);
  }
  return (data?.[0]?.updated_at as string | undefined) ?? null;
}

export async function conversationHistory(clientId: string, phone: string, since: Date): Promise<TranscriptLine[]> {
  const supabase = createSupabaseAdminClient();
  const { data, error } = await supabase
    .from("events")
    .select("type, status, body, metadata, twilio_sid, created_at")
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
      if (text) lines.push({ from: "customer", text, ...(typeof row.twilio_sid === "string" ? { sid: row.twilio_sid } : {}) });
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
    .select("body, metadata, twilio_sid")
    .eq("client_id", clientId)
    .eq("type", "sms.inbound")
    .eq("contact_phone", phone)
    .gt("created_at", ownAt)
    .neq("twilio_sid", messageSid)
    .limit(10);
  if (error) {
    throw new Error(`Inbound lookup failed: ${error.message}`);
  }
  const newer = (data ?? []).filter((row) =>
    takesOverAnswering(row.body as string | null, row.metadata as Record<string, unknown> | null),
  );
  if (newer.length === 0) return false;

  // A "YES" that re-subscribed an opted-out customer was handled as START, not answered or forwarded.
  const sids = newer.map((row) => row.twilio_sid).filter((sid): sid is string => typeof sid === "string");
  if (sids.length < newer.length) return true;
  const { data: handled, error: handledError } = await supabase
    .from("events")
    .select("twilio_sid")
    .eq("client_id", clientId)
    .in("type", COMPLIANCE_EVENTS)
    .in("twilio_sid", sids);
  if (handledError) {
    throw new Error(`Inbound lookup failed: ${handledError.message}`);
  }
  const compliance = new Set((handled ?? []).map((row) => row.twilio_sid as string));
  return sids.some((sid) => !compliance.has(sid));
}

/**
 * Does a newer text from the customer take over answering an older one?
 * STOP / HELP / START are answered by the compliance handler, never by the
 * assistant, and a blank text with no photo is dropped, so neither does.
 * Shared with the test harness.
 */
export function takesOverAnswering(body: string | null | undefined, metadata: Record<string, unknown> | null | undefined): boolean {
  const text = (body ?? "").trim();
  if (!text && Number(metadata?.media_count ?? 0) === 0) return false;
  return !isComplianceKeyword(text);
}

/** How far back a forward looks for the customer's earlier, unseen texts. */
const UNANSWERED_WINDOW_HOURS = 24;


/**
 * The customer's texts, older than `currentSid`, that neither the assistant
 * answered nor the owner saw (in a forward or a summary), oldest first,
 * leaving out compliance keywords. A forward includes these, so a text the
 * assistant set aside for a newer one is never lost.
 */
export async function unansweredTexts(clientId: string, phone: string, currentSid: string): Promise<string[]> {
  const supabase = createSupabaseAdminClient();
  const since = new Date(Date.now() - UNANSWERED_WINDOW_HOURS * 60 * 60 * 1000);
  const { data, error } = await supabase
    .from("events")
    .select("type, status, body, twilio_sid, contact_phone, metadata")
    .eq("client_id", clientId)
    .in("type", ["sms.inbound", "sms.outbound", ...COMPLIANCE_EVENTS])
    .or(`contact_phone.eq.${phone},metadata->>customer_phone.eq.${phone}`)
    .gte("created_at", since.toISOString())
    .order("created_at", { ascending: false })
    .limit(60);
  if (error) {
    throw new Error(`Unanswered texts lookup failed: ${error.message}`);
  }
  return collectUnanswered(data ?? [], phone, currentSid);
}

type EventRow = {
  type: string;
  status?: string | null;
  body?: string | null;
  twilio_sid?: string | null;
  contact_phone?: string | null;
  metadata?: Record<string, unknown> | null;
};

/**
 * Shared with the test harness. Walks events newest first. An assistant
 * reply or a forward/summary to the owner records the text it answered
 * (`in_reply_to`): that text and everything before it are covered. Texts
 * newer than the current one get their own turn, so they're left out. Owner
 * replies, HELP replies and review requests don't count: they were written
 * without seeing a text the assistant set aside.
 */
export function collectUnanswered(rowsNewestFirst: EventRow[], phone: string, currentSid: string): string[] {
  const texts: string[] = [];
  const coveredThrough = new Set<string>();
  const compliance = new Set<string>();
  let reachedCurrent = !rowsNewestFirst.some((row) => row.type === "sms.inbound" && row.twilio_sid === currentSid);

  for (const row of rowsNewestFirst) {
    const metadata = row.metadata ?? {};
    if (COMPLIANCE_EVENTS.includes(row.type)) {
      if (row.twilio_sid) compliance.add(row.twilio_sid);
      continue;
    }
    if (row.type === "sms.inbound" && row.contact_phone === phone) {
      if (row.twilio_sid === currentSid) {
        reachedCurrent = true;
        continue;
      }
      if (!reachedCurrent) continue;
      if (row.twilio_sid && coveredThrough.has(row.twilio_sid)) break;
      const body = (row.body ?? "").trim();
      if ((row.twilio_sid && compliance.has(row.twilio_sid)) || isComplianceKeyword(body)) continue;
      const media = Number(metadata.media_count ?? 0);
      const note = media > 0 ? `[sent ${media === 1 ? "a photo or file" : `${media} photos or files`}]` : "";
      const text = [body, note].filter(Boolean).join(" ");
      if (text) texts.push(text);
      continue;
    }
    if (row.type !== "sms.outbound" || row.status === "failed") continue;
    const purpose = typeof metadata.purpose === "string" ? metadata.purpose : "";
    const answered = purpose === "ai_reply" && row.contact_phone === phone;
    // The assistant's first-reply heads-up shows the owner one text; the reply before it covers that one.
    const seenByOwner =
      metadata.customer_phone === phone &&
      ((purpose === "customer_forward" && metadata.assistant !== true) || purpose === "lead_summary");
    if (!answered && !seenByOwner) continue;
    if (typeof metadata.in_reply_to === "string") {
      coveredThrough.add(metadata.in_reply_to);
      continue;
    }
    // No record of which text it covered (the stalled-conversation summary): everything before it.
    if (!reachedCurrent) return [];
    break;
  }
  return texts.reverse();
}

/**
 * Which of these phone numbers (or numbers ending in these 7 digits) belong
 * to people this business has dealt with: callers, texters, leads.
 */
export async function matchingContacts(clientId: string, candidates: PhoneCandidates): Promise<string[]> {
  const supabase = createSupabaseAdminClient();
  const found = new Set<string>();
  const collect = (rows: { contact_phone: unknown }[] | null) => {
    for (const row of rows ?? []) {
      if (typeof row.contact_phone === "string") found.add(row.contact_phone);
    }
  };
  if (candidates.exact.length > 0) {
    const { data, error } = await supabase
      .from("events")
      .select("contact_phone")
      .eq("client_id", clientId)
      .in("contact_phone", candidates.exact.slice(0, 40))
      .limit(20);
    if (error) throw new Error(`Contact lookup failed: ${error.message}`);
    collect(data);
  }
  for (const suffix of candidates.suffixes.slice(0, 5)) {
    const { data, error } = await supabase
      .from("events")
      .select("contact_phone")
      .eq("client_id", clientId)
      .like("contact_phone", `%${suffix}`)
      .limit(5);
    if (error) throw new Error(`Contact lookup failed: ${error.message}`);
    collect(data);
  }
  return [...found];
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

/**
 * Conversations handed to the owner whose summary hasn't reached them yet
 * (mode owner, a summary, no handed_off_at), untouched since `before`.
 */
export async function findPendingSummaries(before: Date, limit: number): Promise<Conversation[]> {
  const supabase = createSupabaseAdminClient();
  const { data, error } = await supabase
    .from("conversations")
    .select(COLUMNS)
    .eq("mode", "owner")
    .not("summary", "is", null)
    .is("handed_off_at", null)
    .lt("updated_at", before.toISOString())
    .order("updated_at", { ascending: true })
    .limit(limit);

  if (error) {
    throw new Error(`Pending summary lookup failed: ${error.message}`);
  }
  return (data ?? []).map(toConversation);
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
