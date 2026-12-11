/**
 * Checks on what the owner texts to the business number, before anything is
 * treated as a command or passed on to a customer.
 */

/**
 * What follows a command word (`DONE`, `CALL`, `AI ON`) counts only when it's
 * empty or looks like nothing but a phone number. "Done, 12/21 between
 * 8:00-10:00" or "Call (912) 555-0187, ask for Sarah" are replies to a
 * customer, never commands: a date or extra words must not be read as a
 * number to text or call. Trailing ". ! ?" after a number are ignored.
 */
export function commandArgument(rest: string, options: { bareWithPunctuation?: boolean } = {}): string | null {
  const raw = rest.trim();
  if (raw === "") {
    return "";
  }
  const argument = raw.replace(/[.!?]+$/, "").trim();
  if (argument === "") {
    // "Done!" or "Call?" on their own read as replies; "AI OFF." is still the command.
    return options.bareWithPunctuation ? "" : null;
  }
  return /^[\d\s().+-]+$/.test(argument) ? argument : null;
}

/**
 * iPhone and Android "tapback" reactions sent over SMS, e.g.
 * `Liked “Text from (912) 555-1111: …”`, `Reacted 🔥 to “…”`,
 * `Removed a heart from “…”`, or Android's `👍 to "…"`.
 */
const REACTION = [
  /^(Liked|Loved|Disliked|Laughed at|Emphasi[sz]ed|Questioned)\s+[“"]/i,
  /^Reacted\s+.{1,12}?\s+to\s+[“"]/i,
  /^Removed\s+(?:a|an)\s+.{1,30}?\s+from\s+[“"]/i,
  /^\S{1,8}\s+to\s+[“"]/u,
];

export function isReaction(body: string): boolean {
  const text = body.trim();
  return REACTION.some((pattern) => pattern.test(text));
}

/** Wording only the app's own texts to the owner contain. */
const OUR_BOILERPLATE = [
  "Reply here to answer them",
  "Reply here to text them",
  "Reply here to take over",
  "The assistant is replying",
  "Text from (",
  "New text from (",
];

/** The owner's text quotes one of the app's messages (a copy-paste or forward), so it must not reach a customer. */
export function quotesOurMessage(body: string): boolean {
  return OUR_BOILERPLATE.some((phrase) => body.includes(phrase));
}
