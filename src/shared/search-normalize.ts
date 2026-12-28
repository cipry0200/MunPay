/**
 * Pure Romanian-aware search normalization and exact BigInt money matching helpers.
 * Handles both cedilla (`ş`/`Ş`/`ţ`/`Ţ`) and comma-below (`ș`/`Ș`/`ț`/`Ț`),
 * combining diacritics (`ă`/`â`/`î`), case folding, and whitespace collapsing.
 */

import { parseDashboardAmountToBani, stringToBani } from './money';
import type { InvoiceRecord, PaymentTransfer } from './types';

const MONEY_QUERY_RE = /^[+-]?\s*\d{1,3}(?:[.\s]\d{3})*(?:[.,]\d{1,2})?\s*(?:ron|lei)?$|^[+-]?\s*\d+(?:[.,]\d{1,2})?\s*(?:ron|lei)?$/i;
const DATE_LIKE_RE = /^\d{4}-\d{1,2}(?:-\d{1,2})?$/;
const NON_ASCII_RE = /[^\x00-\x7F]/;
const RO_DIACRITIC_RE = /[\u015f\u015e\u0219\u0218\u0163\u0162\u021b\u021a\u0103\u0102\u00e2\u00c2\u00ee\u00ce]/g;
const RO_DIACRITIC_MAP: Record<string, string> = {
  '\u015f': 's',
  '\u015e': 's',
  '\u0219': 's',
  '\u0218': 's',
  '\u0163': 't',
  '\u0162': 't',
  '\u021b': 't',
  '\u021a': 't',
  '\u0103': 'a',
  '\u0102': 'a',
  '\u00e2': 'a',
  '\u00c2': 'a',
  '\u00ee': 'i',
  '\u00ce': 'i'
};

export interface ParsedMoneySearchCriteria {
  readonly queryBani: bigint;
  readonly exactOnly: boolean;
}

/**
 * Normalizes any text for accent-insensitive, case-insensitive Romanian search.
 * Fast-paths pure ASCII strings and maps both cedilla (`ş`/`ţ`) and comma-below (`ș`/`ț`)
 * variants cleanly to ASCII `s`/`t`, skipping Unicode NFD when no other non-ASCII chars remain.
 */
