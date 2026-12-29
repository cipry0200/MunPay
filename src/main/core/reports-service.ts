/**
 * Simplified 2-Axis Monthly & Annual Community Reports Service (`IReportsService`).
 *
 * Supported date axes:
 * - `invoice_month` (`issueDate.slice(0, 7)`)
 * - `payment_date` (`bankConfirmedAt ?? opDate`, in `Europe/Bucharest`; never fabricated)
 *
 * Key financial integrity invariants:
 * - Hidden invoices (`inv.isHidden`) are completely excluded.
 * - Groups & totals are strictly isolated by `(period, portalAccountId, consumptionId)`.
 * - Offsetting pairs (`OFFSETTING_PAIR`, same-month & cross-month) keep BOTH documents
 *   visible with `isOffsettingPair: true`, `paidToConferenceBani: "0"`, `unpaidBani: "0"`.
 * - Unpaired credits (`suma < 0` or `CREDIT_OR_ZERO`) NEVER reduce another church's debt.
 * - Partial payments (`PARTIAL_PAID` or `paidAmountBani > 0`) use exact `BigInt` bani
 *   and flag contradictions via `hasDataContradiction` + `dataContradictionNoteRo`.
 * - Exports UTF-8 BOM CSV with strict formula-injection neutralization on text cells.
 */

import { computeInvoiceAdvanceUsage, getInvoiceAdvanceCoveredBani } from '../../shared/advance';
import { POST_COMMIT_STATUSES, STATUS_PROTECTION_RANK } from '../../shared/fsm';
import { baniToDecimalDot, baniToString, stringToBani } from '../../shared/money';
import type {
  AdvanceAllocation,
  AdvanceReconciliation,
  CommunityReportGroup,
  CommunityReportRow,
  InvoiceRecord,
  MonthlyCommunityReport,
  PaymentTransfer,
  ReportDateAxis
} from '../../shared/types';
import type { ILedgerStore, IReportsService } from '../interfaces';
import { isPersonalScope, toBucharestDateOnly, toBucharestMonth } from './date-utils';
import {
  buildCashierMonthlySummaryData,
  renderCashierMonthlyPdfBuffer,
  type CashierMonthlySummaryData
} from './report-pdf-builder';
import { normalizeMatchText } from './transaction-matcher';

const POST_COMMIT_SET = new Set<string>(POST_COMMIT_STATUSES);
const FORMULA_TRIGGER_RE = /^[=+\-@\t\r]/;

export interface ReportsServiceDeps {
  ledger: ILedgerStore;
  now?: () => Date;
}

/**
 * Neutralizes spreadsheet formula injection on text cells by prefixing `'`
 * when the string begins with `=`, `+`, `-`, `@`, `\t`, or `\r`.
 */
export function neutralizeCsvFormula(value: string): string {
  if (FORMULA_TRIGGER_RE.test(value)) {
    return `'${value}`;
  }
  return value;
}

