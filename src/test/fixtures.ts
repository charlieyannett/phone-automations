import type { Client } from "@/lib/clients/types";

export function makeClient(overrides: Partial<Client> = {}): Client {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    business_name: "Coastal Plumbing",
    owner_cell: "+19125550100",
    twilio_number: "+19125550199",
    google_review_link: "https://g.page/r/coastal/review",
    templates: {},
    ring_timeout_seconds: 20,
    screen_calls: false,
    timezone: "America/New_York",
    active: true,
    ai_enabled: false,
    ai_profile: {},
    ...overrides,
  };
}
