/**
 * Centralized, pure, deterministic transaction & proof-modal matcher for BCR George.
 *
 * Single source of truth used uniformly across:
 * - Primary debit transaction history matching (`tr[data-cy^="transaction-list-item-DR"]`)
 * - Official BCR `Descarca si printeaza` confirmation modal DOM verification
 * - Legacy `#/orders` secondary order matching
 * - Automated post-ambiguity reconciliation (`reconcileOrder`)
 * - Per-row failed-order rejection corroboration (`[data-cy="failed-orders-list"]`)
 *
 * Key financial safety invariants (v0.1.2-safety):
 * - Exact `BigInt` bani comparisons with strict numeric boundaries (`100,00 RON` NEVER
 *   matches `1.100,00 RON`, `1,58` NEVER matches `11,58`, `0,07` NEVER matches `10,07`).
 * - Explicit sign & balance-context awareness (`hasExactDebitRonAmount`): a positive
 *   balance (`Sold: 100,00 RON`) or incoming credit (`+100,00 RON`) or differing debit
 *   (`-500,00 RON`) NEVER masquerades as the expected debit.
 * - Explicit `RON` currency enforcement (rejects `EUR`, `USD`, `GBP`, `CHF`).
 * - Bounded reference matching (`APA/0236/2489` NEVER matches `APA/0236/99001122`).
 * - Multi-word negative/negation phrases checked FIRST (`nu a fost executată`,
 *   `nu s-a procesat`, `nu este aprobată`, `eroare`, `expirat`, `fonduri insuficiente`).
 * - `plată instant` alone is NOT a confirmation status (`unknown` until explicit confirmation).
 * - Time-window validation (`matchesTimeWindow`) supporting ISO, RO dotted/slashed, and
 *   short Romanian month names (`24. dec`, `24. dec 2026`).
 * - Per-row failed-order matching (`matchFailedOrderRow` / `matchFailedOrderRows`) preventing
 *   cross-row mashups of row 1's reference with row 2's amount.
 * - IBAN role enforcement (`Titular` = source IBAN, `Partener` = destination IBAN).
 */

import { normalizeIban } from '../../shared/iban';
import { parseDashboardAmountToBani } from '../../shared/money';
import { toBucharestDateOnly } from './date-utils';

export type BankStatusKind =
  | 'confirmed_positive'
  | 'negative_rejected'
  | 'pending_unsigned'
  | 'unknown';

export type DetailedBankStatusKind =
  | 'confirmed'
  | 'registered'
  | 'processing'
  | 'rejected'
  | 'unknown';

export type BankStatusEvidence = 'executed' | 'registered' | null;

export type ModalVerificationCode =
  | 'modal_empty'
  | 'modal_not_unique'
  | 'modal_incomplete'
  | 'source_unisolated'
  | 'source_iban'
  | 'destination_iban'
  | 'iban_roles_swapped'
  | 'amount'
  | 'currency'
  | 'reference'
  | 'date_out_of_window'
  | 'status_processing'
  | 'status_rejected'
  | 'status_contradictory'
  | 'status_unknown';

export interface OfficialModalSnapshot {
  modalText: string;
  statusTexts?: readonly string[];
  advisoryTexts?: readonly string[];
  sourceIsolated?: boolean;
  isLoading?: boolean;
}

export interface DetailedStatusClassification {
  detailedStatus: DetailedBankStatusKind;
  coarseStatus: BankStatusKind;
  bankStatusEvidence: BankStatusEvidence;
  contradictory: boolean;
  hasAdvisoryNotice: boolean;
  hasExplicitUnavailableStatus?: boolean;
  diagnosticCode: string;
}

export interface OfficialModalVerificationResult {
  ok: boolean;
  mismatches: ModalVerificationCode[];
  detailedStatus: DetailedBankStatusKind;
  bankStatusEvidence: BankStatusEvidence;
  extractedBankDateIso: string | null;
  bankPrintedReference?: string | null;
  sourceHolderName?: string | null;
  diagnosticCode: string;
  hasAdvisoryNotice: boolean;
}

export interface ParsedCurrencyAmount {
  absBani: bigint;
  sign: '-' | '+' | null;
  currency: string | null;
  rawToken: string;
  isBalanceContext: boolean;
  isFeeContext?: boolean;
  isPrimaryAmountLabel?: boolean;
}

export interface TimeWindowOptions {
  submittedAt?: string | null;
  now?: string | Date;
  requireDate?: boolean;
}

export type MatchCollectionResult =
  | { kind: 'unique'; matchedRow: string; index: number }
  | { kind: 'none' }
  | { kind: 'ambiguous'; matchCount: number };

const KNOWN_CURRENCIES = ['RON', 'EUR', 'USD', 'GBP', 'CHF'] as const;

const RO_MONTH_MAP: Readonly<Record<string, number>> = {
  ian: 0,
  ianuarie: 0,
  feb: 1,
  februarie: 1,
  mar: 2,
  martie: 2,
  apr: 3,
  aprilie: 3,
  mai: 4,
  iun: 5,
  iunie: 5,
  iul: 6,
  iulie: 6,
  aug: 7,
  august: 7,
  sep: 8,
  sept: 8,
  septembrie: 8,
  oct: 9,
  octombrie: 9,
  noi: 10,
  nov: 10,
  noiembrie: 10,
  dec: 11,
  decembrie: 11
};

