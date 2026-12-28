/**
 * IBAN normalization, ISO 7064 Mod-97-10 validation, and Conferința Muntenia allowlist.
 */

export const MUNTENIA_CONFERENCE_BENEFICIARY = 'BISERICA ADVENTISTA ZIUA SAPTEA CM';
export const MUNTENIA_CONFERENCE_IBAN = 'RO98RNCB0074029236240001';
export const DEFAULT_ALLOWED_CONFERENCE_IBANS: readonly string[] = [MUNTENIA_CONFERENCE_IBAN];

/**
 * Strips whitespace/hyphens and uppercases an IBAN.
 */
export function normalizeIban(raw: string): string {
  return raw.replace(/[\s-]+/g, '').toUpperCase();
}

/**
 * Groups an IBAN in blocks of 4 characters for calm human reading.
 */
export function formatIban(raw: string): string {
  const clean = normalizeIban(raw);
  return clean.replace(/(.{4})(?=.)/g, '$1 ');
}

/**
 * Strict ISO 7064 Mod-97-10 validation.
 * For Romanian IBANs (`RO`), also asserts exact length of 24 characters.
 */
export function isValidIban(raw: string): boolean {
  const iban = normalizeIban(raw);
  if (!/^[A-Z]{2}[0-9]{2}[A-Z0-9]{11,30}$/.test(iban)) {
    return false;
  }
  if (iban.startsWith('RO') && iban.length !== 24) {
    return false;
  }

  // Rearrange: move first 4 chars to the end
  const rearranged = iban.slice(4) + iban.slice(0, 4);

  // Convert letters A-Z -> 10-35 and compute mod 97 streaming (avoids float overflow)
  let remainder = 0;
  for (let i = 0; i < rearranged.length; i++) {
    const ch = rearranged.charCodeAt(i);
    if (ch >= 48 && ch <= 57) {
      remainder = (remainder * 10 + (ch - 48)) % 97;
    } else if (ch >= 65 && ch <= 90) {
      const val = ch - 55; // A=10 .. Z=35
      remainder = (remainder * 100 + val) % 97;
    } else {
      return false;
    }
  }
  return remainder === 1;
}

/**
 * Checks whether an IBAN is valid and matches the approved Conference destination allowlist.
 */
export function isAllowedConferenceIban(
  raw: string,
  allowlist: readonly string[] = DEFAULT_ALLOWED_CONFERENCE_IBANS
): boolean {
  const normalized = normalizeIban(raw);
  if (!isValidIban(normalized)) return false;
  return allowlist.some((allowed) => normalizeIban(allowed) === normalized);
}

/**
 * Returns true if the normalized IBAN belongs to BCR (`RNCB` bank code at positions 4..8).
 */
export function isBcrRomanianIban(raw: string): boolean {
  const normalized = normalizeIban(raw);
  return isValidIban(normalized) && normalized.startsWith('RO') && normalized.slice(4, 8) === 'RNCB';
}
