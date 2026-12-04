import type { Client } from "@/lib/clients/types";
import { isTextablePhone, normalizePhone } from "@/lib/phone";

export type CallOutcome = "answered" | "missed";

/** DialCallStatus values that mean the owner's leg was connected. */
const CONNECTED_DIAL_STATUSES = new Set(["completed", "answered"]);

export type CallOutcomeInput = {
  /** DialCallStatus from the <Dial action> callback, when that's the source. */
  dialCallStatus?: string | null;
  /** From the REST lookup in the status-callback fallback. */
  forwardedLegAnswered?: boolean | null;
  /** Client has call screening on. */
  screening: boolean;
  /** Owner pressed 1 on the screening prompt. */
  ownerAccepted: boolean;
};

/**
 * Answered only when the owner's leg was positively connected (and, with
 * screening on, the owner pressed 1). Everything else, including statuses
 * we don't recognize, is a missed call: texting a caller we did reach is a
 * smaller mistake than ignoring one we didn't.
 */
export function decideCallOutcome(input: CallOutcomeInput): CallOutcome {
  const connected = input.dialCallStatus
    ? CONNECTED_DIAL_STATUSES.has(input.dialCallStatus.toLowerCase())
    : input.forwardedLegAnswered === true;

  if (!connected) {
    return "missed";
  }
  if (input.screening && !input.ownerAccepted) {
    return "missed";
  }
  return "answered";
}

export type TextBackBlocker = "client_inactive" | "caller_not_textable" | "caller_is_owner" | "opted_out" | "recently_texted";

/** Checks that need no database lookup. Returns the reason not to text, or null. */
export function getStaticTextBackBlocker(
  client: Pick<Client, "active" | "owner_cell">,
  callerPhone: string | null,
): TextBackBlocker | null {
  if (!client.active) {
    return "client_inactive";
  }
  if (!callerPhone || !isTextablePhone(callerPhone)) {
    return "caller_not_textable";
  }
  if (normalizePhone(callerPhone) === normalizePhone(client.owner_cell)) {
    return "caller_is_owner";
  }
  return null;
}
