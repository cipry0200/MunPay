import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  Calendar,
  CheckCircle2,
  ChevronDown,
  Coins,
  FileSpreadsheet,
  FileUp,
  Info,
  Layers,
  Lock,
  Paperclip,
  Plus,
  RotateCcw,
  Wallet,
  X
} from 'lucide-react';
import {
  computeInvoiceAdvanceUsage,
  doesAdvanceSourceMatchProvider,
  getAllocationUndoLockReason,
  getInvoiceAdvanceCoveredBani,
  getInvoiceNetToPayBani,
  isAllocationIncludedInAnchor,
  parseNonNegativeRonInputToBani,
  parseRonInputToBani
} from '@shared/advance';
import { baniToString, formatRon, stringToBani } from '@shared/money';
import type {
  AdvanceAllocation,
  AdvanceCutoffMode,
  AdvanceReconciliation,
  AdvanceSource,
  AdvanceSourceKind,
  ChurchLocation,
  InvoiceRecord,
  UploadAdvancePortalProofResult,
  VerifyAdvancePortalProofResult
} from '@shared/types';
import { AdvanceFisaCard } from '@renderer/src/components/AdvanceFisaCard';
import {
  collectAdvancePortalProofCandidates,
  isPortalSafeDocFile
} from '@renderer/src/utils/advance-helpers';
import { formatRoDate, splitFriendlyError } from '@renderer/src/utils/formatters';

export type AlocaAvansModalMode =
  | { kind: 'allocate'; invoice: InvoiceRecord }
  | { kind: 'allocate_batch'; invoices: InvoiceRecord[] }
  | { kind: 'create_source'; invoice: InvoiceRecord }
  | {
      kind: 'manage_location';
      portalAccountId: string;
      consumptionId: string;
      locationName: string;
      focusSourceId?: string;
    }
  | { kind: 'upload_advance_proof'; invoice: InvoiceRecord };

export interface AlocaAvansModalProps {
  mode: AlocaAvansModalMode;
  invoices: InvoiceRecord[];
  locations: ChurchLocation[];
  advanceSources: AdvanceSource[];
  advanceAllocations: AdvanceAllocation[];
  advanceReconciliations?: AdvanceReconciliation[];
  onCreateSource: (input: {
    portalAccountId: string;
    consumptionId: string;
    locationName?: string;
    providerName?: string;
    allowAnyProvider?: boolean;
    sourceKind: AdvanceSourceKind;
    sourceInvoiceRecordId?: string;
    sourceInvoiceNumber?: string;
    initialAmountBani: string;
    note?: string;
    initialCheckpoint?: {
      cutoffMode: AdvanceCutoffMode;
      effectiveDate: string;
      confirmedBalanceBani: string;
      sourceDocumentPath?: string;
      note?: string;
    };
  }) => Promise<AdvanceSource>;
  onArchiveSource: (advanceSourceId: string) => Promise<AdvanceSource>;
  onAllocate: (input: {
    advanceSourceId: string;
    targetInvoiceRecordId: string;
    allocatedBani: string;
    note?: string;
  }) => Promise<{ source: AdvanceSource; allocation: AdvanceAllocation }>;
  onAllocateBatch?: (input: {
    advanceSourceId: string;
    items: Array<{ targetInvoiceRecordId: string; allocatedBani?: string }>;
    note?: string;
  }) => Promise<{
    source: AdvanceSource;
    allocations: AdvanceAllocation[];
    skippedInvoiceIds: string[];
  }>;
  onReverseAllocation: (input: {
    allocationId: string;
    note?: string;
  }) => Promise<{ source: AdvanceSource; allocation: AdvanceAllocation }>;
  onRecordCheckpoint?: (input: {
    advanceSourceId: string;
    cutoffMode: AdvanceCutoffMode;
    effectiveDate: string;
    confirmedBalanceBani: string;
    sourceDocumentPath?: string;
    note?: string;
  }) => Promise<{ source: AdvanceSource; reconciliation: AdvanceReconciliation }>;
  onRecordAdjustment?: (input: {
    advanceSourceId: string;
    effectiveDate: string;
    deltaBani: string;
    linkedInvoiceRecordId?: string;
    sourceDocumentPath?: string;
    note?: string;
  }) => Promise<{ source: AdvanceSource; reconciliation: AdvanceReconciliation }>;
  onReverseReconciliation?: (input: {
    reconciliationId: string;
    note?: string;
  }) => Promise<{ source: AdvanceSource; reconciliation: AdvanceReconciliation }>;
  onPickAdvanceDocumentFile?: () => Promise<string | null>;
  onOpenAdvanceDocument?: (reconciliationId: string) => Promise<void>;
  onUploadAdvancePortalProof?: (input: {
    invoiceRecordId: string;
    filePath?: string;
    reconciliationId?: string;
  }) => Promise<UploadAdvancePortalProofResult>;
  onVerifyAdvancePortalProof?: (
    invoice: InvoiceRecord
  ) => Promise<VerifyAdvancePortalProofResult | void>;
  onClose: () => void;
}

interface SequentialAllocationRow {
  invoice: InvoiceRecord;
  netToPay: bigint;
  allocated: bigint;
  bankDiff: bigint;
  status: 'full' | 'partial' | 'uncovered' | 'skipped';
  skipReason?: string;
}

const MAX_PORTAL_DOC_BYTES = 4_194_304;
const CUSTOM_FILE_CHOICE = '__custom_file__';

function formatBaniForInput(bani: bigint): string {
  const safe = bani < 0n ? 0n : bani;
  const whole = safe / 100n;
  const frac = (safe % 100n).toString().padStart(2, '0');
  return `${whole.toString()},${frac}`;
}

