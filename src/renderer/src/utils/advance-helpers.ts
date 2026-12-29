/**
 * Pure renderer-side helpers for Advance allocation summaries, portal proof candidates,
 * O(N + S) strip classification, pending portal proof checks, and demo recomputation.
 * All monetary arithmetic uses exact `bigint` bani — never floating-point numbers.
 */

import {
  computeInvoiceAdvanceUsage,
  getInvoiceNetToPayBani,
  isInvoiceFullyCoveredByAdvance,
  normalizeAdvanceProviderKey,
  normalizeCif,
  pickActiveAdvanceCheckpoint
} from '@shared/advance';
import { baniToString, formatRon, stringToBani } from '@shared/money';
import type {
  AdvanceAllocation,
  AdvanceReconciliation,
  AdvanceSource,
  InvoiceRecord
} from '@shared/types';

function safeBani(value: string | null | undefined): bigint {
  if (!value || !value.trim()) return 0n;
  try {
    return stringToBani(value);
  } catch {
    return 0n;
  }
}

export function isPortalSafeDocFile(fileNameOrPath: string): boolean {
  const lower = fileNameOrPath.trim().toLowerCase();
  return (
    lower.endsWith('.pdf') ||
    lower.endsWith('.jpg') ||
    lower.endsWith('.jpeg') ||
    lower.endsWith('.png')
  );
}

// ---------------------------------------------------------------------------
// 1. Batch advance allocation summary formatter (Romanian, integral vs partial)
// ---------------------------------------------------------------------------

export interface BatchAdvanceAllocationResultLike {
  allocations: readonly Pick<AdvanceAllocation, 'targetInvoiceRecordId' | 'allocatedBani'>[];
  skippedInvoiceIds: readonly string[];
}

export interface BatchAdvanceAllocationSummaryOptions {
  /**
   * Optional invoice lookup for computing exact integral vs partial counts and
   * remaining bank transfer amounts.
   * Defaults to `'pre_allocation'` (invoices as they were right before the batch ran).
   */
  invoices?: readonly Pick<
    InvoiceRecord,
    'id' | 'remainingBani' | 'advanceCoveredBani' | 'netToPayBani' | 'isPaid'
  >[];
  invoiceTiming?: 'pre_allocation' | 'post_allocation';
}

function formatInvoiceNoun(count: number): string {
  return count === 1 ? '1 factură' : `${count} facturi`;
}

function formatCoveredWord(count: number): string {
  return count === 1 ? 'acoperită' : 'acoperite';
}

function formatSkippedSuffix(skippedCount: number): string {
  if (skippedCount <= 0) return '';
  return skippedCount === 1
    ? '1 factură neacoperită / omisă'
    : `${skippedCount} facturi neacoperite / omise`;
}

