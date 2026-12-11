import type { AiProfile } from "@/lib/ai/profile";

export type Client = {
  id: string;
  business_name: string;
  owner_cell: string;
  twilio_number: string;
  google_review_link: string | null;
  templates: Record<string, unknown>;
  ring_timeout_seconds: number;
  screen_calls: boolean;
  timezone: string;
  active: boolean;
  /** The AI assistant answers new customer texts (see src/lib/ai). */
  ai_enabled: boolean;
  /** What the assistant knows about the business. */
  ai_profile: AiProfile;
};

export const CLIENT_COLUMNS =
  "id, business_name, owner_cell, twilio_number, google_review_link, templates, ring_timeout_seconds, screen_calls, timezone, active, ai_enabled, ai_profile";
