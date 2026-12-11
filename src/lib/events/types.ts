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
  | "customer_forward"
  | "owner_reply"
  | "ai_reply"
  | "lead_summary";

export type NewEvent = {
  client_id: string;
  type: EventType;
  contact_phone?: string | null;
  twilio_sid?: string | null;
  status?: string | null;
  body?: string | null;
  metadata?: Record<string, unknown>;
};

/**
 * One step in a texting conversation between the owner and a customer, as
 * seen from the business number: a customer text forwarded to the owner
 * ("customer"), or the owner's reply passed on to the customer ("owner").
 */
export type ThreadActivity = {
  /** The customer's number. */
  phone: string;
  at: Date;
  kind: "customer" | "owner";
};
