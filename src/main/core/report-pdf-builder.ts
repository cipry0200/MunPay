/**
 * Pure, zero-dependency deterministic PDF builder for monthly church utility payment summaries.
 *
 * ZERO `node:fs`, SQLite, or Electron imports so it can execute cleanly in main process,
 * Vitest unit tests, and isolated browser DEMO mode.
 *
 * Strict privacy & financial invariants:
 * - Includes ONLY strictly confirmed, non-personal, non-offsetting, non-contradictory payments.
 * - NEVER includes uncertain/in-flight/aborted/rejected transfers as paid.
 * - Deduplicates strictly by `invoiceRecordId`.
 * - Uses strictly proven `row.paidAt` (formatted in `Europe/Bucharest`) or `'Nedatată'` (never `createdAt`).
 * - Exact `BigInt` total in `totalConfirmedBani`.
 * - Privacy-safe: omits pastor email, personal phone, source IBAN, and bank balances.
 */

import { formatRoDateBucharest, formatRoDateTimeBucharest } from '../../shared/date-ro';
import { POST_COMMIT_STATUSES, STATUS_PROTECTION_RANK } from '../../shared/fsm';
import { isValidIban, normalizeIban } from '../../shared/iban';
import { baniToString, formatRon, stringToBani } from '../../shared/money';
import type {
  ChurchLocation,
  MonthlyCommunityReport,
  PaymentTransfer,
  TransferStatus
} from '../../shared/types';

const POST_COMMIT_SET = new Set<string>(POST_COMMIT_STATUSES);

const UNCERTAIN_OR_INFLIGHT_STATUSES = new Set<TransferStatus>([
  'UNKNOWN_PENDING_RECONCILE',
  'INITIATING',
  'AWAITING_BIOMETRIC_PAY',
  'USER_CONFIRMED'
]);

const RO_MONTH_SHORT = [
  'ian.',
  'feb.',
  'mar.',
  'apr.',
  'mai',
  'iun.',
  'iul.',
  'aug.',
  'sep.',
  'oct.',
  'nov.',
  'dec.'
] as const;

export interface CashierMonthlySummaryRow {
  providerName: string;
  invoiceNumber: string;
  invoiceMonthLabel: string;
  paidDateLabel: string;
  reference: string;
  amountBani: string;
}

export interface CashierMonthlySummaryData {
  churchName: string;
  periodLabel: string;
  generatedAtBucharest: string;
  rows: CashierMonthlySummaryRow[];
  totalConfirmedBani: string;
  confirmedCount: number;
  excludedUncertainCount: number;
}

export interface BuildCashierSummaryOptions {
  generatedAtIso?: string;
  churchNameOverride?: string;
}

function formatMonthLabelRo(monthKey: string | null | undefined): string {
  if (!monthKey) return 'Nedatată';
  const m = /^(\d{4})-(\d{2})$/.exec(monthKey.trim());
  if (!m) return monthKey === 'nedatat' ? 'Nedatată' : monthKey;
  const idx = Number(m[2]) - 1;
  const monthName = RO_MONTH_SHORT[idx];
  if (!monthName) return monthKey;
  return `${monthName} ${m[1]}`;
}

function pickBestConfirmedTransfer(transfers: readonly PaymentTransfer[]): PaymentTransfer | null {
  const confirmed = transfers.filter((t) => POST_COMMIT_SET.has(t.status));
  if (confirmed.length === 0) return null;
  confirmed.sort((a, b) => {
    const rankDiff = STATUS_PROTECTION_RANK[b.status] - STATUS_PROTECTION_RANK[a.status];
    if (rankDiff !== 0) return rankDiff;
    const aTime = a.bankConfirmedAt ?? a.portalVerifiedAt ?? a.updatedAt;
    const bTime = b.bankConfirmedAt ?? b.portalVerifiedAt ?? b.updatedAt;
    return bTime.localeCompare(aTime);
  });
  return confirmed[0] ?? null;
}