export function normalizeSearchText(raw: string): string {
  if (!raw) return '';
  if (!NON_ASCII_RE.test(raw)) {
    return raw.toLowerCase().replace(/\s+/g, ' ').trim();
  }
  const mapped = raw.replace(RO_DIACRITIC_RE, (ch) => RO_DIACRITIC_MAP[ch] ?? ch);
  const folded = NON_ASCII_RE.test(mapped)
    ? mapped.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    : mapped;
  return folded.toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * Returns true if the trimmed query looks like a decimal money value
 * (has a `,` separator, or a `.` separator whose trailing segment has 1 or 2 digits,
 * distinguishing `"12.50"` from thousands-grouped `"1.234"`).
 */
function hasExplicitDecimalSeparator(trimmedQuery: string): boolean {
  const withoutCurrency = trimmedQuery
    .replace(/\b(?:ron|lei)\b/gi, '')
    .replace(/\s+/g, '');
  if (withoutCurrency.includes(',')) return true;
  if (withoutCurrency.includes('.')) {
    const parts = withoutCurrency.split('.');
    if (parts.length === 2 && parts[1] && parts[1].length >= 1 && parts[1].length <= 2) {
      return true;
    }
  }
  return false;
}

/**
 * Parses a Romanian currency search query into exact `bigint` bani:
 * - `"10"` -> `1000n`
 * - `"10,00"` / `"10.00"` -> `1000n`
 * - `"1.234,56"` / `"1 234,56"` -> `123456n`
 * - `"248,5"` / `"248,50 RON"` -> `24850n`
 * - `"-100,00"` -> `-10000n`
 *
 * Returns `null` if the input is not a money query (e.g., invoice number or date).
 */
export function parseSearchMoneyBani(raw: string): bigint | null {
  if (!raw) return null;
  const cleaned = raw
    .replace(/\u00a0/g, ' ')
    .replace(/\u202f/g, ' ')
    .replace(/[−–—]/g, '-')
    .trim();

  if (!cleaned) return null;
  if (DATE_LIKE_RE.test(cleaned)) return null;
  if (!MONEY_QUERY_RE.test(cleaned)) return null;

  try {
    return parseDashboardAmountToBani(cleaned);
  } catch {
    return null;
  }
}

/**
 * Parses a money search query once so large list filters do not re-parse per row.
 */
export function parseMoneySearchCriteria(query: string): ParsedMoneySearchCriteria | null {
  const queryBani = parseSearchMoneyBani(query);
  if (queryBani === null) return null;
  return {
    queryBani,
    exactOnly: hasExplicitDecimalSeparator(query.trim())
  };
}

/**
 * Matches a monetary value (`bigint` or decimal integer bani string) against a pre-parsed
 * money search criteria returned by `parseMoneySearchCriteria`.
 */
export function matchesParsedMoney(
  baniStr: string | bigint,
  criteria: ParsedMoneySearchCriteria | null
): boolean {
  if (!criteria) return false;
  let targetBani: bigint;
  try {
    targetBani = typeof baniStr === 'bigint' ? baniStr : stringToBani(baniStr);
  } catch {
    return false;
  }

  if (targetBani === criteria.queryBani) return true;
  if (criteria.exactOnly) return false;
  return targetBani / 100n === criteria.queryBani / 100n;
}

/**
 * Matches a monetary value (`bigint` or decimal integer bani string) against a user query.
 * - Queries WITH an explicit decimal separator (e.g. `"248,50"`, `"248,5"`, `"248.50"`)
 *   require an **exact** bani match (`targetBani === queryBani`).
 * - Queries WITHOUT a decimal separator (integer lei queries, e.g. `"248"`, `"1.234"`, `"-100"`)
 *   match either exact bani OR the same integer lei part (`targetBani / 100n === queryBani / 100n`),
 *   so searching `"248"` finds both `248,00 RON` and `248,50 RON`.
 */
export function matchesMoneyQuery(baniStr: string | bigint, query: string): boolean {
  return matchesParsedMoney(baniStr, parseMoneySearchCriteria(query));
}

/**
 * Precomputes a normalized searchable haystack for an `InvoiceRecord`.
 */
export function buildInvoiceSearchHaystack(inv: InvoiceRecord): string {
  return normalizeSearchText(
    [
      inv.locationName,
      inv.providerName,
      inv.invoiceNumber,
      inv.cif,
      inv.referintaConferinta,
      inv.issueDate,
      inv.dueDate ?? '',
      inv.opNumber ?? '',
      inv.destinationIban,
      inv.hiddenReason ?? ''
    ].join(' ')
  );
}

/**
 * Precomputes a normalized searchable haystack for a `PaymentTransfer`.
 */
export function buildTransferSearchHaystack(tr: PaymentTransfer): string {
  return normalizeSearchText(
    [
      tr.locationName,
      tr.providerName,
      tr.invoiceNumber,
      tr.bankOrderId ?? '',
      tr.paymentReference,
      tr.issueDate,
      tr.destinationIban,
      tr.sourceIban,
      tr.beneficiaryName
    ].join(' ')
  );
}

/**
 * Splits a normalized query once into non-empty search tokens.
 */
export function tokenizeSearchQuery(normalizedQuery: string): readonly string[] {
  if (!normalizedQuery) return [];
  return normalizedQuery.split(' ').filter(Boolean);
}

/**
 * Checks that every pre-split token appears in `haystack`.
 */
export function matchesSearchTokens(haystack: string, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return true;
  if (!haystack) return false;
  for (let i = 0; i < tokens.length; i++) {
    if (!haystack.includes(tokens[i]!)) {
      return false;
    }
  }
  return true;
}

/**
 * Checks that every whitespace-delimited token of `normalizedQuery` appears in `haystack`.
 * Both arguments are expected to be normalized via `normalizeSearchText`.
 */
export function matchesNormalizedQuery(haystack: string, normalizedQuery: string): boolean {
  if (!normalizedQuery) return true;
  return matchesSearchTokens(haystack, tokenizeSearchQuery(normalizedQuery));
}
