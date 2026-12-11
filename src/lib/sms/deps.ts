import { askClaudeAssistant } from "@/lib/ai/claude";
import { setAiEnabled } from "@/lib/clients/repository";
import { addOptOut, isOptedOut, removeOptOut } from "@/lib/compliance/opt-outs";
import {
  claimConversation,
  conversationHistory,
  getConversation,
  matchingContacts,
  newerInboundExists,
  recentOwnerTexts,
  saveConversation,
  unansweredTexts,
} from "@/lib/conversations/store";
import { logEvent, recentThreads, wasTextedSince } from "@/lib/events/log";
import { startCall } from "@/lib/twilio/calls";
import { sendSms } from "@/lib/twilio/send-sms";

import type { InboundDeps } from "./assistant-flow";

/** Production wiring: Supabase for state, Twilio for texts and calls, Claude for the assistant. */
export const liveMessagingDeps: InboundDeps = {
  isOptedOut,
  addOptOut,
  removeOptOut,
  wasTextedSince,
  recentThreads,
  sendSms,
  logEvent,
  now: () => new Date(),
  getConversation,
  saveConversation,
  claimConversation,
  conversationHistory,
  newerInboundExists,
  unansweredTexts,
  recentOwnerTexts,
  matchingContacts,
  askAssistant: askClaudeAssistant,
  startCall,
  setAiEnabled,
};
