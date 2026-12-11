import { vi } from "vitest";

import type { NewEvent } from "@/lib/events/types";
import type { MessagingDeps } from "@/lib/sms/messaging";
import type { SendSmsInput } from "@/lib/twilio/send-sms";

export const NOW = new Date("2026-12-05T15:00:00Z");

/** In-memory MessagingDeps: an opt-out set, an event log and a sent-texts list. */
export function makeMessagingDeps(overrides: Partial<MessagingDeps> = {}) {
  const events: NewEvent[] = [];
  const sent: SendSmsInput[] = [];
  const optOuts = new Set<string>();

  const deps: MessagingDeps = {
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
            (event.metadata?.purpose === "customer_forward" || event.metadata?.purpose === "owner_reply"),
        )
        .reverse()
        .map((event) => {
          const forward = event.metadata?.purpose === "customer_forward";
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
    ...overrides,
  };

  const ofType = (type: NewEvent["type"]) => events.filter((event) => event.type === type);
  return { deps, events, sent, optOuts, ofType };
}