export function formatBatchAdvanceAllocationSummaryRo(
  result: BatchAdvanceAllocationResultLike,
  options?: BatchAdvanceAllocationSummaryOptions
): string {
  const allocations = result.allocations;
  const skippedCount = result.skippedInvoiceIds.length;

  if (allocations.length === 0) {
    if (skippedCount > 0) {
      return `Nicio factură nu a fost acoperită din avans (${formatSkippedSuffix(skippedCount)}).`;
    }
    return 'Nicio factură nu a fost acoperită din avans.';
  }

  const invById = new Map<
    string,
    Pick<InvoiceRecord, 'id' | 'remainingBani' | 'advanceCoveredBani' | 'netToPayBani' | 'isPaid'>
  >();
  if (options?.invoices) {
    for (const inv of options.invoices) {
      invById.set(inv.id, inv);
    }
  }

  const timing = options?.invoiceTiming ?? 'pre_allocation';
  let integralCount = 0;
  let integralTotalBani = 0n;
  let partialCount = 0;
  let partialAllocatedBani = 0n;
  let partialBankRemainingBani = 0n;
  let unknownCount = 0;
  let unknownTotalBani = 0n;

  for (const alloc of allocations) {
    const allocBani = safeBani(alloc.allocatedBani);
    const inv = invById.get(alloc.targetInvoiceRecordId);
    if (!inv) {
      unknownCount += 1;
      unknownTotalBani += allocBani;
      continue;
    }

    const netBani = getInvoiceNetToPayBani(inv);
    if (timing === 'post_allocation') {
      if (netBani === 0n) {
        integralCount += 1;
        integralTotalBani += allocBani;
      } else {
        partialCount += 1;
        partialAllocatedBani += allocBani;
        partialBankRemainingBani += netBani;
      }
    } else {
      const bankRemaining = netBani > allocBani ? netBani - allocBani : 0n;
      if (bankRemaining === 0n) {
        integralCount += 1;
        integralTotalBani += allocBani;
      } else {
        partialCount += 1;
        partialAllocatedBani += allocBani;
        partialBankRemainingBani += bankRemaining;
      }
    }
  }

  const segments: string[] = [];
  if (integralCount > 0) {
    segments.push(
      `${formatInvoiceNoun(integralCount)} ${formatCoveredWord(integralCount)} integral din avans (${formatRon(integralTotalBani)})`
    );
  }
  if (partialCount > 0) {
    segments.push(
      `${formatInvoiceNoun(partialCount)} ${formatCoveredWord(partialCount)} parțial din avans (${formatRon(partialAllocatedBani)} · rest de transferat prin bancă: ${formatRon(partialBankRemainingBani)})`
    );
  }
  if (unknownCount > 0) {
    segments.push(
      `${formatInvoiceNoun(unknownCount)} ${formatCoveredWord(unknownCount)} din avans (${formatRon(unknownTotalBani)})`
    );
  }

  let body = segments.join(' și ');
  if (skippedCount > 0) {
    body += ` · ${formatSkippedSuffix(skippedCount)}`;
  }
  return `${body}.`;
}

// ---------------------------------------------------------------------------
// 2. Portal proof candidates across ALL active advance sources for an invoice
// ---------------------------------------------------------------------------

export interface AdvancePortalProofCandidate {
  reconciliationId: string;
  sourceId: string;
  sourceLabel: string;
  fileName: string;
  effectiveDate: string;
  isPortalSafe: boolean;
  note: string;
}

function formatSourceLabel(
  sourceId: string,
  sourceById: ReadonlyMap<
    string,
    Pick<
      AdvanceSource,
      'id' | 'providerName' | 'locationName' | 'sourceInvoiceNumber' | 'sourceKind' | 'status'
    >
  >
): string {
  const src = sourceById.get(sourceId);
  if (!src) return sourceId;
  const parts: string[] = [];
  if (src.sourceKind === 'invoice_paid' && src.sourceInvoiceNumber.trim()) {
    parts.push(`Factura ${src.sourceInvoiceNumber.trim()}`);
  } else {
    parts.push('Avans contabilitate');
  }
  if (src.providerName.trim()) {
    parts.push(src.providerName.trim());
  } else if (src.locationName.trim()) {
    parts.push(src.locationName.trim());
  }
  return parts.join(' · ');
}

