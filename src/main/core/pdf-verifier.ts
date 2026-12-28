/**
 * Deterministic payment-proof PDF verifier using `unpdf` (NO legacy `pdf-parse`!)
 * plus independent offline local OCR (`LocalTesseractOcrEngine`) for raster PDFs.
 *
 * Security & privacy invariants:
 * - File size <= 4 MB (`4_194_304` bytes — exact `muntenia.e-utilitati.ro` upload limit).
 * - `%PDF-` header, `%%EOF` trailer, valid pdf.js structure, `numPages >= 1`, SHA-256.
 * - Complete native text layer verified deterministically with ZERO OCR overhead.
 * - Raster or incomplete-text PDFs verified via real offline local OCR (2x bilinear
 *   upscale + lossless PNG + local `ron+eng` `4.0.0_best_int`, zero network, zero cloud,
 *   zero character guessing `O↔0`/`I↔1`/`S↔5`).
 * - Pixel contrast is used ONLY to reject blank/corrupt images — NEVER as proof of identity.
 * - Never leaks raw OCR text, IBANs, names, amounts, or printed references in logs/errors.
 * - Contradictions block upload (`outcome: 'contradiction'`).
 * - Missing essential fields, low OCR confidence, unavailable OCR, timeout, or runtime errors
 *   require manual review (`outcome: 'manual_review_required'`) with unread fields kept `null`.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { extname } from 'node:path';
import { extractText, getDocumentProxy } from 'unpdf';
import { normalizeIban } from '../../shared/iban';
import { baniToDecimalDot, formatRon, stringToBani } from '../../shared/money';
import type { ManualPdfInspection } from '../../shared/types';
import type {
  IPdfVerifier,
  PdfVerificationSource,
  PdfVerifyExpectation,
  PdfVerifyOutcome,
  PdfVerifyResult
} from '../interfaces';
import {
  LocalTesseractOcrEngine,
  cropRgbFromPdfImage,
  encodePdfImageToPng,
  upscalePdfImageBilinear2x,
  type IPdfOcrEngine,
  type PdfDecodedImageInput
} from './local-ocr';
import {
  classifyDetailedBankStatus,
  extractBankPrintedReference,
  extractCurrencyAmounts,
  extractSettlementDateIso,
  hasExactBoundedReference,
  hasExactDebitRonAmount,
  hasOutOfWindowOperationDate,
  normalizeMatchText,
  stripDiacritics
} from './transaction-matcher';

export const MAX_PORTAL_UPLOAD_BYTES = 4_194_304; // 4 MB exact limit on e-utilitati
export const MIN_OFFICIAL_BCR_PDF_BYTES = 10_000; // Official BCR server PDF (%PDF-1.6) is ~240-267 KB
export const TARGET_IMAGE_MAX_BYTES = 3_500_000; // 3.5 MB safe ceiling after downscale
export const DEFAULT_MIN_OCR_CONFIDENCE = 60;
export const DEFAULT_OCR_TIMEOUT_MS = 30_000;

// pdf.js OPS constants for image drawing operations (used as /ObjStm fallback)
const PDFJS_IMAGE_OPS: ReadonlySet<number> = new Set([82, 83, 85, 86, 87, 88]);

const DR_ORDER_TOKEN_RE = /(?<![A-Za-z0-9])DR(?=[A-Za-z0-9-]*\d)[A-Za-z0-9-]{6,}(?![A-Za-z0-9])/gi;
const FULL_RO_IBAN_RE = /RO\d{2}[A-Z]{4}[A-Z0-9]{16}/gi;
const HOLD_RETURN_STORNO_RE =
  /\b(?:blocat[a]?|neautorizat[a]?|suspendat[a]?|returnat[a]?|stornat[a]?|revocat[a]?|retinut[a]?|in\s+analiza|in\s+asteptarea\s+autorizarii)\b/i;
const DIRECT_STATUS_KEYWORD_RE =
  /\b(?:respins[a]?|anulat[a]?|esuat[a]?|refuzat[a]?|neexecutat[a]?|neconfirmat[a]?|neprocesat[a]?|in\s+curs\s+de|in\s+asteptare|nu\s+a\s+fost|nu\s+este|nu\s+s-a|va\s+fi|urmeaza\s+sa|indisponibil[a]?|necunoscut[a]?|nedeterminat[a]?|fonduri\s+insuficiente|limita\s+depasita|expirat[a]?|blocat[a]?|neautorizat[a]?|suspendat[a]?|returnat[a]?|stornat[a]?|revocat[a]?|retinut[a]?|in\s+analiza)\b/i;
const ADVISORY_CLAUSE_RE =
  /\b(?:daca\s+observi|daca\s+sesizati|in\s+caz\s+de|contacteaza\s+banca|contactati\s+banca|acest\s+document\s+este\s+valabil|fara\s+semnatura|nu\s+necesita\s+semnatura)\b/i;

const IBAN_IN_ROLE_SEGMENT_RE = /(?<![A-Z0-9])RO\d{2}(?:[ -]?[A-Z0-9]){20}(?![A-Z0-9])/gi;
const IBAN_ROLE_MARKER_RE =
  /(?<![A-Za-z0-9])(titular|de\s+la|platitor|partener|beneficiar|catre|destinatar)(?![A-Za-z0-9])/gi;
const ROLE_SEGMENT_STOP_RE =
  /(?<![A-Za-z0-9])(?:detalii|referinta|suma|valoare|total|comision|data\s+|ordin|status|stare|info\b)(?![A-Za-z0-9])/i;

const FIELD_LABEL_RO: Readonly<Record<string, string>> = {
  status: 'starea plății',
  amount: 'suma/moneda/sensul debit',
  destinationIban: 'IBAN-ul beneficiarului',
  sourceIban: 'IBAN-ul plătitorului',
  beneficiaryName: 'numele beneficiarului',
  sourceHolderName: 'numele titularului',
  invoiceNumber: 'numărul integral al facturii',
  paymentReference: 'referința plății',
  locationCode: 'codul locației',
  bankPrintedReference: 'referința bancară tipărită',
  settlementDate: 'data decontării'
};

/**
 * Checks whether a PDF buffer carries the standard `%%EOF` trailer marker within
 * the trailing 1024 bytes (per PDF 1.7 §7.5.5), catching truncated/unflushed downloads.
 */
export function hasPdfEofMarker(buf: Buffer): boolean {
  if (buf.byteLength < 10) return false;
  const tailStart = Math.max(0, buf.byteLength - 1024);
  const tail = buf.subarray(tailStart).toString('latin1');
  return tail.includes('%%EOF');
}

export type PdfTextExtractor = (data: Uint8Array) => Promise<string>;

export interface ImageDownscaler {
  downscaleToMaxBytes(filePath: string, maxBytes: number): {
    outputPath: string;
    sizeBytes: number;
    previewDataUrl: string | null;
    wasDownscaled: boolean;
  };
}

export interface PdfVerifierOptions {
  extractTextFn?: PdfTextExtractor;
  imageDownscaler?: ImageDownscaler;
  /** Custom OCR engine; pass `null` to disable OCR explicitly (forces `PDF_OCR_UNAVAILABLE`). */
  ocrEngine?: IPdfOcrEngine | null;
  /** Explicit local directory with `ron.traineddata.gz` & `eng.traineddata.gz`. */
  ocrLangPath?: string;
  /** Hard timeout per OCR page call in ms (default: 30_000). */
  ocrTimeoutMs?: number;
  /** Minimum average Tesseract confidence (0-100) to allow auto-acceptance (default: 60). */
  minOcrConfidence?: number;
}

function collapseWs(input: string): string {
  return input.replace(/\s+/g, ' ').trim();
}

function stripAllWsUpper(input: string): string {
  return input.replace(/[\s-]+/g, '').toUpperCase();
}

