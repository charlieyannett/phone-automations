import type { Client } from "@/lib/clients/types";

/**
 * Default message templates. A client overrides any of them by setting the
 * same key in clients.templates. Placeholders: {business_name},
 * {business_phone}, {review_link}, {name}, {phone}, {message}. Unknown or empty placeholders
 * render as an empty string, so a customer never sees "{name}".
 */
export const DEFAULT_TEMPLATES = {
  // SMS to a caller whose call wasn't answered.
  missed_call:
    "Hi, this is {business_name}. Sorry we missed your call! How can we help? Reply here and we'll get right back to you.",
  // What a caller still on the line hears when nobody answers. Carriers count
  // pressing 1 as consent to the missed-call text; nothing is texted without it.
  missed_call_consent_prompt:
    "Sorry, we can't get to the phone right now. Press 1 and we'll text you at this number so we can help. Message and data rates may apply.",
  // After they press 1 and the text went out.
  missed_call_voice: "Thanks. We've sent you a text message. Goodbye.",
  // No key pressed, the text couldn't be sent, or texting isn't possible for this caller.
  missed_call_voice_no_text: "Sorry, we can't get to the phone right now. Please try us again shortly.",
  // What the owner hears on a screened call.
  screen_prompt: "Call for {business_name}. Press 1 to accept.",
  // SMS to someone who filled in the client's website form (#3).
  lead_reply: "Hi {name}, thanks for contacting {business_name}! We got your message and will get back to you shortly.",
  // SMS to a customer after the owner texts DONE <phone> (#4).
  review_request:
    "Thanks for choosing {business_name}! If you have a minute, we'd really appreciate a quick review: {review_link}",
  // Replies to compliance keywords (#5). These already explain STOP/START.
  help: "{business_name}: reply here with any question or call us at {business_phone}. Msg & data rates may apply. Reply STOP to opt out.",
  stop_confirmation: "{business_name}: you're unsubscribed and won't get more texts from us. Reply START to resubscribe.",
  start_confirmation:
    "{business_name}: you're subscribed to texts again. Msg frequency varies. Msg & data rates may apply. Reply HELP for help, STOP to opt out.",
} as const;

export type TemplateKey = keyof typeof DEFAULT_TEMPLATES;

export type TemplateVars = Partial<
  Record<"business_name" | "business_phone" | "review_link" | "name" | "phone" | "message", string | null>
>;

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
