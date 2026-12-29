import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Building2,
  Calendar,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  CreditCard,
  Eye,
  EyeOff,
  FileText,
  FileUp,
  GripVertical,
  KeyRound,
  Landmark,
  MessageSquare,
  MoreHorizontal,
  RefreshCw,
  RotateCcw,
  Search,
  Settings,
  Sparkles,
  Wallet,
  X
} from 'lucide-react';
import {
  getInvoiceAdvanceCoveredBani,
  getInvoiceNetToPayBani,
  isInvoiceFullyCoveredByAdvance,
  isInvoicePartiallyCoveredByAdvance
} from '@shared/advance';
import { formatIban } from '@shared/iban';
import { analyzeConsumptionAnomaly } from '@shared/consumption-anomaly';
import { evaluateCashierRequestEligibility } from '@shared/cashier-request';
import { formatRon, stringToBani } from '@shared/money';
import {
  buildInvoiceSearchHaystack,
  matchesParsedMoney,
  matchesSearchTokens,
  normalizeSearchText,
  parseMoneySearchCriteria,
  tokenizeSearchQuery
} from '@shared/search-normalize';
import type {
  ChurchLocation,
  DashboardSnapshot,
  InvoiceLineItem,
  InvoiceRecord,
  PaymentTransfer,
  PortalAccount,
  ReconciliationItem,
  SyncProgressEvent,
  TransferStatus,
  VerifyAdvancePortalProofResult
} from '@shared/types';
import { ReconcileBanner } from '@renderer/src/components/ReconcileBanner';
import { AdvanceSummaryStrip } from '@renderer/src/components/FacturiAdvancePanels';
import {
  classifyAdvanceStripSources,
  collectAdvancePendingPortalInvoices
} from '@renderer/src/utils/advance-helpers';
import {
  extractInvoiceMonthKey,
  extractInvoiceYear,
  formatMonthLabel,
  formatRoDate,
  formatRoDateTime,
  getInvoiceClassificationMeta,
  getLocationRuleMeta,
  getRelativeDueDateBadge
} from '@renderer/src/utils/formatters';

type InvoiceFilter = 'payable' | 'attention' | 'advance' | 'all' | 'hidden';
type GroupingMode = 'months' | 'churches';

interface MonthBucket {
  monthKey: string;
  monthLabel: string;
  invoices: InvoiceRecord[];
  subtotalBani: bigint;
}

interface YearBucket {
  year: string;
  months: MonthBucket[];
  invoiceCount: number;
  subtotalBani: bigint;
}

interface ChurchGroup {
  key: string;
  locationName: string;
  location: ChurchLocation | undefined;
  invoices: InvoiceRecord[];
  monthBuckets: MonthBucket[];
  subtotalBani: bigint;
}

function compareInvoicesNewestFirst(a: InvoiceRecord, b: InvoiceRecord): number {
  const dateDiff = (b.issueDate || '').localeCompare(a.issueDate || '');
  if (dateDiff !== 0) return dateDiff;
  const locDiff = a.locationName.localeCompare(b.locationName, 'ro');
  if (locDiff !== 0) return locDiff;
  return b.invoiceNumber.localeCompare(a.invoiceNumber, 'ro');
}

function compareYearsDesc(a: string, b: string): number {
  const aNum = /^\d{4}$/.test(a);
  const bNum = /^\d{4}$/.test(b);
  if (aNum && bNum) return b.localeCompare(a);
  if (aNum) return -1;
  if (bNum) return 1;
  return a.localeCompare(b, 'ro');
}

function buildMonthBuckets(invoices: InvoiceRecord[]): MonthBucket[] {
  const sorted = [...invoices].sort(compareInvoicesNewestFirst);
  const byMonth = new Map<string, InvoiceRecord[]>();
  for (const inv of sorted) {
    const key = extractInvoiceMonthKey(inv.issueDate);
    const list = byMonth.get(key);
    if (list) list.push(inv);
    else byMonth.set(key, [inv]);
  }
  return Array.from(byMonth.entries())
    .sort(([a], [b]) => b.localeCompare(a))
    .map(([monthKey, list]) => ({
      monthKey,
      monthLabel: formatMonthLabel(monthKey),
      invoices: list,
      subtotalBani: list.reduce(
        (acc, inv) => acc + (inv.isPaid ? stringToBani(inv.sumaBani) : getInvoiceNetToPayBani(inv)),
        0n
      )
    }));
}

function getActiveTransferPill(
  status: TransferStatus
): { label: string; tone: 'green' | 'blue' | 'amber' } {
  switch (status) {
    case 'COMPLETED':
      return { label: 'Achitată', tone: 'green' };
    case 'PORTAL_UPLOADED':
    case 'CASHIER_NOTIFIED':
      return { label: 'Încărcată pe portal', tone: 'blue' };
    case 'INITIATING':
    case 'AWAITING_BIOMETRIC_PAY':
    case 'GEORGE_CONFIRMED':
    case 'PDF_VERIFIED':
      return { label: 'Plată în curs', tone: 'blue' };
    case 'UNKNOWN_PENDING_RECONCILE':
    case 'PARTIAL_FAILED_PDF':
    case 'PARTIAL_FAILED_PORTAL':
    case 'PARTIAL_FAILED_WHATSAPP':
    default:
      return { label: 'Necesită reluare', tone: 'amber' };
  }
}

const NON_ACTIONABLE_ATTENTION_CLASSIFICATIONS = new Set<InvoiceRecord['classification']>([
  'PAYABLE',
  'PAID',
  'CREDIT_OR_ZERO',
  'OFFSETTING_PAIR',
  'BLOCKED_RULE'
]);

const NON_DEBT_DUE_BADGE_CLASSIFICATIONS = new Set<InvoiceRecord['classification']>([
  'PAID',
  'CREDIT_OR_ZERO',
  'OFFSETTING_PAIR',
  'BLOCKED_RULE'
]);

export function isEligiblePayableInvoice(inv: InvoiceRecord): boolean {
  return (
    inv.classification === 'PAYABLE' &&
    !inv.isPaid &&
    !inv.activeTransferId &&
    !inv.isHidden &&
    !inv.advanceOverAllocated &&
    !inv.advanceDoubleCountingConflict &&
    inv.advancePortalUploadState !== 'pending_uncertain' &&
    getInvoiceNetToPayBani(inv) > 0n
  );
}

function isActiveLockedTransfer(inv: InvoiceRecord): boolean {
  return Boolean(inv.activeTransferId && inv.activeTransferStatus !== 'COMPLETED');
}

export function isAttentionInvoice(inv: InvoiceRecord): boolean {
  if (inv.isHidden) return false;
  if (
    Boolean(inv.advanceOverAllocated) ||
    Boolean(inv.advancePortalPaidConflict) ||
    Boolean(inv.advanceDoubleCountingConflict) ||
    inv.advancePortalUploadState === 'pending_uncertain' ||
    isActiveLockedTransfer(inv)
  ) {
    return true;
  }
  if (isEligiblePayableInvoice(inv)) return false;
  if (isInvoiceFullyCoveredByAdvance(inv)) return false;
  return !NON_ACTIONABLE_ATTENTION_CLASSIFICATIONS.has(inv.classification);
}

export function shouldShowDueDateBadge(inv: InvoiceRecord): boolean {
  if (inv.isHidden) return false;
  if (
    inv.isPaid ||
    inv.classification === 'PAID' ||
    inv.activeTransferStatus === 'COMPLETED'
  ) {
    return false;
  }
  if (NON_DEBT_DUE_BADGE_CLASSIFICATIONS.has(inv.classification)) return false;
  if (isInvoiceFullyCoveredByAdvance(inv)) return false;
  if (getInvoiceNetToPayBani(inv) <= 0n) return false;
  return Boolean(inv.dueDate);
}

interface FacturiScreenProps {
  snapshot: DashboardSnapshot;
  transfers?: PaymentTransfer[];
  syncing: boolean;
  syncProgress: SyncProgressEvent | null;
  busyTransferId: string | null;
  isDemoMode: boolean;
  needsInitialSync?: boolean;
  onSync: () => Promise<void>;
  onStartPaySelected: (invoiceIds: string[]) => void;
  onOpenManualAttach: (invoice: InvoiceRecord) => void;
  onOpenPortalAlreadyPaidCashierOnly: (invoice: InvoiceRecord) => void;
  onRequestCashierAmount?: (invoice: InvoiceRecord) => void;
  onOpenAdvanceAllocate?: (invoice: InvoiceRecord) => void;
  onOpenAdvanceAllocateBatch?: (invoices: InvoiceRecord[]) => void;
  onOpenAdvanceCreateSource?: (invoice: InvoiceRecord) => void;
  onOpenAdvanceUploadProof?: (invoice: InvoiceRecord) => void;
  onVerifyAdvancePortalProof?: (
    invoice: InvoiceRecord
  ) => Promise<VerifyAdvancePortalProofResult | void>;
  onOpenAdvanceManageLocation?: (input: {
    portalAccountId: string;
    consumptionId: string;
    locationName: string;
    focusSourceId?: string;
  }) => void;
  initialFilter?: InvoiceFilter;
  invoicesGroupBy?: 'churches' | 'months';
  onChangeInvoicesGroupBy?: (mode: 'churches' | 'months') => void;
  locationOrder?: string[];
  onReorderLocations?: (orderedConsumptionIds: string[]) => void;
  onToggleLocationExternalFund?: (location: ChurchLocation, exclude: boolean) => Promise<void> | void;
  onSetInvoiceHidden?: (invoiceRecordId: string, hidden: boolean, reason?: string) => Promise<void>;
  onSetInvoicesHiddenBulk?: (
    invoiceRecordIds: string[],
    hidden: boolean,
    reason?: string
  ) => Promise<void>;
  onLoadInvoiceLines: (invoice: InvoiceRecord) => Promise<InvoiceLineItem[]>;
  onAutoReconcile: (transferId: string) => void;
  onResumePartial: (item: ReconciliationItem) => void;
  onManualResolve: (
    transferId: string,
    outcome: 'not_executed' | 'executed_with_pdf',
    pdfFilePath?: string
  ) => Promise<void>;
  onPickProofFile: () => Promise<string | null>;
  onGoToSettings: () => void;
  focusInvoiceRequest?: { invoiceRecordId: string; nonce: number } | null;
  onConsumeFocusInvoice?: () => void;
  selectionClearToken?: number;
  onEnterDemoMode: () => void;
}

type InvoiceLinesState =
  | { status: 'loading' }
  | { status: 'loaded'; lines: InvoiceLineItem[] }
  | { status: 'error'; errorRo: string };

const MAX_PAYMENT_BATCH_SIZE = 50;
const MAX_HIDE_BATCH_SIZE = 200;
const SEARCH_AUTO_EXPAND_ROW_BUDGET = 120;
const MONTH_ROW_PAGE_SIZE = 50;

function formatVatIncludedNote(vatIncluded: InvoiceLineItem['vatIncluded']): string | null {
  if (vatIncluded === 'included') return 'cu TVA inclus';
  if (vatIncluded === 'excluded') return 'fără TVA';
  if (vatIncluded === 'unknown') return 'TVA neprecizat';
  return null;
}