function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripBoundedPaymentReference(text: string, paymentReference?: string): string {
  const ref = paymentReference?.trim();
  if (!ref || ref.length < 3) return text;
  const re = new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(ref)}(?![A-Za-z0-9])`, 'gi');
  return text.replace(re, ' ');
}

/**
 * Splits normalized PDF text into non-advisory status clauses after removing
 * an optional exact `paymentReference` so benign bank disclaimers or invoice
 * words inside a reference never trigger false status rejections.
 */
function extractNonAdvisoryPdfClauses(text: string, paymentReference?: string): string[] {
  const withoutRef = stripBoundedPaymentReference(text, paymentReference);
  const rawClauses = withoutRef.split(/[.!?;]+/);
  const kept: string[] = [];
  for (const raw of rawClauses) {
    const norm = normalizeMatchText(raw);
    if (!norm) continue;
    if (ADVISORY_CLAUSE_RE.test(norm) && !DIRECT_STATUS_KEYWORD_RE.test(norm)) {
      continue;
    }
    kept.push(norm);
  }
  return kept;
}

function getPageObjWithTimeout(
  objs: { get?: (name: string, cb?: (val: unknown) => void) => unknown } | undefined,
  name: string,
  timeoutMs = 1500
): Promise<PdfDecodedImageInput | null> {
  const getter = objs?.get;
  if (!objs || typeof getter !== 'function') return Promise.resolve(null);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val: PdfDecodedImageInput | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    try {
      const maybeVal = getter.call(objs, name, (cbVal: unknown) => {
        finish(cbVal && typeof cbVal === 'object' ? (cbVal as PdfDecodedImageInput) : null);
      });
      if (maybeVal && typeof maybeVal === 'object' && 'data' in maybeVal) {
        finish(maybeVal as PdfDecodedImageInput);
      }
    } catch {
      finish(null);
    }
  });
}

function hasNonBlankInkContrast(img: PdfDecodedImageInput, minDim: number): boolean {
  const width = typeof img.width === 'number' ? img.width : 0;
  const height = typeof img.height === 'number' ? img.height : 0;
  const data = img.data;
  if (width < minDim || height < minDim || !data || data.length === 0) return false;

  const isRgba = img.kind === 3 && data.length === width * height * 4;
  const totalBytes = data.length;
  const maxSamples = 20_000;
  const step = isRgba
    ? Math.max(4, Math.floor(totalBytes / maxSamples / 4) * 4)
    : Math.max(1, Math.floor(totalBytes / maxSamples));

  let min = 255;
  let max = 0;
  let sampleCount = 0;
  let darkCount = 0;
  const buckets = new Uint32Array(16);

  const recordVal = (raw: number): void => {
    const v = raw < 0 ? 0 : raw > 255 ? 255 : raw;
    if (v < min) min = v;
    if (v > max) max = v;
    if (v < 200) darkCount++;
    buckets[v >> 4] = (buckets[v >> 4] ?? 0) + 1;
    sampleCount++;
  };

  if (isRgba) {
    for (let i = 0; i + 2 < totalBytes; i += step) {
      recordVal(data[i]!);
      recordVal(data[i + 1]!);
      recordVal(data[i + 2]!);
    }
  } else {
    for (let i = 0; i < totalBytes; i += step) {
      recordVal(data[i]!);
    }
  }

  if (sampleCount === 0 || max - min < 32) return false;

  let domBucket = 15;
  let domCount = 0;
  for (let b = 0; b < 16; b++) {
    const c = buckets[b] ?? 0;
    if (c > domCount) {
      domCount = c;
      domBucket = b;
    }
  }
  const domCenter = domBucket * 16 + 8;

  let nonDomCount = 0;
  if (isRgba) {
    for (let i = 0; i + 2 < totalBytes; i += step) {
      if (Math.abs(data[i]! - domCenter) >= 32) nonDomCount++;
      if (Math.abs(data[i + 1]! - domCenter) >= 32) nonDomCount++;
      if (Math.abs(data[i + 2]! - domCenter) >= 32) nonDomCount++;
    }
  } else {
    for (let i = 0; i < totalBytes; i += step) {
      if (Math.abs(data[i]! - domCenter) >= 32) nonDomCount++;
    }
  }

  const inkRatio = Math.max(nonDomCount / sampleCount, darkCount / sampleCount);
  return inkRatio >= 0.002;
}

/**
 * Extracts decoded raster images with non-blank ink contrast from the first `maxPages` pages,
 * sorted largest area first. Pixel contrast is strictly for locating candidate receipt images
 * and rejecting blank PDFs — NEVER as proof of transaction identity.
 */
async function extractDecodedReceiptImages(
  pdfProxy: unknown,
  minDim = 200,
  maxPages = 3,
  maxImages = 4
): Promise<{ images: PdfDecodedImageInput[]; sawDecodedImageObject: boolean }> {
  const images: Array<{ img: PdfDecodedImageInput; area: number }> = [];
  let sawDecodedImageObject = false;

  const pageProvider = pdfProxy as
    | {
        numPages?: number;
        getPage?: (pageNum: number) => Promise<{
          getOperatorList?: () => Promise<{ fnArray?: number[]; argsArray?: unknown[][] }>;
          objs?: { get?: (name: string, cb?: (val: unknown) => void) => unknown };
          commonObjs?: { get?: (name: string, cb?: (val: unknown) => void) => unknown };
        }>;
      }
    | null
    | undefined;

  if (!pageProvider || typeof pageProvider.getPage !== 'function') {
    return { images: [], sawDecodedImageObject: false };
  }

  const totalPages =
    typeof pageProvider.numPages === 'number' && pageProvider.numPages > 0
      ? Math.min(pageProvider.numPages, maxPages)
      : 1;

  for (let pageNum = 1; pageNum <= totalPages; pageNum++) {
    try {
      const page = await pageProvider.getPage(pageNum);
      if (!page || typeof page.getOperatorList !== 'function') continue;
      const opList = await page.getOperatorList();
      const fnArray = opList?.fnArray ?? [];
      const argsArray = opList?.argsArray ?? [];
      for (let i = 0; i < fnArray.length; i++) {
        const op = fnArray[i]!;
        if (!PDFJS_IMAGE_OPS.has(op)) continue;
        const arg0 = argsArray[i]?.[0];
        let img: PdfDecodedImageInput | null = null;
        if (typeof arg0 === 'string') {
          img =
            (await getPageObjWithTimeout(page.objs, arg0)) ??
            (await getPageObjWithTimeout(page.commonObjs, arg0));
        } else if (arg0 && typeof arg0 === 'object' && 'data' in arg0) {
          img = arg0 as PdfDecodedImageInput;
        }
        if (img && img.data && img.data.length > 0) {
          sawDecodedImageObject = true;
          if (hasNonBlankInkContrast(img, minDim)) {
            const area = (img.width ?? 0) * (img.height ?? 0);
            images.push({ img, area });
          }
        }
      }
    } catch {
      // Continue checking remaining pages
    }
  }

  images.sort((a, b) => b.area - a.area);
  return {
    images: images.slice(0, maxImages).map((x) => x.img),
    sawDecodedImageObject
  };
}

/**
 * Checks whether a PDF actually contains an embedded raster receipt image
 * with real visual ink contrast (`width >= minDim`, `height >= minDim`,
 * `max - min >= 32`, and `inkRatio >= 0.002`).
 * Exported for structural blank-image rejection checks; NEVER proves transaction identity.
 */
export async function hasEmbeddedRasterReceiptImage(
  rawBuf: Buffer,
  pdfProxy?: unknown,
  minDim = 200
): Promise<boolean> {
  const { images, sawDecodedImageObject } = await extractDecodedReceiptImages(
    pdfProxy,
    minDim,
    1,
    1
  );
  if (images.length > 0) return true;
  if (sawDecodedImageObject) return false;

  const rawLatin1 = rawBuf.toString('latin1');
  const dictMatches = rawLatin1.match(/<<[\s\S]*?>>/g) ?? [];
  for (const dict of dictMatches) {
    if (!/\/Subtype\s*\/Image\b/.test(dict)) continue;
    const widthMatch = /\/Width\s+(\d+)/.exec(dict);
    const heightMatch = /\/Height\s+(\d+)/.exec(dict);
    const width = widthMatch ? Number.parseInt(widthMatch[1]!, 10) : 0;
    const height = heightMatch ? Number.parseInt(heightMatch[1]!, 10) : 0;
    if (width >= minDim && height >= minDim) {
      return true;
    }
  }

  return false;
}

function foldRoAccentsKeepLen(input: string): string {
  return input
    .replace(/[ăâ]/g, 'a')
    .replace(/[ĂÂ]/g, 'A')
    .replace(/î/g, 'i')
    .replace(/Î/g, 'I')
    .replace(/[șş]/g, 's')
    .replace(/[ȘŞ]/g, 'S')
    .replace(/[țţ]/g, 't')
    .replace(/[ȚŢ]/g, 'T');
}

interface RoleSegments {
  payerIbans: string[];
  payeeIbans: string[];
  payerText: string;
  payeeText: string;
  headerText: string;
}

function parseRoleSegments(rawText: string, paymentReference?: string): RoleSegments {
  const scrubbed = foldRoAccentsKeepLen(
    stripBoundedPaymentReference(rawText, paymentReference)
  );
  const markers: Array<{ role: 'payer' | 'payee'; index: number; end: number }> = [];
  IBAN_ROLE_MARKER_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = IBAN_ROLE_MARKER_RE.exec(scrubbed)) !== null) {
    const kw = (m[1] ?? '').toLowerCase().replace(/\s+/g, ' ');
    const role: 'payer' | 'payee' =
      kw === 'titular' || kw === 'de la' || kw === 'platitor' ? 'payer' : 'payee';
    markers.push({ role, index: m.index, end: m.index + m[0].length });
  }

  if (markers.length === 0) {
    return {
      payerIbans: [],
      payeeIbans: [],
      payerText: '',
      payeeText: '',
      headerText: ''
    };
  }

  const payerIbans: string[] = [];
  const payeeIbans: string[] = [];
  const payerChunks: string[] = [];
  const payeeChunks: string[] = [];
  const headerText = scrubbed.slice(0, markers[0]!.index);

  for (let i = 0; i < markers.length; i++) {
    const cur = markers[i]!;
    const nextIdx = i + 1 < markers.length ? markers[i + 1]!.index : scrubbed.length;
    let slice = scrubbed.slice(cur.end, nextIdx);
    const stopMatch = ROLE_SEGMENT_STOP_RE.exec(slice);
    if (stopMatch) {
      slice = slice.slice(0, stopMatch.index);
    }
    const found = slice.match(IBAN_IN_ROLE_SEGMENT_RE) ?? [];
    for (const rawIban of found) {
      const norm = normalizeIban(rawIban);
      if (cur.role === 'payer') payerIbans.push(norm);
      else payeeIbans.push(norm);
    }
    if (cur.role === 'payer') payerChunks.push(slice);
    else payeeChunks.push(slice);
  }

  return {
    payerIbans,
    payeeIbans,
    payerText: payerChunks.join(' \n '),
    payeeText: payeeChunks.join(' \n '),
    headerText
  };
}

function checkIbanRoles(
  rawText: string,
  expected: PdfVerifyExpectation
): {
  matchesIbanRoles: boolean | null;
  contradiction: string | null;
  payerIbans: string[];
  payeeIbans: string[];
} {
  const dest = normalizeIban(expected.destinationIban);
  const src = expected.sourceIban ? normalizeIban(expected.sourceIban) : '';
  const segs = parseRoleSegments(rawText, expected.paymentReference);

  if (segs.payerIbans.length > 0 || segs.payeeIbans.length > 0) {
    if (dest && src && src !== dest) {
      if (segs.payerIbans.includes(dest)) {
        return {
          matchesIbanRoles: false,
          contradiction:
            'IBAN-urile plătitorului și beneficiarului par inversate în PDF (IBAN-ul beneficiarului apare la plătitor).',
          payerIbans: segs.payerIbans,
          payeeIbans: segs.payeeIbans
        };
      }
      if (segs.payeeIbans.includes(src)) {
        return {
          matchesIbanRoles: false,
          contradiction:
            'IBAN-urile plătitorului și beneficiarului par inversate în PDF (contul sursă apare la beneficiar).',
          payerIbans: segs.payerIbans,
          payeeIbans: segs.payeeIbans
        };
      }
    }
    if (segs.payerIbans.length > 0 && src && !segs.payerIbans.includes(src)) {
      return {
        matchesIbanRoles: false,
        contradiction: 'IBAN-ul plătitorului din PDF nu corespunde contului sursă selectat.',
        payerIbans: segs.payerIbans,
        payeeIbans: segs.payeeIbans
      };
    }
    if (segs.payeeIbans.length > 0 && dest && !segs.payeeIbans.includes(dest)) {
      return {
        matchesIbanRoles: false,
        contradiction: 'IBAN-ul beneficiarului din PDF nu corespunde cu cel așteptat.',
        payerIbans: segs.payerIbans,
        payeeIbans: segs.payeeIbans
      };
    }
    const bothChecked =
      segs.payeeIbans.length > 0 &&
      Boolean(dest) &&
      (!src || segs.payerIbans.length > 0);
    return {
      matchesIbanRoles: bothChecked ? true : null,
      contradiction: null,
      payerIbans: segs.payerIbans,
      payeeIbans: segs.payeeIbans
    };
  }

  return {
    matchesIbanRoles: null,
    contradiction: null,
    payerIbans: [],
    payeeIbans: []
  };
}

function normalizePartyTokens(text: string): string[] {
  return stripDiacritics(text)
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter((t) => t.length >= 2);
}

/**
 * Compares a party name against a receipt section using diacritic-folded alphanumeric tokens
 * (handles word-order flips like `Ion Popescu` <-> `POPESCU ION`).
 * Zero character guessing and no weak prefix fallback.
 */
function matchPartyNameInSection(
  sectionText: string,
  expectedName: string
): boolean | null {
  const expTokens = normalizePartyTokens(expectedName);
  if (expTokens.length === 0) return null;
  const trimmedSec = sectionText.trim();
  if (!trimmedSec) return null;

  const secTokens = normalizePartyTokens(trimmedSec);
  if (secTokens.length === 0) return null;

  const secTokenSet = new Set(secTokens);
  if (expTokens.every((t) => secTokenSet.has(t))) {
    return true;
  }

  // Strip common field labels before deciding whether a genuinely different name is readable.
  const secCompact = stripDiacritics(trimmedSec).toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();
  const strippedLabels = secCompact
    .replace(/\b(?:COD\s+IBAN|IBAN|COD\s+BIC|BIC|SAU|SWIFT|RO\d{2}[A-Z0-9]{10,}|RNCB\w*|REVO\w*|BTRL\w*|INGB\w*|BRDE\w*|RZBR\w*|CECE\w*|TREZ\w*|DESCOPERA)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (strippedLabels.length >= 3) {
    return false;
  }
  return null;
}

function evaluateOrderIdMatch(
  collapsed: string,
  upperNoWs: string,
  bankOrderId: string | null | undefined
): { matchesOrderId: boolean | null; contradiction: string | null } {
  const normExpected = bankOrderId ? stripAllWsUpper(bankOrderId) : '';
  if (!normExpected) return { matchesOrderId: null, contradiction: null };

  if (normExpected.startsWith('DR')) {
    const drMatches = collapsed.match(DR_ORDER_TOKEN_RE) ?? [];
    if (drMatches.length === 0) {
      // Absent DR... ID is valid on normal BCR receipts showing printed refs like 260101S...
      return { matchesOrderId: null, contradiction: null };
    }
    const uniqueDrs = Array.from(new Set(drMatches.map(stripAllWsUpper)));
    if (uniqueDrs.length === 1 && uniqueDrs[0] === normExpected) {
      return { matchesOrderId: true, contradiction: null };
    }
    return {
      matchesOrderId: false,
      contradiction:
        uniqueDrs.length > 1
          ? 'PDF-ul conține mai multe numere de ordin bancar (DR) diferite.'
          : 'Numărul ordinului bancar (DR) din PDF aparține altei tranzacții.'
    };
  }

  return upperNoWs.includes(normExpected)
    ? { matchesOrderId: true, contradiction: null }
    : {
        matchesOrderId: false,
        contradiction: 'Numărul ordinului bancar lipsește din subsolul dovezii.'
      };
}

/**
 * Shared fail-closed contradiction detector used across `verifyOfficialBankPdfStrict`,
 * `verifyBankProof`, and `inspectManualProof` for ANY non-empty extracted text
 * (including short `< 20` char strings like `"RESPINS"`).
 */
function detectPdfTextContradictions(
  collapsed: string,
  expected?: PdfVerifyExpectation,
  rawText?: string
): { contradictions: string[]; drOrderMismatch: boolean } {
  const contradictions: string[] = [];
  let drOrderMismatch = false;
  if (!collapsed) {
    return { contradictions, drOrderMismatch };
  }

  const status = classifyDetailedBankStatus({
    text: collapsed,
    paymentReference: expected?.paymentReference
  });
  const clauses = extractNonAdvisoryPdfClauses(collapsed, expected?.paymentReference);
  const hasHoldReturnStorno = clauses.some((clause) => HOLD_RETURN_STORNO_RE.test(clause));

  if (status.contradictory) {
    contradictions.push('PDF-ul conține indicații contradictorii privind starea plății.');
  } else if (status.detailedStatus === 'rejected') {
    contradictions.push('PDF-ul indică o tranzacție respinsă sau eșuată.');
  } else if (status.detailedStatus === 'processing') {
    contradictions.push('PDF-ul indică o tranzacție încă în curs de procesare / nefinalizată.');
  } else if (status.hasExplicitUnavailableStatus) {
    contradictions.push('PDF-ul indică un status indisponibil sau nedeterminat al plății.');
  }

  if (
    hasHoldReturnStorno &&
    status.detailedStatus !== 'rejected' &&
    status.detailedStatus !== 'processing'
  ) {
    contradictions.push(
      'PDF-ul indică o operațiune blocată, reținută, returnată, stornată sau revocată.'
    );
  }

  const normExpectedOrder = expected?.bankOrderId ? stripAllWsUpper(expected.bankOrderId) : '';
  if (normExpectedOrder.startsWith('DR')) {
    const drMatches = collapsed.match(DR_ORDER_TOKEN_RE) ?? [];
    if (drMatches.length > 0) {
      const uniqueDrs = Array.from(new Set(drMatches.map(stripAllWsUpper)));
      if (uniqueDrs.length !== 1 || uniqueDrs[0] !== normExpectedOrder) {
        contradictions.push(
          uniqueDrs.length > 1
            ? 'PDF-ul conține mai multe numere de ordin bancar (DR) diferite.'
            : 'Numărul ordinului bancar (DR) din PDF aparține altei tranzacții.'
        );
        drOrderMismatch = true;
      }
    }
  }

  if (
    expected?.submittedAt &&
    hasOutOfWindowOperationDate(rawText ?? collapsed, {
      submittedAt: expected.submittedAt,
      now: expected.now
    })
  ) {
    contradictions.push(
      'Data operațiunii/decontării din PDF nu corespunde intervalului plății curente.'
    );
  }

  if (collapsed.length < 20 && expected) {
    const foundIbans = collapsed.match(FULL_RO_IBAN_RE) ?? [];
    if (foundIbans.length > 0) {
      const allowedIbans = new Set(
        [expected.sourceIban, expected.destinationIban]
          .map((x) => (x ? normalizeIban(x) : ''))
          .filter((x) => x.length > 0)
      );
      if (allowedIbans.size > 0 && foundIbans.some((ib) => !allowedIbans.has(normalizeIban(ib)))) {
        contradictions.push(
          'IBAN-ul din textul PDF nu corespunde nici contului sursă, nici beneficiarului.'
        );
      }
    }
  }

  return { contradictions, drOrderMismatch };
}

function detectDetailsSectionPresent(rawText: string): boolean {
  const folded = stripDiacritics(rawText);
  return /\b(?:detaliile?\s+platii|detalii\s+plata|info\s*[:=-]|\binfo\b)/i.test(folded);
}

interface ContentEvaluationOptions {
  source: Exclude<PdfVerificationSource, 'none'>;
  ocrConfidence?: number | null;
  ocrDurationMs?: number | null;
  minOcrConfidence: number;
  requireExplicitStatus: boolean;
  sizeBytes: number;
  sha256: string;
}

/**
 * Unified independent field-by-field receipt evaluator for BOTH complete native PDF text
 * and local offline OCR text. ZERO partial matching, ZERO character guessing, ZERO raw text
 * leakage on the OCR path.
 */
function evaluatePdfContent(
  rawText: string,
  expected: PdfVerifyExpectation,
  opts: ContentEvaluationOptions
): PdfVerifyResult {
  const collapsed = collapseWs(rawText);
  const upperNoWs = stripAllWsUpper(rawText);
  const isOcr = opts.source === 'local_ocr';
  const contradictions: string[] = [];
  const missingEssentialFields: string[] = [];
  const addMissing = (field: string): void => {
    if (!missingEssentialFields.includes(field)) {
      missingEssentialFields.push(field);
    }
  };

  // 1. Status (explicit, fail-closed; never assume confirmed from debit alone!)
  const statusCls = classifyDetailedBankStatus({
    text: collapsed,
    paymentReference: expected.paymentReference
  });
  const clauses = extractNonAdvisoryPdfClauses(collapsed, expected.paymentReference);
  const hasHoldReturnStorno = clauses.some((clause) => HOLD_RETURN_STORNO_RE.test(clause));

  let matchesStatus: boolean | null = null;
  if (
    statusCls.contradictory ||
    statusCls.detailedStatus === 'rejected' ||
    statusCls.detailedStatus === 'processing' ||
    statusCls.hasExplicitUnavailableStatus ||
    hasHoldReturnStorno
  ) {
    matchesStatus = false;
    if (statusCls.contradictory) {
      contradictions.push('PDF-ul conține indicații contradictorii privind starea plății.');
    } else if (statusCls.detailedStatus === 'rejected') {
      contradictions.push('PDF-ul indică o tranzacție respinsă sau eșuată.');
    } else if (statusCls.detailedStatus === 'processing') {
      contradictions.push('PDF-ul indică o tranzacție încă în curs de procesare / nefinalizată.');
    } else if (statusCls.hasExplicitUnavailableStatus) {
      contradictions.push('PDF-ul indică un status indisponibil sau nedeterminat al plății.');
    } else {
      contradictions.push(
        'PDF-ul indică o operațiune blocată, reținută, returnată, stornată sau revocată.'
      );
    }
  } else if (statusCls.detailedStatus === 'confirmed' || statusCls.detailedStatus === 'registered') {
    matchesStatus = true;
  } else if (opts.requireExplicitStatus) {
    matchesStatus = null;
    addMissing('status');
  }

  // 2. Exact debit amount + currency RON + direction
  const expectedBani = stringToBani(expected.amountBani);
  const amountTokens = extractCurrencyAmounts(rawText).filter(
    (t) => !t.isBalanceContext && !t.isFeeContext
  );
  const hasExactDebit = hasExactDebitRonAmount(collapsed, expected.amountBani);
  let matchesAmount: boolean | null = null;
  if (hasExactDebit) {
    // Also reject contradicting primary negative/foreign-currency or positive-only mismatch
    const hasForeignPrimary = amountTokens.some(
      (t) => t.currency !== null && t.currency !== 'RON' && t.absBani > 0n
    );
    const hasWrongSignedDebit = amountTokens.some(
      (t) => (t.sign === '-' || t.isPrimaryAmountLabel) && t.currency === 'RON' && t.absBani !== expectedBani
    );
    if (hasForeignPrimary || hasWrongSignedDebit) {
      matchesAmount = false;
      contradictions.push(
        hasForeignPrimary
          ? 'Moneda din dovada PDF nu corespunde cu RON.'
          : 'Suma debitată din dovada PDF nu corespunde cu suma exactă a facturii.'
      );
    } else {
      matchesAmount = true;
    }
  } else if (amountTokens.length > 0) {
    // A readable amount/currency/credit exists and does NOT match the exact debit RON amount.
    matchesAmount = false;
    const hasForeign = amountTokens.some((t) => t.currency !== null && t.currency !== 'RON');
    const hasCreditOnly =
      amountTokens.some((t) => t.sign === '+' && t.absBani === expectedBani) &&
      !amountTokens.some((t) => t.sign === '-');
    contradictions.push(
      hasForeign
        ? 'Moneda din dovada PDF nu corespunde cu RON.'
        : hasCreditOnly
          ? 'Sensul tranzacției din PDF este încasare (+), nu plată/debit (-).'
          : 'Suma exactă în bani din dovada PDF diferă de suma așteptată.'
    );
  } else if (isOcr) {
    matchesAmount = null;
    addMissing('amount');
  } else {
    matchesAmount = false;
    contradictions.push(`Suma exactă (${formatRon(expected.amountBani)}) nu a fost găsită în PDF.`);
  }

  // 3. Source & Destination IBAN + Roles (zero char guessing!)
  const normDest = normalizeIban(expected.destinationIban);
  const normSrc = expected.sourceIban ? normalizeIban(expected.sourceIban) : '';
  const roleEval = checkIbanRoles(rawText, expected);
  const allFoundIbans = Array.from(
    new Set((upperNoWs.match(FULL_RO_IBAN_RE) ?? []).map(normalizeIban))
  );

  let matchesDestinationIban: boolean | null = null;
  if (normDest) {
    if (upperNoWs.includes(normDest)) {
      matchesDestinationIban = roleEval.payeeIbans.length > 0
        ? roleEval.payeeIbans.includes(normDest)
        : !roleEval.payerIbans.includes(normDest);
    } else {
      const hasForeignPayee =
        roleEval.payeeIbans.length > 0 && !roleEval.payeeIbans.includes(normDest);
      const hasAnyForeign =
        allFoundIbans.length > 0 && allFoundIbans.some((ib) => ib !== normSrc && ib !== normDest);
      if (hasForeignPayee || hasAnyForeign || !isOcr) {
        matchesDestinationIban = false;
        if (!roleEval.contradiction) {
          contradictions.push(
            'IBAN-ul beneficiarului din PDF nu corespunde cu cel așteptat.'
          );
        }
      } else {
        matchesDestinationIban = null;
        addMissing('destinationIban');
      }
    }
  }

  let matchesSourceIban: boolean | null = null;
  if (normSrc) {
    if (upperNoWs.includes(normSrc)) {
      matchesSourceIban = roleEval.payerIbans.length > 0
        ? roleEval.payerIbans.includes(normSrc)
        : !roleEval.payeeIbans.includes(normSrc);
    } else {
      const hasForeignPayer =
        roleEval.payerIbans.length > 0 && !roleEval.payerIbans.includes(normSrc);
      const hasAnyForeign =
        allFoundIbans.length > 0 && allFoundIbans.some((ib) => ib !== normSrc && ib !== normDest);
      if (hasForeignPayer || hasAnyForeign || !isOcr) {
        matchesSourceIban = false;
        if (!roleEval.contradiction) {
          contradictions.push(
            'IBAN-ul plătitorului („De la” / „Titular”) din PDF nu corespunde contului sursă selectat.'
          );
        }
      } else {
        matchesSourceIban = null;
        addMissing('sourceIban');
      }
    }
  }

  let matchesIbanRoles: boolean | null = roleEval.matchesIbanRoles;
  if (roleEval.contradiction) {
    matchesIbanRoles = false;
    contradictions.push(roleEval.contradiction);
  } else if (
    matchesIbanRoles === null &&
    normSrc &&
    normDest &&
    normSrc !== normDest &&
    upperNoWs.includes(normSrc) &&
    upperNoWs.includes(normDest)
  ) {
    const sIdx = upperNoWs.indexOf(normSrc);
    const dIdx = upperNoWs.indexOf(normDest);
    if (sIdx > dIdx) {
      matchesIbanRoles = false;
      contradictions.push(
        'IBAN-urile plătitorului și beneficiarului par inversate în PDF.'
      );
    }
  }

  // 4. Titular (source holder) & Beneficiar names (strictly honest null when not supplied)
  const roleSegs = parseRoleSegments(rawText, expected.paymentReference);
  let matchesBeneficiaryName: boolean | null = null;
  if (expected.beneficiaryName?.trim()) {
    let benMatch: boolean | null = null;
    if (roleSegs.payeeText.trim().length > 0) {
      benMatch = matchPartyNameInSection(roleSegs.payeeText, expected.beneficiaryName);
      if (benMatch === null && roleSegs.headerText.trim().length > 0) {
        benMatch = matchPartyNameInSection(roleSegs.headerText, expected.beneficiaryName);
      }
    } else {
      benMatch = matchPartyNameInSection(rawText, expected.beneficiaryName);
    }
    if (benMatch === true) {
      matchesBeneficiaryName = true;
    } else if (benMatch === false && roleSegs.payeeText.trim().length > 0) {
      matchesBeneficiaryName = false;
      contradictions.push('Numele beneficiarului din PDF nu corespunde cu cel așteptat.');
    } else if (benMatch === false && !isOcr) {
      matchesBeneficiaryName = false;
      contradictions.push('Numele beneficiarului nu a fost găsit în PDF.');
    } else {
      matchesBeneficiaryName = null;
      addMissing('beneficiaryName');
    }
  }

  let matchesSourceHolder: boolean | null = null;
  if (expected.sourceHolderName?.trim()) {
    const payerArea = roleSegs.payerText.trim().length > 0 ? roleSegs.payerText : '';
    if (!payerArea) {
      matchesSourceHolder = null;
      addMissing('sourceHolderName');
    } else {
      const holderMatch = matchPartyNameInSection(payerArea, expected.sourceHolderName);
      if (holderMatch === true) {
        matchesSourceHolder = true;
      } else if (holderMatch === false) {
        matchesSourceHolder = false;
        contradictions.push('Numele titularului contului din PDF nu corespunde cu cel din George.');
      } else {
        matchesSourceHolder = null;
        addMissing('sourceHolderName');
      }
    }
  }

  // 5. Payment details: full invoice number, payment reference, and location code (NO partial matches!)
  const hasDetailsSection = detectDetailsSectionPresent(rawText);

  const matchesReference = expected.paymentReference?.trim()
    ? hasExactBoundedReference(collapsed, expected.paymentReference)
    : null;
  if (matchesReference === false) {
    if (isOcr && !hasDetailsSection) {
      addMissing('paymentReference');
    } else {
      contradictions.push('Referința de plată din PDF nu corespunde exact cu cea așteptată.');
    }
  }

  const matchesInvoiceNumber = expected.invoiceNumber?.trim()
    ? hasExactBoundedReference(collapsed, expected.invoiceNumber)
    : null;
  if (matchesInvoiceNumber === false) {
    if (isOcr && !hasDetailsSection) {
      addMissing('invoiceNumber');
    } else {
      contradictions.push('Numărul integral al facturii nu corespunde exact în PDF.');
    }
  }

  const cleanLocCode = expected.locationCode?.trim() || '';
  const matchesLocationCode =
    cleanLocCode && !/^0+$/.test(cleanLocCode)
      ? hasExactBoundedReference(collapsed, cleanLocCode)
      : null;
  if (matchesLocationCode === false) {
    if (isOcr && !hasDetailsSection) {
      addMissing('locationCode');
    } else {
      contradictions.push('Codul locației din detaliile plății PDF nu corespunde exact.');
    }
  }

  // 6. Internal DR... ID (optional when not printed) vs printed bank reference (distinct!)
  const orderIdEval = evaluateOrderIdMatch(collapsed, upperNoWs, expected.bankOrderId);
  const matchesOrderId = orderIdEval.matchesOrderId;
  if (orderIdEval.contradiction) {
    const isDrMismatch = expected.bankOrderId?.trim().toUpperCase().startsWith('DR');
    if (isDrMismatch || (matchesReference === null && matchesInvoiceNumber === null)) {
      contradictions.push(orderIdEval.contradiction);
    }
  }

  let matchesBankPrintedReference: boolean | null = null;
  const expectedPrintedRef = expected.bankPrintedReference?.trim()
    ? stripAllWsUpper(expected.bankPrintedReference)
    : '';
  if (expectedPrintedRef) {
    const extractedPrintedRef = extractBankPrintedReference(
      rawText,
      expected.paymentReference,
      expected.invoiceNumber
    );
    if (!extractedPrintedRef) {
      matchesBankPrintedReference = null;
      addMissing('bankPrintedReference');
    } else if (stripAllWsUpper(extractedPrintedRef) === expectedPrintedRef) {
      matchesBankPrintedReference = true;
    } else {
      matchesBankPrintedReference = false;
      contradictions.push(
        'Referința bancară tipărită din PDF nu corespunde cu cea din BCR George.'
      );
    }
  }

  // 7. Settlement / operation date (strictly separated from print/verify/init/issue/due/value dates;
  //    exact calendar equality when both George and PDF provide an explicit date!)
  let matchesSettlementDate: boolean | null = null;
  const expectsDate = Boolean(expected.submittedAt || expected.expectedSettlementDateIso);
  if (expectsDate) {
    const outOfWindow = expected.submittedAt
      ? hasOutOfWindowOperationDate(rawText, {
          submittedAt: expected.submittedAt,
          now: expected.now
        })
      : false;

    const defaultYear = expected.expectedSettlementDateIso
      ? Number(expected.expectedSettlementDateIso.slice(0, 4))
      : expected.submittedAt && Number.isFinite(Date.parse(expected.submittedAt))
        ? new Date(Date.parse(expected.submittedAt)).getUTCFullYear()
        : new Date().getUTCFullYear();

    const dateExtraction = expected.expectedSettlementDateIso
      ? extractSettlementDateIso(rawText, defaultYear, {
          strictCategoryOnly: true
        })
      : extractSettlementDateIso(
          rawText,
          defaultYear,
          expected.submittedAt
            ? { submittedAt: expected.submittedAt, now: expected.now }
            : undefined
        );

    if (outOfWindow) {
      matchesSettlementDate = false;
      contradictions.push(
        'Data operațiunii/decontării din PDF nu corespunde intervalului plății curente.'
      );
    } else if (dateExtraction.conflicting) {
      matchesSettlementDate = false;
      contradictions.push(
        'PDF-ul conține date de decontare/plată contradictorii.'
      );
    } else if (expected.expectedSettlementDateIso && dateExtraction.iso) {
      if (dateExtraction.iso === expected.expectedSettlementDateIso) {
        matchesSettlementDate = true;
      } else {
        matchesSettlementDate = false;
        contradictions.push(
          'Data decontării din PDF diferă de data confirmată în BCR George.'
        );
      }
    } else if (expected.expectedSettlementDateIso) {
      matchesSettlementDate = null;
      addMissing('settlementDate');
    } else if (dateExtraction.iso) {
      matchesSettlementDate = true;
    } else {
      matchesSettlementDate = null;
      addMissing('settlementDate');
    }
  }

  const dedupContradictions = Array.from(new Set(contradictions));
  const confidenceLow =
    isOcr &&
    (typeof opts.ocrConfidence !== 'number' || opts.ocrConfidence < opts.minOcrConfidence);

  let outcome: PdfVerifyOutcome;
  let reasonCode: string;
  let manualReviewRequired: boolean;

  if (dedupContradictions.length > 0) {
    outcome = 'contradiction';
    reasonCode = 'PDF_CONTENT_CONTRADICTION';
    manualReviewRequired = false;
  } else if (confidenceLow) {
    outcome = 'manual_review_required';
    reasonCode = 'PDF_OCR_UNCERTAIN';
    manualReviewRequired = true;
    dedupContradictions.push(
      'Citirea OCR locală are o încredere insuficientă. Verificați manual dovada înainte de încărcare (plata în bancă nu trebuie reluată).'
    );
  } else if (missingEssentialFields.length > 0) {
    outcome = 'manual_review_required';
    reasonCode = 'PDF_MISSING_ESSENTIAL_FIELDS';
    manualReviewRequired = true;
    const labels = missingEssentialFields.map((f) => FIELD_LABEL_RO[f] ?? f).join(', ');
    dedupContradictions.push(
      `Nu s-au putut citi complet toate câmpurile esențiale din dovadă (${labels}). Verificați manual documentul înainte de încărcare (plata în bancă nu trebuie reluată).`
    );
  } else {
    outcome = 'verified';
    reasonCode = isOcr ? 'PDF_VERIFIED_OCR' : 'PDF_VERIFIED_TEXT';
    manualReviewRequired = false;
  }

  // Strictly normalize null for missing-section OCR misses so unread fields are NEVER reported true/false inaccurately.
  const normRefFlag = isOcr && !hasDetailsSection && matchesReference === false ? null : matchesReference;
  const normInvFlag = isOcr && !hasDetailsSection && matchesInvoiceNumber === false ? null : matchesInvoiceNumber;
  const normLocFlag = isOcr && !hasDetailsSection && matchesLocationCode === false ? null : matchesLocationCode;

  return {
    valid: outcome === 'verified',
    hasTextLayer: !isOcr,
    sizeBytes: opts.sizeBytes,
    sha256: opts.sha256,
    matchesDestinationIban,
    matchesSourceIban,
    matchesAmount,
    matchesReference: normRefFlag,
    matchesInvoiceNumber: normInvFlag,
    matchesOrderId,
    matchesStatus,
    matchesSettlementDate,
    matchesIbanRoles,
    matchesSourceHolder,
    matchesBeneficiaryName,
    matchesLocationCode: normLocFlag,
    matchesBankPrintedReference,
    missingEssentialFields,
    contradictions: dedupContradictions,
    // ZERO raw OCR text leakage in result payloads or audit logs.
    extractedTextSample: isOcr ? '' : collapsed.slice(0, 320),
    outcome,
    reasonCode,
    verificationSource: opts.source,
    manualReviewRequired,
    ocrConfidence: isOcr ? (opts.ocrConfidence ?? null) : null,
    ocrDurationMs: isOcr ? (opts.ocrDurationMs ?? null) : null
  };
}

function makeFailureResult(params: {
  sizeBytes: number;
  sha256: string;
  outcome: Exclude<PdfVerifyOutcome, 'verified'>;
  reasonCode: string;
  messageRo: string;
  verificationSource?: PdfVerificationSource;
  ocrConfidence?: number | null;
  ocrDurationMs?: number | null;
  hasTextLayer?: boolean;
  matchesOrderId?: boolean | null;
  extractedTextSample?: string;
}): PdfVerifyResult {
  return {
    valid: false,
    hasTextLayer: params.hasTextLayer ?? false,
    sizeBytes: params.sizeBytes,
    sha256: params.sha256,
    matchesDestinationIban: null,
    matchesSourceIban: null,
    matchesAmount: null,
    matchesReference: null,
    matchesInvoiceNumber: null,
    matchesOrderId: params.matchesOrderId ?? null,
    matchesStatus: null,
    matchesSettlementDate: null,
    matchesIbanRoles: null,
    matchesSourceHolder: null,
    matchesBeneficiaryName: null,
    matchesLocationCode: null,
    matchesBankPrintedReference: null,
    missingEssentialFields: [],
    contradictions: [params.messageRo],
    extractedTextSample: params.extractedTextSample ?? '',
    outcome: params.outcome,
    reasonCode: params.reasonCode,
    verificationSource: params.verificationSource ?? 'none',
    manualReviewRequired: params.outcome === 'manual_review_required',
    ocrConfidence: params.ocrConfidence ?? null,
    ocrDurationMs: params.ocrDurationMs ?? null
  };
}

function detectMimeType(filePath: string): { mimeType: string; isImage: boolean } {
  const ext = extname(filePath).toLowerCase();
  switch (ext) {
    case '.pdf':
      return { mimeType: 'application/pdf', isImage: false };
    case '.jpg':
    case '.jpeg':
      return { mimeType: 'image/jpeg', isImage: true };
    case '.png':
      return { mimeType: 'image/png', isImage: true };
    case '.bmp':
      return { mimeType: 'image/bmp', isImage: true };
    case '.tiff':
    case '.tif':
      return { mimeType: 'image/tiff', isImage: true };
    default:
      return { mimeType: 'application/octet-stream', isImage: false };
  }
}

/**
 * Generates normalized needle variants for matching an exact integer bani amount
 * inside PDF text (`"1.234,56"`, `"1 234,56"`, `"1234,56"`, `"1234.56"`).
 */
export function buildAmountSearchVariants(amountBani: string): string[] {
  const bani = stringToBani(amountBani);
  const dot = baniToDecimalDot(bani);
  const comma = dot.replace('.', ',');
  const formatted = formatRon(bani).replace(/\s*RON$/i, '');
  const spaceGrouped = formatted.replace(/\./g, ' ');
  return Array.from(new Set([dot, comma, formatted, spaceGrouped]));
}

function findAmountCandidatesBani(text: string): bigint[] {
  const re = /(?:^|[^\d])(\d{1,3}(?:[.\s\u00a0]\d{3})*[.,]\d{2}|\d+[.,]\d{2})\s*(?:RON|LEI)\b/gi;
  const found = new Set<bigint>();
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const raw = (match[1] ?? '').replace(/[\s\u00a0]/g, '');
    let normalized = raw;
    if (normalized.includes(',') && normalized.includes('.')) {
      normalized = normalized.replace(/\./g, '').replace(',', '.');
    } else if (normalized.includes(',')) {
      normalized = normalized.replace(',', '.');
    }
    const parts = normalized.split('.');
    if (parts.length === 2 && parts[1] && parts[1].length === 2) {
      const ron = BigInt(parts[0] || '0');
      const dec = BigInt(parts[1]);
      found.add(ron * 100n + dec);
    }
  }
  return Array.from(found);
}

async function defaultUnpdfExtractor(data: Uint8Array): Promise<string> {
  const pdf = await getDocumentProxy(data);
  try {
    const { text } = await extractText(pdf, { mergePages: true });
    return typeof text === 'string' ? text : '';
  } finally {
    const destroyable = pdf as unknown as { destroy?: () => Promise<void> };
    if (typeof destroyable.destroy === 'function') {
      await destroyable.destroy().catch(() => {});
    }
  }
}

function createElectronImageDownscaler(): ImageDownscaler {
  return {
    downscaleToMaxBytes(filePath: string, maxBytes: number) {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { nativeImage } = require('electron') as typeof import('electron');
      const originalSize = statSync(filePath).size;
      const img = nativeImage.createFromPath(filePath);
      if (img.isEmpty()) {
        return {
          outputPath: filePath,
          sizeBytes: originalSize,
          previewDataUrl: null,
          wasDownscaled: false
        };
      }

      const previewThumb = img.resize({ width: Math.min(800, img.getSize().width) }).toDataURL();
      if (originalSize <= maxBytes) {
        return {
          outputPath: filePath,
          sizeBytes: originalSize,
          previewDataUrl: previewThumb,
          wasDownscaled: false
        };
      }

      const origDim = img.getSize();
      const scales = [0.85, 0.7, 0.55, 0.4, 0.3];
      const qualities = [82, 72, 62];
      const outputPath = `${filePath}.downscaled.jpg`;

      for (const scale of scales) {
        const resized = img.resize({
          width: Math.max(400, Math.round(origDim.width * scale)),
          height: Math.max(400, Math.round(origDim.height * scale)),
          quality: 'good'
        });
        for (const q of qualities) {
          const buf = resized.toJPEG(q);
          if (buf.byteLength <= maxBytes) {
            writeFileSync(outputPath, buf);
            return {
              outputPath,
              sizeBytes: buf.byteLength,
              previewDataUrl: resized
                .resize({ width: Math.min(800, resized.getSize().width) })
                .toDataURL(),
              wasDownscaled: true
            };
          }
        }
      }

      return {
        outputPath: filePath,
        sizeBytes: originalSize,
        previewDataUrl: previewThumb,
        wasDownscaled: false
      };
    }
  };
}

export class PdfVerifier implements IPdfVerifier {
  private readonly extractTextFn: PdfTextExtractor;
  private readonly imageDownscaler: ImageDownscaler;
  private readonly ocrEngine: IPdfOcrEngine | null;
  private readonly ocrTimeoutMs: number;
  private readonly minOcrConfidence: number;

  constructor(options?: PdfVerifierOptions) {
    this.extractTextFn = options?.extractTextFn ?? defaultUnpdfExtractor;
    this.imageDownscaler = options?.imageDownscaler ?? createElectronImageDownscaler();
    this.ocrTimeoutMs = options?.ocrTimeoutMs ?? DEFAULT_OCR_TIMEOUT_MS;
    this.minOcrConfidence = options?.minOcrConfidence ?? DEFAULT_MIN_OCR_CONFIDENCE;
    this.ocrEngine =
      options?.ocrEngine === null
        ? null
        : options?.ocrEngine ??
          new LocalTesseractOcrEngine({
            langPath: options?.ocrLangPath,
            timeoutMs: this.ocrTimeoutMs
          });
  }

  async dispose(): Promise<void> {
    await this.ocrEngine?.dispose?.();
  }

  /**
   * Runs offline local OCR on decoded raster receipt images extracted from `pdfProxy`.
   * Combines non-contradictory native text fragments (if any) with the OCR text,
   * evaluates strictly via `evaluatePdfContent`, and never exposes raw OCR text.
   */
  private async runLocalOcrVerification(params: {
    pdfProxy: unknown;
    nativeTextFragment: string;
    expected: PdfVerifyExpectation;
    sizeBytes: number;
    sha256: string;
    requireExplicitStatus: boolean;
  }): Promise<PdfVerifyResult> {
    const { images } = await extractDecodedReceiptImages(params.pdfProxy, 200, 3, 4);
    if (images.length === 0) {
      return makeFailureResult({
        sizeBytes: params.sizeBytes,
        sha256: params.sha256,
        outcome: 'contradiction',
        reasonCode: 'PDF_BLANK_OR_CORRUPT',
        messageRo:
          'Fișierul PDF nu conține imaginea oficială a dovezii de plată (document gol sau invalid).',
        verificationSource: 'none'
      });
    }

    if (!this.ocrEngine || !this.ocrEngine.isAvailable()) {
      return makeFailureResult({
        sizeBytes: params.sizeBytes,
        sha256: params.sha256,
        outcome: 'manual_review_required',
        reasonCode: 'PDF_OCR_UNAVAILABLE',
        messageRo:
          'Motorul OCR local offline este indisponibil pentru verificarea dovezii imagine. Verificați manual documentul înainte de încărcare (plata în bancă nu trebuie reluată).',
        verificationSource: 'none'
      });
    }

    const ocrTexts: string[] = [];
    let totalDurationMs = 0;
    let minConfidence = 100;
    let lastErrorCode: 'PDF_OCR_UNAVAILABLE' | 'PDF_OCR_TIMEOUT' | 'PDF_OCR_FAILED' | null = null;
    let lastErrorRo = '';

    for (const rawImg of images) {
      const preparedImg = upscalePdfImageBilinear2x(rawImg, 2000);
      const png = encodePdfImageToPng(preparedImg);
      if (!png) {
        lastErrorCode = 'PDF_OCR_FAILED';
        lastErrorRo = 'Imaginea extrasă din PDF nu a putut fi pregătită pentru OCR local.';
        continue;
      }

      const ocrRes = await this.ocrEngine.recognizePng(png, { timeoutMs: this.ocrTimeoutMs });
      totalDurationMs += ocrRes.durationMs;
      if (!ocrRes.ok) {
        lastErrorCode = ocrRes.errorCode;
        lastErrorRo = ocrRes.reasonRo;
        // Stop immediately on timeout/unavailable so we never burn time retrying a stalled worker.
        if (ocrRes.errorCode === 'PDF_OCR_TIMEOUT' || ocrRes.errorCode === 'PDF_OCR_UNAVAILABLE') {
          return makeFailureResult({
            sizeBytes: params.sizeBytes,
            sha256: params.sha256,
            outcome: 'manual_review_required',
            reasonCode: ocrRes.errorCode,
            messageRo: ocrRes.reasonRo,
            verificationSource: 'local_ocr',
            ocrDurationMs: totalDurationMs
          });
        }
        continue;
      }

      if (ocrRes.text.trim().length > 0) {
        ocrTexts.push(ocrRes.text);
        if (ocrRes.confidence < minConfidence) {
          minConfidence = ocrRes.confidence;
        }
      } else if (ocrRes.confidence < minConfidence) {
        minConfidence = ocrRes.confidence;
      }

      // Fast-exit when the primary (largest) receipt image already yields a clear verified
      // or hard-contradicted outcome — avoids wasting CPU on tiny decorative logos.
      const interimCombined = [params.nativeTextFragment, ...ocrTexts].filter(Boolean).join('\n');
      if (interimCombined.trim().length >= 20) {
        let interim = evaluatePdfContent(interimCombined, params.expected, {
          source: 'local_ocr',
          ocrConfidence: minConfidence,
          ocrDurationMs: totalDurationMs,
          minOcrConfidence: this.minOcrConfidence,
          requireExplicitStatus: params.requireExplicitStatus,
          sizeBytes: params.sizeBytes,
          sha256: params.sha256
        });

        // Blind isolated-glyph re-read for a mismatched BCR printed reference (e.g. full-page
        // BiLSTM digit bias reading `S` as `5` in `YYMMDD` + `S` + 9 digits).
        // Never supplies expected text to OCR and never guesses characters.
        if (
          params.expected.bankPrintedReference &&
          interim.matchesBankPrintedReference === false &&
          typeof this.ocrEngine.recognizeIsolatedGlyphs === 'function' &&
          ocrRes.wordSymbols &&
          ocrRes.wordSymbols.length > 0
        ) {
          const extractedPrintedRef = extractBankPrintedReference(
            ocrRes.text,
            params.expected.paymentReference,
            params.expected.invoiceNumber
          );
          if (extractedPrintedRef) {
            const targetNorm = stripAllWsUpper(extractedPrintedRef);
            if (targetNorm.length >= 6 && targetNorm.length <= 32) {
              const candidates = ocrRes.wordSymbols.filter(
                (w) =>
                  w.symbols.length === targetNorm.length &&
                  stripAllWsUpper(w.text).replace(/[^A-Z0-9]/g, '') === targetNorm
              );
              if (candidates.length === 1) {
                const candidateWord = candidates[0]!;
                const glyphPngs: Buffer[] = [];
                let allEncoded = true;
                for (const sym of candidateWord.symbols) {
                  const cropped = cropRgbFromPdfImage(
                    preparedImg,
                    {
                      x0: sym.bbox.x0 - 2,
                      y0: sym.bbox.y0 - 2,
                      x1: sym.bbox.x1 + 2,
                      y1: sym.bbox.y1 + 2
                    },
                    16
                  );
                  const glyph4x = upscalePdfImageBilinear2x(cropped, 2000);
                  const glyphPng = encodePdfImageToPng(glyph4x);
                  if (!glyphPng) {
                    allEncoded = false;
                    break;
                  }
                  glyphPngs.push(glyphPng);
                }

                if (allEncoded && glyphPngs.length === candidateWord.symbols.length) {
                  const glyphRes = await this.ocrEngine.recognizeIsolatedGlyphs(glyphPngs, {
                    timeoutMs: Math.min(this.ocrTimeoutMs, 10_000)
                  });
                  totalDurationMs += glyphRes.durationMs;
                  if (
                    glyphRes.ok &&
                    glyphRes.chars.length === candidateWord.symbols.length &&
                    glyphRes.minConfidence >= this.minOcrConfidence
                  ) {
                    const blindRef = glyphRes.chars.join('');
                    if (blindRef && blindRef !== targetNorm) {
                      const refRe = new RegExp(
                        `(?<![A-Za-z0-9])${escapeRegExp(extractedPrintedRef)}(?![A-Za-z0-9])`
                      );
                      const patchedOcrText = ocrRes.text.replace(refRe, blindRef);
                      if (patchedOcrText !== ocrRes.text) {
                        ocrTexts[ocrTexts.length - 1] = patchedOcrText;
                        const patchedCombined = [params.nativeTextFragment, ...ocrTexts]
                          .filter(Boolean)
                          .join('\n');
                        interim = evaluatePdfContent(patchedCombined, params.expected, {
                          source: 'local_ocr',
                          ocrConfidence: minConfidence,
                          ocrDurationMs: totalDurationMs,
                          minOcrConfidence: this.minOcrConfidence,
                          requireExplicitStatus: params.requireExplicitStatus,
                          sizeBytes: params.sizeBytes,
                          sha256: params.sha256
                        });
                      }
                    }
                  }
                }
              }
            }
          }
        }

        if (interim.outcome === 'verified' || interim.outcome === 'contradiction') {
          return interim;
        }
      }
    }

    if (ocrTexts.length === 0) {
      if (lastErrorCode) {
        return makeFailureResult({
          sizeBytes: params.sizeBytes,
          sha256: params.sha256,
          outcome: 'manual_review_required',
          reasonCode: lastErrorCode,
          messageRo: lastErrorRo,
          verificationSource: 'local_ocr',
          ocrDurationMs: totalDurationMs
        });
      }
      return makeFailureResult({
        sizeBytes: params.sizeBytes,
        sha256: params.sha256,
        outcome: 'manual_review_required',
        reasonCode: 'PDF_OCR_UNCERTAIN',
        messageRo:
          'OCR local nu a putut citi text din imaginea dovezii PDF. Verificați manual documentul înainte de încărcare (plata în bancă nu trebuie reluată).',
        verificationSource: 'local_ocr',
        ocrConfidence: 0,
        ocrDurationMs: totalDurationMs
      });
    }

    const combinedText = [params.nativeTextFragment, ...ocrTexts].filter(Boolean).join('\n');
    return evaluatePdfContent(combinedText, params.expected, {
      source: 'local_ocr',
      ocrConfidence: minConfidence,
      ocrDurationMs: totalDurationMs,
      minOcrConfidence: this.minOcrConfidence,
      requireExplicitStatus: params.requireExplicitStatus,
      sizeBytes: params.sizeBytes,
      sha256: params.sha256
    });
  }

  /**
   * Legacy synchronous structural check retained ONLY for backwards-compatible unit tests.
   * Orchestrator paths MUST use `verifyOfficialBankPdfStrict` (independent content/OCR check).
   */
  verifyOfficialBankPdf(
    filePath: string,
    options: { modalDomVerified: boolean }
  ): PdfVerifyResult {
    if (!existsSync(filePath)) {
      return makeFailureResult({
        sizeBytes: 0,
        sha256: '',
        outcome: 'contradiction',
        reasonCode: 'PDF_BLANK_OR_CORRUPT',
        messageRo:
          'Fișierul PDF descărcat din BCR George lipsește de pe disc — descărcarea nu s-a finalizat.'
      });
    }

    const rawBuf = readFileSync(filePath);
    const sizeBytes = rawBuf.byteLength;
    const sha256 = createHash('sha256').update(rawBuf).digest('hex');
    const header = rawBuf.subarray(0, 5).toString('ascii');
    const hasEof = hasPdfEofMarker(rawBuf);
    const contradictions: string[] = [];

    if (!options.modalDomVerified) {
      contradictions.push(
        'Datele din fereastra oficială BCR („Descarcă și printează”) nu au fost confirmate înainte de descărcare.'
      );
    }
    if (header !== '%PDF-') {
      contradictions.push('Fișierul descărcat din BCR George nu este un document PDF valid.');
    } else if (!hasEof) {
      contradictions.push(
        'Fișierul PDF descărcat din BCR George este incomplet (lipsește marcajul de final %%EOF) — descărcarea a fost întreruptă.'
      );
    }
    if (sizeBytes < MIN_OFFICIAL_BCR_PDF_BYTES) {
      contradictions.push(
        `Fișierul PDF descărcat din BCR este prea mic (${sizeBytes} octeți) — posibil descărcare incompletă.`
      );
    }
    if (sizeBytes > MAX_PORTAL_UPLOAD_BYTES) {
      contradictions.push(
        `Fișierul PDF depășește limita portalului de 4 MB (${(sizeBytes / 1_048_576).toFixed(2)} MB).`
      );
    }

    return {
      valid: contradictions.length === 0,
      hasTextLayer: false,
      sizeBytes,
      sha256,
      matchesDestinationIban: options.modalDomVerified ? true : null,
      matchesSourceIban: options.modalDomVerified ? true : null,
      matchesAmount: options.modalDomVerified ? true : null,
      matchesReference: options.modalDomVerified ? true : null,
      matchesInvoiceNumber: null,
      matchesOrderId: options.modalDomVerified ? true : null,
      contradictions,
      extractedTextSample: '',
      outcome: contradictions.length === 0 ? 'verified' : 'contradiction',
      reasonCode: contradictions.length === 0 ? 'PDF_MODAL_ONLY' : 'PDF_MODAL_UNVERIFIED',
      verificationSource: 'none',
      manualReviewRequired: false
    };
  }

  /**
   * Independent strict verification of an official bank PDF destined for the portal:
   * - Validates integrity (`%PDF-`, `%%EOF`, `<= 4 MB`, `numPages >= 1`, `modalDomVerified`).
   * - Uses complete native text when available (zero OCR overhead).
   * - Uses real offline local OCR when the PDF is raster-only or has insufficient native text.
   * - Never accepts pixel contrast alone, never guesses characters, never leaks raw OCR text.
   */
  async verifyOfficialBankPdfStrict(
    filePath: string,
    options: { modalDomVerified: boolean; expected?: PdfVerifyExpectation }
  ): Promise<PdfVerifyResult> {
    if (!existsSync(filePath)) {
      return makeFailureResult({
        sizeBytes: 0,
        sha256: '',
        outcome: 'contradiction',
        reasonCode: 'PDF_BLANK_OR_CORRUPT',
        messageRo:
          'Fișierul PDF descărcat din BCR George lipsește de pe disc — descărcarea nu s-a finalizat.'
      });
    }

    const rawBuf = readFileSync(filePath);
    const sizeBytes = rawBuf.byteLength;
    const sha256 = createHash('sha256').update(rawBuf).digest('hex');
    const header = rawBuf.subarray(0, 5).toString('ascii');
    const hasEof = hasPdfEofMarker(rawBuf);

    if (!options.modalDomVerified) {
      return makeFailureResult({
        sizeBytes,
        sha256,
        outcome: 'contradiction',
        reasonCode: 'PDF_MODAL_UNVERIFIED',
        messageRo:
          'Datele din fereastra oficială BCR („Descarcă și printează”) nu au fost confirmate înainte de descărcare.'
      });
    }

    if (header !== '%PDF-') {
      return makeFailureResult({
        sizeBytes,
        sha256,
        outcome: 'contradiction',
        reasonCode: 'PDF_BLANK_OR_CORRUPT',
        messageRo: 'Fișierul descărcat din BCR George nu este un document PDF valid.'
      });
    }

    if (!hasEof) {
      return makeFailureResult({
        sizeBytes,
        sha256,
        outcome: 'contradiction',
        reasonCode: 'PDF_BLANK_OR_CORRUPT',
        messageRo:
          'Fișierul PDF descărcat din BCR George este incomplet (lipsește marcajul de final %%EOF) — descărcarea a fost întreruptă.'
      });
    }

    if (sizeBytes > MAX_PORTAL_UPLOAD_BYTES) {
      return makeFailureResult({
        sizeBytes,
        sha256,
        outcome: 'contradiction',
        reasonCode: 'PDF_BLANK_OR_CORRUPT',
        messageRo: `Fișierul PDF depășește limita portalului de 4 MB (${(sizeBytes / 1_048_576).toFixed(2)} MB).`
      });
    }

    let pdfProxy: Awaited<ReturnType<typeof getDocumentProxy>> | null = null;
    let numPages = 0;
    try {
      pdfProxy = await getDocumentProxy(new Uint8Array(rawBuf));
      numPages = typeof pdfProxy.numPages === 'number' ? pdfProxy.numPages : 0;
    } catch {
      return makeFailureResult({
        sizeBytes,
        sha256,
        outcome: 'contradiction',
        reasonCode: 'PDF_BLANK_OR_CORRUPT',
        messageRo:
          'Fișierul PDF descărcat din BCR George este corupt sau ilizibil și nu a putut fi deschis.'
      });
    }

    try {
      if (numPages < 1) {
        return makeFailureResult({
          sizeBytes,
          sha256,
          outcome: 'contradiction',
          reasonCode: 'PDF_BLANK_OR_CORRUPT',
          messageRo: 'Fișierul PDF descărcat din BCR George nu conține nicio pagină.'
        });
      }

      let rawText = '';
      try {
        rawText = await this.extractTextFn(new Uint8Array(rawBuf));
      } catch {
        return makeFailureResult({
          sizeBytes,
          sha256,
          outcome: 'contradiction',
          reasonCode: 'PDF_BLANK_OR_CORRUPT',
          messageRo:
            'Nu s-a putut extrage conținutul fișierului PDF descărcat din BCR George.'
        });
      }

      const collapsed = collapseWs(rawText);
      const expected = options.expected;

      if (!expected) {
        return makeFailureResult({
          sizeBytes,
          sha256,
          hasTextLayer: collapsed.length >= 20,
          outcome: 'manual_review_required',
          reasonCode: 'PDF_MISSING_ESSENTIAL_FIELDS',
          messageRo:
            'Lipsesc datele așteptate ale plății pentru verificarea independentă a dovezii PDF.',
          extractedTextSample: collapsed.slice(0, 320)
        });
      }

      // 1. Short/any non-empty native text: fail closed immediately on explicit contradictions
      //    (e.g. "RESPINS", contradicting DR..., stale date, foreign IBAN).
      if (collapsed.length > 0) {
        const quickCheck = detectPdfTextContradictions(collapsed, expected, rawText);
        if (quickCheck.contradictions.length > 0) {
          return {
            ...makeFailureResult({
              sizeBytes,
              sha256,
              hasTextLayer: collapsed.length >= 20,
              outcome: 'contradiction',
              reasonCode: 'PDF_CONTENT_CONTRADICTION',
              messageRo: quickCheck.contradictions[0]!,
              verificationSource: 'native_text',
              matchesOrderId: quickCheck.drOrderMismatch ? false : null,
              extractedTextSample: collapsed.slice(0, 320)
            }),
            contradictions: quickCheck.contradictions
          };
        }
      }

      // 2. Complete native text layer (`>= 20` chars): evaluate strictly without OCR overhead.
      if (collapsed.length >= 20) {
        const nativeEval = evaluatePdfContent(rawText, expected, {
          source: 'native_text',
          minOcrConfidence: this.minOcrConfidence,
          requireExplicitStatus: true,
          sizeBytes,
          sha256
        });

        if (nativeEval.outcome === 'verified' || nativeEval.outcome === 'contradiction') {
          return nativeEval;
        }

        // Native text is incomplete (e.g. header-only hybrid PDF): if embedded raster image exists,
        // run local OCR and evaluate the combined text!
        const { images } = await extractDecodedReceiptImages(pdfProxy, 200, 3, 1);
        if (images.length === 0) {
          return nativeEval;
        }
      }

      // 3. Raster-only or incomplete-text official PDF: reject obviously truncated files first.
      if (sizeBytes < MIN_OFFICIAL_BCR_PDF_BYTES) {
        return makeFailureResult({
          sizeBytes,
          sha256,
          outcome: 'contradiction',
          reasonCode: 'PDF_BLANK_OR_CORRUPT',
          messageRo: `Fișierul PDF descărcat din BCR este prea mic (${sizeBytes} octeți) — posibil descărcare incompletă.`
        });
      }

      return await this.runLocalOcrVerification({
        pdfProxy,
        nativeTextFragment: collapsed.length > 0 ? rawText : '',
        expected,
        sizeBytes,
        sha256,
        requireExplicitStatus: true
      });
    } finally {
      const destroyable = pdfProxy as unknown as { destroy?: () => Promise<void> };
      if (typeof destroyable.destroy === 'function') {
        await destroyable.destroy().catch(() => {});
      }
    }
  }

  /**
   * Independent strict verification of any bank proof PDF (including CDP print fallback
   * and manual/archived PDFs). Uses native text when complete, otherwise falls back to
   * offline local OCR when a real raster receipt image is present.
   */
  async verifyBankProof(filePath: string, expected: PdfVerifyExpectation): Promise<PdfVerifyResult> {
    if (!existsSync(filePath)) {
      return makeFailureResult({
        sizeBytes: 0,
        sha256: '',
        outcome: 'contradiction',
        reasonCode: 'PDF_BLANK_OR_CORRUPT',
        messageRo: 'Fișierul PDF al dovezii lipsește de pe disc.'
      });
    }

    const rawBuf = readFileSync(filePath);
    const sizeBytes = rawBuf.byteLength;
    const sha256 = createHash('sha256').update(rawBuf).digest('hex');

    if (rawBuf.subarray(0, 5).toString('ascii') !== '%PDF-' || !hasPdfEofMarker(rawBuf)) {
      return makeFailureResult({
        sizeBytes,
        sha256,
        outcome: 'contradiction',
        reasonCode: 'PDF_BLANK_OR_CORRUPT',
        messageRo:
          'Fișierul PDF al dovezii este invalid sau incomplet (lipsește antetul %PDF- sau marcajul %%EOF).'
      });
    }

    if (sizeBytes > MAX_PORTAL_UPLOAD_BYTES) {
      return makeFailureResult({
        sizeBytes,
        sha256,
        outcome: 'contradiction',
        reasonCode: 'PDF_BLANK_OR_CORRUPT',
        messageRo: `Fișierul depășește limita portalului de 4 MB (${(sizeBytes / 1_048_576).toFixed(2)} MB).`
      });
    }

    const rawText = await this.extractTextFn(new Uint8Array(rawBuf));
    const collapsed = collapseWs(rawText);

    if (collapsed.length > 0) {
      const quickCheck = detectPdfTextContradictions(collapsed, expected, rawText);
      if (quickCheck.contradictions.length > 0) {
        return {
          ...makeFailureResult({
            sizeBytes,
            sha256,
            hasTextLayer: collapsed.length >= 20,
            outcome: 'contradiction',
            reasonCode: 'PDF_CONTENT_CONTRADICTION',
            messageRo: quickCheck.contradictions[0]!,
            verificationSource: 'native_text',
            matchesOrderId: quickCheck.drOrderMismatch ? false : null,
            extractedTextSample: collapsed.slice(0, 320)
          }),
          contradictions: quickCheck.contradictions
        };
      }
    }

    if (collapsed.length >= 20) {
      const nativeEval = evaluatePdfContent(rawText, expected, {
        source: 'native_text',
        minOcrConfidence: this.minOcrConfidence,
        // Keep backwards compatibility for synthetic CDP text proofs lacking an explicit status sentence,
        // while STILL failing closed on any rejected/processing/unavailable/contradictory status!
        requireExplicitStatus: false,
        sizeBytes,
        sha256
      });
      if (nativeEval.outcome === 'verified' || nativeEval.outcome === 'contradiction') {
        return nativeEval;
      }
      // If incomplete, try OCR only when a real decoded raster image exists.
      let pdfProxy: Awaited<ReturnType<typeof getDocumentProxy>> | null = null;
      try {
        pdfProxy = await getDocumentProxy(new Uint8Array(rawBuf));
        const { images } = await extractDecodedReceiptImages(pdfProxy, 200, 3, 1);
        if (images.length > 0) {
          return await this.runLocalOcrVerification({
            pdfProxy,
            nativeTextFragment: rawText,
            expected,
            sizeBytes,
            sha256,
            requireExplicitStatus: true
          });
        }
      } catch {
        // Return nativeEval below
      } finally {
        const destroyable = pdfProxy as unknown as { destroy?: () => Promise<void> };
        if (typeof destroyable?.destroy === 'function') {
          await destroyable.destroy().catch(() => {});
        }
      }
      return nativeEval;
    }

    // Raster-only PDF: attempt real offline OCR when pdf.js can decode an embedded receipt image.
    let pdfProxy: Awaited<ReturnType<typeof getDocumentProxy>> | null = null;
    try {
      pdfProxy = await getDocumentProxy(new Uint8Array(rawBuf));
      if (typeof pdfProxy.numPages === 'number' && pdfProxy.numPages >= 1) {
        const { images } = await extractDecodedReceiptImages(pdfProxy, 200, 3, 1);
        if (images.length > 0) {
          return await this.runLocalOcrVerification({
            pdfProxy,
            nativeTextFragment: collapsed.length > 0 ? rawText : '',
            expected,
            sizeBytes,
            sha256,
            requireExplicitStatus: true
          });
        }
      }
    } catch {
      // Fall through to honest failure below
    } finally {
      const destroyable = pdfProxy as unknown as { destroy?: () => Promise<void> };
      if (typeof destroyable?.destroy === 'function') {
        await destroyable.destroy().catch(() => {});
      }
    }

    return makeFailureResult({
      sizeBytes,
      sha256,
      outcome: 'manual_review_required',
      reasonCode: 'PDF_MISSING_ESSENTIAL_FIELDS',
      messageRo: 'Dovada PDF nu conține text verificabil automat.',
      verificationSource: 'none',
      extractedTextSample: collapsed.slice(0, 240)
    });
  }

  async inspectManualProof(
    filePath: string,
    expected: PdfVerifyExpectation
  ): Promise<ManualPdfInspection> {
    const stat = statSync(filePath);
    const { mimeType, isImage } = detectMimeType(filePath);

    if (isImage) {
      const scaled = this.imageDownscaler.downscaleToMaxBytes(filePath, TARGET_IMAGE_MAX_BYTES);
      const contradictions: string[] = [];
      if (scaled.sizeBytes > MAX_PORTAL_UPLOAD_BYTES) {
        contradictions.push(
          `Imaginea depășește limita de 4 MB chiar și după redimensionare (${(scaled.sizeBytes / 1_048_576).toFixed(2)} MB).`
        );
      }
      return {
        sourcePath: filePath,
        sizeBytes: scaled.sizeBytes,
        mimeType,
        isImage: true,
        wasDownscaled: scaled.wasDownscaled,
        downscaledPath: scaled.wasDownscaled ? scaled.outputPath : null,
        hasTextLayer: false,
        extractedTextSample: '',
        matchesAmount: null,
        matchesInvoiceNumber: null,
        matchesIban: null,
        detectedAmountHint: null,
        contradictions,
        previewDataUrl: scaled.previewDataUrl,
        requiresVisualConfirmation: true
      };
    }

    const rawBuf = readFileSync(filePath);
    const contradictions: string[] = [];

    if (
      rawBuf.byteLength < 10 ||
      rawBuf.subarray(0, 5).toString('ascii') !== '%PDF-' ||
      !hasPdfEofMarker(rawBuf)
    ) {
      contradictions.push(
        'Fișierul selectat nu este un document PDF valid sau este incomplet (lipsește antetul %PDF- sau marcajul %%EOF).'
      );
      return {
        sourcePath: filePath,
        sizeBytes: stat.size,
        mimeType,
        isImage: false,
        wasDownscaled: false,
        downscaledPath: null,
        hasTextLayer: false,
        extractedTextSample: '',
        matchesAmount: null,
        matchesInvoiceNumber: null,
        matchesIban: null,
        detectedAmountHint: null,
        contradictions,
        previewDataUrl: null,
        requiresVisualConfirmation: true
      };
    }

    let rawText = '';
    try {
      rawText = await this.extractTextFn(new Uint8Array(rawBuf));
    } catch {
      rawText = '';
    }

    const collapsed = collapseWs(rawText);
    const upperNoWs = stripAllWsUpper(rawText);
    const hasTextLayer = collapsed.length >= 20;

    if (stat.size > MAX_PORTAL_UPLOAD_BYTES) {
      contradictions.push(
        `Fișierul PDF depășește limita portalului de 4 MB (${(stat.size / 1_048_576).toFixed(2)} MB). Exportați-l din nou la calitate redusă.`
      );
    }

    if (!hasTextLayer) {
      if (collapsed.length > 0) {
        const shortTextCheck = detectPdfTextContradictions(collapsed, expected, rawText);
        contradictions.push(...shortTextCheck.contradictions);
      }

      // If this manually attached raster PDF contains a real decoded receipt image and OCR is available,
      // run local OCR strictly to catch hard contradictions while keeping visual confirmation mandatory
      // whenever OCR is uncertain or incomplete.
      let ocrMatchesAmount: boolean | null = null;
      let ocrMatchesInvoice: boolean | null = null;
      let ocrMatchesIban: boolean | null = null;
      let ocrRequiresVisual = true;
      if (this.ocrEngine && this.ocrEngine.isAvailable() && contradictions.length === 0) {
        let pdfProxy: Awaited<ReturnType<typeof getDocumentProxy>> | null = null;
        try {
          pdfProxy = await getDocumentProxy(new Uint8Array(rawBuf));
          const { images } = await extractDecodedReceiptImages(pdfProxy, 200, 1, 1);
          if (images.length > 0) {
            const ocrCheck = await this.runLocalOcrVerification({
              pdfProxy,
              nativeTextFragment: collapsed.length > 0 ? rawText : '',
              expected,
              sizeBytes: stat.size,
              sha256: createHash('sha256').update(rawBuf).digest('hex'),
              requireExplicitStatus: true
            });
            ocrMatchesAmount = ocrCheck.matchesAmount;
            ocrMatchesInvoice = ocrCheck.matchesInvoiceNumber;
            ocrMatchesIban = ocrCheck.matchesDestinationIban;
            if (ocrCheck.outcome === 'contradiction') {
              contradictions.push(...ocrCheck.contradictions);
              ocrRequiresVisual = true;
            } else if (ocrCheck.outcome === 'verified') {
              ocrRequiresVisual = false;
            }
          }
        } catch {
          // Keep visual confirmation required
        } finally {
          const destroyable = pdfProxy as unknown as { destroy?: () => Promise<void> };
          if (typeof destroyable?.destroy === 'function') {
            await destroyable.destroy().catch(() => {});
          }
        }
      }

      return {
        sourcePath: filePath,
        sizeBytes: stat.size,
        mimeType,
        isImage: false,
        wasDownscaled: false,
        downscaledPath: null,
        hasTextLayer: false,
        extractedTextSample: collapsed.slice(0, 320),
        matchesAmount: ocrMatchesAmount,
        matchesInvoiceNumber: ocrMatchesInvoice,
        matchesIban: ocrMatchesIban,
        detectedAmountHint: null,
        contradictions,
        previewDataUrl: null,
        requiresVisualConfirmation: ocrRequiresVisual || contradictions.length > 0
      };
    }

    const textCheck = detectPdfTextContradictions(collapsed, expected, rawText);
    contradictions.push(...textCheck.contradictions);

    const expectedBani = stringToBani(expected.amountBani);
    const matchesAmount = hasExactDebitRonAmount(collapsed, expected.amountBani);
    const foundAmounts = findAmountCandidatesBani(collapsed);
    const detectedAmountHint = foundAmounts.length > 0 ? formatRon(foundAmounts[0]!) : null;

    if (!matchesAmount && foundAmounts.length > 0 && !foundAmounts.includes(expectedBani)) {
      contradictions.push(
        `Atenție: PDF-ul pare să indice suma ${formatRon(foundAmounts[0]!)}, diferită de factura selectată (${formatRon(expectedBani)}).`
      );
    } else if (!matchesAmount) {
      contradictions.push(
        `Suma facturii (${formatRon(expectedBani)}) nu apare în textul PDF-ului selectat.`
      );
    }

    let matchesInvoiceNumber: boolean | null = null;
    if (expected.invoiceNumber) {
      matchesInvoiceNumber = hasExactBoundedReference(collapsed, expected.invoiceNumber);
      if (!matchesInvoiceNumber) {
        contradictions.push(
          `Numărul facturii (${expected.invoiceNumber}) nu se regăsește în textul PDF-ului.`
        );
      }
    }

    const normDest = normalizeIban(expected.destinationIban);
    const matchesIban = upperNoWs.includes(normDest);
    if (!matchesIban) {
      contradictions.push('IBAN-ul Conferinței Muntenia nu a fost detectat în textul PDF-ului.');
    }

    return {
      sourcePath: filePath,
      sizeBytes: stat.size,
      mimeType,
      isImage: false,
      wasDownscaled: false,
      downscaledPath: null,
      hasTextLayer: true,
      extractedTextSample: collapsed.slice(0, 320),
      matchesAmount,
      matchesInvoiceNumber,
      matchesIban,
      detectedAmountHint,
      contradictions,
      previewDataUrl: null,
      requiresVisualConfirmation: contradictions.length > 0
    };
  }
}