export function collectAdvancePortalProofCandidates(
  invoice: Pick<InvoiceRecord, 'id'>,
  allocations: readonly Pick<
    AdvanceAllocation,
    'advanceSourceId' | 'targetInvoiceRecordId' | 'status'
  >[],
  reconciliations: readonly Pick<
    AdvanceReconciliation,
    | 'id'
    | 'advanceSourceId'
    | 'documentRelPath'
    | 'documentFileName'
    | 'effectiveDate'
    | 'note'
    | 'status'
    | 'createdAt'
  >[],
  sources?: readonly Pick<
    AdvanceSource,
    'id' | 'providerName' | 'locationName' | 'sourceInvoiceNumber' | 'sourceKind' | 'status'
  >[]
): AdvancePortalProofCandidate[] {
  const sourceById = new Map<
    string,
    Pick<
      AdvanceSource,
      'id' | 'providerName' | 'locationName' | 'sourceInvoiceNumber' | 'sourceKind' | 'status'
    >
  >();
  if (sources) {
    for (const src of sources) {
      sourceById.set(src.id, src);
    }
  }

  const activeSourceIds = new Set<string>();
  for (const alloc of allocations) {
    if (alloc.status !== 'active' || alloc.targetInvoiceRecordId !== invoice.id) continue;
    if (sources) {
      const src = sourceById.get(alloc.advanceSourceId);
      if (!src || src.status !== 'active') continue;
    }
    activeSourceIds.add(alloc.advanceSourceId);
  }

  if (activeSourceIds.size === 0) return [];

  const seenRecIds = new Set<string>();
  const candidates: Array<AdvancePortalProofCandidate & { createdAt: string }> = [];

  for (const rec of reconciliations) {
    if (rec.status !== 'active') continue;
    if (!activeSourceIds.has(rec.advanceSourceId)) continue;
    if (seenRecIds.has(rec.id)) continue;

    const relPath = (rec.documentRelPath ?? '').trim();
    if (!relPath) continue;
    const fileName = (rec.documentFileName ?? '').trim() || relPath.split(/[\\/]/).pop() || '';
    if (!fileName) continue;

    seenRecIds.add(rec.id);
    candidates.push({
      reconciliationId: rec.id,
      sourceId: rec.advanceSourceId,
      sourceLabel: formatSourceLabel(rec.advanceSourceId, sourceById),
      fileName,
      effectiveDate: rec.effectiveDate,
      isPortalSafe: isPortalSafeDocFile(fileName) && isPortalSafeDocFile(relPath),
      note: rec.note ?? '',
      createdAt: rec.createdAt ?? ''
    });
  }

  candidates.sort((a, b) => {
    if (a.isPortalSafe !== b.isPortalSafe) return a.isPortalSafe ? -1 : 1;
    const dateDiff = b.effectiveDate.localeCompare(a.effectiveDate);
    if (dateDiff !== 0) return dateDiff;
    const createdDiff = b.createdAt.localeCompare(a.createdAt);
    if (createdDiff !== 0) return createdDiff;
    const labelDiff = a.sourceLabel.localeCompare(b.sourceLabel, 'ro');
    if (labelDiff !== 0) return labelDiff;
    const fileDiff = a.fileName.localeCompare(b.fileName, 'ro');
    if (fileDiff !== 0) return fileDiff;
    return a.reconciliationId.localeCompare(b.reconciliationId);
  });

  return candidates.map(({ createdAt: _createdAt, ...item }) => item);
}

// ---------------------------------------------------------------------------
// 3. O(N + S) Advance summary strip classifier
// ---------------------------------------------------------------------------

export type AdvanceStripState = 'active' | 'low_balance' | 'exhausted';

export interface AdvanceStripSourceItem {
  source: AdvanceSource;
  state: AdvanceStripState;
  isExhausted: boolean;
  isLow: boolean;
  remainingBani: string;
  oldestUnpaidInvoice: InvoiceRecord | null;
}

function isOlderInvoice(candidate: InvoiceRecord, current: InvoiceRecord): boolean {
  const cDate = candidate.issueDate || '9999-99-99';
  const curDate = current.issueDate || '9999-99-99';
  if (cDate !== curDate) return cDate < curDate;
  const numDiff = candidate.invoiceNumber.localeCompare(current.invoiceNumber, 'ro');
  if (numDiff !== 0) return numDiff < 0;
  return candidate.id.localeCompare(current.id) < 0;
}

