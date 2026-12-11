import type { AskAssistant, TranscriptLine } from "@/lib/ai/assistant";
import type { PhoneCandidates } from "@/lib/sms/owner-text-guards";

/**
 * Who is handling a customer right now:
 * - "ai": the assistant answers their texts;
 * - "owner": the owner has it (handoff, reply, CALL, a photo, or any text forwarded to them); texts are forwarded;
 * - "off": the owner sent AI OFF <number>; it never resets, only AI ON <number> clears it.
 */
export type ConversationMode = "ai" | "owner" | "off";

export type Conversation = {
  client_id: string;
  phone: string;
  mode: ConversationMode;
  /** Assistant replies sent in this conversation. */
  ai_turns: number;
  summary: string | null;
  handed_off_at: Date | null;
  /** Last activity: bumped by every write, including owner replies and forwarded texts. */
  updated_at: Date;
  /** updated_at exactly as stored (microseconds), for compare-and-set writes. */
  updated_at_raw: string;
};

export type ConversationUpdate = {
  client_id: string;
  phone: string;
  mode: ConversationMode;
  ai_turns: number;
  /** Omit to keep what's stored. */
  summary?: string | null;
  handed_off_at?: Date | null;
};

export type StartCallResult = { ok: true; sid: string } | { ok: false; error: string };

/** Texts the business sent a customer that belong in the assistant's view of the conversation. */
export const BUSINESS_PURPOSES: ReadonlySet<string> = new Set([
  "missed_call_textback",
  "lead_reply",
  "review_request",
  "ai_reply",
  "owner_reply",
  "help_reply",
  "start_confirmation",
]);

/** Extra outside-world access the inbound text handler needs for the assistant and CALL. */
export type ConversationDeps = {
  getConversation(clientId: string, phone: string): Promise<Conversation | null>;
  /** Unconditional write (owner actions). Also bumps updated_at. */
  saveConversation(update: ConversationUpdate): Promise<void>;
  /**
   * Compare-and-set write for the assistant: succeeds only if the row is
   * still exactly as it was read (`expectedUpdatedAt` = its updated_at_raw,
   * or null = there was no row). Returns the row's new updated_at_raw, or
   * null when someone else changed it first.
   */
  claimConversation(update: ConversationUpdate, expectedUpdatedAt: string | null): Promise<string | null>;
  /** The texts with this customer since `since`, oldest first. */
  conversationHistory(clientId: string, phone: string, since: Date): Promise<TranscriptLine[]>;
  /** Has this customer texted again (not STOP/START/HELP, not blank) since the text with this MessageSid? */
  newerInboundExists(clientId: string, phone: string, messageSid: string): Promise<boolean>;
  /** The customer's texts before `currentSid` that the assistant didn't answer and the owner didn't see, oldest first. */
  unansweredTexts(clientId: string, phone: string, currentSid: string): Promise<string[]>;
  /** Numbers of people this business has dealt with that match these candidates (full numbers, or ending in a 7-digit suffix). */
  matchingContacts(clientId: string, candidates: PhoneCandidates): Promise<string[]>;
  /** Bodies of texts recently sent to the owner (to spot reactions to them and copies of them). */
  recentOwnerTexts(clientId: string, ownerPhone: string, since: Date): Promise<string[]>;
  askAssistant: AskAssistant;
  /** Place an outbound call; Twilio fetches TwiML from `url` when it's answered. */
  startCall(input: { to: string; from: string; url: string }): Promise<StartCallResult>;
  setAiEnabled(clientId: string, enabled: boolean): Promise<void>;
};
