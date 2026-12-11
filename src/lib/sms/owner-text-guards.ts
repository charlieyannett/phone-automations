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
  if (!/^[\d\s().+-]+$/.test(argument)) {
    return null;
  }
  // "Call 911" or "Done 2-3" are replies; 7+ digits is an attempt at a number
  // (a typo gets a "couldn't read that number" note rather than being sent on).
  return argument.replace(/\D/g, "").length >= 7 ? argument : null;
}

/**
 * "DONE 9125559876 thanks", "CALL 9125559876 now", "AI OFF 9125559876 please":
 * a command word and a full number with extra words. Not a valid command, and
 * never passed on to a customer (it would hand them another customer's number).
 */
export function malformedCommand(body: string): string | null {
  const match = /^\s*(done|call|ai\s+(?:on|off))\b[\s:,-]*([\s\S]*)$/i.exec(body);
  if (!match) return null;
  const rest = match[2].trim();
  const number = /^(\+?1?[\s.-]?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4})(?!\d)/.exec(rest);
  return number && rest.slice(number[0].length).trim() ? match[1].toUpperCase().replace(/\s+/g, " ") : null;
}

/**
 * iPhone and Android "tapback" reactions sent over SMS, e.g.
 * `Liked “Text from (912) 555-1111: …”`, `Reacted 🔥 to “…”`,
 * `Removed a heart from “…”`, or Android's `👍 to "…"`.
 */
const REACTION = [
  /^(Liked|Loved|Disliked|Laughed at|Emphasi[sz]ed|Questioned)\s+[“"][\s\S]*[”"…]$/iu,
  /^Reacted\s+.{1,12}?\s+to\s+[“"][\s\S]*[”"…]$/iu,
  /^Removed\s+(?:a|an)\s+.{1,30}?\s+from\s+[“"][\s\S]*[”"…]$/iu,
  // Android: an emoji, then `to "…"`, and nothing after the quote.
  /^\p{Extended_Pictographic}[\p{Extended_Pictographic}\uFE0F\u200D\p{Emoji_Modifier}]*\s+to\s+[“"][\s\S]*[”"…]$/u,
];

export function isReaction(body: string): boolean {
  const text = body.trim();
  return REACTION.some((pattern) => pattern.test(text));
}

const squash = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase();

/**
 * The owner's text quotes or copies one of the texts we sent them, in any
 * language or reaction format (e.g. `Le gusta “Review request sent to …”`):
 * a quoted span of 10+ characters, or the whole text, found in a recent text
 * to the owner. Such texts may carry another customer's details.
 */
export function quotesRecentOwnerText(body: string, recentOwnerTexts: string[]): boolean {
  const sent = recentOwnerTexts.map(squash);
  const found = (fragment: string) => {
    const piece = squash(fragment).replace(/…$/, "").trim();
    return piece.length >= 10 && sent.some((text) => text.includes(piece));
  };
  const quoted = [...body.matchAll(/[“"«]([^”"»]{10,})[”"»]/gu)].map((m) => m[1]);
  const openQuote = /[“"«]([^”"»]{10,})$/u.exec(body.trim());
  if (openQuote) quoted.push(openQuote[1]);
  return quoted.some(found) || (squash(body).length >= 20 && found(body));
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