export const FacturiScreen: React.FC<FacturiScreenProps> = ({
  snapshot,
  transfers = [],
  syncing,
  syncProgress,
  busyTransferId,
  isDemoMode,
  needsInitialSync = false,
  onSync,
  onStartPaySelected,
  onOpenManualAttach,
  onOpenPortalAlreadyPaidCashierOnly,
  onRequestCashierAmount,
  onOpenAdvanceAllocate,
  onOpenAdvanceAllocateBatch,
  onOpenAdvanceCreateSource,
  onOpenAdvanceUploadProof,
  onVerifyAdvancePortalProof,
  onOpenAdvanceManageLocation,
  initialFilter,
  invoicesGroupBy,
  onChangeInvoicesGroupBy,
  locationOrder,
  onReorderLocations,
  onToggleLocationExternalFund,
  onSetInvoiceHidden,
  onSetInvoicesHiddenBulk,
  onLoadInvoiceLines,
  onAutoReconcile,
  onResumePartial,
  onManualResolve,
  onPickProofFile,
  onGoToSettings,
  focusInvoiceRequest,
  onConsumeFocusInvoice,
  selectionClearToken,
  onEnterDemoMode
}) => {
  const [filter, setFilter] = useState<InvoiceFilter>(initialFilter ?? 'payable');
  const [grouping, setGrouping] = useState<GroupingMode>(invoicesGroupBy ?? 'churches');
  const [yearFilter, setYearFilter] = useState<string>('all');
  const [expandedPriorYears, setExpandedPriorYears] = useState<Set<string>>(() => new Set());
  const [collapsedLatestYear, setCollapsedLatestYear] = useState<boolean>(false);
  const [monthToggleOverrides, setMonthToggleOverrides] = useState<Record<string, boolean>>({});
  const [searchFoldOverrides, setSearchFoldOverrides] = useState<Record<string, boolean>>({});
  const [monthRowLimits, setMonthRowLimits] = useState<Record<string, number>>({});
  const [search, setSearch] = useState('');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [selectionPopoverOpen, setSelectionPopoverOpen] = useState(false);
  const [selectionMoreOpen, setSelectionMoreOpen] = useState(false);
  const selectionMoreWrapRef = useRef<HTMLDivElement | null>(null);
  const [draggingChurchKey, setDraggingChurchKey] = useState<string | null>(null);
  const [dropTargetChurchKey, setDropTargetChurchKey] = useState<string | null>(null);
  const churchSectionRefs = useRef<Map<string, HTMLElement>>(new Map());
  const [openChurchMenu, setOpenChurchMenu] = useState<{
    group: ChurchGroup;
    churchIdx: number;
    anchorRect: DOMRect;
    hideableIds: string[];
  } | null>(null);
  const [openMenu, setOpenMenu] = useState<{
    invoice: InvoiceRecord;
    anchorRect: DOMRect;
    triggerEl: HTMLButtonElement | null;
    canSelect: boolean;
    canRequestCashier: boolean;
    isHideLocked: boolean;
    isPersonalLocation: boolean;
    canAllocateAdvance: boolean;
    canUseAsAdvanceSource: boolean;
  } | null>(null);
  const [openMenuMore, setOpenMenuMore] = useState(false);
  const [secondaryAlertsExpanded, setSecondaryAlertsExpanded] = useState(false);
  const [expandedInvoiceId, setExpandedInvoiceId] = useState<string | null>(null);
  const [linesStateById, setLinesStateById] = useState<Record<string, InvoiceLinesState>>({});
  const linesReqSeqRef = useRef<Map<string, number>>(new Map());
  const [highlightedInvoiceId, setHighlightedInvoiceId] = useState<string | null>(null);
  const rowElementsRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const prevSelectionClearTokenRef = useRef<number | undefined>(selectionClearToken);

  useEffect(() => {
    if (invoicesGroupBy) {
      setGrouping(invoicesGroupBy);
    }
  }, [invoicesGroupBy]);

  function handleChangeGrouping(next: GroupingMode) {
    setOpenMenu(null);
    setOpenChurchMenu(null);
    setGrouping(next);
    onChangeInvoicesGroupBy?.(next);
  }

  useEffect(() => {
    if (
      selectionClearToken !== undefined &&
      selectionClearToken !== prevSelectionClearTokenRef.current
    ) {
      prevSelectionClearTokenRef.current = selectionClearToken;
      setSelectedIds(new Set());
      setSelectionPopoverOpen(false);
      setSelectionMoreOpen(false);
    }
  }, [selectionClearToken]);

  useEffect(() => {
    if (!focusInvoiceRequest) return;
    const target = snapshot.invoices.find((i) => i.id === focusInvoiceRequest.invoiceRecordId);
    if (!target) {
      onConsumeFocusInvoice?.();
      return;
    }

    let nextFilter: InvoiceFilter;
    if (target.isHidden) {
      nextFilter = 'hidden';
    } else if (isEligiblePayableInvoice(target)) {
      nextFilter = 'payable';
    } else if (isAttentionInvoice(target)) {
      nextFilter = 'attention';
    } else {
      nextFilter = 'all';
    }

    const targetYear = extractInvoiceYear(target.issueDate);
    const targetMonthKey = extractInvoiceMonthKey(target.issueDate);
    setFilter(nextFilter);
    setSearch('');
    setYearFilter('all');
    setCollapsedLatestYear(false);
    setExpandedPriorYears((prev) => {
      const next = new Set(prev);
      next.add(targetYear);
      return next;
    });
    const fullLimit = Math.max(MONTH_ROW_PAGE_SIZE, snapshot.invoices.length);
    setMonthToggleOverrides((prev) => ({
      ...prev,
      [`m:all:${targetYear}:${targetMonthKey}`]: true,
      [`c:all:${target.portalAccountId}:${target.consumptionId}:${targetMonthKey}`]: true
    }));
    setMonthRowLimits((prev) => ({
      ...prev,
      [`m:all:${targetYear}:${targetMonthKey}`]: fullLimit,
      [`c:all:${target.portalAccountId}:${target.consumptionId}:${targetMonthKey}`]: fullLimit
    }));
    setHighlightedInvoiceId(target.id);

    let cancelled = false;
    const clearHighlightTimer = window.setTimeout(() => {
      if (!cancelled) {
        setHighlightedInvoiceId((cur) => (cur === target.id ? null : cur));
      }
    }, 2600);

    const scrollToRow = () => {
      if (cancelled) return;
      const el = rowElementsRef.current.get(target.id);
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
      onConsumeFocusInvoice?.();
    };

    let raf2 = 0;
    const raf1 = window.requestAnimationFrame(() => {
      raf2 = window.requestAnimationFrame(() => {
        window.setTimeout(scrollToRow, 50);
      });
    });

    return () => {
      cancelled = true;
      window.clearTimeout(clearHighlightTimer);
      window.cancelAnimationFrame(raf1);
      window.cancelAnimationFrame(raf2);
    };
  }, [focusInvoiceRequest, onConsumeFocusInvoice, snapshot.invoices]);

  useEffect(() => {
    if (!openMenu && !openChurchMenu) return;
    const closeMenu = (restoreFocus = false) => {
      const trigger = restoreFocus ? openMenu?.triggerEl ?? null : null;
      setOpenMenu(null);
      setOpenMenuMore(false);
      setOpenChurchMenu(null);
      if (trigger) {
        trigger.focus();
      }
    };
    const onScrollOrResize = () => closeMenu(false);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeMenu(true);
      }
    };
    window.addEventListener('scroll', onScrollOrResize, true);
    window.addEventListener('resize', onScrollOrResize);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('scroll', onScrollOrResize, true);
      window.removeEventListener('resize', onScrollOrResize);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [openMenu, openChurchMenu]);

  const locationMap = useMemo(() => {
    const map = new Map<string, ChurchLocation>();
    for (const loc of snapshot.locations) {
      map.set(`${loc.portalAccountId}:${loc.consumptionId}`, loc);
    }
    return map;
  }, [snapshot.locations]);

  const accountById = useMemo(() => {
    const map = new Map<string, PortalAccount>();
    for (const acc of snapshot.portalAccounts) {
      map.set(acc.id, acc);
    }
    return map;
  }, [snapshot.portalAccounts]);

  const allowedPortalAccountIds = useMemo(() => {
    if (snapshot.portalAccounts.length === 0) return undefined;
    return new Set(snapshot.portalAccounts.map((a) => a.id));
  }, [snapshot.portalAccounts]);

  const advanceStripItems = useMemo(
    () =>
      classifyAdvanceStripSources(
        snapshot.advanceSources ?? [],
        snapshot.invoices,
        allowedPortalAccountIds
      ),
    [snapshot.advanceSources, snapshot.invoices, allowedPortalAccountIds]
  );

  const pendingPortalProofInvoices = useMemo(
    () =>
      collectAdvancePendingPortalInvoices(
        snapshot.invoices,
        snapshot.advanceAllocations,
        snapshot.advanceReconciliations
      ),
    [snapshot.invoices, snapshot.advanceAllocations, snapshot.advanceReconciliations]
  );

  const pendingPortalProofIds = useMemo(
    () => new Set(pendingPortalProofInvoices.map((inv) => inv.id)),
    [pendingPortalProofInvoices]
  );

  const advancePendingCountByChurchKey = useMemo(() => {
    const map = new Map<string, number>();
    for (const inv of pendingPortalProofInvoices) {
      const key = `${inv.portalAccountId}:${inv.consumptionId}`;
      map.set(key, (map.get(key) ?? 0) + 1);
    }
    return map;
  }, [pendingPortalProofInvoices]);

  const locationOrderIndex = useMemo(() => {
    const map = new Map<string, number>();
    (locationOrder ?? []).forEach((cid, idx) => {
      if (!map.has(cid)) map.set(cid, idx);
    });
    return map;
  }, [locationOrder]);

  const normalizedSearch = useMemo(() => normalizeSearchText(search), [search]);
  const hasSearchQuery = normalizedSearch.length > 0;
  const searchTokens = useMemo(() => tokenizeSearchQuery(normalizedSearch), [normalizedSearch]);
  const moneyCriteria = useMemo(() => parseMoneySearchCriteria(search), [search]);

  // Lazy search indexing: 0ms cost on normal renders when search is empty.
  const invoiceHaystacks = useMemo(() => {
    if (!hasSearchQuery) return null;
    const map = new Map<string, string>();
    for (const inv of snapshot.invoices) {
      map.set(inv.id, buildInvoiceSearchHaystack(inv));
    }
    return map;
  }, [snapshot.invoices, hasSearchQuery]);

  const HIDE_BLOCKING_STATUSES = useMemo(
    () =>
      new Set<TransferStatus>([
        'INITIATING',
        'AWAITING_BIOMETRIC_PAY',
        'UNKNOWN_PENDING_RECONCILE',
        'GEORGE_CONFIRMED',
        'PDF_VERIFIED',
        'PARTIAL_FAILED_PDF',
        'PARTIAL_FAILED_PORTAL'
      ]),
    []
  );

  // Single-pass partition for tab badge counts and payable selection list
  const { payableInvoices, attentionOnlyCount, visibleAllCount, hiddenCount } = useMemo(() => {
    const payable: InvoiceRecord[] = [];
    let attention = 0;
    let visibleAll = 0;
    let hidden = 0;
    for (const inv of snapshot.invoices) {
      if (inv.isHidden) {
        hidden++;
        continue;
      }
      visibleAll++;
      if (isEligiblePayableInvoice(inv)) {
        payable.push(inv);
      } else if (isAttentionInvoice(inv)) {
        attention++;
      }
    }
    return {
      payableInvoices: payable,
      attentionOnlyCount: attention,
      visibleAllCount: visibleAll,
      hiddenCount: hidden
    };
  }, [snapshot.invoices]);

  // Step 0: Invoices belonging to the current tab before search/year filters
  const tabBaseInvoices = useMemo(() => {
    return snapshot.invoices.filter((inv) => {
      if (filter === 'hidden') return Boolean(inv.isHidden);
      if (inv.isHidden) return false;
      if (filter === 'payable') return isEligiblePayableInvoice(inv);
      if (filter === 'attention') return isAttentionInvoice(inv);
      if (filter === 'advance') return pendingPortalProofIds.has(inv.id);
      return true;
    });
  }, [snapshot.invoices, filter, pendingPortalProofIds]);

  // Step 1: Apply diacritic- & money-tolerant search using hoisted criteria
  const statusAndSearchInvoices = useMemo(() => {
    if (!hasSearchQuery || !invoiceHaystacks) return tabBaseInvoices;
    return tabBaseInvoices.filter((inv) => {
      const hay = invoiceHaystacks.get(inv.id) ?? '';
      return (
        matchesSearchTokens(hay, searchTokens) ||
        matchesParsedMoney(inv.remainingBani, moneyCriteria) ||
        matchesParsedMoney(inv.sumaBani, moneyCriteria)
      );
    });
  }, [tabBaseInvoices, hasSearchQuery, invoiceHaystacks, searchTokens, moneyCriteria]);

  const availableYears = useMemo(() => {
    const set = new Set<string>();
    for (const inv of statusAndSearchInvoices) {
      set.add(extractInvoiceYear(inv.issueDate));
    }
    return Array.from(set).sort(compareYearsDesc);
  }, [statusAndSearchInvoices]);

  const effectiveYearFilter =
    yearFilter === 'all' || availableYears.includes(yearFilter) ? yearFilter : 'all';

  // Step 2: Apply year filter
  const filteredInvoices = useMemo(() => {
    if (effectiveYearFilter === 'all') return statusAndSearchInvoices;
    return statusAndSearchInvoices.filter(
      (inv) => extractInvoiceYear(inv.issueDate) === effectiveYearFilter
    );
  }, [statusAndSearchInvoices, effectiveYearFilter]);

  // Year -> Month grouping (for "Pe luni" default view)
  const groupedByYear = useMemo<YearBucket[]>(() => {
    const byYear = new Map<string, InvoiceRecord[]>();
    for (const inv of filteredInvoices) {
      const y = extractInvoiceYear(inv.issueDate);
      const list = byYear.get(y);
      if (list) list.push(inv);
      else byYear.set(y, [inv]);
    }

    return Array.from(byYear.entries())
      .sort(([a], [b]) => compareYearsDesc(a, b))
      .map(([year, list]) => {
        const months = buildMonthBuckets(list);
        const subtotalBani = list.reduce(
          (acc, inv) =>
            acc + (inv.isPaid ? stringToBani(inv.sumaBani) : getInvoiceNetToPayBani(inv)),
          0n
        );
        return {
          year,
          months,
          invoiceCount: list.length,
          subtotalBani
        };
      });
  }, [filteredInvoices]);

  const showAllChurchesInPayable =
    filter === 'payable' &&
    grouping === 'churches' &&
    !hasSearchQuery &&
    effectiveYearFilter === 'all' &&
    snapshot.locations.length > 0;

  // Church -> Month grouping (for "Pe biserici" view)
  const groupedByChurch = useMemo<ChurchGroup[]>(() => {
    const groups = new Map<
      string,
      {
        key: string;
        locationName: string;
        location: ChurchLocation | undefined;
        invoices: InvoiceRecord[];
      }
    >();

    for (const inv of filteredInvoices) {
      const key = `${inv.portalAccountId}:${inv.consumptionId}`;
      const existing = groups.get(key);
      if (existing) {
        existing.invoices.push(inv);
      } else {
        groups.set(key, {
          key,
          locationName: inv.locationName,
          location: locationMap.get(key),
          invoices: [inv]
        });
      }
    }

    if (showAllChurchesInPayable) {
      for (const loc of snapshot.locations) {
        const key = `${loc.portalAccountId}:${loc.consumptionId}`;
        if (!groups.has(key)) {
          groups.set(key, {
            key,
            locationName: loc.name,
            location: loc,
            invoices: []
          });
        }
      }
    }

    return Array.from(groups.values())
      .sort((a, b) => {
        const aCid = a.location?.consumptionId ?? a.invoices[0]?.consumptionId ?? '';
        const bCid = b.location?.consumptionId ?? b.invoices[0]?.consumptionId ?? '';
        const aIdx = locationOrderIndex.has(aCid)
          ? locationOrderIndex.get(aCid)!
          : Number.MAX_SAFE_INTEGER;
        const bIdx = locationOrderIndex.has(bCid)
          ? locationOrderIndex.get(bCid)!
          : Number.MAX_SAFE_INTEGER;
        if (aIdx !== bIdx) return aIdx - bIdx;
        return a.locationName.localeCompare(b.locationName, 'ro');
      })
      .map((g) => ({
        ...g,
        monthBuckets: buildMonthBuckets(g.invoices),
        subtotalBani: g.invoices.reduce(
          (acc, inv) =>
            acc + (inv.isPaid ? stringToBani(inv.sumaBani) : getInvoiceNetToPayBani(inv)),
          0n
        )
      }));
  }, [filteredInvoices, locationMap, locationOrderIndex, showAllChurchesInPayable, snapshot.locations]);

  function reorderChurchesByIndex(fromIdx: number, toIdx: number) {
    if (!onReorderLocations) return;
    if (fromIdx === toIdx) return;
    if (fromIdx < 0 || toIdx < 0 || fromIdx >= groupedByChurch.length || toIdx >= groupedByChurch.length) {
      return;
    }
    const next = [...groupedByChurch];
    const [moved] = next.splice(fromIdx, 1);
    if (!moved) return;
    next.splice(toIdx, 0, moved);
    const orderedIds = next
      .map((g) => g.location?.consumptionId ?? g.invoices[0]?.consumptionId ?? '')
      .filter((cid) => cid.length > 0);
    if (orderedIds.length > 0) {
      onReorderLocations(orderedIds);
    }
  }

  function reorderChurchesByKeys(fromKey: string, toKey: string) {
    if (fromKey === toKey) return;
    const fromIdx = groupedByChurch.findIndex((g) => g.key === fromKey);
    const toIdx = groupedByChurch.findIndex((g) => g.key === toKey);
    reorderChurchesByIndex(fromIdx, toIdx);
  }

  const visiblePayableInvoices = useMemo(
    () => filteredInvoices.filter((i) => isEligiblePayableInvoice(i)),
    [filteredInvoices]
  );

  const visiblePayableTotalBani = useMemo(
    () => visiblePayableInvoices.reduce((acc, inv) => acc + getInvoiceNetToPayBani(inv), 0n),
    [visiblePayableInvoices]
  );

  const selectedInvoices = useMemo(
    () => payableInvoices.filter((inv) => selectedIds.has(inv.id)),
    [payableInvoices, selectedIds]
  );

  const visibleInvoiceIdSet = useMemo(
    () => new Set(filteredInvoices.map((inv) => inv.id)),
    [filteredInvoices]
  );

  const selectedInViewCount = useMemo(
    () => selectedInvoices.filter((inv) => visibleInvoiceIdSet.has(inv.id)).length,
    [selectedInvoices, visibleInvoiceIdSet]
  );

  const selectedOutOfFilterCount = selectedInvoices.length - selectedInViewCount;
  const exceedsPaymentLimit = selectedInvoices.length > MAX_PAYMENT_BATCH_SIZE;
  const exceedsHideLimit = selectedInvoices.length > MAX_HIDE_BATCH_SIZE;

  const selectedTotalBani = useMemo(
    () => selectedInvoices.reduce((acc, inv) => acc + getInvoiceNetToPayBani(inv), 0n),
    [selectedInvoices]
  );

  const selectedSameLocation = useMemo(() => {
    if (selectedInvoices.length === 0) return false;
    const first = selectedInvoices[0]!;
    return selectedInvoices.every(
      (inv) =>
        inv.portalAccountId === first.portalAccountId &&
        inv.consumptionId === first.consumptionId
    );
  }, [selectedInvoices]);

  const canAllocateSelectedBatch = Boolean(onOpenAdvanceAllocateBatch && selectedSameLocation);

  useEffect(() => {
    if (selectedInvoices.length === 0) {
      if (selectionPopoverOpen) setSelectionPopoverOpen(false);
      if (selectionMoreOpen) setSelectionMoreOpen(false);
    }
  }, [selectedInvoices.length, selectionPopoverOpen, selectionMoreOpen]);

  useEffect(() => {
    if (!selectionPopoverOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSelectionPopoverOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectionPopoverOpen]);

  useEffect(() => {
    if (!selectionMoreOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      if (
        selectionMoreWrapRef.current &&
        !selectionMoreWrapRef.current.contains(e.target as Node)
      ) {
        setSelectionMoreOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSelectionMoreOpen(false);
    };
    window.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [selectionMoreOpen]);

  const isFilteredByYear = effectiveYearFilter !== 'all';
  const hasActiveListFilter = hasSearchQuery || isFilteredByYear;
  const autoExpandAllSearchMatches =
    hasSearchQuery && filteredInvoices.length <= SEARCH_AUTO_EXPAND_ROW_BUDGET;
  const renderNow = new Date();

  const loadedLinesMap = useMemo(() => {
    const map = new Map<string, InvoiceLineItem[]>();
    for (const [id, st] of Object.entries(linesStateById)) {
      if (st.status === 'loaded') map.set(id, st.lines);
    }
    return map;
  }, [linesStateById]);

  function toggleSelect(invId: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(invId)) next.delete(invId);
      else next.add(invId);
      return next;
    });
  }

  function toggleSelectGroup(groupInvoices: InvoiceRecord[]) {
    const eligible = groupInvoices.filter(isEligiblePayableInvoice);
    if (eligible.length === 0) return;
    const allSelected = eligible.every((i) => selectedIds.has(i.id));
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const inv of eligible) {
        if (allSelected) next.delete(inv.id);
        else next.add(inv.id);
      }
      return next;
    });
  }

  function isYearExpanded(year: string, index: number): boolean {
    if (hasSearchQuery) {
      const sKey = `y:${year}`;
      return searchFoldOverrides[sKey] ?? (autoExpandAllSearchMatches || index === 0);
    }
    if (isFilteredByYear || groupedByYear.length === 1) return true;
    if (index === 0) return !collapsedLatestYear;
    return expandedPriorYears.has(year);
  }

  function toggleYearSection(year: string, index: number) {
    if (hasSearchQuery) {
      const sKey = `y:${year}`;
      const cur = searchFoldOverrides[sKey] ?? (autoExpandAllSearchMatches || index === 0);
      setSearchFoldOverrides((prev) => ({ ...prev, [sKey]: !cur }));
      return;
    }
    if (index === 0) {
      setCollapsedLatestYear((c) => !c);
      return;
    }
    setExpandedPriorYears((prev) => {
      const next = new Set(prev);
      if (next.has(year)) next.delete(year);
      else next.add(year);
      return next;
    });
  }

  function isMonthExpandedInMonthsView(
    year: string,
    yearIdx: number,
    monthKey: string,
    monthIdx: number
  ): boolean {
    const key = `m:${effectiveYearFilter}:${year}:${monthKey}`;
    if (hasSearchQuery) {
      return (
        searchFoldOverrides[key] ??
        (autoExpandAllSearchMatches || (yearIdx === 0 && monthIdx < 2))
      );
    }
    const override = monthToggleOverrides[key];
    if (override !== undefined) return override;
    // Latest year (or explicitly selected year pill) opens its 2 most recent months;
    // prior years expanded under "Toți anii" start with all months collapsed to crisp 1-row cards.
    if (yearIdx === 0) return monthIdx < 2;
    return false;
  }

  function toggleMonthInMonthsView(
    year: string,
    yearIdx: number,
    monthKey: string,
    monthIdx: number
  ) {
    const key = `m:${effectiveYearFilter}:${year}:${monthKey}`;
    const current = isMonthExpandedInMonthsView(year, yearIdx, monthKey, monthIdx);
    if (hasSearchQuery) {
      setSearchFoldOverrides((prev) => ({ ...prev, [key]: !current }));
      return;
    }
    setMonthToggleOverrides((prev) => ({ ...prev, [key]: !current }));
  }

  function isMonthExpandedInChurchView(
    churchKey: string,
    churchIdx: number,
    monthKey: string,
    monthIdx: number
  ): boolean {
    const key = `c:${effectiveYearFilter}:${churchKey}:${monthKey}`;
    if (hasSearchQuery) {
      return (
        searchFoldOverrides[key] ??
        (autoExpandAllSearchMatches || (churchIdx < 2 && monthIdx < 2))
      );
    }
    const override = monthToggleOverrides[key];
    if (override !== undefined) return override;
    return monthIdx < 2;
  }

  function toggleMonthInChurchView(
    churchKey: string,
    churchIdx: number,
    monthKey: string,
    monthIdx: number
  ) {
    const key = `c:${effectiveYearFilter}:${churchKey}:${monthKey}`;
    const current = isMonthExpandedInChurchView(churchKey, churchIdx, monthKey, monthIdx);
    if (hasSearchQuery) {
      setSearchFoldOverrides((prev) => ({ ...prev, [key]: !current }));
      return;
    }
    setMonthToggleOverrides((prev) => ({ ...prev, [key]: !current }));
  }

  function isYearFullyExpanded(yearBucket: YearBucket, yearIdx: number): boolean {
    if (!isYearExpanded(yearBucket.year, yearIdx)) return false;
    return yearBucket.months.every((month, monthIdx) =>
      isMonthExpandedInMonthsView(yearBucket.year, yearIdx, month.monthKey, monthIdx)
    );
  }

  function setYearMonthsExpanded(yearBucket: YearBucket, yearIdx: number, expand: boolean) {
    if (hasSearchQuery) {
      setSearchFoldOverrides((prev) => {
        const next = { ...prev };
        if (expand) {
          next[`y:${yearBucket.year}`] = true;
        }
        for (const month of yearBucket.months) {
          next[`m:${effectiveYearFilter}:${yearBucket.year}:${month.monthKey}`] = expand;
        }
        return next;
      });
      return;
    }

    if (expand) {
      if (yearIdx === 0) {
        setCollapsedLatestYear(false);
      } else {
        setExpandedPriorYears((prev) => {
          const next = new Set(prev);
          next.add(yearBucket.year);
          return next;
        });
      }
    }

    setMonthToggleOverrides((prev) => {
      const next = { ...prev };
      for (const month of yearBucket.months) {
        next[`m:${effectiveYearFilter}:${yearBucket.year}:${month.monthKey}`] = expand;
      }
      return next;
    });
  }

  const allVisibleMonthsExpanded =
    grouping === 'months'
      ? groupedByYear.length > 0 &&
        groupedByYear.every((yb, yIdx) => isYearFullyExpanded(yb, yIdx))
      : groupedByChurch.length > 0 &&
        groupedByChurch.every((grp, cIdx) =>
          grp.monthBuckets.every((m, mIdx) =>
            isMonthExpandedInChurchView(grp.key, cIdx, m.monthKey, mIdx)
          )
        );

  function toggleAllVisibleMonths() {
    const expand = !allVisibleMonthsExpanded;
    if (grouping === 'months') {
      if (hasSearchQuery) {
        setSearchFoldOverrides((prev) => {
          const next = { ...prev };
          for (const yb of groupedByYear) {
            if (expand) next[`y:${yb.year}`] = true;
            for (const m of yb.months) {
              next[`m:${effectiveYearFilter}:${yb.year}:${m.monthKey}`] = expand;
            }
          }
          return next;
        });
        return;
      }

      if (expand) {
        setCollapsedLatestYear(false);
        if (groupedByYear.length > 1) {
          setExpandedPriorYears((prev) => {
            const next = new Set(prev);
            for (const yb of groupedByYear.slice(1)) {
              next.add(yb.year);
            }
            return next;
          });
        }
      }

      setMonthToggleOverrides((prev) => {
        const next = { ...prev };
        for (const yb of groupedByYear) {
          for (const m of yb.months) {
            next[`m:${effectiveYearFilter}:${yb.year}:${m.monthKey}`] = expand;
          }
        }
        return next;
      });
      return;
    }

    // Grouping: 'churches'
    const applyFn = hasSearchQuery ? setSearchFoldOverrides : setMonthToggleOverrides;
    applyFn((prev) => {
      const next = { ...prev };
      for (const grp of groupedByChurch) {
        for (const m of grp.monthBuckets) {
          next[`c:${effectiveYearFilter}:${grp.key}:${m.monthKey}`] = expand;
        }
      }
      return next;
    });
  }

  async function fetchInvoiceLines(inv: InvoiceRecord) {
    const nextSeq = (linesReqSeqRef.current.get(inv.id) ?? 0) + 1;
    linesReqSeqRef.current.set(inv.id, nextSeq);
    setLinesStateById((prev) => ({
      ...prev,
      [inv.id]: { status: 'loading' }
    }));
    try {
      const lines = await onLoadInvoiceLines(inv);
      if (linesReqSeqRef.current.get(inv.id) !== nextSeq) return;
      setLinesStateById((prev) => ({
        ...prev,
        [inv.id]: { status: 'loaded', lines }
      }));
    } catch {
      if (linesReqSeqRef.current.get(inv.id) !== nextSeq) return;
      setLinesStateById((prev) => ({
        ...prev,
        [inv.id]: {
          status: 'error',
          errorRo: 'Nu am putut încărca detaliile de pe portal.'
        }
      }));
    }
  }

  async function toggleExpandLines(inv: InvoiceRecord) {
    if (expandedInvoiceId === inv.id) {
      setExpandedInvoiceId(null);
      return;
    }
    setExpandedInvoiceId(inv.id);
    const current = linesStateById[inv.id];
    if (current?.status === 'loaded' || current?.status === 'loading') return;
    await fetchInvoiceLines(inv);
  }

  function renderInvoiceRow(inv: InvoiceRecord, showChurchPill: boolean) {
    const canSelect = isEligiblePayableInvoice(inv);
    const isHideLocked = Boolean(
      inv.activeTransferStatus && HIDE_BLOCKING_STATUSES.has(inv.activeTransferStatus)
    );
    const isSelected = selectedIds.has(inv.id);
    const isPaidRow =
      inv.isPaid || inv.classification === 'PAID' || inv.activeTransferStatus === 'COMPLETED';
    const isPartialRow = !isPaidRow && inv.classification === 'PARTIAL_PAID';
    const advanceCovered = getInvoiceAdvanceCoveredBani(inv);
    const isFullAdvance = isInvoiceFullyCoveredByAdvance(inv);
    const isPartialAdvance = isInvoicePartiallyCoveredByAdvance(inv);
    const hasAdvanceConflict = Boolean(
      inv.advanceOverAllocated ||
        inv.advancePortalPaidConflict ||
        inv.advanceDoubleCountingConflict ||
        inv.advancePortalUploadState === 'pending_uncertain'
    );
    const netToPayBani = getInvoiceNetToPayBani(inv);
    const badge = getInvoiceClassificationMeta(inv.classification);
    const displayAmountBani = isPaidRow
      ? inv.sumaBani
      : advanceCovered > 0n
        ? netToPayBani.toString(10)
        : inv.remainingBani;
    const isNegative = stringToBani(displayAmountBani) < 0n;
    const isExpanded = expandedInvoiceId === inv.id;
    const linesState = linesStateById[inv.id];
    const cachedLines = linesState?.status === 'loaded' ? linesState.lines : undefined;
    const drawerId = `drawer-${inv.id}`;
    const loc = locationMap.get(`${inv.portalAccountId}:${inv.consumptionId}`);
    const portalAccount = accountById.get(inv.portalAccountId) ?? null;
    const ruleMeta = loc && loc.rule !== 'BANK_TRANSFER' ? getLocationRuleMeta(loc.rule) : null;
    const isPersonalLocation =
      loc?.rule === 'PERSONAL_NO_CASHIER' || portalAccount?.kind === 'personal';
    const dueBadge =
      shouldShowDueDateBadge(inv) && inv.dueDate
        ? getRelativeDueDateBadge(inv.dueDate, renderNow)
        : null;
    const consumptionAnomaly =
      isExpanded && cachedLines && cachedLines.length > 0
        ? analyzeConsumptionAnomaly({
            currentInvoice: inv,
            currentLines: cachedLines,
            historicalInvoices: snapshot.invoices,
            historicalLinesByInvoiceId: loadedLinesMap
          })
        : null;

    const firstQtyLine = cachedLines?.find((l) => Boolean(l.quantity?.trim()));
    const summaryConsum = firstQtyLine
      ? `${firstQtyLine.quantity}${firstQtyLine.unit ? ` ${firstQtyLine.unit}` : ''}`
      : '—';
    const firstPeriodLine = cachedLines?.find((l) => Boolean(l.period?.trim()));
    const summaryPeriod =
      firstPeriodLine?.period?.trim() || formatMonthLabel(extractInvoiceMonthKey(inv.issueDate));

    return (
      <div
        key={inv.id}
        ref={(el) => {
          if (el) rowElementsRef.current.set(inv.id, el);
          else rowElementsRef.current.delete(inv.id);
        }}
      >
        <div
          className={`invoice-row ${inv.isHidden ? 'is-hidden-row' : ''} ${
            isSelected ? 'selected' : ''
          } ${highlightedInvoiceId === inv.id ? 'is-highlighted' : ''} ${
            !canSelect ? 'muted' : ''
          }`}
        >
          {/* Checkbox (omitted on hidden rows) */}
          {!inv.isHidden ? (
            <div>
              {canSelect ? (
                <input
                  type="checkbox"
                  className="checkbox"
                  checked={isSelected}
                  onChange={() => toggleSelect(inv.id)}
                  aria-label={`Selectează factura ${inv.invoiceNumber}`}
                />
              ) : null}
            </div>
          ) : null}

          {/* Primary title (Church in Pe luni, Provider in Pe biserici) + secondary metadata */}
          <button
            type="button"
            className="invoice-row-toggle"
            aria-expanded={isExpanded}
            aria-controls={drawerId}
            onClick={() => void toggleExpandLines(inv)}
          >
            <div className="invoice-title-line">
              {isExpanded ? (
                <ChevronDown
                  size={13}
                  color="var(--text-tertiary)"
                  style={{ flexShrink: 0, marginTop: 3 }}
                />
              ) : (
                <ChevronRight
                  size={13}
                  color="var(--text-tertiary)"
                  style={{ flexShrink: 0, marginTop: 3 }}
                />
              )}
              <span
                className="invoice-primary-title"
                title={showChurchPill ? inv.locationName : inv.providerName}
              >
                {showChurchPill ? inv.locationName : inv.providerName}
              </span>
            </div>
            <div className="invoice-meta invoice-meta-indented">
              {showChurchPill ? (
                <>
                  <span className="invoice-secondary-provider" title={inv.providerName}>
                    {inv.providerName}
                  </span>
                  <span aria-hidden="true" style={{ color: 'var(--text-tertiary)' }}>
                    ·
                  </span>
                </>
              ) : null}
              <span className="num" style={{ whiteSpace: 'nowrap' }}>
                Nr. {inv.invoiceNumber}
              </span>
              {showChurchPill && ruleMeta ? (
                <span className={`pill pill-${ruleMeta.tone}`} style={{ padding: '1px 6px' }}>
                  {ruleMeta.shortLabel}
                </span>
              ) : null}
              {inv.sharedSiblingLocations.length > 0 ? (
                <span className="pill pill-amber" style={{ padding: '1px 6px' }}>
                  Comună pe mai multe locații
                </span>
              ) : null}
              {inv.isHidden && inv.hiddenReason?.trim() ? (
                <span className="pill pill-neutral" style={{ padding: '1px 6px' }}>
                  {inv.hiddenReason.trim()}
                </span>
              ) : null}
            </div>
            {inv.blockingReason ? (
              <div className="invoice-blocking-reason">{inv.blockingReason}</div>
            ) : null}
          </button>

          {/* Dates */}
          <div className="invoice-dates">
            <div className="num">Emisă: {formatRoDate(inv.issueDate)}</div>
            <div className="num invoice-date-sub">Scadentă: {formatRoDate(inv.dueDate)}</div>
            {dueBadge ? (
              <div style={{ marginTop: 3 }}>
                <span className={`pill pill-${dueBadge.tone} due-relative-pill`}>
                  {dueBadge.label}
                </span>
              </div>
            ) : null}
          </div>

          {/* Amount */}
          <div className={`invoice-amount num ${isNegative ? 'credit' : ''}`}>
            <div>{formatRon(displayAmountBani)}</div>
            {isFullAdvance ? (
              <div className="invoice-amount-sub num" style={{ color: 'var(--accent)' }}>
                din avans ({formatRon(advanceCovered)})
              </div>
            ) : isPartialAdvance ? (
              <div className="invoice-amount-sub num" style={{ color: 'var(--accent)' }}>
                din {formatRon(inv.remainingBani)} · {formatRon(advanceCovered)} avans
              </div>
            ) : isPartialRow ? (
              <div className="invoice-amount-sub num">din {formatRon(inv.sumaBani)}</div>
            ) : null}
          </div>

          {/* Status Pill */}
          <div>
            {hasAdvanceConflict ? (
              <span className="pill pill-amber">Verifică avans</span>
            ) : inv.isPaid ||
              inv.classification === 'PAID' ||
              inv.activeTransferStatus === 'COMPLETED' ? (
              <span className="pill pill-green">Achitată</span>
            ) : isFullAdvance ? (
              <div className="col" style={{ gap: 0, alignItems: 'flex-start' }}>
                <span className="pill pill-blue">Acoperită din avans</span>
                {!inv.advancePortalVerifiedAt ? (
                  <span className="advance-portal-subline">Neîncărcată pe portal</span>
                ) : null}
              </div>
            ) : inv.activeTransferStatus ? (
              (() => {
                const pill = getActiveTransferPill(inv.activeTransferStatus);
                return <span className={`pill pill-${pill.tone}`}>{pill.label}</span>;
              })()
            ) : (
              <span className={`pill pill-${badge.tone}`}>{badge.label}</span>
            )}
          </div>

          {/* Row action menu + quick hide/unhide */}
          <div className="invoice-row-actions" onClick={(e) => e.stopPropagation()}>
            {filter === 'advance' && onOpenAdvanceUploadProof && !isPaidRow ? (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                style={{ whiteSpace: 'nowrap' }}
                title="Opțional: încarcă dovada avansului pe muntenia.e-utilitati.ro"
                onClick={() => onOpenAdvanceUploadProof(inv)}
              >
                <FileUp size={13} />
                Încarcă dovada
              </button>
            ) : null}
            {inv.isHidden && onSetInvoiceHidden ? (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                style={{ whiteSpace: 'nowrap' }}
                title="Afișează factura din nou în liste și totaluri"
                onClick={() => void onSetInvoiceHidden(inv.id, false)}
              >
                <Eye size={13} />
                Afișează
              </button>
            ) : !inv.isHidden && !isHideLocked && onSetInvoiceHidden ? (
              <button
                type="button"
                className="icon-btn icon-btn-subtle"
                aria-label={`Ascunde factura ${inv.invoiceNumber}`}
                title="Ascunde factura"
                onClick={() => {
                  setSelectedIds((prev) => {
                    if (!prev.has(inv.id)) return prev;
                    const next = new Set(prev);
                    next.delete(inv.id);
                    return next;
                  });
                  void onSetInvoiceHidden(inv.id, true, '');
                }}
              >
                <EyeOff size={15} />
              </button>
            ) : null}

            <div className="menu-wrap">
              <button
                type="button"
                className={`icon-btn ${openMenu?.invoice.id === inv.id ? 'is-menu-open' : ''}`}
                aria-label="Acțiuni factură"
                aria-haspopup="menu"
                aria-expanded={openMenu?.invoice.id === inv.id}
                onClick={(e) => {
                  e.stopPropagation();
                  const triggerEl = e.currentTarget;
                  const rect = triggerEl.getBoundingClientRect();
                  setOpenMenuMore(false);
                  setOpenMenu((cur) => {
                    if (cur?.invoice.id === inv.id) return null;
                    const reqEligibility = evaluateCashierRequestEligibility(
                      inv,
                      loc,
                      portalAccount,
                      transfers
                    );
                    const canAllocateAdvance = Boolean(
                      onOpenAdvanceAllocate &&
                        !inv.isHidden &&
                        !isPaidRow &&
                        !isActiveLockedTransfer(inv) &&
                        loc?.rule !== 'SKIP_EXTERNAL_FUND' &&
                        inv.classification !== 'CREDIT_OR_ZERO' &&
                        inv.classification !== 'OFFSETTING_PAIR'
                    );
                    const alreadyActiveSource = Boolean(
                      snapshot.advanceSources?.some(
                        (s) => s.status === 'active' && s.sourceInvoiceRecordId === inv.id
                      )
                    );
                    const canUseAsAdvanceSource = Boolean(
                      onOpenAdvanceCreateSource &&
                        !inv.isHidden &&
                        (isPaidRow ||
                          inv.activeTransferStatus === 'PORTAL_UPLOADED' ||
                          inv.activeTransferStatus === 'CASHIER_NOTIFIED') &&
                        stringToBani(inv.sumaBani) > 0n &&
                        !alreadyActiveSource
                    );
                    return {
                      invoice: inv,
                      anchorRect: rect,
                      triggerEl,
                      canSelect,
                      canRequestCashier: Boolean(
                        onRequestCashierAmount && !isPersonalLocation && reqEligibility.eligible
                      ),
                      isHideLocked,
                      isPersonalLocation,
                      canAllocateAdvance,
                      canUseAsAdvanceSource
                    };
                  });
                }}
              >
                <MoreHorizontal size={16} />
              </button>
            </div>
          </div>
        </div>

        {/* Expandable invoice detail drawer */}
        {isExpanded ? (
          <div id={drawerId} className="invoice-drawer">
            {/* Full untruncated church + provider names */}
            <div className="invoice-drawer-identity">
              <div className="invoice-drawer-identity-church">{inv.locationName}</div>
              <div className="invoice-drawer-identity-provider">
                {inv.providerName} · <span className="num">Nr. {inv.invoiceNumber}</span>
              </div>
            </div>

            {/* Advance allocation summary strip (when allocated or has conflict) */}
            {advanceCovered > 0n || hasAdvanceConflict ? (
              <div className="advance-drawer-strip">
                <div className="row" style={{ gap: 8, minWidth: 0, flexWrap: 'wrap' }}>
                  <Wallet size={14} color="var(--accent)" style={{ flexShrink: 0 }} />
                  <span style={{ fontSize: 12.5 }}>
                    Acoperit din avans:{' '}
                    <strong className="num" style={{ color: 'var(--accent)' }}>
                      {formatRon(advanceCovered)}
                    </strong>
                    {inv.advanceDoubleCountingConflict
                      ? ' · Atenție: consum înregistrat de două ori în avans — verifică fișa avansului.'
                      : inv.advancePortalUploadState === 'pending_uncertain'
                        ? ' · Atenție: încărcarea dovezii pe portal a rămas neconfirmată — verifică pe portal.'
                        : inv.advanceOverAllocated
                          ? ' · Atenție: depășește restul raportat de portal!'
                          : inv.advancePortalPaidConflict
                            ? ' · Atenție: portalul arată factura ca achitată — verifică alocarea.'
                            : netToPayBani > 0n
                              ? ` · Rest de plată: ${formatRon(netToPayBani)}`
                              : ' · Acoperită integral'}
                  </span>
                </div>
                <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                  {inv.advancePortalUploadState === 'pending_uncertain' &&
                  onVerifyAdvancePortalProof ? (
                    <button
                      type="button"
                      className="btn btn-amber btn-sm"
                      title="Verifică doar pe portal dacă dovada a ajuns, fără plată nouă"
                      onClick={() => void onVerifyAdvancePortalProof(inv)}
                    >
                      <RefreshCw size={13} />
                      Verifică pe portal
                    </button>
                  ) : null}
                  {isFullAdvance &&
                  !isPaidRow &&
                  !inv.activeTransferId &&
                  onOpenAdvanceUploadProof ? (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={() => onOpenAdvanceUploadProof(inv)}
                    >
                      <FileUp size={13} />
                      Încarcă dovada avansului pe portal
                    </button>
                  ) : null}
                  {onOpenAdvanceAllocate && !isPaidRow ? (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => onOpenAdvanceAllocate(inv)}
                    >
                      Gestionează avans
                    </button>
                  ) : null}
                </div>
              </div>
            ) : null}

            {/* Primary human-first summary strip */}
            <div className="invoice-drawer-primary">
              <div className="invoice-drawer-meta-item">
                <span className="invoice-drawer-meta-label">Consum</span>
                <span className="invoice-drawer-meta-value num" style={{ fontWeight: 600 }}>
                  {summaryConsum}
                </span>
              </div>
              <div className="invoice-drawer-meta-item">
                <span className="invoice-drawer-meta-label">Perioadă</span>
                <span className="invoice-drawer-meta-value" style={{ fontWeight: 600 }}>
                  {summaryPeriod}
                </span>
              </div>
              <div className="invoice-drawer-meta-item">
                <span className="invoice-drawer-meta-label">Sumă</span>
                <span className="invoice-drawer-meta-value num" style={{ fontWeight: 600 }}>
                  {formatRon(inv.sumaBani)}
                </span>
              </div>
              <div className="invoice-drawer-meta-item">
                <span className="invoice-drawer-meta-label">Scadență</span>
                <span className="invoice-drawer-meta-value num" style={{ fontWeight: 600 }}>
                  {formatRoDate(inv.dueDate)}
                </span>
              </div>
            </div>

            {/* Line items / consumption details (strict loading / error / empty distinction) */}
            {linesState?.status === 'loading' ? (
              <span style={{ color: 'var(--text-secondary)' }}>
                Se încarcă detaliile de consum…
              </span>
            ) : linesState?.status === 'error' ? (
              <div className="invoice-drawer-error" role="alert">
                <div className="row" style={{ gap: 8 }}>
                  <AlertTriangle size={15} color="var(--amber)" style={{ flexShrink: 0 }} />
                  <span>Nu am putut încărca detaliile</span>
                </div>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => void fetchInvoiceLines(inv)}
                >
                  <RefreshCw size={13} />
                  Reîncearcă
                </button>
              </div>
            ) : cachedLines && cachedLines.length > 0 ? (
              (() => {
                const hasQty = cachedLines.some((l) => Boolean(l.quantity?.trim()));
                const hasPrice = cachedLines.some((l) => Boolean(l.unitPrice?.trim()));
                const hasVat = cachedLines.some((l) => Boolean(l.vat?.trim()));
                const hasTotal = cachedLines.some((l) => Boolean(l.total?.trim()));
                const hasEstimated = cachedLines.some((l) => Boolean(l.totalEstimated));
                const hasAnyNumeric = hasQty || hasPrice || hasTotal;

                return (
                  <div className="col" style={{ gap: 8 }}>
                    <table className="invoice-lines-table">
                      <thead>
                        <tr>
                          <th>Poziție / Serviciu</th>
                          {hasQty ? <th className="is-num">Cantitate</th> : null}
                          {hasPrice ? <th className="is-num">Preț unitar</th> : null}
                          {hasVat ? <th className="is-num">TVA</th> : null}
                          {hasTotal ? <th className="is-num">Valoare</th> : null}
                        </tr>
                      </thead>
                      <tbody>
                        {cachedLines.map((line, i) => {
                          const vatNote = formatVatIncludedNote(line.vatIncluded);
                          return (
                            <tr key={i}>
                              <td>
                                <div>{line.description || 'Poziție factură'}</div>
                                {line.details || line.period ? (
                                  <div className="invoice-line-sub">
                                    {[line.details, line.period].filter(Boolean).join(' · ')}
                                  </div>
                                ) : null}
                              </td>
                              {hasQty ? (
                                <td className="is-num num">
                                  {line.quantity
                                    ? `${line.quantity}${line.unit ? ` ${line.unit}` : ''}`
                                    : '—'}
                                </td>
                              ) : null}
                              {hasPrice ? (
                                <td className="is-num num">{line.unitPrice || '—'}</td>
                              ) : null}
                              {hasVat ? <td className="is-num num">{line.vat || '—'}</td> : null}
                              {hasTotal ? (
                                <td className="is-num num" style={{ fontWeight: 600 }}>
                                  <div>
                                    {line.total || '—'}
                                    {line.totalEstimated ? (
                                      <span
                                        className="invoice-line-est"
                                        title="Valoare estimată din cantitate × preț unitar"
                                      >
                                        (est.)
                                      </span>
                                    ) : null}
                                  </div>
                                  {vatNote ? (
                                    <div className="invoice-vat-note">{vatNote}</div>
                                  ) : null}
                                </td>
                              ) : null}
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>

                    {hasEstimated ? (
                      <div style={{ fontSize: 11.5, color: 'var(--text-tertiary)' }}>
                        (est.) Valoarea liniei a fost calculată estimativ din cantitate × preț
                        unitar, deoarece portalul nu a furnizat totalul separat.
                      </div>
                    ) : null}

                    {!hasAnyNumeric ? (
                      <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>
                        Portalul e-utilitati a furnizat doar denumirile pozițiilor pentru această
                        factură (total factură:{' '}
                        <strong className="num" style={{ color: 'var(--text-secondary)' }}>
                          {formatRon(inv.sumaBani)}
                        </strong>
                        ).
                      </div>
                    ) : null}
                  </div>
                );
              })()
            ) : (
              <span style={{ color: 'var(--text-secondary)' }}>
                Nu sunt detalii disponibile pe portal
              </span>
            )}

            {/* Deterministic unusual consumption / tariff hint */}
            {consumptionAnomaly ? (
              <div
                className={`callout ${
                  consumptionAnomaly.kind === 'consumption_drop' ? 'callout-blue' : 'callout-amber'
                } consumption-hint-callout`}
              >
                <AlertTriangle
                  size={15}
                  color={
                    consumptionAnomaly.kind === 'consumption_drop'
                      ? 'var(--accent)'
                      : 'var(--amber)'
                  }
                  style={{ flexShrink: 0, marginTop: 1 }}
                />
                <div className="callout-body">
                  <div className="callout-title" style={{ fontSize: 12.5 }}>
                    {consumptionAnomaly.kind === 'price_increase_stable_consumption'
                      ? 'Observație tarif'
                      : 'Observație consum'}
                  </div>
                  <div className="callout-text" style={{ fontSize: 12 }}>
                    {consumptionAnomaly.messageRo}
                  </div>
                </div>
              </div>
            ) : null}

            {/* Folded technical details disclosure */}
            {inv.cif ||
            inv.destinationIban ||
            inv.referintaConferinta ||
            inv.sharedSiblingLocations.length > 0 ||
            inv.opNumber ||
            inv.opDate ? (
              <details className="tech-disclosure invoice-tech-disclosure">
                <summary>
                  <span>Date tehnice</span>
                  <ChevronDown size={13} color="var(--text-tertiary)" />
                </summary>
                <div className="invoice-drawer-meta">
                  {inv.cif ? (
                    <div className="invoice-drawer-meta-item">
                      <span className="invoice-drawer-meta-label">CIF furnizor</span>
                      <span className="invoice-drawer-meta-value num selectable">{inv.cif}</span>
                    </div>
                  ) : null}
                  {inv.destinationIban ? (
                    <div className="invoice-drawer-meta-item">
                      <span className="invoice-drawer-meta-label">IBAN Conferință</span>
                      <span className="invoice-drawer-meta-value mono selectable">
                        {formatIban(inv.destinationIban)}
                      </span>
                    </div>
                  ) : null}
                  {inv.referintaConferinta ? (
                    <div className="invoice-drawer-meta-item">
                      <span className="invoice-drawer-meta-label">Referință plată</span>
                      <span className="invoice-drawer-meta-value mono selectable">
                        {inv.referintaConferinta}
                      </span>
                    </div>
                  ) : null}
                  {inv.sharedSiblingLocations.length > 0 ? (
                    <div className="invoice-drawer-meta-item">
                      <span className="invoice-drawer-meta-label">Comună cu</span>
                      <span className="invoice-drawer-meta-value">
                        {inv.sharedSiblingLocations
                          .map(
                            (cid) => locationMap.get(`${inv.portalAccountId}:${cid}`)?.name ?? cid
                          )
                          .join(', ')}
                      </span>
                    </div>
                  ) : null}
                  {inv.opNumber || inv.opDate ? (
                    <div className="invoice-drawer-meta-item">
                      <span className="invoice-drawer-meta-label">OP portal</span>
                      <span className="invoice-drawer-meta-value num">
                        {[inv.opNumber, inv.opDate ? formatRoDate(inv.opDate) : null]
                          .filter(Boolean)
                          .join(' · ')}
                      </span>
                    </div>
                  ) : null}
                </div>
              </details>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div
      className="screen-scroll"
      onClick={() => {
        if (openMenu) {
          setOpenMenu(null);
          setOpenMenuMore(false);
        }
        if (openChurchMenu) setOpenChurchMenu(null);
      }}
    >
      <div className="screen-container">
        {/* Top Notifications: urgent bank alerts always visible; secondary alerts grouped compactly */}
        {(() => {
          const urgentBankItems = snapshot.attentionItems.filter(
            (item) => item.status === 'UNKNOWN_PENDING_RECONCILE'
          );
          const nonUrgentReconcileItems = snapshot.attentionItems.filter(
            (item) => item.status !== 'UNKNOWN_PENDING_RECONCILE'
          );

          const secondaryAlerts: Array<{
            key: string;
            chip: string;
            content: React.ReactNode;
          }> = [];

          if ((snapshot.placeholderAccountsCount ?? 0) > 0) {
            secondaryAlerts.push({
              key: 'placeholder-reconnect',
              chip: 'Reconectare cont',
              content: (
                <div className="callout callout-amber">
                  <KeyRound size={18} color="var(--amber)" style={{ marginTop: 2, flexShrink: 0 }} />
                  <div className="callout-body">
                    <div className="callout-title">
                      Cont importat din backup — reconectare necesară
                    </div>
                    <div className="callout-text">
                      Reconectează contul de pe muntenia.e-utilitati.ro din Setări înainte de
                      sincronizare. Toate bisericile, facturile și dovezile restaurate rămân legate
                      și intacte.
                    </div>
                    <div style={{ marginTop: 8 }}>
                      <button
                        type="button"
                        className="btn btn-amber btn-sm"
                        onClick={onGoToSettings}
                      >
                        Reconectează în Setări
                      </button>
                    </div>
                  </div>
                </div>
              )
            });
          }

          if (snapshot.postRestoreSyncRequired) {
            secondaryAlerts.push({
              key: 'post-restore-sync',
              chip: 'Sincronizare backup',
              content: (
                <div className="callout callout-amber">
                  <AlertTriangle
                    size={18}
                    color="var(--amber)"
                    style={{ marginTop: 2, flexShrink: 0 }}
                  />
                  <div className="callout-body">
                    <div className="callout-title">
                      Sincronizare necesară după restaurarea backup-ului
                    </div>
                    <div className="callout-text">
                      {snapshot.postRestoreSyncReasonRo ||
                        'Pentru a preveni plățile duble după restaurare, inițierea plăților noi este oprită temporar până actualizăm starea facturilor de pe portalul e-utilitati.'}
                    </div>
                    <div style={{ marginTop: 8 }}>
                      <button
                        type="button"
                        className="btn btn-amber btn-sm"
                        disabled={syncing}
                        onClick={() => void onSync()}
                      >
                        <RefreshCw size={13} className={syncing ? 'spin' : undefined} />
                        {syncing ? 'Se actualizează…' : 'Actualizează facturile'}
                      </button>
                    </div>
                  </div>
                </div>
              )
            });
          }

          if (snapshot.needsKeychainReauth) {
            secondaryAlerts.push({
              key: 'keychain-reauth',
              chip: 'Reconfirmare parole',
              content: (
                <div className="callout callout-amber">
                  <KeyRound size={18} color="var(--amber)" style={{ marginTop: 2, flexShrink: 0 }} />
                  <div className="callout-body">
                    <div className="callout-title">
                      Reconfirmare necesară după actualizarea aplicației
                    </div>
                    <div className="callout-text">
                      Toate bisericile, casierii și istoricul plăților sunt în siguranță. Introdu
                      din nou parola e-utilitati și codul George în Setări pentru a continua.
                    </div>
                    <div style={{ marginTop: 8 }}>
                      <button
                        type="button"
                        className="btn btn-amber btn-sm"
                        onClick={onGoToSettings}
                      >
                        Deschide Setări
                      </button>
                    </div>
                  </div>
                </div>
              )
            });
          }

          for (const item of nonUrgentReconcileItems) {
            const chipLabel =
              item.status === 'PARTIAL_FAILED_WHATSAPP'
                ? 'De trimis la casier'
                : item.status === 'PARTIAL_FAILED_PORTAL'
                  ? 'Încărcare portal'
                  : item.status === 'PARTIAL_FAILED_PDF'
                    ? 'Dovadă PDF'
                    : 'De reluat';
            secondaryAlerts.push({
              key: `reconcile-${item.transferId}`,
              chip: chipLabel,
              content: (
                <ReconcileBanner
                  items={[item]}
                  busyTransferId={busyTransferId}
                  onAutoReconcile={onAutoReconcile}
                  onResumePartial={onResumePartial}
                  onManualResolve={onManualResolve}
                  onPickProofFile={onPickProofFile}
                  isDemoMode={isDemoMode}
                />
              )
            });
          }

          if (urgentBankItems.length === 0 && secondaryAlerts.length === 0) {
            return null;
          }

          const shouldCollapseSecondary =
            secondaryAlerts.length >= 2 ||
            (urgentBankItems.length > 0 && secondaryAlerts.length >= 1);

          return (
            <div className="top-alerts-stack">
              {urgentBankItems.length > 0 ? (
                <ReconcileBanner
                  items={urgentBankItems}
                  busyTransferId={busyTransferId}
                  onAutoReconcile={onAutoReconcile}
                  onResumePartial={onResumePartial}
                  onManualResolve={onManualResolve}
                  onPickProofFile={onPickProofFile}
                  isDemoMode={isDemoMode}
                />
              ) : null}

              {secondaryAlerts.length > 0 ? (
                shouldCollapseSecondary ? (
                  <div className="top-alerts-group">
                    <button
                      type="button"
                      className="top-alerts-summary"
                      aria-expanded={secondaryAlertsExpanded}
                      onClick={() => setSecondaryAlertsExpanded((prev) => !prev)}
                    >
                      <span className="top-alerts-summary-left">
                        <AlertTriangle size={15} color="var(--amber)" style={{ flexShrink: 0 }} />
                        <strong>
                          Alte atenționări (<span className="num">{secondaryAlerts.length}</span>)
                        </strong>
                        <span className="top-alerts-chips">
                          {secondaryAlerts.map((a) => (
                            <span key={a.key} className="pill pill-amber">
                              {a.chip}
                            </span>
                          ))}
                        </span>
                      </span>
                      <span className="row" style={{ gap: 4, fontWeight: 600, color: 'var(--amber)' }}>
                        <span>{secondaryAlertsExpanded ? 'Ascunde' : 'Arată'}</span>
                        {secondaryAlertsExpanded ? (
                          <ChevronDown size={14} />
                        ) : (
                          <ChevronRight size={14} />
                        )}
                      </span>
                    </button>
                    {secondaryAlertsExpanded ? (
                      <div className="top-alerts-body">
                        {secondaryAlerts.map((a) => (
                          <React.Fragment key={a.key}>{a.content}</React.Fragment>
                        ))}
                      </div>
                    ) : null}
                  </div>
                ) : (
                  secondaryAlerts.map((a) => (
                    <React.Fragment key={a.key}>{a.content}</React.Fragment>
                  ))
                )
              ) : null}
            </div>
          );
        })()}

        {/* Hero Header */}
        <div className="page-header">
          <div>
            <h1 className="page-title">Facturi</h1>
            <div className="hero-metric">
              <span className="hero-amount num">{formatRon(snapshot.totalPayableBani)}</span>
              <span className="hero-caption">
                de plată · <span className="num">{payableInvoices.length}</span>{' '}
                {payableInvoices.length === 1 ? 'factură' : 'facturi'}
              </span>
              {hasActiveListFilter && filter === 'payable' ? (
                <span className="pill pill-blue num" style={{ fontSize: 12, padding: '2px 9px' }}>
                  În filtru: {formatRon(visiblePayableTotalBani)} ({visiblePayableInvoices.length})
                </span>
              ) : null}
            </div>
            <div className="page-subtitle">
              <span>
                Actualizat ANAF: <strong>{formatRoDateTime(snapshot.lastAnafSyncAt)}</strong>
              </span>
              {snapshot.lastLocalSyncAt ? (
                <>
                  <span aria-hidden="true" style={{ color: 'var(--text-tertiary)' }}>
                    ·
                  </span>
                  <span>
                    Actualizat portal:{' '}
                    <strong>{formatRoDateTime(snapshot.lastLocalSyncAt)}</strong>
                  </span>
                </>
              ) : null}
              {!snapshot.allBalancesReconciled ? (
                <span className="pill pill-amber">
                  <AlertTriangle size={12} /> Sold parțial neverificat
                </span>
              ) : null}
              {syncing && syncProgress ? (
                <span className="pill pill-blue">{syncProgress.messageRo}</span>
              ) : null}
            </div>
          </div>

          <div className="row" style={{ gap: 8 }}>
            <button
              type="button"
              className="btn btn-primary"
              disabled={syncing}
              onClick={() => void onSync()}
            >
              <RefreshCw size={15} className={syncing ? 'spin' : undefined} />
              {syncing ? 'Se actualizează…' : 'Actualizează facturi'}
            </button>
          </div>
        </div>

        {/* Permanent Top Advance Balance Strip */}
        <AdvanceSummaryStrip
          items={advanceStripItems}
          onOpenSource={(target) => onOpenAdvanceManageLocation?.(target)}
        />

        {/* Calm 2-tier Toolbar: Status + Search, then Year Pills + Grouping Switch */}
        <div className="col" style={{ gap: 10 }}>
          <div className="row-between" style={{ flexWrap: 'wrap', gap: 10 }}>
            <div className="segmented" role="tablist" aria-label="Filtrare facturi">
              <button
                type="button"
                role="tab"
                aria-selected={filter === 'payable'}
                className={`segmented-btn ${filter === 'payable' ? 'active' : ''}`}
                onClick={() => {
                  setMonthRowLimits({});
                  setFilter('payable');
                }}
              >
                De plată ({payableInvoices.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={filter === 'attention'}
                className={`segmented-btn ${filter === 'attention' ? 'active' : ''}`}
                onClick={() => {
                  setMonthRowLimits({});
                  setFilter('attention');
                }}
              >
                De rezolvat ({attentionOnlyCount})
              </button>
              {pendingPortalProofInvoices.length > 0 || filter === 'advance' ? (
                <button
                  type="button"
                  role="tab"
                  aria-selected={filter === 'advance'}
                  className={`segmented-btn ${filter === 'advance' ? 'active' : ''}`}
                  onClick={() => {
                    setMonthRowLimits({});
                    setFilter('advance');
                  }}
                >
                  Din avans ({pendingPortalProofInvoices.length})
                </button>
              ) : null}
              <button
                type="button"
                role="tab"
                aria-selected={filter === 'all'}
                className={`segmented-btn ${filter === 'all' ? 'active' : ''}`}
                onClick={() => {
                  setMonthRowLimits({});
                  setFilter('all');
                }}
              >
                Toate ({visibleAllCount})
              </button>
              {hiddenCount > 0 || filter === 'hidden' ? (
                <button
                  type="button"
                  role="tab"
                  aria-selected={filter === 'hidden'}
                  className={`segmented-btn ${filter === 'hidden' ? 'active' : ''}`}
                  onClick={() => {
                    setMonthRowLimits({});
                    setFilter('hidden');
                  }}
                >
                  Ascunse ({hiddenCount})
                </button>
              ) : null}
            </div>

            <div style={{ position: 'relative', width: 286, maxWidth: '100%' }}>
              <Search
                size={14}
                style={{
                  position: 'absolute',
                  left: 11,
                  top: '50%',
                  transform: 'translateY(-50%)',
                  color: 'var(--text-tertiary)',
                  pointerEvents: 'none'
                }}
              />
              <input
                type="search"
                className="input"
                style={{ paddingLeft: 32, height: 33, fontSize: 13 }}
                placeholder="Caută biserică, furnizor, nr., sumă…"
                value={search}
                onChange={(e) => {
                  setSearchFoldOverrides({});
                  setMonthRowLimits({});
                  setSearch(e.target.value);
                }}
              />
            </div>
          </div>

          {statusAndSearchInvoices.length > 0 || showAllChurchesInPayable ? (
            <div className="row-between" style={{ flexWrap: 'wrap', gap: 10 }}>
              {/* Year pills (shown when spanning 2+ years) */}
              {availableYears.length >= 2 ? (
                <div className="year-pills" role="group" aria-label="Filtrare după an">
                  <button
                    type="button"
                    className={`year-pill-btn ${effectiveYearFilter === 'all' ? 'active' : ''}`}
                    onClick={() => {
                      setMonthRowLimits({});
                      setYearFilter('all');
                    }}
                  >
                    Toți anii
                  </button>
                  {availableYears.map((yr) => (
                    <button
                      key={yr}
                      type="button"
                      className={`year-pill-btn num ${effectiveYearFilter === yr ? 'active' : ''}`}
                      onClick={() => {
                        setMonthRowLimits({});
                        setYearFilter(yr);
                      }}
                    >
                      {yr}
                    </button>
                  ))}
                </div>
              ) : (
                <div />
              )}

              {/* Expand/Collapse all + Grouping switch */}
              <div className="toolbar-right-group">
                {filteredInvoices.length > 0 ? (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm toolbar-fold-btn"
                    onClick={toggleAllVisibleMonths}
                    title={
                      allVisibleMonthsExpanded
                        ? 'Restrânge toate grupurile afișate'
                        : 'Deschide toate grupurile afișate'
                    }
                    aria-label={
                      allVisibleMonthsExpanded
                        ? 'Restrânge toate grupurile afișate'
                        : 'Deschide toate grupurile afișate'
                    }
                  >
                    {allVisibleMonthsExpanded ? (
                      <ChevronsDownUp size={13.5} strokeWidth={1.8} />
                    ) : (
                      <ChevronsUpDown size={13.5} strokeWidth={1.8} />
                    )}
                    {allVisibleMonthsExpanded ? 'Restrânge toate' : 'Deschide toate'}
                  </button>
                ) : null}

                <div className="segmented" role="group" aria-label="Grupare facturi">
                  <button
                    type="button"
                    className={`segmented-btn row ${grouping === 'churches' ? 'active' : ''}`}
                    style={{ gap: 5 }}
                    onClick={() => handleChangeGrouping('churches')}
                  >
                    <Building2 size={13} strokeWidth={1.7} />
                    Pe biserici
                  </button>
                  <button
                    type="button"
                    className={`segmented-btn row ${grouping === 'months' ? 'active' : ''}`}
                    style={{ gap: 5 }}
                    onClick={() => handleChangeGrouping('months')}
                  >
                    <Calendar size={13} strokeWidth={1.7} />
                    Pe luni
                  </button>
                </div>
              </div>
            </div>
          ) : null}
        </div>

        {/* Advance-covered invoices calm reassurance callout */}
        {filter === 'advance' ? (
          <div className="callout callout-blue">
            <Wallet size={17} color="var(--accent)" style={{ marginTop: 2, flexShrink: 0 }} />
            <div className="callout-body">
              <div className="callout-title">
                Facturi acoperite integral din avans (0,00 RON prin bancă)
              </div>
              <div className="callout-text">
                Aceste facturi nu mai necesită transfer bancar. Încărcarea dovezii pe
                muntenia.e-utilitati.ro este opțională — o poți face doar dacă dorești să nu mai
                apară „Neachitată” pe portal.
              </div>
            </div>
          </div>
        ) : null}

        {/* Hidden invoices reassurance callout */}
        {filter === 'hidden' ? (
          <div className="callout callout-blue">
            <EyeOff size={17} color="var(--accent)" style={{ marginTop: 2, flexShrink: 0 }} />
            <div className="callout-body">
              <div className="callout-title">Facturi ascunse din lista de plată și din totaluri</div>
              <div className="callout-text">
                Aceste facturi rămân neatinse pe portalul e-utilitati și nu sunt șterse — doar nu
                mai intră în calculele sau plățile tale. Poți apăsa oricând „Afișează”.
              </div>
            </div>
          </div>
        ) : null}

        {/* Main Content */}
        {snapshot.portalAccounts.length === 0 && !isDemoMode ? (
          <div className="card empty-state">
            <div className="empty-icon">
              <Building2 size={24} />
            </div>
            <h2 className="empty-title">Conectează contul tău e-utilitati</h2>
            <p className="empty-desc">
              Adaugă datele contului de pe muntenia.e-utilitati.ro în Setări sau explorează mai
              întâi aplicația cu date demonstrative.
            </p>
            <div className="row" style={{ marginTop: 6, gap: 10 }}>
              <button type="button" className="btn btn-primary" onClick={onGoToSettings}>
                Configurează contul
              </button>
              <button type="button" className="btn btn-secondary" onClick={onEnterDemoMode}>
                <Sparkles size={14} /> Mod demonstrativ
              </button>
            </div>
          </div>
        ) : needsInitialSync &&
          snapshot.locations.length === 0 &&
          snapshot.invoices.length === 0 &&
          !isDemoMode ? (
          <div className="card empty-state">
            <div className="empty-icon">
              <RefreshCw size={24} color="var(--accent)" />
            </div>
            <h2 className="empty-title">Cont salvat, dar neconectat încă</h2>
            <p className="empty-desc">
              Parola este deja salvată criptat local. Apasă mai jos pentru a deschide Chrome,
              a te conecta la muntenia.e-utilitati.ro și a încărca facturile acestui cont.
            </p>
            <div className="row" style={{ marginTop: 6, gap: 10 }}>
              <button
                type="button"
                className="btn btn-primary"
                disabled={syncing}
                onClick={() => void onSync()}
              >
                <RefreshCw size={15} className={syncing ? 'spin' : undefined} />
                {syncing ? 'Se conectează…' : 'Conectează și sincronizează acum'}
              </button>
              <button type="button" className="btn btn-secondary" onClick={onGoToSettings}>
                Deschide Setări
              </button>
            </div>
          </div>
        ) : filteredInvoices.length === 0 && !showAllChurchesInPayable ? (
          hasActiveListFilter && tabBaseInvoices.length > 0 ? (
            <div className="card empty-state">
              <div className="empty-icon">
                <Search size={24} />
              </div>
              <h2 className="empty-title">Niciun rezultat</h2>
              <p className="empty-desc">
                Nicio factură din această listă nu corespunde căutării sau filtrului de an activ.
              </p>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => {
                  setSearch('');
                  setSearchFoldOverrides({});
                  setMonthRowLimits({});
                  setYearFilter('all');
                }}
              >
                Șterge filtrul
              </button>
            </div>
          ) : (
            <div className="card empty-state">
              <div className="empty-icon">
                <CheckCircle2 size={24} color="var(--green)" />
              </div>
              <h2 className="empty-title">
                {filter === 'payable'
                  ? pendingPortalProofInvoices.length > 0
                    ? 'Nu ai transferuri bancare de făcut acum'
                    : 'Nu ai facturi neachitate de plată'
                  : filter === 'attention'
                    ? 'Nicio problemă de rezolvat'
                    : 'Nicio factură în acest filtru'}
              </h2>
              <p className="empty-desc">
                {filter === 'payable'
                  ? pendingPortalProofInvoices.length > 0
                    ? `Mai ai ${pendingPortalProofInvoices.length} ${
                        pendingPortalProofInvoices.length === 1
                          ? 'factură acoperită'
                          : 'facturi acoperite'
                      } integral din avans în tab-ul „Din avans (${pendingPortalProofInvoices.length})” (fără transfer bancar nou).`
                    : 'Toate facturile eligibile sunt la zi. Apasă „Actualizează facturi” când dorești să verifici din nou portalul.'
                  : filter === 'attention' && pendingPortalProofInvoices.length > 0
                    ? `Mai ai ${pendingPortalProofInvoices.length} ${
                        pendingPortalProofInvoices.length === 1
                          ? 'factură acoperită'
                          : 'facturi acoperite'
                      } din avans în tab-ul „Din avans (${pendingPortalProofInvoices.length})”.`
                    : 'Încearcă un alt filtru pentru a vedea facturile disponibile.'}
              </p>
              {(filter === 'payable' || filter === 'attention') &&
              pendingPortalProofInvoices.length > 0 ? (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  style={{ marginTop: 8 }}
                  onClick={() => {
                    setMonthRowLimits({});
                    setFilter('advance');
                  }}
                >
                  Vezi {pendingPortalProofInvoices.length === 1 ? 'factura din avans' : `cele ${pendingPortalProofInvoices.length} facturi din avans`}
                </button>
              ) : null}
            </div>
          )
        ) : grouping === 'months' ? (
          /* ================= PE LUNI VIEW (DEFAULT) ================= */
          <div className="col" style={{ gap: 18 }}>
            {hasSearchQuery && !autoExpandAllSearchMatches ? (
              <div className="callout callout-blue" style={{ padding: '10px 14px' }}>
                <Search size={15} color="var(--accent)" style={{ marginTop: 2, flexShrink: 0 }} />
                <div className="callout-body">
                  <div className="callout-text" style={{ fontSize: 12.5 }}>
                    <strong className="num">{filteredInvoices.length}</strong> rezultate — am
                    deschis primele 2 luni pentru viteză. Apasă pe orice lună pentru a o deschide.
                  </div>
                </div>
              </div>
            ) : null}
            {groupedByYear.map((yearBucket, yearIdx) => {
              const showYearDivider =
                groupedByYear.length >= 2 || effectiveYearFilter !== 'all';
              const expanded = isYearExpanded(yearBucket.year, yearIdx);

              return (
                <div key={yearBucket.year} className="year-section">
                  {showYearDivider ? (() => {
                    const yearFullyExpanded = isYearFullyExpanded(yearBucket, yearIdx);
                    const showYearHideToggle = !isFilteredByYear && groupedByYear.length > 1;
                    return (
                      <div className={`year-divider-row ${expanded ? 'expanded' : ''}`}>
                        <button
                          type="button"
                          className="year-divider-toggle"
                          onClick={() => toggleYearSection(yearBucket.year, yearIdx)}
                          aria-expanded={expanded}
                        >
                          {expanded ? (
                            <ChevronDown size={16} color="var(--text-secondary)" />
                          ) : (
                            <ChevronRight size={16} color="var(--text-secondary)" />
                          )}
                          <span className="year-title num">{yearBucket.year}</span>
                          <span style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
                            · <span className="num">{yearBucket.invoiceCount}</span>{' '}
                            {yearBucket.invoiceCount === 1 ? 'factură' : 'facturi'} ·{' '}
                            <strong className="num" style={{ color: 'var(--text-primary)' }}>
                              {formatRon(yearBucket.subtotalBani)}
                            </strong>
                          </span>
                        </button>

                        <div className="year-divider-actions">
                          <button
                            type="button"
                            className={`year-action-pill ${yearFullyExpanded ? 'muted' : 'primary'}`}
                            onClick={() =>
                              setYearMonthsExpanded(yearBucket, yearIdx, !yearFullyExpanded)
                            }
                            aria-label={
                              yearFullyExpanded
                                ? `Restrânge lunile din ${yearBucket.year}`
                                : `Deschide tot anul ${yearBucket.year}`
                            }
                          >
                            {yearFullyExpanded ? (
                              <ChevronsDownUp size={12} strokeWidth={1.9} />
                            ) : (
                              <ChevronsUpDown size={12} strokeWidth={1.9} />
                            )}
                            {yearFullyExpanded ? 'Restrânge lunile' : 'Deschide tot anul'}
                          </button>

                          {showYearHideToggle ? (
                            <button
                              type="button"
                              className="year-action-pill muted"
                              onClick={() => toggleYearSection(yearBucket.year, yearIdx)}
                              aria-label={
                                expanded
                                  ? `Ascunde anul ${yearBucket.year}`
                                  : `Arată anul ${yearBucket.year}`
                              }
                            >
                              {expanded ? 'Ascunde' : 'Arată'}
                            </button>
                          ) : null}
                        </div>
                      </div>
                    );
                  })() : null}

                  {expanded ? (
                    <div className="col" style={{ gap: 10 }}>
                      {yearBucket.months.map((month, monthIdx) => {
                        const eligibleInMonth = month.invoices.filter(isEligiblePayableInvoice);
                        const allMonthSelected =
                          eligibleInMonth.length > 0 &&
                          eligibleInMonth.every((i) => selectedIds.has(i.id));
                        const monthOpen = isMonthExpandedInMonthsView(
                          yearBucket.year,
                          yearIdx,
                          month.monthKey,
                          monthIdx
                        );

                        return (
                          <section
                            key={`${yearBucket.year}:${month.monthKey}`}
                            className="card"
                            style={{ overflow: 'visible' }}
                          >
                            <div
                              role="button"
                              tabIndex={0}
                              aria-expanded={monthOpen}
                              className={`card-header month-card-header ${
                                monthOpen ? 'expanded' : 'collapsed'
                              }`}
                              onClick={() =>
                                toggleMonthInMonthsView(
                                  yearBucket.year,
                                  yearIdx,
                                  month.monthKey,
                                  monthIdx
                                )
                              }
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' || e.key === ' ') {
                                  e.preventDefault();
                                  toggleMonthInMonthsView(
                                    yearBucket.year,
                                    yearIdx,
                                    month.monthKey,
                                    monthIdx
                                  );
                                }
                              }}
                            >
                              <div className="row" style={{ gap: 9, minWidth: 0 }}>
                                {monthOpen ? (
                                  <ChevronDown
                                    size={15}
                                    color="var(--text-tertiary)"
                                    style={{ flexShrink: 0 }}
                                  />
                                ) : (
                                  <ChevronRight
                                    size={15}
                                    color="var(--text-tertiary)"
                                    style={{ flexShrink: 0 }}
                                  />
                                )}
                                {eligibleInMonth.length > 0 ? (
                                  <input
                                    type="checkbox"
                                    className="checkbox"
                                    checked={allMonthSelected}
                                    onClick={(e) => e.stopPropagation()}
                                    onChange={(e) => {
                                      e.stopPropagation();
                                      toggleSelectGroup(month.invoices);
                                    }}
                                    aria-label={`Selectează toate facturile din ${month.monthLabel}`}
                                  />
                                ) : null}
                                <div className="card-header-title">
                                  <span>{month.monthLabel}</span>
                                  <span className="pill pill-neutral num">
                                    {month.invoices.length}{' '}
                                    {month.invoices.length === 1 ? 'factură' : 'facturi'}
                                  </span>
                                </div>
                              </div>
                              <div className="num" style={{ fontWeight: 700, fontSize: 14.5 }}>
                                {formatRon(month.subtotalBani)}
                              </div>
                            </div>

                            {monthOpen ? (() => {
                              const bucketKey = `m:${effectiveYearFilter}:${yearBucket.year}:${month.monthKey}`;
                              const visibleLimit = monthRowLimits[bucketKey] ?? MONTH_ROW_PAGE_SIZE;
                              const visibleRows = month.invoices.slice(0, visibleLimit);
                              const remainingRows = month.invoices.length - visibleRows.length;
                              return (
                                <div>
                                  {visibleRows.map((inv) => renderInvoiceRow(inv, true))}
                                  {remainingRows > 0 ? (
                                    <div className="list-load-more-bar">
                                      <span className="num">
                                        Afișate {visibleRows.length} din {month.invoices.length}{' '}
                                        facturi
                                      </span>
                                      <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                                        <button
                                          type="button"
                                          className="btn btn-secondary btn-sm"
                                          onClick={() =>
                                            setMonthRowLimits((prev) => ({
                                              ...prev,
                                              [bucketKey]: visibleLimit + MONTH_ROW_PAGE_SIZE
                                            }))
                                          }
                                        >
                                          Arată încă {Math.min(MONTH_ROW_PAGE_SIZE, remainingRows)}
                                        </button>
                                        <button
                                          type="button"
                                          className="btn btn-ghost btn-sm"
                                          onClick={() =>
                                            setMonthRowLimits((prev) => ({
                                              ...prev,
                                              [bucketKey]: month.invoices.length
                                            }))
                                          }
                                        >
                                          Arată toate ({month.invoices.length})
                                        </button>
                                      </div>
                                    </div>
                                  ) : null}
                                </div>
                              );
                            })() : null}
                          </section>
                        );
                      })}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        ) : (
          /* ================= PE BISERICI VIEW ================= */
          <div className="col" style={{ gap: 14 }}>
            {filteredInvoices.length === 0 && showAllChurchesInPayable ? (
              <div className="payable-zero-summary" role="status">
                <div className="row" style={{ gap: 8, minWidth: 0, flexWrap: 'wrap' }}>
                  <CheckCircle2 size={15} color="var(--green)" style={{ flexShrink: 0 }} />
                  <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)' }}>
                    {pendingPortalProofInvoices.length > 0
                      ? 'Nu ai transferuri bancare de făcut acum'
                      : 'Toate bisericile sunt la zi — nu ai facturi noi de plată'}
                  </span>
                  {pendingPortalProofInvoices.length > 0 ? (
                    <span style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                      · {pendingPortalProofInvoices.length}{' '}
                      {pendingPortalProofInvoices.length === 1
                        ? 'factură acoperită din avans'
                        : 'facturi acoperite din avans'}
                    </span>
                  ) : null}
                </div>
                {pendingPortalProofInvoices.length > 0 ? (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => {
                      setMonthRowLimits({});
                      setFilter('advance');
                    }}
                  >
                    Vezi{' '}
                    {pendingPortalProofInvoices.length === 1
                      ? 'factura din avans'
                      : `cele ${pendingPortalProofInvoices.length} facturi din avans`}
                  </button>
                ) : null}
              </div>
            ) : null}
            {hasSearchQuery && !autoExpandAllSearchMatches ? (
              <div className="callout callout-blue" style={{ padding: '10px 14px' }}>
                <Search size={15} color="var(--accent)" style={{ marginTop: 2, flexShrink: 0 }} />
                <div className="callout-body">
                  <div className="callout-text" style={{ fontSize: 12.5 }}>
                    <strong className="num">{filteredInvoices.length}</strong> rezultate — am
                    deschis primele 2 biserici și primele 2 luni pentru viteză. Apasă pe orice
                    lună pentru a o deschide.
                  </div>
                </div>
              </div>
            ) : null}
            {groupedByChurch.map((group, churchIdx) => {
              const ruleMeta = group.location ? getLocationRuleMeta(group.location.rule) : null;
              const eligibleInGroup = group.invoices.filter(isEligiblePayableInvoice);
              const allGroupSelected =
                eligibleInGroup.length > 0 &&
                eligibleInGroup.every((i) => selectedIds.has(i.id));
              const availableAdvanceBani = (snapshot.advanceSources ?? [])
                .filter(
                  (s) =>
                    s.status === 'active' &&
                    group.location &&
                    s.portalAccountId === group.location.portalAccountId &&
                    s.consumptionId === group.location.consumptionId
                )
                .reduce((acc, s) => acc + stringToBani(s.remainingBani), 0n);
              const canReorderChurches =
                groupedByChurch.length > 1 && Boolean(onReorderLocations);
              const isDragging = draggingChurchKey === group.key;
              const isDropTarget =
                dropTargetChurchKey === group.key &&
                draggingChurchKey !== null &&
                draggingChurchKey !== group.key;

              return (
                <section
                  key={group.key}
                  ref={(el) => {
                    if (el) churchSectionRefs.current.set(group.key, el);
                    else churchSectionRefs.current.delete(group.key);
                  }}
                  className={`card ${isDragging ? 'church-card-dragging' : ''} ${
                    isDropTarget ? 'church-card-drop-target' : ''
                  }`}
                  style={{ overflow: 'visible' }}
                  onDragOver={(e) => {
                    if (!canReorderChurches || !draggingChurchKey) return;
                    if (draggingChurchKey === group.key) return;
                    e.preventDefault();
                    e.dataTransfer.dropEffect = 'move';
                    if (dropTargetChurchKey !== group.key) {
                      setDropTargetChurchKey(group.key);
                    }
                  }}
                  onDragLeave={(e) => {
                    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                      setDropTargetChurchKey((cur) => (cur === group.key ? null : cur));
                    }
                  }}
                  onDrop={(e) => {
                    if (!canReorderChurches) return;
                    e.preventDefault();
                    const sourceKey =
                      draggingChurchKey || e.dataTransfer.getData('text/plain');
                    if (sourceKey && sourceKey !== group.key) {
                      reorderChurchesByKeys(sourceKey, group.key);
                    }
                    setDraggingChurchKey(null);
                    setDropTargetChurchKey(null);
                  }}
                >
                  <div className="card-header">
                    <div className="row" style={{ gap: 10, minWidth: 0, flexWrap: 'wrap' }}>
                      {canReorderChurches ? (
                        <span
                          className="church-drag-handle"
                          draggable
                          title="Trage pentru a reordona biserica"
                          aria-label={`Reordonează biserica ${group.locationName}`}
                          onDragStart={(e) => {
                            setOpenChurchMenu(null);
                            setDraggingChurchKey(group.key);
                            e.dataTransfer.effectAllowed = 'move';
                            e.dataTransfer.setData('text/plain', group.key);
                            const cardEl = churchSectionRefs.current.get(group.key);
                            if (cardEl && typeof e.dataTransfer.setDragImage === 'function') {
                              try {
                                e.dataTransfer.setDragImage(cardEl, 24, 24);
                              } catch {
                                // ignore unsupported environments
                              }
                            }
                          }}
                          onDragEnd={() => {
                            setDraggingChurchKey(null);
                            setDropTargetChurchKey(null);
                          }}
                        >
                          <GripVertical size={15} />
                        </span>
                      ) : null}
                      {eligibleInGroup.length > 0 ? (
                        <input
                          type="checkbox"
                          className="checkbox"
                          checked={allGroupSelected}
                          onChange={() => toggleSelectGroup(group.invoices)}
                          aria-label={`Selectează toate facturile pentru ${group.locationName}`}
                        />
                      ) : null}
                      <div style={{ minWidth: 0 }}>
                        <div className="card-header-title">
                          <span>{group.locationName}</span>
                          {ruleMeta && group.location?.rule !== 'BANK_TRANSFER' ? (
                            <span className={`pill pill-${ruleMeta.tone}`}>
                              {ruleMeta.shortLabel}
                            </span>
                          ) : null}
                        </div>
                        <div className="card-header-meta">
                          {group.location?.rule === 'PERSONAL_NO_CASHIER' ||
                          accountById.get(group.location?.portalAccountId ?? '')?.kind ===
                            'personal'
                            ? 'Personal — fără trimitere la casier'
                            : group.location?.rule === 'SKIP_EXTERNAL_FUND'
                              ? 'Plătit din alt fond — exclusă din „De plată”'
                              : group.location?.cashierName
                                ? `Casier: ${group.location.cashierName}`
                                : 'Casier necompletat (configurează în Setări)'}
                        </div>
                      </div>
                    </div>

                    <div className="church-header-right">
                      {availableAdvanceBani > 0n && group.location ? (
                        <button
                          type="button"
                          className="pill pill-blue advance-pill-btn num"
                          title="Vezi sau gestionează sursele de avans ale acestei locații"
                          onClick={() =>
                            onOpenAdvanceManageLocation?.({
                              portalAccountId: group.location!.portalAccountId,
                              consumptionId: group.location!.consumptionId,
                              locationName: group.locationName
                            })
                          }
                        >
                          <Wallet size={12} />
                          Avans disponibil: {formatRon(availableAdvanceBani)}
                        </button>
                      ) : null}
                      {group.location && !group.location.balanceReconciled ? (
                        <span className="pill pill-amber">Sold parțial neverificat</span>
                      ) : null}
                      <span
                        className="num"
                        style={{
                          fontWeight: 700,
                          fontSize: 14.5,
                          color:
                            group.monthBuckets.length === 0
                              ? 'var(--text-tertiary)'
                              : 'var(--text-primary)'
                        }}
                      >
                        {formatRon(group.subtotalBani)}
                      </span>
                      <button
                        type="button"
                        className={`icon-btn ${
                          openChurchMenu?.group.key === group.key ? 'is-menu-open' : ''
                        }`}
                        aria-label={`Acțiuni biserică ${group.locationName}`}
                        aria-haspopup="menu"
                        aria-expanded={openChurchMenu?.group.key === group.key}
                        onClick={(e) => {
                          e.stopPropagation();
                          setOpenMenu(null);
                          const rect = e.currentTarget.getBoundingClientRect();
                          const hideableIds = group.invoices
                            .filter(
                              (i) =>
                                !i.isHidden &&
                                !(
                                  i.activeTransferStatus &&
                                  HIDE_BLOCKING_STATUSES.has(i.activeTransferStatus)
                                )
                            )
                            .map((i) => i.id);
                          setOpenChurchMenu((cur) =>
                            cur?.group.key === group.key
                              ? null
                              : { group, churchIdx, anchorRect: rect, hideableIds }
                          );
                        }}
                      >
                        <MoreHorizontal size={16} />
                      </button>
                    </div>
                  </div>

                  <div>
                    {group.monthBuckets.length === 0 ? (() => {
                      const churchAdvancePendingCount =
                        advancePendingCountByChurchKey.get(group.key) ?? 0;
                      const isExternalFund = group.location?.rule === 'SKIP_EXTERNAL_FUND';
                      return (
                        <div className="church-up-to-date-row">
                          <div className="row" style={{ gap: 8, minWidth: 0, flexWrap: 'wrap' }}>
                            {isExternalFund ? (
                              <span style={{ color: 'var(--text-tertiary)', fontSize: 12.5 }}>
                                Plătit din alt fond — exclusă din „De plată”
                              </span>
                            ) : (
                              <>
                                <CheckCircle2
                                  size={14}
                                  color="var(--green)"
                                  style={{ flexShrink: 0 }}
                                />
                                <span style={{ color: 'var(--text-secondary)', fontSize: 12.5 }}>
                                  Situația este la zi — nu sunt facturi noi de plată
                                </span>
                              </>
                            )}
                          </div>
                          {churchAdvancePendingCount > 0 ? (
                            <button
                              type="button"
                              className="pill pill-blue advance-pill-btn num"
                              title="Vezi facturile acoperite din avans"
                              onClick={() => {
                                setMonthRowLimits({});
                                setFilter('advance');
                              }}
                            >
                              {churchAdvancePendingCount}{' '}
                              {churchAdvancePendingCount === 1 ? 'acoperită' : 'acoperite'} din
                              avans
                            </button>
                          ) : null}
                        </div>
                      );
                    })() : null}
                    {group.monthBuckets.map((month, monthIdx) => {
                      const monthOpen = isMonthExpandedInChurchView(
                        group.key,
                        churchIdx,
                        month.monthKey,
                        monthIdx
                      );
                      const isLastCollapsed =
                        !monthOpen && monthIdx === group.monthBuckets.length - 1;
                      const bucketKey = `c:${effectiveYearFilter}:${group.key}:${month.monthKey}`;
                      const visibleLimit = monthRowLimits[bucketKey] ?? MONTH_ROW_PAGE_SIZE;
                      const visibleRows = monthOpen ? month.invoices.slice(0, visibleLimit) : [];
                      const remainingRows = monthOpen
                        ? month.invoices.length - visibleRows.length
                        : 0;

                      return (
                        <div key={month.monthKey}>
                          <button
                            type="button"
                            aria-expanded={monthOpen}
                            className={`month-subheader month-subheader-btn ${
                              isLastCollapsed ? 'last-collapsed' : ''
                            }`}
                            onClick={() =>
                              toggleMonthInChurchView(
                                group.key,
                                churchIdx,
                                month.monthKey,
                                monthIdx
                              )
                            }
                          >
                            <span className="row" style={{ gap: 6 }}>
                              {monthOpen ? (
                                <ChevronDown size={13} color="var(--text-tertiary)" />
                              ) : (
                                <ChevronRight size={13} color="var(--text-tertiary)" />
                              )}
                              <span>
                                {month.monthLabel} ·{' '}
                                <span className="num">{month.invoices.length}</span>{' '}
                                {month.invoices.length === 1 ? 'factură' : 'facturi'}
                              </span>
                            </span>
                            <span className="num">{formatRon(month.subtotalBani)}</span>
                          </button>
                          {monthOpen ? (
                            <>
                              {visibleRows.map((inv) => renderInvoiceRow(inv, false))}
                              {remainingRows > 0 ? (
                                <div className="list-load-more-bar">
                                  <span className="num">
                                    Afișate {visibleRows.length} din {month.invoices.length}{' '}
                                    facturi
                                  </span>
                                  <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                                    <button
                                      type="button"
                                      className="btn btn-secondary btn-sm"
                                      onClick={() =>
                                        setMonthRowLimits((prev) => ({
                                          ...prev,
                                          [bucketKey]: visibleLimit + MONTH_ROW_PAGE_SIZE
                                        }))
                                      }
                                    >
                                      Arată încă {Math.min(MONTH_ROW_PAGE_SIZE, remainingRows)}
                                    </button>
                                    <button
                                      type="button"
                                      className="btn btn-ghost btn-sm"
                                      onClick={() =>
                                        setMonthRowLimits((prev) => ({
                                          ...prev,
                                          [bucketKey]: month.invoices.length
                                        }))
                                      }
                                    >
                                      Arată toate ({month.invoices.length})
                                    </button>
                                  </div>
                                </div>
                              ) : null}
                            </>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                </section>
              );
            })}
          </div>
        )}
      </div>

      {/* Floating Frosted Selection Bar (Apple Pill) */}
      {selectedInvoices.length > 0 ? (
        <div className="selection-bar-wrap">
          <div className="selection-bar-anchor">
            {selectionPopoverOpen ? (
              <div
                className="selection-popover"
                role="dialog"
                aria-label="Lista facturilor selectate"
              >
                <div className="selection-popover-header">
                  <span>
                    Facturi selectate ({selectedInvoices.length}) ·{' '}
                    <span className="num">{formatRon(selectedTotalBani)}</span>
                  </span>
                  <button
                    type="button"
                    className="icon-btn"
                    style={{ width: 24, height: 24 }}
                    aria-label="Închide lista"
                    onClick={() => setSelectionPopoverOpen(false)}
                  >
                    <X size={14} />
                  </button>
                </div>
                <div className="selection-popover-list">
                  {selectedInvoices.map((inv) => (
                    <div key={inv.id} className="selection-popover-row">
                      <div className="selection-popover-main">
                        <div className="row" style={{ gap: 6, minWidth: 0 }}>
                          <span className="selection-popover-church" title={inv.locationName}>
                            {inv.locationName}
                          </span>
                          {!visibleInvoiceIdSet.has(inv.id) ? (
                            <span
                              className="pill pill-amber"
                              style={{ padding: '0 6px', fontSize: 10.5, flexShrink: 0 }}
                            >
                              În afara filtrului
                            </span>
                          ) : null}
                        </div>
                        <div className="selection-popover-sub num" title={`${inv.providerName} · Nr. ${inv.invoiceNumber}`}>
                          {inv.providerName} · Nr. {inv.invoiceNumber}
                        </div>
                      </div>
                      <span className="selection-popover-amount num">
                        {formatRon(inv.remainingBani)}
                      </span>
                      <button
                        type="button"
                        className="icon-btn"
                        style={{ width: 24, height: 24 }}
                        aria-label={`Scoate factura ${inv.invoiceNumber} din selecție`}
                        onClick={() => toggleSelect(inv.id)}
                      >
                        <X size={13} />
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}

            <div className="selection-bar" role="toolbar" aria-label="Acțiuni facturi selectate">
              <div className="selection-bar-summary">
                <span className="selection-count-badge num">{selectedInvoices.length}</span>
                {selectedOutOfFilterCount > 0 ? (
                  <span style={{ color: 'var(--text-secondary)', fontWeight: 500 }}>
                    selectate ·{' '}
                    <span className="selection-out-of-filter num">
                      {selectedOutOfFilterCount} în afara filtrului
                    </span>
                  </span>
                ) : (
                  <span style={{ color: 'var(--text-secondary)', fontWeight: 500 }}>
                    {selectedInvoices.length === 1 ? 'factură' : 'facturi'}
                  </span>
                )}
                <span style={{ color: 'var(--text-tertiary)' }}>·</span>
                <span className="num" style={{ fontWeight: 700, color: 'var(--text-primary)' }}>
                  {formatRon(selectedTotalBani)}
                </span>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  style={{ height: 26, padding: '0 8px', fontSize: 12 }}
                  aria-expanded={selectionPopoverOpen}
                  onClick={() => {
                    setSelectionMoreOpen(false);
                    setSelectionPopoverOpen((o) => !o);
                  }}
                >
                  Vezi lista
                </button>
              </div>

              <div className="selection-bar-divider" aria-hidden="true" />

              <div className="selection-bar-actions">
                {onSetInvoicesHiddenBulk ? (
                  <>
                    <button
                      type="button"
                      className="btn btn-secondary selection-pill-btn"
                      disabled={exceedsHideLimit}
                      title={
                        exceedsHideLimit
                          ? `Poți ascunde cel mult ${MAX_HIDE_BATCH_SIZE} de facturi odată`
                          : 'Ascunde facturile selectate'
                      }
                      onClick={() => {
                        const ids = selectedInvoices.map((i) => i.id);
                        void onSetInvoicesHiddenBulk(ids, true, '');
                      }}
                    >
                      <EyeOff size={14} />
                      Ascunde
                    </button>
                    {exceedsHideLimit ? (
                      <span className="selection-limit-hint">Maxim {MAX_HIDE_BATCH_SIZE}</span>
                    ) : null}
                  </>
                ) : null}
                <button
                  type="button"
                  className="btn btn-primary selection-pill-btn"
                  disabled={exceedsPaymentLimit}
                  title={
                    exceedsPaymentLimit
                      ? `Poți plăti cel mult ${MAX_PAYMENT_BATCH_SIZE} de facturi într-un lot`
                      : 'Verifici toate datele înainte de deschiderea BCR George'
                  }
                  onClick={() => {
                    const ids = selectedInvoices.map((i) => i.id);
                    onStartPaySelected(ids);
                  }}
                >
                  <CreditCard size={14} />
                  Plătește
                </button>
                {exceedsPaymentLimit ? (
                  <span className="selection-limit-hint">Maxim {MAX_PAYMENT_BATCH_SIZE}</span>
                ) : null}
                <div className="selection-more-wrap" ref={selectionMoreWrapRef}>
                  <button
                    type="button"
                    className="btn btn-secondary selection-pill-btn selection-more-btn"
                    aria-label="Mai multe acțiuni pentru selecție"
                    title="Mai multe acțiuni pentru facturile selectate"
                    aria-haspopup="menu"
                    aria-expanded={selectionMoreOpen}
                    onClick={() => {
                      setSelectionPopoverOpen(false);
                      setSelectionMoreOpen((o) => !o);
                    }}
                  >
                    <MoreHorizontal size={15} />
                  </button>
                  {selectionMoreOpen ? (
                    <div
                      className="selection-more-popover menu-popover"
                      role="menu"
                      aria-label="Mai multe acțiuni pentru selecție"
                    >
                      <button
                        type="button"
                        className="menu-item menu-item-stacked"
                        role="menuitem"
                        disabled={!canAllocateSelectedBatch}
                        onClick={() => {
                          if (!canAllocateSelectedBatch || !onOpenAdvanceAllocateBatch) return;
                          setSelectionMoreOpen(false);
                          onOpenAdvanceAllocateBatch(selectedInvoices);
                        }}
                      >
                        <span className="menu-item-row">
                          <Wallet size={14} />
                          <span>
                            Acoperă din avans ({selectedInvoices.length}{' '}
                            {selectedInvoices.length === 1 ? 'factură' : 'facturi'})…
                          </span>
                        </span>
                        {!selectedSameLocation ? (
                          <span className="menu-item-sub">
                            Selectează facturi dintr-o singură biserică
                          </span>
                        ) : null}
                      </button>
                      {onSetInvoicesHiddenBulk ? (
                        <>
                          <div className="menu-divider" />
                          <button
                            type="button"
                            className="menu-item"
                            role="menuitem"
                            disabled={exceedsHideLimit}
                            onClick={() => {
                              setSelectionMoreOpen(false);
                              const ids = selectedInvoices.map((i) => i.id);
                              void onSetInvoicesHiddenBulk(ids, true, 'Plătită din alt fond');
                            }}
                          >
                            <Landmark size={14} />
                            Plătite din alt fond ({selectedInvoices.length})
                          </button>
                          <button
                            type="button"
                            className="menu-item"
                            role="menuitem"
                            disabled={exceedsHideLimit}
                            onClick={() => {
                              setSelectionMoreOpen(false);
                              const ids = selectedInvoices.map((i) => i.id);
                              void onSetInvoicesHiddenBulk(
                                ids,
                                true,
                                'Biserică inactivă / nu o plătesc'
                              );
                            }}
                          >
                            <EyeOff size={14} />
                            Ascunde — biserică inactivă ({selectedInvoices.length})
                          </button>
                        </>
                      ) : null}
                    </div>
                  ) : null}
                </div>
                <button
                  type="button"
                  className="selection-dismiss-btn"
                  title="Renunță la selecție"
                  aria-label="Renunță la selecție"
                  onClick={() => {
                    setSelectionPopoverOpen(false);
                    setSelectionMoreOpen(false);
                    setSelectedIds(new Set());
                  }}
                >
                  <X size={15} />
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {openMenu
        ? createPortal(
            (() => {
              const {
                invoice: inv,
                anchorRect,
                canSelect,
                canRequestCashier,
                isHideLocked,
                isPersonalLocation,
                canAllocateAdvance,
                canUseAsAdvanceSource
              } = openMenu;
              const estimatedHeight = inv.isHidden ? 156 : 316;
              const spaceBelow = window.innerHeight - anchorRect.bottom - 12;
              const openUpward = spaceBelow < estimatedHeight && anchorRect.top > estimatedHeight;
              const right = Math.max(12, window.innerWidth - anchorRect.right);
              const popoverStyle: React.CSSProperties = openUpward
                ? { right, bottom: Math.max(12, window.innerHeight - anchorRect.top + 6) }
                : { right, top: Math.max(12, Math.min(anchorRect.bottom + 6, window.innerHeight - 160)) };

              const closeMenuNow = () => {
                setOpenMenu(null);
                setOpenMenuMore(false);
              };

              const closeAndClearSelection = () => {
                closeMenuNow();
                setSelectedIds((prev) => {
                  if (!prev.has(inv.id)) return prev;
                  const next = new Set(prev);
                  next.delete(inv.id);
                  return next;
                });
              };

              const canUploadAdvanceProof = Boolean(
                isInvoiceFullyCoveredByAdvance(inv) &&
                  !inv.isPaid &&
                  !inv.activeTransferId &&
                  onOpenAdvanceUploadProof
              );

              type MenuActionSpec = {
                key: string;
                icon: React.ReactNode;
                label: string;
                onClick: () => void;
              };

              const primaryActions: MenuActionSpec[] = [];
              const secondaryActions: MenuActionSpec[] = [];

              if (inv.isHidden) {
                if (onSetInvoiceHidden) {
                  primaryActions.push({
                    key: 'unhide',
                    icon: <Eye size={14} />,
                    label: 'Afișează din nou',
                    onClick: () => {
                      closeMenuNow();
                      void onSetInvoiceHidden(inv.id, false);
                    }
                  });
                }
                primaryActions.push({
                  key: 'lines',
                  icon: <FileText size={14} />,
                  label: 'Vezi liniile facturii',
                  onClick: () => {
                    closeMenuNow();
                    void toggleExpandLines(inv);
                  }
                });
                primaryActions.push({
                  key: 'manual-attach',
                  icon: <FileUp size={14} />,
                  label: 'Am plătit deja — atașează dovada',
                  onClick: () => {
                    closeMenuNow();
                    onOpenManualAttach(inv);
                  }
                });
              } else {
                if (
                  inv.advancePortalUploadState === 'pending_uncertain' &&
                  onVerifyAdvancePortalProof
                ) {
                  primaryActions.push({
                    key: 'verify-advance-portal',
                    icon: <RefreshCw size={14} />,
                    label: 'Verifică pe portal',
                    onClick: () => {
                      closeMenuNow();
                      void onVerifyAdvancePortalProof(inv);
                    }
                  });
                }
                if (canUploadAdvanceProof && onOpenAdvanceUploadProof) {
                  primaryActions.push({
                    key: 'upload-advance-proof',
                    icon: <FileUp size={14} />,
                    label: 'Încarcă dovada avansului pe portal',
                    onClick: () => {
                      closeMenuNow();
                      onOpenAdvanceUploadProof(inv);
                    }
                  });
                }
                if (canSelect) {
                  primaryActions.push({
                    key: 'pay-george',
                    icon: <CreditCard size={14} />,
                    label: 'Plătește asistat (BCR George)',
                    onClick: () => {
                      closeMenuNow();
                      onStartPaySelected([inv.id]);
                    }
                  });
                }
                if (canAllocateAdvance && onOpenAdvanceAllocate) {
                  primaryActions.push({
                    key: 'advance-allocate',
                    icon: <Wallet size={14} />,
                    label:
                      getInvoiceAdvanceCoveredBani(inv) > 0n
                        ? 'Gestionează avansul…'
                        : 'Acoperă din avans…',
                    onClick: () => {
                      closeMenuNow();
                      onOpenAdvanceAllocate(inv);
                    }
                  });
                }
                if (!canUploadAdvanceProof) {
                  primaryActions.push({
                    key: 'manual-attach',
                    icon: <FileUp size={14} />,
                    label: 'Am plătit deja — atașează dovada',
                    onClick: () => {
                      closeMenuNow();
                      onOpenManualAttach(inv);
                    }
                  });
                } else {
                  secondaryActions.push({
                    key: 'manual-attach',
                    icon: <FileUp size={14} />,
                    label: 'Am plătit deja — atașează dovada',
                    onClick: () => {
                      closeMenuNow();
                      onOpenManualAttach(inv);
                    }
                  });
                }

                if (primaryActions.length < 4) {
                  primaryActions.push({
                    key: 'lines',
                    icon: <FileText size={14} />,
                    label: 'Vezi liniile facturii',
                    onClick: () => {
                      closeMenuNow();
                      void toggleExpandLines(inv);
                    }
                  });
                } else {
                  secondaryActions.push({
                    key: 'lines',
                    icon: <FileText size={14} />,
                    label: 'Vezi liniile facturii',
                    onClick: () => {
                      closeMenuNow();
                      void toggleExpandLines(inv);
                    }
                  });
                }

                // Secondary actions behind "Mai multe"
                if (canRequestCashier && onRequestCashierAmount) {
                  secondaryActions.push({
                    key: 'request-cashier',
                    icon: <MessageSquare size={14} />,
                    label: 'Solicită suma casierului',
                    onClick: () => {
                      closeMenuNow();
                      onRequestCashierAmount(inv);
                    }
                  });
                }
                if (!isPersonalLocation) {
                  secondaryActions.push({
                    key: 'portal-paid-cashier',
                    icon: <MessageSquare size={14} />,
                    label: 'Deja pe portal — trimite casierului',
                    onClick: () => {
                      closeMenuNow();
                      onOpenPortalAlreadyPaidCashierOnly(inv);
                    }
                  });
                }
                if (canUseAsAdvanceSource && onOpenAdvanceCreateSource) {
                  secondaryActions.push({
                    key: 'create-advance-source',
                    icon: <Wallet size={14} />,
                    label: 'Folosește ca sursă de avans',
                    onClick: () => {
                      closeMenuNow();
                      onOpenAdvanceCreateSource(inv);
                    }
                  });
                }
                if (!isHideLocked && onSetInvoiceHidden) {
                  secondaryActions.push({
                    key: 'hide-external-fund',
                    icon: <Landmark size={14} />,
                    label: 'Plătită din alt fond (Conferință / alt cont)',
                    onClick: () => {
                      closeAndClearSelection();
                      void onSetInvoiceHidden(inv.id, true, 'Plătită din alt fond');
                    }
                  });
                  secondaryActions.push({
                    key: 'hide-inactive',
                    icon: <EyeOff size={14} />,
                    label: 'Ascunde — biserică inactivă',
                    onClick: () => {
                      closeAndClearSelection();
                      void onSetInvoiceHidden(
                        inv.id,
                        true,
                        'Biserică inactivă / nu o plătesc'
                      );
                    }
                  });
                }
              }

              return (
                <>
                  <div
                    style={{ position: 'fixed', inset: 0, zIndex: 1999 }}
                    onClick={closeMenuNow}
                  />
                  <div
                    className="menu-popover"
                    role="menu"
                    aria-label={`Acțiuni factura ${inv.invoiceNumber}`}
                    style={popoverStyle}
                    onClick={(e) => e.stopPropagation()}
                  >
                    {primaryActions.map((act) => (
                      <button
                        key={act.key}
                        type="button"
                        role="menuitem"
                        className="menu-item"
                        onClick={act.onClick}
                      >
                        {act.icon}
                        <span>{act.label}</span>
                      </button>
                    ))}

                    {secondaryActions.length > 0 ? (
                      <>
                        <div className="menu-divider" />
                        <button
                          type="button"
                          role="menuitem"
                          className="menu-item menu-more-toggle"
                          aria-expanded={openMenuMore}
                          onClick={() => setOpenMenuMore((prev) => !prev)}
                        >
                          <ChevronDown
                            size={14}
                            className={`menu-more-chevron ${openMenuMore ? 'is-open' : ''}`}
                          />
                          <span>{openMenuMore ? 'Mai puține' : 'Mai multe'}</span>
                        </button>

                        {openMenuMore ? (
                          <div className="menu-secondary-group">
                            {secondaryActions.map((act) => (
                              <button
                                key={act.key}
                                type="button"
                                role="menuitem"
                                className="menu-item"
                                onClick={act.onClick}
                              >
                                {act.icon}
                                <span>{act.label}</span>
                              </button>
                            ))}
                          </div>
                        ) : null}
                      </>
                    ) : null}
                  </div>
                </>
              );
            })(),
            document.body
          )
        : null}

      {openChurchMenu
        ? createPortal(
            (() => {
              const { group, churchIdx, anchorRect, hideableIds } = openChurchMenu;
              const loc = group.location;
              const canReorder = groupedByChurch.length > 1 && Boolean(onReorderLocations);
              const estimatedHeight = 260;
              const spaceBelow = window.innerHeight - anchorRect.bottom - 12;
              const openUpward = spaceBelow < estimatedHeight && anchorRect.top > estimatedHeight;
              const right = Math.max(12, window.innerWidth - anchorRect.right);
              const popoverStyle: React.CSSProperties = openUpward
                ? { right, bottom: Math.max(12, window.innerHeight - anchorRect.top + 6) }
                : { right, top: Math.max(12, Math.min(anchorRect.bottom + 6, window.innerHeight - 160)) };

              return (
                <>
                  <div
                    style={{ position: 'fixed', inset: 0, zIndex: 1999 }}
                    onClick={() => setOpenChurchMenu(null)}
                  />
                  <div
                    className="menu-popover"
                    role="menu"
                    aria-label={`Acțiuni biserică ${group.locationName}`}
                    style={popoverStyle}
                    onClick={(e) => e.stopPropagation()}
                  >
                    {loc && onToggleLocationExternalFund ? (
                      loc.rule !== 'SKIP_EXTERNAL_FUND' ? (
                        <button
                          type="button"
                          className="menu-item"
                          role="menuitem"
                          onClick={() => {
                            setOpenChurchMenu(null);
                            void onToggleLocationExternalFund(loc, true);
                          }}
                        >
                          <Landmark size={14} />
                          Exclude biserica (Alt fond / Conferință)
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="menu-item"
                          role="menuitem"
                          onClick={() => {
                            setOpenChurchMenu(null);
                            void onToggleLocationExternalFund(loc, false);
                          }}
                        >
                          <RotateCcw size={14} />
                          Readu biserica în „De plată”
                        </button>
                      )
                    ) : null}

                    {hideableIds.length > 0 && onSetInvoicesHiddenBulk ? (
                      <button
                        type="button"
                        className="menu-item"
                        role="menuitem"
                        onClick={() => {
                          setOpenChurchMenu(null);
                          setSelectedIds((prev) => {
                            const next = new Set(prev);
                            for (const id of hideableIds) next.delete(id);
                            return next;
                          });
                          void onSetInvoicesHiddenBulk(
                            hideableIds,
                            true,
                            'Biserică inactivă / nu o plătesc'
                          );
                        }}
                      >
                        <EyeOff size={14} />
                        Ascunde facturile afișate ({hideableIds.length})
                      </button>
                    ) : null}

                    {loc && onOpenAdvanceManageLocation ? (
                      <button
                        type="button"
                        className="menu-item"
                        role="menuitem"
                        onClick={() => {
                          setOpenChurchMenu(null);
                          onOpenAdvanceManageLocation({
                            portalAccountId: loc.portalAccountId,
                            consumptionId: loc.consumptionId,
                            locationName: group.locationName
                          });
                        }}
                      >
                        <Wallet size={14} />
                        Gestionează avansuri
                      </button>
                    ) : null}

                    {canReorder ? (
                      <>
                        <div className="menu-divider" />
                        <button
                          type="button"
                          className="menu-item"
                          role="menuitem"
                          disabled={churchIdx === 0}
                          onClick={() => {
                            setOpenChurchMenu(null);
                            reorderChurchesByIndex(churchIdx, churchIdx - 1);
                          }}
                        >
                          <ArrowUp size={14} />
                          Mută mai sus
                        </button>
                        <button
                          type="button"
                          className="menu-item"
                          role="menuitem"
                          disabled={churchIdx === groupedByChurch.length - 1}
                          onClick={() => {
                            setOpenChurchMenu(null);
                            reorderChurchesByIndex(churchIdx, churchIdx + 1);
                          }}
                        >
                          <ArrowDown size={14} />
                          Mută mai jos
                        </button>
                      </>
                    ) : null}

                    <div className="menu-divider" />
                    <button
                      type="button"
                      className="menu-item"
                      role="menuitem"
                      onClick={() => {
                        setOpenChurchMenu(null);
                        onGoToSettings();
                      }}
                    >
                      <Settings size={14} />
                      Configurează casierul în Setări
                    </button>
                  </div>
                </>
              );
            })(),
            document.body
          )
        : null}
    </div>
  );
};