function escapeCsvCell(value: string): string {
  if (/[",\n\r;]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

function formatTextCell(value: string): string {
  return escapeCsvCell(neutralizeCsvFormula(value));
}

function toMonthPeriod(dateStr: string | null | undefined): string {
  return toBucharestMonth(dateStr);
}

function toDateOnly(dateStr: string | null | undefined): string | null {
  return toBucharestDateOnly(dateStr);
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

interface OffsettingPairInfo {
  counterpartId: string;
  counterpartMonth: string;
}

function referencesInvoice(a: InvoiceRecord, b: InvoiceRecord): boolean {
  const ids = a.offsettingPairInvoiceIds;
  if (!ids || ids.length === 0) return false;
  return ids.includes(b.id) || ids.includes(b.invoiceId);
}

/**
 * Detects confirmed offsetting pairs (`+X` / `-X`) within the same `(portalAccountId, consumptionId)`
 * across ALL non-hidden invoices BEFORE period filtering, handling both same-month and cross-month pairs.
 */
function detectOffsettingPairs(
  visibleInvoices: readonly InvoiceRecord[]
): Map<string, OffsettingPairInfo> {
  const pairs = new Map<string, OffsettingPairInfo>();
  const byLocation = new Map<string, InvoiceRecord[]>();

  for (const inv of visibleInvoices) {
    const locKey = `${inv.portalAccountId}::${inv.consumptionId}`;
    const list = byLocation.get(locKey);
    if (list) list.push(inv);
    else byLocation.set(locKey, [inv]);
  }

  for (const locInvoices of byLocation.values()) {
    // Pass A: explicit `offsettingPairInvoiceIds`
    const byId = new Map(locInvoices.map((i) => [i.id, i]));
    const byRawInvoiceId = new Map(locInvoices.map((i) => [i.invoiceId, i]));

    for (const inv of locInvoices) {
      if (pairs.has(inv.id)) continue;
      if (!inv.offsettingPairInvoiceIds || inv.offsettingPairInvoiceIds.length === 0) continue;

      const invSuma = stringToBani(inv.sumaBani);
      for (const refId of inv.offsettingPairInvoiceIds) {
        const other = byId.get(refId) ?? byRawInvoiceId.get(refId);
        if (!other || other.id === inv.id || pairs.has(other.id)) continue;

        const otherSuma = stringToBani(other.sumaBani);
        const mutual = referencesInvoice(other, inv);
        const offsetsToZero = invSuma + otherSuma === 0n;
        if (mutual || offsetsToZero) {
          pairs.set(inv.id, {
            counterpartId: other.id,
            counterpartMonth: toMonthPeriod(other.issueDate)
          });
          pairs.set(other.id, {
            counterpartId: inv.id,
            counterpartMonth: toMonthPeriod(inv.issueDate)
          });
          break;
        }
      }
    }

    // Pass B: deterministic fallback for unpaired `OFFSETTING_PAIR` rows within same provider
    const byProvider = new Map<string, InvoiceRecord[]>();
    for (const inv of locInvoices) {
      if (pairs.has(inv.id)) continue;
      if (inv.classification !== 'OFFSETTING_PAIR') continue;
      const provKey = normalizeMatchText(inv.providerName);
      const list = byProvider.get(provKey);
      if (list) list.push(inv);
      else byProvider.set(provKey, [inv]);
    }

    for (const provInvoices of byProvider.values()) {
      const sorted = [...provInvoices].sort((a, b) => {
        const dCmp = a.issueDate.localeCompare(b.issueDate);
        if (dCmp !== 0) return dCmp;
        return a.invoiceId.localeCompare(b.invoiceId);
      });

      const positives = sorted.filter((i) => stringToBani(i.sumaBani) > 0n);
      const negatives = sorted.filter((i) => stringToBani(i.sumaBani) < 0n);
      const usedNegatives = new Set<string>();

      for (const pos of positives) {
        const posVal = stringToBani(pos.sumaBani);
        const neg = negatives.find(
          (n) => !usedNegatives.has(n.id) && posVal + stringToBani(n.sumaBani) === 0n
        );
        if (!neg) continue;
        usedNegatives.add(neg.id);
        pairs.set(pos.id, {
          counterpartId: neg.id,
          counterpartMonth: toMonthPeriod(neg.issueDate)
        });
        pairs.set(neg.id, {
          counterpartId: pos.id,
          counterpartMonth: toMonthPeriod(pos.issueDate)
        });
      }
    }
  }

  return pairs;
}

function detectDataContradiction(
  inv: InvoiceRecord,
  suma: bigint,
  portalPaid: bigint,
  portalRemaining: bigint
): { hasDataContradiction: boolean; dataContradictionNoteRo: string | null } {
  const reasons: string[] = [];

  if (portalPaid < 0n) {
    reasons.push('suma plătită negativă');
  }
  if (suma > 0n) {
    if (portalRemaining < 0n) {
      reasons.push('rest de plată negativ');
    }
    if (portalPaid > suma) {
      reasons.push('suma plătită depășește totalul facturii');
    }
    if (portalPaid + portalRemaining !== suma) {
      reasons.push('plătit + rest ≠ total factură');
    }
    if (inv.isPaid && portalRemaining > 0n) {
      reasons.push('marcată achitată dar cu rest > 0');
    }
  }

  if (reasons.length === 0) {
    return { hasDataContradiction: false, dataContradictionNoteRo: null };
  }

  return {
    hasDataContradiction: true,
    dataContradictionNoteRo: `Date contradictorii pe portal: ${reasons.join('; ')}.`
  };
}

export class ReportsService implements IReportsService {
  private readonly ledger: ILedgerStore;
  private readonly now: () => Date;

  constructor(deps: ReportsServiceDeps) {
    this.ledger = deps.ledger;
    this.now = deps.now ?? (() => new Date());
  }

  generateReport(input: {
    axis: ReportDateAxis;
    year?: number | null;
    month?: string | null;
    portalAccountId?: string | null;
    consumptionId?: string | null;
  }): MonthlyCommunityReport {
    const portalAccounts = this.ledger.listPortalAccounts();
    const portalAccountMap = new Map(portalAccounts.map((a) => [a.id, a]));
    const locations = this.ledger.listLocations();
    const locationMap = new Map(locations.map((l) => [`${l.portalAccountId}:${l.consumptionId}`, l]));

    const visibleInvoices = this.ledger.listInvoices().filter((inv) => !inv.isHidden);
    const offsettingPairs = detectOffsettingPairs(visibleInvoices);
    const transfers = this.ledger.listTransfers();
    const activeAdvanceAllocs =
      this.ledger.listAdvanceAllocations?.({ includeReversed: false }) ?? [];
    const activeAdvanceRecons =
      this.ledger.listAdvanceReconciliations?.({ includeReversed: false }) ?? [];
    const allocsByInvoiceId = new Map<string, AdvanceAllocation[]>();
    for (const a of activeAdvanceAllocs) {
      const list = allocsByInvoiceId.get(a.targetInvoiceRecordId);
      if (list) list.push(a);
      else allocsByInvoiceId.set(a.targetInvoiceRecordId, [a]);
    }
    const reconsByInvoiceId = new Map<string, AdvanceReconciliation[]>();
    for (const r of activeAdvanceRecons) {
      if (r.kind !== 'adjustment' || !r.linkedInvoiceRecordId) continue;
      const list = reconsByInvoiceId.get(r.linkedInvoiceRecordId);
      if (list) list.push(r);
      else reconsByInvoiceId.set(r.linkedInvoiceRecordId, [r]);
    }

    const transfersByInvoiceKey = new Map<string, PaymentTransfer[]>();
    for (const t of transfers) {
      const key = `${t.portalAccountId}:${t.consumptionId}:${t.invoiceId}`;
      const list = transfersByInvoiceKey.get(key);
      if (list) list.push(t);
      else transfersByInvoiceKey.set(key, [t]);
    }

    const yearFilter = input.year ?? null;
    const monthFilter = input.month?.trim() || null;
    const accountFilter = input.portalAccountId?.trim() || null;
    const consumptionFilter = input.consumptionId?.trim() || null;

    const matchesPeriodFilter = (period: string): boolean => {
      if (yearFilter !== null && !period.startsWith(`${yearFilter}-`)) return false;
      if (monthFilter !== null && period !== monthFilter) return false;
      return true;
    };

    const rows: CommunityReportRow[] = [];

    for (const inv of visibleInvoices) {
      if (accountFilter && inv.portalAccountId !== accountFilter) continue;
      if (consumptionFilter && inv.consumptionId !== consumptionFilter) continue;

      const portalAccount = portalAccountMap.get(inv.portalAccountId);
      const location = locationMap.get(`${inv.portalAccountId}:${inv.consumptionId}`);
      const isPersonal = isPersonalScope(portalAccount, location);

      const confirmedTransfer = pickBestConfirmedTransfer(
        transfersByInvoiceKey.get(`${inv.portalAccountId}:${inv.consumptionId}:${inv.invoiceId}`) ?? []
      );

      const paidAt = toDateOnly(confirmedTransfer?.bankConfirmedAt ?? inv.opDate ?? null);
      const invoiceMonth = toMonthPeriod(inv.issueDate);
      const period = input.axis === 'invoice_month' ? invoiceMonth : toMonthPeriod(paidAt);

      if (!matchesPeriodFilter(period)) continue;

      const suma = stringToBani(inv.sumaBani);
      const portalPaid = stringToBani(inv.paidAmountBani);
      const portalRemaining = stringToBani(inv.remainingBani);
      let { hasDataContradiction, dataContradictionNoteRo } = detectDataContradiction(
        inv,
        suma,
        portalPaid,
        portalRemaining
      );

      const pairInfo = offsettingPairs.get(inv.id);
      const advanceCovered = getInvoiceAdvanceCoveredBani(inv);
      const invAdvanceUsage = computeInvoiceAdvanceUsage({
        invoiceRecordId: inv.id,
        invoiceGrossBani: suma > 0n ? suma : 0n,
        allocations: allocsByInvoiceId.get(inv.id) ?? [],
        reconciliations: reconsByInvoiceId.get(inv.id) ?? []
      });
      const effectiveAllocatedBani =
        invAdvanceUsage.activeAllocationCount > 0
          ? invAdvanceUsage.activeAllocatedBani
          : advanceCovered;
      const effectiveLinkedAdjBani = invAdvanceUsage.linkedAdjustmentBani;
      const effectiveAdvanceTotalBani = effectiveAllocatedBani + effectiveLinkedAdjBani;
      const hasAdvanceDoubleCountConflict =
        Boolean(inv.advanceDoubleCountingConflict) ||
        invAdvanceUsage.hasDoubleCountingConflict ||
        (suma > 0n && effectiveAdvanceTotalBani > suma);

      let isOffsettingPair = false;
      let isPartialPaid = false;
      let paidToConferenceBani = 0n;
      let coveredByAdvanceBani = 0n;
      let unpaidBani = 0n;
      let statusLabelRo: string;

      if (pairInfo) {
        isOffsettingPair = true;
        paidToConferenceBani = 0n;
        coveredByAdvanceBani = 0n;
        unpaidBani = 0n;
        statusLabelRo =
          pairInfo.counterpartMonth !== invoiceMonth ? 'Compensată (altă lună)' : 'Compensată';
      } else if (suma < 0n || inv.classification === 'CREDIT_OR_ZERO') {
        paidToConferenceBani = 0n;
        coveredByAdvanceBani = 0n;
        unpaidBani = 0n;
        statusLabelRo = 'Credit / stornare';
      } else if (suma === 0n) {
        paidToConferenceBani = 0n;
        coveredByAdvanceBani = 0n;
        unpaidBani = 0n;
        statusLabelRo = 'Credit / stornare';
      } else if (confirmedTransfer !== null) {
        if (effectiveAdvanceTotalBani > 0n) {
          const transferAmt = stringToBani(confirmedTransfer.amountBani);
          paidToConferenceBani = transferAmt < 0n ? 0n : transferAmt > suma ? suma : transferAmt;
          const headroom = suma > paidToConferenceBani ? suma - paidToConferenceBani : 0n;
          coveredByAdvanceBani =
            effectiveAdvanceTotalBani < headroom ? effectiveAdvanceTotalBani : headroom;
          unpaidBani =
            suma > paidToConferenceBani + coveredByAdvanceBani
              ? suma - paidToConferenceBani - coveredByAdvanceBani
              : 0n;
          isPartialPaid = unpaidBani > 0n;
          statusLabelRo =
            unpaidBani === 0n
              ? isPersonal
                ? 'Personal — achitat (cu avans)'
                : 'Achitat (cu avans)'
              : isPersonal
                ? 'Personal — achitat parțial'
                : 'Achitat parțial';
        } else {
          paidToConferenceBani = suma;
          coveredByAdvanceBani = 0n;
          unpaidBani = 0n;
          statusLabelRo = isPersonal ? 'Personal — achitat' : 'Achitat';
        }
      } else if (inv.isPaid) {
        if (effectiveAdvanceTotalBani > 0n) {
          coveredByAdvanceBani =
            effectiveAdvanceTotalBani < suma ? effectiveAdvanceTotalBani : suma;
          paidToConferenceBani = suma > coveredByAdvanceBani ? suma - coveredByAdvanceBani : 0n;
          unpaidBani = 0n;
          statusLabelRo =
            inv.advancePortalPaidConflict && effectiveAllocatedBani > 0n
              ? isPersonal
                ? 'Personal — achitat (verifică avans)'
                : 'Achitat (verifică avans)'
              : isPersonal
                ? 'Personal — acoperită din avans'
                : 'Acoperită din avans';
        } else {
          paidToConferenceBani = suma;
          coveredByAdvanceBani = 0n;
          unpaidBani = 0n;
          statusLabelRo = isPersonal ? 'Personal — achitat' : 'Achitat';
        }
      } else if (effectiveAdvanceTotalBani > 0n) {
        const clampedPaid = portalPaid < 0n ? 0n : portalPaid > suma ? suma : portalPaid;
        paidToConferenceBani = clampedPaid;
        const headroom = suma > clampedPaid ? suma - clampedPaid : 0n;
        coveredByAdvanceBani =
          effectiveAdvanceTotalBani < headroom ? effectiveAdvanceTotalBani : headroom;
        unpaidBani =
          suma > clampedPaid + coveredByAdvanceBani
            ? suma - clampedPaid - coveredByAdvanceBani
            : 0n;
        isPartialPaid = unpaidBani > 0n;
        statusLabelRo =
          unpaidBani === 0n
            ? isPersonal
              ? 'Personal — acoperită din avans'
              : 'Acoperită din avans'
            : isPersonal
              ? 'Personal — parțial din avans'
              : 'Parțial din avans';
      } else if (inv.classification === 'PARTIAL_PAID' || portalPaid > 0n) {
        isPartialPaid = true;
        const clampedPaid = portalPaid < 0n ? 0n : portalPaid > suma ? suma : portalPaid;
        const clampedRemaining =
          !hasDataContradiction && portalRemaining >= 0n && portalRemaining <= suma
            ? portalRemaining
            : suma - clampedPaid;
        paidToConferenceBani = clampedPaid;
        coveredByAdvanceBani = 0n;
        unpaidBani = clampedRemaining;
        statusLabelRo = isPersonal ? 'Personal — achitat parțial' : 'Achitat parțial';
      } else {
        paidToConferenceBani = 0n;
        coveredByAdvanceBani = 0n;
        unpaidBani = suma;
        if (isPersonal) {
          statusLabelRo = 'Personal — de plată';
        } else if (inv.classification === 'BLOCKED_RULE') {
          statusLabelRo = 'Blocat (regulă locație)';
        } else {
          statusLabelRo = 'De plată';
        }
      }

      if (hasAdvanceDoubleCountConflict && !isOffsettingPair) {
        const advConflictNote =
          'Conflict de dublă scădere din avans (alocări și/sau ajustări legate depășesc valoarea facturii sau se suprapun pe aceeași sursă). Verifică istoricul avansului.';
        hasDataContradiction = true;
        dataContradictionNoteRo = dataContradictionNoteRo
          ? `${dataContradictionNoteRo} ${advConflictNote}`
          : advConflictNote;
      }

      if (hasDataContradiction && !isOffsettingPair) {
        statusLabelRo = `${statusLabelRo} (date contradictorii)`;
      }

      rows.push({
        period,
        portalAccountId: inv.portalAccountId,
        consumptionId: inv.consumptionId,
        locationName: location?.name || inv.locationName,
        invoiceRecordId: inv.id,
        invoiceNumber: inv.invoiceNumber,
        providerName: inv.providerName,
        invoiceMonth,
        issueDate: inv.issueDate,
        dueDate: inv.dueDate,
        paidAt,
        invoiceAmountBani: inv.sumaBani,
        paidToConferenceBani: baniToString(paidToConferenceBani),
        coveredByAdvanceBani: baniToString(coveredByAdvanceBani),
        unpaidBani: baniToString(unpaidBani),
        isPersonalLocation: isPersonal,
        isOffsettingPair,
        isPartialPaid,
        hasDataContradiction,
        dataContradictionNoteRo,
        statusLabelRo
      });
    }

    rows.sort((a, b) => {
      const pCmp =
        a.period === b.period
          ? 0
          : a.period === 'nedatat'
            ? 1
            : b.period === 'nedatat'
              ? -1
              : a.period.localeCompare(b.period);
      if (pCmp !== 0) return pCmp;
      const locCmp = a.locationName.localeCompare(b.locationName, 'ro');
      if (locCmp !== 0) return locCmp;
      const accCmp = a.portalAccountId.localeCompare(b.portalAccountId);
      if (accCmp !== 0) return accCmp;
      const dateCmp = a.issueDate.localeCompare(b.issueDate);
      if (dateCmp !== 0) return dateCmp;
      return a.invoiceNumber.localeCompare(b.invoiceNumber);
    });

    const groupAccum = new Map<
      string,
      {
        period: string;
        portalAccountId: string;
        consumptionId: string;
        locationName: string;
        invoiceCount: number;
        invoiced: bigint;
        paidToConference: bigint;
        coveredByAdvance: bigint;
        unpaid: bigint;
      }
    >();

    let totalInvoiced = 0n;
    let totalPaidToConference = 0n;
    let totalCoveredByAdvance = 0n;
    let totalUnpaid = 0n;

    for (const row of rows) {
      const invAmt = stringToBani(row.invoiceAmountBani);
      const paidAmt = stringToBani(row.paidToConferenceBani);
      const advanceAmt = stringToBani(row.coveredByAdvanceBani ?? '0');
      const unpaidAmt = stringToBani(row.unpaidBani);

      totalInvoiced += invAmt;
      totalPaidToConference += paidAmt;
      totalCoveredByAdvance += advanceAmt;
      totalUnpaid += unpaidAmt;

      const key = `${row.period}::${row.portalAccountId}::${row.consumptionId}`;
      let group = groupAccum.get(key);
      if (!group) {
        group = {
          period: row.period,
          portalAccountId: row.portalAccountId,
          consumptionId: row.consumptionId,
          locationName: row.locationName,
          invoiceCount: 0,
          invoiced: 0n,
          paidToConference: 0n,
          coveredByAdvance: 0n,
          unpaid: 0n
        };
        groupAccum.set(key, group);
      }

      group.invoiceCount += 1;
      group.invoiced += invAmt;
      group.paidToConference += paidAmt;
      group.coveredByAdvance += advanceAmt;
      group.unpaid += unpaidAmt;
    }

    const groups: CommunityReportGroup[] = Array.from(groupAccum.values())
      .sort((a, b) => {
        const pCmp =
          a.period === b.period
            ? 0
            : a.period === 'nedatat'
              ? 1
              : b.period === 'nedatat'
                ? -1
                : a.period.localeCompare(b.period);
        if (pCmp !== 0) return pCmp;
        const locCmp = a.locationName.localeCompare(b.locationName, 'ro');
        if (locCmp !== 0) return locCmp;
        return a.portalAccountId.localeCompare(b.portalAccountId);
      })
      .map((g) => ({
        period: g.period,
        portalAccountId: g.portalAccountId,
        consumptionId: g.consumptionId,
        locationName: g.locationName,
        invoiceCount: g.invoiceCount,
        invoicedBani: baniToString(g.invoiced),
        paidToConferenceBani: baniToString(g.paidToConference),
        coveredByAdvanceBani: baniToString(g.coveredByAdvance),
        unpaidBani: baniToString(g.unpaid)
      }));

    return {
      axis: input.axis,
      year: yearFilter,
      month: monthFilter,
      consumptionId: consumptionFilter,
      generatedAt: this.now().toISOString(),
      rows,
      groups,
      totals: {
        invoiceCount: rows.length,
        invoicedBani: baniToString(totalInvoiced),
        paidToConferenceBani: baniToString(totalPaidToConference),
        coveredByAdvanceBani: baniToString(totalCoveredByAdvance),
        unpaidBani: baniToString(totalUnpaid)
      }
    };
  }

  exportReportCsv(report: MonthlyCommunityReport): string {
    const headers = [
      'Perioada',
      'Locatie',
      'ID Consum',
      'Furnizor',
      'Nr Factura',
      'Luna Factura',
      'Data Emitere',
      'Data Scadenta',
      'Data Platii',
      'Suma Factura (RON)',
      'Platit Conferintei (RON)',
      'Acoperit din avans (RON)',
      'Neachitat (RON)',
      'Personal',
      'Status'
    ];

    const lines: string[] = [headers.map(formatTextCell).join(',')];

    for (const row of report.rows) {
      const cells = [
        formatTextCell(row.period),
        formatTextCell(row.locationName),
        formatTextCell(row.consumptionId),
        formatTextCell(row.providerName),
        formatTextCell(row.invoiceNumber),
        formatTextCell(row.invoiceMonth),
        formatTextCell(row.issueDate),
        formatTextCell(row.dueDate ?? ''),
        formatTextCell(row.paidAt ?? ''),
        baniToDecimalDot(stringToBani(row.invoiceAmountBani)),
        baniToDecimalDot(stringToBani(row.paidToConferenceBani)),
        baniToDecimalDot(stringToBani(row.coveredByAdvanceBani ?? '0')),
        baniToDecimalDot(stringToBani(row.unpaidBani)),
        formatTextCell(row.isPersonalLocation ? 'Da' : 'Nu'),
        formatTextCell(row.statusLabelRo)
      ];
      lines.push(cells.join(','));
    }

    return `\uFEFF${lines.join('\r\n')}\r\n`;
  }

  buildCashierMonthlyPdfData(input: {
    axis: ReportDateAxis;
    year?: number | null;
    month?: string | null;
    portalAccountId?: string | null;
    consumptionId?: string | null;
  }): { summary: CashierMonthlySummaryData; pdfBuffer: Buffer } {
    const report = this.generateReport(input);
    const transfers = this.ledger.listTransfers();
    const locations = this.ledger.listLocations();
    const summary = buildCashierMonthlySummaryData(report, transfers, locations);
    const pdfBuffer = renderCashierMonthlyPdfBuffer(summary);
    return { summary, pdfBuffer };
  }
}
