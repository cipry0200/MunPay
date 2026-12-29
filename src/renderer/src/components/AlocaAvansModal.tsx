import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  Calendar,
  CheckCircle2,
  ChevronDown,
  Coins,
  FileCheck2,
  FileSpreadsheet,
  FileUp,
  Info,
  Layers,
  Paperclip,
  Plus,
  Receipt,
  RotateCcw,
  ShieldCheck,
  Wallet,
  X
} from 'lucide-react';
import {
  computeAdvanceSourceBalance,
  getInvoiceAdvanceCoveredBani,
  getInvoiceNetToPayBani,
  isAdjustmentPostAnchor,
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
  UploadAdvancePortalProofResult
} from '@shared/types';
import { formatRoDate, splitFriendlyError } from '@renderer/src/utils/formatters';

export type AlocaAvansModalMode =
  | { kind: 'allocate'; invoice: InvoiceRecord }
  | { kind: 'allocate_batch'; invoices: InvoiceRecord[] }
  | { kind: 'create_source'; invoice: InvoiceRecord }
  | { kind: 'manage_location'; portalAccountId: string; consumptionId: string; locationName: string }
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

type TimelineEntry =
  | { kind: 'checkpoint'; sortKey: string; recon: AdvanceReconciliation }
  | { kind: 'adjustment'; sortKey: string; recon: AdvanceReconciliation }
  | { kind: 'allocation'; sortKey: string; alloc: AdvanceAllocation; included: boolean };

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