export function stripDiacritics(input: string): string {
  return input.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

export function normalizeMatchText(input: string): string {
  return stripDiacritics(input).replace(/\s+/g, ' ').trim().toLowerCase();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeCurrencyToken(raw: string): bigint | null {
  const cleaned = raw.replace(/\u00a0/g, ' ').trim();
  if (!cleaned) return null;
  const hasComma = cleaned.includes(',');
  const hasDot = cleaned.includes('.');
  let normalized = cleaned;
  if (hasDot && !hasComma && /\.\d{2}$/.test(cleaned)) {
    normalized = cleaned.replace(/,/g, '').replace('.', ',');
  } else if (hasDot && hasComma && cleaned.lastIndexOf('.') > cleaned.lastIndexOf(',')) {
    normalized = cleaned.replace(/,/g, '').replace('.', ',');
  }
  try {
    const val = parseDashboardAmountToBani(normalized);
    return val < 0n ? -val : val;
  } catch {
    return null;
  }
}

function isPrecededByBalanceLabel(text: string, tokenStartIndex: number): boolean {
  const prefix = stripDiacritics(text.slice(Math.max(0, tokenStartIndex - 40), tokenStartIndex))
    .replace(/\s+/g, ' ')
    .toLowerCase();
  return /(?:^|[\s\n|;,(])(?:sold(?:\s+(?:curent|disponibil|actual|initial|final|cont|total|dupa|anterior))?|disponibil|balanta)\s*[:=-]?\s*$/.test(
    prefix
  );
}

function isPrecededByFeeLabel(text: string, tokenStartIndex: number): boolean {
  const prefix = stripDiacritics(text.slice(Math.max(0, tokenStartIndex - 40), tokenStartIndex))
    .replace(/\s+/g, ' ')
    .toLowerCase();
  return /(?:^|[\s\n|;,(])(?:comision(?:\s+(?:bancar|transfer|plata|tranzactie|standard|urgent|op|interbancar|intrabancar|total))?|taxa(?:\s+(?:bancara|transfer|plata|tranzactie|procesare|administrare))?|fee)\s*[:=-]?\s*$/.test(
    prefix
  );
}

function isPrecededByPrimaryAmountLabel(text: string, tokenStartIndex: number): boolean {
  const prefix = stripDiacritics(text.slice(Math.max(0, tokenStartIndex - 40), tokenStartIndex))
    .replace(/\s+/g, ' ')
    .toLowerCase();
  return /(?:^|[\s\n|;,(])(?:suma(?:\s+(?:transferata|totala|de\s+plata|plata|tranzactiei|ordinului))?|valoare(?:\s+(?:transfer|plata|tranzactiei|totala))?|total\s+(?:transfer|debit|de\s+plata)|debit(?:\s+(?:anterior|curent|total))?)\s*[:=-]?\s*$/.test(
    prefix
  );
}

/**
 * Extracts bounded monetary amounts (`BigInt` absolute bani), explicit sign (`'-' | '+' | null`),
 * optional currency token, balance-label context, fee-label context, and primary-label context.
 */
export function extractCurrencyAmounts(text: string): ParsedCurrencyAmount[] {
  const results: ParsedCurrencyAmount[] = [];
  const normalizedSpace = text.replace(/\u00a0/g, ' ');
  const re =
    /(?:^|[^\d.,])([\u2212\u2013+-]?[ ]*(?:\d{1,3}(?:[. ]\d{3})+,\d{2}|\d{1,3}(?:,\d{3})+\.\d{2}|\d+[,.]\d{2}))(?=$|[^\d.,])(?:[ ]*(RON|LEI|EUR|USD|GBP|CHF)\b)?/gi;

  let match: RegExpExecArray | null;
  while ((match = re.exec(normalizedSpace)) !== null) {
    const rawNum = (match[1] ?? '').replace(/[\u2212\u2013]/g, '-');
    const trimmedNum = rawNum.replace(/^([+-])[ ]+/, '$1').trim();
    let sign: '-' | '+' | null = null;
    if (trimmedNum.startsWith('-')) sign = '-';
    else if (trimmedNum.startsWith('+')) sign = '+';

    const absBani = normalizeCurrencyToken(trimmedNum);
    if (absBani === null) continue;
    const rawCur = match[2] ? match[2].toUpperCase() : null;
    const currency = rawCur === 'LEI' ? 'RON' : rawCur;

    const fullMatch = match[0] ?? '';
    const leadingOffset = fullMatch.indexOf(match[1] ?? '');
    const numStartIndex = match.index + Math.max(0, leadingOffset);
    const isBalanceContext = isPrecededByBalanceLabel(normalizedSpace, numStartIndex);
    const isFeeContext = !isBalanceContext && isPrecededByFeeLabel(normalizedSpace, numStartIndex);
    const isPrimaryAmountLabel =
      !isBalanceContext && !isFeeContext && isPrecededByPrimaryAmountLabel(normalizedSpace, numStartIndex);

    results.push({
      absBani,
      sign,
      currency,
      rawToken: trimmedNum,
      isBalanceContext,
      isFeeContext,
      isPrimaryAmountLabel
    });
  }
  return results;
}

/**
 * Verifies the exact monetary amount in `RON` exists as a bounded numeric token.
 * Rejects substring overlaps (`100,00` inside `1.100,00`) and non-RON currencies.
 */
export function hasExactRonAmount(text: string, expectedAmountBani: string): boolean {
  let expectedAbs: bigint;
  try {
    const raw = BigInt(expectedAmountBani);
    expectedAbs = raw < 0n ? -raw : raw;
  } catch {
    return false;
  }

  const parsed = extractCurrencyAmounts(text);
  if (parsed.length === 0) return false;

  const matching = parsed.filter((p) => p.absBani === expectedAbs);
  if (matching.length === 0) return false;

  if (matching.some((p) => p.currency !== null && p.currency !== 'RON')) {
    return false;
  }

  if (matching.some((p) => p.currency === 'RON')) {
    return true;
  }

  const hasRon = /\b(?:RON|LEI)\b/i.test(text);
  const hasForeign = KNOWN_CURRENCIES.some(
    (c) => c !== 'RON' && new RegExp(`\\b${c}\\b`, 'i').test(text)
  );
  return hasRon && !hasForeign;
}

/**
 * Verifies the exact DEBIT monetary amount in `RON`:
 * - Excludes balance-labeled amounts (`Sold`, `Disponibil`, `Balanță`) and fee/commission
 *   labels (`Comision`, `Taxă`, `Fee`).
 * - Excludes explicitly positive incoming credits (`+100,00 RON`).
 * - Strictly rejects if a primary amount label (`Suma`, `Valoare`, `Total transfer`,
 *   `Suma transferată`, `Debit`) carries a value different from `expectedAmountBani`.
 * - Strictly rejects if multiple distinct non-balance, non-fee debit amounts exist
 *   (e.g. `Suma: -300,00 RON` + `Debit anterior: -100,00 RON`).
 * - Allows unsigned amounts (e.g. `Suma: 100,00 RON`) when no conflicting negative debit is present.
 */
export function hasExactDebitRonAmount(text: string, expectedAmountBani: string): boolean {
  let expectedAbs: bigint;
  try {
    const raw = BigInt(expectedAmountBani);
    expectedAbs = raw < 0n ? -raw : raw;
  } catch {
    return false;
  }

  const parsed = extractCurrencyAmounts(text);
  if (parsed.length === 0) return false;

  const nonBalanceNonFeeTokens = parsed.filter((p) => !p.isBalanceContext && !p.isFeeContext);
  if (nonBalanceNonFeeTokens.length === 0) return false;

  const debitCandidates = nonBalanceNonFeeTokens.filter((p) => p.sign !== '+');
  if (debitCandidates.length === 0) return false;

  // Reject if any primary amount label carries a differing amount
  if (debitCandidates.some((p) => p.isPrimaryAmountLabel && p.absBani !== expectedAbs)) {
    return false;
  }

  // Reject if multiple distinct non-balance, non-fee debit amounts exist (contradiction)
  const distinctDebitAmounts = new Set(debitCandidates.map((p) => p.absBani));
  if (distinctDebitAmounts.size > 1) {
    return false;
  }

  const matching = debitCandidates.filter((p) => p.absBani === expectedAbs);
  if (matching.length === 0) return false;

  // Reject if a matching debit token explicitly carries a foreign currency
  if (matching.some((p) => p.currency !== null && p.currency !== 'RON')) {
    return false;
  }

  // If there are explicit negative debit tokens, require an explicit negative match
  // so `-500,00 RON` paired with an unsigned `100,00 RON` never matches `100,00`.
  const hasExplicitNegative = debitCandidates.some((p) => p.sign === '-');
  if (hasExplicitNegative && !matching.some((p) => p.sign === '-')) {
    return false;
  }

  if (matching.some((p) => p.currency === 'RON')) {
    return true;
  }

  const hasRon = /\b(?:RON|LEI)\b/i.test(text);
  const hasForeign = KNOWN_CURRENCIES.some(
    (c) => c !== 'RON' && new RegExp(`\\b${c}\\b`, 'i').test(text)
  );
  return hasRon && !hasForeign;
}

/**
 * Verifies the full normalized payment reference appears with non-alphanumeric boundaries
 * (so `APA/0236/2489` NEVER matches `APA/0236/99001122`).
 */
export function hasExactBoundedReference(text: string, expectedReference: string): boolean {
  const refNorm = normalizeMatchText(expectedReference);
  if (!refNorm) return false;
  const textNorm = normalizeMatchText(text);
  const boundedRe = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(refNorm)}(?:$|[^a-z0-9])`, 'i');
  return boundedRe.test(textNorm);
}

const DIRECT_STATUS_OUTCOME_GUARD_RE =
  /\b(?:respins[a-z]*|anulat[a-z]*|esuat[a-z]*|refuzat[a-z]*|respingere|neexecutat[a-z]*|neprocesat[a-z]*|neinregistrat[a-z]*|neefectuat[a-z]*|neconfirmat[a-z]*|nevalidat[a-z]*|netransmis[a-z]*|in\s+curs\s+de|in\s+asteptare|se\s+proceseaza|nu\s+a\s+fost|nu\s+este|nu\s+s-?a|va\s+fi|urmeaza\s+sa|indisponibil[a-z]*|fonduri\s+insuficiente|limita\s+depasita|expirat[a-z]*)\b/i;

const ADVISORY_HELP_CLAUSE_RE =
  /\b(?:daca\s+(?:observi|sesizezi|constati|nu\s+recunosti|ceva\s+nu\s+pare)|in\s+caz\s+(?:de\s+(?:eroare|neclaritate|nelamurire|suspiciune)|in\s+care)|contacteaza(?:\s+banca|\s+echipa)?|contactati(?:\s+banca|\s+echipa)?|apeleaza\s+echipa|echipa\s+de\s+suport|suport\s+clienti|relatii\s+(?:cu\s+)?clienti(?:i)?|serviciul\s+clienti|acest\s+document\s+este\s+valabil|fara\s+semnatura\s+(?:sau|si)\s+stampila|caracter\s+informativ|prin\s+semnare\s+confirmi|disponibila\s+de\s+la)\b/i;

const UI_ACTION_BUTTON_LINE_RE =
  /^(?:printeaza|printare|descarca(?:\s+pdf)?|descarca\s+si\s+printeaza|inchide|anuleaza|reinitiaza|redo|inapoi|continua|ok|gata|adauga\s+nota\s+sau\s+eticheta|adauga\s+fisier|categorisire|close|cancel|print|download)$/i;

const BANK_PARTICIPLE_PATTERN =
  '(?:confirmat[a]?|validat[a]?|decontat[a]?|platit[a]?|executat[a]?|procesat[a]?|inregistrat[a]?|transmis[a]?|efectuat[a]?|finalizat[a]?|aprobat[a]?|semnat[a]?|acceptat[a]?)';
const BANK_MASC_VERB_PATTERN =
  '(?:confirmat|validat|decontat|platit|executat|procesat|inregistrat|transmis|efectuat|finalizat|aprobat|semnat|acceptat|putut)';
const OPTIONAL_NEG_ADV_PATTERN = '(?:(?:inca|mai|deja|deocamdata|complet|tot)\\s+)*';

const NEGATED_OUTCOME_RE = new RegExp(
  `\\b(?:nu\\s+a\\s+fost\\s+${OPTIONAL_NEG_ADV_PATTERN}${BANK_PARTICIPLE_PATTERN}|nu\\s+este\\s+${OPTIONAL_NEG_ADV_PATTERN}${BANK_PARTICIPLE_PATTERN}|nu\\s+s-?a\\s+${OPTIONAL_NEG_ADV_PATTERN}${BANK_MASC_VERB_PATTERN}|ne(?:confirmat|validat|decontat|platit|executat|procesat|inregistrat|transmis|efectuat|finalizat|aprobat|acceptat)[a]?)\\b`,
  'i'
);

const REJECTED_OTHER_RE =
  /\b(?:fara\s+succes|respins[a]?|anulat[a]?|esuat[a]?|refuzat[a]?|respingere|expirat[a]?|returnat[a]?|stornat[a]?|revocat[a]?|fonduri\s+insuficiente|limita\s+depasita|eroare\s+la\s+(?:transmitere[a]?|procesare[a]?|executare[a]?|plat[a]|transfer(?:ul)?|semnare[a]?|initiere[a]?)|tranzacti[ae]\s+(?:cu\s+)?eroare|plata\s+(?:cu\s+)?eroare|ordin(?:ul)?\s+(?:cu\s+)?eroare|transfer(?:ul)?\s+(?:cu\s+)?eroare)\b/i;

const REJECTED_STATUS_RE = new RegExp(
  `${NEGATED_OUTCOME_RE.source}|${REJECTED_OTHER_RE.source}`,
  'i'
);

const PROCESSING_OR_FUTURE_RE =
  /\b(?:in\s+asteptarea\s+autorizarii|asteptarea\s+autorizarii|in\s+asteptare|in\s+curs\s+de\s+(?:procesare|semnare|aprobare|executare|transmitere|validare|decontare)|se\s+proceseaza|nesemnat[a]?|salvat[a]?|nefinalizat[a]?|aproba\s+in\s+george|asteptam\s+aprobarea|verifica\s+telefonul|va\s+fi\s+(?:(?:inca|mai|deja|ulterior|curand)\s+)*(?:executat[a]?|procesat[a]?|transmis[a]?|efectuat[a]?|decontat[a]?|inregistrat[a]?|confirmat[a]?|platit[a]?|finalizat[a]?|aprobat[a]?|validat[a]?)|urmeaza\s+sa\s+(?:fie|se)\b|programat[a]?|planificat[a]?|maine|la\s+data\s+viitoare)\b/i;

const UNAVAILABLE_STATUS_RE =
  /\b(?:status|stare|rezultat)\s*[:=-]?\s*(?:indisponibil[a]?|necunoscut[a]?|nedeterminat[a]?)\b|^(?:indisponibil[a]?|necunoscut[a]?|nedeterminat[a]?)$/i;

const CONDITIONAL_CLAUSE_GUARD_RE = /\b(?:daca|cand|dupa\s+ce|pana\s+cand)\b/i;

const POSITIVE_CONFIRMED_SUBJECT_RE =
  /\b(?:tranzactia|tranzactie|plata|ordinul|ordin|transferul|transfer)\s+(?:a\s+fost|este)\s+(?:executata|executat|procesata|procesat|efectuata|efectuat|finalizata|finalizat|transmisa|transmis|confirmata|confirmat|decontata|decontat)\b/i;

const POSITIVE_REGISTERED_SUBJECT_RE =
  /\b(?:tranzactia|tranzactie|plata|ordinul|ordin|transferul|transfer)\s+(?:a\s+fost|este)\s+(?:inregistrata|inregistrat)\b/i;

const LABELED_CONFIRMED_RE =
  /^(?:stare|status|rezultat)\s*[:=-]\s*(?:executata|executat|transmis|transmisa|procesata|procesat|confirmata|confirmat|finalizata|finalizat|decontata|decontat|efectuata|efectuat)$/;

const LABELED_REGISTERED_RE =
  /^(?:stare|status|rezultat)\s*[:=-]\s*(?:inregistrata|inregistrat)$/;

const STANDALONE_CONFIRMED_RE =
  /^(?:executata|executat|transmis|transmisa|procesata|procesat|confirmata|confirmat|finalizata|finalizat|decontata|decontat|efectuata|efectuat)$/;

const STANDALONE_REGISTERED_RE =
  /^(?:inregistrata|inregistrat)$/;

const NON_TX_NOUN_PARTICIPLE_RE =
  /\b(?:beneficiar(?:ul)?|destinatar(?:ul)?|partener(?:ul)?|titular(?:ul)?|document(?:ul)?|cont(?:ul)?|utilizator(?:ul)?|client(?:ul)?|iban(?:ul)?|email(?:ul)?|telefon(?:ul)?|numar(?:ul)?|card(?:ul)?|adresa|profil(?:ul)?|date(?:le)?|factura|chitanta|fisier(?:ul)?|nota|eticheta|alias(?:ul)?|furnizor(?:ul)?|comerciant(?:ul)?|platitor(?:ul)?)\s+(?:este\s+|a\s+fost\s+)?(?:confirmat[a]?|validat[a]?|inregistrat[a]?|executat[a]?|procesat[a]?|transmis[a]?|efectuat[a]?|finalizat[a]?|decontat[a]?|aprobat[a]?|acceptat[a]?)\b/gi;

const COMPACT_ROW_CONFIRMED_RE =
  /\b(?:executata|executat|procesata|procesat|transmisa|transmis|finalizata|finalizat|confirmata|confirmat|decontata|decontat|efectuata|efectuat)\b/i;

const COMPACT_ROW_REGISTERED_RE = /\b(?:inregistrata|inregistrat)\b/i;

function isAdvisoryOrHelpClause(clauseNorm: string): boolean {
  if (!clauseNorm) return false;
  if (!ADVISORY_HELP_CLAUSE_RE.test(clauseNorm)) return false;
  // Ignore ONLY if purely advisory AND does NOT contain any direct status/outcome keyword
  return !DIRECT_STATUS_OUTCOME_GUARD_RE.test(clauseNorm);
}

function isUiActionButtonLine(lineNorm: string): boolean {
  return UI_ACTION_BUTTON_LINE_RE.test(lineNorm);
}

function stripBoundedReference(text: string, paymentReference?: string): string {
  const textNorm = normalizeMatchText(text);
  const refNorm = paymentReference ? normalizeMatchText(paymentReference) : '';
  if (!refNorm) return textNorm;
  const re = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(refNorm)}(?=$|[^a-z0-9])`, 'gi');
  return textNorm.replace(re, ' ');
}

/**
 * Splits lines into sentence/clause segments on `[.!?;]+` BEFORE advisory filtering,
 * so `"Respinsă. Contactează banca."` and `"În curs de procesare. Contactează banca."`
 * strictly preserve their status clauses while pure disclaimers stay ignored.
 */
function splitCandidateStatusClauses(rawText: string, paymentReference?: string): {
  clauses: string[];
  hasAdvisoryNotice: boolean;
} {
  const rawLines = rawText.split(/[\r\n]+/);
  const clauses: string[] = [];
  let hasAdvisoryNotice = false;

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    const baseNorm = normalizeMatchText(trimmed);
    if (!baseNorm || isUiActionButtonLine(baseNorm)) continue;

    // Strip bounded payment reference BEFORE sentence splitting so dots/words inside a ref never pollute status
    const strippedLine = stripBoundedReference(trimmed, paymentReference)
      .replace(/\s+/g, ' ')
      .trim();
    if (!strippedLine || isUiActionButtonLine(strippedLine)) continue;

    const rawSegments = strippedLine.split(/[.!?;]+/);
    for (const seg of rawSegments) {
      const clauseNorm = seg.replace(/\s+/g, ' ').trim();
      if (!clauseNorm) continue;
      if (isUiActionButtonLine(clauseNorm)) continue;

      if (isAdvisoryOrHelpClause(clauseNorm)) {
        hasAdvisoryNotice = true;
        continue;
      }

      clauses.push(clauseNorm);
    }
  }

  return { clauses, hasAdvisoryNotice };
}

function matchPositiveClause(
  clause: string,
  allowCompactRowToken: boolean
): 'confirmed' | 'registered' | null {
  if (CONDITIONAL_CLAUSE_GUARD_RE.test(clause)) {
    return null;
  }

  // Rule 1: Full transaction-subject phrase
  if (POSITIVE_CONFIRMED_SUBJECT_RE.test(clause)) {
    return 'confirmed';
  }
  if (POSITIVE_REGISTERED_SUBJECT_RE.test(clause)) {
    return 'registered';
  }

  // Rule 2: Explicit labeled status line
  if (LABELED_CONFIRMED_RE.test(clause)) {
    return 'confirmed';
  }
  if (LABELED_REGISTERED_RE.test(clause)) {
    return 'registered';
  }

  // Rule 3: Pure standalone single-token status line
  if (STANDALONE_CONFIRMED_RE.test(clause)) {
    return 'confirmed';
  }
  if (STANDALONE_REGISTERED_RE.test(clause)) {
    return 'registered';
  }

  // Rule 4 (opt-in for compact table rows only): allow status token after stripping non-tx noun phrases
  if (allowCompactRowToken) {
    const cleaned = clause.replace(NON_TX_NOUN_PARTICIPLE_RE, ' ').replace(/\s+/g, ' ').trim();
    if (COMPACT_ROW_CONFIRMED_RE.test(cleaned)) {
      return 'confirmed';
    }
    if (COMPACT_ROW_REGISTERED_RE.test(cleaned)) {
      return 'registered';
    }
  }

  return null;
}

/**
 * Classifies bank status text into 5 distinct states while strictly isolating
 * advisory/help/disclaimer notices, UI button labels, non-transaction nouns, and payment references.
 *
 * Resolution rules (fail-closed):
 * - `rejected` + (`confirmed` or `registered`) -> `contradictory: true`, `detailedStatus: 'unknown'`, `bankStatusEvidence: null`
 * - `rejected` alone -> `'rejected'` (`MODAL_STATUS_REJECTED`, `bankStatusEvidence: null`)
 * - `processing` / future / scheduled -> `'processing'` (`MODAL_STATUS_PROCESSING`, `bankStatusEvidence: null`)
 * - explicit `unavailable` (`status/stare/rezultat indisponibil|necunoscut|nedeterminat`) -> `'unknown'` (`MODAL_STATUS_UNKNOWN`, blocks promotion!)
 * - `confirmed` -> `'confirmed'` (`MODAL_STATUS_CONFIRMED`, `bankStatusEvidence: 'executed'`)
 * - `registered` -> `'registered'` (`MODAL_STATUS_REGISTERED`, `bankStatusEvidence: 'registered'`)
 * - otherwise -> `'unknown'` (`MODAL_STATUS_UNKNOWN`, `bankStatusEvidence: null`)
 */
export function classifyDetailedBankStatus(
  input:
    | string
    | {
        text: string;
        statusTexts?: readonly string[];
        paymentReference?: string;
        allowCompactRowToken?: boolean;
      },
  opts?: { allowCompactRowToken?: boolean }
): DetailedStatusClassification {
  const rawText = typeof input === 'string' ? input : input.text;
  const paymentReference = typeof input === 'string' ? undefined : input.paymentReference;
  const explicitStatusTexts = typeof input === 'string' ? undefined : input.statusTexts;
  const allowCompactRowToken =
    (typeof input === 'string' ? opts?.allowCompactRowToken : input.allowCompactRowToken ?? opts?.allowCompactRowToken) ===
    true;

  const bodyParsed = splitCandidateStatusClauses(rawText, paymentReference);
  let hasAdvisoryNotice = bodyParsed.hasAdvisoryNotice;

  const hasExplicitStatusTexts = Boolean(explicitStatusTexts && explicitStatusTexts.length > 0);
  const explicitStatusClauses: string[] = [];
  if (hasExplicitStatusTexts && explicitStatusTexts) {
    for (const st of explicitStatusTexts) {
      const parsed = splitCandidateStatusClauses(st, paymentReference);
      if (parsed.hasAdvisoryNotice) hasAdvisoryNotice = true;
      explicitStatusClauses.push(...parsed.clauses);
    }
  }

  const allClausesToScan = hasExplicitStatusTexts
    ? [...explicitStatusClauses, ...bodyParsed.clauses]
    : bodyParsed.clauses;

  if (allClausesToScan.length === 0) {
    return {
      detailedStatus: 'unknown',
      coarseStatus: 'unknown',
      bankStatusEvidence: null,
      contradictory: false,
      hasAdvisoryNotice,
      hasExplicitUnavailableStatus: false,
      diagnosticCode: 'MODAL_STATUS_UNKNOWN'
    };
  }

  let hasRejected = false;
  let hasProcessing = false;
  let hasUnavailable = false;
  let hasConfirmed = false;
  let hasRegistered = false;

  // Scan ALL non-advisory clauses from BOTH statusTexts and bodyLines for
  // rejection, negation, processing, future, unavailable, and same-clause contradictions.
  const scanNegativeAndProcessing = (clause: string, allowPositiveFromClause: boolean): void => {
    const isClauseRejected =
      REJECTED_STATUS_RE.test(clause) ||
      /^(?:stare|status|rezultat)\s*[:=-]\s*eroare\b/i.test(clause) ||
      /^eroare$/i.test(clause);
    if (isClauseRejected) {
      hasRejected = true;
      if (allowPositiveFromClause && !NEGATED_OUTCOME_RE.test(clause)) {
        const pos = matchPositiveClause(clause, allowCompactRowToken);
        if (pos === 'confirmed') hasConfirmed = true;
        else if (pos === 'registered') hasRegistered = true;
      }
      return;
    }

    if (PROCESSING_OR_FUTURE_RE.test(clause)) {
      hasProcessing = true;
      return;
    }

    if (UNAVAILABLE_STATUS_RE.test(clause)) {
      hasUnavailable = true;
      return;
    }

    if (allowPositiveFromClause) {
      const pos = matchPositiveClause(clause, allowCompactRowToken);
      if (pos === 'confirmed') hasConfirmed = true;
      else if (pos === 'registered') hasRegistered = true;
    }
  };

  if (hasExplicitStatusTexts) {
    for (const clause of explicitStatusClauses) {
      scanNegativeAndProcessing(clause, true);
    }
    // Positive status may come ONLY from statusTexts when provided and non-empty;
    // bodyLines are still scanned for rejection, negation, processing, future, and unavailable.
    for (const clause of bodyParsed.clauses) {
      scanNegativeAndProcessing(clause, false);
    }
  } else {
    for (const clause of bodyParsed.clauses) {
      scanNegativeAndProcessing(clause, true);
    }
  }

  if (hasRejected && (hasConfirmed || hasRegistered)) {
    return {
      detailedStatus: 'unknown',
      coarseStatus: 'unknown',
      bankStatusEvidence: null,
      contradictory: true,
      hasAdvisoryNotice,
      hasExplicitUnavailableStatus: hasUnavailable,
      diagnosticCode: 'MODAL_STATUS_CONTRADICTORY'
    };
  }

  if (hasRejected) {
    return {
      detailedStatus: 'rejected',
      coarseStatus: 'negative_rejected',
      bankStatusEvidence: null,
      contradictory: false,
      hasAdvisoryNotice,
      hasExplicitUnavailableStatus: hasUnavailable,
      diagnosticCode: 'MODAL_STATUS_REJECTED'
    };
  }

  if (hasProcessing) {
    return {
      detailedStatus: 'processing',
      coarseStatus: 'pending_unsigned',
      bankStatusEvidence: null,
      contradictory: false,
      hasAdvisoryNotice,
      hasExplicitUnavailableStatus: hasUnavailable,
      diagnosticCode: 'MODAL_STATUS_PROCESSING'
    };
  }

  if (hasUnavailable) {
    return {
      detailedStatus: 'unknown',
      coarseStatus: 'unknown',
      bankStatusEvidence: null,
      contradictory: false,
      hasAdvisoryNotice,
      hasExplicitUnavailableStatus: true,
      diagnosticCode: 'MODAL_STATUS_UNKNOWN'
    };
  }

  if (hasConfirmed) {
    return {
      detailedStatus: 'confirmed',
      coarseStatus: 'confirmed_positive',
      bankStatusEvidence: 'executed',
      contradictory: false,
      hasAdvisoryNotice,
      hasExplicitUnavailableStatus: false,
      diagnosticCode: 'MODAL_STATUS_CONFIRMED'
    };
  }

  if (hasRegistered) {
    return {
      detailedStatus: 'registered',
      coarseStatus: 'confirmed_positive',
      bankStatusEvidence: 'registered',
      contradictory: false,
      hasAdvisoryNotice,
      hasExplicitUnavailableStatus: false,
      diagnosticCode: 'MODAL_STATUS_REGISTERED'
    };
  }

  return {
    detailedStatus: 'unknown',
    coarseStatus: 'unknown',
    bankStatusEvidence: null,
    contradictory: false,
    hasAdvisoryNotice,
    hasExplicitUnavailableStatus: false,
    diagnosticCode: 'MODAL_STATUS_UNKNOWN'
  };
}

/**
 * Classifies bank status text defensively (backwards-compatible coarse wrapper).
 * Delegates strictly to `classifyDetailedBankStatus` so advisory help lines
 * (e.g. "Dacă observi o eroare, contactează banca") never trigger false rejections.
 */
export function classifyBankStatusText(text: string): BankStatusKind {
  return classifyDetailedBankStatus(text).coarseStatus;
}

function toUtcDayNumber(year: number, monthZeroBased: number, day: number): number | null {
  if (!Number.isInteger(year) || !Number.isInteger(monthZeroBased) || !Number.isInteger(day)) {
    return null;
  }
  if (year < 2000 || year > 2100 || monthZeroBased < 0 || monthZeroBased > 11 || day < 1 || day > 31) {
    return null;
  }
  const dt = new Date(Date.UTC(year, monthZeroBased, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== monthZeroBased ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }
  return Math.floor(dt.getTime() / 86_400_000);
}

/**
 * Extracts calendar day indices (`UTC epoch days`) from Romanian and ISO date strings:
 * - `YYYY-MM-DD`
 * - `DD.MM.YYYY`, `DD/MM/YYYY`, `DD-MM-YYYY`
 * - `24. dec`, `24 dec`, `24. dec 2026`, `24 decembrie 2026`
 */
export function extractDateDayNumbers(text: string, defaultYear: number): number[] {
  const norm = stripDiacritics(text).replace(/\u00a0/g, ' ').toLowerCase();
  const days: number[] = [];

  // 1. ISO YYYY-MM-DD
  const isoRe = /(?:^|[^\d])(\d{4})-(\d{2})-(\d{2})(?=$|[^\d])/g;
  let m: RegExpExecArray | null;
  while ((m = isoRe.exec(norm)) !== null) {
    const dayNum = toUtcDayNumber(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    if (dayNum !== null) days.push(dayNum);
  }

  // 2. DD.MM.YYYY / DD/MM/YYYY / DD-MM-YYYY
  const dmyRe = /(?:^|[^\d])(\d{1,2})[./-](\d{1,2})[./-](\d{4})(?=$|[^\d])/g;
  while ((m = dmyRe.exec(norm)) !== null) {
    const dayNum = toUtcDayNumber(Number(m[3]), Number(m[2]) - 1, Number(m[1]));
    if (dayNum !== null) days.push(dayNum);
  }

  // 3. Romanian short/long month names: `24. dec`, `24. dec 2026`, `24 decembrie 2026`
  const monthNamesPattern = Object.keys(RO_MONTH_MAP).join('|');
  const roRe = new RegExp(
    `(?:^|[^\\d])(\\d{1,2})\\.?\\s+(${monthNamesPattern})\\.?(?:\\s+(\\d{4}))?(?=$|[^a-z0-9])`,
    'gi'
  );
  while ((m = roRe.exec(norm)) !== null) {
    const day = Number(m[1]);
    const monthKey = (m[2] ?? '').toLowerCase();
    const monthIdx = RO_MONTH_MAP[monthKey];
    const year = m[3] ? Number(m[3]) : defaultYear;
    if (monthIdx === undefined) continue;
    const dayNum = toUtcDayNumber(year, monthIdx, day);
    if (dayNum !== null) days.push(dayNum);
  }

  return Array.from(new Set(days));
}

function dayNumberToIso(dayNum: number): string {
  const dt = new Date(dayNum * 86_400_000);
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function isoToUtcDayNumber(iso: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) return null;
  return toUtcDayNumber(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

function computeTimeWindowBounds(opts: TimeWindowOptions): {
  minDay: number;
  maxDay: number;
  submittedDay: number;
  defaultYear: number;
} | null {
  if (!opts.submittedAt) return null;
  const submittedMs = Date.parse(opts.submittedAt);
  if (!Number.isFinite(submittedMs)) return null;

  const nowMs =
    opts.now instanceof Date
      ? opts.now.getTime()
      : typeof opts.now === 'string' && Number.isFinite(Date.parse(opts.now))
        ? Date.parse(opts.now)
        : Math.max(Date.now(), submittedMs);

  const submittedIso = toBucharestDateOnly(new Date(submittedMs).toISOString());
  const nowIso = toBucharestDateOnly(new Date(nowMs).toISOString());
  const submittedDay = submittedIso ? isoToUtcDayNumber(submittedIso) : null;
  const nowDay = nowIso ? isoToUtcDayNumber(nowIso) : null;
  if (submittedDay === null || nowDay === null) return null;

  return {
    minDay: submittedDay - 1,
    maxDay: Math.max(submittedDay, nowDay) + 1,
    submittedDay,
    defaultYear: Number(submittedIso!.slice(0, 4))
  };
}

const SPECIFIC_LABELED_BANK_DATE_RE =
  /\bdata\s+(?:tranzactiei|platii|decontarii|executarii|efectuarii|operatiunii|procesarii|inregistrarii)\s*[:=-]\s*([^\n\r|;]+)/gi;

const GENERIC_LABELED_BANK_DATE_RE = /\bdata\s*[:=-]\s*([^\n\r|;]+)/gi;

/**
 * Extracts a proven bank date as `YYYY-MM-DD`, preferring explicit transaction date labels
 * (`Data tranzacției:`, `Data plății:`, `Data decontării:`, `Data executării:`, then `Data:`)
 * within the valid time window when `opts.submittedAt` is provided.
 */
export function extractProvenBankDateIso(
  text: string,
  defaultYear: number,
  opts?: TimeWindowOptions
): string | null {
  const norm = stripDiacritics(text).replace(/\u00a0/g, ' ').toLowerCase();
  const bounds = opts ? computeTimeWindowBounds(opts) : null;
  const effectiveDefaultYear = bounds ? bounds.defaultYear : defaultYear;

  const pickFirstMatching = (candidates: number[]): number | null => {
    if (candidates.length === 0) return null;
    if (!bounds) return candidates[0] ?? null;
    return candidates.find((d) => d >= bounds.minDay && d <= bounds.maxDay) ?? null;
  };

  // Pass 1: Specific transaction/payment/settlement/execution date labels
  const specificDays: number[] = [];
  let m: RegExpExecArray | null;
  const specRe = new RegExp(SPECIFIC_LABELED_BANK_DATE_RE.source, 'gi');
  while ((m = specRe.exec(norm)) !== null) {
    const val = m[1] ?? '';
    specificDays.push(...extractDateDayNumbers(val, effectiveDefaultYear));
  }
  const specMatch = pickFirstMatching(specificDays);
  if (specMatch !== null) return dayNumberToIso(specMatch);

  // Pass 2: Generic `Data:` labels
  const genericDays: number[] = [];
  const genRe = new RegExp(GENERIC_LABELED_BANK_DATE_RE.source, 'gi');
  while ((m = genRe.exec(norm)) !== null) {
    const val = m[1] ?? '';
    genericDays.push(...extractDateDayNumbers(val, effectiveDefaultYear));
  }
  const genMatch = pickFirstMatching(genericDays);
  if (genMatch !== null) return dayNumberToIso(genMatch);

  // Pass 3: Unlabeled dates anywhere in text
  const allDays = extractDateDayNumbers(text, effectiveDefaultYear);
  const anyMatch = pickFirstMatching(allDays);
  return anyMatch !== null ? dayNumberToIso(anyMatch) : null;
}

const SINGLE_DATE_TOKEN_PATTERN =
  '(?:\\d{4}-\\d{2}-\\d{2}|\\d{1,2}[./-]\\d{1,2}[./-]\\d{4}|\\d{1,2}\\.?\\s+(?:ian(?:uarie)?|feb(?:ruarie)?|mar(?:tie)?|apr(?:ilie)?|mai|iun(?:ie)?|iul(?:ie)?|aug(?:ust)?|sep(?:t(?:embrie)?)?|oct(?:ombrie)?|noi(?:embrie)?|nov|dec(?:embrie)?)\\.?(?:\\s+\\d{4})?)';
const OPTIONAL_TIME_SUFFIX_PATTERN =
  '(?:[\\s,T]+(?:la\\s+)?\\d{1,2}:\\d{2}(?::\\d{2})?(?:Z|[+-]\\d{2}:?\\d{2})?)?';

const STRIP_PRINT_TIMESTAMP_RE = new RegExp(
  `\\btiparit\\s+la(?:\\s*[:=-]\\s*|\\s+)${SINGLE_DATE_TOKEN_PATTERN}${OPTIONAL_TIME_SUFFIX_PATTERN}`,
  'gi'
);
const LABELED_OP_DATE_CONFLICT_RE = new RegExp(
  `\\bdata\\s+(?:decontarii|platii|tranzactiei|ordinului|executarii)(?:\\s*[:=-]\\s*|\\s+)(${SINGLE_DATE_TOKEN_PATTERN})`,
  'gi'
);
const LABELED_VALUE_DATE_CONFLICT_RE = new RegExp(
  `\\bdata\\s+valutei(?:\\s*[:=-]\\s*|\\s+)(${SINGLE_DATE_TOKEN_PATTERN})`,
  'gi'
);

const STRIP_NON_SETTLEMENT_TIMESTAMP_RE = new RegExp(
  `\\b(?:tiparit(?:a)?\\s+la|printat(?:a)?\\s+la|verificat(?:a)?\\s+la|initiat(?:a)?\\s+la|emis(?:a)?\\s+la|creat(?:a)?\\s+la|generat(?:a)?\\s+la|data\\s+(?:verificarii|initierii|emiterii|scadentei|tiparirii|generarii|crearii)|scadent(?:a)?(?:\\s+la)?)(?:\\s*[:=-]\\s*|\\s+)${SINGLE_DATE_TOKEN_PATTERN}${OPTIONAL_TIME_SUFFIX_PATTERN}`,
  'gi'
);
const STRIP_VALUE_DATE_RE = new RegExp(
  `\\bdata\\s+valutei(?:\\s*[:=-]\\s*|\\s+)${SINGLE_DATE_TOKEN_PATTERN}${OPTIONAL_TIME_SUFFIX_PATTERN}`,
  'gi'
);
const EXPLICIT_SETTLEMENT_DATE_RE = new RegExp(
  `\\bdata\\s+decontarii(?:\\s*[:=-]\\s*|\\s+)(${SINGLE_DATE_TOKEN_PATTERN})`,
  'gi'
);
const EXPLICIT_PAYMENT_DATE_RE = new RegExp(
  `\\bdata\\s+(?:platii|tranzactiei|executarii|efectuarii|operatiunii|procesarii|inregistrarii)(?:\\s*[:=-]\\s*|\\s+)(${SINGLE_DATE_TOKEN_PATTERN})`,
  'gi'
);

export function stripNonSettlementTimestamps(raw: string): string {
  return stripDiacritics(raw).replace(
    new RegExp(STRIP_NON_SETTLEMENT_TIMESTAMP_RE.source, 'gi'),
    ' '
  );
}

/**
 * Extracts the settlement / payment date strictly separated from printing (`Tipărit la`),
 * verification (`Data verificării` / `Verificat la`), initiation (`Data inițierii` / `Inițiat la`),
 * issue (`Data emiterii`), due (`Data scadenței`), creation (`Creat la`), and value (`Data valutei`)
 * timestamps. Detects conflicting duplicate settlement/payment dates explicitly.
 */
export function extractSettlementDateIso(
  rawText: string,
  defaultYear: number,
  opts?: TimeWindowOptions & { strictCategoryOnly?: boolean }
): {
  iso: string | null;
  conflicting: boolean;
  explicitCategory: 'settlement' | 'operation' | 'unlabeled' | null;
} {
  const cleaned = stripNonSettlementTimestamps(rawText).replace(/\u00a0/g, ' ');
  const bounds = opts?.submittedAt ? computeTimeWindowBounds(opts) : null;
  const effectiveYear = bounds ? bounds.defaultYear : defaultYear;

  const extractUniqueIsos = (reSource: string): string[] => {
    const out = new Set<string>();
    const re = new RegExp(reSource, 'gi');
    let m: RegExpExecArray | null;
    while ((m = re.exec(cleaned)) !== null) {
      const days = extractDateDayNumbers(m[1] ?? '', effectiveYear);
      for (const d of days) {
        out.add(dayNumberToIso(d));
      }
    }
    return Array.from(out);
  };

  // Pass 1: Explicit settlement date (`Data decontarii`)
  const settlementIsos = extractUniqueIsos(EXPLICIT_SETTLEMENT_DATE_RE.source);
  if (settlementIsos.length > 1) {
    return { iso: null, conflicting: true, explicitCategory: 'settlement' };
  }
  if (settlementIsos.length === 1) {
    return { iso: settlementIsos[0] ?? null, conflicting: false, explicitCategory: 'settlement' };
  }

  // Pass 2: Explicit payment / execution / transaction date (distinct from init/print/verify/issue/due/value)
  const paymentIsos = extractUniqueIsos(EXPLICIT_PAYMENT_DATE_RE.source);
  if (paymentIsos.length > 1) {
    return { iso: null, conflicting: true, explicitCategory: 'operation' };
  }
  if (paymentIsos.length === 1) {
    return { iso: paymentIsos[0] ?? null, conflicting: false, explicitCategory: 'operation' };
  }

  // When exact same-category equality is required (`expectedSettlementDateIso`),
  // never fall back to `Data valutei` or unlabeled dates.
  if (opts?.strictCategoryOnly) {
    return { iso: null, conflicting: false, explicitCategory: null };
  }

  // Pass 3 (window-only fallback): strip `Data valutei` too, then use explicit generic/unlabeled dates.
  const withoutValueDate = cleaned.replace(new RegExp(STRIP_VALUE_DATE_RE.source, 'gi'), ' ');
  const fallbackIso = extractProvenBankDateIso(
    withoutValueDate,
    effectiveYear,
    opts?.submittedAt ? { submittedAt: opts.submittedAt, now: opts.now } : undefined
  );
  return {
    iso: fallbackIso,
    conflicting: false,
    explicitCategory: fallbackIso ? 'unlabeled' : null
  };
}

function stripPrintTimestamp(raw: string): string {
  return stripDiacritics(raw).replace(new RegExp(STRIP_PRINT_TIMESTAMP_RE.source, 'gi'), ' ');
}

/**
 * Checks whether any explicitly labeled operation/settlement date (`Data decontarii`,
 * `Data platii`, `Data tranzactiei`, `Data ordinului`, `Data executarii`) falls outside
 * `[submittedDay - 1d, max(submittedDay, nowDay) + 1d]`, or whether `Data valutei` falls
 * more than 30 days outside that window. Supports `': '`, `' '`, and `'\n'` separators
 * (matching real BCR George DOM layout). Ignores `Tiparit la`.
 */
export function hasOutOfWindowOperationDate(text: string, opts: TimeWindowOptions): boolean {
  if (!opts.submittedAt) return false;
  const bounds = computeTimeWindowBounds(opts);
  if (!bounds) return false;

  const cleaned = stripPrintTimestamp(text);
  if (!cleaned.trim()) return false;

  const opDateRe = new RegExp(LABELED_OP_DATE_CONFLICT_RE.source, 'gi');
  let dm: RegExpExecArray | null;
  while ((dm = opDateRe.exec(cleaned)) !== null) {
    const labelDays = extractDateDayNumbers(dm[1] ?? '', bounds.defaultYear);
    if (
      labelDays.length > 0 &&
      !labelDays.some((d) => d >= bounds.minDay && d <= bounds.maxDay)
    ) {
      return true;
    }
  }

  const valDateRe = new RegExp(LABELED_VALUE_DATE_CONFLICT_RE.source, 'gi');
  while ((dm = valDateRe.exec(cleaned)) !== null) {
    const valDays = extractDateDayNumbers(dm[1] ?? '', bounds.defaultYear);
    if (
      valDays.length > 0 &&
      !valDays.some((d) => d >= bounds.minDay - 30 && d <= bounds.maxDay + 30)
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Validates that any date in `text` falls within `[submittedDay - 1d, max(submittedDay, nowDay) + 1d]` (A07)
 * in `Europe/Bucharest`. Prevents matching an old identical order from weeks/months/years ago!
 */
export function matchesTimeWindow(text: string, opts: TimeWindowOptions): boolean {
  if (!opts.submittedAt) return true;
  const bounds = computeTimeWindowBounds(opts);
  if (!bounds) return true;

  const foundDays = extractDateDayNumbers(text, bounds.defaultYear);
  if (foundDays.length === 0) {
    return opts.requireDate ? false : true;
  }

  return foundDays.some((d) => d >= bounds.minDay && d <= bounds.maxDay);
}

function compactAlnumUpper(text: string): string {
  return stripDiacritics(text).replace(/[\s\u00a0-]+/g, '').toUpperCase();
}

const PRINTED_BANK_REF_LABEL_RE =
  /(?:^|[\r\n|;])\s*referinta(?:\s+(?:tranzactiei|bancii|bancara|operatiunii|bancare|ordinului))?\s*(?:[:=-]\s*|\s+)([A-Za-z0-9][A-Za-z0-9/_-]{5,32})(?=$|[\s|,;])/gi;
const PRINTED_BANK_REF_NEXTLINE_RE =
  /(?:^|[\r\n])\s*referinta(?:\s+(?:tranzactiei|bancii|bancara|operatiunii|bancare|ordinului))?\s*[:=-]?\s*[\r\n]+\s*([A-Za-z0-9][A-Za-z0-9/_-]{5,32})(?=$|[\s|,;])/gi;
const INTERNAL_DR_TOKEN_RE = /^DR(?=[A-Za-z0-9-]*\d)[A-Za-z0-9-]{6,}$/i;
const GENERIC_HEADER_ACCOUNT_LABEL_RE =
  /^(?:contul\s+meu|cont\s+curent|cont\s+ron|cont\s+eur|istoric\s+tranzactii|bcr|george|descopera|produsul|produsele\s+tale|acasa|transfer\s+nou)$/i;
const SOURCE_HOLDER_STOP_WORDS_RE =
  /^(?:cod\s+iban|iban|cod\s+bic|bic|swift|partener|beneficiar|catre|destinatar|info|detalii|detaliile|data|referinta|suma|sold|valoare|descopera|tiparit|tranzactia|acest\s+document)\b/i;
const UI_ACTION_OR_NON_NAME_RE =
  /\b(?:copiaza|copy|iban|bic|swift|descoperit|printeaza|descarca|reinitiaza|detalii|istoric|tranzacti[ei]|contul\s+meu|cont\s+curent|produsele\s+tale|extraoptiuni|deconectare|transfer\s+nou|notificari|restrange|extinde|filtru|carduri|cauta|acasa|magazin|contact|sold|valoare|comision)\b/i;
const NON_PAYER_TITULAR_RE = /^titular(?:\s+cont)?\s+(?:beneficiar|partener|destinatar)\b/i;

/**
 * Extracts the bank-printed transaction reference (e.g. BCR `Referinta 260101A000000001`)
 * strictly distinct from the internal `DR...` order ID and from the invoice/payment reference.
 * Supports both same-line (`Referinta: <ref>` / `Referinta <ref>`) and BCR multi-line layouts.
 * Returns `null` when absent or ambiguous (never guesses characters).
 */
export function extractBankPrintedReference(
  text: string,
  paymentReference?: string,
  invoiceNumber?: string
): string | null {
  if (!text || !text.trim()) return null;
  const folded = stripDiacritics(text);
  const normPayRef = paymentReference ? compactAlnumUpper(paymentReference) : '';
  const normInvNo = invoiceNumber ? compactAlnumUpper(invoiceNumber) : '';
  const candidates = new Set<string>();

  const consider = (raw: string | undefined): void => {
    const token = (raw ?? '').trim().replace(/[.,;:]+$/, '');
    if (token.length < 6 || token.length > 32) return;
    if (INTERNAL_DR_TOKEN_RE.test(token)) return;
    // Printed bank refs must contain at least one digit (never match ordinary words like "tranzactiei" / "plata")
    if (!/\d/.test(token)) return;
    const upperCompact = compactAlnumUpper(token);
    if (/^RO\d{2}[A-Z]{4}/.test(upperCompact)) return; // never confuse with IBAN
    if (normPayRef && (upperCompact === normPayRef || normPayRef.includes(upperCompact))) return;
    if (normInvNo && upperCompact === normInvNo) return;
    candidates.add(token.toUpperCase());
  };

  let m: RegExpExecArray | null;
  const sameLineRe = new RegExp(PRINTED_BANK_REF_LABEL_RE.source, 'gi');
  while ((m = sameLineRe.exec(folded)) !== null) {
    consider(m[1]);
  }
  const nextLineRe = new RegExp(PRINTED_BANK_REF_NEXTLINE_RE.source, 'gi');
  while ((m = nextLineRe.exec(folded)) !== null) {
    consider(m[1]);
  }

  // Also handle inline `Referinta <token>` appearing mid-line after another column.
  if (candidates.size === 0) {
    const inlineRe = /\breferinta(?:\s+(?:tranzactiei|bancii|bancara|operatiunii))?\s*[:=-]?\s+([A-Za-z0-9][A-Za-z0-9/_-]{5,32})(?=$|[\s|,;])/gi;
    while ((m = inlineRe.exec(folded)) !== null) {
      consider(m[1]);
    }
  }

  if (candidates.size !== 1) {
    return null;
  }
  return Array.from(candidates)[0] ?? null;
}

/**
 * Extracts the payer account holder name (`Titular`) from an explicit `Titular` label
 * inside a modal/expanded row OR from the current account header text.
 * Rejects IBANs, balances, dates, button captions (e.g. "Copiaza IBAN"), and generic UI labels.
 */
export function extractSourceAccountHolder(
  accountHeaderText?: string | null,
  modalOrExpandedText?: string | null
): string | null {
  const cleanCandidate = (raw: string, requireMultiWordName = false): string | null => {
    const trimmed = raw.normalize('NFC').replace(/\s+/g, ' ').trim().replace(/[:;,-]+$/, '');
    if (trimmed.length < 3 || trimmed.length > 80) return null;
    const folded = stripDiacritics(trimmed).toLowerCase();
    if (GENERIC_HEADER_ACCOUNT_LABEL_RE.test(folded)) return null;
    if (SOURCE_HOLDER_STOP_WORDS_RE.test(folded)) return null;
    if (UI_ACTION_OR_NON_NAME_RE.test(folded)) return null;
    if (/\bRO\d{2}[A-Z]{4}/i.test(trimmed.replace(/\s+/g, ''))) return null;
    if (/\b(?:RON|EUR|USD|GBP|CHF)\b/i.test(trimmed)) return null;
    if (/^\d[\d\s.,/-]*$/.test(trimmed)) return null;
    if (!/[A-Za-z]{2,}/.test(stripDiacritics(trimmed))) return null;
    if (requireMultiWordName) {
      if (/\d/.test(trimmed)) return null;
      const alphaTokens = stripDiacritics(trimmed)
        .split(/[\s.,;:'"()-]+/)
        .filter((tok) => /^[A-Za-z]{2,}$/.test(tok));
      if (alphaTokens.length < 2) return null;
    }
    return trimmed;
  };

  if (modalOrExpandedText) {
    const lines = modalOrExpandedText.split(/[\r\n]+/);
    for (let i = 0; i < lines.length; i++) {
      const nfcLine = (lines[i] ?? '').normalize('NFC').trim();
      const foldedLine = stripDiacritics(nfcLine);
      if (NON_PAYER_TITULAR_RE.test(foldedLine)) continue;
      const m = /^titular(?:\s+cont)?\s*(?:[:=-]\s*|\s+)(.+)$/i.exec(foldedLine);
      if (m) {
        const inlineSlice = nfcLine.slice(nfcLine.length - (m[1]?.length ?? 0)).trim();
        const cleaned = cleanCandidate(inlineSlice);
        if (cleaned) return cleaned;
      } else if (/^titular(?:\s+cont)?\s*[:=-]?$/i.test(foldedLine)) {
        for (let j = i + 1; j < Math.min(lines.length, i + 3); j++) {
          const cleaned = cleanCandidate(lines[j] ?? '');
          if (cleaned) return cleaned;
        }
      }
    }
  }

  if (accountHeaderText) {
    for (const line of accountHeaderText.split(/[\r\n]+/)) {
      const cleaned = cleanCandidate(line, true);
      if (cleaned) return cleaned;
    }
  }

  return null;
}

/**
 * Strictly verifies the BCR `Descarca si printeaza` confirmation modal DOM right before
 * clicking `Descarca PDF` (since BCR's official server PDF is raster-only with `textLength: 0`).
 *
 * Accepts either raw modal text string or a structured `OfficialModalSnapshot` with
 * explicit source-isolation and loading guards.
 */
export function verifyOfficialModalDom(
  modalInput: string | OfficialModalSnapshot,
  expected: {
    sourceIban: string;
    destinationIban: string;
    amountBani: string;
    paymentReference: string;
    submittedAt?: string | null;
    now?: string | Date;
  }
): OfficialModalVerificationResult {
  const snapshot: OfficialModalSnapshot =
    typeof modalInput === 'string'
      ? { modalText: modalInput, sourceIsolated: true, isLoading: false }
      : modalInput;

  const modalText = (snapshot.modalText ?? '').trim();
  const hasAdvisoryFromSnapshot = Boolean(snapshot.advisoryTexts && snapshot.advisoryTexts.length > 0);

  if (snapshot.sourceIsolated === false) {
    return {
      ok: false,
      mismatches: ['source_unisolated'],
      detailedStatus: 'unknown',
      bankStatusEvidence: null,
      extractedBankDateIso: null,
      diagnosticCode: 'MODAL_SOURCE_UNISOLATED',
      hasAdvisoryNotice: hasAdvisoryFromSnapshot
    };
  }

  if (snapshot.isLoading === true) {
    return {
      ok: false,
      mismatches: ['modal_incomplete'],
      detailedStatus: 'unknown',
      bankStatusEvidence: null,
      extractedBankDateIso: null,
      diagnosticCode: 'MODAL_INCOMPLETE',
      hasAdvisoryNotice: hasAdvisoryFromSnapshot
    };
  }

  if (!modalText) {
    return {
      ok: false,
      mismatches: ['modal_empty'],
      detailedStatus: 'unknown',
      bankStatusEvidence: null,
      extractedBankDateIso: null,
      diagnosticCode: 'MODAL_EMPTY',
      hasAdvisoryNotice: hasAdvisoryFromSnapshot
    };
  }

  const compactUpper = compactAlnumUpper(modalText);
  const normLower = normalizeMatchText(modalText);
  const mismatches: ModalVerificationCode[] = [];

  const expSource = normalizeIban(expected.sourceIban);
  const expDest = normalizeIban(expected.destinationIban);

  const titularIdx = normLower.indexOf('titular');
  const partenerIdx = normLower.indexOf('partener');
  if (titularIdx !== -1 && partenerIdx !== -1 && titularIdx < partenerIdx) {
    const normNoDiac = stripDiacritics(modalText).toLowerCase();
    const tPos = normNoDiac.indexOf('titular');
    const pPos = normNoDiac.indexOf('partener');
    const titularCompact = compactAlnumUpper(normNoDiac.slice(tPos, pPos));
    const partenerCompact = compactAlnumUpper(normNoDiac.slice(pPos));
    if (expSource && !titularCompact.includes(expSource)) {
      mismatches.push('source_iban');
    }
    if (expDest && !partenerCompact.includes(expDest)) {
      mismatches.push('destination_iban');
    }
  } else {
    const srcIdx = expSource ? compactUpper.indexOf(expSource) : -1;
    const dstIdx = expDest ? compactUpper.indexOf(expDest) : -1;
    if (expSource && srcIdx === -1) {
      mismatches.push('source_iban');
    }
    if (expDest && dstIdx === -1) {
      mismatches.push('destination_iban');
    }
    if (expSource && expDest && expSource !== expDest && srcIdx !== -1 && dstIdx !== -1 && srcIdx > dstIdx) {
      mismatches.push('iban_roles_swapped');
    }
  }

  if (!hasExactDebitRonAmount(modalText, expected.amountBani)) {
    const hasForeign = KNOWN_CURRENCIES.some(
      (c) => c !== 'RON' && new RegExp(`\\b${c}\\b`, 'i').test(modalText)
    );
    mismatches.push(hasForeign ? 'currency' : 'amount');
  }

  if (expected.paymentReference.trim() && !hasExactBoundedReference(modalText, expected.paymentReference)) {
    mismatches.push('reference');
  }

  let missingDate = false;
  let extractedBankDateIso: string | null = null;
  if (expected.submittedAt) {
    const windowOpts: TimeWindowOptions = {
      submittedAt: expected.submittedAt,
      now: expected.now,
      requireDate: true
    };
    const bounds = computeTimeWindowBounds(windowOpts);
    const defaultYear = bounds ? bounds.defaultYear : new Date().getUTCFullYear();
    const foundDays = extractDateDayNumbers(modalText, defaultYear);
    if (foundDays.length === 0) {
      missingDate = true;
      mismatches.push('date_out_of_window');
    } else if (!matchesTimeWindow(modalText, windowOpts)) {
      mismatches.push('date_out_of_window');
    } else {
      extractedBankDateIso = extractProvenBankDateIso(modalText, defaultYear, windowOpts);
    }
  } else {
    const defaultYear =
      expected.now instanceof Date
        ? expected.now.getUTCFullYear()
        : typeof expected.now === 'string' && Number.isFinite(Date.parse(expected.now))
          ? new Date(Date.parse(expected.now)).getUTCFullYear()
          : new Date().getUTCFullYear();
    extractedBankDateIso = extractProvenBankDateIso(modalText, defaultYear);
  }

  const detailed = classifyDetailedBankStatus({
    text: modalText,
    statusTexts: snapshot.statusTexts,
    paymentReference: expected.paymentReference,
    allowCompactRowToken: false
  });
  const hasAdvisoryNotice = detailed.hasAdvisoryNotice || hasAdvisoryFromSnapshot;

  if (detailed.contradictory) {
    mismatches.push('status_contradictory');
  } else if (detailed.detailedStatus === 'processing') {
    mismatches.push('status_processing');
  } else if (detailed.detailedStatus === 'rejected') {
    mismatches.push('status_rejected');
  } else if (detailed.detailedStatus === 'unknown') {
    mismatches.push('status_unknown');
  }

  const ok = mismatches.length === 0;
  let diagnosticCode = detailed.diagnosticCode;
  if (!ok) {
    if (detailed.contradictory) {
      diagnosticCode = 'MODAL_STATUS_CONTRADICTORY';
    } else if (detailed.detailedStatus === 'rejected') {
      diagnosticCode = 'MODAL_STATUS_REJECTED';
    } else if (detailed.detailedStatus === 'processing') {
      diagnosticCode = 'MODAL_STATUS_PROCESSING';
    } else if (detailed.detailedStatus === 'unknown') {
      diagnosticCode = 'MODAL_STATUS_UNKNOWN';
    } else if (missingDate) {
      diagnosticCode = 'MODAL_DATE_MISSING';
    } else {
      diagnosticCode = 'MODAL_FIELD_MISMATCH';
    }
  }

  return {
    ok,
    mismatches,
    detailedStatus: detailed.detailedStatus,
    bankStatusEvidence: detailed.bankStatusEvidence,
    extractedBankDateIso,
    bankPrintedReference: extractBankPrintedReference(modalText, expected.paymentReference),
    sourceHolderName: extractSourceAccountHolder(null, modalText),
    diagnosticCode,
    hasAdvisoryNotice
  };
}

/**
 * Matches a single debit row in BCR George `Istoric tranzactii`.
 * By default requires positive status (`allowCompactRowToken: true` enables compact tokens
 * such as `Transmis`/`Executat`/`Procesat`/`Înregistrat` while still rejecting negations,
 * future/processing phrases, `Plată instant`, `"Beneficiar înregistrat"`, `"Document confirmat"`).
 * Pass `{ allowUnlabeledCollapsedRow: true }` ONLY for candidate pre-filtering before
 * mandatory modal DOM verification!
 */
export function matchDebitTransactionRow(
  rowText: string,
  expected: {
    paymentReference: string;
    amountBani: string;
    destinationIban?: string;
    beneficiaryName?: string;
    submittedAt?: string | null;
    now?: string | Date;
  },
  opts?: { allowUnlabeledCollapsedRow?: boolean }
): boolean {
  const status = classifyDetailedBankStatus({
    text: rowText,
    paymentReference: expected.paymentReference,
    allowCompactRowToken: true
  }).coarseStatus;
  if (status === 'negative_rejected' || status === 'pending_unsigned') {
    return false;
  }
  if (!opts?.allowUnlabeledCollapsedRow && status !== 'confirmed_positive') {
    return false;
  }
  if (!hasExactBoundedReference(rowText, expected.paymentReference)) {
    return false;
  }
  if (!hasExactDebitRonAmount(rowText, expected.amountBani)) {
    return false;
  }
  if (
    expected.submittedAt &&
    !matchesTimeWindow(rowText, { submittedAt: expected.submittedAt, now: expected.now })
  ) {
    return false;
  }

  const expectedBen = expected.beneficiaryName ? normalizeMatchText(expected.beneficiaryName) : '';
  const expectedDest = expected.destinationIban ? normalizeIban(expected.destinationIban) : '';
  if (expectedBen || expectedDest) {
    const rowNorm = normalizeMatchText(rowText);
    const rowCompact = compactAlnumUpper(rowText);
    const benOk = Boolean(expectedBen && rowNorm.includes(expectedBen));
    const ibanOk = Boolean(expectedDest && rowCompact.includes(expectedDest));
    if (!benOk && !ibanOk) {
      return false;
    }
  }

  return true;
}

/**
 * Matches a single order row in BCR George legacy `#/orders` list.
 * Requires positive status + exact debit `BigInt` RON amount + bounded full reference +
 * beneficiary/destination IBAN + optional source IBAN check (when present) + time window.
 */
export function matchLegacyOrderRow(
  rowText: string,
  expected: {
    paymentReference: string;
    amountBani: string;
    beneficiaryName?: string;
    destinationIban?: string;
    sourceIban?: string;
    submittedAt?: string | null;
    now?: string | Date;
  }
): boolean {
  if (
    classifyDetailedBankStatus({
      text: rowText,
      paymentReference: expected.paymentReference,
      allowCompactRowToken: true
    }).coarseStatus !== 'confirmed_positive'
  ) {
    return false;
  }
  if (!hasExactBoundedReference(rowText, expected.paymentReference)) {
    return false;
  }
  if (!hasExactDebitRonAmount(rowText, expected.amountBani)) {
    return false;
  }
  if (
    expected.submittedAt &&
    !matchesTimeWindow(rowText, { submittedAt: expected.submittedAt, now: expected.now })
  ) {
    return false;
  }

  const rowNorm = normalizeMatchText(rowText);
  const rowCompact = compactAlnumUpper(rowText);

  const expectedBen = expected.beneficiaryName ? normalizeMatchText(expected.beneficiaryName) : '';
  const expectedDest = expected.destinationIban ? normalizeIban(expected.destinationIban) : '';
  if (expectedBen || expectedDest) {
    const benOk = Boolean(expectedBen && rowNorm.includes(expectedBen));
    const ibanOk = Boolean(expectedDest && rowCompact.includes(expectedDest));
    if (!benOk && !ibanOk) {
      return false;
    }
  }

  // Verify source IBAN when provided AND the row includes a source label (`de la`/`titular`) or multiple IBANs
  if (expected.sourceIban) {
    const expSrc = normalizeIban(expected.sourceIban);
    const hasSourceLabel = /\b(de\s+la|titular|platitor)\b/i.test(rowNorm);
    const ibanMatches = rowCompact.match(/RO\d{2}[A-Z]{4}[A-Z0-9]{16}/g) ?? [];
    const distinctIbans = new Set(ibanMatches);
    if ((hasSourceLabel || distinctIbans.size >= 2) && !distinctIbans.has(expSrc)) {
      return false;
    }
  }

  return true;
}

/**
 * Matches a SINGLE isolated rejected row inside `[data-cy="failed-orders-list"]`.
 * Requires `negative_rejected` + exact debit RON amount + bounded reference + time window.
 */
export function matchFailedOrderRow(
  singleRowText: string,
  expected: {
    paymentReference: string;
    amountBani: string;
    submittedAt?: string | null;
    now?: string | Date;
    strictOnOrAfterSubmittedDay?: boolean;
  }
): boolean {
  const trimmed = singleRowText.trim();
  if (!trimmed) return false;
  if (
    classifyDetailedBankStatus({
      text: trimmed,
      paymentReference: expected.paymentReference
    }).coarseStatus !== 'negative_rejected'
  ) {
    return false;
  }
  if (!hasExactBoundedReference(trimmed, expected.paymentReference)) {
    return false;
  }
  if (!hasExactDebitRonAmount(trimmed, expected.amountBani)) {
    return false;
  }
  if (expected.submittedAt) {
    if (expected.strictOnOrAfterSubmittedDay) {
      const bounds = computeTimeWindowBounds({
        submittedAt: expected.submittedAt,
        now: expected.now
      });
      if (!bounds) return false;
      const foundDays = extractDateDayNumbers(trimmed, bounds.defaultYear);
      // Require an explicit date on/after submittedDay (Europe/Bucharest) and within maxDay
      if (foundDays.length === 0) return false;
      if (!foundDays.some((d) => d >= bounds.submittedDay && d <= bounds.maxDay)) {
        return false;
      }
    } else if (!matchesTimeWindow(trimmed, { submittedAt: expected.submittedAt, now: expected.now })) {
      return false;
    }
  } else if (expected.strictOnOrAfterSubmittedDay) {
    return false;
  }
  return true;
}

/**
 * Matches across individually isolated failed-order rows. Returns `'unique'` ONLY when
 * exactly ONE single row matches every safety invariant.
 */
export function matchFailedOrderRows(
  rows: readonly string[],
  expected: {
    paymentReference: string;
    amountBani: string;
    submittedAt?: string | null;
    now?: string | Date;
    strictOnOrAfterSubmittedDay?: boolean;
  }
): MatchCollectionResult {
  const matched: Array<{ row: string; index: number }> = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i] ?? '';
    if (matchFailedOrderRow(row, expected)) {
      matched.push({ row, index: i });
    }
  }
  if (matched.length === 1 && matched[0]) {
    return { kind: 'unique', matchedRow: matched[0].row, index: matched[0].index };
  }
  if (matched.length > 1) {
    return { kind: 'ambiguous', matchCount: matched.length };
  }
  return { kind: 'none' };
}

/**
 * Legacy single-string helper hardened to FAIL CLOSED on multi-row or multi-amount blobs
 * so row 1's reference and row 2's amount can NEVER cross-match!
 */
export function matchFailedOrderText(
  failedText: string,
  expected: {
    paymentReference: string;
    amountBani: string;
    submittedAt?: string | null;
    now?: string | Date;
    strictOnOrAfterSubmittedDay?: boolean;
  }
): boolean {
  const trimmed = failedText.trim();
  if (!trimmed) return false;
  const nonEmptyLines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (nonEmptyLines.length > 1) {
    return false;
  }
  if (extractCurrencyAmounts(trimmed).length !== 1) {
    return false;
  }
  return matchFailedOrderRow(trimmed, expected);
}

/**
 * Strictly verifies a BCR George raster-image receipt modal (`div[data-cy="single-printing-modal"]`
 * containing a rendered `<img>` preview without HTML IBAN/amount text) against isolated HTML sources:
 * 1. Account header (`accountHeaderText`) for the source IBAN.
 * 2. Collapsed target `DR` row (`collapsedRowText`) for exact debit RON amount.
 * 3. Expanded target `DR` row + immediate non-DR detail siblings (`expandedRowText`) for
 *    destination IBAN, bounded payment reference, mandatory date, and no contradicting primary amount.
 * 4. Negative/processing/future/unavailable fail-closed status checks across ALL 3 texts
 *    (`collapsedRowText`, `expandedRowText`, and `modalShellText`).
 */
export function verifyExpandedDrRowForImageReceiptModal(
  input: {
    accountHeaderText: string;
    collapsedRowText: string;
    expandedRowText: string;
    modalShellText: string;
  },
  expected: {
    sourceIban: string;
    destinationIban: string;
    amountBani: string;
    paymentReference: string;
    submittedAt?: string | null;
    now?: string | Date;
  }
): OfficialModalVerificationResult {
  const accountHeaderText = (input.accountHeaderText ?? '').trim();
  const collapsedRowText = (input.collapsedRowText ?? '').trim();
  const expandedRowText = (input.expandedRowText ?? '').trim();
  const modalShellText = (input.modalShellText ?? '').trim();

  if (!expandedRowText && !collapsedRowText) {
    return {
      ok: false,
      mismatches: ['modal_empty'],
      detailedStatus: 'unknown',
      diagnosticCode: 'MODAL_EMPTY',
      hasAdvisoryNotice: false,
      extractedBankDateIso: null,
      bankStatusEvidence: null
    };
  }

  const mismatches: ModalVerificationCode[] = [];
  const expSource = normalizeIban(expected.sourceIban);
  const expDest = normalizeIban(expected.destinationIban);

  const headerCompact = compactAlnumUpper(accountHeaderText);
  const expandedCompact = compactAlnumUpper(expandedRowText);
  const expandedNorm = normalizeMatchText(expandedRowText);

  // 1. Source IBAN from current account header (or expanded DR row fallback)
  if (expSource && !headerCompact.includes(expSource) && !expandedCompact.includes(expSource)) {
    mismatches.push('source_iban');
  }

  // 2. Destination IBAN + explicit Titular/De la/Platitor contradiction + role-swap check inside expanded DR row
  const expNoDiacLines = stripDiacritics(expandedRowText).split(/[\r\n]+/);
  const checkExplicitSourceIban = (): void => {
    if (!expSource) return;
    for (let i = 0; i < expNoDiacLines.length; i++) {
      const line = expNoDiacLines[i] ?? '';
      const srcLabelRe = /\b(?:titular|de\s+la|platitor)\s*[:=-]?\s*([^\r\n|;]*)/gi;
      let match: RegExpExecArray | null;
      while ((match = srcLabelRe.exec(line)) !== null) {
        const rawSeg =
          (match[1] ?? '').split(/\b(?:partener|beneficiar|catre|destinatar)\b/i)[0] ?? '';
        const segCompact = compactAlnumUpper(rawSeg);
        let segIbans = segCompact.match(/RO\d{2}[A-Z]{4}[A-Z0-9]{16}/g) ?? [];
        if (segIbans.length === 0 && !rawSeg.trim()) {
          // Handle multi-line label where the IBAN appears on the next non-empty line
          for (let j = i + 1; j < expNoDiacLines.length; j++) {
            const nextLine = (expNoDiacLines[j] ?? '').trim();
            if (!nextLine) continue;
            if (/^(?:partener|beneficiar|catre|destinatar)\b/i.test(nextLine)) break;
            const nextCompact = compactAlnumUpper(nextLine);
            segIbans = nextCompact.match(/RO\d{2}[A-Z]{4}[A-Z0-9]{16}/g) ?? [];
            break;
          }
        }
        if (segIbans.length > 0 && segIbans.some((ib) => ib !== expSource)) {
          if (!mismatches.includes('source_iban')) {
            mismatches.push('source_iban');
          }
        }
      }
    }
  };
  checkExplicitSourceIban();

  const titularIdx = expandedNorm.indexOf('titular');
  const partenerIdx = expandedNorm.indexOf('partener');
  if (titularIdx !== -1 && partenerIdx !== -1 && titularIdx < partenerIdx) {
    const normNoDiac = stripDiacritics(expandedRowText).toLowerCase();
    const tPos = normNoDiac.indexOf('titular');
    const pPos = normNoDiac.indexOf('partener');
    const titularCompact = compactAlnumUpper(normNoDiac.slice(tPos, pPos));
    const partenerCompact = compactAlnumUpper(normNoDiac.slice(pPos));
    const titularIbans = titularCompact.match(/RO\d{2}[A-Z]{4}[A-Z0-9]{16}/g) ?? [];
    if (
      expSource &&
      ((titularIbans.length > 0 && titularIbans.some((ib) => ib !== expSource)) ||
        (!headerCompact.includes(expSource) && !titularCompact.includes(expSource)))
    ) {
      if (!mismatches.includes('source_iban')) mismatches.push('source_iban');
    }
    if (expDest && !partenerCompact.includes(expDest)) {
      mismatches.push('destination_iban');
    }
  } else {
    if (expDest && !expandedCompact.includes(expDest)) {
      mismatches.push('destination_iban');
    }
    if (
      expSource &&
      expDest &&
      expSource !== expDest &&
      expandedCompact.includes(expSource) &&
      expandedCompact.includes(expDest) &&
      expandedCompact.indexOf(expSource) > expandedCompact.indexOf(expDest) &&
      !headerCompact.includes(expSource)
    ) {
      mismatches.push('iban_roles_swapped');
    }
  }

  // 3. Exact debit RON amount on collapsed row + no contradicting primary amount on expanded row
  let expectedAbs: bigint | null = null;
  try {
    const raw = BigInt(expected.amountBani);
    expectedAbs = raw < 0n ? -raw : raw;
  } catch {
    expectedAbs = null;
  }
  const amountSource = collapsedRowText || expandedRowText;
  if (!hasExactDebitRonAmount(amountSource, expected.amountBani)) {
    const hasForeign = KNOWN_CURRENCIES.some(
      (c) => c !== 'RON' && new RegExp(`\\b${c}\\b`, 'i').test(amountSource)
    );
    mismatches.push(hasForeign ? 'currency' : 'amount');
  } else if (expandedRowText && expectedAbs !== null) {
    const expTokens = extractCurrencyAmounts(expandedRowText).filter(
      (p) => !p.isBalanceContext && !p.isFeeContext && p.sign !== '+'
    );
    const hasExpandedForeignCurrency = expTokens.some(
      (p) =>
        (p.sign === '-' || p.isPrimaryAmountLabel) &&
        p.currency !== null &&
        p.currency !== 'RON'
    );
    const hasExpandedAmountMismatch = expTokens.some(
      (p) =>
        (p.isPrimaryAmountLabel || p.sign === '-') && p.absBani !== expectedAbs
    );
    if (hasExpandedForeignCurrency && !mismatches.includes('currency')) {
      mismatches.push('currency');
    }
    if (hasExpandedAmountMismatch && !mismatches.includes('amount')) {
      mismatches.push('amount');
    }
  }

  // 4. Exact bounded payment reference inside expanded row
  if (
    expected.paymentReference.trim() &&
    !hasExactBoundedReference(expandedRowText, expected.paymentReference)
  ) {
    mismatches.push('reference');
  }

  // 5. Mandatory date check & proven date extraction (no fallback to collapsed when expanded has dates;
  //    check all explicitly labeled operation/settlement dates; ignore `Tiparit la`; allow normal `Data valutei` within ±30d)
  let dateMissing = false;
  let extractedBankDateIso: string | null = null;
  const submittedYear =
    expected.submittedAt && Number.isFinite(Date.parse(expected.submittedAt))
      ? new Date(Date.parse(expected.submittedAt)).getUTCFullYear()
      : new Date().getUTCFullYear();
  const expandedDateText = stripPrintTimestamp(expandedRowText);
  const collapsedDateText = stripPrintTimestamp(collapsedRowText);
  const dateSource = expandedDateText.trim() || collapsedDateText.trim();
  const dateWindowOpts: TimeWindowOptions = {
    submittedAt: expected.submittedAt,
    now: expected.now,
    requireDate: Boolean(expected.submittedAt)
  };
  if (expected.submittedAt) {
    const bounds = computeTimeWindowBounds(dateWindowOpts);
    const effectiveYear = bounds ? bounds.defaultYear : submittedYear;
    const foundExpanded = extractDateDayNumbers(expandedDateText, effectiveYear);
    const foundCollapsed = extractDateDayNumbers(collapsedDateText, effectiveYear);

    const hasConflictingLabeledDate = hasOutOfWindowOperationDate(expandedRowText, dateWindowOpts);

    if (hasConflictingLabeledDate) {
      mismatches.push('date_out_of_window');
    } else if (foundExpanded.length > 0) {
      // Expanded row has dates: NEVER fall back to collapsedRowText if expanded is out of window!
      if (!matchesTimeWindow(expandedDateText, dateWindowOpts)) {
        mismatches.push('date_out_of_window');
      } else {
        extractedBankDateIso =
          extractProvenBankDateIso(expandedDateText, effectiveYear, {
            submittedAt: expected.submittedAt,
            now: expected.now
          }) ??
          extractProvenBankDateIso(collapsedDateText, effectiveYear, {
            submittedAt: expected.submittedAt,
            now: expected.now
          });
      }
    } else if (foundCollapsed.length === 0) {
      dateMissing = true;
      mismatches.push('date_out_of_window');
    } else if (!matchesTimeWindow(collapsedDateText, dateWindowOpts)) {
      mismatches.push('date_out_of_window');
    } else {
      extractedBankDateIso = extractProvenBankDateIso(collapsedDateText, effectiveYear, {
        submittedAt: expected.submittedAt,
        now: expected.now
      });
    }
  } else {
    extractedBankDateIso =
      extractProvenBankDateIso(dateSource, submittedYear) ??
      extractProvenBankDateIso(collapsedDateText, submittedYear);
  }

  // 6. Fail-closed negative / processing / future / unavailable guard across ALL 3 texts
  const clsCollapsed = classifyDetailedBankStatus({
    text: collapsedRowText,
    paymentReference: expected.paymentReference
  });
  const clsExpanded = classifyDetailedBankStatus({
    text: expandedRowText,
    paymentReference: expected.paymentReference
  });
  const clsShell = classifyDetailedBankStatus({
    text: modalShellText,
    paymentReference: expected.paymentReference
  });
  const allCls = [clsCollapsed, clsExpanded, clsShell];
  const hasAdvisoryNotice = allCls.some((c) => c.hasAdvisoryNotice);

  // Additional Mode B fail-closed hold/block/return/review guards (outside advisory/help clauses & ref)
  const holdClauses = [
    ...splitCandidateStatusClauses(collapsedRowText, expected.paymentReference).clauses,
    ...splitCandidateStatusClauses(expandedRowText, expected.paymentReference).clauses,
    ...splitCandidateStatusClauses(modalShellText, expected.paymentReference).clauses
  ];
  const hasHoldRejected = holdClauses.some((c) =>
    /\b(?:blocat[a]?|neautorizat[a]?|suspendat[a]?|returnat[a]?|stornat[a]?|revocat[a]?)\b/i.test(c)
  );
  const hasHoldProcessing = holdClauses.some((c) =>
    /\b(?:retinut[a]?|in\s+analiza|in\s+asteptarea\s+autorizarii|asteptarea\s+autorizarii)\b/i.test(c)
  );

  // Explicit status label guard: if `Stare:` / `Status:` / `Rezultat:` is present and its value
  // is NOT recognized as confirmed/registered, fail closed with status_unknown (MODAL_STATUS_UNKNOWN).
  let hasExplicitUnknownStatusLabel = false;
  const explicitStatusLabelRe =
    /(?:^|[\r\n|;])\s*(?:stare|status|rezultat)(?:\s+(?:tranzactie[i]?|plat[a]|ordin(?:ului)?|transfer(?:ului)?))?\s*[:=-]\s*([^\r\n|;]+)/gi;
  for (const rawSource of [collapsedRowText, expandedRowText, modalShellText]) {
    if (!rawSource) continue;
    const refNorm = expected.paymentReference ? normalizeMatchText(expected.paymentReference) : '';
    const scrubbedLines = rawSource
      .split(/[\r\n]+/)
      .map((line) => {
        const noDiac = stripDiacritics(line);
        if (!refNorm) return noDiac;
        const re = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(refNorm)}(?=$|[^a-z0-9])`, 'gi');
        return noDiac.replace(re, ' ');
      })
      .join('\n');
    const labelRe = new RegExp(explicitStatusLabelRe.source, 'gi');
    let lm: RegExpExecArray | null;
    while ((lm = labelRe.exec(scrubbedLines)) !== null) {
      const rawVal = (lm[1] ?? '').trim();
      if (!rawVal) continue;
      const normVal = normalizeMatchText(rawVal);
      if (isAdvisoryOrHelpClause(normVal)) continue;
      const valCls = classifyDetailedBankStatus({
        text: rawVal,
        paymentReference: expected.paymentReference
      });
      if (valCls.detailedStatus !== 'confirmed' && valCls.detailedStatus !== 'registered') {
        hasExplicitUnknownStatusLabel = true;
      }
    }
  }

  let statusMismatch: ModalVerificationCode | null = null;
  let statusDetail: DetailedBankStatusKind = 'registered';
  let statusCode = 'MODAL_IMAGE_RECEIPT_VERIFIED';

  if (allCls.some((c) => c.contradictory)) {
    statusMismatch = 'status_contradictory';
    statusDetail = 'unknown';
    statusCode = 'MODAL_STATUS_CONTRADICTORY';
  } else if (allCls.some((c) => c.detailedStatus === 'rejected') || hasHoldRejected) {
    statusMismatch = 'status_rejected';
    statusDetail = 'rejected';
    statusCode = 'MODAL_STATUS_REJECTED';
  } else if (allCls.some((c) => c.detailedStatus === 'processing') || hasHoldProcessing) {
    statusMismatch = 'status_processing';
    statusDetail = 'processing';
    statusCode = 'MODAL_STATUS_PROCESSING';
  } else if (allCls.some((c) => c.hasExplicitUnavailableStatus) || hasExplicitUnknownStatusLabel) {
    statusMismatch = 'status_unknown';
    statusDetail = 'unknown';
    statusCode = 'MODAL_STATUS_UNKNOWN';
  }

  if (statusMismatch) {
    mismatches.push(statusMismatch);
  }

  const ok = mismatches.length === 0;
  let diagnosticCode = 'MODAL_IMAGE_RECEIPT_VERIFIED';
  if (!ok) {
    if (statusMismatch) {
      diagnosticCode = statusCode;
    } else if (dateMissing) {
      diagnosticCode = 'MODAL_DATE_MISSING';
    } else {
      diagnosticCode = 'MODAL_FIELD_MISMATCH';
    }
  }

  return {
    ok,
    mismatches,
    detailedStatus: ok ? 'registered' : statusDetail,
    diagnosticCode,
    hasAdvisoryNotice,
    extractedBankDateIso,
    bankPrintedReference:
      extractBankPrintedReference(expandedRowText, expected.paymentReference) ??
      extractBankPrintedReference(modalShellText, expected.paymentReference),
    sourceHolderName: extractSourceAccountHolder(accountHeaderText, expandedRowText),
    bankStatusEvidence: ok ? 'registered' : null
  };
}