export function classifyAdvanceStripSources(
  sources: readonly AdvanceSource[],
  invoices: readonly InvoiceRecord[],
  allowedPortalAccountIds?: ReadonlySet<string>
): AdvanceStripSourceItem[] {
  // Single pass O(N): map oldest eligible unpaid invoice per account|location with
  // exact parity to `doesAdvanceSourceMatchProvider` (CIF, legal-suffix name, wildcard).
  const oldestByCif = new Map<string, InvoiceRecord>();
  const oldestByNameNoCif = new Map<string, InvoiceRecord>();
  const oldestByNameAny = new Map<string, InvoiceRecord>();
  const oldestWildcard = new Map<string, InvoiceRecord>();

  const updateOldest = (map: Map<string, InvoiceRecord>, key: string, inv: InvoiceRecord) => {
    const existing = map.get(key);
    if (!existing || isOlderInvoice(inv, existing)) {
      map.set(key, inv);
    }
  };

  for (const inv of invoices) {
    if (inv.isHidden || inv.isPaid || inv.activeTransferId) continue;
    if (getInvoiceNetToPayBani(inv) <= 0n) continue;

    const locPrefix = `${inv.portalAccountId}|${inv.consumptionId}`;
    const tgtCif = normalizeCif(inv.cif);
    const tgtNameKey = normalizeAdvanceProviderKey(inv.providerName);

    updateOldest(oldestWildcard, `${locPrefix}|*`, inv);
    if (tgtCif) {
      updateOldest(oldestByCif, `${locPrefix}|${tgtCif}`, inv);
    }
    if (tgtNameKey) {
      updateOldest(oldestByNameAny, `${locPrefix}|${tgtNameKey}`, inv);
      if (!tgtCif) {
        updateOldest(oldestByNameNoCif, `${locPrefix}|${tgtNameKey}`, inv);
      }
    }
  }

  // Single pass O(S): classify each active advance source
  const items: AdvanceStripSourceItem[] = [];
  for (const source of sources) {
    if (source.status !== 'active') continue;
    if (
      allowedPortalAccountIds &&
      allowedPortalAccountIds.size > 0 &&
      !allowedPortalAccountIds.has(source.portalAccountId)
    ) {
      continue;
    }

    const locPrefix = `${source.portalAccountId}|${source.consumptionId}`;
    const rawSrcName = (source.providerName ?? '').trim();
    const rawSrcCif = (source.providerCif ?? '').trim();
    const srcCif = normalizeCif(source.providerCif);
    const srcNameKey = normalizeAdvanceProviderKey(source.providerName);

    let oldestUnpaidInvoice: InvoiceRecord | null = null;
    if (!rawSrcName && !rawSrcCif) {
      oldestUnpaidInvoice = oldestWildcard.get(`${locPrefix}|*`) ?? null;
    } else if (srcCif) {
      const byCif = oldestByCif.get(`${locPrefix}|${srcCif}`) ?? null;
      const byNameNoCif = srcNameKey
        ? oldestByNameNoCif.get(`${locPrefix}|${srcNameKey}`) ?? null
        : null;
      if (byCif && byNameNoCif) {
        oldestUnpaidInvoice = isOlderInvoice(byCif, byNameNoCif) ? byCif : byNameNoCif;
      } else {
        oldestUnpaidInvoice = byCif ?? byNameNoCif;
      }
    } else if (srcNameKey) {
      oldestUnpaidInvoice = oldestByNameAny.get(`${locPrefix}|${srcNameKey}`) ?? null;
    }

    const remainingBig = safeBani(source.remainingBani);
    const clampedRemaining = remainingBig > 0n ? remainingBig : 0n;
    const anchorBig = safeBani(source.anchorBalanceBani ?? source.initialAmountBani);
    const isExhausted = clampedRemaining === 0n;
    const belowTwentyPercent = !isExhausted && anchorBig > 0n && clampedRemaining * 5n < anchorBig;
    const belowOldestInvoice =
      !isExhausted &&
      oldestUnpaidInvoice !== null &&
      clampedRemaining < getInvoiceNetToPayBani(oldestUnpaidInvoice);
    const isLow = belowTwentyPercent || belowOldestInvoice;
    const state: AdvanceStripState = isExhausted
      ? 'exhausted'
      : isLow
        ? 'low_balance'
        : 'active';

    items.push({
      source,
      state,
      isExhausted,
      isLow,
      remainingBani: baniToString(clampedRemaining),
      oldestUnpaidInvoice
    });
  }

  return items;
}

