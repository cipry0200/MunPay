import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  ChevronDown,
  FileCheck2,
  FileSpreadsheet,
  History,
  Info,
  Layers,
  Lock,
  Paperclip,
  Receipt,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  X
} from 'lucide-react';
import {
  computeAdvanceSourceBalance,
  computeInvoiceAdvanceUsage,
  doesAdvanceSourceMatchProvider,
  getAllocationUndoLockReason,
  getInvoiceNetToPayBani,
  getPaidLinkCandidatesForSource,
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
  ChurchLocation,
  InvoiceRecord,
  VerifyAdvancePortalProofResult
} from '@shared/types';
import { formatBatchAdvanceAllocationSummaryRo } from '@renderer/src/utils/advance-helpers';
import { formatRoDate, splitFriendlyError } from '@renderer/src/utils/formatters';

export interface AdvanceFisaCardProps {
  source: AdvanceSource;
  isArchived?: boolean;
  isFocused?: boolean;
  defaultShowHistory?: boolean;
  defaultPanel?: 'none' | 'apply' | 'update';
  locationRule?: ChurchLocation['rule'];
  invoices: InvoiceRecord[];
  advanceAllocations: AdvanceAllocation[];
  advanceReconciliations: AdvanceReconciliation[];
  busy?: boolean;
  onAllocateBatch?: (input: {
    advanceSourceId: string;
    items: Array<{ targetInvoiceRecordId: string; allocatedBani?: string }>;
    note?: string;
  }) => Promise<{
    source: AdvanceSource;
    allocations: AdvanceAllocation[];
    skippedInvoiceIds: string[];
  }>;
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
  onReverseAllocation?: (input: {
    allocationId: string;
    note?: string;
  }) => Promise<{ source: AdvanceSource; allocation: AdvanceAllocation }>;
  onReverseReconciliation?: (input: {
    reconciliationId: string;
    note?: string;
  }) => Promise<{ source: AdvanceSource; reconciliation: AdvanceReconciliation }>;
  onArchiveSource?: (advanceSourceId: string) => Promise<AdvanceSource>;
  onPickAdvanceDocumentFile?: () => Promise<string | null>;
  onOpenAdvanceDocument?: (reconciliationId: string) => Promise<void>;
  onVerifyAdvancePortalProof?: (
    invoice: InvoiceRecord
  ) => Promise<VerifyAdvancePortalProofResult | void>;
  onFeedback?: (messageRo: string) => void;
  onError?: (errorRo: string) => void;
}

type UpdateSubTab = 'cutoff_date' | 'as_of_now' | 'prior_consumption';

interface BulkPreviewRow {
  invoice: InvoiceRecord;
  netToPay: bigint;
  allocated: bigint;
  bankDiff: bigint;
  status: 'full' | 'partial' | 'uncovered' | 'skipped';
  skipReason?: string;
}