function sanitizeReferenceForCashier(raw: string): string {
  let out = raw.replace(/\s+/g, ' ').trim();
  if (!out) return '—';
  // Scrub emails
  out = out.replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, '').trim();
  // Scrub Romanian phones
  out = out.replace(/(?:\+?40|0040|0)[\s.-]?7\d{2}[\s.-]?\d{3}[\s.-]?\d{3}\b/g, '').trim();
  // Scrub valid Mod-97 IBANs (never touches order IDs like DR00000000000001)
  out = out.replace(
    /\bRO\d{2}(?:[\s-]?[A-Z0-9]){20}\b|\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b/gi,
    (match) => (isValidIban(normalizeIban(match)) ? '' : match)
  );
  out = out.replace(/\s+/g, ' ').trim();
  return out || '—';
}

/**
 * Builds privacy-safe, strictly confirmed payment summary data for a church monthly PDF.
 */
export function buildCashierMonthlySummaryData(
  report: MonthlyCommunityReport,
  transfers: readonly PaymentTransfer[],
  locations: readonly ChurchLocation[],
  options?: BuildCashierSummaryOptions
): CashierMonthlySummaryData {
  const transfersByInvoiceId = new Map<string, PaymentTransfer[]>();
  for (const t of transfers) {
    const key = `${t.portalAccountId}:${t.consumptionId}:${t.invoiceId}`;
    const list = transfersByInvoiceId.get(key);
    if (list) list.push(t);
    else transfersByInvoiceId.set(key, [t]);
  }

  const seenInvoiceIds = new Set<string>();
  const rows: CashierMonthlySummaryRow[] = [];
  const includedLocationNames = new Set<string>();
  let totalConfirmed = 0n;
  let excludedUncertainCount = 0;

  for (const row of report.rows) {
    if (seenInvoiceIds.has(row.invoiceRecordId)) continue;
    seenInvoiceIds.add(row.invoiceRecordId);

    // Strictly exclude personal locations/accounts
    if (row.isPersonalLocation) continue;

    const linkedTransfers = transfersByInvoiceId.get(row.invoiceRecordId) ?? [];
    const confirmedTransfer = pickBestConfirmedTransfer(linkedTransfers);
    const hasUncertainTransfer = linkedTransfers.some((t) =>
      UNCERTAIN_OR_INFLIGHT_STATUSES.has(t.status)
    );

    if (hasUncertainTransfer && !confirmedTransfer) {
      excludedUncertainCount += 1;
      continue;
    }

    if (row.isOffsettingPair) {
      continue;
    }

    if (row.hasDataContradiction) {
      if (hasUncertainTransfer || !confirmedTransfer) {
        excludedUncertainCount += 1;
      }
      continue;
    }

    let paidAmount: bigint;
    try {
      paidAmount = stringToBani(row.paidToConferenceBani);
    } catch {
      continue;
    }

    if (paidAmount <= 0n) {
      continue;
    }

    // If linked transfers exist but NONE is post-commit confirmed, never include as paid
    if (linkedTransfers.length > 0 && !confirmedTransfer) {
      continue;
    }

    const paidDateLabel = row.paidAt ? formatRoDateBucharest(row.paidAt) : 'Nedatată';
    const rawRef =
      confirmedTransfer?.bankOrderId?.trim() ||
      confirmedTransfer?.paymentReference?.trim() ||
      '';
    const reference = sanitizeReferenceForCashier(rawRef);

    rows.push({
      providerName: row.providerName.trim() || 'Furnizor',
      invoiceNumber: row.invoiceNumber.trim() || '—',
      invoiceMonthLabel: formatMonthLabelRo(row.invoiceMonth),
      paidDateLabel,
      reference,
      amountBani: baniToString(paidAmount)
    });
    includedLocationNames.add(row.locationName);
    totalConfirmed += paidAmount;
  }

  // Also count uncertain transfers belonging to the filtered scope if not already counted via report.rows
  for (const t of transfers) {
    const invKey = `${t.portalAccountId}:${t.consumptionId}:${t.invoiceId}`;
    if (seenInvoiceIds.has(invKey)) continue;
    if (!UNCERTAIN_OR_INFLIGHT_STATUSES.has(t.status)) continue;
    if (report.consumptionId && t.consumptionId !== report.consumptionId) continue;
    const loc = locations.find(
      (l) => l.portalAccountId === t.portalAccountId && l.consumptionId === t.consumptionId
    );
    if (loc?.rule === 'PERSONAL_NO_CASHIER') continue;
    const monthKey = t.issueDate?.slice(0, 7) ?? '';
    if (report.month && monthKey !== report.month) continue;
    if (report.year !== null && !monthKey.startsWith(`${report.year}-`)) continue;
    seenInvoiceIds.add(invKey);
    excludedUncertainCount += 1;
  }

  let churchName = options?.churchNameOverride?.trim() || '';
  if (!churchName && report.consumptionId) {
    churchName =
      locations.find((l) => l.consumptionId === report.consumptionId)?.name ||
      Array.from(includedLocationNames)[0] ||
      'Biserica selectată';
  }
  if (!churchName && includedLocationNames.size === 1) {
    churchName = Array.from(includedLocationNames)[0]!;
  }
  if (!churchName) {
    churchName = 'Toate bisericile';
  }

  let periodLabel = 'Toate perioadele';
  if (report.month) {
    periodLabel = formatMonthLabelRo(report.month);
  } else if (report.year !== null) {
    periodLabel = String(report.year);
  }

  return {
    churchName,
    periodLabel,
    generatedAtBucharest: formatRoDateTimeBucharest(options?.generatedAtIso ?? report.generatedAt),
    rows,
    totalConfirmedBani: baniToString(totalConfirmed),
    confirmedCount: rows.length,
    excludedUncertainCount
  };
}