// ---------------------------------------------------------------------------
// 4. Fully covered by advance & still missing portal proof
// ---------------------------------------------------------------------------

export function isAdvanceFullyCoveredMissingPortalProof(
  inv: Pick<
    InvoiceRecord,
    | 'isPaid'
    | 'isHidden'
    | 'documentsBlobId'
    | 'remainingBani'
    | 'advanceCoveredBani'
    | 'netToPayBani'
    | 'advanceOverAllocated'
  >
): boolean {
  return (
    isInvoiceFullyCoveredByAdvance(inv) &&
    !inv.isPaid &&
    !inv.isHidden &&
    inv.documentsBlobId === null
  );
}

/**
 * Returns advance-covered unpaid invoices missing a portal proof, while excluding
 * invoices where EVERY active advance allocation covering them is already pre-cutoff
 * under an active `cutoff_date` checkpoint (settled in accounting's periodic table).
 */
export function collectAdvancePendingPortalInvoices(
  invoices: readonly InvoiceRecord[],
  allocations?: readonly Pick<
    AdvanceAllocation,
    'advanceSourceId' | 'targetInvoiceRecordId' | 'status'
  >[],
  reconciliations?: readonly AdvanceReconciliation[]
): InvoiceRecord[] {
  const candidates = invoices.filter((inv) => isAdvanceFullyCoveredMissingPortalProof(inv));
  if (
    candidates.length === 0 ||
    !allocations ||
    allocations.length === 0 ||
    !reconciliations ||
    reconciliations.length === 0
  ) {
    return candidates;
  }

  const recsBySource = new Map<string, AdvanceReconciliation[]>();
  for (const r of reconciliations) {
    const list = recsBySource.get(r.advanceSourceId);
    if (list) list.push(r);
    else recsBySource.set(r.advanceSourceId, [r]);
  }
  const activeCheckpointBySource = new Map<string, AdvanceReconciliation | null>();
  for (const [sourceId, recs] of recsBySource.entries()) {
    activeCheckpointBySource.set(sourceId, pickActiveAdvanceCheckpoint(recs));
  }

  const allocsByInvoice = new Map<string, string[]>();
  for (const a of allocations) {
    if (a.status !== 'active') continue;
    const list = allocsByInvoice.get(a.targetInvoiceRecordId);
    if (list) list.push(a.advanceSourceId);
    else allocsByInvoice.set(a.targetInvoiceRecordId, [a.advanceSourceId]);
  }

  return candidates.filter((inv) => {
    const sourceIds = allocsByInvoice.get(inv.id);
    if (!sourceIds || sourceIds.length === 0 || !inv.issueDate) return true;
    const allPreCutoff = sourceIds.every((sid) => {
      const cp = activeCheckpointBySource.get(sid) ?? null;
      return Boolean(cp && cp.cutoffMode === 'cutoff_date' && inv.issueDate <= cp.effectiveDate);
    });
    return !allPreCutoff;
  });
}

// ---------------------------------------------------------------------------
// 5. Pure helper for demo mode invoice recomputation with advances
// ---------------------------------------------------------------------------