function todayIsoDate(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function getFileBaseName(pathStr: string): string {
  return pathStr.split(/[\\/]/).pop() || pathStr;
}

function isSpreadsheetFile(fileNameOrPath: string): boolean {
  const lower = fileNameOrPath.trim().toLowerCase();
  return lower.endsWith('.xlsx') || lower.endsWith('.xls') || lower.endsWith('.csv');
}

function compareInvoicesChronological(a: InvoiceRecord, b: InvoiceRecord): number {
  const da = a.issueDate || '9999-99-99';
  const db = b.issueDate || '9999-99-99';
  if (da !== db) return da.localeCompare(db);
  const na = a.invoiceNumber || '';
  const nb = b.invoiceNumber || '';
  if (na !== nb) return na.localeCompare(nb);
  return a.id.localeCompare(b.id);
}

function getProviderMismatchLabel(
  source: Pick<AdvanceSource, 'providerName'>,
  reason: string | undefined
): string {
  if (reason === 'ambiguous_target') {
    return 'Furnizor neidentificat pe factură';
  }
  return source.providerName.trim()
    ? `Furnizor diferit (doar ${source.providerName.trim()})`
    : 'Furnizor diferit';
}

function getInvoiceIneligibilityReason(
  inv: InvoiceRecord,
  source: AdvanceSource | null,
  locationRule: ChurchLocation['rule'] | undefined,
  activeAllocSetForSource: Set<string>,
  activeLinkedAdjSetForSource: Set<string>,
  allAllocations: readonly AdvanceAllocation[],
  allReconciliations: readonly AdvanceReconciliation[]
): string | null {
  if (inv.isHidden) return 'Ascunsă';
  if (inv.isPaid) return 'Achitată';
  if (inv.activeTransferId) return 'Transfer activ';
  if (inv.classification === 'CREDIT_OR_ZERO' || inv.classification === 'OFFSETTING_PAIR') {
    return 'Credit / stornare';
  }
  if (locationRule === 'SKIP_EXTERNAL_FUND') return 'Alt fond';
  if (source?.sourceInvoiceRecordId && source.sourceInvoiceRecordId === inv.id) {
    return 'Sursa avansului';
  }
  if (source) {
    const provMatch = doesAdvanceSourceMatchProvider(
      { providerName: source.providerName, providerCif: source.providerCif },
      { providerName: inv.providerName, providerCif: inv.cif }
    );
    if (!provMatch.matches) {
      return getProviderMismatchLabel(source, provMatch.reason);
    }
    if (activeAllocSetForSource.has(inv.id)) {
      return 'Deja alocată din acest avans';
    }
    if (activeLinkedAdjSetForSource.has(inv.id)) {
      return 'Deja scăzută din acest avans';
    }
  }
  if (getInvoiceNetToPayBani(inv) <= 0n) return 'Nimic de plată';

  const usage = computeInvoiceAdvanceUsage({
    invoiceRecordId: inv.id,
    invoiceGrossBani: inv.sumaBani,
    allocations: allAllocations,
    reconciliations: allReconciliations
  });
  if (usage.hasDoubleCountingConflict) return 'Conflict avans — necesită verificare';
  if (usage.remainingEligibleBani <= 0n) return 'Acoperită integral din avans';

  return null;
}

function buildSequentialPreview(
  targetInvoices: InvoiceRecord[],
  source: AdvanceSource | null,
  locationRule: ChurchLocation['rule'] | undefined,
  activeAllocSetForSource: Set<string>,
  activeLinkedAdjSetForSource: Set<string>,
  allAllocations: readonly AdvanceAllocation[],
  allReconciliations: readonly AdvanceReconciliation[]
): {
  rows: SequentialAllocationRow[];
  totalAllocated: bigint;
  totalBankDiff: bigint;
  remainingAfter: bigint;
  fullCount: number;
  partialCount: number;
  uncoveredCount: number;
  willCoverInvoices: InvoiceRecord[];
} {
  let remaining = source ? stringToBani(source.remainingBani) : 0n;
  let totalAllocated = 0n;
  let totalBankDiff = 0n;
  let fullCount = 0;
  let partialCount = 0;
  let uncoveredCount = 0;
  const willCoverInvoices: InvoiceRecord[] = [];
  const rows: SequentialAllocationRow[] = [];

  for (const inv of targetInvoices) {
    const netToPay = getInvoiceNetToPayBani(inv);
    const reason = getInvoiceIneligibilityReason(
      inv,
      source,
      locationRule,
      activeAllocSetForSource,
      activeLinkedAdjSetForSource,
      allAllocations,
      allReconciliations
    );
    if (reason) {
      rows.push({
        invoice: inv,
        netToPay,
        allocated: 0n,
        bankDiff: netToPay,
        status: 'skipped',
        skipReason: reason
      });
      continue;
    }

    const usage = computeInvoiceAdvanceUsage({
      invoiceRecordId: inv.id,
      invoiceGrossBani: inv.sumaBani,
      allocations: allAllocations,
      reconciliations: allReconciliations
    });
    const maxForInv =
      netToPay < usage.remainingEligibleBani ? netToPay : usage.remainingEligibleBani;

    const includedInAnchor = isAllocationIncludedInAnchor(
      { targetIssueDate: inv.issueDate, createdAt: '9999-12-31T23:59:59.999Z' },
      source?.activeCheckpoint ?? null
    );

    if (!includedInAnchor && remaining <= 0n) {
      uncoveredCount++;
      totalBankDiff += netToPay;
      rows.push({
        invoice: inv,
        netToPay,
        allocated: 0n,
        bankDiff: netToPay,
        status: 'uncovered'
      });
      continue;
    }

    const allocated = includedInAnchor
      ? maxForInv
      : remaining < maxForInv
        ? remaining
        : maxForInv;
    const bankDiff = netToPay > allocated ? netToPay - allocated : 0n;
    if (!includedInAnchor) {
      remaining -= allocated;
    }
    totalAllocated += allocated;
    totalBankDiff += bankDiff;
    willCoverInvoices.push(inv);

    if (bankDiff === 0n) {
      fullCount++;
      rows.push({ invoice: inv, netToPay, allocated, bankDiff: 0n, status: 'full' });
    } else {
      partialCount++;
      rows.push({ invoice: inv, netToPay, allocated, bankDiff, status: 'partial' });
    }
  }

  return {
    rows,
    totalAllocated,
    totalBankDiff,
    remainingAfter: remaining,
    fullCount,
    partialCount,
    uncoveredCount,
    willCoverInvoices
  };
}

export const AlocaAvansModal: React.FC<AlocaAvansModalProps> = ({
  mode,
  invoices,
  locations,
  advanceSources,
  advanceAllocations,
  advanceReconciliations = [],
  onCreateSource,
  onArchiveSource,
  onAllocate,
  onAllocateBatch,
  onReverseAllocation,
  onRecordCheckpoint,
  onRecordAdjustment,
  onReverseReconciliation,
  onPickAdvanceDocumentFile,
  onOpenAdvanceDocument,
  onUploadAdvancePortalProof,
  onVerifyAdvancePortalProof,
  onClose
}) => {
  const firstBatchInvoice = mode.kind === 'allocate_batch' ? mode.invoices[0] ?? null : null;
  const scopePortalAccountId =
    mode.kind === 'manage_location'
      ? mode.portalAccountId
      : mode.kind === 'allocate_batch'
        ? firstBatchInvoice?.portalAccountId ?? ''
        : mode.invoice.portalAccountId;
  const scopeConsumptionId =
    mode.kind === 'manage_location'
      ? mode.consumptionId
      : mode.kind === 'allocate_batch'
        ? firstBatchInvoice?.consumptionId ?? ''
        : mode.invoice.consumptionId;

  const locationObj = useMemo(
    () =>
      locations.find(
        (l) =>
          l.portalAccountId === scopePortalAccountId && l.consumptionId === scopeConsumptionId
      ) ?? null,
    [locations, scopePortalAccountId, scopeConsumptionId]
  );
  const locationName =
    mode.kind === 'manage_location'
      ? mode.locationName
      : locationObj?.name ??
        (mode.kind === 'allocate_batch'
          ? firstBatchInvoice?.locationName ?? ''
          : mode.invoice.locationName);

  const targetInvoice = useMemo(() => {
    if (mode.kind !== 'allocate') return null;
    return invoices.find((i) => i.id === mode.invoice.id) ?? mode.invoice;
  }, [mode, invoices]);

  const uploadTargetInvoice = useMemo(() => {
    if (mode.kind !== 'upload_advance_proof') return null;
    return invoices.find((i) => i.id === mode.invoice.id) ?? mode.invoice;
  }, [mode, invoices]);

  const batchInvoices = useMemo(() => {
    if (mode.kind !== 'allocate_batch') return [];
    const seen = new Set<string>();
    const resolved: InvoiceRecord[] = [];
    for (const item of mode.invoices) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      resolved.push(invoices.find((i) => i.id === item.id) ?? item);
    }
    return resolved.sort(compareInvoicesChronological);
  }, [mode, invoices]);

  const batchCommonProvider = useMemo(() => {
    if (batchInvoices.length === 0) return '';
    const unique = new Set(
      batchInvoices.map((i) => i.providerName.trim().toLowerCase()).filter(Boolean)
    );
    if (unique.size === 1) return batchInvoices[0]!.providerName;
    return '';
  }, [batchInvoices]);

  const sourceInvoiceForCreate = useMemo(() => {
    if (mode.kind !== 'create_source') return null;
    return invoices.find((i) => i.id === mode.invoice.id) ?? mode.invoice;
  }, [mode, invoices]);

  const locationSources = useMemo(
    () =>
      advanceSources.filter(
        (s) =>
          s.portalAccountId === scopePortalAccountId &&
          s.consumptionId === scopeConsumptionId
      ),
    [advanceSources, scopePortalAccountId, scopeConsumptionId]
  );

  const activeLocationSources = useMemo(
    () => locationSources.filter((s) => s.status === 'active'),
    [locationSources]
  );
  const archivedLocationSources = useMemo(
    () => locationSources.filter((s) => s.status === 'archived'),
    [locationSources]
  );

  // Focus source resolution for manage_location
  const focusSourceId = mode.kind === 'manage_location' ? mode.focusSourceId : undefined;
  const focusedActiveSource = useMemo(() => {
    if (!focusSourceId) return null;
    return activeLocationSources.find((s) => s.id === focusSourceId) ?? null;
  }, [focusSourceId, activeLocationSources]);
  const otherActiveSources = useMemo(() => {
    if (!focusedActiveSource) return activeLocationSources;
    return activeLocationSources.filter((s) => s.id !== focusedActiveSource.id);
  }, [focusedActiveSource, activeLocationSources]);
  const focusedArchivedSource = useMemo(() => {
    if (!focusSourceId || focusedActiveSource) return null;
    return archivedLocationSources.find((s) => s.id === focusSourceId) ?? null;
  }, [focusSourceId, focusedActiveSource, archivedLocationSources]);

  const activeAllocsBySourceId = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const alloc of advanceAllocations) {
      if (alloc.status !== 'active') continue;
      let set = map.get(alloc.advanceSourceId);
      if (!set) {
        set = new Set<string>();
        map.set(alloc.advanceSourceId, set);
      }
      set.add(alloc.targetInvoiceRecordId);
    }
    return map;
  }, [advanceAllocations]);

  const activeLinkedAdjsBySourceId = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const recon of advanceReconciliations) {
      if (
        recon.status !== 'active' ||
        recon.kind !== 'adjustment' ||
        !recon.linkedInvoiceRecordId ||
        stringToBani(recon.deltaBani) >= 0n
      ) {
        continue;
      }
      let set = map.get(recon.advanceSourceId);
      if (!set) {
        set = new Set<string>();
        map.set(recon.advanceSourceId, set);
      }
      set.add(recon.linkedInvoiceRecordId);
    }
    return map;
  }, [advanceReconciliations]);

  // Strict provider matching for allocate & allocate_batch source pickers
  const { eligibleSourcesWithBalance, ineligibleSourcesWithBalance } = useMemo(() => {
    const positive = activeLocationSources.filter((s) => stringToBani(s.remainingBani) > 0n);
    const eligible: Array<{ source: AdvanceSource; matchRank: number }> = [];
    const ineligible: Array<{ source: AdvanceSource; reasonRo: string }> = [];

    for (const src of positive) {
      if (mode.kind === 'allocate' && targetInvoice) {
        if (src.sourceInvoiceRecordId && src.sourceInvoiceRecordId === targetInvoice.id) {
          ineligible.push({
            source: src,
            reasonRo: 'Această factură este chiar sursa acestui avans'
          });
          continue;
        }
        if (activeLinkedAdjsBySourceId.get(src.id)?.has(targetInvoice.id)) {
          ineligible.push({
            source: src,
            reasonRo: 'Factura are deja un consum anterior înregistrat pe această sursă'
          });
          continue;
        }
        const match = doesAdvanceSourceMatchProvider(
          { providerName: src.providerName, providerCif: src.providerCif },
          { providerName: targetInvoice.providerName, providerCif: targetInvoice.cif }
        );
        if (match.matches) {
          const rank = match.reason === 'cif_match' ? 0 : match.reason === 'name_match' ? 1 : 2;
          eligible.push({ source: src, matchRank: rank });
        } else {
          ineligible.push({
            source: src,
            reasonRo: getProviderMismatchLabel(src, match.reason)
          });
        }
      } else if (mode.kind === 'allocate_batch') {
        const matchesAny = batchInvoices.some((inv) => {
          const m = doesAdvanceSourceMatchProvider(
            { providerName: src.providerName, providerCif: src.providerCif },
            { providerName: inv.providerName, providerCif: inv.cif }
          );
          return m.matches;
        });
        if (matchesAny || batchInvoices.length === 0) {
          const isWildcard = !src.providerName.trim() && !src.providerCif?.trim();
          eligible.push({ source: src, matchRank: isWildcard ? 1 : 0 });
        } else {
          ineligible.push({
            source: src,
            reasonRo: src.providerName.trim()
              ? `Furnizor diferit față de facturile selectate (doar ${src.providerName.trim()})`
              : 'Furnizor diferit față de facturile selectate'
          });
        }
      } else {
        eligible.push({ source: src, matchRank: 0 });
      }
    }

    eligible.sort((a, b) => {
      if (a.matchRank !== b.matchRank) return a.matchRank - b.matchRank;
      return a.source.createdAt.localeCompare(b.source.createdAt);
    });

    return {
      eligibleSourcesWithBalance: eligible.map((e) => e.source),
      ineligibleSourcesWithBalance: ineligible
    };
  }, [
    activeLocationSources,
    mode.kind,
    targetInvoice,
    batchInvoices,
    activeLinkedAdjsBySourceId
  ]);

  const locationInvoices = useMemo(
    () =>
      invoices.filter(
        (i) =>
          i.portalAccountId === scopePortalAccountId &&
          i.consumptionId === scopeConsumptionId
      ),
    [invoices, scopePortalAccountId, scopeConsumptionId]
  );

  const paidCandidateInvoices = useMemo(() => {
    const activeSrcInvoiceIds = new Set(
      locationSources
        .filter((s) => s.status === 'active' && s.sourceInvoiceRecordId)
        .map((s) => s.sourceInvoiceRecordId!)
    );
    return locationInvoices.filter(
      (i) =>
        (i.isPaid ||
          i.activeTransferStatus === 'COMPLETED' ||
          i.activeTransferStatus === 'PORTAL_UPLOADED' ||
          i.activeTransferStatus === 'CASHIER_NOTIFIED') &&
        stringToBani(i.sumaBani) > 0n &&
        !activeSrcInvoiceIds.has(i.id)
    );
  }, [locationInvoices, locationSources]);

  const sourceById = useMemo(
    () => new Map(advanceSources.map((s) => [s.id, s])),
    [advanceSources]
  );

  const reconciliationById = useMemo(
    () => new Map(advanceReconciliations.map((r) => [r.id, r])),
    [advanceReconciliations]
  );

  const targetActiveAllocations = useMemo(() => {
    if (!targetInvoice) return [];
    return advanceAllocations.filter(
      (a) => a.targetInvoiceRecordId === targetInvoice.id && a.status === 'active'
    );
  }, [advanceAllocations, targetInvoice]);

  const targetUsage = useMemo(() => {
    if (!targetInvoice) return null;
    return computeInvoiceAdvanceUsage({
      invoiceRecordId: targetInvoice.id,
      invoiceGrossBani: targetInvoice.sumaBani,
      allocations: advanceAllocations,
      reconciliations: advanceReconciliations
    });
  }, [targetInvoice, advanceAllocations, advanceReconciliations]);

  const totalLocationAvailableBani = useMemo(
    () =>
      activeLocationSources.reduce((acc, s) => acc + stringToBani(s.remainingBani), 0n),
    [activeLocationSources]
  );

  const [selectedSourceId, setSelectedSourceId] = useState<string>(
    () => eligibleSourcesWithBalance[0]?.id ?? ''
  );
  const effectiveSourceId = eligibleSourcesWithBalance.some((s) => s.id === selectedSourceId)
    ? selectedSourceId
    : eligibleSourcesWithBalance[0]?.id ?? '';
  const selectedSource =
    eligibleSourcesWithBalance.find((s) => s.id === effectiveSourceId) ?? null;

  const targetNetToPay = targetInvoice ? getInvoiceNetToPayBani(targetInvoice) : 0n;
  const targetCovered = targetInvoice ? getInvoiceAdvanceCoveredBani(targetInvoice) : 0n;
  const targetMaxAllocatable = useMemo(() => {
    if (!targetInvoice) return 0n;
    const ceiling = targetUsage ? targetUsage.remainingEligibleBani : targetNetToPay;
    return targetNetToPay < ceiling ? targetNetToPay : ceiling;
  }, [targetInvoice, targetUsage, targetNetToPay]);

  const defaultAllocBani = useMemo(() => {
    if (!targetInvoice || !selectedSource) return 0n;
    const avail = stringToBani(selectedSource.remainingBani);
    return targetMaxAllocatable < avail ? targetMaxAllocatable : avail;
  }, [targetInvoice, selectedSource, targetMaxAllocatable]);

  const [allocAmountText, setAllocAmountText] = useState<string>(() =>
    defaultAllocBani > 0n ? formatBaniForInput(defaultAllocBani) : ''
  );
  const [allocNote, setAllocNote] = useState('');

  // Create-source form state
  const [showCreateForm, setShowCreateForm] = useState<boolean>(
    () =>
      mode.kind === 'create_source' ||
      ((mode.kind === 'allocate' || mode.kind === 'allocate_batch') &&
        eligibleSourcesWithBalance.length === 0 &&
        ineligibleSourcesWithBalance.length === 0)
  );
  const [newSourceKind, setNewSourceKind] = useState<AdvanceSourceKind>(() =>
    mode.kind === 'create_source'
      ? 'invoice_paid'
      : paidCandidateInvoices.length > 0
        ? 'invoice_paid'
        : 'manual_credit'
  );
  const [newSourceInvoiceId, setNewSourceInvoiceId] = useState<string>(
    () => sourceInvoiceForCreate?.id ?? paidCandidateInvoices[0]?.id ?? ''
  );
  const selectedNewSourceInv =
    sourceInvoiceForCreate ??
    paidCandidateInvoices.find((i) => i.id === newSourceInvoiceId) ??
    null;
  const [newSourceAmountText, setNewSourceAmountText] = useState<string>(() => {
    if (sourceInvoiceForCreate) {
      return formatBaniForInput(stringToBani(sourceInvoiceForCreate.sumaBani));
    }
    if (paidCandidateInvoices[0]) {
      return formatBaniForInput(stringToBani(paidCandidateInvoices[0].sumaBani));
    }
    return '';
  });
  const locationProviderOptions = useMemo(() => {
    const names = new Set<string>();
    for (const inv of locationInvoices) {
      const p = inv.providerName?.trim();
      if (p) names.add(p);
    }
    return [...names].sort((a, b) => a.localeCompare(b, 'ro'));
  }, [locationInvoices]);

  const [anyProvider, setAnyProvider] = useState(false);
  const [newSourceProviderChoice, setNewSourceProviderChoice] = useState<string>(() => {
    if (mode.kind === 'allocate_batch' && batchCommonProvider) return batchCommonProvider;
    if (targetInvoice?.providerName?.trim()) return targetInvoice.providerName.trim();
    if (locationProviderOptions.length === 1) return locationProviderOptions[0]!;
    return '';
  });
  const [newSourceCustomProvider, setNewSourceCustomProvider] = useState<string>('');
  const [newSourceNote, setNewSourceNote] = useState('');
  const [includeInitialCp, setIncludeInitialCp] = useState(false);
  const [initCpDate, setInitCpDate] = useState<string>(todayIsoDate);
  const [initCpBalanceText, setInitCpBalanceText] = useState('');
  const [initCpDocPath, setInitCpDocPath] = useState<string | null>(null);

  // Upload advance proof mode — multi-document candidates via SWARM 2 helper
  const proofCandidates = useMemo(() => {
    if (!uploadTargetInvoice) return [];
    return collectAdvancePortalProofCandidates(
      uploadTargetInvoice,
      advanceAllocations,
      advanceReconciliations,
      advanceSources
    ).map((cand) => {
      const rec = reconciliationById.get(cand.reconciliationId);
      const sizeBytes = rec?.documentSizeBytes ?? 0;
      const isOversized = sizeBytes > MAX_PORTAL_DOC_BYTES;
      return {
        ...cand,
        isOversized,
        isUploadable: cand.isPortalSafe && !isOversized
      };
    });
  }, [
    uploadTargetInvoice,
    advanceAllocations,
    advanceReconciliations,
    advanceSources,
    reconciliationById
  ]);

  const uploadableProofCandidates = useMemo(
    () => proofCandidates.filter((c) => c.isUploadable),
    [proofCandidates]
  );

  // NEVER blindly pre-select the first document when multiple candidates exist!
  const [selectedProofChoice, setSelectedProofChoice] = useState<string>(() => {
    if (proofCandidates.length === 1 && proofCandidates[0]!.isUploadable) {
      return proofCandidates[0]!.reconciliationId;
    }
    return '';
  });
  const [uploadPickedPath, setUploadPickedPath] = useState<string | null>(null);

  const [busy, setBusy] = useState(false);
  const [errorRo, setErrorRo] = useState<string | null>(null);
  const [feedbackRo, setFeedbackRo] = useState<string | null>(null);

  const parsedAllocBani = useMemo(
    () => parseRonInputToBani(allocAmountText),
    [allocAmountText]
  );

  const targetIncludedInAnchor = useMemo(
    () =>
      Boolean(
        targetInvoice &&
          selectedSource &&
          isAllocationIncludedInAnchor(
            { targetIssueDate: targetInvoice.issueDate, createdAt: '9999-12-31T23:59:59.999Z' },
            selectedSource.activeCheckpoint ?? null
          )
      ),
    [targetInvoice, selectedSource]
  );

  const allocValidationError = useMemo(() => {
    if (!targetInvoice || !selectedSource) return null;
    if (targetInvoice.advanceDoubleCountingConflict || targetUsage?.hasDoubleCountingConflict) {
      return 'Această factură are o neconcordanță de avans (consum dublu) — verifică mai întâi fișa avansului.';
    }
    const provMatch = doesAdvanceSourceMatchProvider(
      { providerName: selectedSource.providerName, providerCif: selectedSource.providerCif },
      { providerName: targetInvoice.providerName, providerCif: targetInvoice.cif }
    );
    if (!provMatch.matches) {
      return `Sursa selectată nu corespunde furnizorului acestei facturi (${getProviderMismatchLabel(selectedSource, provMatch.reason)}).`;
    }
    if (!allocAmountText.trim()) return 'Introdu suma pe care vrei să o scazi din avans.';
    if (parsedAllocBani === null || parsedAllocBani <= 0n) {
      return 'Suma trebuie să fie un număr pozitiv (ex: 150,00).';
    }
    const avail = stringToBani(selectedSource.remainingBani);
    if (!targetIncludedInAnchor && parsedAllocBani > avail) {
      return `Suma depășește soldul disponibil al avansului (${formatRon(avail)}).`;
    }
    if (parsedAllocBani > targetMaxAllocatable) {
      return `Suma depășește suma maximă eligibilă rămasă a facturii (${formatRon(targetMaxAllocatable)}).`;
    }
    return null;
  }, [
    targetInvoice,
    selectedSource,
    targetUsage,
    allocAmountText,
    parsedAllocBani,
    targetMaxAllocatable,
    targetIncludedInAnchor
  ]);

  const batchPreview = useMemo(() => {
    if (mode.kind !== 'allocate_batch') return null;
    const allocSet = selectedSource
      ? activeAllocsBySourceId.get(selectedSource.id) ?? new Set<string>()
      : new Set<string>();
    const linkedAdjSet = selectedSource
      ? activeLinkedAdjsBySourceId.get(selectedSource.id) ?? new Set<string>()
      : new Set<string>();
    return buildSequentialPreview(
      batchInvoices,
      selectedSource,
      locationObj?.rule,
      allocSet,
      linkedAdjSet,
      advanceAllocations,
      advanceReconciliations
    );
  }, [
    mode.kind,
    batchInvoices,
    selectedSource,
    locationObj?.rule,
    activeAllocsBySourceId,
    activeLinkedAdjsBySourceId,
    advanceAllocations,
    advanceReconciliations
  ]);

  async function handlePickDoc(setter: (p: string | null) => void, onPicked?: () => void) {
    if (!onPickAdvanceDocumentFile) return;
    setErrorRo(null);
    try {
      const path = await onPickAdvanceDocumentFile();
      if (path) {
        setter(path);
        onPicked?.();
      }
    } catch (err) {
      setErrorRo(splitFriendlyError(err, 'Nu am putut selecta fișierul.').messageRo);
    }
  }

  async function handleSubmitAllocate(e: React.FormEvent) {
    e.preventDefault();
    if (!targetInvoice || !selectedSource || allocValidationError || !parsedAllocBani) return;
    setBusy(true);
    setErrorRo(null);
    setFeedbackRo(null);
    try {
      await onAllocate({
        advanceSourceId: selectedSource.id,
        targetInvoiceRecordId: targetInvoice.id,
        allocatedBani: baniToString(parsedAllocBani),
        note: allocNote.trim() || undefined
      });
      onClose();
    } catch (err) {
      setErrorRo(splitFriendlyError(err, 'Nu am putut aloca suma din avans.').messageRo);
    } finally {
      setBusy(false);
    }
  }

  async function handleSubmitAllocateBatch(e: React.FormEvent) {
    e.preventDefault();
    if (!onAllocateBatch || !selectedSource || !batchPreview) return;
    if (batchPreview.willCoverInvoices.length === 0) {
      setErrorRo('Nicio factură eligibilă nu poate fi acoperită din soldul disponibil al avansului.');
      return;
    }
    setBusy(true);
    setErrorRo(null);
    setFeedbackRo(null);
    try {
      await onAllocateBatch({
        advanceSourceId: selectedSource.id,
        items: batchPreview.willCoverInvoices.map((inv) => ({
          targetInvoiceRecordId: inv.id
        })),
        note: allocNote.trim() || undefined
      });
      onClose();
    } catch (err) {
      setErrorRo(
        splitFriendlyError(err, 'Nu am putut aplica avansul pe facturile selectate.').messageRo
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleSubmitCreateSource(e: React.FormEvent) {
    e.preventDefault();
    const parsed =
      newSourceKind === 'invoice_paid' && selectedNewSourceInv
        ? stringToBani(selectedNewSourceInv.sumaBani)
        : parseRonInputToBani(newSourceAmountText);
    if (parsed === null || parsed <= 0n) {
      setErrorRo('Introdu o sumă validă mai mare decât 0 (ex: 500,00).');
      return;
    }
    if (newSourceKind === 'invoice_paid' && !selectedNewSourceInv) {
      setErrorRo('Selectează o factură achitată drept sursă de avans.');
      return;
    }

    const manualProviderName =
      locationProviderOptions.length === 0
        ? newSourceCustomProvider.trim()
        : newSourceProviderChoice === '__custom__'
          ? newSourceCustomProvider.trim()
          : newSourceProviderChoice.trim();
    const effectiveProviderName = anyProvider
      ? ''
      : newSourceKind === 'invoice_paid'
        ? selectedNewSourceInv?.providerName?.trim() ?? ''
        : manualProviderName;

    if (!anyProvider && !effectiveProviderName) {
      setErrorRo(
        'Selectează un furnizor pentru acest avans sau bifează explicit „Valabil pentru orice furnizor”.'
      );
      return;
    }

    let initialCheckpoint:
      | {
          cutoffMode: AdvanceCutoffMode;
          effectiveDate: string;
          confirmedBalanceBani: string;
          sourceDocumentPath?: string;
          note?: string;
        }
      | undefined;
    if (includeInitialCp) {
      const cpBal = parseNonNegativeRonInputToBani(initCpBalanceText);
      if (cpBal === null || cpBal < 0n) {
        setErrorRo('Introdu un sold confirmat valid din tabel (0,00 sau mai mare).');
        return;
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(initCpDate)) {
        setErrorRo('Alege o dată validă pentru tabelul contabilității.');
        return;
      }
      initialCheckpoint = {
        cutoffMode: 'cutoff_date',
        effectiveDate: initCpDate,
        confirmedBalanceBani: baniToString(cpBal),
        sourceDocumentPath: initCpDocPath ?? undefined,
        note: `Sold confirmat la ${formatRoDate(initCpDate)}`
      };
    }

    setBusy(true);
    setErrorRo(null);
    setFeedbackRo(null);
    try {
      const created = await onCreateSource({
        portalAccountId: scopePortalAccountId,
        consumptionId: scopeConsumptionId,
        locationName,
        providerName: effectiveProviderName,
        allowAnyProvider: anyProvider,
        sourceKind: newSourceKind,
        sourceInvoiceRecordId:
          newSourceKind === 'invoice_paid' ? selectedNewSourceInv?.id : undefined,
        sourceInvoiceNumber:
          newSourceKind === 'invoice_paid' ? selectedNewSourceInv?.invoiceNumber : undefined,
        initialAmountBani: baniToString(parsed),
        note: newSourceNote.trim() || undefined,
        initialCheckpoint
      });
      if (mode.kind === 'create_source') {
        onClose();
        return;
      }
      setSelectedSourceId(created.id);
      if (targetInvoice) {
        const avail = stringToBani(created.remainingBani);
        const autoAmt = targetMaxAllocatable < avail ? targetMaxAllocatable : avail;
        setAllocAmountText(autoAmt > 0n ? formatBaniForInput(autoAmt) : '');
      }
      setShowCreateForm(false);
      setNewSourceNote('');
      setIncludeInitialCp(false);
      setInitCpDocPath(null);
      setFeedbackRo(`Avans adăugat (${formatRon(created.remainingBani)} disponibili).`);
    } catch (err) {
      setErrorRo(splitFriendlyError(err, 'Nu am putut salva sursa de avans.').messageRo);
    } finally {
      setBusy(false);
    }
  }

  async function handleUndoAllocation(allocationId: string) {
    setBusy(true);
    setErrorRo(null);
    setFeedbackRo(null);
    try {
      await onReverseAllocation({ allocationId });
      setFeedbackRo('Alocarea a fost anulată, iar soldul disponibil a fost actualizat.');
    } catch (err) {
      setErrorRo(splitFriendlyError(err, 'Nu am putut anula alocarea din avans.').messageRo);
    } finally {
      setBusy(false);
    }
  }

  async function handleUploadAdvanceProofSubmit() {
    if (!uploadTargetInvoice || !onUploadAdvancePortalProof) return;
    const isCustomChoice = selectedProofChoice === CUSTOM_FILE_CHOICE || !selectedProofChoice;
    const chosenReconciliationId =
      !isCustomChoice &&
      uploadableProofCandidates.some((c) => c.reconciliationId === selectedProofChoice)
        ? selectedProofChoice
        : undefined;
    const chosenFilePath =
      isCustomChoice && uploadPickedPath && isPortalSafeDocFile(uploadPickedPath)
        ? uploadPickedPath
        : undefined;

    if (!chosenReconciliationId && !chosenFilePath) {
      setErrorRo('Alege mai întâi documentul pe care dorești să îl încarci pe portal.');
      return;
    }

    setBusy(true);
    setErrorRo(null);
    setFeedbackRo(null);
    try {
      await onUploadAdvancePortalProof({
        invoiceRecordId: uploadTargetInvoice.id,
        filePath: chosenFilePath,
        reconciliationId: chosenReconciliationId
      });
      onClose();
    } catch (err) {
      setErrorRo(splitFriendlyError(err, 'Nu am putut încărca dovada pe portal.').messageRo);
    } finally {
      setBusy(false);
    }
  }

  function renderSourceSelectorList(opts: {
    onSelect: (src: AdvanceSource) => void;
  }) {
    return (
      <div className="col" style={{ gap: 8 }}>
        {eligibleSourcesWithBalance.map((src) => {
          const isSelected = src.id === effectiveSourceId;
          const init = stringToBani(src.initialAmountBani);
          const avail = stringToBani(src.remainingBani);
          return (
            <div
              key={src.id}
              className={`advance-source-card ${isSelected ? 'active' : ''}`}
              role="button"
              tabIndex={0}
              onClick={() => opts.onSelect(src)}
              onKeyDown={(e) => {
                if (e.target !== e.currentTarget) return;
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  opts.onSelect(src);
                }
              }}
            >
              <div className="row-between" style={{ gap: 10 }}>
                <div style={{ minWidth: 0, textAlign: 'left' }}>
                  <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                    <span style={{ fontWeight: 600, fontSize: 13 }}>
                      {src.sourceKind === 'invoice_paid'
                        ? `Factura ${src.sourceInvoiceNumber || 'avans'}`
                        : 'Credit / avans manual'}
                    </span>
                    {src.providerName ? (
                      <span className="pill pill-green">{src.providerName}</span>
                    ) : (
                      <span className="pill pill-blue">Orice furnizor</span>
                    )}
                  </div>
                  <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginTop: 2 }}>
                    {src.activeCheckpoint
                      ? `Sold confirmat la ${formatRoDate(src.activeCheckpoint.effectiveDate)}: ${formatRon(src.activeCheckpoint.confirmedBalanceBani ?? src.initialAmountBani)}`
                      : `Valoare inițială: ${formatRon(init)}`}
                  </div>
                </div>
                <div style={{ textAlign: 'right', flexShrink: 0 }}>
                  <div
                    className="num"
                    style={{ fontWeight: 700, fontSize: 14, color: 'var(--accent)' }}
                  >
                    {formatRon(avail)}
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>disponibil</div>
                </div>
              </div>
            </div>
          );
        })}

        {ineligibleSourcesWithBalance.length > 0 ? (
          <div className="col" style={{ gap: 6, marginTop: 2 }}>
            <div style={{ fontSize: 11.5, color: 'var(--text-tertiary)' }}>
              Neeligibile pentru această factură:
            </div>
            {ineligibleSourcesWithBalance.map(({ source: src, reasonRo }) => (
              <div
                key={src.id}
                className="advance-source-card is-ineligible"
                aria-disabled="true"
              >
                <div className="row-between" style={{ gap: 10 }}>
                  <div style={{ minWidth: 0, textAlign: 'left' }}>
                    <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                      <span style={{ fontWeight: 600, fontSize: 12.5 }}>
                        {src.sourceKind === 'invoice_paid'
                          ? `Factura ${src.sourceInvoiceNumber || 'avans'}`
                          : 'Credit / avans manual'}
                      </span>
                      {src.providerName ? (
                        <span className="pill pill-neutral">{src.providerName}</span>
                      ) : null}
                    </div>
                    <div style={{ fontSize: 11.5, color: 'var(--amber)', marginTop: 2 }}>
                      {reasonRo}
                    </div>
                  </div>
                  <div className="num" style={{ fontSize: 12.5, color: 'var(--text-tertiary)' }}>
                    {formatRon(src.remainingBani)}
                  </div>
                </div>
              </div>
            ))}
          </div>
        ) : null}
      </div>
    );
  }

  function renderSequentialRowList(rows: SequentialAllocationRow[], showProvider: boolean) {
    return (
      <div className="advance-alloc-list" style={{ maxHeight: 240, overflowY: 'auto' }}>
        {rows.map((r) => (
          <div
            key={r.invoice.id}
            className="advance-alloc-row"
            style={{ opacity: r.status === 'skipped' ? 0.65 : 1 }}
          >
            <div style={{ minWidth: 0, flex: 1 }}>
              <div style={{ fontSize: 12.5, fontWeight: 600 }}>
                {showProvider ? `${r.invoice.providerName} · ` : ''}
                Nr. <span className="num">{r.invoice.invoiceNumber}</span>
              </div>
              <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                Emisă: <span className="num">{formatRoDate(r.invoice.issueDate)}</span> · Net:{' '}
                <span className="num">{formatRon(r.netToPay)}</span>
              </div>
            </div>
            <div style={{ textAlign: 'right', flexShrink: 0 }}>
              {r.status === 'full' ? (
                <>
                  <div
                    className="num"
                    style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--green)' }}
                  >
                    −{formatRon(r.allocated)}
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--green)' }}>Acoperită integral</div>
                </>
              ) : r.status === 'partial' ? (
                <>
                  <div
                    className="num"
                    style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--accent)' }}
                  >
                    −{formatRon(r.allocated)}
                  </div>
                  <div className="num" style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                    Rest bancă: {formatRon(r.bankDiff)}
                  </div>
                </>
              ) : r.status === 'uncovered' ? (
                <span className="pill pill-neutral">Rămâne neacoperită</span>
              ) : (
                <span className="pill pill-neutral">{r.skipReason || 'Omisă'}</span>
              )}
            </div>
          </div>
        ))}
      </div>
    );
  }

  const modalTitle =
    mode.kind === 'create_source'
      ? 'Folosește ca sursă de avans'
      : mode.kind === 'upload_advance_proof'
        ? 'Încarcă dovada avansului pe portal'
        : mode.kind === 'manage_location'
          ? `Fișa avansului — ${locationName}`
          : mode.kind === 'allocate_batch'
            ? `Acoperă ${batchInvoices.length} ${batchInvoices.length === 1 ? 'factură' : 'facturi'} din avans`
            : targetCovered > 0n
              ? 'Gestionează avansul facturii'
              : 'Acoperă factura din avans';

  const remainingAfterPreview =
    targetInvoice && selectedSource && !allocValidationError && parsedAllocBani
      ? {
          invoiceNetAfter: targetNetToPay - parsedAllocBani,
          sourceAvailAfter: targetIncludedInAnchor
            ? stringToBani(selectedSource.remainingBani)
            : stringToBani(selectedSource.remainingBani) - parsedAllocBani
        }
      : null;

  const batchWillCoverCount = batchPreview?.willCoverInvoices.length ?? 0;

  const pickedPortalFileOk = Boolean(uploadPickedPath && isPortalSafeDocFile(uploadPickedPath));
  const pickedIsExcel = Boolean(uploadPickedPath && isSpreadsheetFile(uploadPickedPath));
  const selectedCandidateIsValid = Boolean(
    selectedProofChoice &&
      selectedProofChoice !== CUSTOM_FILE_CHOICE &&
      uploadableProofCandidates.some((c) => c.reconciliationId === selectedProofChoice)
  );
  const canSubmitUploadAdvanceProof = Boolean(
    onUploadAdvancePortalProof &&
      (selectedCandidateIsValid ||
        ((selectedProofChoice === CUSTOM_FILE_CHOICE || !selectedProofChoice) &&
          pickedPortalFileOk))
  );

  const sharedFisaCallbacks = {
    locationRule: locationObj?.rule,
    invoices,
    advanceAllocations,
    advanceReconciliations,
    busy,
    onAllocateBatch,
    onRecordCheckpoint,
    onRecordAdjustment,
    onReverseAllocation,
    onReverseReconciliation,
    onArchiveSource,
    onPickAdvanceDocumentFile,
    onOpenAdvanceDocument,
    onVerifyAdvancePortalProof,
    onFeedback: (msg: string) => {
      setErrorRo(null);
      setFeedbackRo(msg || null);
    },
    onError: (msg: string) => {
      setErrorRo(msg || null);
    }
  };

  return (
    <div
      className="sheet-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={modalTitle}
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div className={`sheet ${mode.kind === 'manage_location' ? 'sheet-lg' : 'sheet-md'}`}>
        <div className="sheet-header">
          <div className="row" style={{ gap: 11, minWidth: 0 }}>
            <div className="advance-modal-icon" aria-hidden="true">
              <Wallet size={18} strokeWidth={1.8} />
            </div>
            <div style={{ minWidth: 0 }}>
              <h2 className="sheet-title">{modalTitle}</h2>
              <p className="sheet-subtitle">
                {locationName}
                {totalLocationAvailableBani > 0n ? (
                  <>
                    {' '}
                    · Sold disponibil azi:{' '}
                    <strong className="num">{formatRon(totalLocationAvailableBani)}</strong>
                  </>
                ) : null}
              </p>
            </div>
          </div>
          <button
            type="button"
            className="icon-btn"
            aria-label="Închide fereastra"
            disabled={busy}
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>

        <div className="sheet-body">
          {errorRo ? (
            <div className="callout callout-red">
              <AlertTriangle size={16} color="var(--red)" style={{ marginTop: 2, flexShrink: 0 }} />
              <div className="callout-text" style={{ color: 'var(--red)' }}>
                {errorRo}
              </div>
            </div>
          ) : null}

          {feedbackRo ? (
            <div className="callout callout-green">
              <CheckCircle2 size={16} color="var(--green)" style={{ marginTop: 2, flexShrink: 0 }} />
              <div className="callout-text" style={{ color: 'var(--text-primary)' }}>
                {feedbackRo}
              </div>
            </div>
          ) : null}

          {/* Mode: upload_advance_proof — Multi-Document Radio Picker */}
          {mode.kind === 'upload_advance_proof' && uploadTargetInvoice ? (
            <div className="col" style={{ gap: 14 }}>
              <div className="card card-padded advance-target-card">
                <div className="row-between" style={{ gap: 12, flexWrap: 'wrap' }}>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 600, fontSize: 14 }}>
                      {uploadTargetInvoice.providerName}
                    </div>
                    <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', marginTop: 2 }}>
                      Factura <span className="num">{uploadTargetInvoice.invoiceNumber}</span> · Emisă:{' '}
                      <span className="num">{formatRoDate(uploadTargetInvoice.issueDate)}</span>
                    </div>
                  </div>
                  <div style={{ textAlign: 'right' }}>
                    <div
                      className="num"
                      style={{ fontSize: 16, fontWeight: 700, color: 'var(--accent)' }}
                    >
                      {formatRon(uploadTargetInvoice.remainingBani)}
                    </div>
                    <span className="pill pill-blue" style={{ marginTop: 3 }}>
                      Acoperită 100% din avans
                    </span>
                  </div>
                </div>
              </div>

              <div className="card card-padded col" style={{ gap: 12 }}>
                <div style={{ fontSize: 13.5, fontWeight: 600 }}>
                  Document justificativ pentru muntenia.e-utilitati.ro
                </div>
                <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', lineHeight: 1.45 }}>
                  Nu se efectuează niciun transfer prin BCR George. Alege documentul justificativ
                  (PDF sau imagine JPG/PNG, maxim 4 MB) pe care dorești să îl încarci pe portal.
                </div>

                {proofCandidates.length > 0 ? (
                  <div
                    className="advance-proof-radio-list"
                    role="radiogroup"
                    aria-label="Documente justificative disponibile"
                  >
                    {proofCandidates.length > 1 ? (
                      <div className="field-label" style={{ marginBottom: 2 }}>
                        Există mai multe documente — selectează documentul potrivit:
                      </div>
                    ) : null}

                    {proofCandidates.map((cand) => {
                      const isChecked = selectedProofChoice === cand.reconciliationId;
                      return (
                        <label
                          key={cand.reconciliationId}
                          className={`advance-proof-radio-option ${
                            isChecked ? 'is-selected' : ''
                          } ${!cand.isUploadable ? 'is-disabled' : ''}`}
                          data-reconciliation-id={cand.reconciliationId}
                        >
                          <input
                            type="radio"
                            name="advance-proof-candidate"
                            value={cand.reconciliationId}
                            checked={isChecked}
                            disabled={busy || !cand.isUploadable}
                            onChange={() => {
                              setSelectedProofChoice(cand.reconciliationId);
                              setErrorRo(null);
                            }}
                          />
                          <div className="advance-proof-radio-body">
                            <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                              {isSpreadsheetFile(cand.fileName) ? (
                                <FileSpreadsheet size={13} color="var(--amber)" style={{ flexShrink: 0 }} />
                              ) : (
                                <Paperclip size={13} color="var(--accent)" style={{ flexShrink: 0 }} />
                              )}
                              <span className="advance-proof-radio-filename">
                                {cand.fileName}
                              </span>
                            </div>
                            <div className="advance-proof-radio-meta">
                              <span>{cand.sourceLabel}</span>
                              <span>·</span>
                              <span className="num">{formatRoDate(cand.effectiveDate)}</span>
                              {cand.note ? (
                                <>
                                  <span>·</span>
                                  <span>{cand.note}</span>
                                </>
                              ) : null}
                            </div>
                            {!cand.isPortalSafe ? (
                              <div className="advance-proof-radio-warn">
                                Format Excel/CSV — exportă ca PDF și încarcă fișierul PDF mai jos.
                              </div>
                            ) : cand.isOversized ? (
                              <div className="advance-proof-radio-warn">
                                Fișierul depășește limita de 4 MB a portalului — alege o variantă mai mică.
                              </div>
                            ) : null}
                          </div>
                        </label>
                      );
                    })}

                    <label
                      className={`advance-proof-radio-option ${
                        selectedProofChoice === CUSTOM_FILE_CHOICE ? 'is-selected' : ''
                      }`}
                    >
                      <input
                        type="radio"
                        name="advance-proof-candidate"
                        value={CUSTOM_FILE_CHOICE}
                        checked={selectedProofChoice === CUSTOM_FILE_CHOICE}
                        disabled={busy}
                        onChange={() => {
                          setSelectedProofChoice(CUSTOM_FILE_CHOICE);
                          setErrorRo(null);
                        }}
                      />
                      <div className="advance-proof-radio-body">
                        <span style={{ fontSize: 12.5, fontWeight: 600 }}>
                          Alege alt fișier PDF / imagine de pe calculator
                        </span>
                        {uploadPickedPath ? (
                          <div className="advance-proof-radio-meta">
                            <span>Selectat: {getFileBaseName(uploadPickedPath)}</span>
                          </div>
                        ) : null}
                      </div>
                    </label>
                  </div>
                ) : null}

                {pickedIsExcel ? (
                  <div className="callout callout-red" style={{ padding: '10px 12px' }}>
                    <AlertTriangle
                      size={15}
                      color="var(--red)"
                      style={{ flexShrink: 0, marginTop: 1 }}
                    />
                    <div className="callout-text" style={{ fontSize: 12.5 }}>
                      Fișierele Excel/CSV pot fi respinse de portal. Te rugăm să alegi varianta
                      exportată ca PDF sau o imagine (JPG/PNG).
                    </div>
                  </div>
                ) : null}

                <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                  {onPickAdvanceDocumentFile ? (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={busy}
                      onClick={() =>
                        void handlePickDoc(setUploadPickedPath, () =>
                          setSelectedProofChoice(CUSTOM_FILE_CHOICE)
                        )
                      }
                    >
                      <FileUp size={13} />
                      {uploadPickedPath
                        ? 'Schimbă fișierul PDF / imagine…'
                        : 'Alege fișier PDF / imagine…'}
                    </button>
                  ) : null}
                  {uploadPickedPath ? (
                    <span className="pill pill-blue">
                      <span>{getFileBaseName(uploadPickedPath)}</span>
                      <button
                        type="button"
                        onClick={() => setUploadPickedPath(null)}
                        aria-label="Elimină fișierul"
                        style={{
                          background: 'transparent',
                          border: 'none',
                          padding: 0,
                          color: 'inherit',
                          cursor: 'pointer',
                          display: 'inline-flex'
                        }}
                      >
                        <X size={11} />
                      </button>
                    </span>
                  ) : null}
                </div>
              </div>
            </div>
          ) : null}

          {/* Target invoice summary (single allocate mode) */}
          {targetInvoice ? (
            <div className="card card-padded advance-target-card">
              <div className="row-between" style={{ gap: 12, flexWrap: 'wrap' }}>
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontWeight: 600, fontSize: 14 }}>
                    {targetInvoice.providerName}
                  </div>
                  <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', marginTop: 2 }}>
                    Factura <span className="num">{targetInvoice.invoiceNumber}</span> · Emisă:{' '}
                    <span className="num">{formatRoDate(targetInvoice.issueDate)}</span>
                  </div>
                </div>
                <div style={{ textAlign: 'right' }}>
                  <div className="num" style={{ fontSize: 16, fontWeight: 700 }}>
                    {formatRon(targetNetToPay)}
                  </div>
                  <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                    {targetCovered > 0n
                      ? `din ${formatRon(targetInvoice.remainingBani)} (${formatRon(targetCovered)} deja din avans)`
                      : 'de plată'}
                  </div>
                </div>
              </div>

              {targetInvoice.advanceOverAllocated ? (
                <div className="callout callout-amber" style={{ marginTop: 10, padding: '9px 12px' }}>
                  <AlertTriangle
                    size={15}
                    color="var(--amber)"
                    style={{ flexShrink: 0, marginTop: 1 }}
                  />
                  <div className="callout-text" style={{ fontSize: 12 }}>
                    Portalul raportează acum un rest mai mic decât suma alocată din avans. Verifică
                    alocarea existentă sau folosește „Actualizează soldul”.
                  </div>
                </div>
              ) : null}

              {targetInvoice.advanceDoubleCountingConflict ||
              targetUsage?.hasDoubleCountingConflict ? (
                <div className="callout callout-amber" style={{ marginTop: 10, padding: '9px 12px' }}>
                  <AlertTriangle
                    size={15}
                    color="var(--amber)"
                    style={{ flexShrink: 0, marginTop: 1 }}
                  />
                  <div className="callout-text" style={{ fontSize: 12 }}>
                    Această factură apare scăzută de două ori (alocare + consum anterior / acoperire
                    cumulată peste valoarea facturii). Nu am șters nimic automat — verifică fișa
                    avansului sau actualizează soldul.
                  </div>
                </div>
              ) : null}

              {targetActiveAllocations.length > 0 ? (
                <div className="advance-alloc-list">
                  <div className="field-label" style={{ marginTop: 8 }}>
                    Alocări active pe această factură
                  </div>
                  {targetActiveAllocations.map((alloc) => {
                    const src = sourceById.get(alloc.advanceSourceId);
                    const lockedByTransfer = Boolean(targetInvoice.activeTransferId);
                    const undoLock = getAllocationUndoLockReason(alloc, targetInvoice);
                    const isUndoLocked = undoLock.locked || lockedByTransfer;
                    const lockMsg = undoLock.locked
                      ? undoLock.messageRo ?? 'Anularea simplă este blocată — folosește „Actualizează soldul”.'
                      : 'Transfer activ sau confirmat pe această factură — anularea simplă este blocată.';
                    return (
                      <div key={alloc.id} className="advance-alloc-row">
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div style={{ fontSize: 12.5, fontWeight: 600 }}>
                            {src?.sourceKind === 'invoice_paid'
                              ? `Din factura ${src.sourceInvoiceNumber || 'avans'}`
                              : 'Din credit manual'}
                          </div>
                          <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                            <span className="num">{formatRon(alloc.allocatedBani)}</span>
                            {alloc.note ? ` · ${alloc.note}` : ''}
                          </div>
                          {undoLock.locked ? (
                            <div className="advance-undo-lock-hint" title={lockMsg}>
                              <Lock size={11} style={{ flexShrink: 0, marginTop: 2 }} />
                              <span>{lockMsg}</span>
                            </div>
                          ) : null}
                        </div>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={busy || isUndoLocked}
                          title={isUndoLocked ? lockMsg : 'Anulează alocarea locală'}
                          data-undo-locked={isUndoLocked ? 'true' : undefined}
                          data-undo-lock-reason={
                            undoLock.reasonCode ?? (lockedByTransfer ? 'active_transfer' : undefined)
                          }
                          onClick={() => void handleUndoAllocation(alloc.id)}
                        >
                          {isUndoLocked ? <Lock size={12} /> : <RotateCcw size={13} />}
                          Anulează
                        </button>
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </div>
          ) : null}

          {/* Empty-eligible-balance fallback */}
          {!showCreateForm &&
          ((mode.kind === 'allocate' && targetInvoice && targetNetToPay > 0n) ||
            mode.kind === 'allocate_batch') &&
          eligibleSourcesWithBalance.length === 0 ? (
            <div className="col" style={{ gap: 10 }}>
              <div
                className="card empty-state col"
                style={{ padding: '22px 16px', gap: 10, alignItems: 'center' }}
              >
                <p className="empty-desc" style={{ margin: 0 }}>
                  {ineligibleSourcesWithBalance.length > 0
                    ? `Nu există un avans disponibil compatibil cu furnizorul ${
                        mode.kind === 'allocate' && targetInvoice
                          ? `„${targetInvoice.providerName}”`
                          : 'facturilor selectate'
                      }. Avansurile de la alți furnizori nu pot fi folosite încrucișat.`
                    : 'Nu există momentan surse de avans cu sold disponibil pozitiv pentru această biserică.'}
                </p>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={busy}
                  onClick={() => {
                    setErrorRo(null);
                    setShowCreateForm(true);
                  }}
                >
                  <Plus size={13} />
                  Adaugă avans nou
                </button>
              </div>
              {ineligibleSourcesWithBalance.length > 0
                ? renderSourceSelectorList({ onSelect: () => undefined })
                : null}
            </div>
          ) : null}

          {/* Mode: single allocate form */}
          {targetInvoice &&
          !showCreateForm &&
          eligibleSourcesWithBalance.length > 0 &&
          targetNetToPay > 0n ? (
            <form
              id="advance-alloc-form"
              onSubmit={handleSubmitAllocate}
              className="col"
              style={{ gap: 13 }}
            >
              <div className="field">
                <div className="row-between">
                  <label className="field-label">Alege sursa de avans disponibil</label>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => setShowCreateForm(true)}
                  >
                    <Plus size={13} />
                    Adaugă avans nou
                  </button>
                </div>
                {renderSourceSelectorList({
                  onSelect: (src) => {
                    setSelectedSourceId(src.id);
                    const avail = stringToBani(src.remainingBani);
                    const autoAmt = targetMaxAllocatable < avail ? targetMaxAllocatable : avail;
                    setAllocAmountText(formatBaniForInput(autoAmt));
                    setErrorRo(null);
                  }
                })}
              </div>

              <div className="grid-2">
                <div className="field">
                  <label className="field-label">Suma scăzută din avans (RON)</label>
                  <input
                    type="text"
                    className="input num"
                    value={allocAmountText}
                    onChange={(e) => {
                      setAllocAmountText(e.target.value);
                      setErrorRo(null);
                    }}
                    placeholder="Ex: 150,00"
                    required
                  />
                  {allocValidationError ? (
                    <span className="field-hint" style={{ color: 'var(--red)' }}>
                      {allocValidationError}
                    </span>
                  ) : null}
                </div>
                <div className="field">
                  <label className="field-label">Notă opțională</label>
                  <input
                    type="text"
                    className="input"
                    value={allocNote}
                    onChange={(e) => setAllocNote(e.target.value)}
                    placeholder="Ex: Compensare regularizare"
                    maxLength={240}
                  />
                </div>
              </div>

              {remainingAfterPreview ? (
                <div className="advance-preview-box">
                  <Info size={15} color="var(--accent)" style={{ marginTop: 2, flexShrink: 0 }} />
                  <div className="col" style={{ gap: 3, fontSize: 12.5 }}>
                    <div>
                      {remainingAfterPreview.invoiceNetAfter === 0n ? (
                        <>
                          Factura va fi <strong>acoperită integral din avans</strong> (0,00 RON de
                          plată prin BCR George).
                        </>
                      ) : (
                        <>
                          Rămâne de achitat prin BCR George diferența exactă de{' '}
                          <strong className="num">
                            {formatRon(remainingAfterPreview.invoiceNetAfter)}
                          </strong>
                          .
                        </>
                      )}
                    </div>
                    <div style={{ color: 'var(--text-secondary)' }}>
                      {targetIncludedInAnchor && selectedSource?.activeCheckpoint ? (
                        <>
                          Factura este emisă până la data soldului confirmat (
                          <span className="num">
                            {formatRoDate(selectedSource.activeCheckpoint.effectiveDate)}
                          </span>
                          ) — nu se scade din nou din soldul disponibil azi (
                          <strong className="num">
                            {formatRon(remainingAfterPreview.sourceAvailAfter)}
                          </strong>
                          ).
                        </>
                      ) : (
                        <>
                          Sold disponibil azi după alocare:{' '}
                          <strong className="num">
                            {formatRon(remainingAfterPreview.sourceAvailAfter)}
                          </strong>
                        </>
                      )}
                    </div>
                  </div>
                </div>
              ) : null}
            </form>
          ) : null}

          {/* Mode: allocate_batch form */}
          {mode.kind === 'allocate_batch' &&
          !showCreateForm &&
          eligibleSourcesWithBalance.length > 0 ? (
            batchInvoices.length === 0 ? (
              <div className="card empty-state" style={{ padding: '24px 16px' }}>
                <p className="empty-desc">Nu există facturi selectate pentru alocarea în lot.</p>
              </div>
            ) : (
              <form
                id="advance-batch-form"
                onSubmit={handleSubmitAllocateBatch}
                className="col"
                style={{ gap: 13 }}
              >
                <div className="field">
                  <div className="row-between">
                    <label className="field-label">Alege sursa de avans disponibil</label>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => setShowCreateForm(true)}
                    >
                      <Plus size={13} />
                      Adaugă avans nou
                    </button>
                  </div>
                  {renderSourceSelectorList({
                    onSelect: (src) => {
                      setSelectedSourceId(src.id);
                      setErrorRo(null);
                    }
                  })}
                </div>

                {batchPreview ? (
                  <div className="card card-padded col" style={{ gap: 10 }}>
                    <div className="row-between" style={{ gap: 8 }}>
                      <div className="row" style={{ gap: 6 }}>
                        <Layers size={14} color="var(--accent)" />
                        <span className="field-label" style={{ margin: 0 }}>
                          Repartizare cronologică ({batchInvoices.length}{' '}
                          {batchInvoices.length === 1 ? 'factură' : 'facturi'})
                        </span>
                      </div>
                      <span style={{ fontSize: 11.5, color: 'var(--text-tertiary)' }}>
                        Cele mai vechi primele
                      </span>
                    </div>

                    {renderSequentialRowList(batchPreview.rows, true)}

                    <div className="advance-preview-box">
                      <Info size={15} color="var(--accent)" style={{ marginTop: 2, flexShrink: 0 }} />
                      <div className="col" style={{ gap: 3, fontSize: 12.5 }}>
                        <div>
                          Acoperit total:{' '}
                          <strong className="num">{formatRon(batchPreview.totalAllocated)}</strong> ·{' '}
                          {batchPreview.fullCount} integral
                          {batchPreview.partialCount > 0
                            ? `, ${batchPreview.partialCount} parțial`
                            : ''}
                          {batchPreview.uncoveredCount > 0
                            ? `, ${batchPreview.uncoveredCount} ${batchPreview.uncoveredCount === 1 ? 'neacoperită' : 'neacoperite'}`
                            : ''}
                        </div>
                        <div style={{ color: 'var(--text-secondary)' }}>
                          Sold disponibil după aplicare:{' '}
                          <strong className="num">
                            {formatRon(batchPreview.remainingAfter)}
                          </strong>
                          {batchPreview.totalBankDiff > 0n ? (
                            <>
                              {' '}
                              · Rest prin bancă:{' '}
                              <strong className="num">
                                {formatRon(batchPreview.totalBankDiff)}
                              </strong>
                            </>
                          ) : null}
                        </div>
                      </div>
                    </div>
                  </div>
                ) : null}

                <div className="field">
                  <label className="field-label">Notă opțională</label>
                  <input
                    type="text"
                    className="input"
                    value={allocNote}
                    onChange={(e) => setAllocNote(e.target.value)}
                    placeholder="Ex: Compensare lot din avans"
                    maxLength={240}
                  />
                </div>
              </form>
            )
          ) : null}

          {/* Mode: create_source or inline add source */}
          {showCreateForm && mode.kind !== 'upload_advance_proof' ? (
            <form
              id="advance-create-form"
              onSubmit={handleSubmitCreateSource}
              className="card card-padded col"
              style={{ gap: 12 }}
            >
              <div className="row-between">
                <div className="row" style={{ gap: 7 }}>
                  <Coins size={16} color="var(--accent)" />
                  <span style={{ fontWeight: 600, fontSize: 13.5 }}>
                    {mode.kind === 'create_source'
                      ? `Înregistrează factura ${sourceInvoiceForCreate?.invoiceNumber ?? ''} ca sursă de avans`
                      : 'Adaugă o sursă nouă de avans'}
                  </span>
                </div>
                {mode.kind !== 'create_source' &&
                (eligibleSourcesWithBalance.length > 0 || mode.kind === 'manage_location') ? (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => setShowCreateForm(false)}
                  >
                    Înapoi
                  </button>
                ) : null}
              </div>

              {mode.kind !== 'create_source' ? (
                <div
                  className="segmented"
                  role="group"
                  aria-label="Tip sursă de avans"
                  style={{ alignSelf: 'flex-start' }}
                >
                  <button
                    type="button"
                    className={`segmented-btn ${newSourceKind === 'invoice_paid' ? 'active' : ''}`}
                    onClick={() => {
                      setNewSourceKind('invoice_paid');
                      if (selectedNewSourceInv) {
                        setNewSourceAmountText(
                          formatBaniForInput(stringToBani(selectedNewSourceInv.sumaBani))
                        );
                      }
                    }}
                  >
                    Factură achitată
                  </button>
                  <button
                    type="button"
                    className={`segmented-btn ${newSourceKind === 'manual_credit' ? 'active' : ''}`}
                    onClick={() => setNewSourceKind('manual_credit')}
                  >
                    Credit manual
                  </button>
                </div>
              ) : null}

              {newSourceKind === 'invoice_paid' && mode.kind !== 'create_source' ? (
                paidCandidateInvoices.length > 0 ? (
                  <div className="field">
                    <label className="field-label">Factură de avans achitată</label>
                    <select
                      className="select"
                      value={newSourceInvoiceId}
                      onChange={(e) => {
                        setNewSourceInvoiceId(e.target.value);
                        const found = paidCandidateInvoices.find((i) => i.id === e.target.value);
                        if (found) {
                          setNewSourceAmountText(formatBaniForInput(stringToBani(found.sumaBani)));
                        }
                      }}
                    >
                      {paidCandidateInvoices.map((inv) => (
                        <option key={inv.id} value={inv.id}>
                          {inv.providerName} · Nr. {inv.invoiceNumber} · {formatRon(inv.sumaBani)} (
                          {formatRoDate(inv.issueDate)})
                        </option>
                      ))}
                    </select>
                  </div>
                ) : (
                  <div className="onboard-loc-note-inline">
                    <Info size={14} color="var(--accent)" style={{ flexShrink: 0, marginTop: 1 }} />
                    <span>
                      Nu există încă facturi achitate disponibile la această biserică. Poți adăuga un
                      credit manual.
                    </span>
                  </div>
                )
              ) : null}

              <div className="grid-2">
                <div className="field">
                  <label className="field-label">
                    {newSourceKind === 'invoice_paid'
                      ? 'Valoare inițială factură (fixă)'
                      : 'Sumă inițială avans (RON)'}
                  </label>
                  <input
                    type="text"
                    className="input num"
                    value={
                      newSourceKind === 'invoice_paid' && selectedNewSourceInv
                        ? formatBaniForInput(stringToBani(selectedNewSourceInv.sumaBani))
                        : newSourceAmountText
                    }
                    readOnly={newSourceKind === 'invoice_paid' && Boolean(selectedNewSourceInv)}
                    onChange={(e) => {
                      setNewSourceAmountText(e.target.value);
                      setErrorRo(null);
                    }}
                    placeholder="Ex: 500,00"
                    required
                  />
                </div>
                <div className="field">
                  <label className="field-label">Notă (opțional)</label>
                  <input
                    type="text"
                    className="input"
                    value={newSourceNote}
                    onChange={(e) => setNewSourceNote(e.target.value)}
                    placeholder="Ex: Factură în avans gaze"
                    maxLength={240}
                  />
                </div>
              </div>

              {newSourceKind === 'invoice_paid' ? (
                <details
                  className="advance-archived-details"
                  open={includeInitialCp}
                  onToggle={(e) => setIncludeInitialCp((e.target as HTMLDetailsElement).open)}
                >
                  <summary>
                    <Calendar size={13} color="var(--accent)" />
                    <span>Ai deja un sold confirmat din tabelul contabilității? (opțional)</span>
                    <ChevronDown size={13} style={{ marginLeft: 'auto' }} />
                  </summary>
                  <div className="col" style={{ gap: 10, marginTop: 10 }}>
                    <div className="grid-2" style={{ gap: 10 }}>
                      <div className="field">
                        <label className="field-label">Data tabelului</label>
                        <input
                          type="date"
                          className="input num"
                          value={initCpDate}
                          onChange={(e) => setInitCpDate(e.target.value)}
                          disabled={busy}
                        />
                      </div>
                      <div className="field">
                        <label className="field-label">Sold din tabel (RON)</label>
                        <input
                          type="text"
                          className="input num"
                          value={initCpBalanceText}
                          onChange={(e) => setInitCpBalanceText(e.target.value)}
                          placeholder="Ex: 2.599,65"
                          disabled={busy}
                        />
                      </div>
                    </div>
                    {onPickAdvanceDocumentFile ? (
                      <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={busy}
                          onClick={() => void handlePickDoc(setInitCpDocPath)}
                        >
                          <Paperclip size={12} />
                          {initCpDocPath ? 'Schimbă fișierul' : 'Atașează tabelul (PDF / Excel)'}
                        </button>
                        {initCpDocPath ? (
                          <span className="pill pill-blue">{getFileBaseName(initCpDocPath)}</span>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                </details>
              ) : null}

              {newSourceKind === 'manual_credit' && !anyProvider ? (
                <div className="field">
                  <label className="field-label" htmlFor="advance-manual-provider">
                    Furnizor (obligatoriu)
                  </label>
                  {locationProviderOptions.length > 0 ? (
                    <>
                      <select
                        id="advance-manual-provider"
                        className="select"
                        value={newSourceProviderChoice}
                        onChange={(e) => {
                          setNewSourceProviderChoice(e.target.value);
                          setErrorRo(null);
                        }}
                        required
                      >
                        <option value="">Alege furnizorul…</option>
                        {locationProviderOptions.map((prov) => (
                          <option key={prov} value={prov}>
                            {prov}
                          </option>
                        ))}
                        <option value="__custom__">Alt furnizor (introdu numele)…</option>
                      </select>
                      {newSourceProviderChoice === '__custom__' ? (
                        <input
                          type="text"
                          className="input"
                          value={newSourceCustomProvider}
                          onChange={(e) => {
                            setNewSourceCustomProvider(e.target.value);
                            setErrorRo(null);
                          }}
                          placeholder="Ex: ENGIE ROMANIA S.A."
                          maxLength={160}
                          required
                          style={{ marginTop: 6 }}
                        />
                      ) : null}
                    </>
                  ) : (
                    <input
                      id="advance-manual-provider"
                      type="text"
                      className="input"
                      value={newSourceCustomProvider}
                      onChange={(e) => {
                        setNewSourceCustomProvider(e.target.value);
                        setErrorRo(null);
                      }}
                      placeholder="Ex: ENGIE ROMANIA S.A."
                      maxLength={160}
                      required
                    />
                  )}
                </div>
              ) : null}

              <label className="row" style={{ gap: 8, cursor: 'pointer', fontSize: 12.5 }}>
                <input
                  type="checkbox"
                  className="checkbox"
                  checked={anyProvider}
                  onChange={(e) => setAnyProvider(e.target.checked)}
                />
                <span>Valabil pentru orice furnizor al acestei biserici</span>
              </label>
            </form>
          ) : null}

          {/* Mode: manage_location -> Fișa avansului (clean AdvanceFisaCard + focusSourceId support) */}
          {mode.kind === 'manage_location' ? (
            <div className="col" style={{ gap: 12 }}>
              <div className="row-between">
                <div className="field-label">
                  {focusedActiveSource
                    ? 'Avans selectat'
                    : `Avansuri active (${activeLocationSources.length})`}
                </div>
                {!showCreateForm ? (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => setShowCreateForm(true)}
                  >
                    <Plus size={13} />
                    Adaugă avans nou
                  </button>
                ) : null}
              </div>

              {activeLocationSources.length === 0 ? (
                <div className="card empty-state" style={{ padding: '24px 16px' }}>
                  <p className="empty-desc">
                    Nu există surse active de avans pentru această biserică.
                  </p>
                </div>
              ) : focusedActiveSource ? (
                <>
                  <AdvanceFisaCard
                    key={focusedActiveSource.id}
                    source={focusedActiveSource}
                    isFocused
                    {...sharedFisaCallbacks}
                  />
                  {otherActiveSources.length > 0 ? (
                    <details className="advance-other-sources-details">
                      <summary>
                        <Wallet size={13} />
                        <span>
                          Alte surse de avans ale acestei biserici ({otherActiveSources.length})
                        </span>
                        <ChevronDown size={13} style={{ marginLeft: 'auto' }} />
                      </summary>
                      <div className="col" style={{ gap: 10, marginTop: 10 }}>
                        {otherActiveSources.map((src) => (
                          <AdvanceFisaCard key={src.id} source={src} {...sharedFisaCallbacks} />
                        ))}
                      </div>
                    </details>
                  ) : null}
                </>
              ) : (
                activeLocationSources.map((src) => (
                  <AdvanceFisaCard key={src.id} source={src} {...sharedFisaCallbacks} />
                ))
              )}

              {archivedLocationSources.length > 0 ? (
                <details
                  className="advance-archived-details"
                  open={Boolean(focusedArchivedSource)}
                >
                  <summary>
                    <Archive size={13} />
                    <span>Avansuri arhivate ({archivedLocationSources.length})</span>
                    <ChevronDown size={13} style={{ marginLeft: 'auto' }} />
                  </summary>
                  <div className="col" style={{ gap: 10, marginTop: 10 }}>
                    {archivedLocationSources.map((src) => (
                      <AdvanceFisaCard
                        key={src.id}
                        source={src}
                        isArchived
                        isFocused={focusedArchivedSource?.id === src.id}
                        {...sharedFisaCallbacks}
                      />
                    ))}
                  </div>
                </details>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="sheet-footer">
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={onClose}>
            Închide
          </button>

          <div className="row" style={{ gap: 8 }}>
            {mode.kind === 'upload_advance_proof' ? (
              <button
                type="button"
                className="btn btn-primary"
                disabled={busy || !canSubmitUploadAdvanceProof}
                onClick={() => void handleUploadAdvanceProofSubmit()}
              >
                <FileUp size={14} />
                {busy ? 'Se încarcă…' : 'Încarcă pe e-utilitati.ro'}
              </button>
            ) : showCreateForm ? (
              <button
                type="submit"
                form="advance-create-form"
                className="btn btn-primary"
                disabled={busy}
              >
                {busy ? 'Se salvează…' : 'Salvează avansul'}
              </button>
            ) : mode.kind === 'allocate_batch' && eligibleSourcesWithBalance.length > 0 ? (
              <button
                type="submit"
                form="advance-batch-form"
                className="btn btn-primary"
                disabled={busy || !onAllocateBatch || batchWillCoverCount === 0}
              >
                {busy
                  ? 'Se aplică…'
                  : `Aplică din avans (${batchWillCoverCount} ${batchWillCoverCount === 1 ? 'factură' : 'facturi'})`}
              </button>
            ) : targetInvoice && eligibleSourcesWithBalance.length > 0 && targetNetToPay > 0n ? (
              <button
                type="submit"
                form="advance-alloc-form"
                className="btn btn-primary"
                disabled={busy || Boolean(allocValidationError)}
              >
                {busy ? 'Se aplică…' : 'Aplică scăderea din avans'}
              </button>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
};
