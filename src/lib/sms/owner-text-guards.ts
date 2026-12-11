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
 * Phone numbers a text may contain, as they'd be stored: full E.164 numbers
 * (`exact`) and 7-digit local numbers, matched against the end of a stored
 * number (`suffixes`).
 */
export type PhoneCandidates = { exact: string[]; suffixes: string[] };

/** What people put between digit groups: spaces, dots, brackets, slashes, any kind of dash. */
const SEPARATOR = String.raw`[\s.()/\- ‐-―−]`;
/** Digit groups joined by short runs of separators: one number, or several written next to each other. */
const DIGIT_CHAIN = new RegExp(String.raw`\d+(?:${SEPARATOR}{1,3}\d+)*`, "g");

/**
 * Every phone number written in a text, in any common format (912-555-9876,
 * (912) 555-9876, +1 912 555 9876, 912.555.9876, 912 / 555 – 9876,
 * 555-9876), even with other numbers right next to it ("912-555-9876 9am",
 * "Unit 5 (912) 555-9876", one number per line). A number is a run of whole
 * digit groups ending in a 4-digit group (or one block of digits): 10 digits,
 * 11 starting with 1, or 7 written as 3 + 4. Inside a long block of digits
 * with no separators, every 10 digits count.
 */
export function phoneCandidatesIn(text: string): PhoneCandidates {
  const exact = new Set<string>();
  const suffixes = new Set<string>();
  for (const chain of text.match(DIGIT_CHAIN) ?? []) {
    const groups = chain.match(/\d+/g) ?? [];
    for (let i = 0; i < groups.length; i += 1) {
      let digits = "";
      for (let j = i; j < groups.length && digits.length < 11; j += 1) {
        digits += groups[j];
        const whole = j === i;
        const endsLikeANumber = whole || groups[j].length === 4 || groups[j].length === 7;
        if (!endsLikeANumber) continue;
        if (digits.length === 10) exact.add(`+1${digits}`);
        if (digits.length === 11 && digits.startsWith("1")) exact.add(`+${digits}`);
        if (digits.length === 7 && (whole || (j === i + 1 && groups[i].length === 3 && groups[j].length === 4))) {
          suffixes.add(digits);
        }
      }
      const block = groups[i];
      if (block.length > 11 || (block.length === 11 && !block.startsWith("1"))) {
        for (let k = 0; k + 10 <= block.length; k += 1) exact.add(`+1${block.slice(k, k + 10)}`);
      }
    }
  }
  return { exact: [...exact], suffixes: [...suffixes] };
}

/** The candidates that aren't any of these numbers (a 7-digit suffix counts as a number it ends). */
export function otherThan(candidates: PhoneCandidates, phones: string[]): PhoneCandidates {
  const digits = phones.map((phone) => phone.replace(/\D/g, ""));
  return {
    exact: candidates.exact.filter((phone) => !phones.includes(phone)),
    suffixes: candidates.suffixes.filter((suffix) => !digits.some((d) => d.endsWith(suffix))),
  };
}

export function hasCandidates(candidates: PhoneCandidates): boolean {
  return candidates.exact.length > 0 || candidates.suffixes.length > 0;
}

/**
 * "DONE with 9125559876", "Done. 9125559876 thanks", "Done9125559876",
 * "CALL 9125559876 now", "AI OFF for 9125559876": a command word, then
 * anything with a phone number in it. Not a valid command (those were tried
 * first), and never passed on to a customer, because it would hand them
 * another customer's number. The business's own numbers (`allowed`, e.g.
 * "Done! Call me at <owner cell>") don't count.
 */
export function malformedCommand(body: string, allowed: string[] = []): string | null {
  const match = /^\s*(done|call|ai\s*(?:on|off))(?![a-z])([\s\S]*)$/i.exec(body);
  if (!match) return null;
  const numbers = otherThan(phoneCandidatesIn(match[2]), allowed);
  return hasCandidates(numbers) ? match[1].toUpperCase().replace(/\s+/g, " ").replace(/^AI(ON|OFF)$/, "AI $1") : null;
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

/** The app writes customers' numbers like this in every text that names one. */
const DISPLAY_PHONE = /\(\d{3}\) \d{3}-\d{4}/;

/**
 * Quote marks in any locale: “…” "…" «…» „…“ „…” ”…” ‚…‘ ‹…› 「…」 『…』.
 * \p{Pi} and \p{Pf} are the opening and closing quotes; „ ‚ 「 『 open too.
 */
const OPEN_QUOTE = String.raw`[\p{Pi}\p{Pf}"„‚「『]`;
const CLOSE_QUOTE = String.raw`[\p{Pi}\p{Pf}"」』]`;
const QUOTE_CHAR = String.raw`\p{Pi}\p{Pf}"„‚「『」』`;
const QUOTED_SPAN = new RegExp(`${OPEN_QUOTE}([^${QUOTE_CHAR}]{10,})${CLOSE_QUOTE}`, "gu");
const OPEN_TO_END = new RegExp(`${OPEN_QUOTE}([^${QUOTE_CHAR}]{10,})$`, "u");

/**
 * The owner's text quotes or copies one of the texts we sent them, whatever
 * the language or reaction format (e.g. `Le gusta “Review request sent to …”`,
 * `„Text from (912) …“ gefällt mir`): a quoted span of 10+ characters, or the
 * whole text, found in a recent text to the owner. To count, the copied part
 * must carry a customer's number as the app writes it, or be most of that
 * text: the owner quoting a customer's own words back ("Confirming
 * “123 Oak Street”") or a common phrase is a normal reply.
 */
export function quotesRecentOwnerText(body: string, recentOwnerTexts: string[]): boolean {
  const sent = recentOwnerTexts.map(squash);
  const found = (fragment: string) => {
    const piece = squash(fragment).replace(/…$/, "").trim();
    if (piece.length < 10) return false;
    const marked = DISPLAY_PHONE.test(piece);
    return sent.some((text) => text.includes(piece) && (marked || piece.length >= 0.8 * text.length));
  };
  const quoted = [...body.matchAll(QUOTED_SPAN)].map((m) => m[1]);
  const openQuote = OPEN_TO_END.exec(body.trim());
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
