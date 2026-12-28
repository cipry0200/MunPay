/**
 * Shared pure date, timezone (`Europe/Bucharest`), and scope helpers.
 */

import type { ChurchLocation, PortalAccount } from '../../shared/types';

export const PLACEHOLDER_IMPORTED_EMAIL = 'importat@local.invalid';

const BUCHAREST_DATE_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Bucharest',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit'
});

/**
 * Returns true when a portal account or location is personal (`kind === 'personal'`
 * or `rule === 'PERSONAL_NO_CASHIER'`).
 */
export function isPersonalScope(
  portalAccount: PortalAccount | null | undefined,
  location: ChurchLocation | null | undefined
): boolean {
  return portalAccount?.kind === 'personal' || location?.rule === 'PERSONAL_NO_CASHIER';
}

/**
 * Normalizes a date-only (`YYYY-MM-DD`) or ISO timestamp string to `YYYY-MM-DD`
 * in `Europe/Bucharest`. Date-only values are preserved verbatim without shift.
 */
export function toBucharestDateOnly(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return trimmed;
  }
  if (/^\d{4}-\d{2}-\d{2}[T\s]/.test(trimmed)) {
    const parsed = new Date(trimmed);
    if (!Number.isNaN(parsed.getTime())) {
      const parts = BUCHAREST_DATE_FMT.formatToParts(parsed);
      const y = parts.find((p) => p.type === 'year')?.value;
      const m = parts.find((p) => p.type === 'month')?.value;
      const d = parts.find((p) => p.type === 'day')?.value;
      if (y && m && d) return `${y}-${m}-${d}`;
    }
    return trimmed.slice(0, 10);
  }
  return null;
}

/**
 * Returns `YYYY-MM` in `Europe/Bucharest`, or `'nedatat'` when absent/invalid.
 */
export function toBucharestMonth(raw: string | null | undefined): string {
  const dateOnly = toBucharestDateOnly(raw);
  return dateOnly ? dateOnly.slice(0, 7) : 'nedatat';
}