// ---------------------------------------------------------------------------
// Pure Zero-Dependency `%PDF-1.4` Multi-Page Generator (Helvetica + ASCII/Latin)
// ---------------------------------------------------------------------------

/**
 * Normalizes Romanian diacritics & typographic punctuation to crisp printable ASCII
 * so standard PDF Type1 Helvetica renders cleanly AND `unpdf` extracts legible text
 * with zero garbled glyphs.
 */
function toPdfSafeAscii(input: string): string {
  const mapped = input
    .replace(/[ăâ]/g, 'a')
    .replace(/[ĂÂ]/g, 'A')
    .replace(/î/g, 'i')
    .replace(/Î/g, 'I')
    .replace(/[șş]/g, 's')
    .replace(/[ȘŞ]/g, 'S')
    .replace(/[țţ]/g, 't')
    .replace(/[ȚŢ]/g, 'T')
    .replace(/[–—−]/g, '-')
    .replace(/[•·]/g, '-')
    .replace(/[„”"]/g, '"')
    .replace(/[’‘]/g, "'")
    .replace(/\u00a0/g, ' ')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');

  let out = '';
  for (let i = 0; i < mapped.length; i++) {
    const code = mapped.charCodeAt(i);
    if (code >= 0x20 && code <= 0x7e) {
      out += mapped[i];
    } else if (code === 0x09 || code === 0x0a || code === 0x0d) {
      out += ' ';
    }
  }
  return out.replace(/\s+/g, ' ').trim();
}

function pdfEscapeString(raw: string): string {
  return toPdfSafeAscii(raw)
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function estimateTextWidth(text: string, fontSize: number, bold = false): number {
  const safe = toPdfSafeAscii(text);
  const scale = bold ? 1.05 : 1.0;
  let units = 0;
  for (let i = 0; i < safe.length; i++) {
    const ch = safe[i]!;
    if ('ilI.,:;!|\'`'.includes(ch)) units += 0.28;
    else if ('frt-() '.includes(ch)) units += 0.34;
    else if ('mwMW'.includes(ch)) units += 0.82;
    else if (ch >= 'A' && ch <= 'Z') units += 0.66;
    else units += 0.52;
  }
  return units * fontSize * scale;
}

function truncateToWidth(text: string, maxWidth: number, fontSize: number, bold = false): string {
  const safe = toPdfSafeAscii(text);
  if (estimateTextWidth(safe, fontSize, bold) <= maxWidth) return safe;
  let end = safe.length;
  while (end > 1 && estimateTextWidth(`${safe.slice(0, end)}...`, fontSize, bold) > maxWidth) {
    end -= 1;
  }
  return `${safe.slice(0, Math.max(1, end))}...`;
}

function pdfTextOp(
  fontAlias: 'F1' | 'F2',
  fontSize: number,
  x: number,
  y: number,
  text: string,
  colorRgb: readonly [number, number, number] = [0.1, 0.1, 0.12]
): string {
  return [
    `${colorRgb[0]} ${colorRgb[1]} ${colorRgb[2]} rg`,
    'BT',
    `/${fontAlias} ${fontSize} Tf`,
    `1 0 0 1 ${x.toFixed(2)} ${y.toFixed(2)} Tm`,
    `(${pdfEscapeString(text)}) Tj`,
    'ET'
  ].join('\n');
}

function pdfRightTextOp(
  fontAlias: 'F1' | 'F2',
  fontSize: number,
  rightX: number,
  y: number,
  text: string,
  colorRgb: readonly [number, number, number] = [0.1, 0.1, 0.12]
): string {
  const safe = toPdfSafeAscii(text);
  const w = estimateTextWidth(safe, fontSize, fontAlias === 'F2');
  return pdfTextOp(fontAlias, fontSize, rightX - w, y, safe, colorRgb);
}

/**
 * Renders a valid, deterministic, multi-page `%PDF-1.4` summary document as `Uint8Array`.
 */
export function renderCashierMonthlyPdfBytes(summary: CashierMonthlySummaryData): Uint8Array {
  const PAGE_W = 595; // A4 width (pt)
  const PAGE_H = 842; // A4 height (pt)
  const MARGIN_X = 40;
  const RIGHT_X = PAGE_W - MARGIN_X; // 555
  const CONTENT_W = RIGHT_X - MARGIN_X; // 515
  const ROW_H = 20;
  const FOOTER_Y = 30;
  const MIN_BODY_Y = 76;

  // Column layout (total 515pt)
  const COL_PROVIDER_X = MARGIN_X + 4;
  const COL_PROVIDER_W = 132;
  const COL_INV_X = MARGIN_X + 142;
  const COL_INV_W = 74;
  const COL_DATE_X = MARGIN_X + 222;
  const COL_DATE_W = 74;
  const COL_REF_X = MARGIN_X + 302;
  const COL_REF_W = 130;
  const COL_AMT_RIGHT_X = RIGHT_X - 4;

  const drawTableHeader = (y: number): string[] => [
    '0.93 0.94 0.96 rg',
    `${MARGIN_X} ${(y - 6).toFixed(2)} ${CONTENT_W} 20 re f`,
    pdfTextOp('F2', 8.5, COL_PROVIDER_X, y + 1, 'Furnizor', [0.22, 0.25, 0.3]),
    pdfTextOp('F2', 8.5, COL_INV_X, y + 1, 'Nr. factura', [0.22, 0.25, 0.3]),
    pdfTextOp('F2', 8.5, COL_DATE_X, y + 1, 'Data platii', [0.22, 0.25, 0.3]),
    pdfTextOp('F2', 8.5, COL_REF_X, y + 1, 'Referinta', [0.22, 0.25, 0.3]),
    pdfRightTextOp('F2', 8.5, COL_AMT_RIGHT_X, y + 1, 'Suma (RON)', [0.22, 0.25, 0.3]),
    '0.75 0.77 0.81 RG 0.6 w',
    `${MARGIN_X} ${(y - 6).toFixed(2)} m ${RIGHT_X} ${(y - 6).toFixed(2)} l S`
  ];

  // Paginate rows
  const pagesOps: string[][] = [];
  let rowIndex = 0;

  const startNewPage = (pageNum: number): { ops: string[]; y: number } => {
    const ops: string[] = [];
    if (pageNum === 1) {
      ops.push(pdfTextOp('F2', 16, MARGIN_X, 796, 'REZUMAT PLATI UTILITATI', [0.08, 0.1, 0.14]));
      ops.push(
        pdfTextOp('F2', 11, MARGIN_X, 776, truncateToWidth(summary.churchName, CONTENT_W, 11, true), [
          0.18, 0.22, 0.28
        ])
      );
      ops.push(
        pdfTextOp(
          'F1',
          9,
          MARGIN_X,
          759,
          `Perioada: ${summary.periodLabel}   |   Generat: ${summary.generatedAtBucharest}   |   Plati confirmate: ${summary.confirmedCount}`,
          [0.42, 0.45, 0.5]
        )
      );
      ops.push(`0.8 0.82 0.85 RG 0.8 w\n${MARGIN_X} 748 m ${RIGHT_X} 748 l S`);
      ops.push(...drawTableHeader(722));
      return { ops, y: 701 };
    }

    ops.push(
      pdfTextOp(
        'F2',
        10,
        MARGIN_X,
        800,
        truncateToWidth(
          `REZUMAT PLATI UTILITATI - ${summary.churchName} (${summary.periodLabel})`,
          CONTENT_W,
          10,
          true
        ),
        [0.25, 0.28, 0.34]
      )
    );
    ops.push(`0.8 0.82 0.85 RG 0.6 w\n${MARGIN_X} 790 m ${RIGHT_X} 790 l S`);
    ops.push(...drawTableHeader(764));
    return { ops, y: 743 };
  };

  let page = startNewPage(1);
  pagesOps.push(page.ops);

  if (summary.rows.length === 0) {
    page.ops.push(
      pdfTextOp(
        'F1',
        9.5,
        COL_PROVIDER_X,
        page.y - 6,
        'Nu exista plati confirmate pentru filtrul selectat.',
        [0.42, 0.45, 0.5]
      )
    );
    page.y -= 28;
  } else {
    while (rowIndex < summary.rows.length) {
      if (page.y < MIN_BODY_Y) {
        page = startNewPage(pagesOps.length + 1);
        pagesOps.push(page.ops);
      }

      const row = summary.rows[rowIndex]!;
      const isAlt = rowIndex % 2 === 1;
      if (isAlt) {
        page.ops.push(
          `0.97 0.975 0.985 rg\n${MARGIN_X} ${(page.y - 5).toFixed(2)} ${CONTENT_W} ${ROW_H} re f`
        );
      }

      const amountLabel = formatRon(row.amountBani).replace(/\s*RON$/i, '');
      page.ops.push(
        pdfTextOp('F1', 8.5, COL_PROVIDER_X, page.y + 1, truncateToWidth(row.providerName, COL_PROVIDER_W, 8.5)),
        pdfTextOp('F1', 8.5, COL_INV_X, page.y + 1, truncateToWidth(row.invoiceNumber, COL_INV_W, 8.5)),
        pdfTextOp('F1', 8.5, COL_DATE_X, page.y + 1, truncateToWidth(row.paidDateLabel, COL_DATE_W, 8.5)),
        pdfTextOp('F1', 8, COL_REF_X, page.y + 1, truncateToWidth(row.reference, COL_REF_W, 8), [0.3, 0.33, 0.38]),
        pdfRightTextOp('F1', 8.5, COL_AMT_RIGHT_X, page.y + 1, amountLabel),
        `0.89 0.9 0.92 RG 0.4 w\n${MARGIN_X} ${(page.y - 5).toFixed(2)} m ${RIGHT_X} ${(page.y - 5).toFixed(2)} l S`
      );

      page.y -= ROW_H;
      rowIndex += 1;
    }
  }

  // Ensure room for total row + optional footnote
  const neededBottom = summary.excludedUncertainCount > 0 ? 52 : 30;
  if (page.y - neededBottom < MIN_BODY_Y - 30) {
    page = startNewPage(pagesOps.length + 1);
    pagesOps.push(page.ops);
  }

  const totalY = page.y - 6;
  page.ops.push(
    `0.93 0.95 0.98 rg\n${MARGIN_X} ${(totalY - 6).toFixed(2)} ${CONTENT_W} 24 re f`,
    `0.2 0.25 0.33 RG 1.0 w\n${MARGIN_X} ${(totalY + 18).toFixed(2)} m ${RIGHT_X} ${(totalY + 18).toFixed(2)} l S`,
    pdfTextOp(
      'F2',
      9.5,
      COL_PROVIDER_X,
      totalY + 2,
      `TOTAL CONFIRMAT (${summary.confirmedCount} ${summary.confirmedCount === 1 ? 'plata' : 'plati'})`,
      [0.08, 0.1, 0.14]
    ),
    pdfRightTextOp(
      'F2',
      10,
      COL_AMT_RIGHT_X,
      totalY + 2,
      formatRon(summary.totalConfirmedBani),
      [0.08, 0.1, 0.14]
    )
  );

  if (summary.excludedUncertainCount > 0) {
    page.ops.push(
      pdfTextOp(
        'F1',
        8,
        MARGIN_X,
        totalY - 22,
        'Operatiunile incerte sau neconfirmate nu sunt incluse ca plati.',
        [0.45, 0.42, 0.36]
      )
    );
  }

  // Add subtle footer with page X / Y on every page
  const totalPages = pagesOps.length;
  for (let p = 0; p < totalPages; p++) {
    const ops = pagesOps[p]!;
    ops.push(
      `0.85 0.86 0.88 RG 0.4 w\n${MARGIN_X} ${FOOTER_Y + 12} m ${RIGHT_X} ${FOOTER_Y + 12} l S`,
      pdfTextOp(
        'F1',
        7.5,
        MARGIN_X,
        FOOTER_Y,
        'Document informativ intern - MunPay (Conferinta Muntenia)',
        [0.5, 0.52, 0.56]
      ),
      pdfRightTextOp(
        'F1',
        7.5,
        RIGHT_X,
        FOOTER_Y,
        `Pagina ${p + 1} / ${totalPages}`,
        [0.5, 0.52, 0.56]
      )
    );
  }

  // Assemble PDF objects
  const objects: string[] = [];
  const addObj = (body: string): number => {
    objects.push(body);
    return objects.length; // 1-indexed object number
  };

  const catalogObjNum = addObj(''); // placeholder 1
  const pagesObjNum = addObj(''); // placeholder 2
  const fontRegularNum = addObj(
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'
  );
  const fontBoldNum = addObj(
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>'
  );

  const encoder = new TextEncoder();
  const pageObjNums: number[] = [];

  for (const ops of pagesOps) {
    const streamStr = ops.join('\n');
    const streamLen = encoder.encode(streamStr).byteLength;
    const contentNum = addObj(`<< /Length ${streamLen} >>\nstream\n${streamStr}\nendstream`);
    const pageNum = addObj(
      `<< /Type /Page /Parent ${pagesObjNum} 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 ${fontRegularNum} 0 R /F2 ${fontBoldNum} 0 R >> >> /Contents ${contentNum} 0 R >>`
    );
    pageObjNums.push(pageNum);
  }

  objects[catalogObjNum - 1] = `<< /Type /Catalog /Pages ${pagesObjNum} 0 R >>`;
  objects[pagesObjNum - 1] =
    `<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(' ')}] /Count ${pageObjNums.length} >>`;

  let pdfStr = '%PDF-1.4\n';
  const offsets: number[] = [0]; // index 0 = free object

  for (let i = 0; i < objects.length; i++) {
    offsets.push(encoder.encode(pdfStr).byteLength);
    pdfStr += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }

  const xrefOffset = encoder.encode(pdfStr).byteLength;
  pdfStr += `xref\n0 ${objects.length + 1}\n`;
  pdfStr += '0000000000 65535 f \n';
  for (let i = 1; i <= objects.length; i++) {
    pdfStr += `${String(offsets[i]!).padStart(10, '0')} 00000 n \n`;
  }
  pdfStr += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogObjNum} 0 R >>\n`;
  pdfStr += `startxref\n${xrefOffset}\n%%EOF\n`;

  return encoder.encode(pdfStr);
}

/**
 * Convenience wrapper returning a Node `Buffer` for file-system writes in the main process.
 */
export function renderCashierMonthlyPdfBuffer(summary: CashierMonthlySummaryData): Buffer {
  return Buffer.from(renderCashierMonthlyPdfBytes(summary));
}
