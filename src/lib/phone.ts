/**
 * Normalize a phone number to E.164. US/Canada 10- and 11-digit forms
 * get +1. Returns null when the value can't be a real number.
 */
export function normalizePhone(value: string | null | undefined): string | null {
  if (!value) {
    return null;
  }

  const trimmed = value.trim();
  const digits = trimmed.replace(/\D/g, "");

  if (trimmed.startsWith("+")) {
    return /^[1-9]\d{7,14}$/.test(digits) ? `+${digits}` : null;
  }

  if (digits.length === 10) {
    return `+1${digits}`;
  }

  if (digits.length === 11 && digits.startsWith("1")) {
    return `+${digits}`;
  }

  return null;
}

// What Twilio puts in `From` when the caller ID is withheld.
// (The numbers spell ANONYMOUS, RESTRICTED, BLOCKED, UNAVAILABLE on a keypad.)
const WITHHELD_CALLER_IDS = new Set(["+266696687", "+7378742833", "+2562533", "+8656696"]);

// Valid North American number: area code and exchange can't start with 0 or 1.
const NANP_E164 = /^\+1[2-9]\d{2}[2-9]\d{6}$/;

/**
 * True when we can (and are willing to) text this number: a real US/Canada
 * number, not a withheld caller ID. Week 1 only texts +1 numbers.
 */
export function isTextablePhone(value: string | null | undefined): boolean {
  const normalized = normalizePhone(value);
  if (!normalized || WITHHELD_CALLER_IDS.has(normalized)) {
    return false;
  }
  return NANP_E164.test(normalized);
}

/** +19125551234 -> (912) 555-1234. Other formats are returned unchanged. */
export function formatPhoneForDisplay(e164: string): string {
  const match = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(e164);
  return match ? `(${match[1]}) ${match[2]}-${match[3]}` : e164;
}