function isCautiousBulkCandidate(
  inv: Pick<InvoiceRecord, 'issueDate' | 'classification'>,
  sourceIssueDate?: string | null
): { isPreAdvance: boolean; isReviewOnly: boolean } {
  const isPreAdvance = Boolean(sourceIssueDate && inv.issueDate && inv.issueDate < sourceIssueDate);
  const isReviewOnly = inv.classification !== 'PAYABLE';
  return { isPreAdvance, isReviewOnly };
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

function getShortLockHintRo(reasonCode: 'portal_confirmed' | 'portal_upload_uncertain' | 'portal_paid' | undefined): string {
  switch (reasonCode) {
    case 'portal_confirmed':
      return 'Dovada este confirmată pe portal — anularea simplă este blocată. Folosește „Actualizează soldul”.';
    case 'portal_upload_uncertain':
      return 'Încărcarea pe portal a rămas neconfirmată — verifică pe portal și folosește „Actualizează soldul”.';
    case 'portal_paid':
      return 'Factura apare deja achitată pe portal — anularea simplă este blocată. Folosește „Actualizează soldul”.';
    default:
      return 'Anularea simplă este blocată — folosește „Actualizează soldul”.';
  }
}

export const AdvanceFisaCard: React.FC<AdvanceFisaCardProps> = ({
  source,
  isArchived = false,
  isFocused = false,
  defaultShowHistory = false,
  defaultPanel = 'none',
  locationRule,
  invoices,
  advanceAllocations,
  advanceReconciliations,
  busy = false,
  onAllocateBatch,
  onRecordCheckpoint,
  onRecordAdjustment,
  onReverseAllocation,
  onReverseReconciliation,
  onArchiveSource,
  onPickAdvanceDocumentFile,
  onOpenAdvanceDocument,
  onVerifyAdvancePortalProof,
  onFeedback,
  onError
}) => {
  const [activePanel, setActivePanel] = useState<'none' | 'apply' | 'update'>(defaultPanel);
  const [showHistory, setShowHistory] = useState<boolean>(defaultShowHistory);
  const [localBusy, setLocalBusy] = useState(false);

  // Update balance panel ("Actualizează soldul")
  const [updateTab, setUpdateTab] = useState<UpdateSubTab>('cutoff_date');
  const [cpDate, setCpDate] = useState<string>(todayIsoDate);
  const [cpBalanceText, setCpBalanceText] = useState<string>(() =>
    formatBaniForInput(stringToBani(source.remainingBani))
  );
  const [cpDocPath, setCpDocPath] = useState<string | null>(null);
  const [cpNote, setCpNote] = useState('');

  // Prior consumption panel ("Adaugă consum anterior")
  const [adjLinkedInvoiceId, setAdjLinkedInvoiceId] = useState('');
  const [adjDate, setAdjDate] = useState<string>(todayIsoDate);
  const [adjAmountText, setAdjAmountText] = useState('');
  const [adjNote, setAdjNote] = useState('');

  // Bulk apply panel ("Aplică pe facturi") — null uses cautious defaults (pre-advance & review-only unchecked)
  const [bulkUncheckedIds, setBulkUncheckedIds] = useState<string[] | null>(null);
  const [bulkNote, setBulkNote] = useState('');

  const isBusy = busy || localBusy;

  const invoiceById = useMemo(() => new Map(invoices.map((i) => [i.id, i])), [invoices]);

  const locationInvoices = useMemo(
    () =>
      invoices.filter(
        (i) =>
          i.portalAccountId === source.portalAccountId &&
          i.consumptionId === source.consumptionId
      ),
    [invoices, source.portalAccountId, source.consumptionId]
  );

  const activeRecons = useMemo(
    () =>
      advanceReconciliations.filter(
        (r) => r.advanceSourceId === source.id && r.status === 'active'
      ),
    [advanceReconciliations, source.id]
  );

  const activeAllocs = useMemo(
    () =>
      advanceAllocations.filter(
        (a) => a.advanceSourceId === source.id && a.status === 'active'
      ),
    [advanceAllocations, source.id]
  );

  const computed = useMemo(
    () =>
      computeAdvanceSourceBalance({
        initialAmountBani: source.initialAmountBani,
        reconciliations: activeRecons,
        allocations: activeAllocs
      }),
    [source.initialAmountBani, activeRecons, activeAllocs]
  );

  const anchor = computed.activeCheckpoint;
  const avail = computed.remainingBani;
  const isExhausted = avail === 0n;
  const isLow =
    !isExhausted &&
    computed.anchorBalanceBani > 0n &&
    avail * 5n < computed.anchorBalanceBani;

  const activeAllocInvIdsForSource = useMemo(
    () => new Set(activeAllocs.map((a) => a.targetInvoiceRecordId)),
    [activeAllocs]
  );

  const activeLinkedAdjInvIdsForSource = useMemo(
    () =>
      new Set(
        activeRecons
          .filter(
            (r) =>
              r.kind === 'adjustment' &&
              r.linkedInvoiceRecordId &&
              stringToBani(r.deltaBani) < 0n
          )
          .map((r) => r.linkedInvoiceRecordId!)
      ),
    [activeRecons]
  );

  // Detect any double-counting conflict on invoices associated with this source (non-destructive notice)
  const doubleCountingInvoices = useMemo(() => {
    const relatedIds = new Set<string>([
      ...activeAllocInvIdsForSource,
      ...activeLinkedAdjInvIdsForSource
    ]);
    const conflicting: InvoiceRecord[] = [];
    for (const invId of relatedIds) {
      const inv = invoiceById.get(invId);
      if (!inv) continue;
      if (inv.advanceDoubleCountingConflict) {
        conflicting.push(inv);
        continue;
      }
      const usage = computeInvoiceAdvanceUsage({
        invoiceRecordId: inv.id,
        invoiceGrossBani: inv.sumaBani,
        allocations: advanceAllocations,
        reconciliations: advanceReconciliations
      });
      if (usage.hasDoubleCountingConflict) {
        conflicting.push(inv);
      }
    }
    return conflicting;
  }, [
    activeAllocInvIdsForSource,
    activeLinkedAdjInvIdsForSource,
    invoiceById,
    advanceAllocations,
    advanceReconciliations
  ]);

  // Strict provider-isolated + ceiling-safe unpaid candidates for "Aplică pe facturi"
  const bulkCandidates = useMemo(() => {
    if (isArchived || avail <= 0n || locationRule === 'SKIP_EXTERNAL_FUND') return [];
    return locationInvoices
      .filter((inv) => {
        if (inv.isHidden || inv.isPaid || inv.activeTransferId) return false;
        if (inv.classification === 'CREDIT_OR_ZERO' || inv.classification === 'OFFSETTING_PAIR') {
          return false;
        }
        if (source.sourceInvoiceRecordId && source.sourceInvoiceRecordId === inv.id) return false;
        if (activeAllocInvIdsForSource.has(inv.id)) return false;
        if (activeLinkedAdjInvIdsForSource.has(inv.id)) return false;

        const match = doesAdvanceSourceMatchProvider(
          { providerName: source.providerName, providerCif: source.providerCif },
          { providerName: inv.providerName, providerCif: inv.cif }
        );
        if (!match.matches) return false;

        const netToPay = getInvoiceNetToPayBani(inv);
        if (netToPay <= 0n) return false;

        const usage = computeInvoiceAdvanceUsage({
          invoiceRecordId: inv.id,
          invoiceGrossBani: inv.sumaBani,
          allocations: advanceAllocations,
          reconciliations: advanceReconciliations
        });
        if (usage.hasDoubleCountingConflict || usage.remainingEligibleBani <= 0n) return false;

        return true;
      })
      .sort(compareInvoicesChronological);
  }, [
    isArchived,
    avail,
    locationRule,
    locationInvoices,
    source.sourceInvoiceRecordId,
    source.providerName,
    source.providerCif,
    activeAllocInvIdsForSource,
    activeLinkedAdjInvIdsForSource,
    advanceAllocations,
    advanceReconciliations
  ]);

  // Strict provider-isolated + ceiling-safe paid candidates for "Adaugă consum anterior"
  const paidLinkCandidates = useMemo(() => {
    if (isArchived || avail <= 0n) return [];
    return getPaidLinkCandidatesForSource({
      source,
      invoices: locationInvoices,
      allocations: advanceAllocations,
      reconciliations: advanceReconciliations
    });
  }, [isArchived, avail, source, locationInvoices, advanceAllocations, advanceReconciliations]);

  const defaultUncheckedBulkIds = useMemo(
    () =>
      bulkCandidates
        .filter((inv) => {
          const flags = isCautiousBulkCandidate(inv, source.sourceIssueDate);
          return flags.isPreAdvance || flags.isReviewOnly;
        })
        .map((inv) => inv.id),
    [bulkCandidates, source.sourceIssueDate]
  );

  const uncheckedSet = useMemo(
    () => new Set(bulkUncheckedIds ?? defaultUncheckedBulkIds),
    [bulkUncheckedIds, defaultUncheckedBulkIds]
  );

  const bulkPreview = useMemo(() => {
    if (activePanel !== 'apply' || bulkCandidates.length === 0) return null;
    let remaining = avail;
    let totalAllocated = 0n;
    let totalBankDiff = 0n;
    let fullCount = 0;
    let partialCount = 0;
    let uncoveredCount = 0;
    const willCoverInvoices: InvoiceRecord[] = [];
    const rows: BulkPreviewRow[] = [];

    for (const inv of bulkCandidates) {
      const netToPay = getInvoiceNetToPayBani(inv);
      const usage = computeInvoiceAdvanceUsage({
        invoiceRecordId: inv.id,
        invoiceGrossBani: inv.sumaBani,
        allocations: advanceAllocations,
        reconciliations: advanceReconciliations
      });
      const maxForInv = netToPay < usage.remainingEligibleBani ? netToPay : usage.remainingEligibleBani;

      if (uncheckedSet.has(inv.id)) {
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

      const includedInAnchor = isAllocationIncludedInAnchor(
        { targetIssueDate: inv.issueDate, createdAt: '9999-12-31T23:59:59.999Z' },
        anchor
      );

      if (!includedInAnchor && remaining <= 0n) {
        uncoveredCount += 1;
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
        fullCount += 1;
        rows.push({ invoice: inv, netToPay, allocated, bankDiff: 0n, status: 'full' });
      } else {
        partialCount += 1;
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
  }, [
    activePanel,
    bulkCandidates,
    avail,
    advanceAllocations,
    advanceReconciliations,
    uncheckedSet,
    anchor
  ]);

  const cpPreview = useMemo(() => {
    if (activePanel !== 'update' || updateTab === 'prior_consumption') return null;
    const cpMode: AdvanceCutoffMode = updateTab === 'cutoff_date' ? 'cutoff_date' : 'as_of_now';
    const parsedBal = parseNonNegativeRonInputToBani(cpBalanceText);
    if (!cpBalanceText.trim()) {
      return {
        error: 'Introdu soldul confirmat (0,00 sau mai mare).',
        parsedBal: null,
        projected: null,
        diffVsPrior: null
      };
    }
    if (parsedBal === null || parsedBal < 0n) {
      return {
        error: 'Suma trebuie să fie validă (ex: 2.599,65 sau 0,00).',
        parsedBal: null,
        projected: null,
        diffVsPrior: null
      };
    }
    if (cpMode === 'cutoff_date' && !/^\d{4}-\d{2}-\d{2}$/.test(cpDate)) {
      return {
        error: 'Alege o dată validă pentru tabelul contabilității.',
        parsedBal,
        projected: null,
        diffVsPrior: null
      };
    }
    const fakeCp: AdvanceReconciliation = {
      id: '__preview_cp__',
      advanceSourceId: source.id,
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
      initialAmountBani: source.initialAmountBani,
      reconciliations: [...activeRecons, fakeCp],
      allocations: activeAllocs
    });
    if (projected.rawRemainingBani < 0n) {
      return {
        error: `Soldul din tabel (${formatRon(parsedBal)}) este mai mic decât facturile deja scăzute după ${formatRoDate(fakeCp.effectiveDate)} (${formatRon(projected.postAnchorConsumedBani)}). Verifică data sau valorile introduse.`,
        parsedBal,
        projected,
        diffVsPrior: projected.rawRemainingBani - computed.rawRemainingBani
      };
    }
    return {
      error: null,
      parsedBal,
      projected,
      diffVsPrior: projected.rawRemainingBani - computed.rawRemainingBani
    };
  }, [
    activePanel,
    updateTab,
    cpBalanceText,
    cpDate,
    source.id,
    source.initialAmountBani,
    activeRecons,
    activeAllocs,
    computed.rawRemainingBani
  ]);

  const timeline = useMemo<TimelineEntry[]>(() => {
    const entries: TimelineEntry[] = [];
    for (const r of activeRecons) {
      if (r.kind === 'checkpoint') {
        entries.push({
          kind: 'checkpoint',
          sortKey: `${r.effectiveDate}|2|${r.createdAt}`,
          recon: r
        });
      } else if (isAdjustmentPostAnchor(r, anchor) || !anchor) {
        entries.push({
          kind: 'adjustment',
          sortKey: `${r.effectiveDate}|1|${r.createdAt}`,
          recon: r
        });
      } else {
        entries.push({
          kind: 'adjustment',
          sortKey: `${r.effectiveDate}|0|${r.createdAt}`,
          recon: r
        });
      }
    }
    for (const a of activeAllocs) {
      const included = isAllocationIncludedInAnchor(a, anchor);
      entries.push({
        kind: 'allocation',
        sortKey: `${a.targetIssueDate || a.createdAt.slice(0, 10)}|1|${a.createdAt}`,
        alloc: a,
        included
      });
    }
    entries.sort((a, b) => b.sortKey.localeCompare(a.sortKey));
    return entries;
  }, [activeRecons, activeAllocs, anchor]);

  function openUpdatePanel(initialSubTab: UpdateSubTab = 'cutoff_date') {
    setActivePanel('update');
    setUpdateTab(initialSubTab);
    setCpDate(todayIsoDate());
    setCpBalanceText(formatBaniForInput(avail));
    setCpDocPath(null);
    setCpNote('');
    if (paidLinkCandidates.length > 0) {
      const first = paidLinkCandidates[0]!;
      const firstUsage = computeInvoiceAdvanceUsage({
        invoiceRecordId: first.id,
        invoiceGrossBani: first.sumaBani,
        allocations: advanceAllocations,
        reconciliations: advanceReconciliations
      });
      const defaultAdj =
        avail > 0n && firstUsage.remainingEligibleBani > avail
          ? avail
          : firstUsage.remainingEligibleBani;
      setAdjLinkedInvoiceId(first.id);
      setAdjDate(first.issueDate || todayIsoDate());
      setAdjAmountText(formatBaniForInput(defaultAdj));
      setAdjNote(`Consum anterior · Factura ${first.invoiceNumber}`);
    } else {
      setAdjLinkedInvoiceId('');
      setAdjDate(todayIsoDate());
      setAdjAmountText('');
      setAdjNote('');
    }
    onError?.('');
  }

  async function handlePickDoc() {
    if (!onPickAdvanceDocumentFile) return;
    try {
      const path = await onPickAdvanceDocumentFile();
      if (path) setCpDocPath(path);
    } catch (err) {
      onError?.(splitFriendlyError(err, 'Nu am putut selecta fișierul.').messageRo);
    }
  }

  async function handleSubmitCheckpoint() {
    if (!onRecordCheckpoint || !cpPreview || cpPreview.error || cpPreview.parsedBal === null) {
      if (cpPreview?.error) onError?.(cpPreview.error);
      return;
    }
    const cpMode: AdvanceCutoffMode = updateTab === 'cutoff_date' ? 'cutoff_date' : 'as_of_now';
    setLocalBusy(true);
    try {
      const res = await onRecordCheckpoint({
        advanceSourceId: source.id,
        cutoffMode: cpMode,
        effectiveDate: cpMode === 'cutoff_date' ? cpDate : todayIsoDate(),
        confirmedBalanceBani: baniToString(cpPreview.parsedBal),
        sourceDocumentPath: cpDocPath ?? undefined,
        note: cpNote.trim() || undefined
      });
      setActivePanel('none');
      setCpDocPath(null);
      setCpNote('');
      onFeedback?.(
        `Sold confirmat salvat (${cpMode === 'cutoff_date' ? formatRoDate(cpDate) : 'sold azi'}). Sold disponibil azi: ${formatRon(res.source.remainingBani)}.`
      );
    } catch (err) {
      onError?.(splitFriendlyError(err, 'Nu am putut salva soldul confirmat.').messageRo);
    } finally {
      setLocalBusy(false);
    }
  }

  async function handleSubmitPriorConsumption() {
    if (!onRecordAdjustment) return;
    const parsed = parseRonInputToBani(adjAmountText);
    if (parsed === null || parsed <= 0n) {
      onError?.('Introdu o sumă pozitivă validă (ex: 38,20).');
      return;
    }
    if (parsed > avail) {
      onError?.(`Suma depășește soldul disponibil (${formatRon(avail)}).`);
      return;
    }
    if (adjLinkedInvoiceId) {
      const linkedInv = invoiceById.get(adjLinkedInvoiceId);
      if (linkedInv) {
        const usage = computeInvoiceAdvanceUsage({
          invoiceRecordId: linkedInv.id,
          invoiceGrossBani: linkedInv.sumaBani,
          allocations: advanceAllocations,
          reconciliations: advanceReconciliations
        });
        if (parsed > usage.remainingEligibleBani) {
          onError?.(
            `Suma depășește valoarea eligibilă rămasă a facturii (${formatRon(usage.remainingEligibleBani)}).`
          );
          return;
        }
      }
    }
    setLocalBusy(true);
    try {
      const res = await onRecordAdjustment({
        advanceSourceId: source.id,
        effectiveDate: adjDate || todayIsoDate(),
        deltaBani: `-${baniToString(parsed)}`,
        linkedInvoiceRecordId: adjLinkedInvoiceId || undefined,
        note: adjNote.trim() || undefined
      });
      setActivePanel('none');
      setAdjNote('');
      onFeedback?.(
        `Consum anterior înregistrat (−${formatRon(parsed)}). Sold disponibil azi: ${formatRon(res.source.remainingBani)}.`
      );
    } catch (err) {
      onError?.(splitFriendlyError(err, 'Nu am putut înregistra consumul anterior.').messageRo);
    } finally {
      setLocalBusy(false);
    }
  }

  async function handleSubmitBulkApply() {
    if (!onAllocateBatch || !bulkPreview || bulkPreview.willCoverInvoices.length === 0) {
      onError?.('Selectează cel puțin o factură care poate fi acoperită din soldul disponibil.');
      return;
    }
    setLocalBusy(true);
    try {
      const willCoverSnapshot = bulkPreview.willCoverInvoices;
      const res = await onAllocateBatch({
        advanceSourceId: source.id,
        items: willCoverSnapshot.map((inv) => ({
          targetInvoiceRecordId: inv.id
        })),
        note: bulkNote.trim() || undefined
      });
      setActivePanel('none');
      setBulkNote('');
      setBulkUncheckedIds([]);
      const summary = formatBatchAdvanceAllocationSummaryRo(res, {
        invoices: willCoverSnapshot,
        invoiceTiming: 'pre_allocation'
      });
      onFeedback?.(`${summary} Sold disponibil azi: ${formatRon(res.source.remainingBani)}.`);
    } catch (err) {
      onError?.(splitFriendlyError(err, 'Nu am putut aplica avansul pe facturi.').messageRo);
    } finally {
      setLocalBusy(false);
    }
  }

  async function handleUndoAllocation(allocationId: string) {
    if (!onReverseAllocation) return;
    setLocalBusy(true);
    try {
      await onReverseAllocation({ allocationId });
      onFeedback?.('Alocarea a fost anulată, iar soldul disponibil a fost actualizat.');
    } catch (err) {
      onError?.(splitFriendlyError(err, 'Nu am putut anula alocarea din avans.').messageRo);
    } finally {
      setLocalBusy(false);
    }
  }

  async function handleUndoReconciliation(reconciliationId: string) {
    if (!onReverseReconciliation) return;
    setLocalBusy(true);
    try {
      const res = await onReverseReconciliation({ reconciliationId });
      onFeedback?.(
        `Înregistrarea a fost anulată. Sold disponibil azi: ${formatRon(res.source.remainingBani)}.`
      );
    } catch (err) {
      onError?.(splitFriendlyError(err, 'Nu am putut anula această înregistrare.').messageRo);
    } finally {
      setLocalBusy(false);
    }
  }

  async function handleArchive() {
    if (!onArchiveSource) return;
    setLocalBusy(true);
    try {
      await onArchiveSource(source.id);
      setActivePanel('none');
      onFeedback?.('Sursa de avans a fost arhivată.');
    } catch (err) {
      onError?.(splitFriendlyError(err, 'Nu am putut arhiva sursa de avans.').messageRo);
    } finally {
      setLocalBusy(false);
    }
  }

  const initialDateStr = source.sourceIssueDate || source.createdAt.slice(0, 10);
  const anchorSummaryLabel = anchor
    ? `Sold confirmat la ${formatRoDate(anchor.effectiveDate)}`
    : `Valoare inițială din ${formatRoDate(initialDateStr)}`;
  const anchorSummaryAmount = anchor
    ? anchor.confirmedBalanceBani ?? source.initialAmountBani
    : source.initialAmountBani;

  return (
    <article
      className={`advance-fisa-card ${isFocused ? 'is-focused' : ''} ${
        isArchived ? 'is-archived' : ''
      }`}
      data-source-id={source.id}
      data-focused={isFocused ? 'true' : undefined}
    >
      {/* Clean First-Glance Header: Biserica + Furnizorul */}
      <div className="advance-fisa-header">
        <div className="advance-fisa-identity">
          <div className="advance-fisa-church">{source.locationName}</div>
          <div className="row" style={{ gap: 6, flexWrap: 'wrap', marginTop: 3 }}>
            <span className="advance-fisa-provider">
              {source.providerName ? source.providerName : 'Orice furnizor al acestei biserici'}
            </span>
            {isArchived ? <span className="pill pill-neutral">Arhivat</span> : null}
          </div>
        </div>
        {isExhausted ? (
          <span className="pill pill-neutral">Avans epuizat</span>
        ) : isLow ? (
          <span className="pill pill-amber">Aproape epuizat</span>
        ) : null}
      </div>

      {/* Clean First-Glance Balance & 3 Actions */}
      <div className="advance-fisa-hero">
        <div className="advance-fisa-balance-row">
          <div>
            <div className={`advance-fisa-balance num ${isExhausted ? 'is-exhausted' : ''}`}>
              {formatRon(avail)}
            </div>
            <div className="advance-fisa-balance-caption">Sold disponibil azi</div>
          </div>

          <div className="advance-fisa-anchor-meta">
            <div className="advance-fisa-anchor-pill">
              <ShieldCheck size={13} />
              <span>
                {anchorSummaryLabel}:{' '}
                <strong className="num">{formatRon(anchorSummaryAmount)}</strong>
              </span>
            </div>
            {anchor?.documentRelPath && onOpenAdvanceDocument ? (
              <button
                type="button"
                className="advance-doc-chip"
                onClick={() => void onOpenAdvanceDocument(anchor.id)}
                title="Deschide documentul atașat"
              >
                {isSpreadsheetFile(anchor.documentFileName) ? (
                  <FileSpreadsheet size={12} />
                ) : (
                  <Paperclip size={12} />
                )}
                <span className="advance-doc-chip-text">
                  {anchor.documentFileName || 'Document atașat'}
                </span>
              </button>
            ) : null}
          </div>
        </div>

        {/* Non-destructive calm review notice when a double-counting contradiction exists */}
        {doubleCountingInvoices.length > 0 ? (
          <div className="callout callout-amber" role="status" style={{ padding: '10px 12px' }}>
            <AlertTriangle
              size={15}
              color="var(--amber)"
              style={{ flexShrink: 0, marginTop: 2 }}
            />
            <div className="callout-body">
              <div className="callout-title" style={{ fontSize: 12.5 }}>
                Verificare recomandată — consum înregistrat de două ori
              </div>
              <div className="callout-text" style={{ fontSize: 12 }}>
                {doubleCountingInvoices.length === 1
                  ? `Factura ${doubleCountingInvoices[0]!.invoiceNumber} apare cu alocare și ajustare/acoperire cumulată peste valoarea facturii.`
                  : `Facturile ${doubleCountingInvoices.map((i) => i.invoiceNumber).join(', ')} apar cu acoperire cumulată peste valoarea lor.`}{' '}
                Nu am șters nimic automat — verifică istoricul sau folosește „Actualizează soldul”
                pentru a alinia suma reală.
              </div>
            </div>
          </div>
        ) : null}

        {/* 3 Clear Pastor-Friendly Action Buttons */}
        <div className="advance-fisa-actions">
          {!isArchived ? (
            <>
              <button
                type="button"
                className={`btn btn-sm ${
                  activePanel === 'apply' ? 'btn-primary' : 'btn-secondary'
                }`}
                disabled={isBusy || !onAllocateBatch || bulkCandidates.length === 0}
                title={
                  bulkCandidates.length === 0
                    ? 'Nu există facturi neachitate eligibile pentru acest furnizor'
                    : `Aplică soldul pe ${bulkCandidates.length} ${bulkCandidates.length === 1 ? 'factură neachitată' : 'facturi neachitate'}`
                }
                onClick={() => {
                  if (activePanel === 'apply') {
                    setActivePanel('none');
                  } else {
                    setActivePanel('apply');
                    setBulkUncheckedIds(null);
                    setBulkNote('');
                    onError?.('');
                  }
                }}
              >
                <Layers size={13} />
                <span>
                  Aplică pe facturi
                  {bulkCandidates.length > 0 ? (
                    <span className="num"> ({bulkCandidates.length})</span>
                  ) : null}
                </span>
              </button>

              <button
                type="button"
                className={`btn btn-sm ${
                  activePanel === 'update' ? 'btn-primary' : 'btn-secondary'
                }`}
                disabled={isBusy || (!onRecordCheckpoint && !onRecordAdjustment)}
                onClick={() => {
                  if (activePanel === 'update') {
                    setActivePanel('none');
                  } else {
                    openUpdatePanel('cutoff_date');
                  }
                }}
              >
                <ShieldCheck size={13} />
                Actualizează soldul
              </button>
            </>
          ) : null}

          <button
            type="button"
            className={`btn btn-sm ${showHistory ? 'btn-secondary is-active-toggle' : 'btn-ghost'}`}
            aria-expanded={showHistory}
            onClick={() => setShowHistory((open) => !open)}
          >
            <History size={13} />
            <span>
              Vezi istoricul (<span className="num">{timeline.length}</span>)
            </span>
          </button>
        </div>
      </div>

      {/* Inline Panel: Actualizează soldul (Sold din tabel / Sold azi / Adaugă consum anterior) */}
      {activePanel === 'update' && !isArchived ? (
        <div className="advance-checkpoint-panel">
          <div className="row-between" style={{ gap: 8, flexWrap: 'wrap' }}>
            <span style={{ fontWeight: 600, fontSize: 13 }}>Actualizează soldul</span>
            <div className="segmented" role="group" aria-label="Mod actualizare sold">
              {onRecordCheckpoint ? (
                <>
                  <button
                    type="button"
                    className={`segmented-btn ${updateTab === 'cutoff_date' ? 'active' : ''}`}
                    style={{ fontSize: 11.5, padding: '4px 9px' }}
                    onClick={() => {
                      setUpdateTab('cutoff_date');
                      onError?.('');
                    }}
                  >
                    Sold din tabel (la o dată)
                  </button>
                  <button
                    type="button"
                    className={`segmented-btn ${updateTab === 'as_of_now' ? 'active' : ''}`}
                    style={{ fontSize: 11.5, padding: '4px 9px' }}
                    onClick={() => {
                      setUpdateTab('as_of_now');
                      onError?.('');
                    }}
                  >
                    Sold disponibil azi
                  </button>
                </>
              ) : null}
              {onRecordAdjustment ? (
                <button
                  type="button"
                  className={`segmented-btn ${updateTab === 'prior_consumption' ? 'active' : ''}`}
                  style={{ fontSize: 11.5, padding: '4px 9px' }}
                  onClick={() => {
                    setUpdateTab('prior_consumption');
                    onError?.('');
                  }}
                >
                  Adaugă consum anterior
                </button>
              ) : null}
            </div>
          </div>

          {updateTab === 'prior_consumption' ? (
            <>
              <div style={{ fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.4 }}>
                Scade din acest avans o factură deja achitată pe portal, ca soldul disponibil azi să
                reflecte situația reală.
              </div>
              {paidLinkCandidates.length === 0 ? (
                <div className="onboard-loc-note-inline">
                  <Info size={14} color="var(--accent)" style={{ flexShrink: 0, marginTop: 1 }} />
                  <span>
                    Nu există facturi achitate pe portal eligibile pentru acest furnizor care să nu
                    fie deja scăzute din avans.
                  </span>
                </div>
              ) : (
                <>
                  <div className="field">
                    <label className="field-label">Factură achitată (același furnizor)</label>
                    <select
                      className="select"
                      value={adjLinkedInvoiceId}
                      onChange={(e) => {
                        const nextId = e.target.value;
                        setAdjLinkedInvoiceId(nextId);
                        const found = paidLinkCandidates.find((i) => i.id === nextId);
                        if (found) {
                          const foundUsage = computeInvoiceAdvanceUsage({
                            invoiceRecordId: found.id,
                            invoiceGrossBani: found.sumaBani,
                            allocations: advanceAllocations,
                            reconciliations: advanceReconciliations
                          });
                          const defaultAdj =
                            avail > 0n && foundUsage.remainingEligibleBani > avail
                              ? avail
                              : foundUsage.remainingEligibleBani;
                          setAdjDate(found.issueDate || todayIsoDate());
                          setAdjAmountText(formatBaniForInput(defaultAdj));
                          setAdjNote(`Consum anterior · Factura ${found.invoiceNumber}`);
                        }
                      }}
                      disabled={isBusy}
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
                        disabled={isBusy}
                      />
                    </div>
                    <div className="field">
                      <label className="field-label">Data facturii</label>
                      <input
                        type="date"
                        className="input num"
                        value={adjDate}
                        onChange={(e) => setAdjDate(e.target.value)}
                        disabled={isBusy}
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
                    disabled={isBusy}
                  />
                </>
              )}
              <div className="row" style={{ gap: 8, justifyContent: 'flex-end' }}>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  disabled={isBusy}
                  onClick={() => setActivePanel('none')}
                >
                  Anulează
                </button>
                {paidLinkCandidates.length > 0 ? (
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={isBusy}
                    onClick={() => void handleSubmitPriorConsumption()}
                  >
                    {isBusy ? 'Se salvează…' : 'Salvează consumul anterior'}
                  </button>
                ) : null}
              </div>
            </>
          ) : (
            <>
              <div className={updateTab === 'cutoff_date' ? 'grid-2' : 'col'} style={{ gap: 10 }}>
                {updateTab === 'cutoff_date' ? (
                  <div className="field">
                    <label className="field-label">Data tabelului</label>
                    <input
                      type="date"
                      className="input num"
                      value={cpDate}
                      onChange={(e) => {
                        setCpDate(e.target.value);
                        onError?.('');
                      }}
                      disabled={isBusy}
                    />
                  </div>
                ) : null}
                <div className="field">
                  <label className="field-label">
                    {updateTab === 'cutoff_date'
                      ? `Sold din tabel la ${formatRoDate(cpDate)} (RON)`
                      : 'Sold disponibil azi (RON)'}
                  </label>
                  <input
                    type="text"
                    className="input num"
                    value={cpBalanceText}
                    onChange={(e) => {
                      setCpBalanceText(e.target.value);
                      onError?.('');
                    }}
                    placeholder="Ex: 2.599,65"
                    disabled={isBusy}
                  />
                </div>
              </div>

              <div className="grid-2" style={{ gap: 10 }}>
                <div className="field">
                  <label className="field-label">Document justificativ (opțional)</label>
                  <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                    {onPickAdvanceDocumentFile ? (
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={isBusy}
                        onClick={() => void handlePickDoc()}
                      >
                        <Paperclip size={12} />
                        {cpDocPath ? 'Schimbă fișierul' : 'Atașează PDF / Excel'}
                      </button>
                    ) : null}
                    {cpDocPath ? (
                      <span className="pill pill-blue" style={{ maxWidth: '100%' }}>
                        <span className="advance-doc-chip-text" style={{ maxWidth: 160 }}>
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
                    disabled={isBusy}
                  />
                </div>
              </div>

              {cpPreview?.error ? (
                <div style={{ fontSize: 12, color: 'var(--red)' }}>{cpPreview.error}</div>
              ) : cpPreview?.projected && cpPreview.parsedBal !== null ? (
                <div className="advance-preview-box" style={{ padding: '9px 11px' }}>
                  <Info size={14} color="var(--accent)" style={{ marginTop: 2, flexShrink: 0 }} />
                  <div className="col" style={{ gap: 2, fontSize: 12 }}>
                    {updateTab === 'cutoff_date' ? (
                      <>
                        <div className="num">
                          Sold din tabel la {formatRoDate(cpDate)}:{' '}
                          <strong>{formatRon(cpPreview.parsedBal)}</strong>
                          {cpPreview.projected.postAnchorConsumedBani > 0n ? (
                            <>
                              {' '}
                              − facturi scăzute după {formatRoDate(cpDate)} (
                              {cpPreview.projected.postAnchorCount}):{' '}
                              <strong>{formatRon(cpPreview.projected.postAnchorConsumedBani)}</strong>
                            </>
                          ) : null}{' '}
                          = Sold disponibil azi:{' '}
                          <strong style={{ color: 'var(--accent)' }}>
                            {formatRon(cpPreview.projected.remainingBani)}
                          </strong>
                        </div>
                        {cpPreview.projected.includedInAnchorCount > 0 ? (
                          <div style={{ color: 'var(--text-secondary)' }}>
                            {cpPreview.projected.includedInAnchorCount}{' '}
                            {cpPreview.projected.includedInAnchorCount === 1
                              ? 'factură emisă până la '
                              : 'facturi emise până la '}
                            {formatRoDate(cpDate)}{' '}
                            {cpPreview.projected.includedInAnchorCount === 1
                              ? 'este deja inclusă'
                              : 'sunt deja incluse'}{' '}
                            în tabel — nu se scad din nou.
                          </div>
                        ) : null}
                      </>
                    ) : (
                      <div className="num">
                        Sold disponibil azi devine{' '}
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
                        .
                      </div>
                    )}
                  </div>
                </div>
              ) : null}

              <div className="row" style={{ gap: 8, justifyContent: 'flex-end' }}>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  disabled={isBusy}
                  onClick={() => setActivePanel('none')}
                >
                  Anulează
                </button>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={
                    isBusy ||
                    !cpPreview ||
                    Boolean(cpPreview.error) ||
                    cpPreview.parsedBal === null
                  }
                  onClick={() => void handleSubmitCheckpoint()}
                >
                  {isBusy ? 'Se salvează…' : 'Salvează soldul'}
                </button>
              </div>
            </>
          )}
        </div>
      ) : null}

      {/* Inline Panel: Aplică pe facturi */}
      {activePanel === 'apply' && bulkPreview && !isArchived ? (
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
              const { isPreAdvance, isReviewOnly } = isCautiousBulkCandidate(
                r.invoice,
                source.sourceIssueDate
              );
              return (
                <label
                  key={r.invoice.id}
                  className="advance-alloc-row"
                  style={{ cursor: 'pointer', opacity: checked ? 1 : 0.72 }}
                >
                  <div className="row" style={{ gap: 8, minWidth: 0, flex: 1 }}>
                    <input
                      type="checkbox"
                      className="checkbox"
                      checked={checked}
                      disabled={isBusy}
                      onChange={(e) => {
                        const isNowChecked = e.target.checked;
                        setBulkUncheckedIds((prev) => {
                          const set = new Set(prev ?? defaultUncheckedBulkIds);
                          if (isNowChecked) set.delete(r.invoice.id);
                          else set.add(r.invoice.id);
                          return Array.from(set);
                        });
                      }}
                    />
                    <div style={{ minWidth: 0 }}>
                      <div className="row" style={{ gap: 6, flexWrap: 'wrap', fontSize: 12.5, fontWeight: 500 }}>
                        <span>
                          {r.invoice.providerName ? `${r.invoice.providerName} · ` : ''}
                          Nr. <span className="num">{r.invoice.invoiceNumber}</span>
                        </span>
                        {isPreAdvance ? (
                          <span className="pill pill-amber" style={{ padding: '1px 6px', fontSize: 10.5 }}>
                            Emisă înainte de avans
                          </span>
                        ) : null}
                        {isReviewOnly ? (
                          <span className="pill pill-amber" style={{ padding: '1px 6px', fontSize: 10.5 }}>
                            {r.invoice.sharedSiblingLocations.length > 0
                              ? 'Comună (De rezolvat)'
                              : 'Din „De rezolvat”'}
                          </span>
                        ) : null}
                      </div>
                      <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                        <span className="num">{formatRoDate(r.invoice.issueDate)}</span> · De plată:{' '}
                        <span className="num">{formatRon(r.netToPay)}</span>
                      </div>
                    </div>
                  </div>
                  <div style={{ textAlign: 'right', flexShrink: 0 }}>
                    {r.status === 'full' ? (
                      <div
                        className="num"
                        style={{ fontSize: 12, fontWeight: 600, color: 'var(--green)' }}
                      >
                        −{formatRon(r.allocated)} (integral)
                      </div>
                    ) : r.status === 'partial' ? (
                      <div
                        className="num"
                        style={{ fontSize: 12, fontWeight: 600, color: 'var(--accent)' }}
                      >
                        −{formatRon(r.allocated)} (rest bancă: {formatRon(r.bankDiff)})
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
                Sold disponibil după aplicare:{' '}
                <strong className="num">{formatRon(bulkPreview.remainingAfter)}</strong>
                {bulkPreview.totalBankDiff > 0n ? (
                  <>
                    {' '}
                    · Rest prin bancă:{' '}
                    <strong className="num">{formatRon(bulkPreview.totalBankDiff)}</strong>
                  </>
                ) : null}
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
            disabled={isBusy}
          />

          <div className="row" style={{ gap: 8, justifyContent: 'flex-end' }}>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={isBusy}
              onClick={() => setActivePanel('none')}
            >
              Anulează
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={isBusy || bulkPreview.willCoverInvoices.length === 0}
              onClick={() => void handleSubmitBulkApply()}
            >
              {isBusy ? 'Se aplică…' : 'Aplică din avans'}
            </button>
          </div>
        </div>
      ) : null}

      {/* Expandable Chronological History (collapsed by default at first glance) */}
      {showHistory ? (
        <div className="advance-fisa-timeline">
          <div className="field-label" style={{ marginBottom: 2 }}>
            Istoric cronologic ({timeline.length})
          </div>
          {timeline.length === 0 ? (
            <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>
              Nicio confirmare de sold sau factură scăzută încă din acest avans.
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
                          Sold confirmat la {formatRoDate(r.effectiveDate)}
                        </strong>
                        {isActiveAnchor ? (
                          <span className="pill pill-blue" style={{ padding: '1px 6px' }}>
                            Activ
                          </span>
                        ) : null}
                      </div>
                      <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginTop: 2 }}>
                        {r.cutoffMode === 'cutoff_date' ? 'Sold din tabel:' : 'Sold disponibil:'}{' '}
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
                              {r.documentFileName || 'Document atașat'}
                            </span>
                          </button>
                        </div>
                      ) : null}
                    </div>
                    {!isArchived && onReverseReconciliation ? (
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={isBusy}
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
                            ? `Consum anterior · Factura ${linkedInv.invoiceNumber}`
                            : 'Ajustare sold'}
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
                        disabled={isBusy}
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
              const invObj = invoiceById.get(alloc.targetInvoiceRecordId) ?? null;
              const lockedByTransfer = Boolean(invObj?.activeTransferId);
              const undoLock = getAllocationUndoLockReason(alloc, invObj, {
                includedInAnchor: entry.included
              });
              const isUndoLocked = undoLock.locked || lockedByTransfer;
              const lockTooltip = undoLock.locked
                ? undoLock.messageRo ?? getShortLockHintRo(undoLock.reasonCode)
                : 'Transfer activ sau confirmat pe această factură — anularea simplă este blocată.';

              return (
                <div
                  key={alloc.id}
                  className={`advance-timeline-row ${entry.included ? 'is-included' : ''} ${
                    isUndoLocked ? 'is-locked' : ''
                  }`}
                >
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                      <span style={{ fontSize: 12.5, fontWeight: 500 }}>
                        {alloc.targetProviderName} · Nr.{' '}
                        <span className="num">{alloc.targetInvoiceNumber}</span>
                      </span>
                      {entry.included && anchor ? (
                        <span className="pill pill-neutral" style={{ padding: '1px 6px' }}>
                          Inclusă în soldul din {formatRoDate(anchor.effectiveDate)}
                        </span>
                      ) : null}
                      {alloc.portalUploadState === 'pending_uncertain' ? (
                        <span className="pill pill-amber" style={{ padding: '1px 6px' }}>
                          Încărcare neconfirmată pe portal
                        </span>
                      ) : alloc.portalUploadState === 'confirmed' ||
                        alloc.portalVerifiedAt ||
                        alloc.portalBlobId ? (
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
                    {undoLock.locked ? (
                      <div className="advance-undo-lock-hint" title={lockTooltip}>
                        <Lock size={11} style={{ flexShrink: 0, marginTop: 2 }} />
                        <span>
                          {getShortLockHintRo(undoLock.reasonCode)}
                          {alloc.portalUploadState === 'pending_uncertain' &&
                          invObj &&
                          onVerifyAdvancePortalProof ? (
                            <>
                              {' '}
                              <button
                                type="button"
                                className="advance-undo-lock-btn"
                                disabled={isBusy}
                                title="Verifică doar pe portal dacă dovada a ajuns, fără plată nouă"
                                onClick={() => {
                                  void (async () => {
                                    setLocalBusy(true);
                                    try {
                                      const res = await onVerifyAdvancePortalProof(invObj);
                                      if (res?.messageRo) onFeedback?.(res.messageRo);
                                    } catch (err) {
                                      onError?.(
                                        splitFriendlyError(
                                          err,
                                          'Nu am putut verifica dovada pe portal.'
                                        ).messageRo
                                      );
                                    } finally {
                                      setLocalBusy(false);
                                    }
                                  })();
                                }}
                              >
                                <RefreshCw size={10} style={{ marginRight: 3, verticalAlign: '-1px' }} />
                                Verifică pe portal
                              </button>
                            </>
                          ) : null}
                          {!isArchived && onRecordCheckpoint ? (
                            <>
                              {' '}
                              <button
                                type="button"
                                className="advance-undo-lock-btn"
                                disabled={isBusy}
                                onClick={() => openUpdatePanel('cutoff_date')}
                              >
                                Actualizează soldul
                              </button>
                            </>
                          ) : null}
                        </span>
                      </div>
                    ) : null}
                  </div>
                  {!isArchived && onReverseAllocation ? (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={isBusy || isUndoLocked}
                      title={isUndoLocked ? lockTooltip : 'Anulează alocarea locală'}
                      data-undo-locked={isUndoLocked ? 'true' : undefined}
                      data-undo-lock-reason={
                        undoLock.reasonCode ?? (lockedByTransfer ? 'active_transfer' : undefined)
                      }
                      onClick={() => void handleUndoAllocation(alloc.id)}
                    >
                      {isUndoLocked ? <Lock size={12} /> : <RotateCcw size={12} />}
                      Anulează
                    </button>
                  ) : null}
                </div>
              );
            })
          )}
        </div>
      ) : null}

      {/* Collapsed Advanced Details: Equation, Origin ID, Note, Archive */}
      <details className="advance-fisa-details">
        <summary>
          <span>Detalii calcul și opțiuni</span>
          <ChevronDown size={13} />
        </summary>
        <div className="advance-fisa-details-body">
          <div className="advance-fisa-equation num">
            <strong>{formatRon(computed.anchorBalanceBani)}</strong> ({anchorSummaryLabel})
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
                (consum anterior / ajustări)
              </>
            ) : null}{' '}
            ={' '}
            <strong style={{ color: isExhausted ? 'var(--text-secondary)' : 'var(--accent)' }}>
              {formatRon(avail)}
            </strong>
          </div>

          <div className="advance-fisa-meta-list">
            <div>
              <strong>Origine:</strong>{' '}
              {source.sourceKind === 'invoice_paid'
                ? `Factura ${source.sourceInvoiceNumber || 'avans'}${
                    source.sourceIssueDate ? ` (${formatRoDate(source.sourceIssueDate)})` : ''
                  }`
                : 'Credit / avans introdus manual'}
            </div>
            <div className="num">
              <strong>Valoare inițială:</strong> {formatRon(source.initialAmountBani)}
            </div>
            {source.note ? (
              <div>
                <strong>Notă:</strong> {source.note}
              </div>
            ) : null}
          </div>

          {!isArchived && onArchiveSource ? (
            <div className="row" style={{ justifyContent: 'flex-end' }}>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                disabled={isBusy}
                onClick={() => void handleArchive()}
              >
                <Archive size={13} />
                Arhivează sursa de avans
              </button>
            </div>
          ) : null}
        </div>
      </details>
    </article>
  );
};
