/**
 * Pure deterministic consumption & tariff anomaly detector.
 * - Compares strictly within the same `(portalAccountId, consumptionId)`, same normalized
 *   provider, and same canonical physical unit (`kWh`, `m³`, `MWh`, etc.).
 * - Never mixes incompatible units (e.g. `kWh` vs `m³`).
 * - Ignores storno, credit, zero, and offsetting-pair invoices.
 * - Prefers same calendar month from the previous year (YoY); falls back to median of >= 2
 *   prior comparable periods; returns `null` whenever data is insufficient.
 */

import { stringToBani } from './money';
import { normalizeSearchText } from './search-normalize';
import type { InvoiceLineItem, InvoiceRecord } from './types';

export type ConsumptionAnomalyKind =
  | 'consumption_spike'
  | 'consumption_drop'
  | 'price_increase_stable_consumption';

export interface ConsumptionAnomalyResult {
  kind: ConsumptionAnomalyKind;
  comparisonBasis: 'yoy' | 'median';
  referencePeriodLabel: string;
  currentQty: number;
  baselineQty: number;
  qtyDeltaPct: number;
  currentUnitPrice: number;
  baselineUnitPrice: number;
  priceDeltaPct: number;
  unit: string;
  messageRo: string;
}

export interface AnalyzeConsumptionAnomalyInput {
  currentInvoice: InvoiceRecord;
  currentLines: InvoiceLineItem[];
  historicalInvoices: InvoiceRecord[];
  historicalLinesByInvoiceId: ReadonlyMap<string, InvoiceLineItem[]> | Record<string, InvoiceLineItem[]>;
}

interface UnitBucket {
  unit: string;
  qty: number;
  valueSum: number;
  unitPrice: number;
}

function parseLocaleDecimal(raw: string | undefined | null): number | null {
  if (!raw) return null;
  let s = raw
    .replace(/\u00a0/g, ' ')
    .replace(/\u202f/g, ' ')
    .replace(/[−–—]/g, '-')
    .replace(/[^0-9.,+\-\s]/g, '')
    .trim();
  if (!s) return null;
  s = s.replace(/\s+/g, '');

  if (s.includes(',') && s.includes('.')) {
    // Use whichever separator appears last as decimal point
    if (s.lastIndexOf(',') > s.lastIndexOf('.')) {
      s = s.replace(/\./g, '').replace(',', '.');
    } else {
      s = s.replace(/,/g, '');
    }
  } else if (s.includes(',')) {
    s = s.replace(',', '.');
  }

  const num = Number(s);
  return Number.isFinite(num) ? num : null;
}

function normalizeUnit(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const cleaned = normalizeSearchText(raw)
    .replace(/³|3/g, '3')
    .replace(/[.\s/-]/g, '');
  if (!cleaned) return null;

  if (cleaned === 'kwh') return 'kWh';
  if (cleaned === 'mwh') return 'MWh';
  if (cleaned === 'm3' || cleaned === 'mc' || cleaned === 'metrucub' || cleaned === 'metricubi') {
    return 'm³';
  }
  if (cleaned === 'gj') return 'GJ';
  if (cleaned === 'l' || cleaned === 'litru' || cleaned === 'litri') return 'l';
  if (cleaned === 'buc' || cleaned === 'bucata' || cleaned === 'bucati') return 'buc';
  if (cleaned === 'zi' || cleaned === 'zile') return 'zile';
  return cleaned;
}

function isInvoiceExcludedForAnomaly(inv: InvoiceRecord): boolean {
  if (inv.classification === 'CREDIT_OR_ZERO' || inv.classification === 'OFFSETTING_PAIR') {
    return true;
  }
  try {
    if (stringToBani(inv.sumaBani) <= 0n) return true;
  } catch {
    return true;
  }
  return false;
}

function extractUnitBuckets(lines: InvoiceLineItem[]): Map<string, UnitBucket> {
  const buckets = new Map<string, { unit: string; qty: number; valueSum: number }>();

  for (const line of lines) {
    const unit = normalizeUnit(line.unit);
    if (!unit) continue;

    const qty = parseLocaleDecimal(line.quantity);
    if (qty === null || qty <= 0) continue;

    let lineValue: number | null = null;
    const unitPrice = parseLocaleDecimal(line.unitPrice);
    if (unitPrice !== null && unitPrice > 0) {
      lineValue = qty * unitPrice;
    } else if (!line.totalEstimated) {
      const total = parseLocaleDecimal(line.total);
      if (total !== null && total > 0) {
        lineValue = total;
      }
    }

    if (lineValue === null || lineValue <= 0) continue;

    const prev = buckets.get(unit);
    if (prev) {
      prev.qty += qty;
      prev.valueSum += lineValue;
    } else {
      buckets.set(unit, { unit, qty, valueSum: lineValue });
    }
  }

  const out = new Map<string, UnitBucket>();
  for (const [unit, b] of buckets.entries()) {
    if (b.qty > 0 && b.valueSum > 0) {
      out.set(unit, {
        unit: b.unit,
        qty: b.qty,
        valueSum: b.valueSum,
        unitPrice: b.valueSum / b.qty
      });
    }
  }
  return out;
}

