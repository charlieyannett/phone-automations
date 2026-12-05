export type EventType =
  | "call.inbound"
  | "call.owner_accepted"
  | "call.answered"
  | "call.missed"
  | "sms.inbound"
  | "sms.outbound"
  | "sms.suppressed"
  | "lead.received"
  | "command.received"
  | "quote.started"
  | "quote.stopped"
  | "optout.stop"
  | "optout.start"
  | "optout.help"
  | "system.error";

/** Why we sent a text. Stored in events.metadata.purpose on sms.outbound / sms.suppressed. */
export type SmsPurpose =
  | "missed_call_textback"
  | "lead_reply"
  | "review_request"
  | "help_reply"
  | "stop_confirmation"
  | "start_confirmation"
  | "owner_notice"
  | "customer_forward";

export type NewEvent = {
  client_id: string;
  type: EventType;
  contact_phone?: string | null;
  twilio_sid?: string | null;
  status?: string | null;
  body?: string | null;
  metadata?: Record<string, unknown>;
};