function isPortalSafeDocFile(fileNameOrPath: string): boolean {
  const lower = fileNameOrPath.trim().toLowerCase();
  return (
    lower.endsWith('.pdf') ||
    lower.endsWith('.jpg') ||
    lower.endsWith('.jpeg') ||
    lower.endsWith('.png')
  );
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

function getInvoiceIneligibilityReason(
  inv: InvoiceRecord,
  source: AdvanceSource | null,
  locationRule: ChurchLocation['rule'] | undefined,
  activeAllocSetForSource: Set<string>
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
  if (source && activeAllocSetForSource.has(inv.id)) {
    return 'Deja alocată din acest avans';
  }
  if (getInvoiceNetToPayBani(inv) <= 0n) return 'Nimic de plată';
  return null;
}

function buildSequentialPreview(
  targetInvoices: InvoiceRecord[],
  source: AdvanceSource | null,
  locationRule: ChurchLocation['rule'] | undefined,
  activeAllocSetForSource: Set<string>,
  uncheckedIds?: Set<string>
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
    if (uncheckedIds?.has(inv.id)) {
      rows.push({
        invoice: inv,
        netToPay,
        allocated: 0n,
        bankDiff: netToPay,
        status: 'skipped',
        skipReason: 'Deselectată'
      });
      continue;
    }

    const reason = getInvoiceIneligibilityReason(inv, source, locationRule, activeAllocSetForSource);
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
      ? netToPay
      : remaining < netToPay
        ? remaining
        : netToPay;
    const bankDiff = netToPay - allocated;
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

  const activeSourcesWithBalance = useMemo(() => {
    const preferredProvider =
      mode.kind === 'allocate'
        ? targetInvoice?.providerName.trim().toLowerCase() ?? ''
        : mode.kind === 'allocate_batch'
          ? (batchCommonProvider || batchInvoices[0]?.providerName || '').trim().toLowerCase()
          : '';

    return activeLocationSources
      .filter((s) => stringToBani(s.remainingBani) > 0n)
      .sort((a, b) => {
        if (preferredProvider) {
          const aProv = a.providerName.trim().toLowerCase();
          const bProv = b.providerName.trim().toLowerCase();
          const aRank = aProv === preferredProvider ? 0 : aProv === '' ? 1 : 2;
          const bRank = bProv === preferredProvider ? 0 : bProv === '' ? 1 : 2;
          if (aRank !== bRank) return aRank - bRank;
        }
        return a.createdAt.localeCompare(b.createdAt);
      });
  }, [activeLocationSources, mode.kind, targetInvoice, batchCommonProvider, batchInvoices]);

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

  const invoiceById = useMemo(
    () => new Map(invoices.map((i) => [i.id, i])),
    [invoices]
  );

  const targetActiveAllocations = useMemo(() => {
    if (!targetInvoice) return [];
    return advanceAllocations.filter(
      (a) => a.targetInvoiceRecordId === targetInvoice.id && a.status === 'active'
    );
  }, [advanceAllocations, targetInvoice]);

  const totalLocationAvailableBani = useMemo(
    () =>
      activeLocationSources.reduce((acc, s) => acc + stringToBani(s.remainingBani), 0n),
    [activeLocationSources]
  );

  const [selectedSourceId, setSelectedSourceId] = useState<string>(
    () => activeSourcesWithBalance[0]?.id ?? ''
  );
  const effectiveSourceId = activeSourcesWithBalance.some((s) => s.id === selectedSourceId)
    ? selectedSourceId
    : activeSourcesWithBalance[0]?.id ?? '';
  const selectedSource =
    activeSourcesWithBalance.find((s) => s.id === effectiveSourceId) ?? null;

  const targetNetToPay = targetInvoice ? getInvoiceNetToPayBani(targetInvoice) : 0n;
  const targetCovered = targetInvoice ? getInvoiceAdvanceCoveredBani(targetInvoice) : 0n;
  const defaultAllocBani = useMemo(() => {
    if (!targetInvoice || !selectedSource) return 0n;
    const avail = stringToBani(selectedSource.remainingBani);
    return targetNetToPay < avail ? targetNetToPay : avail;
  }, [targetInvoice, selectedSource, targetNetToPay]);

  const [allocAmountText, setAllocAmountText] = useState<string>(() =>
    defaultAllocBani > 0n ? formatBaniForInput(defaultAllocBani) : ''
  );
  const [allocNote, setAllocNote] = useState('');

  // Create-source form state
  const [showCreateForm, setShowCreateForm] = useState<boolean>(
    () =>
      mode.kind === 'create_source' ||
      ((mode.kind === 'allocate' || mode.kind === 'allocate_batch') &&
        activeSourcesWithBalance.length === 0)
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
  const [anyProvider, setAnyProvider] = useState<boolean>(
    () => mode.kind === 'allocate_batch' && !batchCommonProvider
  );
  const [newSourceNote, setNewSourceNote] = useState('');
  const [includeInitialCp, setIncludeInitialCp] = useState(false);
  const [initCpDate, setInitCpDate] = useState<string>(todayIsoDate);
  const [initCpBalanceText, setInitCpBalanceText] = useState('');
  const [initCpDocPath, setInitCpDocPath] = useState<string | null>(null);

  // Checkpoint panel ("Confirmă sold cu contabilitatea")
  const [cpOpenSourceId, setCpOpenSourceId] = useState<string | null>(null);
  const [cpMode, setCpMode] = useState<AdvanceCutoffMode>('cutoff_date');
  const [cpDate, setCpDate] = useState<string>(todayIsoDate);
  const [cpBalanceText, setCpBalanceText] = useState('');
  const [cpDocPath, setCpDocPath] = useState<string | null>(null);
  const [cpNote, setCpNote] = useState('');

  // Portal-paid linked adjustment panel ("+ Factură achitată pe portal")
  const [adjOpenSourceId, setAdjOpenSourceId] = useState<string | null>(null);
  const [adjLinkedInvoiceId, setAdjLinkedInvoiceId] = useState('');
  const [adjDate, setAdjDate] = useState<string>(todayIsoDate);
  const [adjAmountText, setAdjAmountText] = useState('');
  const [adjNote, setAdjNote] = useState('');

  // Bulk apply inside Fișa avansului
  const [bulkOpenSourceId, setBulkOpenSourceId] = useState<string | null>(null);
  const [bulkUncheckedIdsBySource, setBulkUncheckedIdsBySource] = useState<
    Record<string, string[]>
  >({});
  const [bulkNote, setBulkNote] = useState('');

  // Upload advance proof mode state
  const uploadSourceCheckpoint = useMemo(() => {
    if (!uploadTargetInvoice) return null;
    const alloc = advanceAllocations.find(
      (a) => a.status === 'active' && a.targetInvoiceRecordId === uploadTargetInvoice.id
    );
    if (!alloc) return null;
    const src = sourceById.get(alloc.advanceSourceId);
    if (src?.activeCheckpoint?.documentRelPath) return src.activeCheckpoint;
    const anyCpWithDoc = advanceReconciliations.find(
      (r) =>
        r.status === 'active' &&
        r.kind === 'checkpoint' &&
        r.advanceSourceId === alloc.advanceSourceId &&
        Boolean(r.documentRelPath)
    );
    return anyCpWithDoc ?? null;
  }, [uploadTargetInvoice, advanceAllocations, sourceById, advanceReconciliations]);

  const [uploadPickedPath, setUploadPickedPath] = useState<string | null>(null);
  const [useCheckpointDoc, setUseCheckpointDoc] = useState<boolean>(() =>
    Boolean(
      uploadSourceCheckpoint?.documentFileName &&
        isPortalSafeDocFile(uploadSourceCheckpoint.documentFileName) &&
        (uploadSourceCheckpoint.documentSizeBytes ?? 0) <= 4_194_304
    )
  );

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
    if (!allocAmountText.trim()) return 'Introdu suma pe care vrei să o scazi din avans.';
    if (parsedAllocBani === null || parsedAllocBani <= 0n) {
      return 'Suma trebuie să fie un număr pozitiv (ex: 150,00).';
    }
    const avail = stringToBani(selectedSource.remainingBani);
    if (!targetIncludedInAnchor && parsedAllocBani > avail) {
      return `Suma depășește soldul disponibil al avansului (${formatRon(avail)}).`;
    }
    if (parsedAllocBani > targetNetToPay) {
      return `Suma depășește restul rămas al facturii (${formatRon(targetNetToPay)}).`;
    }
    return null;
  }, [targetInvoice, selectedSource, allocAmountText, parsedAllocBani, targetNetToPay, targetIncludedInAnchor]);

  const batchPreview = useMemo(() => {
    if (mode.kind !== 'allocate_batch') return null;
    const allocSet = selectedSource
      ? activeAllocsBySourceId.get(selectedSource.id) ?? new Set<string>()
      : new Set<string>();
    return buildSequentialPreview(
      batchInvoices,
      selectedSource,
      locationObj?.rule,
      allocSet
    );
  }, [mode.kind, batchInvoices, selectedSource, locationObj?.rule, activeAllocsBySourceId]);

  function getCandidatesForSource(src: AdvanceSource): InvoiceRecord[] {
    if (src.status !== 'active' || stringToBani(src.remainingBani) <= 0n) return [];
    const srcProv = src.providerName.trim().toLowerCase();
    const allocSet = activeAllocsBySourceId.get(src.id) ?? new Set<string>();
    return locationInvoices
      .filter((inv) => {
        if (srcProv && inv.providerName.trim().toLowerCase() !== srcProv) return false;
        return (
          getInvoiceIneligibilityReason(inv, src, locationObj?.rule, allocSet) === null
        );
      })
      .sort(compareInvoicesChronological);
  }

  function getPaidLinkCandidatesForSource(src: AdvanceSource): InvoiceRecord[] {
    const srcProv = src.providerName.trim().toLowerCase();
    const alreadyLinked = new Set(
      advanceReconciliations
        .filter((r) => r.status === 'active' && r.advanceSourceId === src.id && r.linkedInvoiceRecordId)
        .map((r) => r.linkedInvoiceRecordId!)
    );
    return locationInvoices
      .filter((inv) => {
        if (!inv.isPaid || inv.isHidden) return false;
        if (src.sourceInvoiceRecordId && inv.id === src.sourceInvoiceRecordId) return false;
        if (alreadyLinked.has(inv.id)) return false;
        if (srcProv && inv.providerName.trim().toLowerCase() !== srcProv) return false;
        return stringToBani(inv.sumaBani) > 0n;
      })
      .sort((a, b) => (b.issueDate || '').localeCompare(a.issueDate || ''));
  }

  function openCheckpointPanel(src: AdvanceSource) {
    setBulkOpenSourceId(null);
    setAdjOpenSourceId(null);
    setCpOpenSourceId(src.id);
    setCpMode('cutoff_date');
    setCpDate(todayIsoDate());
    setCpBalanceText(formatBaniForInput(stringToBani(src.remainingBani)));
    setCpDocPath(null);
    setCpNote('');
    setErrorRo(null);
    setFeedbackRo(null);
  }

  function openAdjustmentPanel(src: AdvanceSource) {
    setBulkOpenSourceId(null);
    setCpOpenSourceId(null);
    const candidates = getPaidLinkCandidatesForSource(src);
    setAdjOpenSourceId(src.id);
    setAdjLinkedInvoiceId(candidates[0]?.id ?? '');
    setAdjDate(candidates[0]?.issueDate || todayIsoDate());
    setAdjAmountText(
      candidates[0] ? formatBaniForInput(stringToBani(candidates[0].sumaBani)) : ''
    );
    setAdjNote(
      candidates[0]
        ? `Factură achitată pe portal (${candidates[0].invoiceNumber}) din acest avans`
        : ''
    );
    setErrorRo(null);
    setFeedbackRo(null);
  }

  function computeCheckpointPreview(src: AdvanceSource) {
    const activeRecons = advanceReconciliations.filter(
      (r) => r.advanceSourceId === src.id && r.status === 'active'
    );
    const activeAllocs = advanceAllocations.filter(
      (a) => a.advanceSourceId === src.id && a.status === 'active'
    );
    const parsedBal = parseNonNegativeRonInputToBani(cpBalanceText);
    if (!cpBalanceText.trim()) {
      return { error: 'Introdu soldul confirmat cu contabilitatea (0,00 sau mai mare).', parsedBal: null, projected: null, diffVsPrior: null };
    }
    if (parsedBal === null || parsedBal < 0n) {
      return { error: 'Suma trebuie să fie validă (ex: 2.599,65 sau 0,00).', parsedBal: null, projected: null, diffVsPrior: null };
    }
    if (cpMode === 'cutoff_date' && !/^\d{4}-\d{2}-\d{2}$/.test(cpDate)) {
      return { error: 'Alege o dată validă pentru tabelul contabilității.', parsedBal, projected: null, diffVsPrior: null };
    }

    const prior = computeAdvanceSourceBalance({
      initialAmountBani: src.initialAmountBani,
      reconciliations: activeRecons,
      allocations: activeAllocs
    });
    const fakeCp: AdvanceReconciliation = {
      id: '__preview_cp__',
      advanceSourceId: src.id,
      kind: 'checkpoint',
      cutoffMode: cpMode,
      effectiveDate: cpMode === 'cutoff_date' ? cpDate : todayIsoDate(),
      confirmedBalanceBani: baniToString(parsedBal),
      deltaBani: '0',
      linkedInvoiceRecordId: null,
      documentRelPath: null,
      documentFileName: '',
      documentSha256: null,
      documentSizeBytes: null,
      note: '',
      status: 'active',
      createdAt: '9999-12-31T23:59:59.999Z',
      reversedAt: null
    };
    const projected = computeAdvanceSourceBalance({
      initialAmountBani: src.initialAmountBani,
      reconciliations: [...activeRecons, fakeCp],
      allocations: activeAllocs
    });
    if (projected.rawRemainingBani < 0n) {
      return {
        error: `Soldul confirmat (${formatRon(parsedBal)}) este mai mic decât facturile deja scăzute după ${formatRoDate(fakeCp.effectiveDate)} (${formatRon(projected.postAnchorConsumedBani)}). Verifică data sau anulează o alocare.`,
        parsedBal,
        projected,
        diffVsPrior: projected.rawRemainingBani - prior.rawRemainingBani
      };
    }
    return {
      error: null,
      parsedBal,
      projected,
      diffVsPrior: projected.rawRemainingBani - prior.rawRemainingBani
    };
  }

  async function handlePickDoc(setter: (p: string | null) => void) {
    if (!onPickAdvanceDocumentFile) return;
    setErrorRo(null);
    try {
      const path = await onPickAdvanceDocumentFile();
      if (path) setter(path);
    } catch (err) {
      setErrorRo(splitFriendlyError(err, 'Nu am putut selecta fișierul.').messageRo);
    }
  }

  async function handleSubmitCheckpoint(src: AdvanceSource) {
    if (!onRecordCheckpoint) return;
    const preview = computeCheckpointPreview(src);
    if (preview.error || preview.parsedBal === null) {
      setErrorRo(preview.error ?? 'Verifică valorile introduse.');
      return;
    }
    setBusy(true);
    setErrorRo(null);
    setFeedbackRo(null);
    try {
      const res = await onRecordCheckpoint({
        advanceSourceId: src.id,
        cutoffMode: cpMode,
        effectiveDate: cpMode === 'cutoff_date' ? cpDate : todayIsoDate(),
        confirmedBalanceBani: baniToString(preview.parsedBal),
        sourceDocumentPath: cpDocPath ?? undefined,
        note: cpNote.trim() || undefined
      });
      setCpOpenSourceId(null);
      setCpDocPath(null);
      setCpNote('');
      setFeedbackRo(
        `Reper contabil salvat (${cpMode === 'cutoff_date' ? formatRoDate(cpDate) : 'sold azi'}). Disponibil acum: ${formatRon(res.source.remainingBani)}.`
      );
    } catch (err) {
      setErrorRo(splitFriendlyError(err, 'Nu am putut salva confirmarea de sold.').messageRo);
    } finally {
      setBusy(false);
    }
  }

  async function handleSubmitAdjustment(src: AdvanceSource) {
    if (!onRecordAdjustment) return;
    const parsed = parseRonInputToBani(adjAmountText);
    if (parsed === null || parsed <= 0n) {
      setErrorRo('Introdu o sumă pozitivă validă (ex: 38,20).');
      return;
    }
    const avail = stringToBani(src.remainingBani);
    if (parsed > avail) {
      setErrorRo(`Suma depășește soldul disponibil (${formatRon(avail)}).`);
      return;
    }
    setBusy(true);
    setErrorRo(null);
    setFeedbackRo(null);
    try {
      const res = await onRecordAdjustment({
        advanceSourceId: src.id,
        effectiveDate: adjDate || todayIsoDate(),
        deltaBani: `-${baniToString(parsed)}`,
        linkedInvoiceRecordId: adjLinkedInvoiceId || undefined,
        note: adjNote.trim() || undefined
      });
      setAdjOpenSourceId(null);
      setAdjNote('');
      setFeedbackRo(
        `Factură dedusă din avans (−${formatRon(parsed)}). Disponibil acum: ${formatRon(res.source.remainingBani)}.`
      );
    } catch (err) {
      setErrorRo(splitFriendlyError(err, 'Nu am putut înregistra ajustarea.').messageRo);
    } finally {
      setBusy(false);
    }
  }

  async function handleUndoReconciliation(reconciliationId: string) {
    if (!onReverseReconciliation) return;
    setBusy(true);
    setErrorRo(null);
    setFeedbackRo(null);
    try {
      const res = await onReverseReconciliation({ reconciliationId });
      setFeedbackRo(
        `Înregistrarea a fost anulată. Disponibil acum: ${formatRon(res.source.remainingBani)}.`
      );
    } catch (err) {
      setErrorRo(splitFriendlyError(err, 'Nu am putut anula această înregistrare.').messageRo);
    } finally {
      setBusy(false);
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

  async function handleSubmitSourceBulkApply(
    src: AdvanceSource,
    willCoverInvoices: InvoiceRecord[]
  ) {
    if (!onAllocateBatch) return;
    if (willCoverInvoices.length === 0) {
      setErrorRo('Selectează cel puțin o factură care poate fi acoperită din soldul disponibil.');
      return;
    }
    setBusy(true);
    setErrorRo(null);
    setFeedbackRo(null);
    try {
      const res = await onAllocateBatch({
        advanceSourceId: src.id,
        items: willCoverInvoices.map((inv) => ({
          targetInvoiceRecordId: inv.id
        })),
        note: bulkNote.trim() || undefined
      });
      setBulkOpenSourceId(null);
      setBulkNote('');
      setBulkUncheckedIdsBySource((prev) => {
        const next = { ...prev };
        delete next[src.id];
        return next;
      });
      const skippedCount = res.skippedInvoiceIds.length;
      setFeedbackRo(
        `Aplicat din avans pe ${res.allocations.length} ${res.allocations.length === 1 ? 'factură' : 'facturi'}` +
          (skippedCount > 0 ? ` (${skippedCount} omise)` : '') +
          `. Sold rămas: ${formatRon(res.source.remainingBani)}.`
      );
    } catch (err) {
      setErrorRo(splitFriendlyError(err, 'Nu am putut aplica avansul în lot.').messageRo);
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
        setErrorRo('Introdu un sold confirmat valid în tabelul contabilității (0,00 sau mai mare).');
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
        note: `Confirmare tabel contabilitate (${formatRoDate(initCpDate)})`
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
        providerName: anyProvider
          ? ''
          : newSourceKind === 'invoice_paid'
            ? selectedNewSourceInv?.providerName ?? ''
            : mode.kind === 'allocate_batch'
              ? batchCommonProvider
              : targetInvoice?.providerName ?? '',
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
        const autoAmt = targetNetToPay < avail ? targetNetToPay : avail;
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
      setFeedbackRo('Alocarea a fost anulată, iar soldul avansului a fost restabilit.');
    } catch (err) {
      setErrorRo(splitFriendlyError(err, 'Nu am putut anula alocarea din avans.').messageRo);
    } finally {
      setBusy(false);
    }
  }

  async function handleArchiveSource(sourceId: string) {
    setBusy(true);
    setErrorRo(null);
    setFeedbackRo(null);
    try {
      await onArchiveSource(sourceId);
      if (cpOpenSourceId === sourceId) setCpOpenSourceId(null);
      if (adjOpenSourceId === sourceId) setAdjOpenSourceId(null);
      if (bulkOpenSourceId === sourceId) setBulkOpenSourceId(null);
      setFeedbackRo('Sursa de avans a fost arhivată.');
    } catch (err) {
      setErrorRo(splitFriendlyError(err, 'Nu am putut arhiva sursa de avans.').messageRo);
    } finally {
      setBusy(false);
    }
  }

  async function handleUploadAdvanceProofSubmit() {
    if (!uploadTargetInvoice || !onUploadAdvancePortalProof) return;
    setBusy(true);
    setErrorRo(null);
    setFeedbackRo(null);
    try {
      await onUploadAdvancePortalProof({
        invoiceRecordId: uploadTargetInvoice.id,
        filePath: uploadPickedPath ?? undefined,
        reconciliationId:
          !uploadPickedPath && useCheckpointDoc && uploadSourceCheckpoint
            ? uploadSourceCheckpoint.id
            : undefined
      });
      onClose();
    } catch (err) {
      setErrorRo(splitFriendlyError(err, 'Nu am putut încărca dovada pe portal.').messageRo);
    } finally {
      setBusy(false);
    }
  }

  function renderSourceSelectorList(opts: {
    preferredProvider: string;
    onSelect: (src: AdvanceSource) => void;
  }) {
    return (
      <div className="col" style={{ gap: 8 }}>
        {activeSourcesWithBalance.map((src) => {
          const isSelected = src.id === effectiveSourceId;
          const init = stringToBani(src.initialAmountBani);
          const avail = stringToBani(src.remainingBani);
          const providerMatches =
            !src.providerName ||
            !opts.preferredProvider ||
            src.providerName.trim().toLowerCase() === opts.preferredProvider;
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
                      <span className={`pill ${providerMatches ? 'pill-green' : 'pill-neutral'}`}>
                        {src.providerName}
                      </span>
                    ) : (
                      <span className="pill pill-blue">Orice furnizor</span>
                    )}
                  </div>
                  <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginTop: 2 }}>
                    {src.activeCheckpoint
                      ? `Confirmat la ${formatRoDate(src.activeCheckpoint.effectiveDate)} (${formatRon(src.activeCheckpoint.confirmedBalanceBani ?? src.initialAmountBani)})`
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
            style={{ opacity: r.status === 'skipped' ? 0.6 : 1 }}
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
                  <div className="num" style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--green)' }}>
                    −{formatRon(r.allocated)}
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--green)' }}>Acoperită integral</div>
                </>
              ) : r.status === 'partial' ? (
                <>
                  <div className="num" style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--accent)' }}>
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

  function renderSourceFisa(src: AdvanceSource, isArchived = false) {
    const activeRecons = advanceReconciliations.filter(
      (r) => r.advanceSourceId === src.id && r.status === 'active'
    );
    const activeAllocs = advanceAllocations.filter(
      (a) => a.advanceSourceId === src.id && a.status === 'active'
    );
    const computed = computeAdvanceSourceBalance({
      initialAmountBani: src.initialAmountBani,
      reconciliations: activeRecons,
      allocations: activeAllocs
    });
    const anchor = computed.activeCheckpoint;
    const avail = computed.remainingBani;
    const isExhausted = avail === 0n;
    const isLow =
      !isExhausted &&
      computed.anchorBalanceBani > 0n &&
      avail * 5n < computed.anchorBalanceBani;
    const bulkCandidates =
      !isArchived && onAllocateBatch && avail > 0n ? getCandidatesForSource(src) : [];
    const paidLinkCandidates =
      !isArchived && onRecordAdjustment && avail > 0n ? getPaidLinkCandidatesForSource(src) : [];
    const isCpOpen = cpOpenSourceId === src.id;
    const isAdjOpen = adjOpenSourceId === src.id;
    const isBulkOpen = bulkOpenSourceId === src.id;
    const cpPreview = isCpOpen ? computeCheckpointPreview(src) : null;
    const uncheckedSet = new Set(bulkUncheckedIdsBySource[src.id] ?? []);
    const bulkPreview =
      isBulkOpen && bulkCandidates.length > 0
        ? buildSequentialPreview(
            bulkCandidates,
            src,
            locationObj?.rule,
            activeAllocsBySourceId.get(src.id) ?? new Set<string>(),
            uncheckedSet
          )
        : null;

    // Unified chronological timeline (newest first)
    const timeline: TimelineEntry[] = [];
    for (const r of activeRecons) {
      if (r.kind === 'checkpoint') {
        timeline.push({
          kind: 'checkpoint',
          sortKey: `${r.effectiveDate}|2|${r.createdAt}`,
          recon: r
        });
      } else if (isAdjustmentPostAnchor(r, anchor) || !anchor) {
        timeline.push({
          kind: 'adjustment',
          sortKey: `${r.effectiveDate}|1|${r.createdAt}`,
          recon: r
        });
      } else {
        timeline.push({
          kind: 'adjustment',
          sortKey: `${r.effectiveDate}|0|${r.createdAt}`,
          recon: r
        });
      }
    }
    for (const a of activeAllocs) {
      const included = isAllocationIncludedInAnchor(a, anchor);
      timeline.push({
        kind: 'allocation',
        sortKey: `${a.targetIssueDate || a.createdAt.slice(0, 10)}|1|${a.createdAt}`,
        alloc: a,
        included
      });
    }
    timeline.sort((a, b) => b.sortKey.localeCompare(a.sortKey));

    const anchorLabel = anchor
      ? anchor.cutoffMode === 'cutoff_date'
        ? `reper ${formatRoDate(anchor.effectiveDate)}`
        : 'sold confirmat azi'
      : 'valoare inițială';

    return (
      <div key={src.id} className="advance-fisa-card">
        {/* Block 1: Immutable original source */}
        <div className="advance-fisa-source">
          <div style={{ minWidth: 0 }}>
            <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
              <strong style={{ fontSize: 13.5 }}>
                {src.sourceKind === 'invoice_paid'
                  ? `Factura ${src.sourceInvoiceNumber || 'avans'}`
                  : 'Avans inițial (tabel / credit)'}
              </strong>
              {src.sourceIssueDate ? (
                <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                  · <span className="num">{formatRoDate(src.sourceIssueDate)}</span>
                </span>
              ) : null}
              {src.providerName ? (
                <span className="pill pill-neutral">{src.providerName}</span>
              ) : (
                <span className="pill pill-blue">Orice furnizor</span>
              )}
              {isArchived ? <span className="pill pill-neutral">Arhivat</span> : null}
            </div>
            <div
              className="num"
              style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 3 }}
            >
              Valoare inițială: <strong style={{ color: 'var(--text-primary)' }}>{formatRon(src.initialAmountBani)}</strong>
              {src.note ? ` · ${src.note}` : ''}
            </div>
          </div>
          {!isArchived ? (
            <button
              type="button"
              className="icon-btn"
              title="Arhivează sursa de avans"
              aria-label="Arhivează sursa de avans"
              disabled={busy}
              onClick={() => void handleArchiveSource(src.id)}
            >
              <Archive size={14} />
            </button>
          ) : null}
        </div>

        {/* Block 2: Hero balance & active accounting checkpoint */}
        <div className="advance-fisa-hero">
          <div className="row-between" style={{ gap: 12, flexWrap: 'wrap', alignItems: 'flex-start' }}>
            <div>
              <div className={`advance-fisa-balance num ${isExhausted ? 'is-exhausted' : ''}`}>
                {formatRon(avail)}
              </div>
              <div className="row" style={{ gap: 6, marginTop: 4, flexWrap: 'wrap' }}>
                <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                  Disponibil acum
                </span>
                {isExhausted ? (
                  <span className="pill pill-neutral">Avans epuizat</span>
                ) : isLow ? (
                  <span className="pill pill-amber">Aproape epuizat</span>
                ) : null}
              </div>
            </div>

            {anchor ? (
              <div className="col" style={{ alignItems: 'flex-end', gap: 5 }}>
                <span className="pill pill-blue">
                  <ShieldCheck size={12} />
                  Confirmat la {formatRoDate(anchor.effectiveDate)} ({formatRon(anchor.confirmedBalanceBani ?? '0')})
                </span>
                {anchor.documentRelPath && onOpenAdvanceDocument ? (
                  <button
                    type="button"
                    className="advance-doc-chip"
                    onClick={() => void onOpenAdvanceDocument(anchor.id)}
                    title="Deschide tabelul contabilității"
                  >
                    {isSpreadsheetFile(anchor.documentFileName) ? (
                      <FileSpreadsheet size={12} />
                    ) : (
                      <Paperclip size={12} />
                    )}
                    <span className="advance-doc-chip-text">
                      {anchor.documentFileName || 'Tabel atașat'}
                    </span>
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>

          <div className="advance-fisa-equation num">
            <strong>{formatRon(computed.anchorBalanceBani)}</strong> ({anchorLabel})
            {computed.postAnchorConsumedBani > 0n ? (
              <>
                {' '}
                − <strong>{formatRon(computed.postAnchorConsumedBani)}</strong> (
                {computed.postAnchorCount}{' '}
                {computed.postAnchorCount === 1 ? 'factură' : 'facturi'})
              </>
            ) : null}
            {computed.postAnchorAdjustmentsBani !== 0n ? (
              <>
                {' '}
                {computed.postAnchorAdjustmentsBani > 0n ? '+' : '−'}{' '}
                <strong>
                  {formatRon(
                    computed.postAnchorAdjustmentsBani > 0n
                      ? computed.postAnchorAdjustmentsBani
                      : -computed.postAnchorAdjustmentsBani
                  )}
                </strong>{' '}
                (ajustări)
              </>
            ) : null}{' '}
            = <strong style={{ color: isExhausted ? 'var(--text-secondary)' : 'var(--accent)' }}>{formatRon(avail)}</strong>
          </div>

          {!isArchived ? (
            <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
              {onRecordCheckpoint ? (
                <button
                  type="button"
                  className={`btn btn-sm ${isCpOpen ? 'btn-primary' : 'btn-secondary'}`}
                  disabled={busy}
                  onClick={() => {
                    if (isCpOpen) setCpOpenSourceId(null);
                    else openCheckpointPanel(src);
                  }}
                >
                  <ShieldCheck size={13} />
                  Confirmă sold cu contabilitatea
                </button>
              ) : null}
              {bulkCandidates.length > 0 && onAllocateBatch ? (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={busy}
                  onClick={() => {
                    setCpOpenSourceId(null);
                    setAdjOpenSourceId(null);
                    if (isBulkOpen) {
                      setBulkOpenSourceId(null);
                    } else {
                      setBulkOpenSourceId(src.id);
                      setBulkNote('');
                    }
                  }}
                >
                  <Layers size={13} />
                  Aplică pe facturi neachitate ({bulkCandidates.length})
                </button>
              ) : null}
              {onRecordAdjustment && paidLinkCandidates.length > 0 ? (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  disabled={busy}
                  onClick={() => {
                    if (isAdjOpen) setAdjOpenSourceId(null);
                    else openAdjustmentPanel(src);
                  }}
                >
                  <Receipt size={13} />
                  Factură achitată pe portal
                </button>
              ) : null}
            </div>
          ) : null}
        </div>

        {/* Inline Panel: Confirmă sold cu contabilitatea */}
        {isCpOpen && cpPreview && onRecordCheckpoint ? (
          <div className="advance-checkpoint-panel">
            <div className="row-between" style={{ gap: 8, flexWrap: 'wrap' }}>
              <span style={{ fontWeight: 600, fontSize: 13 }}>
                Confirmă sold cu contabilitatea
              </span>
              <div className="segmented" role="group" aria-label="Tip confirmare sold">
                <button
                  type="button"
                  className={`segmented-btn ${cpMode === 'cutoff_date' ? 'active' : ''}`}
                  style={{ fontSize: 11.5, padding: '4px 9px' }}
                  onClick={() => {
                    setCpMode('cutoff_date');
                    setErrorRo(null);
                  }}
                >
                  Din tabelul contabilității (la o dată)
                </button>
                <button
                  type="button"
                  className={`segmented-btn ${cpMode === 'as_of_now' ? 'active' : ''}`}
                  style={{ fontSize: 11.5, padding: '4px 9px' }}
                  onClick={() => {
                    setCpMode('as_of_now');
                    setErrorRo(null);
                  }}
                >
                  Sold valabil azi
                </button>
              </div>
            </div>

            <div className={cpMode === 'cutoff_date' ? 'grid-2' : 'col'} style={{ gap: 10 }}>
              {cpMode === 'cutoff_date' ? (
                <div className="field">
                  <label className="field-label">Data tabelului</label>
                  <input
                    type="date"
                    className="input num"
                    value={cpDate}
                    onChange={(e) => {
                      setCpDate(e.target.value);
                      setErrorRo(null);
                    }}
                    disabled={busy}
                  />
                </div>
              ) : null}
              <div className="field">
                <label className="field-label">
                  {cpMode === 'cutoff_date'
                    ? 'Sold confirmat în tabel (RON)'
                    : 'Sold disponibil azi (RON)'}
                </label>
                <input
                  type="text"
                  className="input num"
                  value={cpBalanceText}
                  onChange={(e) => {
                    setCpBalanceText(e.target.value);
                    setErrorRo(null);
                  }}
                  placeholder="Ex: 2.599,65"
                  disabled={busy}
                />
              </div>
            </div>

            <div className="grid-2" style={{ gap: 10 }}>
              <div className="field">
                <label className="field-label">Tabelul contabilității (opțional)</label>
                <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                  {onPickAdvanceDocumentFile ? (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={busy}
                      onClick={() => void handlePickDoc(setCpDocPath)}
                    >
                      <Paperclip size={12} />
                      {cpDocPath ? 'Schimbă fișierul' : 'Atașează PDF / Excel'}
                    </button>
                  ) : null}
                  {cpDocPath ? (
                    <span className="pill pill-blue" style={{ maxWidth: '100%' }}>
                      <span
                        style={{
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                          maxWidth: 160
                        }}
                      >
                        {getFileBaseName(cpDocPath)}
                      </span>
                      <button
                        type="button"
                        onClick={() => setCpDocPath(null)}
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
              <div className="field">
                <label className="field-label">Notă (opțional)</label>
                <input
                  type="text"
                  className="input"
                  value={cpNote}
                  onChange={(e) => setCpNote(e.target.value)}
                  placeholder="Ex: Situație trimisă de contabilitate"
                  maxLength={240}
                  disabled={busy}
                />
              </div>
            </div>

            {cpPreview.error ? (
              <div style={{ fontSize: 12, color: 'var(--red)' }}>{cpPreview.error}</div>
            ) : cpPreview.projected && cpPreview.parsedBal !== null ? (
              <div className="advance-preview-box" style={{ padding: '9px 11px' }}>
                <Info size={14} color="var(--accent)" style={{ marginTop: 2, flexShrink: 0 }} />
                <div className="col" style={{ gap: 2, fontSize: 12 }}>
                  {cpMode === 'cutoff_date' ? (
                    <>
                      <div className="num">
                        Sold tabel ({formatRoDate(cpDate)}):{' '}
                        <strong>{formatRon(cpPreview.parsedBal)}</strong>
                        {cpPreview.projected.postAnchorConsumedBani > 0n ? (
                          <>
                            {' '}
                            − Scăzute după {formatRoDate(cpDate)} ({cpPreview.projected.postAnchorCount}):{' '}
                            <strong>{formatRon(cpPreview.projected.postAnchorConsumedBani)}</strong>
                          </>
                        ) : null}
                        {' '}
                        = Disponibil azi:{' '}
                        <strong style={{ color: 'var(--accent)' }}>
                          {formatRon(cpPreview.projected.remainingBani)}
                        </strong>
                      </div>
                      {cpPreview.projected.includedInAnchorCount > 0 ? (
                        <div style={{ color: 'var(--text-secondary)' }}>
                          {cpPreview.projected.includedInAnchorCount}{' '}
                          {cpPreview.projected.includedInAnchorCount === 1
                            ? 'factură emisă ≤ '
                            : 'facturi emise ≤ '}
                          {formatRoDate(cpDate)}{' '}
                          {cpPreview.projected.includedInAnchorCount === 1 ? 'este deja' : 'sunt deja'}{' '}
                          în tabel — nu se scad din nou.
                        </div>
                      ) : null}
                    </>
                  ) : (
                    <div className="num">
                      Disponibil azi devine{' '}
                      <strong style={{ color: 'var(--accent)' }}>
                        {formatRon(cpPreview.parsedBal)}
                      </strong>
                      {cpPreview.diffVsPrior !== null && cpPreview.diffVsPrior !== 0n ? (
                        <>
                          {' '}
                          (diferență: {cpPreview.diffVsPrior > 0n ? '+' : '−'}
                          {formatRon(
                            cpPreview.diffVsPrior > 0n
                              ? cpPreview.diffVsPrior
                              : -cpPreview.diffVsPrior
                          )}
                          )
                        </>
                      ) : null}
                      . Valoarea inițială ({formatRon(src.initialAmountBani)}) rămâne intactă.
                    </div>
                  )}
                </div>
              </div>
            ) : null}

            <div className="row" style={{ gap: 8, justifyContent: 'flex-end' }}>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                disabled={busy}
                onClick={() => setCpOpenSourceId(null)}
              >
                Anulează
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={busy || Boolean(cpPreview.error) || cpPreview.parsedBal === null}
                onClick={() => void handleSubmitCheckpoint(src)}
              >
                {busy ? 'Se salvează…' : 'Salvează confirmarea'}
              </button>
            </div>
          </div>
        ) : null}

        {/* Inline Panel: Portal-paid invoice adjustment */}
        {isAdjOpen && onRecordAdjustment ? (
          <div className="advance-checkpoint-panel">
            <div style={{ fontWeight: 600, fontSize: 13 }}>
              Scade o factură deja achitată pe portal
            </div>
            <div className="field">
              <label className="field-label">Factură achitată (din aceeași locație)</label>
              <select
                className="select"
                value={adjLinkedInvoiceId}
                onChange={(e) => {
                  const nextId = e.target.value;
                  setAdjLinkedInvoiceId(nextId);
                  const found = paidLinkCandidates.find((i) => i.id === nextId);
                  if (found) {
                    setAdjDate(found.issueDate || todayIsoDate());
                    setAdjAmountText(formatBaniForInput(stringToBani(found.sumaBani)));
                    setAdjNote(`Factură achitată pe portal (${found.invoiceNumber}) din acest avans`);
                  }
                }}
                disabled={busy}
              >
                {paidLinkCandidates.map((inv) => (
                  <option key={inv.id} value={inv.id}>
                    {inv.providerName} · Nr. {inv.invoiceNumber} · {formatRon(inv.sumaBani)} (
                    {formatRoDate(inv.issueDate)})
                  </option>
                ))}
              </select>
            </div>
            <div className="grid-2" style={{ gap: 10 }}>
              <div className="field">
                <label className="field-label">Sumă scăzută (RON)</label>
                <input
                  type="text"
                  className="input num"
                  value={adjAmountText}
                  onChange={(e) => setAdjAmountText(e.target.value)}
                  disabled={busy}
                />
              </div>
              <div className="field">
                <label className="field-label">Data facturii</label>
                <input
                  type="date"
                  className="input num"
                  value={adjDate}
                  onChange={(e) => setAdjDate(e.target.value)}
                  disabled={busy}
                />
              </div>
            </div>
            <input
              type="text"
              className="input"
              value={adjNote}
              onChange={(e) => setAdjNote(e.target.value)}
              placeholder="Notă opțională"
              maxLength={240}
              disabled={busy}
            />
            <div className="row" style={{ gap: 8, justifyContent: 'flex-end' }}>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                disabled={busy}
                onClick={() => setAdjOpenSourceId(null)}
              >
                Anulează
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={busy}
                onClick={() => void handleSubmitAdjustment(src)}
              >
                {busy ? 'Se salvează…' : 'Scade din avans'}
              </button>
            </div>
          </div>
        ) : null}

        {/* Inline Panel: Manual Bulk Apply */}
        {bulkPreview && onAllocateBatch ? (
          <div className="advance-checkpoint-panel">
            <div className="row-between" style={{ gap: 8, flexWrap: 'wrap' }}>
              <span style={{ fontWeight: 600, fontSize: 12.5 }}>
                Selectează facturile de acoperit (cele mai vechi primele)
              </span>
              <span style={{ fontSize: 11.5, color: 'var(--text-tertiary)' }}>
                Control 100% manual
              </span>
            </div>

            <div className="advance-alloc-list" style={{ maxHeight: 220, overflowY: 'auto' }}>
              {bulkPreview.rows.map((r) => {
                const checked = !uncheckedSet.has(r.invoice.id);
                return (
                  <label
                    key={r.invoice.id}
                    className="advance-alloc-row"
                    style={{ cursor: 'pointer', opacity: checked ? 1 : 0.6 }}
                  >
                    <div className="row" style={{ gap: 8, minWidth: 0, flex: 1 }}>
                      <input
                        type="checkbox"
                        className="checkbox"
                        checked={checked}
                        disabled={busy}
                        onChange={(e) => {
                          const isNowChecked = e.target.checked;
                          setBulkUncheckedIdsBySource((prev) => {
                            const current = new Set(prev[src.id] ?? []);
                            if (isNowChecked) current.delete(r.invoice.id);
                            else current.add(r.invoice.id);
                            return { ...prev, [src.id]: Array.from(current) };
                          });
                        }}
                      />
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontSize: 12.5, fontWeight: 500 }}>
                          {!src.providerName ? `${r.invoice.providerName} · ` : ''}
                          Nr. <span className="num">{r.invoice.invoiceNumber}</span>
                        </div>
                        <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                          <span className="num">{formatRoDate(r.invoice.issueDate)}</span> · Net:{' '}
                          <span className="num">{formatRon(r.netToPay)}</span>
                        </div>
                      </div>
                    </div>
                    <div style={{ textAlign: 'right', flexShrink: 0 }}>
                      {r.status === 'full' ? (
                        <div className="num" style={{ fontSize: 12, fontWeight: 600, color: 'var(--green)' }}>
                          −{formatRon(r.allocated)} (integral)
                        </div>
                      ) : r.status === 'partial' ? (
                        <div className="num" style={{ fontSize: 12, fontWeight: 600, color: 'var(--accent)' }}>
                          −{formatRon(r.allocated)} (rest {formatRon(r.bankDiff)})
                        </div>
                      ) : r.status === 'uncovered' ? (
                        <span className="pill pill-neutral">Sold epuizat</span>
                      ) : (
                        <span className="pill pill-neutral">Omisă</span>
                      )}
                    </div>
                  </label>
                );
              })}
            </div>

            <div className="advance-preview-box" style={{ padding: '8px 10px' }}>
              <Info size={14} color="var(--accent)" style={{ marginTop: 2, flexShrink: 0 }} />
              <div className="col" style={{ gap: 2, fontSize: 12 }}>
                <div>
                  Total de acoperit:{' '}
                  <strong className="num">{formatRon(bulkPreview.totalAllocated)}</strong> ·{' '}
                  {bulkPreview.fullCount} integral
                  {bulkPreview.partialCount > 0 ? `, ${bulkPreview.partialCount} parțial` : ''}
                </div>
                <div style={{ color: 'var(--text-secondary)' }}>
                  Sold rămas după aplicare:{' '}
                  <strong className="num">{formatRon(bulkPreview.remainingAfter)}</strong>
                </div>
              </div>
            </div>

            <input
              type="text"
              className="input"
              value={bulkNote}
              onChange={(e) => setBulkNote(e.target.value)}
              placeholder="Notă opțională pentru acest lot"
              maxLength={240}
              disabled={busy}
            />

            <div className="row" style={{ gap: 8, justifyContent: 'flex-end' }}>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                disabled={busy}
                onClick={() => setBulkOpenSourceId(null)}
              >
                Anulează
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={busy || bulkPreview.willCoverInvoices.length === 0}
                onClick={() =>
                  void handleSubmitSourceBulkApply(src, bulkPreview.willCoverInvoices)
                }
              >
                {busy ? 'Se aplică…' : 'Aplică din avans'}
              </button>
            </div>
          </div>
        ) : null}

        {/* Block 3: Unified chronological timeline */}
        <div className="advance-fisa-timeline">
          <div className="field-label" style={{ marginBottom: 2 }}>
            Istoric cronologic ({timeline.length})
          </div>
          {timeline.length === 0 ? (
            <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>
              Nicio confirmare sau factură scăzută încă din acest avans.
            </div>
          ) : (
            timeline.map((entry) => {
              if (entry.kind === 'checkpoint') {
                const r = entry.recon;
                const isActiveAnchor = anchor?.id === r.id;
                return (
                  <div key={r.id} className="advance-timeline-row is-checkpoint">
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                        <ShieldCheck size={13} color="var(--accent)" style={{ flexShrink: 0 }} />
                        <strong style={{ fontSize: 12.5 }}>
                          {r.cutoffMode === 'cutoff_date'
                            ? `Reper contabil la ${formatRoDate(r.effectiveDate)}`
                            : `Sold confirmat azi (${formatRoDate(r.effectiveDate)})`}
                        </strong>
                        {isActiveAnchor ? (
                          <span className="pill pill-blue" style={{ padding: '1px 6px' }}>
                            Activ
                          </span>
                        ) : null}
                      </div>
                      <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginTop: 2 }}>
                        Sold confirmat:{' '}
                        <strong className="num" style={{ color: 'var(--text-primary)' }}>
                          {formatRon(r.confirmedBalanceBani ?? '0')}
                        </strong>
                        {r.note ? ` · ${r.note}` : ''}
                      </div>
                      {r.documentRelPath && onOpenAdvanceDocument ? (
                        <div style={{ marginTop: 5 }}>
                          <button
                            type="button"
                            className="advance-doc-chip"
                            onClick={() => void onOpenAdvanceDocument(r.id)}
                          >
                            {isSpreadsheetFile(r.documentFileName) ? (
                              <FileSpreadsheet size={11} />
                            ) : (
                              <Paperclip size={11} />
                            )}
                            <span className="advance-doc-chip-text">
                              {r.documentFileName || 'Tabel atașat'}
                            </span>
                          </button>
                        </div>
                      ) : null}
                    </div>
                    {!isArchived && onReverseReconciliation ? (
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={busy}
                        onClick={() => void handleUndoReconciliation(r.id)}
                      >
                        <RotateCcw size={12} />
                        Anulează
                      </button>
                    ) : null}
                  </div>
                );
              }

              if (entry.kind === 'adjustment') {
                const r = entry.recon;
                const d = stringToBani(r.deltaBani);
                const linkedInv = r.linkedInvoiceRecordId
                  ? invoiceById.get(r.linkedInvoiceRecordId)
                  : null;
                return (
                  <div key={r.id} className="advance-timeline-row is-adjustment">
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                        <Receipt size={13} color="var(--text-secondary)" style={{ flexShrink: 0 }} />
                        <span style={{ fontSize: 12.5, fontWeight: 500 }}>
                          {linkedInv
                            ? `Factură achitată pe portal · Nr. ${linkedInv.invoiceNumber}`
                            : 'Ajustare manuală'}
                        </span>
                      </div>
                      <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginTop: 2 }}>
                        <span className="num" style={{ fontWeight: 600 }}>
                          {d > 0n ? `+${formatRon(d)}` : `−${formatRon(-d)}`}
                        </span>{' '}
                        · <span className="num">{formatRoDate(r.effectiveDate)}</span>
                        {r.note ? ` · ${r.note}` : ''}
                      </div>
                    </div>
                    {!isArchived && onReverseReconciliation ? (
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={busy}
                        onClick={() => void handleUndoReconciliation(r.id)}
                      >
                        <RotateCcw size={12} />
                        Anulează
                      </button>
                    ) : null}
                  </div>
                );
              }

              const alloc = entry.alloc;
              const invObj = invoiceById.get(alloc.targetInvoiceRecordId);
              const lockedByTransfer = Boolean(invObj?.activeTransferId);
              return (
                <div
                  key={alloc.id}
                  className={`advance-timeline-row ${entry.included ? 'is-included' : ''}`}
                >
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                      <span style={{ fontSize: 12.5, fontWeight: 500 }}>
                        {alloc.targetProviderName} · Nr.{' '}
                        <span className="num">{alloc.targetInvoiceNumber}</span>
                      </span>
                      {entry.included && anchor ? (
                        <span className="pill pill-neutral" style={{ padding: '1px 6px' }}>
                          Inclusă în reperul {formatRoDate(anchor.effectiveDate)}
                        </span>
                      ) : null}
                      {alloc.portalVerifiedAt ? (
                        <span className="pill pill-green" style={{ padding: '1px 6px' }}>
                          <FileCheck2 size={11} />
                          Pe portal
                        </span>
                      ) : null}
                    </div>
                    <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginTop: 2 }}>
                      <span className="num" style={{ fontWeight: 600 }}>
                        −{formatRon(alloc.allocatedBani)}
                      </span>{' '}
                      · <span className="num">{formatRoDate(alloc.targetIssueDate)}</span>
                      {alloc.note ? ` · ${alloc.note}` : ''}
                    </div>
                  </div>
                  {!isArchived ? (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={busy || lockedByTransfer}
                      title={
                        lockedByTransfer
                          ? 'Transfer activ sau confirmat pe această factură — anularea este blocată.'
                          : 'Anulează alocarea'
                      }
                      onClick={() => void handleUndoAllocation(alloc.id)}
                    >
                      <RotateCcw size={12} />
                      Anulează
                    </button>
                  ) : null}
                </div>
              );
            })
          )}
        </div>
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

  const checkpointDocIsExcel = Boolean(
    uploadSourceCheckpoint?.documentFileName &&
      isSpreadsheetFile(uploadSourceCheckpoint.documentFileName)
  );
  const checkpointDocPortalOk = Boolean(
    uploadSourceCheckpoint?.documentFileName &&
      isPortalSafeDocFile(uploadSourceCheckpoint.documentFileName) &&
      (uploadSourceCheckpoint.documentSizeBytes ?? 0) <= 4_194_304
  );
  const pickedPortalFileOk = Boolean(uploadPickedPath && isPortalSafeDocFile(uploadPickedPath));
  const pickedIsExcel = Boolean(uploadPickedPath && isSpreadsheetFile(uploadPickedPath));
  const canSubmitUploadAdvanceProof = Boolean(
    onUploadAdvancePortalProof &&
      ((uploadPickedPath && pickedPortalFileOk) ||
        (!uploadPickedPath && useCheckpointDoc && checkpointDocPortalOk))
  );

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
                    · Disponibil acum:{' '}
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

          {/* Mode: upload_advance_proof */}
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
                    <div className="num" style={{ fontSize: 16, fontWeight: 700, color: 'var(--accent)' }}>
                      {formatRon(uploadTargetInvoice.remainingBani)}
                    </div>
                    <span className="pill pill-blue" style={{ marginTop: 3 }}>
                      Acoperită 100% din avans
                    </span>
                  </div>
                </div>
              </div>

              <div className="card card-padded col" style={{ gap: 11 }}>
                <div style={{ fontSize: 13.5, fontWeight: 600 }}>
                  Document justificativ pentru muntenia.e-utilitati.ro
                </div>
                <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', lineHeight: 1.45 }}>
                  Nu se efectuează niciun transfer prin BCR George. Portalul va primi documentul
                  ales (recomandat PDF / imagine, maxim 4 MB) ca dovadă a acoperirii din avans.
                </div>

                {uploadSourceCheckpoint && checkpointDocPortalOk && !uploadPickedPath ? (
                  <label
                    className="advance-timeline-row is-checkpoint"
                    style={{ cursor: 'pointer' }}
                  >
                    <div className="row" style={{ gap: 8, minWidth: 0 }}>
                      <input
                        type="checkbox"
                        className="checkbox"
                        checked={useCheckpointDoc}
                        onChange={(e) => setUseCheckpointDoc(e.target.checked)}
                        disabled={busy}
                      />
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontSize: 12.5, fontWeight: 600 }}>
                          Folosește tabelul atașat la reperul din{' '}
                          {formatRoDate(uploadSourceCheckpoint.effectiveDate)}
                        </div>
                        <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                          {uploadSourceCheckpoint.documentFileName}
                        </div>
                      </div>
                    </div>
                  </label>
                ) : null}

                {checkpointDocIsExcel && !uploadPickedPath ? (
                  <div className="callout callout-amber" style={{ padding: '10px 12px' }}>
                    <AlertTriangle size={15} color="var(--amber)" style={{ flexShrink: 0, marginTop: 1 }} />
                    <div className="callout-text" style={{ fontSize: 12.5 }}>
                      Tabelul atașat ({uploadSourceCheckpoint?.documentFileName}) este în format
                      Excel. Pentru siguranță pe portalul e-utilitati, salvează-l ca PDF și
                      selectează fișierul PDF mai jos.
                    </div>
                  </div>
                ) : null}

                {pickedIsExcel ? (
                  <div className="callout callout-red" style={{ padding: '10px 12px' }}>
                    <AlertTriangle size={15} color="var(--red)" style={{ flexShrink: 0, marginTop: 1 }} />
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
                      onClick={() => void handlePickDoc(setUploadPickedPath)}
                    >
                      <FileUp size={13} />
                      {uploadPickedPath ? 'Schimbă fișierul PDF / imagine…' : 'Alege fișier PDF / imagine…'}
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
                  <AlertTriangle size={15} color="var(--amber)" style={{ flexShrink: 0, marginTop: 1 }} />
                  <div className="callout-text" style={{ fontSize: 12 }}>
                    Portalul raportează acum un rest mai mic decât suma alocată din avans. Anulează
                    alocarea veche și alocă din nou suma corectă.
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
                        </div>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={busy || lockedByTransfer}
                          onClick={() => void handleUndoAllocation(alloc.id)}
                        >
                          <RotateCcw size={13} />
                          Anulează
                        </button>
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </div>
          ) : null}

          {/* Empty-balance fallback */}
          {!showCreateForm &&
          ((mode.kind === 'allocate' && targetInvoice && targetNetToPay > 0n) ||
            mode.kind === 'allocate_batch') &&
          activeSourcesWithBalance.length === 0 ? (
            <div className="card empty-state col" style={{ padding: '24px 16px', gap: 12, alignItems: 'center' }}>
              <p className="empty-desc" style={{ margin: 0 }}>
                Nu există momentan surse de avans cu sold disponibil pozitiv pentru această locație.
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
          ) : null}

          {/* Mode: single allocate form */}
          {targetInvoice && !showCreateForm && activeSourcesWithBalance.length > 0 && targetNetToPay > 0n ? (
            <form id="advance-alloc-form" onSubmit={handleSubmitAllocate} className="col" style={{ gap: 13 }}>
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
                  preferredProvider: targetInvoice.providerName.trim().toLowerCase(),
                  onSelect: (src) => {
                    setSelectedSourceId(src.id);
                    const avail = stringToBani(src.remainingBani);
                    const autoAmt = targetNetToPay < avail ? targetNetToPay : avail;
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
                          Factura este emisă înainte de reperul contabil (
                          <span className="num">
                            {formatRoDate(selectedSource.activeCheckpoint.effectiveDate)}
                          </span>
                          ) — nu se scade din nou din soldul disponibil (
                          <strong className="num">
                            {formatRon(remainingAfterPreview.sourceAvailAfter)}
                          </strong>
                          ).
                        </>
                      ) : (
                        <>
                          Sold avans rămas după alocare:{' '}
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
          {mode.kind === 'allocate_batch' && !showCreateForm && activeSourcesWithBalance.length > 0 ? (
            batchInvoices.length === 0 ? (
              <div className="card empty-state" style={{ padding: '24px 16px' }}>
                <p className="empty-desc">Nu există facturi selectate pentru alocarea în lot.</p>
              </div>
            ) : (
              <form id="advance-batch-form" onSubmit={handleSubmitAllocateBatch} className="col" style={{ gap: 13 }}>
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
                    preferredProvider: (batchCommonProvider || batchInvoices[0]?.providerName || '')
                      .trim()
                      .toLowerCase(),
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
                          Sold rămas după aplicare:{' '}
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
            <form id="advance-create-form" onSubmit={handleSubmitCreateSource} className="card card-padded col" style={{ gap: 12 }}>
              <div className="row-between">
                <div className="row" style={{ gap: 7 }}>
                  <Coins size={16} color="var(--accent)" />
                  <span style={{ fontWeight: 600, fontSize: 13.5 }}>
                    {mode.kind === 'create_source'
                      ? `Înregistrează factura ${sourceInvoiceForCreate?.invoiceNumber ?? ''} ca sursă de avans`
                      : 'Adaugă o sursă nouă de avans'}
                  </span>
                </div>
                {mode.kind !== 'create_source' && activeSourcesWithBalance.length > 0 ? (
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
                      Nu există încă facturi achitate disponibile la această locație. Poți adăuga un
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
                    <span>Ai deja un tabel confirmat de la contabilitate? (opțional)</span>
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
                        <label className="field-label">Sold confirmat în tabel (RON)</label>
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

          {/* Mode: manage_location -> Fișa avansului */}
          {mode.kind === 'manage_location' ? (
            <div className="col" style={{ gap: 12 }}>
              <div className="row-between">
                <div className="field-label">
                  Avansuri active ({activeLocationSources.length})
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
                    Nu există surse active de avans pentru această locație.
                  </p>
                </div>
              ) : (
                activeLocationSources.map((src) => renderSourceFisa(src, false))
              )}

              {archivedLocationSources.length > 0 ? (
                <details className="advance-archived-details">
                  <summary>
                    <Archive size={13} />
                    <span>Avansuri arhivate ({archivedLocationSources.length})</span>
                    <ChevronDown size={13} style={{ marginLeft: 'auto' }} />
                  </summary>
                  <div className="col" style={{ gap: 10, marginTop: 10 }}>
                    {archivedLocationSources.map((src) => renderSourceFisa(src, true))}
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
            ) : mode.kind === 'allocate_batch' && activeSourcesWithBalance.length > 0 ? (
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
            ) : targetInvoice && activeSourcesWithBalance.length > 0 && targetNetToPay > 0n ? (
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
