/**
 * Pure Romanian date formatting & relative due-date helpers pinned strictly to
 * `Europe/Bucharest`, using zero-ICU fast paths for `YYYY-MM-DD` date-only strings,
 * bounded caches for full ISO timestamps, and cached `Intl.DateTimeFormat` singletons.
 */

const BUCHAREST_TZ = 'Europe/Bucharest';
const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const PORTAL_NAIVE_DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/;
const MS_PER_DAY = 86_400_000;
const MAX_CACHE_ENTRIES = 2048;

/** Matches `Intl.DateTimeFormat('ro-RO', { month: 'short' })` byte-for-byte. */
export const RO_MONTHS_SHORT = [
  'ian.',
  'feb.',
  'mar.',
  'apr.',
  'mai',
  'iun.',
  'iul.',
  'aug.',
  'sept.',
  'oct.',
  'nov.',
  'dec.'
] as const;

const BUCHAREST_KEY_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: BUCHAREST_TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit'
});

const BUCHAREST_DATE_RO_FMT = new Intl.DateTimeFormat('ro-RO', {
  timeZone: BUCHAREST_TZ,
  day: 'numeric',
  month: 'short',
  year: 'numeric'
});

const BUCHAREST_DATETIME_RO_FMT = new Intl.DateTimeFormat('ro-RO', {
  timeZone: BUCHAREST_TZ,
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false
});

const dateKeyCache = new Map<string, string | null>();
const dateRoCache = new Map<string, string>();
const dateTimeRoCache = new Map<string, string>();

let cachedNowMinute = -1;
let cachedNowKey: string | null = null;
let cachedNowUtcDayMs: number | null = null;

function setBoundedCache<V>(cache: Map<string, V>, key: string, value: V): void {
  if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) {
      cache.delete(oldestKey);
    }
  }
  cache.set(key, value);
}

function isValidYmd(y: number, mo: number, d: number): boolean {
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  if (d <= 28) return true;
  if (mo === 4 || mo === 6 || mo === 9 || mo === 11) return d <= 30;
  if (mo === 2) {
    const isLeap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
    return isLeap ? d <= 29 : d <= 28;
  }
  return true;
}

function parseExactYmd(s: string): [number, number, number] | null {
  if (s.length !== 10 || s.charCodeAt(4) !== 45 || s.charCodeAt(7) !== 45) {
    return null;
  }
  const m = DATE_ONLY_RE.exec(s);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  return isValidYmd(y, mo, d) ? [y, mo, d] : null;
}

function formatYmdRo(y: number, mo: number, d: number): string {
  return `${d} ${RO_MONTHS_SHORT[mo - 1]} ${y}`;
}

function dateKeyToUtcDayMs(dateKey: string): number | null {
  const ymd = parseExactYmd(dateKey);
  if (!ymd) return null;
  return Date.UTC(ymd[0], ymd[1] - 1, ymd[2], 0, 0, 0);
}

function getTodayBucket(nowDate: Date): { key: string; dayMs: number } | null {
  const ms = nowDate.getTime();
  if (!Number.isFinite(ms)) return null;
  const minuteBucket = Math.floor(ms / 60_000);
  if (minuteBucket === cachedNowMinute && cachedNowKey !== null && cachedNowUtcDayMs !== null) {
    return { key: cachedNowKey, dayMs: cachedNowUtcDayMs };
  }
  const key = BUCHAREST_KEY_FMT.format(nowDate);
  const dayMs = dateKeyToUtcDayMs(key);
  if (dayMs === null) return null;
  cachedNowMinute = minuteBucket;
  cachedNowKey = key;
  cachedNowUtcDayMs = dayMs;
  return { key, dayMs };
}

/**
 * Converts an ISO timestamp or date-only string into its `Europe/Bucharest`
 * calendar date key (`YYYY-MM-DD`).
 *
 * - Date-only `YYYY-MM-DD` strings are preserved calendar-exact with zero TZ shift.
 * - Full ISO timestamps with `Z` or `±HH:MM` are converted to `Europe/Bucharest`
 *   (e.g. `"2026-11-30T22:30:00Z"` -> `"2026-12-01"`).
 * - Naive portal timestamps (`"2026-12-01 09:15:00"`) preserve their local calendar date.
 */
export function toBucharestDateKey(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const trimmed = iso.trim();
  if (!trimmed) return null;

  if (trimmed.length === 10 && trimmed.charCodeAt(4) === 45 && trimmed.charCodeAt(7) === 45) {
    return parseExactYmd(trimmed) ? trimmed : null;
  }

  const cached = dateKeyCache.get(trimmed);
  if (cached !== undefined) return cached;

  const naive = PORTAL_NAIVE_DATETIME_RE.exec(trimmed);
  if (naive) {
    const key = `${naive[1]}-${naive[2]}-${naive[3]}`;
    const result = parseExactYmd(key) ? key : null;
    setBoundedCache(dateKeyCache, trimmed, result);
    return result;
  }

  const parsed = new Date(trimmed);
  if (!Number.isFinite(parsed.getTime())) {
    setBoundedCache(dateKeyCache, trimmed, null);
    return null;
  }

  const result = BUCHAREST_KEY_FMT.format(parsed);
  setBoundedCache(dateKeyCache, trimmed, result);
  return result;
}

/**
 * Formats an ISO timestamp or date-only string in Romanian short format pinned
 * to `Europe/Bucharest` (e.g. `"1 dec. 2026"`). Date-only strings never shift day
 * and bypass ICU `Intl.DateTimeFormat` entirely.
 */
