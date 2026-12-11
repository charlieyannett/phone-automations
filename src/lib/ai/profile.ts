/**
 * What a client tells the AI assistant about their business. Stored as
 * clients.ai_profile (jsonb). Every field is optional free text: the
 * assistant only states facts that are written here.
 */
export type AiProfile = {
  /** Who answers and follows up, e.g. "Mike". Defaults to "the owner". */
  owner_name?: string;
  /** One or two sentences on what the business does. */
  about?: string;
  services?: string;
  service_area?: string;
  hours?: string;
  /** Rough prices or how pricing works. Left out = the owner will quote. */
  pricing?: string;
  /** Frequently asked questions with their answers. */
  faqs?: string;
  /** What to find out from a new lead, asked one at a time. */
  questions?: string[];
  /** e.g. "friendly and casual" or "professional". */
  tone?: string;
  /** What counts as urgent for this business (e.g. "flooding, no heat"). */
  urgent?: string;
  /** Topics the assistant must not discuss. */
  avoid?: string;
};

/** Accepts whatever is stored in the jsonb column and keeps only well-formed fields. */
export function readAiProfile(value: unknown): AiProfile {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  const raw = value as Record<string, unknown>;
  const text = (key: keyof AiProfile) => {
    const field = raw[key];
    return typeof field === "string" && field.trim() ? field.trim() : undefined;
  };
  const questions = Array.isArray(raw.questions)
    ? raw.questions.filter((q): q is string => typeof q === "string" && q.trim() !== "").map((q) => q.trim())
    : undefined;

  return {
    owner_name: text("owner_name"),
    about: text("about"),
    services: text("services"),
    service_area: text("service_area"),
    hours: text("hours"),
    pricing: text("pricing"),
    faqs: text("faqs"),
    questions: questions?.length ? questions : undefined,
    tone: text("tone"),
    urgent: text("urgent"),
    avoid: text("avoid"),
  };
}

export function ownerName(profile: AiProfile): string {
  return profile.owner_name ?? "the owner";
}
