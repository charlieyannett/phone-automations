import type { Client } from "@/lib/clients/types";

/**
 * Default message templates. A client overrides any of them by setting the
 * same key in clients.templates. Placeholders: {business_name},
 * {review_link}, {name}, {phone}, {message}. Unknown or empty placeholders
 * render as an empty string, so a customer never sees "{name}".
 */
export const DEFAULT_TEMPLATES = {
  // SMS to a caller whose call wasn't answered.
  missed_call:
    "Hi, this is {business_name}. Sorry we missed your call! How can we help? Reply here and we'll get right back to you.",
  // What the caller hears if they're still on the line when the ring timeout ends.
  missed_call_voice: "Sorry, we can't get to the phone right now. We're sending you a text message so we can help.",
  missed_call_voice_no_text: "Sorry, we can't get to the phone right now. Please try us again shortly.",
  // What the owner hears on a screened call.
  screen_prompt: "Call for {business_name}. Press 1 to accept.",
} as const;

export type TemplateKey = keyof typeof DEFAULT_TEMPLATES;

export type TemplateVars = Partial<Record<"business_name" | "review_link" | "name" | "phone" | "message", string | null>>;

export function getTemplate(client: Pick<Client, "templates">, key: TemplateKey): string {
  const override = client.templates?.[key];
  if (typeof override === "string" && override.trim()) {
    return override;
  }
  return DEFAULT_TEMPLATES[key];
}

export function renderTemplate(template: string, vars: TemplateVars): string {
  return template
    .replace(/\{(\w+)\}/g, (_, name: string) => {
      const value = (vars as Record<string, string | null | undefined>)[name];
      return value?.trim() ?? "";
    })
    .replace(/[ \t]{2,}/g, " ")
    .replace(/ +([,.!?])/g, "$1")
    .trim();
}

/**
 * First-contact texts must tell the recipient how to opt out. Appends the
 * standard line unless the template already mentions STOP.
 */
export function withOptOutFooter(body: string): string {
  if (/\bSTOP\b/.test(body)) {
    return body;
  }
  return `${body} Reply STOP to opt out.`;
}
