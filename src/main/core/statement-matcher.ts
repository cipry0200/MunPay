/**
 * Pure, dependency-light CSV statement parser & O(1)-bucket indexed matcher.
 *
 * ZERO Electron, SQLite, or `node:fs` imports so this module executes safely
 * inside `worker_threads` (`statement-worker.ts`) as well as main/test threads.
 */

import { createHash } from 'node:crypto';
import { isNonLockingStatus } from '../../shared/fsm';
import { normalizeIban } from '../../shared/iban';
import { baniToString, parseRawDecimalToBani, stringToBani } from '../../shared/money';
import type {
  InvoiceRecord,
  PaymentTransfer,
  StatementCsvImportPreview,
  StatementCsvPreviewRow,
  StatementImportProgressEvent,
  StatementMatchConfidence
} from '../../shared/types';
import { isDummyConferenceRef } from './invoice-sync';
import { hasExactBoundedReference, normalizeMatchText } from './transaction-matcher';

export const MAX_STATEMENT_CSV_BYTES = 10 * 1024 * 1024; // 10 MB safety ceiling
export const STATEMENT_PROGRESS_BATCH_SIZE = 50;

export interface ParsedStatementRow {
  rowIndex: number;
  fingerprint: string;
  bookingDate: string;
  amountBani: string;
  currency: string;
  direction: 'debit' | 'credit';
  counterpartyName: string;
  counterpartyIban: string;
  paymentReference: string;
  bankOrderId: string | null;
}

export interface IndexedTransfer {
  id: string;
  amountBani: string;
  normDestIban: string;
  upperOrderId: string | null;
  paymentReference: string;
  invoiceNumber: string;
  invoiceRecordId: string;
}

export interface IndexedInvoice {
  id: string;
  sumaBani: string;
  normDestIban: string;
  referintaConferinta: string;
  isDummyRef: boolean;
  invoiceNumber: string;
}

export interface StatementMatchIndex {
  transfersByAmountBani: Map<string, IndexedTransfer[]>;
  invoicesByAmountBani: Map<string, IndexedInvoice[]>;
}

export interface StatementRowMatchResult {
  confidence: StatementMatchConfidence;
  proposedTransferId: string | null;
  proposedInvoiceRecordId: string | null;
  proposedInvoiceNumber: string | null;
  candidateTransferIds: string[];
  warnings: string[];
}

export interface MatchStatementPreviewInput {
  content: string;
  sourceFileName: string;
  existingFingerprints: readonly string[];
  transfers: readonly PaymentTransfer[];
  invoices: readonly InvoiceRecord[];
  hiddenInvoiceKeys?: readonly string[] | ReadonlySet<string>;
  onProgress?: (evt: StatementImportProgressEvent) => void;
}

