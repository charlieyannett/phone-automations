import type { AskAssistant, TranscriptLine } from "@/lib/ai/assistant";

/** Who is handling a customer right now. */
export type ConversationMode = "ai" | "owner";

export type Conversation = {
  client_id: string;
  phone: string;
  mode: ConversationMode;
  /** Assistant replies sent in this conversation. */
  ai_turns: number;
  summary: string | null;
  handed_off_at: Date | null;
  updated_at: Date;
};

export type ConversationUpdate = {
  client_id: string;
  phone: string;
  mode: ConversationMode;
  ai_turns: number;
  summary?: string | null;
  handed_off_at?: Date | null;
};

export type StartCallResult = { ok: true; sid: string } | { ok: false; error: string };

/** Extra outside-world access the inbound text handler needs for the assistant and CALL. */
export type ConversationDeps = {
  getConversation(clientId: string, phone: string): Promise<Conversation | null>;
  saveConversation(update: ConversationUpdate): Promise<void>;
  /** The texts with this customer since `since`, oldest first. */
  conversationHistory(clientId: string, phone: string, since: Date): Promise<TranscriptLine[]>;
  askAssistant: AskAssistant;
  /** Place an outbound call; Twilio fetches TwiML from `url` when it's answered. */
  startCall(input: { to: string; from: string; url: string }): Promise<StartCallResult>;
  setAiEnabled(clientId: string, enabled: boolean): Promise<void>;
};