export function formatRoDateBucharest(iso: string | null | undefined): string {
  if (!iso) return '';
  const trimmed = iso.trim();
  if (!trimmed) return '';

  if (trimmed.length === 10 && trimmed.charCodeAt(4) === 45 && trimmed.charCodeAt(7) === 45) {
    const ymd = parseExactYmd(trimmed);
    return ymd ? formatYmdRo(ymd[0], ymd[1], ymd[2]) : trimmed;
  }

  const cached = dateRoCache.get(trimmed);
  if (cached !== undefined) return cached;

  const naive = PORTAL_NAIVE_DATETIME_RE.exec(trimmed);
  if (naive) {
    const y = Number(naive[1]);
    const mo = Number(naive[2]);
    const d = Number(naive[3]);
    const result = isValidYmd(y, mo, d) ? formatYmdRo(y, mo, d) : trimmed;
    setBoundedCache(dateRoCache, trimmed, result);
    return result;
  }

  const parsed = new Date(trimmed);
  if (!Number.isFinite(parsed.getTime())) {
    setBoundedCache(dateRoCache, trimmed, trimmed);
    return trimmed;
  }

  const result = BUCHAREST_DATE_RO_FMT.format(parsed);
  setBoundedCache(dateRoCache, trimmed, result);
  return result;
}

/**
 * Formats an ISO timestamp in Romanian short date+time format pinned to
 * `Europe/Bucharest` (e.g. `"1 dec. 2026, 00:30"`).
 */
export function formatRoDateTimeBucharest(iso: string | null | undefined): string {
  if (!iso) return '';
  const trimmed = iso.trim();
  if (!trimmed) return '';

  if (trimmed.length === 10 && trimmed.charCodeAt(4) === 45 && trimmed.charCodeAt(7) === 45) {
    const ymd = parseExactYmd(trimmed);
    return ymd ? formatYmdRo(ymd[0], ymd[1], ymd[2]) : trimmed;
  }

  const cached = dateTimeRoCache.get(trimmed);
  if (cached !== undefined) return cached;

  const naive = PORTAL_NAIVE_DATETIME_RE.exec(trimmed);
  if (naive) {
    const y = Number(naive[1]);
    const mo = Number(naive[2]);
    const d = Number(naive[3]);
    const result = isValidYmd(y, mo, d)
      ? `${formatYmdRo(y, mo, d)}, ${naive[4]}:${naive[5]}`
      : trimmed;
    setBoundedCache(dateTimeRoCache, trimmed, result);
    return result;
  }

  const parsed = new Date(trimmed);
  if (!Number.isFinite(parsed.getTime())) {
    setBoundedCache(dateTimeRoCache, trimmed, trimmed);
    return trimmed;
  }

  const result = BUCHAREST_DATETIME_RO_FMT.format(parsed);
  setBoundedCache(dateTimeRoCache, trimmed, result);
  return result;
}

export interface RelativeDueDateBadge {
  label: string;
  tone: 'neutral' | 'amber' | 'red';
  exactDateRo: string;
  daysDiff: number;
}

/**
 * Computes a calm Romanian relative due-date badge strictly in `Europe/Bucharest`
 * calendar days.
 * - `daysDiff < 0`: `'Întârziată (N zile)'` (`red`)
 * - `daysDiff === 0`: `'Scadentă astăzi'` (`amber`)
 * - `daysDiff === 1`: `'Scadentă mâine'` (`amber`)
 * - `2 <= daysDiff <= 5`: `'Peste N zile'` (`amber`)
 * - `daysDiff > 5`: `'Peste N zile'` (`neutral`)
 */
export function getRelativeDueDateBadge(
  dueDateIso: string | null | undefined,
  nowDate: Date = new Date(),
  precomputedTodayKey?: string
): RelativeDueDateBadge | null {
  const dueKey = toBucharestDateKey(dueDateIso);
  if (!dueKey) return null;

  const dueYmd = parseExactYmd(dueKey);
  if (!dueYmd) return null;

  let todayMs: number | null;
  if (precomputedTodayKey) {
    todayMs = dateKeyToUtcDayMs(precomputedTodayKey);
  } else {
    const bucket = getTodayBucket(nowDate);
    todayMs = bucket ? bucket.dayMs : null;
  }
  if (todayMs === null) return null;

  const dueMs = Date.UTC(dueYmd[0], dueYmd[1] - 1, dueYmd[2], 0, 0, 0);
  const daysDiff = Math.round((dueMs - todayMs) / MS_PER_DAY);
  const exactDateRo = formatYmdRo(dueYmd[0], dueYmd[1], dueYmd[2]);

  if (daysDiff < 0) {
    const overdueDays = -daysDiff;
    return {
      label: `Întârziată (${overdueDays} ${overdueDays === 1 ? 'zi' : 'zile'})`,
      tone: 'red',
      exactDateRo,
      daysDiff
    };
  }

  if (daysDiff === 0) {
    return { label: 'Scadentă astăzi', tone: 'amber', exactDateRo, daysDiff };
  }

  if (daysDiff === 1) {
    return { label: 'Scadentă mâine', tone: 'amber', exactDateRo, daysDiff };
  }

  return {
    label: `Peste ${daysDiff} zile`,
    tone: daysDiff <= 5 ? 'amber' : 'neutral',
    exactDateRo,
    daysDiff
  };
}