export function recomputeDemoInvoicesWithAdvances(
  invoices: readonly InvoiceRecord[],
  sources: readonly Pick<AdvanceSource, 'id' | 'status'>[],
  allocations: readonly Pick<
    AdvanceAllocation,
    | 'advanceSourceId'
    | 'targetInvoiceRecordId'
    | 'allocatedBani'
    | 'status'
    | 'portalBlobId'
    | 'portalVerifiedAt'
  >[],
  reconciliations: readonly AdvanceReconciliation[] = []
): InvoiceRecord[] {
  const activeSourceIds = new Set(sources.filter((s) => s.status === 'active').map((s) => s.id));
  const recsBySource = new Map<string, AdvanceReconciliation[]>();
  for (const r of reconciliations) {
    const list = recsBySource.get(r.advanceSourceId);
    if (list) list.push(r);
    else recsBySource.set(r.advanceSourceId, [r]);
  }
  const activeCheckpointBySource = new Map<string, AdvanceReconciliation>();
  for (const [sid, list] of recsBySource.entries()) {
    const cp = pickActiveAdvanceCheckpoint(list);
    if (cp) activeCheckpointBySource.set(sid, cp);
  }

  const coveredByInv = new Map<string, bigint>();
  const allocsByInv = new Map<
    string,
    Array<
      Pick<
        AdvanceAllocation,
        | 'advanceSourceId'
        | 'targetInvoiceRecordId'
        | 'allocatedBani'
        | 'status'
        | 'portalBlobId'
        | 'portalVerifiedAt'
      >
    >
  >();
  for (const a of allocations) {
    if (a.status !== 'active' || !activeSourceIds.has(a.advanceSourceId)) continue;
    const prev = coveredByInv.get(a.targetInvoiceRecordId) ?? 0n;
    coveredByInv.set(a.targetInvoiceRecordId, prev + safeBani(a.allocatedBani));
    const list = allocsByInv.get(a.targetInvoiceRecordId);
    if (list) list.push(a);
    else allocsByInv.set(a.targetInvoiceRecordId, [a]);
  }

  const recsByInv = new Map<string, AdvanceReconciliation[]>();
  for (const r of reconciliations) {
    if (r.status !== 'active' || r.kind !== 'adjustment' || !r.linkedInvoiceRecordId) continue;
    if (!activeSourceIds.has(r.advanceSourceId)) continue;
    const list = recsByInv.get(r.linkedInvoiceRecordId);
    if (list) list.push(r);
    else recsByInv.set(r.linkedInvoiceRecordId, [r]);
  }

  return invoices.map((inv) => {
    const covered = coveredByInv.get(inv.id) ?? 0n;
    const invAllocs = allocsByInv.get(inv.id) ?? [];
    const invLinkedRecs = recsByInv.get(inv.id) ?? [];
    const remaining = safeBani(inv.remainingBani);
    const overAllocated = !inv.isPaid && remaining > 0n && covered > remaining;
    const netToPay = inv.isPaid ? 0n : remaining > covered ? remaining - covered : 0n;
    const usage =
      invAllocs.length > 0 || invLinkedRecs.length > 0
        ? computeInvoiceAdvanceUsage({
            invoiceRecordId: inv.id,
            invoiceGrossBani: inv.sumaBani,
            allocations: invAllocs,
            reconciliations: invLinkedRecs
          })
        : null;

    let portalPaidConflict = false;
    if (inv.isPaid && covered > 0n) {
      portalPaidConflict = invAllocs.some((a) => {
        if (a.portalBlobId || a.portalVerifiedAt) return false;
        const cp = activeCheckpointBySource.get(a.advanceSourceId);
        if (cp && cp.cutoffMode === 'cutoff_date' && (inv.issueDate ?? '') <= cp.effectiveDate) {
          return false;
        }
        return true;
      });
    }

    const verifiedAlloc = invAllocs.find((a) => a.portalBlobId || a.portalVerifiedAt);
    return {
      ...inv,
      advanceCoveredBani: baniToString(covered),
      netToPayBani: baniToString(netToPay),
      advanceOverAllocated: overAllocated,
      advancePortalPaidConflict: portalPaidConflict,
      advanceDoubleCountingConflict: usage?.hasDoubleCountingConflict ?? false,
      advancePortalBlobId: verifiedAlloc?.portalBlobId ?? inv.advancePortalBlobId ?? null,
      advancePortalVerifiedAt:
        verifiedAlloc?.portalVerifiedAt ?? inv.advancePortalVerifiedAt ?? null
    };
  });
}
