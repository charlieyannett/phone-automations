/**
 * Carrier compliance keywords. A keyword only counts when it is the whole
 * message (ignoring case, surrounding spaces and trailing punctuation), the
 * same way Twilio and the carriers match them: "Stop" opts out, "stop
 * calling me at work" is an ordinary message.
 */
const STOP_KEYWORDS = new Set(["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT", "OPTOUT", "REVOKE"]);
const START_KEYWORDS = new Set(["START", "UNSTOP"]);
const HELP_KEYWORDS = new Set(["HELP", "INFO"]);

/**
 * `yes` re-subscribes only someone who is currently opted out. From anyone
 * else it's an ordinary reply ("Yes, Tuesday works").
 */
export type Keyword = { kind: "stop" | "start" | "help" | "yes"; word: string };

export function classifyKeyword(body: string | null | undefined): Keyword | null {
  const word = (body ?? "")
    .trim()
    .replace(/[.!?]+$/, "")
    .trim()
    .toUpperCase();

  if (!word || /\s/.test(word)) {
    return null;
  }
  if (STOP_KEYWORDS.has(word)) return { kind: "stop", word };
  if (START_KEYWORDS.has(word)) return { kind: "start", word };
  if (HELP_KEYWORDS.has(word)) return { kind: "help", word };
  if (word === "YES") return { kind: "yes", word };
  return null;
}

/**
 * STOP, START or HELP: always handled by the compliance replies, never by the
 * assistant or the owner. A bare "Yes" isn't one: it only re-subscribes
 * someone opted out, and from anyone else it's an ordinary reply.
 */
export function isComplianceKeyword(body: string | null | undefined): boolean {
  const keyword = classifyKeyword(body);
  return keyword !== null && keyword.kind !== "yes";
}