function getLinesFromSource(
  source: ReadonlyMap<string, InvoiceLineItem[]> | Record<string, InvoiceLineItem[]>,
  invoiceId: string
): InvoiceLineItem[] {
  if (source instanceof Map) {
    return source.get(invoiceId) ?? [];
  }
  return (source as Record<string, InvoiceLineItem[]>)[invoiceId] ?? [];
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid]!;
  }
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function getMinAbsDeltaForUnit(unit: string): number {
  if (unit === 'kWh') return 20;
  if (unit === 'm³') return 5;
  if (unit === 'MWh') return 0.05;
  if (unit === 'GJ') return 0.2;
  return 1;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function formatMonthLabelRo(ym: string): string {
  const m = /^(\d{4})-(\d{2})$/.exec(ym);
  if (!m) return ym;
  const names = [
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
  ];
  const monthIdx = Number(m[2]) - 1;
  return `${names[monthIdx] ?? m[2]} ${m[1]}`;
}

function parseIssueMonth(issueDate: string): string | null {
  const m = /^(\d{4}-\d{2})/.exec(issueDate.trim());
  return m ? m[1]! : null;
}

function getPreviousYearMonth(ym: string): string | null {
  const m = /^(\d{4})-(\d{2})$/.exec(ym);
  if (!m) return null;
  return `${Number(m[1]) - 1}-${m[2]}`;
}

/**
 * Deterministically analyzes whether `currentInvoice` shows a meaningful consumption spike,
 * consumption drop, or tariff price increase on stable consumption compared strictly against
 * comparable historical invoices (same account, location, provider, and physical unit).
 */
export function analyzeConsumptionAnomaly(
  input: AnalyzeConsumptionAnomalyInput
): ConsumptionAnomalyResult | null {
  const { currentInvoice, currentLines, historicalInvoices, historicalLinesByInvoiceId } = input;

  if (isInvoiceExcludedForAnomaly(currentInvoice)) return null;

  const curMonth = parseIssueMonth(currentInvoice.issueDate);
  const curProviderNorm = normalizeSearchText(currentInvoice.providerName);
  const curBuckets = extractUnitBuckets(currentLines);
  if (curBuckets.size === 0) return null;

  const yoyTargetMonth = curMonth ? getPreviousYearMonth(curMonth) : null;

  // Gather comparable prior invoices (same account + location + normalized provider)
  const priorInvoices = historicalInvoices.filter((inv) => {
    if (inv.id === currentInvoice.id) return false;
    if (inv.portalAccountId !== currentInvoice.portalAccountId) return false;
    if (inv.consumptionId !== currentInvoice.consumptionId) return false;
    if (normalizeSearchText(inv.providerName) !== curProviderNorm) return false;
    if (isInvoiceExcludedForAnomaly(inv)) return false;
    const invMonth = parseIssueMonth(inv.issueDate);
    if (curMonth && invMonth && invMonth >= curMonth) return false;
    return true;
  });

  if (priorInvoices.length === 0) return null;

  // Evaluate each physical unit present on the current invoice strictly within its own unit
  const orderedBuckets = Array.from(curBuckets.values()).sort((a, b) => b.valueSum - a.valueSum);

  for (const curBucket of orderedBuckets) {
    const unit = curBucket.unit;
    const yoySamples: UnitBucket[] = [];
    const allSamples: UnitBucket[] = [];

    for (const hInv of priorInvoices) {
      const hLines = getLinesFromSource(historicalLinesByInvoiceId, hInv.id);
      if (hLines.length === 0) continue;
      const hBuckets = extractUnitBuckets(hLines);
      const match = hBuckets.get(unit);
      if (!match) continue;

      allSamples.push(match);
      const hMonth = parseIssueMonth(hInv.issueDate);
      if (yoyTargetMonth && hMonth === yoyTargetMonth) {
        yoySamples.push(match);
      }
    }

    let comparisonBasis: 'yoy' | 'median';
    let baselineQty: number;
    let baselineUnitPrice: number;
    let referencePeriodLabel: string;

    if (yoySamples.length >= 1) {
      comparisonBasis = 'yoy';
      baselineQty = yoySamples.reduce((sum, s) => sum + s.qty, 0);
      const totalVal = yoySamples.reduce((sum, s) => sum + s.valueSum, 0);
      baselineUnitPrice = totalVal / baselineQty;
      referencePeriodLabel = formatMonthLabelRo(yoyTargetMonth!);
    } else if (allSamples.length >= 2) {
      comparisonBasis = 'median';
      baselineQty = median(allSamples.map((s) => s.qty));
      baselineUnitPrice = median(allSamples.map((s) => s.unitPrice));
      referencePeriodLabel = `mediana a ${allSamples.length} perioade anterioare`;
    } else {
      continue; // insufficient comparable data for this unit
    }

    if (baselineQty <= 0 || baselineUnitPrice <= 0) continue;

    const qtyDeltaPct = ((curBucket.qty - baselineQty) / baselineQty) * 100;
    const priceDeltaPct = ((curBucket.unitPrice - baselineUnitPrice) / baselineUnitPrice) * 100;
    const minAbsDelta = getMinAbsDeltaForUnit(unit);
    const qtyAbsDiff = curBucket.qty - baselineQty;

    const basisPhrase =
      comparisonBasis === 'yoy'
        ? `față de ${referencePeriodLabel}`
        : `față de ${referencePeriodLabel}`;

    if (qtyDeltaPct >= 25 && qtyAbsDiff >= minAbsDelta) {
      const pctStr = round1(qtyDeltaPct).toLocaleString('ro-RO');
      const curStr = round2(curBucket.qty).toLocaleString('ro-RO');
      const baseStr = round2(baselineQty).toLocaleString('ro-RO');
      return {
        kind: 'consumption_spike',
        comparisonBasis,
        referencePeriodLabel,
        currentQty: round2(curBucket.qty),
        baselineQty: round2(baselineQty),
        qtyDeltaPct: round1(qtyDeltaPct),
        currentUnitPrice: round4(curBucket.unitPrice),
        baselineUnitPrice: round4(baselineUnitPrice),
        priceDeltaPct: round1(priceDeltaPct),
        unit,
        messageRo: `Consum mai mare cu ${pctStr}% ${basisPhrase} (${curStr} vs. ${baseStr} ${unit}).`
      };
    }

    if (qtyDeltaPct <= -35 && -qtyAbsDiff >= minAbsDelta) {
      const pctStr = round1(Math.abs(qtyDeltaPct)).toLocaleString('ro-RO');
      const curStr = round2(curBucket.qty).toLocaleString('ro-RO');
      const baseStr = round2(baselineQty).toLocaleString('ro-RO');
      return {
        kind: 'consumption_drop',
        comparisonBasis,
        referencePeriodLabel,
        currentQty: round2(curBucket.qty),
        baselineQty: round2(baselineQty),
        qtyDeltaPct: round1(qtyDeltaPct),
        currentUnitPrice: round4(curBucket.unitPrice),
        baselineUnitPrice: round4(baselineUnitPrice),
        priceDeltaPct: round1(priceDeltaPct),
        unit,
        messageRo: `Consum mai mic cu ${pctStr}% ${basisPhrase} (${curStr} vs. ${baseStr} ${unit}).`
      };
    }

    if (Math.abs(qtyDeltaPct) <= 10 && priceDeltaPct >= 15) {
      const pricePctStr = round1(priceDeltaPct).toLocaleString('ro-RO');
      const curPriceStr = round4(curBucket.unitPrice).toLocaleString('ro-RO');
      const basePriceStr = round4(baselineUnitPrice).toLocaleString('ro-RO');
      return {
        kind: 'price_increase_stable_consumption',
        comparisonBasis,
        referencePeriodLabel,
        currentQty: round2(curBucket.qty),
        baselineQty: round2(baselineQty),
        qtyDeltaPct: round1(qtyDeltaPct),
        currentUnitPrice: round4(curBucket.unitPrice),
        baselineUnitPrice: round4(baselineUnitPrice),
        priceDeltaPct: round1(priceDeltaPct),
        unit,
        messageRo: `Tarif unitar mai mare cu ${pricePctStr}% ${basisPhrase} (${curPriceStr} vs. ${basePriceStr} lei/${unit}), la consum stabil.`
      };
    }
  }

  return null;
}