export function detectCsvDelimiter(content: string): ',' | ';' {
  const clean = content.replace(/^\uFEFF/, '');
  const lines = clean.split(/\r\n|\n|\r/);
  const firstNonEmpty = lines.find((line) => line.trim().length > 0) ?? '';

  let inQuotes = false;
  let commaCount = 0;
  let semicolonCount = 0;

  for (let i = 0; i < firstNonEmpty.length; i++) {
    const ch = firstNonEmpty[i]!;
    if (ch === '"') {
      if (inQuotes && firstNonEmpty[i + 1] === '"') {
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (!inQuotes) {
      if (ch === ',') commaCount++;
      else if (ch === ';') semicolonCount++;
    }
  }

  return semicolonCount > commaCount ? ';' : ',';
}

export function parseRfc4180Csv(content: string, delimiter: ',' | ';'): string[][] {
  const clean = content.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i]!;

    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (clean[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return rows.filter((r) => r.some((cell) => cell.trim().length > 0));
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (year < 1990 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

/**
 * Parses `YYYY-MM-DD`, `DD.MM.YYYY`, or `DD/MM/YYYY` (ignoring optional trailing time)
 * to normalized ISO `YYYY-MM-DD`. Returns `null` for invalid dates.
 */
export function parseCsvDateToIso(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const isoMatch = /^(\d{4})-(\d{2})-(\d{2})(?:[T\s].*)?$/.exec(trimmed);
  if (isoMatch) {
    const year = Number(isoMatch[1]);
    const month = Number(isoMatch[2]);
    const day = Number(isoMatch[3]);
    if (!isValidCalendarDate(year, month, day)) return null;
    return `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;
  }

  const roMatch = /^(\d{1,2})[./](\d{1,2})[./](\d{4})(?:[T\s].*)?$/.exec(trimmed);
  if (roMatch) {
    const day = Number(roMatch[1]);
    const month = Number(roMatch[2]);
    const year = Number(roMatch[3]);
    if (!isValidCalendarDate(year, month, day)) return null;
    return `${roMatch[3]}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  }

  return null;
}

/**
 * Strictly parses Romanian (`1.234,56`, `1 234,56`) or dot (`1234.56`, `1,234.56`)
 * decimal strings to exact signed `BigInt` bani. Zero IEEE-754 floats.
 */
export function parseCsvAmountToBani(raw: string): bigint | null {
  let cleaned = raw
    .replace(/\u00a0/g, ' ')
    .replace(/\u202f/g, ' ')
    .replace(/[−–—]/g, '-')
    .replace(/\b(ron|lei|eur|usd|gbp|chf)\b/gi, '')
    .trim();

  if (!cleaned) return null;

  let sign = '';
  if (cleaned.startsWith('-') || cleaned.startsWith('+')) {
    sign = cleaned[0] === '-' ? '-' : '';
    cleaned = cleaned.slice(1).trim();
  }

  cleaned = cleaned.replace(/\s+/g, '');
  if (!cleaned || !/^\d[\d.,]*$/.test(cleaned)) {
    return null;
  }

  const hasComma = cleaned.includes(',');
  const hasDot = cleaned.includes('.');

  if (hasComma && hasDot) {
    const lastComma = cleaned.lastIndexOf(',');
    const lastDot = cleaned.lastIndexOf('.');
    if (lastComma > lastDot) {
      cleaned = cleaned.replace(/\./g, '').replace(',', '.');
    } else {
      cleaned = cleaned.replace(/,/g, '');
    }
  } else if (hasComma) {
    const parts = cleaned.split(',');
    if (parts.length > 2) {
      cleaned = parts.join('');
    } else if ((parts[1] ?? '').length === 3 && !cleaned.endsWith(',000') && parts[0] !== '0') {
      return null;
    } else {
      cleaned = cleaned.replace(',', '.');
    }
  } else if (hasDot) {
    const parts = cleaned.split('.');
    if (parts.length > 2) {
      cleaned = parts.join('');
    } else if ((parts[1] ?? '').length === 3 && (parts[0] ?? '').length >= 1) {
      return null;
    }
  }

  try {
    return parseRawDecimalToBani(sign + cleaned);
  } catch {
    return null;
  }
}

export function computeStatementRowFingerprint(row: {
  bookingDate: string;
  amountBani: string;
  currency: string;
  direction: 'debit' | 'credit';
  counterpartyIban: string;
  paymentReference: string;
  bankOrderId: string | null;
}): string {
  const payload = [
    row.bookingDate.trim(),
    row.direction,
    row.amountBani.trim(),
    row.currency.trim().toUpperCase(),
    normalizeIban(row.counterpartyIban),
    row.paymentReference.trim().toLowerCase().replace(/\s+/g, ' '),
    (row.bankOrderId ?? '').trim().toUpperCase()
  ].join('|');
  return createHash('sha256').update(payload, 'utf8').digest('hex');
}

interface ColumnMap {
  bookingDate: number;
  amount: number;
  debit: number;
  credit: number;
  currency: number;
  direction: number;
  counterpartyName: number;
  counterpartyIban: number;
  paymentReference: number;
  bankOrderId: number;
}

function normalizeHeader(cell: string): string {
  return normalizeMatchText(cell)
    .replace(/[_-]+/g, ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function detectColumns(headers: readonly string[]): ColumnMap {
  const findIdx = (aliases: readonly string[]): number => {
    for (let i = 0; i < headers.length; i++) {
      const h = normalizeHeader(headers[i] ?? '');
      if (aliases.includes(h)) return i;
    }
    return -1;
  };

  return {
    bookingDate: findIdx([
      'data',
      'data tranzactie',
      'data tranzactiei',
      'data inregistrare',
      'data contabila',
      'data operatiune',
      'data valuta',
      'booking date',
      'bookingdate',
      'date',
      'transaction date'
    ]),
    amount: findIdx(['suma', 'valoare', 'amount', 'suma tranzactie', 'suma ron', 'valoare ron']),
    debit: findIdx(['debit', 'iesiri', 'suma debit', 'cheltuieli', 'plati']),
    credit: findIdx(['credit', 'intrari', 'suma credit', 'incasari']),
    currency: findIdx(['moneda', 'valuta', 'currency']),
    direction: findIdx(['tip', 'sens', 'directie', 'direction', 'type']),
    counterpartyName: findIdx([
      'partener',
      'beneficiar',
      'ordonator',
      'contraparte',
      'nume partener',
      'nume beneficiar',
      'counterparty',
      'counterparty name',
      'beneficiary',
      'name'
    ]),
    counterpartyIban: findIdx([
      'iban',
      'iban partener',
      'iban beneficiar',
      'cont partener',
      'cont beneficiar',
      'counterparty iban',
      'beneficiary iban'
    ]),
    paymentReference: findIdx([
      'referinta',
      'detalii',
      'detalii plata',
      'explicatie',
      'descriere',
      'payment reference',
      'reference',
      'details',
      'description'
    ]),
    bankOrderId: findIdx([
      'nr ordin',
      'numar ordin',
      'ordin',
      'id tranzactie',
      'id ordin',
      'cod tranzactie',
      'bank order id',
      'order id',
      'transaction id',
      'ref banca'
    ])
  };
}

function parseDirectionToken(raw: string): 'debit' | 'credit' | null {
  const norm = normalizeMatchText(raw);
  if (!norm) return null;
  if (['d', 'dr', 'debit', 'iesire', 'plata', 'out'].includes(norm)) return 'debit';
  if (['c', 'cr', 'credit', 'intrare', 'incasare', 'in'].includes(norm)) return 'credit';
  return null;
}

export function parseStatementCsvContent(
  content: string,
  _sourceFileName: string
): { delimiter: ',' | ';'; rows: ParsedStatementRow[]; parseErrors: string[] } {
  const delimiter = detectCsvDelimiter(content);
  const matrix = parseRfc4180Csv(content, delimiter);
  const parseErrors: string[] = [];
  const rows: ParsedStatementRow[] = [];

  if (matrix.length === 0) {
    parseErrors.push('Fișierul CSV este gol.');
    return { delimiter, rows, parseErrors };
  }

  const headerRow = matrix[0] ?? [];
  const cols = detectColumns(headerRow);

  if (cols.bookingDate === -1) {
    parseErrors.push('Lipsește coloana de dată (ex.: "Data", "Data tranzacției", "bookingDate").');
  }
  if (cols.amount === -1 && cols.debit === -1 && cols.credit === -1) {
    parseErrors.push('Lipsește coloana de sumă (ex.: "Suma"/"Amount" sau coloane separate "Debit"/"Credit").');
  }
  if (parseErrors.length > 0) {
    return { delimiter, rows, parseErrors };
  }

  for (let i = 1; i < matrix.length; i++) {
    const line = matrix[i] ?? [];
    const rowIndex = i;
    const cell = (idx: number): string => (idx >= 0 ? (line[idx] ?? '').trim() : '');

    const rawDate = cell(cols.bookingDate);
    const bookingDate = parseCsvDateToIso(rawDate);
    if (!bookingDate) {
      parseErrors.push(`Rândul ${rowIndex}: dată invalidă "${rawDate}".`);
      continue;
    }

    let signedBani: bigint | null = null;
    let direction: 'debit' | 'credit' | null = null;

    if (cols.debit !== -1 || cols.credit !== -1) {
      const rawDebit = cell(cols.debit);
      const rawCredit = cell(cols.credit);
      const debitVal = rawDebit ? parseCsvAmountToBani(rawDebit) : 0n;
      const creditVal = rawCredit ? parseCsvAmountToBani(rawCredit) : 0n;

      if (rawDebit && debitVal === null) {
        parseErrors.push(`Rândul ${rowIndex}: sumă debit invalidă "${rawDebit}".`);
        continue;
      }
      if (rawCredit && creditVal === null) {
        parseErrors.push(`Rândul ${rowIndex}: sumă credit invalidă "${rawCredit}".`);
        continue;
      }

      const dAbs = debitVal !== null ? (debitVal < 0n ? -debitVal : debitVal) : 0n;
      const cAbs = creditVal !== null ? (creditVal < 0n ? -creditVal : creditVal) : 0n;

      if (dAbs > 0n && cAbs > 0n) {
        parseErrors.push(`Rândul ${rowIndex}: ambele coloane Debit și Credit au valori nenule.`);
        continue;
      }
      if (dAbs > 0n) {
        signedBani = dAbs;
        direction = 'debit';
      } else if (cAbs > 0n) {
        signedBani = cAbs;
        direction = 'credit';
      }
    }

    if (signedBani === null && cols.amount !== -1) {
      const rawAmount = cell(cols.amount);
      const parsed = parseCsvAmountToBani(rawAmount);
      if (parsed === null || parsed === 0n) {
        parseErrors.push(`Rândul ${rowIndex}: sumă invalidă "${rawAmount}".`);
        continue;
      }
      signedBani = parsed < 0n ? -parsed : parsed;
      direction = parsed < 0n ? 'debit' : 'credit';
    }

    const explicitDir = cols.direction !== -1 ? parseDirectionToken(cell(cols.direction)) : null;
    if (explicitDir) {
      direction = explicitDir;
    }

    if (signedBani === null || signedBani <= 0n || !direction) {
      parseErrors.push(`Rândul ${rowIndex}: nu s-a putut determina suma tranzacției.`);
      continue;
    }

    const rawCurrency = cell(cols.currency).toUpperCase();
    const currency = rawCurrency === 'LEI' ? 'RON' : rawCurrency || 'RON';
    const counterpartyName = cell(cols.counterpartyName);
    const counterpartyIban = normalizeIban(cell(cols.counterpartyIban));
    const paymentReference = cell(cols.paymentReference);
    const rawOrderId = cell(cols.bankOrderId);
    const bankOrderId = rawOrderId ? rawOrderId : null;
    const amountBani = baniToString(signedBani);

    const fingerprint = computeStatementRowFingerprint({
      bookingDate,
      amountBani,
      currency,
      direction,
      counterpartyIban,
      paymentReference,
      bankOrderId
    });

    rows.push({
      rowIndex,
      fingerprint,
      bookingDate,
      amountBani,
      currency,
      direction,
      counterpartyName,
      counterpartyIban,
      paymentReference,
      bankOrderId
    });
  }

  return { delimiter, rows, parseErrors };
}

export function isRowIbanCompatible(rowIban: string, targetIban: string): boolean {
  if (!rowIban) return true;
  if (!targetIban) return true;
  return normalizeIban(rowIban) === normalizeIban(targetIban);
}

/**
 * Builds O(1) lookup buckets keyed by exact integer `amountBani` string ONCE per preview.
 * - Transfers bucket includes ONLY non-locking RON transfers whose invoice is NOT hidden
 *   (active & uncertain transfers for visible invoices are kept for safety).
 * - Invoices bucket includes ONLY non-hidden positive RON (or blank currency) invoices.
 */
export function buildStatementMatchIndex(
  transfers: readonly PaymentTransfer[],
  invoices: readonly InvoiceRecord[],
  hiddenInvoiceKeys?: readonly string[] | ReadonlySet<string>
): StatementMatchIndex {
  const hiddenSet = new Set<string>(hiddenInvoiceKeys);
  for (const inv of invoices) {
    if (inv.isHidden) {
      hiddenSet.add(inv.id);
    }
  }

  const transfersByAmountBani = new Map<string, IndexedTransfer[]>();
  for (const t of transfers) {
    if (isNonLockingStatus(t.status)) continue;
    if (t.currency !== 'RON') continue;
    const invoiceRecordId = `${t.portalAccountId}:${t.consumptionId}:${t.invoiceId}`;
    if (hiddenSet.has(invoiceRecordId)) continue;
    let absKey: string;
    try {
      const val = stringToBani(t.amountBani);
      if (val <= 0n) continue;
      absKey = baniToString(val);
    } catch {
      continue;
    }

    const indexed: IndexedTransfer = {
      id: t.id,
      amountBani: absKey,
      normDestIban: normalizeIban(t.destinationIban),
      upperOrderId: t.bankOrderId ? t.bankOrderId.trim().toUpperCase() : null,
      paymentReference: t.paymentReference,
      invoiceNumber: t.invoiceNumber,
      invoiceRecordId
    };

    const bucket = transfersByAmountBani.get(absKey);
    if (bucket) bucket.push(indexed);
    else transfersByAmountBani.set(absKey, [indexed]);
  }

  const invoicesByAmountBani = new Map<string, IndexedInvoice[]>();
  for (const inv of invoices) {
    if (inv.isHidden || hiddenSet.has(inv.id)) continue;
    if (inv.currencyId && inv.currencyId.toUpperCase() !== 'RON') continue;
    let absKey: string;
    try {
      const val = stringToBani(inv.sumaBani);
      if (val <= 0n) continue;
      absKey = baniToString(val);
    } catch {
      continue;
    }

    const indexed: IndexedInvoice = {
      id: inv.id,
      sumaBani: absKey,
      normDestIban: normalizeIban(inv.destinationIban),
      referintaConferinta: inv.referintaConferinta,
      isDummyRef: !inv.referintaConferinta.trim() || isDummyConferenceRef(inv.referintaConferinta),
      invoiceNumber: inv.invoiceNumber
    };

    const bucket = invoicesByAmountBani.get(absKey);
    if (bucket) bucket.push(indexed);
    else invoicesByAmountBani.set(absKey, [indexed]);
  }

  return { transfersByAmountBani, invoicesByAmountBani };
}

export function matchStatementRowWithIndex(
  row: ParsedStatementRow,
  index: StatementMatchIndex
): StatementRowMatchResult {
  const warnings: string[] = [];

  if (row.currency !== 'RON') {
    warnings.push(`Monedă nesuportată pentru potrivire automată (${row.currency}).`);
    return {
      confidence: 'unmatched',
      proposedTransferId: null,
      proposedInvoiceRecordId: null,
      proposedInvoiceNumber: null,
      candidateTransferIds: [],
      warnings
    };
  }

  if (row.direction !== 'debit') {
    return {
      confidence: 'unmatched',
      proposedTransferId: null,
      proposedInvoiceRecordId: null,
      proposedInvoiceNumber: null,
      candidateTransferIds: [],
      warnings
    };
  }

  const refText = `${row.paymentReference} ${row.counterpartyName} ${row.bankOrderId ?? ''}`;
  const rowOrderUpper = row.bankOrderId ? row.bankOrderId.trim().toUpperCase() : null;

  const transferBucket = index.transfersByAmountBani.get(row.amountBani) ?? [];
  const transferMatches: IndexedTransfer[] = [];
  for (const t of transferBucket) {
    if (row.counterpartyIban && t.normDestIban && row.counterpartyIban !== t.normDestIban) {
      continue;
    }
    const orderMatch = Boolean(rowOrderUpper && t.upperOrderId && rowOrderUpper === t.upperOrderId);
    const refMatch = Boolean(
      t.paymentReference && hasExactBoundedReference(refText, t.paymentReference)
    );
    const invNumMatch = Boolean(
      t.invoiceNumber && hasExactBoundedReference(refText, t.invoiceNumber)
    );

    if (orderMatch || refMatch || invNumMatch) {
      transferMatches.push(t);
    }
  }

  if (transferMatches.length === 1) {
    const match = transferMatches[0]!;
    return {
      confidence: 'exact',
      proposedTransferId: match.id,
      proposedInvoiceRecordId: match.invoiceRecordId,
      proposedInvoiceNumber: match.invoiceNumber,
      candidateTransferIds: [match.id],
      warnings
    };
  }

  if (transferMatches.length > 1) {
    return {
      confidence: 'ambiguous',
      proposedTransferId: null,
      proposedInvoiceRecordId: null,
      proposedInvoiceNumber: null,
      candidateTransferIds: transferMatches.map((m) => m.id),
      warnings: ['Mai multe transferuri locale se potrivesc cu acest rând.']
    };
  }

  const invoiceBucket = index.invoicesByAmountBani.get(row.amountBani) ?? [];
  const invoiceMatches: IndexedInvoice[] = [];
  for (const inv of invoiceBucket) {
    if (row.counterpartyIban && inv.normDestIban && row.counterpartyIban !== inv.normDestIban) {
      continue;
    }
    const refOk = !inv.isDummyRef && hasExactBoundedReference(refText, inv.referintaConferinta);
    const numOk = Boolean(inv.invoiceNumber && hasExactBoundedReference(refText, inv.invoiceNumber));
    if (refOk || numOk) {
      invoiceMatches.push(inv);
    }
  }

  if (invoiceMatches.length === 1) {
    const inv = invoiceMatches[0]!;
    return {
      confidence: 'exact',
      proposedTransferId: null,
      proposedInvoiceRecordId: inv.id,
      proposedInvoiceNumber: inv.invoiceNumber,
      candidateTransferIds: [],
      warnings
    };
  }

  if (invoiceMatches.length > 1) {
    return {
      confidence: 'ambiguous',
      proposedTransferId: null,
      proposedInvoiceRecordId: null,
      proposedInvoiceNumber: null,
      candidateTransferIds: [],
      warnings: ['Mai multe facturi se potrivesc cu acest rând.']
    };
  }

  return {
    confidence: 'unmatched',
    proposedTransferId: null,
    proposedInvoiceRecordId: null,
    proposedInvoiceNumber: null,
    candidateTransferIds: [],
    warnings
  };
}

export function buildDuplicatePreviewRow(row: ParsedStatementRow): StatementCsvPreviewRow {
  return {
    rowIndex: row.rowIndex,
    fingerprint: row.fingerprint,
    bookingDate: row.bookingDate,
    amountBani: row.amountBani,
    currency: row.currency,
    direction: row.direction,
    counterpartyName: row.counterpartyName,
    counterpartyIban: row.counterpartyIban,
    paymentReference: row.paymentReference,
    bankOrderId: row.bankOrderId,
    isDuplicate: true,
    proposedTransferId: null,
    proposedInvoiceRecordId: null,
    proposedInvoiceNumber: null,
    candidateTransferIds: [],
    matchConfidence: 'duplicate',
    warnings: ['Rând duplicat (deja importat sau repetat în fișier).']
  };
}

export function buildMatchedPreviewRow(
  row: ParsedStatementRow,
  match: StatementRowMatchResult
): StatementCsvPreviewRow {
  return {
    rowIndex: row.rowIndex,
    fingerprint: row.fingerprint,
    bookingDate: row.bookingDate,
    amountBani: row.amountBani,
    currency: row.currency,
    direction: row.direction,
    counterpartyName: row.counterpartyName,
    counterpartyIban: row.counterpartyIban,
    paymentReference: row.paymentReference,
    bankOrderId: row.bankOrderId,
    isDuplicate: false,
    proposedTransferId: match.proposedTransferId,
    proposedInvoiceRecordId: match.proposedInvoiceRecordId,
    proposedInvoiceNumber: match.proposedInvoiceNumber,
    candidateTransferIds: match.candidateTransferIds,
    matchConfidence: match.confidence,
    warnings: match.warnings
  };
}

/**
 * Single source of truth for previewing a CSV statement from raw UTF-8 text.
 * Used by sync `previewStatementCsv`, off-thread `statement-worker.ts`, and async fallback.
 */
export function matchStatementPreviewFromContent(
  input: MatchStatementPreviewInput
): StatementCsvImportPreview {
  const byteLength = Buffer.byteLength(input.content, 'utf8');
  if (byteLength > MAX_STATEMENT_CSV_BYTES) {
    return {
      sourceFileName: input.sourceFileName,
      delimiter: ',',
      rows: [],
      totalRows: 0,
      duplicateCount: 0,
      exactCount: 0,
      ambiguousCount: 0,
      unmatchedCount: 0,
      parseErrors: [
        `Fișierul CSV depășește limita de 10 MB (${(byteLength / 1_048_576).toFixed(2)} MB).`
      ]
    };
  }

  input.onProgress?.({
    phase: 'parsing',
    processedRows: 0,
    totalRows: 0,
    percent: 10,
    messageRo: 'Se analizează rândurile din fișierul CSV...'
  });

  const parsed = parseStatementCsvContent(input.content, input.sourceFileName);
  const totalRows = parsed.rows.length;
  const existingFingerprints = new Set(input.existingFingerprints);
  const seenInFile = new Set<string>();
  const index = buildStatementMatchIndex(input.transfers, input.invoices, input.hiddenInvoiceKeys);

  let duplicateCount = 0;
  let exactCount = 0;
  let ambiguousCount = 0;
  let unmatchedCount = 0;
  const rows: StatementCsvPreviewRow[] = new Array(totalRows);

  for (let i = 0; i < totalRows; i++) {
    const row = parsed.rows[i]!;
    const isDuplicate =
      existingFingerprints.has(row.fingerprint) || seenInFile.has(row.fingerprint);
    seenInFile.add(row.fingerprint);

    if (isDuplicate) {
      duplicateCount++;
      rows[i] = buildDuplicatePreviewRow(row);
    } else {
      const match = matchStatementRowWithIndex(row, index);
      if (match.confidence === 'exact') exactCount++;
      else if (match.confidence === 'ambiguous') ambiguousCount++;
      else unmatchedCount++;
      rows[i] = buildMatchedPreviewRow(row, match);
    }

    const processed = i + 1;
    if (
      input.onProgress &&
      (processed % STATEMENT_PROGRESS_BATCH_SIZE === 0 || processed === totalRows)
    ) {
      const percent = totalRows > 0 ? Math.min(99, 15 + Math.round((processed / totalRows) * 80)) : 95;
      input.onProgress({
        phase: 'matching',
        processedRows: processed,
        totalRows,
        percent,
        messageRo: `Se verifică rândurile (${processed}/${totalRows})...`
      });
    }
  }

  input.onProgress?.({
    phase: 'done',
    processedRows: totalRows,
    totalRows,
    percent: 100,
    messageRo: `Analiză finalizată (${totalRows} rânduri).`
  });

  return {
    sourceFileName: input.sourceFileName,
    delimiter: parsed.delimiter,
    rows,
    totalRows,
    duplicateCount,
    exactCount,
    ambiguousCount,
    unmatchedCount,
    parseErrors: parsed.parseErrors
  };
}
