import { vi } from "vitest";

import type { AssistantDecision, TranscriptLine } from "@/lib/ai/assistant";
import { hasPendingSummary } from "@/lib/conversations/pending";
import { collectUnanswered, takesOverAnswering } from "@/lib/conversations/store";
import { BUSINESS_PURPOSES, type Conversation, type ConversationUpdate } from "@/lib/conversations/types";
import type { NewEvent } from "@/lib/events/types";
import type { InboundDeps } from "@/lib/sms/assistant-flow";
import type { PhoneCandidates } from "@/lib/sms/owner-text-guards";
import type { SendSmsInput } from "@/lib/twilio/send-sms";

export const NOW = new Date("2026-12-05T15:00:00Z");

/** What the fake assistant says unless a test overrides it. */
export const ASK_REPLY: AssistantDecision = {
  action: "reply",
  message: "Thanks! What area is the house in?",
  summary: "",
  urgent: false,
  label: "",
};

/**
 * In-memory deps for the text handlers: an opt-out set, an event log, a
 * sent-texts list, conversations, a fake assistant and a fake call starter.
 */
export function makeMessagingDeps(overrides: Partial<InboundDeps> = {}) {
  const events: NewEvent[] = [];
  const sent: SendSmsInput[] = [];
  const optOuts = new Set<string>();
  const conversations = new Map<string, Conversation>();
  const calls: { to: string; from: string; url: string }[] = [];
  let aiEnabled: boolean | null = null;
  let writes = 0;

  /** Every write gets a new updated_at_raw, like the database trigger. */
  const write = (update: ConversationUpdate): string => {
    const key = `${update.client_id}:${update.phone}`;
    const previous = conversations.get(key);
    writes += 1;
    conversations.set(key, {
      ...update,
      summary: update.summary !== undefined ? update.summary : (previous?.summary ?? null),
      handed_off_at: update.handed_off_at !== undefined ? update.handed_off_at : (previous?.handed_off_at ?? null),
      updated_at: NOW,
      updated_at_raw: `${NOW.toISOString()}#${writes}`,
    });
    return `${NOW.toISOString()}#${writes}`;
  };

  const deps: InboundDeps = {
    isOptedOut: vi.fn(async (clientId: string, phone: string) => optOuts.has(`${clientId}:${phone}`)),
    addOptOut: vi.fn(async (clientId: string, phone: string) => {
      optOuts.add(`${clientId}:${phone}`);
    }),
    removeOptOut: vi.fn(async (clientId: string, phone: string) => optOuts.delete(`${clientId}:${phone}`)),
    wasTextedSince: vi.fn(async () => false),
    // Built from the texts logged so far, newest first (all at NOW).
    recentThreads: vi.fn(async (clientId: string) =>
      events
        .filter(
          (event) =>
            event.client_id === clientId &&
            event.type === "sms.outbound" &&
            event.status !== "failed" &&
            (event.metadata?.purpose === "customer_forward" ||
              event.metadata?.purpose === "lead_summary" ||
              event.metadata?.purpose === "owner_reply"),
        )
        .reverse()
        .map((event) => {
          const forward = event.metadata?.purpose === "customer_forward" || event.metadata?.purpose === "lead_summary";
          return {
            phone: String(forward ? event.metadata?.customer_phone : event.contact_phone),
            at: NOW,
            kind: forward ? ("customer" as const) : ("owner" as const),
          };
        }),
    ),
    sendSms: vi.fn(async (input: SendSmsInput) => {
      sent.push(input);
      return { status: "sent" as const, sid: `SM${sent.length}`, twilioStatus: "queued", error: null };
    }),
    logEvent: vi.fn(async (event: NewEvent) => {
      events.push(event);
    }),
    now: () => NOW,
    getConversation: vi.fn(async (clientId: string, phone: string) => conversations.get(`${clientId}:${phone}`) ?? null),
    saveConversation: vi.fn(async (update: ConversationUpdate) => {
      write(update);
    }),
    claimConversation: vi.fn(async (update: ConversationUpdate, expectedUpdatedAt: string | null) => {
      const current = conversations.get(`${update.client_id}:${update.phone}`);
      if ((current?.updated_at_raw ?? null) !== expectedUpdatedAt) return null;
      return write(update);
    }),
    newerInboundExists: vi.fn(async (clientId: string, phone: string, messageSid: string) => {
      const own = events.findIndex((e) => e.type === "sms.inbound" && e.twilio_sid === messageSid);
      const compliance = new Set(events.filter((e) => e.type.startsWith("optout.")).map((e) => e.twilio_sid));
      return (
        own >= 0 &&
        events
          .slice(own + 1)
          .some(
            (e) =>
              e.type === "sms.inbound" &&
              e.client_id === clientId &&
              e.contact_phone === phone &&
              e.twilio_sid !== messageSid &&
              takesOverAnswering(e.body, e.metadata) &&
              !compliance.has(e.twilio_sid),
          )
      );
    }),
    unansweredTexts: vi.fn(async (clientId: string, phone: string, currentSid: string) =>
      collectUnanswered(
        events
          .filter((e) => e.client_id === clientId && /^(sms\.inbound|sms\.outbound|optout\.)/.test(e.type))
          .filter((e) => e.contact_phone === phone || e.metadata?.customer_phone === phone)
          .reverse(),
        phone,
        currentSid,
      ),
    ),
    matchingContacts: vi.fn(async (clientId: string, candidates: PhoneCandidates) => {
      const known = new Set(events.filter((e) => e.client_id === clientId && e.contact_phone).map((e) => e.contact_phone as string));
      return [...known].filter(
        (phone) => candidates.exact.includes(phone) || candidates.suffixes.some((suffix) => phone.endsWith(suffix)),
      );
    }),
    recentOwnerTexts: vi.fn(async (clientId: string, ownerPhone: string) =>
      events
        .filter((e) => e.client_id === clientId && e.type === "sms.outbound" && e.contact_phone === ownerPhone && e.body)
        .map((e) => e.body as string),
    ),
    conversationHistory: vi.fn(async (clientId: string, phone: string) =>
      events
        .filter((event) => event.client_id === clientId && event.contact_phone === phone)
        .flatMap((event): TranscriptLine[] => {
          if (event.type === "sms.inbound" && event.body) {
            return [{ from: "customer", text: event.body, ...(event.twilio_sid ? { sid: event.twilio_sid } : {}) }];
          }
          const purpose = String(event.metadata?.purpose ?? "");
          if (event.type === "sms.outbound" && event.body && event.status !== "failed" && BUSINESS_PURPOSES.has(purpose)) {
            return [{ from: "business", text: event.body }];
          }
          return [];
        }),
    ),
    askAssistant: vi.fn(async () => ASK_REPLY),
    startCall: vi.fn(async (input: { to: string; from: string; url: string }) => {
      calls.push(input);
      return { ok: true as const, sid: `CA${calls.length}` };
    }),
    setAiEnabled: vi.fn(async (_clientId: string, enabled: boolean) => {
      aiEnabled = enabled;
    }),
    ...overrides,
  };

  const ofType = (type: NewEvent["type"]) => events.filter((event) => event.type === type);
  /** For the stalled-conversation job (the in-memory store ignores the time cutoffs). */
  const stalledLookups = {
    findStalledConversations: vi.fn(async () => [...conversations.values()].filter((c) => c.mode === "ai" && c.ai_turns > 0)),
    findPendingSummaries: vi.fn(async () => [...conversations.values()].filter(hasPendingSummary)),
  };
  return { deps, events, sent, optOuts, ofType, conversations, calls, stalledLookups, aiEnabled: () => aiEnabled };
}
