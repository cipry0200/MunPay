/**
 * Romanian mobile phone normalization for WhatsApp delivery.
 * Strict E.164 `+407XXXXXXXX` for storage/display and `407XXXXXXXX` for WhatsApp URLs.
 */

const RO_E164_RE = /^\+407\d{8}$/;

/**
 * Normalizes Romanian phone inputs such as:
 * - `"0740 123 456"` -> `"+40740123456"`
 * - `"0740-123-456"` -> `"+40740123456"`
 * - `"0040 740 123 456"` -> `"+40740123456"`
 * - `"+40 740 123 456"` -> `"+40740123456"`
 * - `"40740123456"` -> `"+40740123456"`
 * - `"740123456"` -> `"+40740123456"`
 *
 * Returns `null` if invalid or empty.
 */
export function normalizeRoPhone(raw: string): string | null {
  if (!raw) return null;
  const cleaned = raw.replace(/[\s().-]+/g, '').trim();
  if (!cleaned) return null;

  let candidate: string;
  if (cleaned.startsWith('+')) {
    candidate = cleaned;
  } else if (cleaned.startsWith('0040')) {
    candidate = '+40' + cleaned.slice(4);
  } else if (cleaned.startsWith('40') && cleaned.length === 11) {
    candidate = '+' + cleaned;
  } else if (cleaned.startsWith('07') && cleaned.length === 10) {
    candidate = '+40' + cleaned.slice(1);
  } else if (cleaned.startsWith('7') && cleaned.length === 9) {
    candidate = '+40' + cleaned;
  } else {
    return null;
  }

  return RO_E164_RE.test(candidate) ? candidate : null;
}

export function isValidRoPhone(raw: string): boolean {
  return normalizeRoPhone(raw) !== null;
}

/**
 * Returns digits-only international format (`407XXXXXXXX`) for `https://wa.me/<digits>`.
 * Throws if invalid.
 */
export function toWaDigits(raw: string): string {
  const e164 = normalizeRoPhone(raw);
  if (!e164) {
    throw new Error(`Număr de telefon românesc invalid: "${raw}"`);
  }
  return e164.slice(1);
}

/**
 * Formats `+40740123456` as `+40 740 123 456` for calm UI display.
 */
export function formatRoPhone(raw: string): string {
  const e164 = normalizeRoPhone(raw);
  if (!e164) return raw;
  return `+40 ${e164.slice(3, 6)} ${e164.slice(6, 9)} ${e164.slice(9, 12)}`;
}
