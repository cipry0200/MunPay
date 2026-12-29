import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, Info, Sparkles, X } from 'lucide-react';
import { computeAdvanceSourceBalance, getInvoiceNetToPayBani } from '@shared/advance';
import { toBucharestDateKey } from '@shared/date-ro';
import { NON_LOCKING_STATUSES } from '@shared/fsm';
import { MUNTENIA_CONFERENCE_BENEFICIARY, MUNTENIA_CONFERENCE_IBAN } from '@shared/iban';
import { baniToString, formatRon, stringToBani } from '@shared/money';
import { normalizeRoPhone, toWaDigits } from '@shared/phone';
import { DEFAULT_TEMPLATES, renderTemplate } from '@shared/templates';
import type {
  AdvanceAllocation,
  AdvanceCutoffMode,
  AdvanceReconciliation,
  AdvanceSource,
  AdvanceSourceKind,
  AppSettings,
  BackupExportResult,
  BackupImportPreview,
  BackupImportSummary,
  BackupMode,
  BatchItemProgress,
  BatchProofImportPreview,
  BatchProofImportResult,
  BatchRunProgress,
  BrowserDiscoveryResult,
  CashierMonthlyPdfExportResult,
  ChurchLocation,
  DashboardSnapshot,
  FormalityRegister,
  InvoiceLineItem,
  InvoiceRecord,
  LocationRule,
  ManualAttachCommitResult,
  ManualPdfInspection,
  MonthlyCommunityReport,
  PaymentTransfer,
  PortalAccountKind,
  PortalHistoryImportPreview,
  PortalHistoryImportProgressEvent,
  PortalHistoryImportResult,
  PortalHistoryScope,
  PreparedPaymentPreview,
  ReconciliationItem,
  ReportDateAxis,
  SourceAccountInfo,
  StatementCsvImportPreview,
  StatementCsvImportResult,
  StatementImportProgressEvent,
  SyncProgressEvent,
  UpdateSettingsInput,
  UploadAdvancePortalProofResult,
  VerifyAdvancePortalProofResult,
  WhatsAppMessageKind,
  WhatsAppMode,
  WhatsAppSessionStatus
} from '@shared/types';
import { AlocaAvansModal, type AlocaAvansModalMode } from './components/AlocaAvansModal';
import { BackupModal } from './components/BackupModal';
import { BatchImportModal } from './components/BatchImportModal';
import { CloseGuardModal } from './components/CloseGuardModal';
import { PortalHistoryImportModal } from './components/PortalHistoryImportModal';
import { RaportModal } from './components/RaportModal';
import { RecoverProofModal } from './components/RecoverProofModal';
import { SolicitaSumaModal } from './components/SolicitaSumaModal';
import { Sidebar, type NavTab } from './components/Sidebar';
import {
  buildDemoBatchProofPreview,
  buildDemoCommunityReport,
  buildDemoDiagnostics,
  buildDemoManualInspection,
  buildDemoPreparedPreviews,
  buildDemoStatementCsvPreview,
  createInitialDemoBundle,
  getDemoInvoiceLines,
  type DemoStateBundle
} from './demo/demoData';
import { FacturiScreen } from './screens/FacturiScreen';
import { IstoricDoveziScreen } from './screens/IstoricDoveziScreen';
import { OnboardingSheet } from './screens/OnboardingSheet';
import { PlataAsistataSheet, type AssistedSheetMode } from './screens/PlataAsistataSheet';
import { SetariScreen, type ThemeChoice } from './screens/SetariScreen';
import { classifyStartBatchCatchOutcome } from './utils/batch-catch-state';
import {
  formatBatchAdvanceAllocationSummaryRo,
  recomputeDemoInvoicesWithAdvances as recomputeDemoInvoicesWithAdvancesHelper
} from './utils/advance-helpers';
import { detectPlatform, splitFriendlyError } from './utils/formatters';
import {
  createCoalescedRefreshController,
  type CoalescedRefreshController
} from './utils/refresh-controller';

interface ToastItem {
  id: number;
  tone: 'info' | 'success';
  text: string;
}

const EMPTY_SNAPSHOT: DashboardSnapshot = {
  portalAccounts: [],
  locations: [],
  invoices: [],
  attentionItems: [],
  totalPayableBani: '0',
  totalDashboardBalanceBani: '0',
  allBalancesReconciled: true,
  truncatedLocationIds: [],
  lastAnafSyncAt: null,
  lastLocalSyncAt: null,
  needsKeychainReauth: false,
  hasCompletedOnboarding: false,
  postRestoreSyncRequired: false,
  postRestoreSyncReasonRo: null
};

const EMPTY_SETTINGS: AppSettings = {
  defaultSourceIban: '',
  defaultSourceLabel: '',
  allowedConferenceIbans: ['RO98RNCB0074029236240001'],
  amountWarningBani: '50000',
  amountHardBlockBani: '1500000',
  whatsappMode: 'wa_me_manual',
  whatsappAutoSendTosAccepted: false,
  customBrowserPath: '',
  remoteManifestEnabled: true,
  remoteManifestUrl: '',
  proofTemplateTu: DEFAULT_TEMPLATES.proof.tu,
  proofTemplatePolite: DEFAULT_TEMPLATES.proof.dumneavoastra,
  reimbursementTemplateTu: DEFAULT_TEMPLATES.reimbursement.tu,
  reimbursementTemplatePolite: DEFAULT_TEMPLATES.reimbursement.dumneavoastra,
  hasStoredGeorgeUserId: false,
  hasCompletedOnboarding: false,
  invoicesGroupBy: 'churches',
  locationOrderByAccount: {},
  manifestVersion: '1.0.0',
  manifestGeorgeReady: false,
  postRestoreSyncRequired: false,
  postRestoreSyncReasonRo: null,
  lastRestoredBackupAt: null,
  localProofRetentionDays: 30
};

function hasBridge(): boolean {
  return typeof window !== 'undefined' && typeof window.api !== 'undefined';
}

function formatProvenPaymentDate(bankConfirmedAt: string | null | undefined): string {
  if (!bankConfirmedAt || !bankConfirmedAt.trim()) {
    return 'conform dovezii atașate';
  }
  return toBucharestDateKey(bankConfirmedAt) ?? 'conform dovezii atașate';
}

export const App: React.FC = () => {
  const platform = useMemo(() => detectPlatform(), []);
  const [activeTab, setActiveTab] = useState<NavTab>('facturi');
  const [theme, setTheme] = useState<ThemeChoice>(() => {
    try {
      const saved = window.localStorage.getItem('um:theme');
      if (saved === 'light' || saved === 'dark' || saved === 'system') return saved;
    } catch {
      // ignore
    }
    return 'system';
  });

  // Demo mode vs real IPC data
  const [isDemoMode, setIsDemoMode] = useState<boolean>(() => !hasBridge());
  const [demoBundle, setDemoBundle] = useState<DemoStateBundle>(() => createInitialDemoBundle());
  const demoStopRequestedRef = useRef(false);

  // Real data state
  const [realSnapshot, setRealSnapshot] = useState<DashboardSnapshot>(EMPTY_SNAPSHOT);
  const [realSettings, setRealSettings] = useState<AppSettings>(EMPTY_SETTINGS);
  const [realTransfers, setRealTransfers] = useState<PaymentTransfer[]>([]);
  const [realSourceAccounts, setRealSourceAccounts] = useState<SourceAccountInfo[]>([]);
  const [realBrowserStatus, setRealBrowserStatus] = useState<BrowserDiscoveryResult | null>(null);
  const [initialLoaded, setInitialLoaded] = useState<boolean>(() => !hasBridge());

  // Transient UI states
  const [syncing, setSyncing] = useState(false);
  const [syncProgress, setSyncProgress] = useState<SyncProgressEvent | null>(null);
  const [importProgress, setImportProgress] = useState<StatementImportProgressEvent | null>(null);
  const [whatsappStatus, setWhatsappStatus] = useState<WhatsAppSessionStatus | null>(null);
  const [activeBatch, setActiveBatch] = useState<BatchRunProgress | null>(null);
  const [assistedSheet, setAssistedSheet] = useState<AssistedSheetMode | null>(null);
  const [selectedSourceIban, setSelectedSourceIban] = useState<string>('');
  const [discoveringAccounts, setDiscoveringAccounts] = useState(false);
  const [startingBatch, setStartingBatch] = useState(false);
  const [busyTransferId, setBusyTransferId] = useState<string | null>(null);
  const [waActionBusyId, setWaActionBusyId] = useState<string | null>(null);
  const [selectionClearToken, setSelectionClearToken] = useState(0);
  const [focusInvoiceRequest, setFocusInvoiceRequest] = useState<{
    invoiceRecordId: string;
    nonce: number;
  } | null>(null);
  const refreshControllerRef = useRef<CoalescedRefreshController<DashboardSnapshot> | null>(null);

  const handleJumpToInvoice = useCallback((invoiceRecordId: string) => {
    setFocusInvoiceRequest({ invoiceRecordId, nonce: Date.now() });
    setActiveTab('facturi');
  }, []);

  // Manual PDF Attach state
  const [manualInspection, setManualInspection] = useState<ManualPdfInspection | null>(null);
  const [inspectingManual, setInspectingManual] = useState(false);
  const [committingManual, setCommittingManual] = useState(false);

  // Modals & notifications
  const [backupModalMode, setBackupModalMode] = useState<'export' | 'import' | null>(null);
  const [recoverProofTransfer, setRecoverProofTransfer] = useState<PaymentTransfer | null>(null);
  const [batchImportOpen, setBatchImportOpen] = useState(false);
  const [portalHistoryImportOpen, setPortalHistoryImportOpen] = useState(false);
  const [portalHistoryProgress, setPortalHistoryProgress] =
    useState<PortalHistoryImportProgressEvent | null>(null);
  const [reportModalOpen, setReportModalOpen] = useState(false);
  const [advanceModalMode, setAdvanceModalMode] = useState<AlocaAvansModalMode | null>(null);
  const [autoOpenAddPortalToken, setAutoOpenAddPortalToken] = useState(0);
  const [solicitaSumaInvoice, setSolicitaSumaInvoice] = useState<InvoiceRecord | null>(null);
  const [cashierRequestLog, setCashierRequestLog] = useState<Record<string, string>>(() => {
    try {
      const raw = window.localStorage.getItem('um:cashier-request-log');
      return raw ? (JSON.parse(raw) as Record<string, string>) : {};
    } catch {
      return {};
    }
  });
  const [closeGuardReason, setCloseGuardReason] = useState<string | null>(null);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastIdRef = useRef(1);

  const snapshot = useMemo<DashboardSnapshot>(() => {
    if (!isDemoMode) return realSnapshot;
    const placeholderAccountsCount = demoBundle.snapshot.portalAccounts.filter(
      (a) => a.email.trim().toLowerCase() === 'importat@local.invalid'
    ).length;
    return {
      ...demoBundle.snapshot,
      placeholderAccountsCount
    };
  }, [isDemoMode, realSnapshot, demoBundle.snapshot]);

  const settings = isDemoMode ? demoBundle.settings : realSettings;
  const transfers = isDemoMode ? demoBundle.transfers : realTransfers;
  const sourceAccounts = isDemoMode ? demoBundle.sourceAccounts : realSourceAccounts;
  const browserStatus = isDemoMode ? demoBundle.browserStatus : realBrowserStatus;

  const activePortalAccountId = useMemo<string | null>(() => {
    const accounts = snapshot.portalAccounts;
    if (accounts.length === 0) return null;
    const savedId = settings.activePortalAccountId;
    if (savedId && accounts.some((a) => a.id === savedId)) {
      return savedId;
    }
    return accounts.find((a) => a.kind === 'biserici')?.id ?? accounts[0]!.id;
  }, [snapshot.portalAccounts, settings.activePortalAccountId]);

  const scopedSnapshot = useMemo<DashboardSnapshot>(() => {
    const activeAccount = activePortalAccountId
      ? snapshot.portalAccounts.find((a) => a.id === activePortalAccountId) ?? null
      : null;

    if (!activeAccount) {
      return snapshot;
    }

    const activeSyncTimestamps = {
      lastAnafSyncAt: activeAccount.lastAnafSyncAt ?? null,
      lastLocalSyncAt: activeAccount.lastSyncAt ?? null
    };

    if (snapshot.portalAccounts.length < 2) {
      return {
        ...snapshot,
        ...activeSyncTimestamps
      };
    }

    const invoices = snapshot.invoices.filter(
      (i) => i.portalAccountId === activeAccount.id
    );
    const locations = snapshot.locations.filter(
      (l) => l.portalAccountId === activeAccount.id
    );
    const attentionItems = snapshot.attentionItems.filter(
      (a) => a.portalAccountId === activeAccount.id
    );
    const advanceSources = (snapshot.advanceSources ?? []).filter(
      (s) => s.portalAccountId === activeAccount.id
    );
    const activeSourceIds = new Set(advanceSources.map((s) => s.id));
    const advanceAllocations = (snapshot.advanceAllocations ?? []).filter(
      (a) => a.portalAccountId === activeAccount.id
    );
    const advanceReconciliations = (snapshot.advanceReconciliations ?? []).filter((r) =>
      activeSourceIds.has(r.advanceSourceId)
    );
    const totalPayableBani = baniToString(
      invoices
        .filter(
          (i) =>
            i.classification === 'PAYABLE' &&
            !i.isPaid &&
            !i.activeTransferId &&
            !i.isHidden &&
            !i.advanceOverAllocated &&
            !i.advanceDoubleCountingConflict &&
            i.advancePortalUploadState !== 'pending_uncertain' &&
            getInvoiceNetToPayBani(i) > 0n
        )
        .reduce((acc, i) => acc + getInvoiceNetToPayBani(i), 0n)
    );
    const totalDashboardBalanceBani = baniToString(
      locations.reduce((acc, l) => acc + stringToBani(l.dashboardBalanceBani), 0n)
    );
    return {
      ...snapshot,
      ...activeSyncTimestamps,
      locations,
      invoices,
      attentionItems,
      advanceSources,
      advanceAllocations,
      advanceReconciliations,
      totalPayableBani,
      totalDashboardBalanceBani,
      allBalancesReconciled: locations.every((l) => l.balanceReconciled)
    };
  }, [snapshot, activePortalAccountId]);

  const attentionCountByAccountId = useMemo<Record<string, number>>(() => {
    const map: Record<string, number> = {};
    for (const item of snapshot.attentionItems) {
      map[item.portalAccountId] = (map[item.portalAccountId] ?? 0) + 1;
    }
    return map;
  }, [snapshot.attentionItems]);

  const handleSelectPortalAccount = useCallback(
    (accountId: string) => {
      setSelectionClearToken((t) => t + 1);
      if (isDemoMode) {
        setDemoBundle((prev) => ({
          ...prev,
          settings: { ...prev.settings, activePortalAccountId: accountId }
        }));
        return;
      }
      setRealSettings((prev) => ({ ...prev, activePortalAccountId: accountId }));
      if (hasBridge()) {
        void window.api
          .updateSettings({ activePortalAccountId: accountId })
          .then((next) => setRealSettings(next))
          .catch(() => undefined);
      }
    },
    [isDemoMode]
  );

  const importablePortalPaidCount = useMemo(() => {
    const activeKeys = new Set<string>();
    for (const tr of transfers) {
      if (!(NON_LOCKING_STATUSES as readonly string[]).includes(tr.status)) {
        activeKeys.add(`${tr.portalAccountId}:${tr.consumptionId}:${tr.invoiceId}`);
      }
    }
    let count = 0;
    for (const inv of scopedSnapshot.invoices) {
      if (!inv.isPaid || inv.isHidden) continue;
      const paid = stringToBani(inv.paidAmountBani);
      const suma = stringToBani(inv.sumaBani);
      if (paid <= 0n && suma <= 0n) continue;
      if (!activeKeys.has(`${inv.portalAccountId}:${inv.consumptionId}:${inv.invoiceId}`)) {
        count++;
      }
    }
    return count;
  }, [scopedSnapshot.invoices, transfers]);

  const realSnapshotRef = useRef<DashboardSnapshot>(realSnapshot);
  realSnapshotRef.current = realSnapshot;
  const realSettingsRef = useRef<AppSettings>(realSettings);
  realSettingsRef.current = realSettings;
  const realTransfersRef = useRef<PaymentTransfer[]>(realTransfers);
  realTransfersRef.current = realTransfers;

  const buildCompletedRealBatchSheet = useCallback(
    (
      prog: BatchRunProgress,
      snap: DashboardSnapshot,
      cfg: AppSettings,
      transferList: PaymentTransfer[]
    ): AssistedSheetMode => {
      const onlyItem = prog.totalCount === 1 ? prog.items[0] : undefined;
      if (onlyItem && onlyItem.status === 'PORTAL_UPLOADED') {
        const matchedTransfer = transferList.find((t) => t.id === onlyItem.transferId);
        const matchedInvoice = snap.invoices.find((i) => i.id === onlyItem.invoiceRecordId);
        const loc =
          (matchedTransfer
            ? snap.locations.find(
                (l) =>
                  l.portalAccountId === matchedTransfer.portalAccountId &&
                  l.consumptionId === matchedTransfer.consumptionId
              )
            : undefined) ??
          (matchedInvoice
            ? snap.locations.find(
                (l) =>
                  l.portalAccountId === matchedInvoice.portalAccountId &&
                  l.consumptionId === matchedInvoice.consumptionId
              )
            : undefined) ??
          snap.locations.find((l) => l.name === onlyItem.locationName);

        const isPersonal = loc?.rule === 'PERSONAL_NO_CASHIER';
        const phoneE164 = loc?.cashierPhoneE164?.trim() ?? '';
        const skippedByUser = Boolean(
          onlyItem.whatsappSkippedByUser ||
            matchedTransfer?.skipWhatsApp ||
            matchedTransfer?.whatsappMode === 'skipped_user'
        );

        if (skippedByUser) {
          return {
            kind: 'completed',
            headlineRo: 'Plată finalizată și dovadă încărcată',
            detailRo:
              'Dovada a fost încărcată pe portal și arhivată local. Nu s-a pregătit mesaj WhatsApp, conform opțiunii alese.',
            pdfPath: onlyItem.archivedPdfPath,
            amountBani: onlyItem.amountBani
          };
        }

        if (!isPersonal && (onlyItem.errorCode === 'CASHIER_PHONE_MISSING' || !phoneE164)) {
          return {
            kind: 'completed',
            headlineRo: 'Plată finalizată și dovadă încărcată',
            detailRo:
              'Dovada a fost încărcată pe portal și arhivată local. Trimiterea pe WhatsApp a fost omisă (lipsește numărul casierului).',
            pdfPath: onlyItem.archivedPdfPath,
            amountBani: onlyItem.amountBani,
            transferIdForSkipWhatsApp: onlyItem.transferId || null
          };
        }

        if (!isPersonal && cfg.whatsappMode === 'wa_me_manual' && phoneE164 && loc) {
          const template = loc.sendReimbursementTemplate
            ? loc.formality === 'tu'
              ? cfg.reimbursementTemplateTu
              : cfg.reimbursementTemplatePolite
            : loc.formality === 'tu'
              ? cfg.proofTemplateTu
              : cfg.proofTemplatePolite;
          const refText =
            matchedTransfer?.paymentReference ||
            `${onlyItem.providerName}/${onlyItem.invoiceNumber}`;
          const msg = renderTemplate(template, {
            casier: loc.cashierName || 'Casier',
            biserica: onlyItem.locationName,
            furnizor: onlyItem.providerName,
            nrFactura: onlyItem.invoiceNumber,
            suma: formatRon(onlyItem.amountBani),
            dataPlata: formatProvenPaymentDate(matchedTransfer?.bankConfirmedAt),
            referinta: refText,
            nrOrdin: matchedTransfer?.bankOrderId ?? undefined
          });
          let waMeUrl: string | null = null;
          try {
            waMeUrl = `https://wa.me/${toWaDigits(phoneE164)}?text=${encodeURIComponent(msg)}`;
          } catch {
            waMeUrl = null;
          }
          return {
            kind: 'whatsapp_safe',
            transferId: onlyItem.transferId,
            locationName: onlyItem.locationName,
            cashierName: loc.cashierName || 'Casier',
            cashierPhone: phoneE164,
            messageText: msg,
            waMeUrl,
            pdfPath: onlyItem.archivedPdfPath
          };
        }
      }

      const firstDone = prog.items.find((i) => i.archivedPdfPath);
      return {
        kind: 'completed',
        headlineRo:
          prog.totalCount === 1
            ? 'Plată finalizată și dovadă salvată'
            : `${prog.items.filter((i) => i.step === 'done').length} din ${prog.totalCount} plăți finalizate`,
        detailRo: prog.detailRo,
        pdfPath: firstDone?.archivedPdfPath ?? null,
        amountBani: onlyItem?.amountBani
      };
    },
    []
  );

  const showToast = useCallback((text: string, tone: 'info' | 'success' = 'success') => {
    const id = toastIdRef.current++;
    setToasts((prev) => [...prev.slice(-2), { id, tone, text }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 3400);
  }, []);

  // Apply theme attribute
  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'system') {
      root.removeAttribute('data-theme');
    } else {
      root.setAttribute('data-theme', theme);
    }
    try {
      window.localStorage.setItem('um:theme', theme);
    } catch {
      // ignore
    }
  }, [theme]);

  // Keep selectedSourceIban synced to settings default
  useEffect(() => {
    if (settings.defaultSourceIban) {
      setSelectedSourceIban(settings.defaultSourceIban);
    }
  }, [settings.defaultSourceIban]);

  const getRefreshController = useCallback((): CoalescedRefreshController<DashboardSnapshot> => {
    if (!refreshControllerRef.current) {
      refreshControllerRef.current = createCoalescedRefreshController({
        fetchFullState: async () => {
          const [snap, cfg, list, browser, batch] = await Promise.all([
            window.api.getDashboardSnapshot(),
            window.api.getSettings(),
            window.api.listTransfers(),
            window.api.checkBrowser(),
            window.api.getActiveBatch()
          ]);
          return {
            snapshot: snap,
            settings: cfg,
            transfers: list,
            browser,
            batch
          };
        },
        fetchTransfers: () => window.api.listTransfers(),
        applyFullState: ({ snapshot: snap, settings: cfg, browser, batch }) => {
          realSnapshotRef.current = snap;
          realSettingsRef.current = cfg;
          setRealSnapshot(snap);
          setRealSettings(cfg);
          setRealBrowserStatus(browser);
          setActiveBatch(batch);
        },
        applySnapshot: (snap) => {
          realSnapshotRef.current = snap;
          setRealSnapshot(snap);
        },
        applyTransfers: (list) => {
          realTransfersRef.current = list;
          setRealTransfers(list);
        },
        onError: (err) => {
          showToast(
            splitFriendlyError(err, 'Nu am putut încărca datele locale.').messageRo,
            'info'
          );
        },
        onFinally: () => {
          setInitialLoaded(true);
        }
      });
    }
    return refreshControllerRef.current;
  }, [showToast]);

  const refreshRealState = useCallback(async (): Promise<DashboardSnapshot | null> => {
    if (!hasBridge()) return null;
    return getRefreshController().refresh();
  }, [getRefreshController]);

  // Initial load + real event subscriptions
  useEffect(() => {
    if (!hasBridge()) return;
    void refreshRealState();

    const unsubDashboard =
      typeof window.api.onDashboardUpdated === 'function'
        ? window.api.onDashboardUpdated((snap) => {
            getRefreshController().onDashboardEvent(snap);
          })
        : () => undefined;
    const unsubSync = window.api.onSyncProgress((evt) => {
      setSyncProgress(evt);
    });
    const unsubImport =
      typeof window.api.onImportProgress === 'function'
        ? window.api.onImportProgress((evt) => {
            setImportProgress(evt);
            if (evt.phase === 'done') {
              window.setTimeout(() => {
                setImportProgress((cur) => (cur?.phase === 'done' ? null : cur));
              }, 700);
            }
          })
        : () => undefined;
    const unsubBatch = window.api.onBatchProgress((prog) => {
      setActiveBatch(prog);
      setAssistedSheet((prev) => {
        if (prev?.kind === 'george_running' || prev?.kind === 'george_safety') {
          if (prog.phase === 'completed') {
            return buildCompletedRealBatchSheet(
              prog,
              realSnapshotRef.current,
              realSettingsRef.current,
              realTransfersRef.current
            );
          }
          return { kind: 'george_running', progress: prog };
        }
        return prev;
      });
      if (prog.phase === 'completed' || prog.phase === 'halted') {
        void refreshRealState();
      }
    });
    const unsubWa = window.api.onWhatsAppStatus((status) => {
      setWhatsappStatus(status);
    });
    const unsubClose = window.api.onCloseGuardRequested((payload) => {
      setCloseGuardReason(payload.reasonRo);
    });
    const unsubPortalHistory =
      typeof window.api.onPortalHistoryImportProgress === 'function'
        ? window.api.onPortalHistoryImportProgress((evt) => {
            setPortalHistoryProgress(evt);
            if (evt.stage === 'done') {
              window.setTimeout(() => {
                setPortalHistoryProgress((cur) => (cur?.stage === 'done' ? null : cur));
              }, 700);
            }
          })
        : () => undefined;

    return () => {
      unsubDashboard();
      unsubSync();
      unsubImport();
      unsubBatch();
      unsubWa();
      unsubClose();
      unsubPortalHistory();
    };
  }, [buildCompletedRealBatchSheet, getRefreshController, refreshRealState]);

  // Escape key closes non-running modals cleanly
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key !== 'Escape') return;
      if (portalHistoryImportOpen) {
        return;
      }
      if (solicitaSumaInvoice) {
        setSolicitaSumaInvoice(null);
      } else if (reportModalOpen) {
        setReportModalOpen(false);
      } else if (batchImportOpen) {
        setBatchImportOpen(false);
      } else if (recoverProofTransfer) {
        setRecoverProofTransfer(null);
      } else if (backupModalMode) {
        setBackupModalMode(null);
      } else if (assistedSheet && assistedSheet.kind !== 'george_running') {
        setAssistedSheet(null);
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    assistedSheet,
    backupModalMode,
    batchImportOpen,
    recoverProofTransfer,
    reportModalOpen,
    solicitaSumaInvoice,
    portalHistoryImportOpen
  ]);

  // ==================== ACTIONS ====================

  const activePortalAccount = useMemo(() => {
    if (!activePortalAccountId) return null;
    return snapshot.portalAccounts.find((a) => a.id === activePortalAccountId) ?? null;
  }, [snapshot.portalAccounts, activePortalAccountId]);

  const handleSync = useCallback(
    async (overridePortalAccountId?: string) => {
      const targetAccountId = overridePortalAccountId ?? activePortalAccountId ?? undefined;
      setSyncing(true);
      setSyncProgress({
        portalAccountId: targetAccountId ?? 'all',
        stage: 'auth',
        messageRo: 'Se verifică facturile pe muntenia.e-utilitati.ro…'
      });
      try {
        if (isDemoMode) {
          await new Promise((r) => window.setTimeout(r, 700));
          const nowIso = new Date().toISOString();
          setDemoBundle((prev) => ({
            ...prev,
            snapshot: {
              ...prev.snapshot,
              portalAccounts: prev.snapshot.portalAccounts.map((a) =>
                !targetAccountId || a.id === targetAccountId ? { ...a, lastSyncAt: nowIso } : a
              ),
              lastLocalSyncAt: nowIso,
              postRestoreSyncRequired: false,
              postRestoreSyncReasonRo: null
            },
            settings: {
              ...prev.settings,
              postRestoreSyncRequired: false,
              postRestoreSyncReasonRo: null
            }
          }));
          showToast('Lista de facturi demonstrative a fost actualizată.');
          return;
        }
        const nextSnap = await window.api.syncInvoices(targetAccountId);
        setRealSnapshot(nextSnap);
        showToast('Facturile au fost actualizate.');
      } catch (err) {
        const friendly = splitFriendlyError(
          err,
          'Nu am putut actualiza facturile. Verifică conexiunea la internet și datele portalului.'
        );
        setAssistedSheet({
          kind: 'error',
          titleRo: 'Actualizarea facturilor nu a reușit',
          messageRo: friendly.messageRo,
          technical: friendly.technical,
          isPostPayment: false,
          retryLabel: 'Încearcă din nou',
          retryAction: () => {
            setAssistedSheet(null);
            void handleSync(targetAccountId);
          }
        });
      } finally {
        setSyncing(false);
        setSyncProgress(null);
      }
    },
    [activePortalAccountId, isDemoMode, showToast]
  );

  const handleConnectPortalAccount = useCallback(
    async (portalAccountId: string) => {
      if (isDemoMode) {
        const now = new Date().toISOString();
        setDemoBundle((prev) => ({
          ...prev,
          settings: { ...prev.settings, activePortalAccountId: portalAccountId },
          snapshot: {
            ...prev.snapshot,
            portalAccounts: prev.snapshot.portalAccounts.map((a) =>
              a.id === portalAccountId ? { ...a, lastSyncAt: now, lastAnafSyncAt: now } : a
            )
          }
        }));
        showToast('Cont conectat și sincronizat (mod demonstrativ).');
        return;
      }

      const acc = realSnapshotRef.current.portalAccounts.find((a) => a.id === portalAccountId);
      setRealSettings((prev) => ({ ...prev, activePortalAccountId: portalAccountId }));
      setSyncing(true);
      setSyncProgress({
        portalAccountId,
        stage: 'auth',
        messageRo: 'Se deschide Chrome pentru conectarea la muntenia.e-utilitati.ro…'
      });
      try {
        await window.api
          .updateSettings({ activePortalAccountId: portalAccountId })
          .then((cfg) => setRealSettings(cfg))
          .catch(() => undefined);
        const nextSnap = await window.api.syncInvoices(portalAccountId);
        setRealSnapshot(nextSnap);
        showToast(
          acc
            ? `Contul „${acc.label}” a fost conectat și sincronizat.`
            : 'Contul a fost conectat și sincronizat.'
        );
      } catch (err) {
        await refreshRealState();
        const friendly = splitFriendlyError(
          err,
          'Nu am putut finaliza conectarea la portal. Poți încerca din nou oricând.'
        );
        throw new Error(friendly.messageRo);
      } finally {
        setSyncing(false);
        setSyncProgress(null);
      }
    },
    [isDemoMode, refreshRealState, showToast]
  );

  const handleSavePortalAccount = useCallback(
    async (input: {
      id?: string;
      label: string;
      email: string;
      password?: string;
      kind: PortalAccountKind;
    }) => {
      if (isDemoMode) {
        const normalizedEmail = input.email.trim().toLowerCase();
        const duplicate = demoBundle.snapshot.portalAccounts.find(
          (a) => a.id !== input.id && a.email.trim().toLowerCase() === normalizedEmail
        );
        if (duplicate) {
          throw new Error(
            `Emailul „${input.email.trim()}” este deja configurat pentru contul „${duplicate.label}”.`
          );
        }
        const now = new Date().toISOString();
        const newId = `demo-acc-${Date.now()}`;
        setDemoBundle((prev) => {
          const exists = prev.snapshot.portalAccounts.some((a) => a.id === input.id);
          const nextAccounts = exists
            ? prev.snapshot.portalAccounts.map((a) =>
                a.id === input.id
                  ? {
                      ...a,
                      label: input.label,
                      email: input.email,
                      kind: input.kind,
                      hasStoredPassword: Boolean(input.password) || a.hasStoredPassword,
                      updatedAt: now
                    }
                  : a
              )
            : [
                ...prev.snapshot.portalAccounts,
                {
                  id: newId,
                  label: input.label,
                  email: input.email,
                  kind: input.kind,
                  hasStoredPassword: true,
                  lastSyncAt: now,
                  lastAnafSyncAt: now,
                  createdAt: now,
                  updatedAt: now
                }
              ];
          return {
            ...prev,
            settings: exists
              ? prev.settings
              : { ...prev.settings, activePortalAccountId: newId },
            snapshot: { ...prev.snapshot, portalAccounts: nextAccounts }
          };
        });
        showToast('Cont portal salvat (mod demonstrativ).');
        return;
      }

      const prevAccount = input.id
        ? realSnapshotRef.current.portalAccounts.find((a) => a.id === input.id)
        : undefined;
      const isNew = !prevAccount;
      const emailChanged = Boolean(
        prevAccount && prevAccount.email.trim().toLowerCase() !== input.email.trim().toLowerCase()
      );
      const shouldSyncNow = isNew || emailChanged || Boolean(input.password);

      const saved = await window.api.savePortalAccount(input);

      if (isNew) {
        setRealSettings((prev) => ({ ...prev, activePortalAccountId: saved.id }));
        await window.api
          .updateSettings({ activePortalAccountId: saved.id })
          .then((cfg) => setRealSettings(cfg))
          .catch(() => undefined);
      }

      if (!shouldSyncNow) {
        await refreshRealState();
        showToast('Modificările contului au fost salvate.');
        return;
      }

      setSyncing(true);
      setSyncProgress({
        portalAccountId: saved.id,
        stage: 'auth',
        messageRo: 'Se salvează contul criptat și se deschide Chrome…'
      });
      try {
        const nextSnap = await window.api.syncInvoices(saved.id);
        setRealSnapshot(nextSnap);
        showToast(`Contul „${saved.label}” a fost conectat și sincronizat.`);
      } catch (err) {
        await refreshRealState();
        const friendly = splitFriendlyError(
          err,
          'Conectarea la portal nu s-a finalizat.'
        );
        return {
          savedAccountId: saved.id,
          syncErrorRo: `Contul „${saved.label}” a fost salvat criptat, dar conectarea nu a reușit acum: ${friendly.messageRo} Apasă „Conectează acum” pentru a încerca din nou, fără să reintroduci parola.`
        };
      } finally {
        setSyncing(false);
        setSyncProgress(null);
      }
    },
    [demoBundle.snapshot.portalAccounts, isDemoMode, refreshRealState, showToast]
  );

  const handleDeletePortalAccount = useCallback(
    async (portalAccountId: string) => {
      if (isDemoMode) {
        setDemoBundle((prev) => {
          const remaining = prev.snapshot.portalAccounts.filter((a) => a.id !== portalAccountId);
          const nextActiveId =
            prev.settings.activePortalAccountId === portalAccountId
              ? (remaining.find((a) => a.kind === 'biserici')?.id ?? remaining[0]?.id ?? null)
              : prev.settings.activePortalAccountId;
          return {
            ...prev,
            settings: { ...prev.settings, activePortalAccountId: nextActiveId },
            snapshot: { ...prev.snapshot, portalAccounts: remaining }
          };
        });
        showToast('Cont șters din modul demonstrativ.', 'info');
        return;
      }
      const wasActive =
        activePortalAccountId === portalAccountId ||
        realSettingsRef.current.activePortalAccountId === portalAccountId;
      await window.api.deletePortalAccount(portalAccountId);
      if (wasActive) {
        const remaining = realSnapshotRef.current.portalAccounts.filter(
          (a) => a.id !== portalAccountId
        );
        const nextActiveId =
          remaining.find((a) => a.kind === 'biserici')?.id ?? remaining[0]?.id ?? null;
        await window.api
          .updateSettings({ activePortalAccountId: nextActiveId })
          .then((cfg) => setRealSettings(cfg))
          .catch(() => undefined);
      }
      await refreshRealState();
      showToast('Contul a fost eliminat.', 'info');
    },
    [activePortalAccountId, isDemoMode, refreshRealState, showToast]
  );

  const handleUpdateLocation = useCallback(
    async (
      input: {
        portalAccountId: string;
        consumptionId: string;
        rule: LocationRule;
        cashierName: string;
        cashierPhone: string;
        formality: FormalityRegister;
        sendReimbursementTemplate: boolean;
      },
      options?: { silent?: boolean }
    ) => {
      if (isDemoMode) {
        const e164 = input.cashierPhone.trim()
          ? normalizeRoPhone(input.cashierPhone) ?? ''
          : '';
        setDemoBundle((prev) => ({
          ...prev,
          snapshot: {
            ...prev.snapshot,
            locations: prev.snapshot.locations.map((l) =>
              l.portalAccountId === input.portalAccountId &&
              l.consumptionId === input.consumptionId
                ? {
                    ...l,
                    rule: input.rule,
                    cashierName: input.cashierName,
                    cashierPhoneE164: e164,
                    formality: input.formality,
                    sendReimbursementTemplate: input.sendReimbursementTemplate,
                    updatedAt: new Date().toISOString()
                  }
                : l
            )
          }
        }));
        if (!options?.silent) showToast('Setările bisericii au fost salvate.');
        return;
      }
      await window.api.updateLocationConfig(input);
      await refreshRealState();
      if (!options?.silent) showToast('Setările bisericii au fost salvate.');
    },
    [isDemoMode, refreshRealState, showToast]
  );

  const handleToggleLocationExternalFund = useCallback(
    async (location: ChurchLocation, exclude: boolean) => {
      const account = snapshot.portalAccounts.find((a) => a.id === location.portalAccountId);
      const nextRule: LocationRule = exclude
        ? 'SKIP_EXTERNAL_FUND'
        : account?.kind === 'personal'
          ? 'PERSONAL_NO_CASHIER'
          : 'BANK_TRANSFER';
      try {
        await handleUpdateLocation(
          {
            portalAccountId: location.portalAccountId,
            consumptionId: location.consumptionId,
            rule: nextRule,
            cashierName: location.cashierName,
            cashierPhone: location.cashierPhoneE164,
            formality: location.formality,
            sendReimbursementTemplate: location.sendReimbursementTemplate
          },
          { silent: true }
        );
        showToast(
          exclude
            ? `„${location.name}” a fost exclusă din „De plată” (Alt fond / Conferință).`
            : `„${location.name}” a revenit în „De plată”.`,
          exclude ? 'info' : 'success'
        );
      } catch (err) {
        showToast(
          splitFriendlyError(err, 'Nu am putut actualiza setarea bisericii.').messageRo,
          'info'
        );
      }
    },
    [handleUpdateLocation, showToast, snapshot.portalAccounts]
  );

  const handleChangeInvoicesGroupBy = useCallback(
    (mode: 'churches' | 'months') => {
      if (isDemoMode) {
        setDemoBundle((prev) => ({
          ...prev,
          settings: { ...prev.settings, invoicesGroupBy: mode }
        }));
        return;
      }
      setRealSettings((prev) => ({ ...prev, invoicesGroupBy: mode }));
      if (hasBridge()) {
        void window.api
          .updateSettings({ invoicesGroupBy: mode })
          .then((next) => setRealSettings(next))
          .catch((err) =>
            showToast(
              splitFriendlyError(err, 'Nu am putut salva modul de grupare.').messageRo,
              'info'
            )
          );
      }
    },
    [isDemoMode, showToast]
  );

  const handleReorderLocations = useCallback(
    (orderedConsumptionIds: string[]) => {
      if (!activePortalAccountId || orderedConsumptionIds.length === 0) return;
      const accountLocations = snapshot.locations.filter(
        (l) => l.portalAccountId === activePortalAccountId
      );
      const existingOrder = settings.locationOrderByAccount?.[activePortalAccountId] ?? [];
      const baseline: string[] = [];
      const seen = new Set<string>();
      for (const cid of existingOrder) {
        if (!seen.has(cid)) {
          seen.add(cid);
          baseline.push(cid);
        }
      }
      for (const loc of accountLocations) {
        if (!seen.has(loc.consumptionId)) {
          seen.add(loc.consumptionId);
          baseline.push(loc.consumptionId);
        }
      }
      const visibleSet = new Set(orderedConsumptionIds);
      let cursor = 0;
      const merged = baseline.map((cid) => {
        if (visibleSet.has(cid)) {
          const nextCid = orderedConsumptionIds[cursor++];
          return nextCid ?? cid;
        }
        return cid;
      });
      while (cursor < orderedConsumptionIds.length) {
        const cid = orderedConsumptionIds[cursor++]!;
        if (!merged.includes(cid)) merged.push(cid);
      }
      const nextOrderMap = {
        ...(settings.locationOrderByAccount ?? {}),
        [activePortalAccountId]: merged
      };

      if (isDemoMode) {
        setDemoBundle((prev) => ({
          ...prev,
          settings: { ...prev.settings, locationOrderByAccount: nextOrderMap }
        }));
        return;
      }
      setRealSettings((prev) => ({ ...prev, locationOrderByAccount: nextOrderMap }));
      if (hasBridge()) {
        void window.api
          .updateSettings({ locationOrderByAccount: nextOrderMap })
          .then((next) => setRealSettings(next))
          .catch((err) =>
            showToast(
              splitFriendlyError(err, 'Nu am putut salva ordinea bisericilor.').messageRo,
              'info'
            )
          );
      }
    },
    [
      activePortalAccountId,
      isDemoMode,
      settings.locationOrderByAccount,
      showToast,
      snapshot.locations
    ]
  );

  const handleUpdateSettings = useCallback(
    async (patch: UpdateSettingsInput) => {
      if (isDemoMode) {
        setDemoBundle((prev) => ({
          ...prev,
          settings: { ...prev.settings, ...patch }
        }));
        showToast('Setările au fost actualizate.');
        return;
      }
      const next = await window.api.updateSettings(patch);
      setRealSettings(next);
      showToast('Setările au fost salvate.');
    },
    [isDemoMode, showToast]
  );

  const handleSaveGeorgeUserId = useCallback(
    async (userId: string) => {
      if (isDemoMode) {
        setDemoBundle((prev) => ({
          ...prev,
          settings: { ...prev.settings, hasStoredGeorgeUserId: true }
        }));
        showToast('Codul George a fost salvat (mod demonstrativ).');
        return;
      }
      await window.api.saveGeorgeUserId(userId);
      await refreshRealState();
      showToast('Codul utilizator George a fost salvat criptat.');
    },
    [isDemoMode, refreshRealState, showToast]
  );

  const handleDiscoverSourceAccounts = useCallback(async () => {
    setDiscoveringAccounts(true);
    try {
      if (isDemoMode) {
        await new Promise((r) => window.setTimeout(r, 500));
        showToast('Conturile RON demonstrative au fost actualizate.');
        return;
      }
      const accs = await window.api.discoverSourceAccounts();
      setRealSourceAccounts(accs);
      showToast(`Au fost găsite ${accs.length} conturi în George.`);
    } catch (err) {
      showToast(
        splitFriendlyError(
          err,
          'Nu am putut citi lista de conturi din George. Poți introduce IBAN-ul manual.'
        ).messageRo,
        'info'
      );
    } finally {
      setDiscoveringAccounts(false);
    }
  }, [isDemoMode, showToast]);

  // Start assisted payment (Safety Card)
  const handleStartPaySelected = useCallback(
    async (invoiceIds: string[]) => {
      if (invoiceIds.length === 0) return;
      try {
        if (isDemoMode) {
          const previews = buildDemoPreparedPreviews(demoBundle, invoiceIds);
          setAssistedSheet({ kind: 'george_safety', previews });
          return;
        }
        const previews = await window.api.prepareBatch({
          invoiceRecordIds: invoiceIds,
          allowDuplicateSiblings: false
        });
        setAssistedSheet({ kind: 'george_safety', previews });
      } catch (err) {
        const friendly = splitFriendlyError(
          err,
          'Nu am putut pregăti verificarea plății. Încearcă din nou.'
        );
        setAssistedSheet({
          kind: 'error',
          titleRo: 'Pregătirea plății nu a reușit',
          messageRo: friendly.messageRo,
          technical: friendly.technical,
          isPostPayment: false
        });
      }
    },
    [demoBundle, isDemoMode]
  );

  // Confirm Safety Card -> Launch Batch (Real or Demo Simulation)
  const handleConfirmStartBatch = useCallback(
    async (
      previews: PreparedPaymentPreview[],
      confirmedWarnings: boolean,
      skipWhatsAppInvoiceIds: string[] = [],
      whatsappTemplateByInvoiceId: Record<string, WhatsAppMessageKind> = {}
    ) => {
      const skipWaSet = new Set(skipWhatsAppInvoiceIds);
      setStartingBatch(true);
      try {
        if (isDemoMode) {
          demoStopRequestedRef.current = false;
          const batchId = `demo-batch-${Date.now()}`;
          const items: BatchItemProgress[] = previews.map((p, idx) => ({
            transferId: `demo-tr-${Date.now()}-${idx}`,
            invoiceRecordId: p.invoiceRecordId,
            invoiceNumber: p.invoiceNumber,
            locationName: p.locationName,
            providerName: p.providerName,
            amountBani: p.amountBani,
            status: 'INITIATING',
            step: 'queued',
            messageRo: 'În așteptare',
            archivedPdfPath: null,
            errorCode: null
          }));

          const pushProgress = (
            phase: BatchRunProgress['phase'],
            activeIndex: number,
            headlineRo: string,
            detailRo: string
          ) => {
            const snap: BatchRunProgress = {
              batchId,
              phase,
              activeIndex,
              totalCount: items.length,
              stopAfterCurrentRequested: demoStopRequestedRef.current,
              items: items.map((x) => ({ ...x })),
              headlineRo,
              detailRo,
              updatedAt: new Date().toISOString()
            };
            setActiveBatch(snap);
            setAssistedSheet({ kind: 'george_running', progress: snap });
          };

          setStartingBatch(false);

          // Phase A: Simulate single George session for each invoice
          const paidIndices: number[] = [];
          for (let i = 0; i < items.length; i++) {
            const cur = items[i]!;
            cur.step = 'awaiting_george_id';
            cur.status = 'AWAITING_BIOMETRIC_PAY';
            cur.messageRo = 'Se așteaptă aprobarea cu amprenta în George ID…';
            pushProgress(
              'bank_phase_a',
              i,
              'Aprobare necesară în George ID',
              `Confirmă plata pentru ${cur.locationName} (${formatRon(cur.amountBani)}) pe telefon.`
            );
            await new Promise((r) => window.setTimeout(r, 1300));

            cur.step = 'capturing_pdf';
            cur.status = 'GEORGE_CONFIRMED';
            cur.messageRo = 'Se salvează și se verifică dovada PDF…';
            pushProgress(
              'bank_phase_a',
              i,
              'Salvare dovadă PDF',
              `Confirmarea pentru factura ${cur.invoiceNumber} a fost salvată în arhiva locală.`
            );
            await new Promise((r) => window.setTimeout(r, 850));

            cur.status = 'PDF_VERIFIED';
            cur.bankConfirmed = true;
            cur.archivedPdfPath = `/Users/demo/Documents/UtilitatiMuntenia/Dovezi/2026/${cur.invoiceNumber}.pdf`;
            paidIndices.push(i);

            if (demoStopRequestedRef.current && i < items.length - 1) {
              for (let j = i + 1; j < items.length; j++) {
                items[j]!.step = 'stopped';
                items[j]!.status = 'ABORTED';
                items[j]!.messageRo = 'Oprită la cerere (neîncepută)';
              }
              break;
            }
          }

          // Phase B: Portal upload + WhatsApp for paid items
          for (const i of paidIndices) {
            const cur = items[i]!;
            cur.step = 'uploading_portal';
            cur.messageRo = 'Se încarcă dovada pe muntenia.e-utilitati.ro…';
            pushProgress(
              'post_phase_b',
              i,
              'Încărcare pe portalul Conferinței',
              `Încărcăm dovada pentru factura ${cur.invoiceNumber} și verificăm marcarea ca achitată.`
            );
            await new Promise((r) => window.setTimeout(r, 800));

            if (skipWaSet.has(cur.invoiceRecordId)) {
              cur.step = 'done';
              cur.status = 'COMPLETED';
              cur.portalUploaded = true;
              cur.whatsappSkippedByUser = true;
              cur.messageRo = 'Finalizată (fără notificare WhatsApp)';
              continue;
            }

            cur.step = 'sending_whatsapp';
            cur.status = 'PORTAL_UPLOADED';
            cur.portalUploaded = true;
            cur.messageRo = 'Pregătire dovadă pentru casier…';
            pushProgress(
              'post_phase_b',
              i,
              'Trimitere dovadă casier',
              `Se finalizează trimiterea pentru ${cur.locationName}.`
            );
            await new Promise((r) => window.setTimeout(r, 600));

            cur.step = 'done';
            cur.status = 'COMPLETED';
            cur.messageRo = 'Finalizată complet';
          }

          // Mark invoices paid in demo bundle
          const paidIds = new Set(paidIndices.map((idx) => items[idx]!.invoiceRecordId));
          const nowIso = new Date().toISOString();
          setDemoBundle((prev) => {
            const nextInvoices = prev.snapshot.invoices.map((inv) =>
              paidIds.has(inv.id)
                ? { ...inv, isPaid: true, paidFlag: true, classification: 'PAID' as const }
                : inv
            );
            const nextTotalPayable = nextInvoices
              .filter((i) => i.classification === 'PAYABLE' && !i.isPaid)
              .reduce((acc, i) => acc + stringToBani(i.remainingBani), 0n);

            const newTransfers: PaymentTransfer[] = paidIndices.map((idx) => {
              const p = previews[idx]!;
              const it = items[idx]!;
              return {
                id: it.transferId,
                batchId,
                portalAccountId: p.portalAccountId,
                consumptionId: p.consumptionId,
                invoiceId: p.invoiceId,
                invoiceNumber: p.invoiceNumber,
                locationName: p.locationName,
                providerName: p.providerName,
                issueDate: p.issueDate,
                amountBani: p.amountBani,
                currency: 'RON',
                sourceIban: selectedSourceIban || prev.settings.defaultSourceIban,
                destinationIban: p.destinationIban,
                beneficiaryName: p.beneficiaryName,
                paymentReference: p.paymentReference,
                referenceCompacted: p.referenceCompacted,
                status: 'COMPLETED',
                bankOrderId: `ORD-DEMO-${Math.floor(10000 + Math.random() * 89999)}`,
                balanceBeforeBani: '440560',
                balanceAfterBani: '415710',
                preSubmitOrderIds: [],
                proofSource: 'george_cdp',
                proofVerificationMethod: 'official_modal_dom_verified',
                stagingPdfPath: null,
                archivedPdfPath: it.archivedPdfPath,
                pdfSha256: 'demo',
                pdfSizeBytes: 162575,
                portalBlobId: '56001',
                portalVerifiedAt: nowIso,
                whatsappMode: skipWaSet.has(p.invoiceRecordId)
                  ? 'skipped_user'
                  : prev.settings.whatsappMode === 'web_cdp_auto'
                    ? 'auto_cdp'
                    : 'wa_me_manual',
                whatsappAckAt: skipWaSet.has(p.invoiceRecordId) ? null : nowIso,
                skipWhatsApp: skipWaSet.has(p.invoiceRecordId),
                whatsappTemplateMode:
                  whatsappTemplateByInvoiceId[p.invoiceRecordId] ??
                  p.defaultWhatsappTemplateMode ??
                  'proof',
                bankConfirmedAt: nowIso,
                submittedAt: nowIso,
                pushExpiresAt: null,
                lastErrorCode: null,
                lastErrorMessageRo: null,
                lastErrorTechnical: null,
                createdAt: nowIso,
                updatedAt: nowIso
              };
            });

            return {
              ...prev,
              snapshot: {
                ...prev.snapshot,
                invoices: nextInvoices,
                totalPayableBani: nextTotalPayable.toString()
              },
              transfers: [...newTransfers, ...prev.transfers]
            };
          });

          setSelectionClearToken((n) => n + 1);
          setActiveBatch(null);
          const firstPreview = previews[0];
          if (
            demoBundle.settings.whatsappMode === 'wa_me_manual' &&
            paidIndices.length === 1 &&
            firstPreview &&
            !firstPreview.whatsappBlockedReason &&
            !skipWaSet.has(firstPreview.invoiceRecordId)
          ) {
            const chosenTpl =
              whatsappTemplateByInvoiceId[firstPreview.invoiceRecordId] ??
              firstPreview.defaultWhatsappTemplateMode ??
              'proof';
            const chosenMsg =
              chosenTpl === 'reimbursement'
                ? (firstPreview.whatsappPreviewReimbursementText ??
                  firstPreview.whatsappPreviewText)
                : (firstPreview.whatsappPreviewProofText ?? firstPreview.whatsappPreviewText);
            const digits = firstPreview.cashierPhoneE164
              ? toWaDigits(firstPreview.cashierPhoneE164)
              : '';
            setAssistedSheet({
              kind: 'whatsapp_safe',
              transferId: items[0]!.transferId,
              locationName: firstPreview.locationName,
              cashierName: firstPreview.cashierName,
              cashierPhone: firstPreview.cashierPhoneE164,
              messageText: chosenMsg,
              waMeUrl: digits
                ? `https://wa.me/${digits}?text=${encodeURIComponent(chosenMsg)}`
                : null,
              pdfPath: items[0]!.archivedPdfPath,
              whatsappReady: true,
              isPersonal: false,
              isPortalExisting: false
            });
          } else {
            setAssistedSheet({
              kind: 'completed',
              headlineRo:
                paidIndices.length === 1
                  ? 'Plată finalizată și dovadă salvată (Demo)'
                  : `${paidIndices.length} din ${items.length} plăți finalizate (Demo)`,
              detailRo: demoStopRequestedRef.current
                ? 'Lotul a fost oprit la cerere după factura curentă. Restul facturilor au rămas neatinse.'
                : skipWaSet.size >= paidIndices.length
                  ? 'Dovada a fost salvată local și încărcată pe portal (fără notificare WhatsApp).'
                  : 'Dovada a fost salvată local, încărcată pe portal și pregătită pentru casier.',
              pdfPath: items[0]?.archivedPdfPath ?? null,
              amountBani: paidIndices
                .reduce((acc, idx) => acc + stringToBani(items[idx]!.amountBani), 0n)
                .toString()
            });
          }
          return;
        }

        // REAL IPC batch start: switch sheet to live stepper immediately so all progress events render
        const preflightProgress: BatchRunProgress = {
          batchId: `pending-${Date.now()}`,
          phase: 'preflight',
          activeIndex: 0,
          totalCount: previews.length,
          stopAfterCurrentRequested: false,
          items: previews.map((p) => ({
            transferId: '',
            invoiceRecordId: p.invoiceRecordId,
            invoiceNumber: p.invoiceNumber,
            locationName: p.locationName,
            providerName: p.providerName,
            amountBani: p.amountBani,
            status: 'DISCOVERED',
            step: 'queued',
            messageRo: 'În coadă',
            archivedPdfPath: null,
            errorCode: null
          })),
          headlineRo: `Pregătire lot (${previews.length} ${previews.length === 1 ? 'factură' : 'facturi'})`,
          detailRo:
            'Verific factura live pe portalul e-utilitati înainte de deschiderea BCR George…',
          updatedAt: new Date().toISOString()
        };
        setActiveBatch(preflightProgress);
        setAssistedSheet({ kind: 'george_running', progress: preflightProgress });

        const finalProgress = await window.api.startBatch({
          invoiceRecordIds: previews.map((p) => p.invoiceRecordId),
          sourceIban: selectedSourceIban || settings.defaultSourceIban,
          allowDuplicateSiblings: false,
          confirmedWarnings,
          skipWhatsAppInvoiceIds,
          whatsappTemplateByInvoiceId,
          expectedPreviews: previews.map((p) => ({
            invoiceRecordId: p.invoiceRecordId,
            amountBani: p.amountBani,
            destinationIban: p.destinationIban,
            paymentReference: p.paymentReference,
            beneficiaryName: p.beneficiaryName,
            issueDate: p.issueDate
          }))
        });
        setActiveBatch(finalProgress);
        setSelectionClearToken((n) => n + 1);
        const refreshedSnap = (await refreshRealState()) ?? realSnapshotRef.current;
        const hasAttentionOrFailure = finalProgress.items.some(
          (i) => i.step === 'needs_attention' || i.step === 'failed_pre_submit'
        );
        if (finalProgress.phase === 'completed' && !hasAttentionOrFailure) {
          setAssistedSheet(
            buildCompletedRealBatchSheet(
              finalProgress,
              refreshedSnap,
              realSettingsRef.current,
              realTransfersRef.current
            )
          );
        } else {
          setAssistedSheet({ kind: 'george_running', progress: finalProgress });
        }
      } catch (err) {
        const refreshed = await refreshRealState();
        const friendly = splitFriendlyError(
          err,
          'Nu am putut iniția plata în BCR George.'
        );
        const outcome = classifyStartBatchCatchOutcome({
          refreshedOk: Boolean(refreshed),
          batchInvoiceRecordIds: previews.map((p) => p.invoiceRecordId),
          transfers: realTransfersRef.current,
          errorMessageRo: friendly.messageRo
        });
        if (outcome.clearSelection) {
          setSelectionClearToken((n) => n + 1);
        }
        setAssistedSheet({
          kind: 'error',
          titleRo: outcome.titleRo,
          messageRo: outcome.messageRo,
          technical: friendly.technical,
          isPostPayment: outcome.paymentOutcome === 'confirmed',
          paymentOutcome: outcome.paymentOutcome,
          ...(outcome.paymentOutcome !== 'none'
            ? {
                retryLabel: 'Vezi în Istoric și Dovezi',
                retryAction: () => {
                  setAssistedSheet(null);
                  setActiveTab('istoric');
                }
              }
            : {})
        });
      } finally {
        setStartingBatch(false);
      }
    },
    [
      buildCompletedRealBatchSheet,
      demoBundle.settings.whatsappMode,
      isDemoMode,
      refreshRealState,
      selectedSourceIban,
      settings.defaultSourceIban
    ]
  );

  const handleStopAfterCurrent = useCallback(async () => {
    if (isDemoMode) {
      demoStopRequestedRef.current = true;
      setActiveBatch((prev) => (prev ? { ...prev, stopAfterCurrentRequested: true } : null));
      setAssistedSheet((prev) =>
        prev?.kind === 'george_running'
          ? {
              kind: 'george_running',
              progress: { ...prev.progress, stopAfterCurrentRequested: true }
            }
          : prev
      );
      showToast('Lotul se va opri după factura curentă.', 'info');
      return;
    }
    await window.api.stopAfterCurrent();
    showToast('Lotul se va opri după factura curentă.', 'info');
  }, [isDemoMode, showToast]);

  // Manual Attach flow
  const handleOpenManualAttach = useCallback((invoice: InvoiceRecord) => {
    setManualInspection(null);
    setAssistedSheet({ kind: 'manual_attach', invoice });
  }, []);

  const handlePickAndInspectManual = useCallback(
    async (invoice: InvoiceRecord) => {
      setInspectingManual(true);
      try {
        const picked = await window.api.pickProofFile();
        if (!picked) return;
        const inspected = await window.api.inspectManualPdf({
          invoiceRecordId: invoice.id,
          filePath: picked
        });
        setManualInspection(inspected);
      } catch (err) {
        showToast(
          splitFriendlyError(err, 'Nu am putut verifica fișierul ales.').messageRo,
          'info'
        );
      } finally {
        setInspectingManual(false);
      }
    },
    [showToast]
  );

  const handleCommitManual = useCallback(
    async (
      invoice: InvoiceRecord,
      opts: {
        visualConfirmed: boolean;
        contradictionOverrideConfirmed: boolean;
        skipPortalUploadIfAlreadyDone: boolean;
        skipWhatsApp: boolean;
      }
    ): Promise<ManualAttachCommitResult | void> => {
      if (!manualInspection) return;
      setCommittingManual(true);
      try {
        if (isDemoMode) {
          await new Promise((r) => window.setTimeout(r, 700));
          const loc = demoBundle.snapshot.locations.find(
            (l) =>
              l.portalAccountId === invoice.portalAccountId &&
              l.consumptionId === invoice.consumptionId
          );
          const isPersonal = loc?.rule === 'PERSONAL_NO_CASHIER';
          const nowIso = new Date().toISOString();
          const trId = `demo-manual-${Date.now()}`;
          const archivedPath = `/Users/demo/Documents/UtilitatiMuntenia/Dovezi/2026/${invoice.invoiceNumber}.pdf`;

          setDemoBundle((prev) => {
            const nextInvoices = prev.snapshot.invoices.map((i) =>
              i.id === invoice.id
                ? { ...i, isPaid: true, paidFlag: true, classification: 'PAID' as const }
                : i
            );
            const nextPayable = nextInvoices
              .filter((i) => i.classification === 'PAYABLE' && !i.isPaid)
              .reduce((acc, i) => acc + stringToBani(i.remainingBani), 0n);
            const newTr: PaymentTransfer = {
              id: trId,
              batchId: null,
              portalAccountId: invoice.portalAccountId,
              consumptionId: invoice.consumptionId,
              invoiceId: invoice.invoiceId,
              invoiceNumber: invoice.invoiceNumber,
              locationName: invoice.locationName,
              providerName: invoice.providerName,
              issueDate: invoice.issueDate,
              amountBani: invoice.remainingBani,
              currency: 'RON',
              sourceIban: prev.settings.defaultSourceIban,
              destinationIban: invoice.destinationIban,
              beneficiaryName: 'BISERICA ADVENTISTA ZIUA SAPTEA CM',
              paymentReference: `${invoice.providerName}/${invoice.referintaConferinta}/${invoice.invoiceNumber}`,
              referenceCompacted: false,
              status: isPersonal || opts.skipWhatsApp ? 'COMPLETED' : 'PORTAL_UPLOADED',
              bankOrderId: null,
              balanceBeforeBani: null,
              balanceAfterBani: null,
              preSubmitOrderIds: [],
              proofSource: 'manual_attach',
              proofVerificationMethod: 'manual_visual_confirmed',
              stagingPdfPath: null,
              archivedPdfPath: archivedPath,
              pdfSha256: 'demo',
              pdfSizeBytes: manualInspection.sizeBytes,
              portalBlobId: '56100',
              portalVerifiedAt: nowIso,
              whatsappMode: isPersonal ? 'skipped_personal' : null,
              whatsappAckAt: null,
              bankConfirmedAt: null,
              submittedAt: nowIso,
              pushExpiresAt: null,
              lastErrorCode: null,
              lastErrorMessageRo: null,
              lastErrorTechnical: null,
              createdAt: nowIso,
              updatedAt: nowIso
            };
            return {
              ...prev,
              snapshot: {
                ...prev.snapshot,
                invoices: nextInvoices,
                totalPayableBani: nextPayable.toString()
              },
              transfers: [newTr, ...prev.transfers]
            };
          });

          if (isPersonal || opts.skipWhatsApp || !loc?.cashierPhoneE164) {
            setAssistedSheet({
              kind: 'completed',
              headlineRo: 'Dovadă încărcată pe portal (Demo)',
              detailRo: isPersonal
                ? 'Locație personală — dovada a fost arhivată local și încărcată pe portal.'
                : 'Dovada a fost arhivată local și încărcată pe muntenia.e-utilitati.ro.',
              pdfPath: archivedPath,
              amountBani: invoice.remainingBani
            });
          } else {
            const msg = renderTemplate(
              loc.formality === 'tu'
                ? demoBundle.settings.proofTemplateTu
                : demoBundle.settings.proofTemplatePolite,
              {
                casier: loc.cashierName || 'Casier',
                biserica: invoice.locationName,
                furnizor: invoice.providerName,
                nrFactura: invoice.invoiceNumber,
                suma: formatRon(invoice.remainingBani),
                dataPlata: formatProvenPaymentDate(null),
                referinta: `${invoice.providerName}/${invoice.referintaConferinta}/${invoice.invoiceNumber}`
              }
            );
            const digits = toWaDigits(loc.cashierPhoneE164);
            setAssistedSheet({
              kind: 'whatsapp_safe',
              transferId: trId,
              locationName: invoice.locationName,
              cashierName: loc.cashierName,
              cashierPhone: loc.cashierPhoneE164,
              messageText: msg,
              waMeUrl: `https://wa.me/${digits}?text=${encodeURIComponent(msg)}`,
              pdfPath: archivedPath
            });
          }
          return;
        }

        const result = await window.api.commitManualAttach({
          invoiceRecordId: invoice.id,
          filePath: manualInspection.downscaledPath ?? manualInspection.sourcePath,
          visualConfirmed: opts.visualConfirmed,
          contradictionOverrideConfirmed: opts.contradictionOverrideConfirmed,
          skipPortalUploadIfAlreadyDone: opts.skipPortalUploadIfAlreadyDone,
          skipWhatsApp: opts.skipWhatsApp
        });
        await refreshRealState();

        if (result.whatsappReady && result.whatsappMode === 'wa_me_manual') {
          const loc = realSnapshot.locations.find(
            (l) =>
              l.portalAccountId === invoice.portalAccountId &&
              l.consumptionId === invoice.consumptionId
          );
          setAssistedSheet({
            kind: 'whatsapp_safe',
            transferId: result.transfer.id,
            locationName: invoice.locationName,
            cashierName: loc?.cashierName ?? 'Casier',
            cashierPhone: loc?.cashierPhoneE164 ?? '',
            messageText: result.whatsappMessageText ?? '',
            waMeUrl: result.waMeUrl,
            pdfPath: result.transfer.archivedPdfPath
          });
        } else {
          setAssistedSheet({
            kind: 'completed',
            headlineRo: 'Dovadă încărcată și verificată',
            detailRo: 'Factura a fost marcată ca achitată pe portal și salvată în arhiva locală.',
            pdfPath: result.transfer.archivedPdfPath,
            amountBani: result.transfer.amountBani
          });
        }
        return result;
      } catch (err) {
        const friendly = splitFriendlyError(
          err,
          'Nu am putut încărca dovada pe portal. Poți încerca din nou în siguranță.'
        );
        setAssistedSheet({
          kind: 'error',
          titleRo: 'Încărcarea dovezii nu a reușit',
          messageRo: friendly.messageRo,
          technical: friendly.technical,
          isPostPayment: true
        });
      } finally {
        setCommittingManual(false);
      }
    },
    [demoBundle, isDemoMode, manualInspection, realSnapshot.locations, refreshRealState]
  );

  const handlePortalAlreadyPaidCashierOnly = useCallback(
    async (invoice: InvoiceRecord) => {
      try {
        if (isDemoMode) {
          const loc = demoBundle.snapshot.locations.find(
            (l) =>
              l.portalAccountId === invoice.portalAccountId &&
              l.consumptionId === invoice.consumptionId
          );
          if (!loc || loc.rule === 'PERSONAL_NO_CASHIER') return;
          const msg = renderTemplate(
            loc.formality === 'tu'
              ? demoBundle.settings.proofTemplateTu
              : demoBundle.settings.proofTemplatePolite,
            {
              casier: loc.cashierName || 'Casier',
              biserica: invoice.locationName,
              furnizor: invoice.providerName,
              nrFactura: invoice.invoiceNumber,
              suma: formatRon(invoice.remainingBani),
              dataPlata: formatProvenPaymentDate(null),
              referinta: `${invoice.providerName}/${invoice.referintaConferinta}/${invoice.invoiceNumber}`
            }
          );
          const digits = loc.cashierPhoneE164 ? toWaDigits(loc.cashierPhoneE164) : '';
          setAssistedSheet({
            kind: 'whatsapp_safe',
            transferId: `demo-portal-only-${Date.now()}`,
            locationName: invoice.locationName,
            cashierName: loc.cashierName,
            cashierPhone: loc.cashierPhoneE164,
            messageText: msg,
            waMeUrl: digits ? `https://wa.me/${digits}?text=${encodeURIComponent(msg)}` : null,
            pdfPath: `/Users/demo/Documents/UtilitatiMuntenia/Dovezi/2026/${invoice.invoiceNumber}.pdf`,
            whatsappReady: Boolean(digits && msg.trim()),
            isPersonal: false,
            isPortalExisting: true
          });
          return;
        }
        const res = await window.api.portalAlreadyPaidCashierOnly(invoice.id);
        await refreshRealState();
        const loc = realSnapshot.locations.find(
          (l) =>
            l.portalAccountId === invoice.portalAccountId &&
            l.consumptionId === invoice.consumptionId
        );
        setAssistedSheet({
          kind: 'whatsapp_safe',
          transferId: res.transfer.id,
          locationName: invoice.locationName,
          cashierName: loc?.cashierName ?? 'Casier',
          cashierPhone: loc?.cashierPhoneE164 ?? '',
          messageText: res.whatsappMessageText ?? '',
          waMeUrl: res.waMeUrl,
          pdfPath: res.transfer.archivedPdfPath,
          whatsappReady: res.whatsappReady,
          isPersonal: loc?.rule === 'PERSONAL_NO_CASHIER',
          isPortalExisting: res.transfer.proofSource === 'portal_existing'
        });
      } catch (err) {
        const friendly = splitFriendlyError(
          err,
          'Nu am găsit dovada încărcată pe portal pentru această factură.'
        );
        setAssistedSheet({
          kind: 'error',
          titleRo: 'Verificare dovadă pe portal',
          messageRo: friendly.messageRo,
          technical: friendly.technical,
          isPostPayment: false
        });
      }
    },
    [demoBundle, isDemoMode, realSnapshot.locations, refreshRealState]
  );

  // Reconcile & Resume
  const handleAutoReconcile = useCallback(
    async (transferId: string) => {
      if (busyTransferId) return;
      setBusyTransferId(transferId);
      try {
        if (isDemoMode) {
          await new Promise((r) => window.setTimeout(r, 800));
          setDemoBundle((prev) => ({
            ...prev,
            snapshot: {
              ...prev.snapshot,
              attentionItems: prev.snapshot.attentionItems.filter(
                (i) => i.transferId !== transferId
              )
            },
            transfers: prev.transfers.map((t) =>
              t.id === transferId ? { ...t, status: 'EXPIRED_NOT_EXECUTED' } : t
            )
          }));
          showToast('Verificare încheiată (Demo): plata nu a fost executată — factura este liberă.');
          return;
        }
        const updated = await window.api.autoReconcileTransfer(transferId);
        await refreshRealState();
        if (updated.status === 'COMPLETED' || updated.status === 'CASHIER_NOTIFIED') {
          showToast('Plata confirmată, dovada PDF salvată și încărcată pe portal.');
        } else if (updated.status === 'PORTAL_UPLOADED') {
          showToast('Plata confirmată și dovada încărcată pe portal. Gata de trimis casierului.');
        } else if (updated.status === 'PARTIAL_FAILED_PDF') {
          showToast(
            'Plata este confirmată în George, dar salvarea dovezii PDF necesită reluare separată.',
            'info'
          );
        } else if (updated.status === 'PARTIAL_FAILED_PORTAL') {
          showToast(
            'Plata și dovada PDF sunt gata, dar încărcarea pe portal necesită reluare separată.',
            'info'
          );
        } else if (updated.status === 'EXPIRED_NOT_EXECUTED') {
          showToast('Transferul apare respins în BCR George — factura este din nou liberă.');
        } else {
          showToast(
            updated.lastErrorMessageRo ||
              'Starea transferului nu a putut fi confirmată încă în BCR George — rămâne blocat în siguranță.',
            'info'
          );
        }
      } catch (err) {
        showToast(
          splitFriendlyError(err, 'Nu am putut verifica transferul acum.').messageRo,
          'info'
        );
      } finally {
        setBusyTransferId(null);
      }
    },
    [busyTransferId, isDemoMode, refreshRealState, showToast]
  );

  const handleManualResolveReconcile = useCallback(
    async (
      transferId: string,
      outcome: 'not_executed' | 'executed_with_pdf',
      pdfFilePath?: string
    ) => {
      setBusyTransferId(transferId);
      try {
        if (isDemoMode) {
          setDemoBundle((prev) => ({
            ...prev,
            snapshot: {
              ...prev.snapshot,
              attentionItems: prev.snapshot.attentionItems.filter(
                (i) => i.transferId !== transferId
              )
            },
            transfers: prev.transfers.map((t) =>
              t.id === transferId
                ? {
                    ...t,
                    status: outcome === 'not_executed' ? 'EXPIRED_NOT_EXECUTED' : 'COMPLETED'
                  }
                : t
            )
          }));
          showToast(
            outcome === 'not_executed'
              ? 'Factura a fost deblocată pentru o nouă plată.'
              : 'Dovada atașată a fost înregistrată (Demo).'
          );
          return;
        }
        await window.api.manualResolveReconcile({
          transferId,
          outcome,
          pdfFilePath,
          userAttested: true
        });
        await refreshRealState();
        showToast('Starea transferului a fost actualizată.');
      } finally {
        setBusyTransferId(null);
      }
    },
    [isDemoMode, refreshRealState, showToast]
  );

  const handleExecuteResumePartial = useCallback(
    async (item: ReconciliationItem): Promise<PaymentTransfer | void> => {
      if (isDemoMode) {
        await new Promise((r) => window.setTimeout(r, 600));
        const demoTr = demoBundle.transfers.find((t) => t.id === item.transferId);
        if (demoTr?.skipWhatsApp || demoTr?.whatsappMode === 'skipped_user') {
          setDemoBundle((prev) => ({
            ...prev,
            snapshot: {
              ...prev.snapshot,
              attentionItems: prev.snapshot.attentionItems.filter(
                (a) => a.transferId !== item.transferId
              )
            },
            transfers: prev.transfers.map((t) =>
              t.id === item.transferId
                ? { ...t, status: 'COMPLETED', whatsappMode: 'skipped_user', skipWhatsApp: true }
                : t
            )
          }));
          setAssistedSheet({
            kind: 'completed',
            headlineRo: 'Plată finalizată fără mesaj WhatsApp (Demo)',
            detailRo: 'Nu s-a inițiat nicio plată nouă și nu s-a deschis WhatsApp.',
            pdfPath: item.archivedPdfPath
          });
          return;
        }
        if (item.status === 'PARTIAL_FAILED_WHATSAPP') {
          const loc = demoBundle.snapshot.locations.find(
            (l) =>
              l.portalAccountId === item.portalAccountId &&
              l.consumptionId === item.consumptionId
          );
          const msg = renderTemplate(
            loc?.formality === 'tu'
              ? demoBundle.settings.proofTemplateTu
              : demoBundle.settings.proofTemplatePolite,
            {
              casier: loc?.cashierName || 'Casier',
              biserica: item.locationName,
              furnizor: item.providerName,
              nrFactura: item.invoiceNumber,
              suma: formatRon(item.amountBani),
              dataPlata: formatProvenPaymentDate(
                demoBundle.transfers.find((t) => t.id === item.transferId)?.bankConfirmedAt
              ),
              referinta: `${item.providerName}/${item.invoiceNumber}`
            }
          );
          const digits = loc?.cashierPhoneE164 ? toWaDigits(loc.cashierPhoneE164) : '';
          setAssistedSheet({
            kind: 'whatsapp_safe',
            transferId: item.transferId,
            locationName: item.locationName,
            cashierName: loc?.cashierName ?? 'Casier',
            cashierPhone: loc?.cashierPhoneE164 ?? '',
            messageText: msg,
            waMeUrl: digits ? `https://wa.me/${digits}?text=${encodeURIComponent(msg)}` : null,
            pdfPath: item.archivedPdfPath
          });
          return;
        }
        setDemoBundle((prev) => ({
          ...prev,
          snapshot: {
            ...prev.snapshot,
            attentionItems: prev.snapshot.attentionItems.filter(
              (a) => a.transferId !== item.transferId
            )
          },
          transfers: prev.transfers.map((t) =>
            t.id === item.transferId ? { ...t, status: 'COMPLETED' } : t
          )
        }));
        setAssistedSheet({
          kind: 'completed',
          headlineRo: 'Pasul rămas a fost finalizat (Demo)',
          detailRo: 'Nu s-a inițiat nicio plată nouă în bancă.',
          pdfPath: item.archivedPdfPath
        });
        return;
      }

      try {
        const existingTr = realTransfersRef.current.find((t) => t.id === item.transferId);
        let updated: PaymentTransfer;
        if (
          (item.status === 'PARTIAL_FAILED_WHATSAPP' || item.status === 'PORTAL_UPLOADED') &&
          (existingTr?.skipWhatsApp || existingTr?.whatsappMode === 'skipped_user')
        ) {
          updated = await window.api.markCashierNotified({
            transferId: item.transferId,
            skippedByUser: true
          });
        } else if (item.status === 'PARTIAL_FAILED_PDF') {
          updated = await window.api.retryPdfCapture(item.transferId);
        } else if (item.status === 'PARTIAL_FAILED_PORTAL') {
          updated = await window.api.retryPortalUpload(item.transferId);
        } else {
          updated = await window.api.startWhatsAppSend({ transferId: item.transferId });
        }
        await refreshRealState();

        if (
          updated.status === 'COMPLETED' ||
          updated.skipWhatsApp ||
          updated.whatsappMode === 'skipped_user'
        ) {
          setAssistedSheet({
            kind: 'completed',
            headlineRo: 'Pasul rămas a fost finalizat',
            detailRo:
              updated.skipWhatsApp || updated.whatsappMode === 'skipped_user'
                ? 'Factura este încheiată și arhivată, fără trimitere WhatsApp.'
                : 'Factura este acum complet încheiată și arhivată.',
            pdfPath: updated.archivedPdfPath
          });
        } else if (
          updated.status === 'PORTAL_UPLOADED' ||
          updated.status === 'PARTIAL_FAILED_WHATSAPP' ||
          updated.status === 'CASHIER_NOTIFIED'
        ) {
          const loc = realSnapshot.locations.find(
            (l) =>
              l.portalAccountId === item.portalAccountId &&
              l.consumptionId === item.consumptionId
          );
          const msg = renderTemplate(
            loc?.formality === 'tu' ? realSettings.proofTemplateTu : realSettings.proofTemplatePolite,
            {
              casier: loc?.cashierName || 'Casier',
              biserica: item.locationName,
              furnizor: item.providerName,
              nrFactura: item.invoiceNumber,
              suma: formatRon(item.amountBani),
              dataPlata: formatProvenPaymentDate(updated.bankConfirmedAt),
              referinta: updated.paymentReference
            }
          );
          const digits = loc?.cashierPhoneE164 ? toWaDigits(loc.cashierPhoneE164) : '';
          setAssistedSheet({
            kind: 'whatsapp_safe',
            transferId: updated.id,
            locationName: item.locationName,
            cashierName: loc?.cashierName ?? 'Casier',
            cashierPhone: loc?.cashierPhoneE164 ?? '',
            messageText: msg,
            waMeUrl: digits ? `https://wa.me/${digits}?text=${encodeURIComponent(msg)}` : null,
            pdfPath: updated.archivedPdfPath
          });
        } else {
          // Transfer is still in PARTIAL_FAILED_PDF / PARTIAL_FAILED_PORTAL / UNKNOWN_PENDING_RECONCILE:
          // NEVER advance falsely to WhatsApp! Show explicit post-payment recovery error.
          const latestItem: ReconciliationItem = {
            ...item,
            status: updated.status,
            archivedPdfPath: updated.archivedPdfPath,
            lastErrorMessageRo: updated.lastErrorMessageRo
          };
          setAssistedSheet({
            kind: 'error',
            titleRo:
              updated.status === 'PARTIAL_FAILED_PDF'
                ? 'Salvarea dovezii PDF nu a reușit'
                : 'Încărcarea dovezii pe portal nu a reușit',
            messageRo:
              updated.lastErrorMessageRo ??
              'Pasul rămas nu a putut fi finalizat. Plata bancară este deja înregistrată — poți încerca din nou.',
            technical: updated.lastErrorTechnical ?? '',
            isPostPayment: true,
            retryLabel: 'Reia pasul rămas',
            retryAction: () => setAssistedSheet({ kind: 'resume_partial', item: latestItem })
          });
        }
        return updated;
      } catch (err) {
        const latestSnap = await refreshRealState();
        const refreshedItem =
          latestSnap?.attentionItems.find((a) => a.transferId === item.transferId) ?? item;
        const friendly = splitFriendlyError(
          err,
          'Reluarea pasului nu a reușit. Plata bancară este deja înregistrată — poți încerca din nou.'
        );
        setAssistedSheet({
          kind: 'error',
          titleRo:
            refreshedItem.status === 'PARTIAL_FAILED_PORTAL'
              ? 'Încărcarea dovezii pe portal nu a reușit'
              : 'Reluarea pasului nu a reușit',
          messageRo: friendly.messageRo,
          technical: friendly.technical,
          isPostPayment: true,
          retryLabel: 'Încearcă din nou',
          retryAction: () => setAssistedSheet({ kind: 'resume_partial', item: refreshedItem })
        });
        return;
      }
    },
    [demoBundle, isDemoMode, realSettings, realSnapshot.locations, refreshRealState]
  );

  const handleConfirmWhatsAppSent = useCallback(
    async (transferId: string) => {
      if (isDemoMode) {
        setDemoBundle((prev) => ({
          ...prev,
          snapshot: {
            ...prev.snapshot,
            attentionItems: prev.snapshot.attentionItems.filter(
              (a) => a.transferId !== transferId
            )
          },
          transfers: prev.transfers.map((t) =>
            t.id === transferId
              ? { ...t, status: 'COMPLETED', whatsappAckAt: new Date().toISOString() }
              : t
          )
        }));
        setAssistedSheet({
          kind: 'completed',
          headlineRo: 'Plată finalizată și dovadă trimisă (Demo)',
          detailRo: 'Totul este înregistrat în Istoric și Dovezi.',
          pdfPath: null
        });
        return;
      }
      try {
        const tr = await window.api.markCashierNotified({ transferId, skippedNoPhone: false });
        await refreshRealState();
        setAssistedSheet({
          kind: 'completed',
          headlineRo: 'Plată finalizată și dovadă trimisă',
          detailRo: 'Confirmarea a fost salvată în Istoric și Dovezi.',
          pdfPath: tr.archivedPdfPath,
          amountBani: tr.amountBani
        });
      } catch (err) {
        await refreshRealState();
        const friendly = splitFriendlyError(
          err,
          'Nu am putut marca dovada ca trimisă. Verificați mai întâi dacă dovada a fost încărcată pe portal.'
        );
        showToast(friendly.messageRo, 'info');
        setAssistedSheet({
          kind: 'error',
          titleRo: 'Confirmarea trimiterii nu a reușit',
          messageRo: friendly.messageRo,
          technical: friendly.technical,
          isPostPayment: true
        });
      }
    },
    [isDemoMode, refreshRealState, showToast]
  );

  const handleDeleteFailedTransfer = useCallback(
    async (transferId: string) => {
      setBusyTransferId(transferId);
      try {
        if (isDemoMode) {
          setDemoBundle((prev) => ({
            ...prev,
            transfers: prev.transfers.filter((t) => t.id !== transferId)
          }));
          showToast('Încercarea neexecutată a fost ștearsă din istoric.');
          return;
        }
        await window.api.deleteFailedTransfer(transferId);
        await refreshRealState();
        showToast('Încercarea neexecutată a fost ștearsă din istoric.');
      } catch (err) {
        showToast(
          splitFriendlyError(err, 'Doar încercările neexecutate pot fi șterse din istoric.')
            .messageRo,
          'info'
        );
      } finally {
        setBusyTransferId(null);
      }
    },
    [isDemoMode, refreshRealState, showToast]
  );

  const handleClearFailedTransfers = useCallback(async () => {
    try {
      if (isDemoMode) {
        let removed = 0;
        setDemoBundle((prev) => {
          const kept = prev.transfers.filter((t) => {
            const isDeletable =
              (t.status === 'ABORTED' ||
                t.status === 'REJECTED_PRE_SUBMIT' ||
                t.status === 'EXPIRED_NOT_EXECUTED') &&
              !t.bankOrderId &&
              !t.portalVerifiedAt;
            if (isDeletable) removed++;
            return !isDeletable;
          });
          return { ...prev, transfers: kept };
        });
        showToast(
          removed === 1
            ? 'A fost curățată 1 încercare neexecutată.'
            : `Au fost curățate ${removed} încercări neexecutate.`
        );
        return;
      }
      const { deletedCount } = await window.api.clearFailedTransfers();
      await refreshRealState();
      showToast(
        deletedCount === 1
          ? 'A fost curățată 1 încercare neexecutată.'
          : `Au fost curățate ${deletedCount} încercări neexecutate.`
      );
    } catch (err) {
      showToast(
        splitFriendlyError(err, 'Nu am putut curăța încercările eșuate.').messageRo,
        'info'
      );
    }
  }, [isDemoMode, refreshRealState, showToast]);

  const handleMarkCompletedWithoutWhatsApp = useCallback(
    async (transferId: string) => {
      setBusyTransferId(transferId);
      try {
        if (isDemoMode) {
          setDemoBundle((prev) => ({
            ...prev,
            snapshot: {
              ...prev.snapshot,
              attentionItems: prev.snapshot.attentionItems.filter(
                (a) => a.transferId !== transferId
              )
            },
            transfers: prev.transfers.map((t) =>
              t.id === transferId
                ? {
                    ...t,
                    status: 'COMPLETED',
                    whatsappMode: 'skipped_no_phone',
                    updatedAt: new Date().toISOString()
                  }
                : t
            )
          }));
          showToast('Plata a fost marcată ca finalizată fără WhatsApp.');
          return;
        }
        await window.api.markCashierNotified({ transferId, skippedNoPhone: true });
        await refreshRealState();
        showToast('Plata a fost marcată ca finalizată fără WhatsApp.');
      } catch (err) {
        showToast(
          splitFriendlyError(err, 'Nu am putut finaliza plata acum.').messageRo,
          'info'
        );
      } finally {
        setBusyTransferId(null);
      }
    },
    [isDemoMode, refreshRealState, showToast]
  );

  const handleFinishWithoutWhatsApp = useCallback(
    async (transferId: string) => {
      setWaActionBusyId(transferId);
      setBusyTransferId(transferId);
      try {
        if (isDemoMode) {
          setDemoBundle((prev) => ({
            ...prev,
            snapshot: {
              ...prev.snapshot,
              attentionItems: prev.snapshot.attentionItems.filter(
                (a) => a.transferId !== transferId
              )
            },
            transfers: prev.transfers.map((t) =>
              t.id === transferId
                ? {
                    ...t,
                    status: 'COMPLETED',
                    whatsappMode: 'skipped_user',
                    skipWhatsApp: true,
                    lastErrorCode: null,
                    lastErrorMessageRo: null,
                    updatedAt: new Date().toISOString()
                  }
                : t
            )
          }));
          setActiveBatch((prev) => {
            if (!prev) return prev;
            const nextItems = prev.items.map((it) =>
              it.transferId === transferId
                ? {
                    ...it,
                    step: 'done' as const,
                    status: 'COMPLETED' as const,
                    whatsappSkippedByUser: true,
                    errorCode: null,
                    messageRo: 'Finalizată fără mesaj WhatsApp'
                  }
                : it
            );
            const updated: BatchRunProgress = {
              ...prev,
              items: nextItems,
              updatedAt: new Date().toISOString()
            };
            setAssistedSheet((cur) =>
              cur?.kind === 'george_running' ? { kind: 'george_running', progress: updated } : cur
            );
            return updated;
          });
          setAssistedSheet((cur) =>
            cur?.kind === 'whatsapp_safe' && cur.transferId === transferId
              ? {
                  kind: 'completed',
                  headlineRo: 'Plată finalizată fără mesaj WhatsApp (Demo)',
                  detailRo: 'Dovada este salvată în Istoric și Dovezi.',
                  pdfPath: cur.pdfPath
                }
              : cur
          );
          showToast('Plata a fost finalizată fără mesaj WhatsApp.');
          return;
        }
        const tr = await window.api.markCashierNotified({
          transferId,
          skippedByUser: true
        });
        await refreshRealState();
        setActiveBatch((prev) => {
          if (!prev) return prev;
          const nextItems = prev.items.map((it) =>
            it.transferId === transferId
              ? {
                  ...it,
                  step: 'done' as const,
                  status: 'COMPLETED' as const,
                  whatsappSkippedByUser: true,
                  errorCode: null,
                  messageRo: 'Finalizată fără mesaj WhatsApp'
                }
              : it
          );
          const allDone = nextItems.every((it) => it.step === 'done' || it.step === 'stopped');
          const updated: BatchRunProgress = {
            ...prev,
            phase: allDone ? 'completed' : prev.phase,
            items: nextItems,
            updatedAt: new Date().toISOString()
          };
          setAssistedSheet((cur) =>
            cur?.kind === 'george_running' ? { kind: 'george_running', progress: updated } : cur
          );
          return updated;
        });
        setAssistedSheet((cur) =>
          cur?.kind === 'whatsapp_safe' && cur.transferId === transferId
            ? {
                kind: 'completed',
                headlineRo: 'Plată finalizată fără mesaj WhatsApp',
                detailRo: 'Dovada rămâne arhivată local și în Istoric și Dovezi.',
                pdfPath: tr.archivedPdfPath,
                amountBani: tr.amountBani
              }
            : cur
        );
        showToast('Plata a fost finalizată fără mesaj WhatsApp.');
      } catch (err) {
        showToast(
          splitFriendlyError(err, 'Nu am putut finaliza plata fără mesaj acum.').messageRo,
          'info'
        );
        throw err;
      } finally {
        setWaActionBusyId(null);
        setBusyTransferId(null);
      }
    },
    [isDemoMode, refreshRealState, showToast]
  );

  const handleSendWhatsAppForTransfer = useCallback(
    async (tr: PaymentTransfer, opts?: { explicitManualSend?: boolean }) => {
      setBusyTransferId(tr.id);
      try {
        const currentSnap = isDemoMode ? demoBundle.snapshot : realSnapshotRef.current;
        const currentCfg = isDemoMode ? demoBundle.settings : realSettingsRef.current;
        const loc = currentSnap.locations.find(
          (l) =>
            l.portalAccountId === tr.portalAccountId && l.consumptionId === tr.consumptionId
        );
        const portalAcc = currentSnap.portalAccounts.find((a) => a.id === tr.portalAccountId);
        const isPersonal =
          loc?.rule === 'PERSONAL_NO_CASHIER' || portalAcc?.kind === 'personal';
        const isResendOnly = Boolean(opts?.explicitManualSend || tr.status === 'COMPLETED');
        const phoneE164 = loc?.cashierPhoneE164?.trim() ?? '';
        const isPortalExisting = tr.proofSource === 'portal_existing';

        if (isPersonal) {
          showToast(
            'Nu se trimite mesaj casierului pentru o locație personală.',
            'info'
          );
          return;
        }

        // On resend from History, open WhatsAppSafeSheet even if phone is missing so user sees phone guidance.
        if (!isResendOnly && !phoneE164) {
          showToast(
            'Nu este configurat numărul de telefon al casierului pentru această biserică.',
            'info'
          );
          return;
        }

        const chosenTemplateMode =
          tr.whatsappTemplateMode ??
          (loc?.sendReimbursementTemplate ? 'reimbursement' : 'proof');
        const template =
          chosenTemplateMode === 'reimbursement'
            ? loc?.formality === 'tu'
              ? currentCfg.reimbursementTemplateTu
              : currentCfg.reimbursementTemplatePolite
            : loc?.formality === 'tu'
              ? currentCfg.proofTemplateTu
              : currentCfg.proofTemplatePolite;
        const msg = renderTemplate(template, {
          casier: loc?.cashierName || 'Casier',
          biserica: tr.locationName,
          furnizor: tr.providerName,
          nrFactura: tr.invoiceNumber,
          suma: formatRon(tr.amountBani),
          dataPlata: formatProvenPaymentDate(tr.bankConfirmedAt),
          referinta: tr.paymentReference,
          nrOrdin: tr.bankOrderId ?? undefined
        });
        let waMeUrl: string | null = null;
        if (phoneE164) {
          try {
            waMeUrl = `https://wa.me/${toWaDigits(phoneE164)}?text=${encodeURIComponent(msg)}`;
          } catch {
            waMeUrl = null;
          }
        }

        if (isDemoMode || isResendOnly) {
          setAssistedSheet({
            kind: 'whatsapp_safe',
            transferId: tr.id,
            locationName: tr.locationName,
            cashierName: loc?.cashierName || 'Casier',
            cashierPhone: phoneE164,
            messageText: msg,
            waMeUrl,
            pdfPath: tr.archivedPdfPath,
            whatsappReady: Boolean(waMeUrl && msg.trim() && (tr.archivedPdfPath || isPortalExisting)),
            isPersonal: false,
            isPortalExisting,
            isResendOnly
          });
          return;
        }

        const updated = await window.api.startWhatsAppSend({
          transferId: tr.id,
          templateMode: chosenTemplateMode
        });
        await refreshRealState();
        if (updated.status === 'COMPLETED') {
          setAssistedSheet({
            kind: 'completed',
            headlineRo: 'Plată finalizată și dovadă trimisă',
            detailRo: 'Dovada a fost trimisă casierului și salvată în Istoric și Dovezi.',
            pdfPath: updated.archivedPdfPath,
            amountBani: updated.amountBani
          });
        } else {
          setAssistedSheet({
            kind: 'whatsapp_safe',
            transferId: updated.id,
            locationName: tr.locationName,
            cashierName: loc?.cashierName || 'Casier',
            cashierPhone: phoneE164,
            messageText: msg,
            waMeUrl,
            pdfPath: updated.archivedPdfPath,
            whatsappReady: Boolean(waMeUrl && msg.trim() && (updated.archivedPdfPath || isPortalExisting)),
            isPersonal: false,
            isPortalExisting,
            isResendOnly: false
          });
        }
      } catch (err) {
        const friendly = splitFriendlyError(
          err,
          'Nu am putut pregăti trimiterea pe WhatsApp acum.'
        );
        showToast(friendly.messageRo, 'info');
      } finally {
        setBusyTransferId(null);
      }
    },
    [demoBundle, isDemoMode, refreshRealState, showToast]
  );

  const handleRetryWhatsAppById = useCallback(
    async (transferId: string) => {
      const list = isDemoMode ? demoBundle.transfers : realTransfersRef.current;
      const tr = list.find((t) => t.id === transferId);
      if (!tr) {
        showToast('Transferul nu a fost găsit în istoricul local.', 'info');
        return;
      }
      setWaActionBusyId(transferId);
      try {
        await handleSendWhatsAppForTransfer(tr);
      } finally {
        setWaActionBusyId(null);
      }
    },
    [demoBundle.transfers, handleSendWhatsAppForTransfer, isDemoMode, showToast]
  );

  const handleCopyDiagnostics = useCallback(async () => {
    if (isDemoMode) {
      const diag = buildDemoDiagnostics();
      try {
        await navigator.clipboard.writeText(diag.redactedText);
      } catch {
        // ignore
      }
      showToast('Raport diagnostic demonstrativ copiat (fără date bancare).');
      return;
    }
    const text = await window.api.copyRedactedDiagnostics();
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // Main process already copied to OS clipboard
    }
    showToast('Raport diagnostic copiat (fără date bancare).');
  }, [isDemoMode, showToast]);

  const handleLoadInvoiceLines = useCallback(
    async (invoice: InvoiceRecord): Promise<InvoiceLineItem[]> => {
      if (isDemoMode) {
        return getDemoInvoiceLines(invoice);
      }
      return window.api.getInvoiceLines({
        portalAccountId: invoice.portalAccountId,
        consumptionId: invoice.consumptionId,
        month: invoice.issueDate.slice(0, 7),
        invoiceNumber: invoice.invoiceNumber
      });
    },
    [isDemoMode]
  );

  const handleExportBackup = useCallback(
    async (passphrase: string, backupMode: BackupMode): Promise<BackupExportResult> => {
      if (isDemoMode) {
        await new Promise((r) => window.setTimeout(r, 450));
        const docsIncluded =
          backupMode === 'full'
            ? demoBundle.transfers.filter((t) => Boolean(t.archivedPdfPath)).length
            : 0;
        return {
          exported: true,
          filePath: '/Users/demo/Desktop/utilitati-muntenia-demo.muntenia-backup',
          recordCount: demoBundle.transfers.length,
          locationCount: demoBundle.snapshot.locations.length,
          formatVersion: 2,
          mode: backupMode,
          documentsIncluded: docsIncluded,
          documentsMissing: 0,
          documentsCorrupted: 0,
          warnings: []
        };
      }
      return window.api.exportBackup(passphrase, backupMode);
    },
    [demoBundle, isDemoMode]
  );

  const handlePreviewBackup = useCallback(
    async (passphrase: string): Promise<BackupImportPreview> => {
      if (isDemoMode) {
        await new Promise((r) => window.setTimeout(r, 400));
        return {
          formatVersion: 2,
          exportedAt: new Date().toISOString(),
          schemaVersion: 3,
          sourcePlatform: 'macos',
          locationsCount: demoBundle.snapshot.locations.length,
          transfersCount: demoBundle.transfers.length,
          documentsCount: 2,
          documentsValidCount: 2,
          documentsCorruptedCount: 0,
          documentsMissingRefCount: 0,
          transfersToInsert: 1,
          transfersToUpdate: 0,
          transfersProtectedLocal: 2,
          conflicts: [],
          isOlderThanLocalHistory: false,
          isFreshDevice: false,
          requiresPostRestoreSync: true,
          warnings: [],
          previewToken: 'demo-preview-token',
          cancelled: false
        };
      }
      return window.api.previewBackup(passphrase);
    },
    [demoBundle, isDemoMode]
  );

  const handleImportBackup = useCallback(
    async (passphrase: string, previewToken?: string): Promise<BackupImportSummary> => {
      if (isDemoMode) {
        await new Promise((r) => window.setTimeout(r, 450));
        setDemoBundle((prev) => ({
          ...prev,
          snapshot: {
            ...prev.snapshot,
            postRestoreSyncRequired: true,
            postRestoreSyncReasonRo:
              'Backup demonstrativ restaurat. Apasă „Actualizează facturile” pentru a reconfirma starea portalului.'
          }
        }));
        return {
          imported: true,
          safetySnapshotPath: '/Users/demo/ledger-pre-import.bak',
          locationsMerged: 4,
          transfersInserted: 1,
          transfersUpdated: 0,
          transfersProtectedKept: 2,
          formatVersion: 2,
          documentsRestored: 2,
          documentsAlreadyPresent: 0,
          documentsMissing: 0,
          documentsCorrupted: 0,
          conflicts: [],
          requiresPostRestoreSync: true,
          postRestoreSyncReasonRo:
            'Backup demonstrativ restaurat. Actualizează facturile înainte de a iniția o plată nouă.',
          warnings: []
        };
      }
      const res = await window.api.importBackup(passphrase, previewToken);
      await refreshRealState();
      return res;
    },
    [isDemoMode, refreshRealState]
  );

  const handleRecoverMissingPdf = useCallback(
    async (input: {
      transferId: string;
      filePath: string;
      visualConfirmed: boolean;
    }): Promise<PaymentTransfer> => {
      if (isDemoMode) {
        await new Promise((r) => window.setTimeout(r, 450));
        let updatedTransfer: PaymentTransfer | null = null;
        setDemoBundle((prev) => ({
          ...prev,
          transfers: prev.transfers.map((t) => {
            if (t.id !== input.transferId) return t;
            updatedTransfer = {
              ...t,
              archivedPdfPath: input.filePath,
              lastErrorCode: null,
              lastErrorMessageRo: null,
              status: t.status === 'PARTIAL_FAILED_PORTAL' ? 'PORTAL_UPLOADED' : t.status,
              updatedAt: new Date().toISOString()
            };
            return updatedTransfer;
          })
        }));
        showToast('Dovada PDF a fost recuperată (mod demonstrativ).');
        if (updatedTransfer) return updatedTransfer;
        throw new Error('Transferul demonstrativ nu a fost găsit.');
      }
      const updated = await window.api.recoverMissingPdf(input);
      await refreshRealState();
      showToast('Dovada PDF a fost recuperată cu succes.');
      return updated;
    },
    [isDemoMode, refreshRealState, showToast]
  );

  // ==================== PHASE 3 ACTIONS ====================

  const handleReconnectPortalAccount = useCallback(
    async (input: {
      portalAccountId: string;
      label: string;
      email: string;
      password: string;
    }) => {
      if (isDemoMode) {
        const now = new Date().toISOString();
        setDemoBundle((prev) => ({
          ...prev,
          snapshot: {
            ...prev.snapshot,
            portalAccounts: prev.snapshot.portalAccounts.map((a) =>
              a.id === input.portalAccountId
                ? {
                    ...a,
                    label: input.label,
                    email: input.email,
                    hasStoredPassword: true,
                    updatedAt: now
                  }
                : a
            )
          }
        }));
        showToast('Contul importat a fost reconectat (mod demonstrativ).');
        return;
      }
      await window.api.reconnectPortalAccount(input);
      await refreshRealState();
      showToast('Contul importat a fost reconectat păstrând întregul istoric.');
    },
    [isDemoMode, refreshRealState, showToast]
  );

  const handlePreviewProofImport = useCallback(async (): Promise<BatchProofImportPreview> => {
    if (isDemoMode) {
      await new Promise((r) => window.setTimeout(r, 350));
      return buildDemoBatchProofPreview(demoBundle);
    }
    return window.api.previewProofImport();
  }, [demoBundle, isDemoMode]);

  const handleCommitProofImport = useCallback(
    async (input: {
      previewToken: string;
      items: Array<{ fileIndex: number; invoiceRecordId: string; visualConfirmed: boolean }>;
    }): Promise<BatchProofImportResult> => {
      if (isDemoMode) {
        await new Promise((r) => window.setTimeout(r, 400));
        showToast(
          `${input.items.length} ${
            input.items.length === 1 ? 'dovadă arhivată' : 'dovezi arhivate'
          } (mod demonstrativ).`
        );
        return {
          importedCount: input.items.length,
          skippedDuplicateCount: 1,
          skippedInvalidCount: 0,
          archivedTransferIds: input.items.map((_, idx) => `demo-import-tr-${idx}`),
          warnings: []
        };
      }
      const res = await window.api.commitProofImport(input);
      await refreshRealState();
      showToast(
        `${res.importedCount} ${
          res.importedCount === 1 ? 'dovadă arhivată' : 'dovezi arhivate'
        }.`
      );
      return res;
    },
    [isDemoMode, refreshRealState, showToast]
  );

  const handlePreviewStatementCsvImport =
    useCallback(async (): Promise<StatementCsvImportPreview> => {
      if (isDemoMode) {
        setImportProgress({
          phase: 'matching',
          processedRows: 2,
          totalRows: 3,
          percent: 66,
          messageRo: 'Se potrivesc tranzacțiile din extrasul demonstrativ…'
        });
        await new Promise((r) => window.setTimeout(r, 350));
        setImportProgress(null);
        return buildDemoStatementCsvPreview(demoBundle);
      }
      try {
        return await window.api.previewStatementCsvImport();
      } finally {
        setImportProgress(null);
      }
    }, [demoBundle, isDemoMode]);

  const handleCommitStatementCsvImport = useCallback(
    async (input: {
      previewToken: string;
      decisions: Array<{
        rowIndex: number;
        fingerprint: string;
        selectedTransferId: string | null;
        selectedInvoiceRecordId: string | null;
      }>;
    }): Promise<StatementCsvImportResult> => {
      if (isDemoMode) {
        await new Promise((r) => window.setTimeout(r, 400));
        showToast(`${input.decisions.length} rânduri importate din extrasul CSV (Demo).`);
        return {
          importedCount: input.decisions.length,
          skippedDuplicateCount: 1,
          skippedErrorCount: 0,
          warnings: []
        };
      }
      const res = await window.api.commitStatementCsvImport(input);
      await refreshRealState();
      showToast(`${res.importedCount} rânduri din extrasul CSV au fost salvate.`);
      return res;
    },
    [isDemoMode, refreshRealState, showToast]
  );

  const handleGenerateCommunityReport = useCallback(
    async (input: {
      axis: ReportDateAxis;
      year?: number | null;
      month?: string | null;
      portalAccountId?: string | null;
      consumptionId?: string | null;
    }): Promise<MonthlyCommunityReport> => {
      if (isDemoMode) {
        return buildDemoCommunityReport(demoBundle, input);
      }
      return window.api.generateCommunityReport(input);
    },
    [demoBundle, isDemoMode]
  );

  const handleExportCashierMonthlyPdf = useCallback(
    async (input: {
      axis: ReportDateAxis;
      year?: number | null;
      month?: string | null;
      portalAccountId?: string | null;
      consumptionId?: string | null;
    }): Promise<CashierMonthlyPdfExportResult> => {
      if (isDemoMode) {
        const rep = buildDemoCommunityReport(demoBundle, input);
        const confirmedRows = rep.rows.filter(
          (r) =>
            !r.isPersonalLocation &&
            !r.isOffsettingPair &&
            !r.hasDataContradiction &&
            stringToBani(r.paidToConferenceBani) > 0n
        );
        const totalBani = confirmedRows.reduce(
          (sum, r) => sum + stringToBani(r.paidToConferenceBani),
          0n
        );
        showToast('Rezumat PDF casier demonstrativ pregătit (fără scriere pe disc).', 'info');
        return {
          exported: true,
          cancelled: false,
          filePath: '/Users/demo/Desktop/Rezumat-Casier-Demo.pdf',
          confirmedCount: confirmedRows.length,
          totalConfirmedBani: baniToString(totalBani),
          excludedUncertainCount: 0
        };
      }
      const res = await window.api.exportCommunityReportPdf(input);
      if (res.exported) {
        showToast(
          `Rezumat PDF salvat: ${res.confirmedCount} ${
            res.confirmedCount === 1 ? 'plată confirmată' : 'plăți confirmate'
          } · ${formatRon(res.totalConfirmedBani)}.`
        );
      }
      return res;
    },
    [demoBundle, isDemoMode, showToast]
  );

  const handleRecordCashierRequestAction = useCallback((invoiceRecordId: string) => {
    const nowIso = new Date().toISOString();
    setCashierRequestLog((prev) => {
      const next = { ...prev, [invoiceRecordId]: nowIso };
      try {
        window.localStorage.setItem('um:cashier-request-log', JSON.stringify(next));
      } catch {
        // ignore storage errors
      }
      return next;
    });
  }, []);

  const handleExportCommunityReportCsv = useCallback(
    async (input: {
      axis: ReportDateAxis;
      year?: number | null;
      month?: string | null;
      portalAccountId?: string | null;
      consumptionId?: string | null;
    }): Promise<{ exported: boolean; cancelled?: boolean; filePath: string | null }> => {
      if (isDemoMode) {
        showToast('Export CSV demonstrativ pregătit (fără scriere pe disc).', 'info');
        return {
          exported: true,
          cancelled: false,
          filePath: '/Users/demo/Desktop/Raport-Utilitati-Demo.csv'
        };
      }
      const res = await window.api.exportCommunityReportCsv(input);
      if (res.exported) {
        showToast('Raportul CSV a fost salvat cu succes.');
      }
      return res;
    },
    [isDemoMode, showToast]
  );

  const availableReportYears = useMemo(() => {
    const years = new Set<number>();
    const addDate = (raw: string | null | undefined) => {
      if (!raw) return;
      const y = Number.parseInt(raw.slice(0, 4), 10);
      if (Number.isFinite(y) && y >= 2000 && y <= 2100) years.add(y);
    };
    for (const inv of snapshot.invoices) {
      if (inv.isHidden) continue;
      addDate(inv.issueDate);
      if (inv.isPaid) addDate(inv.opDate);
    }
    for (const tr of transfers) {
      addDate(tr.bankConfirmedAt);
    }
    return Array.from(years).sort((a, b) => b - a);
  }, [snapshot.invoices, transfers]);

  const handleSetInvoiceHidden = useCallback(
    async (invoiceRecordId: string, hidden: boolean, reason?: string) => {
      if (isDemoMode) {
        const now = new Date().toISOString();
        setDemoBundle((prev) => {
          const nextInvoices = prev.snapshot.invoices.map((inv) =>
            inv.id === invoiceRecordId
              ? {
                  ...inv,
                  isHidden: hidden,
                  hiddenReason: hidden ? reason ?? '' : null,
                  hiddenAt: hidden ? now : null
                }
              : inv
          );
          const nextTotalPayable = nextInvoices
            .filter(
              (inv) =>
                inv.classification === 'PAYABLE' && !inv.activeTransferId && !inv.isHidden
            )
            .reduce((acc, inv) => acc + stringToBani(inv.remainingBani), 0n);
          return {
            ...prev,
            snapshot: {
              ...prev.snapshot,
              invoices: nextInvoices,
              totalPayableBani: baniToString(nextTotalPayable)
            }
          };
        });
        showToast(
          hidden
            ? reason === 'Plătită din alt fond'
              ? 'Factura a fost marcată „Plătită din alt fond” (mod demonstrativ). O găsești în fila „Ascunse”.'
              : 'Factura a fost ascunsă (mod demonstrativ). O găsești în fila „Ascunse”.'
            : 'Factura este din nou vizibilă (mod demonstrativ).'
        );
        return;
      }
      const nextSnap = await window.api.setInvoiceHidden({ invoiceRecordId, hidden, reason });
      setRealSnapshot(nextSnap);
      await refreshRealState();
      showToast(
        hidden
          ? reason === 'Plătită din alt fond'
            ? 'Factura a fost marcată „Plătită din alt fond” și scoasă din „De plată”. O găsești oricând în fila „Ascunse”.'
            : 'Factura a fost ascunsă din totaluri și plăți. O găsești oricând în fila „Ascunse”.'
          : 'Factura a fost readusă în listele active.'
      );
    },
    [isDemoMode, refreshRealState, showToast]
  );

  const handleSetInvoicesHiddenBulk = useCallback(
    async (invoiceRecordIds: string[], hidden: boolean, reason?: string) => {
      if (invoiceRecordIds.length === 0) return;
      try {
        if (isDemoMode) {
          const idSet = new Set(invoiceRecordIds);
          const now = new Date().toISOString();
          setDemoBundle((prev) => {
            const nextInvoices = prev.snapshot.invoices.map((inv) =>
              idSet.has(inv.id)
                ? {
                    ...inv,
                    isHidden: hidden,
                    hiddenReason: hidden ? reason ?? '' : null,
                    hiddenAt: hidden ? now : null
                  }
                : inv
            );
            const nextTotalPayable = nextInvoices
              .filter(
                (inv) =>
                  inv.classification === 'PAYABLE' && !inv.activeTransferId && !inv.isHidden
              )
              .reduce((acc, inv) => acc + stringToBani(inv.remainingBani), 0n);
            return {
              ...prev,
              snapshot: {
                ...prev.snapshot,
                invoices: nextInvoices,
                totalPayableBani: baniToString(nextTotalPayable)
              }
            };
          });
          setSelectionClearToken((n) => n + 1);
          showToast(
            hidden
              ? reason === 'Plătită din alt fond'
                ? invoiceRecordIds.length === 1
                  ? '1 factură a fost marcată „Plătită din alt fond” și mutată în „Ascunse” (mod demonstrativ).'
                  : `${invoiceRecordIds.length} facturi au fost marcate „Plătită din alt fond” și mutate în „Ascunse” (mod demonstrativ).`
                : `${invoiceRecordIds.length} facturi ascunse (mod demonstrativ).`
              : `${invoiceRecordIds.length} facturi afișate din nou (mod demonstrativ).`
          );
          return;
        }
        const nextSnap = await window.api.setInvoicesHiddenBulk({
          invoiceRecordIds,
          hidden,
          reason
        });
        setRealSnapshot(nextSnap);
        setSelectionClearToken((n) => n + 1);
        await refreshRealState();
        showToast(
          hidden
            ? reason === 'Plătită din alt fond'
              ? invoiceRecordIds.length === 1
                ? '1 factură a fost marcată „Plătită din alt fond” și mutată în „Ascunse”.'
                : `${invoiceRecordIds.length} facturi au fost marcate „Plătită din alt fond” și mutate în „Ascunse”.`
              : `${invoiceRecordIds.length} facturi au fost ascunse. Le găsești oricând în fila „Ascunse”.`
            : `${invoiceRecordIds.length} facturi au fost readuse în listele active.`
        );
      } catch (err) {
        showToast(
          splitFriendlyError(
            err,
            'Nu am putut ascunde facturile selectate. Selecția a fost păstrată.'
          ).messageRo,
          'info'
        );
      }
    },
    [isDemoMode, refreshRealState, showToast]
  );

  const hiddenInvoicesCount = useMemo(
    () => scopedSnapshot.invoices.filter((i) => Boolean(i.isHidden)).length,
    [scopedSnapshot.invoices]
  );

  const payableCount = useMemo(
    () =>
      scopedSnapshot.invoices.filter(
        (i) =>
          i.classification === 'PAYABLE' &&
          !i.isPaid &&
          !i.activeTransferId &&
          !i.isHidden &&
          !i.advanceOverAllocated &&
          !i.advanceDoubleCountingConflict &&
          i.advancePortalUploadState !== 'pending_uncertain' &&
          getInvoiceNetToPayBani(i) > 0n
      ).length,
    [scopedSnapshot.invoices]
  );

  const recomputeDemoInvoicesWithAdvances = useCallback(
    (
      invoices: InvoiceRecord[],
      sources: AdvanceSource[],
      allocations: AdvanceAllocation[],
      reconciliations: AdvanceReconciliation[] = []
    ): { invoices: InvoiceRecord[]; totalPayableBani: string } => {
      const nextInvoices = recomputeDemoInvoicesWithAdvancesHelper(
        invoices,
        sources,
        allocations,
        reconciliations
      );
      const totalPayableBani = baniToString(
        nextInvoices
          .filter(
            (i) =>
              i.classification === 'PAYABLE' &&
              !i.isPaid &&
              !i.activeTransferId &&
              !i.isHidden &&
              !i.advanceOverAllocated &&
              !i.advanceDoubleCountingConflict &&
              i.advancePortalUploadState !== 'pending_uncertain' &&
              getInvoiceNetToPayBani(i) > 0n
          )
          .reduce((acc, i) => acc + getInvoiceNetToPayBani(i), 0n)
      );
      return { invoices: nextInvoices, totalPayableBani };
    },
    []
  );

  const handleCreateAdvanceSource = useCallback(
    async (input: {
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
    }): Promise<AdvanceSource> => {
      if (!isDemoMode) {
        getRefreshController();
        const seqBefore = refreshControllerRef.current!.getSnapshotSeq();
        const created = await window.api.createAdvanceSource(input);
        await refreshControllerRef.current!.refreshIfNoPushSince(seqBefore);
        showToast('Sursa de avans a fost salvată.');
        return created;
      }
      const now = new Date().toISOString();
      const loc = demoBundle.snapshot.locations.find(
        (l) =>
          l.portalAccountId === input.portalAccountId && l.consumptionId === input.consumptionId
      );
      const sourceInv = input.sourceInvoiceRecordId
        ? demoBundle.snapshot.invoices.find((inv) => inv.id === input.sourceInvoiceRecordId)
        : undefined;
      const resolvedProviderName = input.allowAnyProvider
        ? ''
        : (input.providerName?.trim() || (input.sourceKind === 'invoice_paid' ? sourceInv?.providerName?.trim() ?? '' : ''));
      if (!input.allowAnyProvider && !resolvedProviderName) {
        throw new Error(
          'Selectează un furnizor pentru acest avans sau bifează explicit „Valabil pentru orice furnizor”.'
        );
      }
      const createdId = `demo_adv_${Date.now()}`;
      const initCp: AdvanceReconciliation | null = input.initialCheckpoint
        ? {
            id: `demo_avr_${Date.now()}`,
            advanceSourceId: createdId,
            kind: 'checkpoint',
            cutoffMode: input.initialCheckpoint.cutoffMode,
            effectiveDate: input.initialCheckpoint.effectiveDate,
            confirmedBalanceBani: input.initialCheckpoint.confirmedBalanceBani,
            deltaBani: baniToString(
              stringToBani(input.initialCheckpoint.confirmedBalanceBani) -
                stringToBani(input.initialAmountBani)
            ),
            linkedInvoiceRecordId: null,
            documentRelPath: null,
            documentFileName: '',
            documentSha256: null,
            documentSizeBytes: null,
            note: input.initialCheckpoint.note ?? '',
            status: 'active',
            createdAt: now,
            reversedAt: null
          }
        : null;
      const created: AdvanceSource = {
        id: createdId,
        portalAccountId: input.portalAccountId,
        consumptionId: input.consumptionId,
        locationName: input.locationName || loc?.name || input.consumptionId,
        providerName: resolvedProviderName,
        providerCif: input.allowAnyProvider ? null : (sourceInv?.cif ?? null),
        sourceKind: input.sourceKind,
        sourceInvoiceRecordId: input.sourceInvoiceRecordId ?? null,
        sourceInvoiceNumber: input.sourceInvoiceNumber ?? '',
        sourceTransferId: null,
        sourceIssueDate: sourceInv?.issueDate ?? null,
        initialAmountBani: input.initialAmountBani,
        consumedBani: '0',
        remainingBani: initCp
          ? initCp.confirmedBalanceBani ?? input.initialAmountBani
          : input.initialAmountBani,
        activeCheckpoint: initCp,
        anchorBalanceBani: initCp
          ? initCp.confirmedBalanceBani ?? input.initialAmountBani
          : input.initialAmountBani,
        note: input.note ?? '',
        status: 'active',
        createdAt: now,
        updatedAt: now
      };
      setDemoBundle((prev) => ({
        ...prev,
        snapshot: {
          ...prev.snapshot,
          advanceSources: [created, ...(prev.snapshot.advanceSources ?? [])],
          advanceReconciliations: initCp
            ? [initCp, ...(prev.snapshot.advanceReconciliations ?? [])]
            : prev.snapshot.advanceReconciliations ?? []
        }
      }));
      showToast('Sursă de avans adăugată (mod demonstrativ).');
      return created;
    },
    [
      isDemoMode,
      demoBundle.snapshot.locations,
      demoBundle.snapshot.invoices,
      getRefreshController,
      showToast
    ]
  );

  const handleRecordAdvanceCheckpoint = useCallback(
    async (input: {
      advanceSourceId: string;
      cutoffMode: AdvanceCutoffMode;
      effectiveDate: string;
      confirmedBalanceBani: string;
      sourceDocumentPath?: string;
      note?: string;
    }): Promise<{ source: AdvanceSource; reconciliation: AdvanceReconciliation }> => {
      if (!isDemoMode) {
        getRefreshController();
        const seqBefore = refreshControllerRef.current!.getSnapshotSeq();
        const res = await window.api.recordAdvanceCheckpoint(input);
        await refreshControllerRef.current!.refreshIfNoPushSince(seqBefore);
        showToast('Soldul confirmat a fost salvat.');
        return res;
      }
      const src = (demoBundle.snapshot.advanceSources ?? []).find(
        (s) => s.id === input.advanceSourceId
      );
      if (!src) throw new Error('Sursa de avans nu a fost găsită.');
      const now = new Date().toISOString();
      const recon: AdvanceReconciliation = {
        id: `demo_avr_${Date.now()}`,
        advanceSourceId: src.id,
        kind: 'checkpoint',
        cutoffMode: input.cutoffMode,
        effectiveDate: input.effectiveDate,
        confirmedBalanceBani: input.confirmedBalanceBani,
        deltaBani: '0',
        linkedInvoiceRecordId: null,
        documentRelPath: null,
        documentFileName: input.sourceDocumentPath?.split(/[\\/]/).pop() ?? '',
        documentSha256: null,
        documentSizeBytes: null,
        note: input.note ?? '',
        status: 'active',
        createdAt: now,
        reversedAt: null
      };
      const allRecons = [recon, ...(demoBundle.snapshot.advanceReconciliations ?? [])];
      const srcRecons = allRecons.filter((r) => r.advanceSourceId === src.id && r.status === 'active');
      const srcAllocs = (demoBundle.snapshot.advanceAllocations ?? []).filter(
        (a) => a.advanceSourceId === src.id && a.status === 'active'
      );
      const bal = computeAdvanceSourceBalance({
        initialAmountBani: src.initialAmountBani,
        reconciliations: srcRecons,
        allocations: srcAllocs
      });
      const updatedSource: AdvanceSource = {
        ...src,
        consumedBani: baniToString(bal.postAnchorConsumedBani),
        remainingBani: baniToString(bal.remainingBani),
        activeCheckpoint: bal.activeCheckpoint,
        anchorBalanceBani: baniToString(bal.anchorBalanceBani),
        updatedAt: now
      };
      setDemoBundle((prev) => {
        const nextSources = (prev.snapshot.advanceSources ?? []).map((s) =>
          s.id === src.id ? updatedSource : s
        );
        const recomputed = recomputeDemoInvoicesWithAdvances(
          prev.snapshot.invoices,
          nextSources,
          prev.snapshot.advanceAllocations ?? [],
          allRecons
        );
        return {
          ...prev,
          snapshot: {
            ...prev.snapshot,
            advanceReconciliations: allRecons,
            advanceSources: nextSources,
            invoices: recomputed.invoices,
            totalPayableBani: recomputed.totalPayableBani
          }
        };
      });
      showToast('Sold confirmat salvat (mod demonstrativ).');
      return { source: updatedSource, reconciliation: recon };
    },
    [
      isDemoMode,
      demoBundle.snapshot.advanceSources,
      demoBundle.snapshot.advanceReconciliations,
      demoBundle.snapshot.advanceAllocations,
      recomputeDemoInvoicesWithAdvances,
      getRefreshController,
      showToast
    ]
  );

  const handleRecordAdvanceAdjustment = useCallback(
    async (input: {
      advanceSourceId: string;
      effectiveDate: string;
      deltaBani: string;
      linkedInvoiceRecordId?: string;
      sourceDocumentPath?: string;
      note?: string;
    }): Promise<{ source: AdvanceSource; reconciliation: AdvanceReconciliation }> => {
      if (!isDemoMode) {
        getRefreshController();
        const seqBefore = refreshControllerRef.current!.getSnapshotSeq();
        const res = await window.api.recordAdvanceAdjustment(input);
        await refreshControllerRef.current!.refreshIfNoPushSince(seqBefore);
        showToast('Consumul anterior a fost salvat.');
        return res;
      }
      const src = (demoBundle.snapshot.advanceSources ?? []).find(
        (s) => s.id === input.advanceSourceId
      );
      if (!src) throw new Error('Sursa de avans nu a fost găsită.');
      const now = new Date().toISOString();
      const recon: AdvanceReconciliation = {
        id: `demo_avr_${Date.now()}`,
        advanceSourceId: src.id,
        kind: 'adjustment',
        cutoffMode: null,
        effectiveDate: input.effectiveDate,
        confirmedBalanceBani: null,
        deltaBani: input.deltaBani,
        linkedInvoiceRecordId: input.linkedInvoiceRecordId ?? null,
        documentRelPath: null,
        documentFileName: '',
        documentSha256: null,
        documentSizeBytes: null,
        note: input.note ?? '',
        status: 'active',
        createdAt: now,
        reversedAt: null
      };
      const allRecons = [recon, ...(demoBundle.snapshot.advanceReconciliations ?? [])];
      const srcRecons = allRecons.filter((r) => r.advanceSourceId === src.id && r.status === 'active');
      const srcAllocs = (demoBundle.snapshot.advanceAllocations ?? []).filter(
        (a) => a.advanceSourceId === src.id && a.status === 'active'
      );
      const bal = computeAdvanceSourceBalance({
        initialAmountBani: src.initialAmountBani,
        reconciliations: srcRecons,
        allocations: srcAllocs
      });
      const updatedSource: AdvanceSource = {
        ...src,
        consumedBani: baniToString(bal.postAnchorConsumedBani),
        remainingBani: baniToString(bal.remainingBani),
        activeCheckpoint: bal.activeCheckpoint,
        anchorBalanceBani: baniToString(bal.anchorBalanceBani),
        updatedAt: now
      };
      setDemoBundle((prev) => {
        const nextSources = (prev.snapshot.advanceSources ?? []).map((s) =>
          s.id === src.id ? updatedSource : s
        );
        const recomputed = recomputeDemoInvoicesWithAdvances(
          prev.snapshot.invoices,
          nextSources,
          prev.snapshot.advanceAllocations ?? [],
          allRecons
        );
        return {
          ...prev,
          snapshot: {
            ...prev.snapshot,
            advanceReconciliations: allRecons,
            advanceSources: nextSources,
            invoices: recomputed.invoices,
            totalPayableBani: recomputed.totalPayableBani
          }
        };
      });
      showToast('Consum anterior salvat (mod demonstrativ).');
      return { source: updatedSource, reconciliation: recon };
    },
    [
      isDemoMode,
      demoBundle.snapshot.advanceSources,
      demoBundle.snapshot.advanceReconciliations,
      demoBundle.snapshot.advanceAllocations,
      recomputeDemoInvoicesWithAdvances,
      getRefreshController,
      showToast
    ]
  );

  const handleReverseAdvanceReconciliation = useCallback(
    async (input: {
      reconciliationId: string;
      note?: string;
    }): Promise<{ source: AdvanceSource; reconciliation: AdvanceReconciliation }> => {
      if (!isDemoMode) {
        getRefreshController();
        const seqBefore = refreshControllerRef.current!.getSnapshotSeq();
        const res = await window.api.reverseAdvanceReconciliation(input);
        await refreshControllerRef.current!.refreshIfNoPushSince(seqBefore);
        showToast('Înregistrarea a fost anulată.', 'info');
        return res;
      }
      const existing = (demoBundle.snapshot.advanceReconciliations ?? []).find(
        (r) => r.id === input.reconciliationId
      );
      if (!existing) throw new Error('Înregistrarea nu a fost găsită.');
      const src = (demoBundle.snapshot.advanceSources ?? []).find(
        (s) => s.id === existing.advanceSourceId
      );
      if (!src) throw new Error('Sursa de avans nu a fost găsită.');
      const now = new Date().toISOString();
      const updatedRecon: AdvanceReconciliation = {
        ...existing,
        status: 'reversed',
        reversedAt: now
      };
      const allRecons = (demoBundle.snapshot.advanceReconciliations ?? []).map((r) =>
        r.id === existing.id ? updatedRecon : r
      );
      const srcRecons = allRecons.filter((r) => r.advanceSourceId === src.id && r.status === 'active');
      const srcAllocs = (demoBundle.snapshot.advanceAllocations ?? []).filter(
        (a) => a.advanceSourceId === src.id && a.status === 'active'
      );
      const bal = computeAdvanceSourceBalance({
        initialAmountBani: src.initialAmountBani,
        reconciliations: srcRecons,
        allocations: srcAllocs
      });
      const updatedSource: AdvanceSource = {
        ...src,
        consumedBani: baniToString(bal.postAnchorConsumedBani),
        remainingBani: baniToString(bal.remainingBani),
        activeCheckpoint: bal.activeCheckpoint,
        anchorBalanceBani: baniToString(bal.anchorBalanceBani),
        updatedAt: now
      };
      setDemoBundle((prev) => {
        const nextSources = (prev.snapshot.advanceSources ?? []).map((s) =>
          s.id === src.id ? updatedSource : s
        );
        const recomputed = recomputeDemoInvoicesWithAdvances(
          prev.snapshot.invoices,
          nextSources,
          prev.snapshot.advanceAllocations ?? [],
          allRecons
        );
        return {
          ...prev,
          snapshot: {
            ...prev.snapshot,
            advanceReconciliations: allRecons,
            advanceSources: nextSources,
            invoices: recomputed.invoices,
            totalPayableBani: recomputed.totalPayableBani
          }
        };
      });
      showToast('Înregistrare anulată (mod demonstrativ).', 'info');
      return { source: updatedSource, reconciliation: updatedRecon };
    },
    [
      isDemoMode,
      demoBundle.snapshot.advanceSources,
      demoBundle.snapshot.advanceReconciliations,
      demoBundle.snapshot.advanceAllocations,
      recomputeDemoInvoicesWithAdvances,
      getRefreshController,
      showToast
    ]
  );

  const handleUploadAdvancePortalProof = useCallback(
    async (input: {
      invoiceRecordId: string;
      filePath?: string;
      reconciliationId?: string;
    }): Promise<UploadAdvancePortalProofResult> => {
      if (!isDemoMode) {
        getRefreshController();
        const seqBefore = refreshControllerRef.current!.getSnapshotSeq();
        const res = await window.api.uploadAdvancePortalProof(input);
        await refreshControllerRef.current!.refreshIfNoPushSince(seqBefore);
        showToast('Dovada avansului a fost încărcată pe portal.');
        return res;
      }
      const now = new Date().toISOString();
      setDemoBundle((prev) => ({
        ...prev,
        snapshot: {
          ...prev.snapshot,
          advanceAllocations: (prev.snapshot.advanceAllocations ?? []).map((a) =>
            a.targetInvoiceRecordId === input.invoiceRecordId
              ? {
                  ...a,
                  portalBlobId: 'demo-blob',
                  portalVerifiedAt: now,
                  portalUploadState: 'confirmed'
                }
              : a
          ),
          invoices: prev.snapshot.invoices.map((inv) =>
            inv.id === input.invoiceRecordId
              ? {
                  ...inv,
                  isPaid: true,
                  classification: 'PAID',
                  documentsBlobId: 'demo-blob',
                  advancePortalBlobId: 'demo-blob',
                  advancePortalVerifiedAt: now,
                  advancePortalUploadState: 'confirmed'
                }
              : inv
          )
        }
      }));
      showToast('Dovada avansului încărcată pe portal (mod demonstrativ).');
      return {
        invoiceRecordId: input.invoiceRecordId,
        portalBlobId: 'demo-blob',
        verifiedAt: now,
        portalProofRelPath: null,
        siblingUpdatedIds: []
      };
    },
    [isDemoMode, getRefreshController, showToast]
  );

  const handleVerifyAdvancePortalProof = useCallback(
    async (invoice: InvoiceRecord): Promise<VerifyAdvancePortalProofResult> => {
      if (!isDemoMode) {
        getRefreshController();
        const seqBefore = refreshControllerRef.current!.getSnapshotSeq();
        const res = await window.api.verifyAdvancePortalProof({ invoiceRecordId: invoice.id });
        await refreshControllerRef.current!.refreshIfNoPushSince(seqBefore);
        showToast(
          res.messageRo,
          res.outcome === 'confirmed' ? 'success' : 'info'
        );
        return res;
      }
      const now = new Date().toISOString();
      setDemoBundle((prev) => ({
        ...prev,
        snapshot: {
          ...prev.snapshot,
          advanceAllocations: (prev.snapshot.advanceAllocations ?? []).map((a) =>
            a.targetInvoiceRecordId === invoice.id && a.portalUploadState === 'pending_uncertain'
              ? {
                  ...a,
                  portalBlobId: a.portalBlobId || 'demo-blob-verified',
                  portalVerifiedAt: a.portalVerifiedAt || now,
                  portalUploadState: 'confirmed'
                }
              : a
          ),
          invoices: prev.snapshot.invoices.map((inv) =>
            inv.id === invoice.id
              ? {
                  ...inv,
                  isPaid: true,
                  classification: 'PAID',
                  documentsBlobId: inv.documentsBlobId || 'demo-blob-verified',
                  advancePortalBlobId: inv.advancePortalBlobId || 'demo-blob-verified',
                  advancePortalVerifiedAt: inv.advancePortalVerifiedAt || now,
                  advancePortalUploadState: 'confirmed'
                }
              : inv
          )
        }
      }));
      const messageRo = `Confirmat pe portal (mod demonstrativ): factura ${invoice.invoiceNumber} este achitată și are dovada atașată.`;
      showToast(messageRo, 'success');
      return {
        invoiceRecordId: invoice.id,
        outcome: 'confirmed',
        portalBlobId: 'demo-blob-verified',
        verifiedAt: now,
        messageRo
      };
    },
    [isDemoMode, getRefreshController, showToast]
  );

  const handleAllocateAdvanceBatch = useCallback(
    async (input: {
      advanceSourceId: string;
      items: Array<{ targetInvoiceRecordId: string; allocatedBani?: string }>;
      note?: string;
    }): Promise<{
      source: AdvanceSource;
      allocations: AdvanceAllocation[];
      skippedInvoiceIds: string[];
    }> => {
      if (!isDemoMode) {
        const preInvoices = realSnapshotRef.current.invoices;
        getRefreshController();
        const seqBefore = refreshControllerRef.current!.getSnapshotSeq();
        const res = await window.api.allocateAdvanceBatch(input);
        await refreshControllerRef.current!.refreshIfNoPushSince(seqBefore);
        setSelectionClearToken((n) => n + 1);
        showToast(
          formatBatchAdvanceAllocationSummaryRo(res, {
            invoices: preInvoices,
            invoiceTiming: 'pre_allocation'
          })
        );
        return res;
      }
      const preDemoInvoices = demoBundle.snapshot.invoices;
      const src = (demoBundle.snapshot.advanceSources ?? []).find(
        (s) => s.id === input.advanceSourceId
      );
      if (!src || src.status !== 'active') {
        throw new Error('Sursa de avans activă nu a fost găsită.');
      }
      const now = new Date().toISOString();
      let remaining = stringToBani(src.remainingBani);
      let consumed = stringToBani(src.consumedBani);
      const allocations: AdvanceAllocation[] = [];
      const skippedInvoiceIds: string[] = [];
      const existingActiveAllocs = (demoBundle.snapshot.advanceAllocations ?? []).filter(
        (a) => a.status === 'active'
      );

      for (let i = 0; i < input.items.length; i++) {
        const item = input.items[i]!;
        const target = demoBundle.snapshot.invoices.find(
          (inv) => inv.id === item.targetInvoiceRecordId
        );
        if (!target) throw new Error('Una dintre facturile selectate nu a fost găsită.');
        const alreadyOnTargetFromSource = existingActiveAllocs.some(
          (a) => a.advanceSourceId === src.id && a.targetInvoiceRecordId === target.id
        );
        if (
          target.portalAccountId !== src.portalAccountId ||
          target.consumptionId !== src.consumptionId ||
          target.isHidden ||
          target.isPaid ||
          alreadyOnTargetFromSource
        ) {
          throw new Error('Una dintre facturi nu este eligibilă pentru alocare din acest avans.');
        }
        const netToPay = getInvoiceNetToPayBani(target);
        if (item.allocatedBani !== undefined) {
          const explicit = stringToBani(item.allocatedBani);
          if (explicit <= 0n || explicit > remaining || explicit > netToPay) {
            throw new Error('Suma alocată depășește soldul disponibil sau restul facturii.');
          }
          remaining -= explicit;
          consumed += explicit;
          allocations.push({
            id: `demo_ava_${Date.now()}_${i}`,
            advanceSourceId: src.id,
            targetInvoiceRecordId: target.id,
            portalAccountId: target.portalAccountId,
            consumptionId: target.consumptionId,
            targetInvoiceId: target.invoiceId,
            targetInvoiceNumber: target.invoiceNumber,
            targetProviderName: target.providerName,
            targetIssueDate: target.issueDate,
            allocatedBani: baniToString(explicit),
            status: 'active',
            note: input.note ?? '',
            createdAt: now,
            reversedAt: null
          });
        } else {
          if (netToPay === 0n || remaining === 0n) {
            skippedInvoiceIds.push(target.id);
            continue;
          }
          const allocAmt = remaining < netToPay ? remaining : netToPay;
          remaining -= allocAmt;
          consumed += allocAmt;
          allocations.push({
            id: `demo_ava_${Date.now()}_${i}`,
            advanceSourceId: src.id,
            targetInvoiceRecordId: target.id,
            portalAccountId: target.portalAccountId,
            consumptionId: target.consumptionId,
            targetInvoiceId: target.invoiceId,
            targetInvoiceNumber: target.invoiceNumber,
            targetProviderName: target.providerName,
            targetIssueDate: target.issueDate,
            allocatedBani: baniToString(allocAmt),
            status: 'active',
            note: input.note ?? '',
            createdAt: now,
            reversedAt: null
          });
        }
      }

      if (allocations.length === 0) {
        throw new Error(
          'Nicio factură eligibilă nu a putut fi acoperită din soldul disponibil al avansului.'
        );
      }

      const updatedSource: AdvanceSource = {
        ...src,
        consumedBani: baniToString(consumed),
        remainingBani: baniToString(remaining),
        updatedAt: now
      };
      setDemoBundle((prev) => {
        const nextSources = (prev.snapshot.advanceSources ?? []).map((s) =>
          s.id === src.id ? updatedSource : s
        );
        const nextAllocs = [...allocations, ...(prev.snapshot.advanceAllocations ?? [])];
        const recomputed = recomputeDemoInvoicesWithAdvances(
          prev.snapshot.invoices,
          nextSources,
          nextAllocs,
          prev.snapshot.advanceReconciliations ?? []
        );
        return {
          ...prev,
          snapshot: {
            ...prev.snapshot,
            advanceSources: nextSources,
            advanceAllocations: nextAllocs,
            invoices: recomputed.invoices,
            totalPayableBani: recomputed.totalPayableBani
          }
        };
      });
      setSelectionClearToken((n) => n + 1);
      const demoSummary = formatBatchAdvanceAllocationSummaryRo(
        { allocations, skippedInvoiceIds },
        { invoices: preDemoInvoices, invoiceTiming: 'pre_allocation' }
      );
      showToast(`${demoSummary.replace(/\.$/, '')} (mod demonstrativ).`);
      return { source: updatedSource, allocations, skippedInvoiceIds };
    },
    [
      isDemoMode,
      demoBundle.snapshot.advanceSources,
      demoBundle.snapshot.advanceAllocations,
      demoBundle.snapshot.invoices,
      recomputeDemoInvoicesWithAdvances,
      getRefreshController,
      showToast
    ]
  );

  const handleArchiveAdvanceSource = useCallback(
    async (advanceSourceId: string): Promise<AdvanceSource> => {
      if (!isDemoMode) {
        getRefreshController();
        const seqBefore = refreshControllerRef.current!.getSnapshotSeq();
        const archived = await window.api.archiveAdvanceSource(advanceSourceId);
        await refreshControllerRef.current!.refreshIfNoPushSince(seqBefore);
        showToast('Sursa de avans a fost arhivată.', 'info');
        return archived;
      }
      let updated!: AdvanceSource;
      setDemoBundle((prev) => {
        const nextSources = (prev.snapshot.advanceSources ?? []).map((s) => {
          if (s.id !== advanceSourceId) return s;
          updated = { ...s, status: 'archived', updatedAt: new Date().toISOString() };
          return updated;
        });
        const recomputed = recomputeDemoInvoicesWithAdvances(
          prev.snapshot.invoices,
          nextSources,
          prev.snapshot.advanceAllocations ?? [],
          prev.snapshot.advanceReconciliations ?? []
        );
        return {
          ...prev,
          snapshot: {
            ...prev.snapshot,
            advanceSources: nextSources,
            invoices: recomputed.invoices,
            totalPayableBani: recomputed.totalPayableBani
          }
        };
      });
      showToast('Sursă de avans arhivată (mod demonstrativ).', 'info');
      return updated;
    },
    [isDemoMode, recomputeDemoInvoicesWithAdvances, getRefreshController, showToast]
  );

  const handleAllocateAdvance = useCallback(
    async (input: {
      advanceSourceId: string;
      targetInvoiceRecordId: string;
      allocatedBani: string;
      note?: string;
    }): Promise<{ source: AdvanceSource; allocation: AdvanceAllocation }> => {
      if (!isDemoMode) {
        getRefreshController();
        const seqBefore = refreshControllerRef.current!.getSnapshotSeq();
        const res = await window.api.allocateAdvance(input);
        await refreshControllerRef.current!.refreshIfNoPushSince(seqBefore);
        showToast('Suma a fost scăzută din avans.');
        return res;
      }
      const target = demoBundle.snapshot.invoices.find((i) => i.id === input.targetInvoiceRecordId);
      const src = (demoBundle.snapshot.advanceSources ?? []).find(
        (s) => s.id === input.advanceSourceId
      );
      if (!target || !src) throw new Error('Factura sau sursa de avans nu există.');
      const allocBani = stringToBani(input.allocatedBani);
      const now = new Date().toISOString();
      const allocation: AdvanceAllocation = {
        id: `demo_ava_${Date.now()}`,
        advanceSourceId: src.id,
        targetInvoiceRecordId: target.id,
        portalAccountId: target.portalAccountId,
        consumptionId: target.consumptionId,
        targetInvoiceId: target.invoiceId,
        targetInvoiceNumber: target.invoiceNumber,
        targetProviderName: target.providerName,
        targetIssueDate: target.issueDate,
        allocatedBani: input.allocatedBani,
        status: 'active',
        note: input.note ?? '',
        createdAt: now,
        reversedAt: null
      };
      const updatedSource: AdvanceSource = {
        ...src,
        consumedBani: baniToString(stringToBani(src.consumedBani) + allocBani),
        remainingBani: baniToString(stringToBani(src.remainingBani) - allocBani),
        updatedAt: now
      };
      setDemoBundle((prev) => {
        const nextSources = (prev.snapshot.advanceSources ?? []).map((s) =>
          s.id === src.id ? updatedSource : s
        );
        const nextAllocs = [allocation, ...(prev.snapshot.advanceAllocations ?? [])];
        const recomputed = recomputeDemoInvoicesWithAdvances(
          prev.snapshot.invoices,
          nextSources,
          nextAllocs,
          prev.snapshot.advanceReconciliations ?? []
        );
        return {
          ...prev,
          snapshot: {
            ...prev.snapshot,
            advanceSources: nextSources,
            advanceAllocations: nextAllocs,
            invoices: recomputed.invoices,
            totalPayableBani: recomputed.totalPayableBani
          }
        };
      });
      showToast('Alocare aplicată (mod demonstrativ).');
      return { source: updatedSource, allocation };
    },
    [
      isDemoMode,
      demoBundle.snapshot.invoices,
      demoBundle.snapshot.advanceSources,
      recomputeDemoInvoicesWithAdvances,
      getRefreshController,
      showToast
    ]
  );

  const handleReverseAdvanceAllocation = useCallback(
    async (input: {
      allocationId: string;
      note?: string;
    }): Promise<{ source: AdvanceSource; allocation: AdvanceAllocation }> => {
      if (!isDemoMode) {
        getRefreshController();
        const seqBefore = refreshControllerRef.current!.getSnapshotSeq();
        const res = await window.api.reverseAdvanceAllocation(input);
        await refreshControllerRef.current!.refreshIfNoPushSince(seqBefore);
        showToast('Alocarea din avans a fost anulată.', 'info');
        return res;
      }
      const existingAlloc = (demoBundle.snapshot.advanceAllocations ?? []).find(
        (a) => a.id === input.allocationId
      );
      if (!existingAlloc) throw new Error('Alocarea nu a fost găsită.');
      const src = (demoBundle.snapshot.advanceSources ?? []).find(
        (s) => s.id === existingAlloc.advanceSourceId
      );
      if (!src) throw new Error('Sursa de avans nu a fost găsită.');
      const now = new Date().toISOString();
      const updatedAlloc: AdvanceAllocation = {
        ...existingAlloc,
        status: 'reversed',
        reversedAt: now
      };
      const amt = stringToBani(existingAlloc.allocatedBani);
      const updatedSource: AdvanceSource = {
        ...src,
        consumedBani: baniToString(stringToBani(src.consumedBani) - amt),
        remainingBani: baniToString(stringToBani(src.remainingBani) + amt),
        updatedAt: now
      };
      setDemoBundle((prev) => {
        const nextSources = (prev.snapshot.advanceSources ?? []).map((s) =>
          s.id === src.id ? updatedSource : s
        );
        const nextAllocs = (prev.snapshot.advanceAllocations ?? []).map((a) =>
          a.id === existingAlloc.id ? updatedAlloc : a
        );
        const recomputed = recomputeDemoInvoicesWithAdvances(
          prev.snapshot.invoices,
          nextSources,
          nextAllocs,
          prev.snapshot.advanceReconciliations ?? []
        );
        return {
          ...prev,
          snapshot: {
            ...prev.snapshot,
            advanceSources: nextSources,
            advanceAllocations: nextAllocs,
            invoices: recomputed.invoices,
            totalPayableBani: recomputed.totalPayableBani
          }
        };
      });
      showToast('Alocare anulată (mod demonstrativ).', 'info');
      return { source: updatedSource, allocation: updatedAlloc };
    },
    [
      isDemoMode,
      demoBundle.snapshot.advanceAllocations,
      demoBundle.snapshot.advanceSources,
      recomputeDemoInvoicesWithAdvances,
      getRefreshController,
      showToast
    ]
  );

  const showOnboarding =
    !isDemoMode &&
    initialLoaded &&
    !realSettings.hasCompletedOnboarding;

  return (
    <div className={`app-shell ${platform === 'windows' ? 'is-windows' : 'is-mac'}`}>
      <Sidebar
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        payableCount={payableCount}
        attentionCount={scopedSnapshot.attentionItems.length}
        placeholderAccountsCount={snapshot.placeholderAccountsCount ?? 0}
        portalAccounts={snapshot.portalAccounts}
        activePortalAccountId={activePortalAccountId}
        onSelectPortalAccount={handleSelectPortalAccount}
        onAddPortalAccount={() => {
          setActiveTab('setari');
          setAutoOpenAddPortalToken((t) => t + 1);
        }}
        attentionCountByAccountId={attentionCountByAccountId}
        activeBatch={activeBatch}
        onOpenActiveBatch={() => {
          if (activeBatch) {
            setAssistedSheet({ kind: 'george_running', progress: activeBatch });
          }
        }}
        browserStatus={browserStatus}
        whatsappMode={settings.whatsappMode}
        isDemoMode={isDemoMode}
      />

      <main className="main-area">
        {/* Native draggable top strip */}
        <div className="main-top-strip titlebar-drag" />

        {/* Demo Mode Ribbon */}
        {isDemoMode ? (
          <div className="demo-ribbon no-drag">
            <div className="demo-ribbon-left">
              <Sparkles size={15} color="var(--accent)" />
              <span>Mod demonstrativ — date fictive, nicio plată reală</span>
            </div>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => {
                setAssistedSheet(null);
                setIsDemoMode(false);
                if (hasBridge()) void refreshRealState();
              }}
            >
              Configurează contul tău real
            </button>
          </div>
        ) : null}

        {/* Active Screen */}
        {activeTab === 'facturi' ? (
          <FacturiScreen
            snapshot={scopedSnapshot}
            transfers={transfers}
            syncing={syncing}
            syncProgress={syncProgress}
            busyTransferId={busyTransferId}
            isDemoMode={isDemoMode}
            needsInitialSync={Boolean(
              activePortalAccount &&
                activePortalAccount.hasStoredPassword &&
                !activePortalAccount.lastSyncAt
            )}
            onSync={handleSync}
            onStartPaySelected={(ids) => void handleStartPaySelected(ids)}
            onOpenManualAttach={handleOpenManualAttach}
            onOpenPortalAlreadyPaidCashierOnly={(inv) =>
              void handlePortalAlreadyPaidCashierOnly(inv)
            }
            onRequestCashierAmount={(inv) => setSolicitaSumaInvoice(inv)}
            onOpenAdvanceAllocate={(inv) => setAdvanceModalMode({ kind: 'allocate', invoice: inv })}
            onOpenAdvanceAllocateBatch={(invs) =>
              setAdvanceModalMode({ kind: 'allocate_batch', invoices: invs })
            }
            onOpenAdvanceCreateSource={(inv) =>
              setAdvanceModalMode({ kind: 'create_source', invoice: inv })
            }
            onOpenAdvanceUploadProof={(inv) =>
              setAdvanceModalMode({ kind: 'upload_advance_proof', invoice: inv })
            }
            onVerifyAdvancePortalProof={handleVerifyAdvancePortalProof}
            onOpenAdvanceManageLocation={(locInfo) =>
              setAdvanceModalMode({ kind: 'manage_location', ...locInfo })
            }
            invoicesGroupBy={settings.invoicesGroupBy ?? 'churches'}
            onChangeInvoicesGroupBy={handleChangeInvoicesGroupBy}
            locationOrder={
              activePortalAccountId
                ? settings.locationOrderByAccount?.[activePortalAccountId]
                : undefined
            }
            onReorderLocations={handleReorderLocations}
            onToggleLocationExternalFund={handleToggleLocationExternalFund}
            onSetInvoiceHidden={handleSetInvoiceHidden}
            onSetInvoicesHiddenBulk={handleSetInvoicesHiddenBulk}
            onLoadInvoiceLines={handleLoadInvoiceLines}
            onAutoReconcile={(id) => void handleAutoReconcile(id)}
            onResumePartial={(item) => setAssistedSheet({ kind: 'resume_partial', item })}
            onManualResolve={handleManualResolveReconcile}
            onPickProofFile={() =>
              hasBridge() ? window.api.pickProofFile() : Promise.resolve(null)
            }
            onGoToSettings={() => setActiveTab('setari')}
            focusInvoiceRequest={focusInvoiceRequest}
            onConsumeFocusInvoice={() => setFocusInvoiceRequest(null)}
            selectionClearToken={selectionClearToken}
            onEnterDemoMode={() => {
              setDemoBundle(createInitialDemoBundle());
              setIsDemoMode(true);
            }}
          />
        ) : null}

        {activeTab === 'istoric' ? (
          <IstoricDoveziScreen
            transfers={transfers}
            locations={snapshot.locations}
            portalAccounts={snapshot.portalAccounts}
            activePortalAccountId={activePortalAccountId}
            busyTransferId={busyTransferId}
            onOpenPdf={async (p) => {
              if (isDemoMode) {
                showToast(`Previzualizare PDF demonstrativ: ${p.split(/[\\/]/).pop()}`, 'info');
                return;
              }
              await window.api.openPdf(p);
            }}
            onOpenTransferProof={async (transferId) => {
              if (isDemoMode) {
                showToast('Previzualizare PDF demonstrativ.', 'info');
                return { filePath: 'demo.pdf', source: 'local' as const };
              }
              try {
                const res = await window.api.openTransferProof(transferId);
                if (res.source === 'portal_cache') {
                  showToast('Dovada a fost descărcată pe loc din portalul e-utilitati.', 'success');
                }
                return res;
              } catch (err) {
                showToast(
                  splitFriendlyError(
                    err,
                    'Nu am putut deschide dovada. Verifică conexiunea sau reconectează contul e-utilitati.'
                  ).messageRo,
                  'info'
                );
              }
            }}
            onRevealPdf={async (p) => {
              if (isDemoMode) {
                showToast(`Folder demonstrativ: ${p.split(/[\\/]/).pop()}`, 'info');
                return;
              }
              await window.api.revealFile(p);
            }}
            onResumeTransfer={(item) => setAssistedSheet({ kind: 'resume_partial', item })}
            onAutoReconcile={(id) => void handleAutoReconcile(id)}
            onDeleteFailedTransfer={handleDeleteFailedTransfer}
            onClearFailedTransfers={handleClearFailedTransfers}
            onSendWhatsAppForTransfer={handleSendWhatsAppForTransfer}
            onMarkCompletedWithoutWhatsApp={handleMarkCompletedWithoutWhatsApp}
            onRecoverMissingPdf={(tr) => setRecoverProofTransfer(tr)}
            onOpenBatchImport={() => setBatchImportOpen(true)}
            onOpenPortalHistoryImport={() => setPortalHistoryImportOpen(true)}
            importablePortalPaidCount={importablePortalPaidCount}
            onOpenReportModal={() => setReportModalOpen(true)}
          />
        ) : null}

        {activeTab === 'setari' ? (
          <SetariScreen
            portalAccounts={snapshot.portalAccounts}
            locations={snapshot.locations}
            settings={settings}
            sourceAccounts={sourceAccounts}
            browserStatus={browserStatus}
            whatsappStatus={whatsappStatus}
            needsKeychainReauth={snapshot.needsKeychainReauth}
            activePortalAccountId={activePortalAccountId}
            autoOpenAddPortalToken={autoOpenAddPortalToken}
            onConsumeAutoOpenAddPortal={() => setAutoOpenAddPortalToken(0)}
            syncProgress={syncProgress}
            theme={theme}
            isDemoMode={isDemoMode}
            onChangeTheme={setTheme}
            onSavePortalAccount={handleSavePortalAccount}
            onConnectPortalAccount={handleConnectPortalAccount}
            onReconnectPortalAccount={handleReconnectPortalAccount}
            onDeletePortalAccount={handleDeletePortalAccount}
            onUpdateLocation={handleUpdateLocation}
            onSaveGeorgeUserId={handleSaveGeorgeUserId}
            onDiscoverSourceAccounts={handleDiscoverSourceAccounts}
            onUpdateSettings={handleUpdateSettings}
            onCheckBrowser={async () => {
              if (isDemoMode) {
                showToast('Browser pregătit (mod demonstrativ).');
                return;
              }
              const res = await window.api.checkBrowser();
              setRealBrowserStatus(res);
              showToast(
                res.found
                  ? 'Browserul a fost detectat cu succes.'
                  : 'Nu am găsit Chrome sau Edge.',
                res.found ? 'success' : 'info'
              );
            }}
            onCheckWhatsApp={async () => {
              if (isDemoMode) {
                setWhatsappStatus({
                  mode: 'web_cdp_auto',
                  state: 'connected',
                  messageRo: 'WhatsApp Web conectat (mod demonstrativ).'
                });
                return;
              }
              const st = await window.api.checkWhatsAppSession();
              setWhatsappStatus(st);
            }}
            onOpenBackupModal={(mode) => setBackupModalMode(mode)}
            onCopyDiagnostics={handleCopyDiagnostics}
            onToggleDemoMode={(enable) => {
              if (enable) {
                setDemoBundle(createInitialDemoBundle());
                setIsDemoMode(true);
              } else {
                setIsDemoMode(false);
                if (hasBridge()) void refreshRealState();
              }
            }}
          />
        ) : null}
      </main>

      {/* First-Run Onboarding Sheet */}
      {showOnboarding ? (
        <OnboardingSheet
          portalAccounts={realSnapshot.portalAccounts}
          locations={realSnapshot.locations}
          settings={realSettings}
          syncProgress={syncProgress}
          onSavePortalAndSync={async ({ label, email, password, kind }) => {
            setSyncProgress({
              portalAccountId: 'onboarding',
              stage: 'auth',
              messageRo: 'Se salvează contul criptat și se deschide portalul…'
            });
            try {
              const existingAcc = realSnapshot.portalAccounts.find(
                (a) => a.email.toLowerCase() === email.toLowerCase()
              );
              const existingChurch = realSnapshot.portalAccounts.find(
                (a) => a.kind === 'biserici'
              );
              const saved = await window.api.savePortalAccount({
                id: existingAcc?.id,
                label,
                email,
                password,
                kind: existingAcc?.kind ?? kind
              });
              if (!(existingChurch && kind === 'personal')) {
                const nextCfg = await window.api.updateSettings({
                  activePortalAccountId: saved.id
                });
                setRealSettings(nextCfg);
              }
              const nextSnap = await window.api.syncInvoices(saved.id);
              setRealSnapshot(nextSnap);
            } finally {
              setSyncProgress(null);
            }
          }}
          onUpdateLocation={handleUpdateLocation}
          onSaveBankAndWhatsApp={async ({
            georgeUserId,
            whatsappMode,
            whatsappTosAccepted
          }) => {
            if (georgeUserId) {
              await window.api.saveGeorgeUserId(georgeUserId);
            }
            const patch: UpdateSettingsInput = {
              whatsappMode: whatsappMode as WhatsAppMode,
              whatsappAutoSendTosAccepted: whatsappTosAccepted
            };
            const nextCfg = await window.api.updateSettings(patch);
            setRealSettings(nextCfg);
          }}
          onComplete={async () => {
            const nextCfg = await window.api.updateSettings({ hasCompletedOnboarding: true });
            setRealSettings(nextCfg);
            await refreshRealState();
          }}
          onEnterDemoMode={() => {
            setDemoBundle(createInitialDemoBundle());
            setIsDemoMode(true);
          }}
        />
      ) : null}

      {/* Focused Assisted Payment / Manual PDF / WhatsApp / Recovery Sheet */}
      {assistedSheet ? (
        <PlataAsistataSheet
          mode={assistedSheet}
          settings={settings}
          locations={snapshot.locations}
          sourceAccounts={sourceAccounts}
          selectedSourceIban={selectedSourceIban || settings.defaultSourceIban}
          onSelectSourceIban={(iban, lbl) => {
            setSelectedSourceIban(iban);
            if (lbl && !settings.defaultSourceIban) {
              void handleUpdateSettings({ defaultSourceIban: iban, defaultSourceLabel: lbl });
            }
          }}
          onDiscoverSourceAccounts={handleDiscoverSourceAccounts}
          discoveringAccounts={discoveringAccounts}
          startingBatch={startingBatch}
          isDemoMode={isDemoMode}
          manualInspection={manualInspection}
          inspectingManual={inspectingManual}
          committingManual={committingManual}
          onPickAndInspectManual={handlePickAndInspectManual}
          onDemoPickManualVariant={(invoice, variant) =>
            setManualInspection(buildDemoManualInspection(invoice, variant))
          }
          onCommitManual={handleCommitManual}
          onPortalAlreadyPaidCashierOnly={handlePortalAlreadyPaidCashierOnly}
          onConfirmStartBatch={handleConfirmStartBatch}
          onStopAfterCurrent={handleStopAfterCurrent}
          onSwitchToManualAttach={(invoiceRecordId) => {
            const inv = snapshot.invoices.find((i) => i.id === invoiceRecordId);
            if (inv) handleOpenManualAttach(inv);
          }}
          onSwitchToAdvanceAllocate={(invoiceRecordId) => {
            const inv = snapshot.invoices.find((i) => i.id === invoiceRecordId);
            setAssistedSheet(null);
            if (inv) setAdvanceModalMode({ kind: 'allocate', invoice: inv });
          }}
          onExecuteResumePartial={handleExecuteResumePartial}
          onRetryWhatsApp={(transferId) => void handleRetryWhatsAppById(transferId)}
          onFinishWithoutWhatsApp={(transferId) => void handleFinishWithoutWhatsApp(transferId)}
          waActionBusyId={waActionBusyId}
          onOpenWhatsAppUrl={async (url) => {
            if (isDemoMode) {
              showToast('Conversație WhatsApp demonstrativă deschisă.', 'info');
              return;
            }
            if (assistedSheet.kind === 'whatsapp_safe' && assistedSheet.isResendOnly) {
              const tr = realTransfersRef.current.find(
                (t) => t.id === assistedSheet.transferId
              );
              const loc = tr
                ? realSnapshotRef.current.locations.find(
                    (l) =>
                      l.portalAccountId === tr.portalAccountId &&
                      l.consumptionId === tr.consumptionId
                  )
                : undefined;
              try {
                await window.api.startWhatsAppSend({
                  transferId: assistedSheet.transferId,
                  mode: 'wa_me_manual',
                  explicitManualSend: true,
                  templateMode:
                    tr?.whatsappTemplateMode ??
                    (loc?.sendReimbursementTemplate ? 'reimbursement' : 'proof')
                });
                return;
              } catch (err) {
                showToast(
                  splitFriendlyError(err, 'Nu am putut deschide WhatsApp pentru această dovadă.')
                    .messageRo,
                  'info'
                );
                throw err;
              }
            }
            await window.api.openExternal(url);
          }}
          onRevealPdf={async (pdfPath) => {
            if (isDemoMode) {
              showToast(`Fișier PDF evidențiat (Demo): ${pdfPath.split(/[\\/]/).pop()}`, 'info');
              return;
            }
            await window.api.revealFile(pdfPath);
          }}
          onOpenPdf={async (pdfPath) => {
            if (isDemoMode) {
              showToast(`Deschidere PDF (Demo): ${pdfPath.split(/[\\/]/).pop()}`, 'info');
              return;
            }
            await window.api.openPdf(pdfPath);
          }}
          onConfirmWhatsAppSent={handleConfirmWhatsAppSent}
          onMarkCompletedWithoutWhatsApp={handleMarkCompletedWithoutWhatsApp}
          onFinishWithoutMessage={handleFinishWithoutWhatsApp}
          onGoToSettings={() => {
            setAssistedSheet(null);
            setActiveTab('setari');
          }}
          onRecoverOrAttachPdf={(transferId) => {
            const tr = (isDemoMode ? demoBundle.transfers : realTransfersRef.current).find(
              (t) => t.id === transferId
            );
            setAssistedSheet(null);
            if (tr) setRecoverProofTransfer(tr);
          }}
          onCopyDiagnostics={handleCopyDiagnostics}
          onClose={() => setAssistedSheet(null)}
        />
      ) : null}

      {/* Encrypted Backup Modal */}
      {backupModalMode ? (
        <BackupModal
          mode={backupModalMode}
          onClose={() => setBackupModalMode(null)}
          onExport={handleExportBackup}
          onPreviewImport={handlePreviewBackup}
          onImport={handleImportBackup}
          onTriggerPostRestoreSync={() => {
            setBackupModalMode(null);
            setActiveTab('facturi');
            void handleSync();
          }}
        />
      ) : null}

      {/* D05 Missing Archived PDF Recovery Modal */}
      {recoverProofTransfer ? (
        <RecoverProofModal
          transfer={recoverProofTransfer}
          invoice={
            snapshot.invoices.find(
              (inv) =>
                inv.portalAccountId === recoverProofTransfer.portalAccountId &&
                inv.consumptionId === recoverProofTransfer.consumptionId &&
                inv.invoiceId === recoverProofTransfer.invoiceId
            ) ?? null
          }
          isDemoMode={isDemoMode}
          onPickProofFile={() =>
            hasBridge() ? window.api.pickProofFile() : Promise.resolve(null)
          }
          onInspectManualPdf={async (invoiceRecordId, filePath) => {
            if (isDemoMode) {
              const inv = snapshot.invoices.find((i) => i.id === invoiceRecordId);
              if (inv) return buildDemoManualInspection(inv, 'valid');
            }
            return window.api.inspectManualPdf({ invoiceRecordId, filePath });
          }}
          onRecoverMissingPdf={handleRecoverMissingPdf}
          onClose={() => setRecoverProofTransfer(null)}
        />
      ) : null}

      {/* Batch Proof & Statement CSV Import Modal */}
      {batchImportOpen ? (
        <BatchImportModal
          invoices={snapshot.invoices}
          transfers={transfers}
          isDemoMode={isDemoMode}
          importProgress={importProgress}
          hiddenInvoicesCount={hiddenInvoicesCount}
          onPreviewProofs={handlePreviewProofImport}
          onCommitProofs={handleCommitProofImport}
          onPreviewStatementCsv={handlePreviewStatementCsvImport}
          onCommitStatementCsv={handleCommitStatementCsvImport}
          onClose={() => {
            setImportProgress(null);
            setBatchImportOpen(false);
          }}
        />
      ) : null}

      {/* Import Paid History from Platform Modal */}
      {portalHistoryImportOpen ? (
        <PortalHistoryImportModal
          localProofRetentionDays={settings.localProofRetentionDays ?? 30}
          isDemoMode={isDemoMode}
          progress={portalHistoryProgress}
          onPreview={async (scope: PortalHistoryScope): Promise<PortalHistoryImportPreview> => {
            if (!isDemoMode) {
              return window.api.previewPortalHistoryImport({
                scope,
                portalAccountId: activePortalAccountId
              });
            }
            const now = new Date();
            const cutoffDate = new Date(now.getFullYear(), now.getMonth() - 11, 1);
            const cutoffYm = `${cutoffDate.getFullYear()}-${String(cutoffDate.getMonth() + 1).padStart(2, '0')}`;
            const activeMap = new Map<string, PaymentTransfer>();
            for (const tr of demoBundle.transfers) {
              if (!(NON_LOCKING_STATUSES as readonly string[]).includes(tr.status)) {
                activeMap.set(`${tr.portalAccountId}:${tr.consumptionId}:${tr.invoiceId}`, tr);
              }
            }
            let totalPaidOnPortal = 0;
            let alreadyInHistoryCount = 0;
            let newToImportCount = 0;
            let withProofBlobCount = 0;
            let withoutProofBlobCount = 0;
            let downloadableMissingLocalCount = 0;
            let totalAmountBani = 0n;
            const churches = new Set<string>();
            let oldestIssueDate: string | null = null;
            let newestIssueDate: string | null = null;

            for (const inv of demoBundle.snapshot.invoices) {
              if (
                activePortalAccountId &&
                demoBundle.snapshot.portalAccounts.length >= 2 &&
                inv.portalAccountId !== activePortalAccountId
              ) {
                continue;
              }
              if (!inv.isPaid || inv.isHidden) continue;
              const paid = stringToBani(inv.paidAmountBani);
              const suma = stringToBani(inv.sumaBani);
              const eff = paid > 0n ? paid : suma > 0n ? suma : 0n;
              if (eff <= 0n) continue;
              if (scope === 'current_year' && !inv.issueDate.startsWith(`${now.getFullYear()}-`)) {
                continue;
              }
              if (
                scope === 'last_12_months' &&
                (!/^\d{4}-\d{2}/.test(inv.issueDate) || inv.issueDate.slice(0, 7) < cutoffYm)
              ) {
                continue;
              }
              totalPaidOnPortal++;
              const existing = activeMap.get(`${inv.portalAccountId}:${inv.consumptionId}:${inv.invoiceId}`);
              if (existing) {
                alreadyInHistoryCount++;
                if (
                  existing.status === 'COMPLETED' &&
                  existing.proofSource === 'portal_existing' &&
                  !existing.archivedPdfPath &&
                  (existing.portalBlobId?.trim() || inv.documentsBlobId?.trim())
                ) {
                  downloadableMissingLocalCount++;
                }
                continue;
              }
              newToImportCount++;
              if (inv.documentsBlobId?.trim()) {
                withProofBlobCount++;
                downloadableMissingLocalCount++;
              } else {
                withoutProofBlobCount++;
              }
              totalAmountBani += eff;
              churches.add(`${inv.portalAccountId}:${inv.consumptionId}`);
              if (/^\d{4}-\d{2}-\d{2}/.test(inv.issueDate)) {
                const d = inv.issueDate.slice(0, 10);
                if (!oldestIssueDate || d < oldestIssueDate) oldestIssueDate = d;
                if (!newestIssueDate || d > newestIssueDate) newestIssueDate = d;
              }
            }
            return {
              scope,
              totalPaidOnPortal,
              alreadyInHistoryCount,
              newToImportCount,
              withProofBlobCount,
              withoutProofBlobCount,
              downloadableMissingLocalCount,
              totalAmountBani: baniToString(totalAmountBani),
              churchesCount: churches.size,
              oldestIssueDate,
              newestIssueDate
            };
          }}
          onCommit={async (input): Promise<PortalHistoryImportResult> => {
            if (!isDemoMode) {
              const res = await window.api.commitPortalHistoryImport({
                ...input,
                portalAccountId: activePortalAccountId
              });
              await refreshRealState();
              showToast(
                res.downloadedLocalPdfCount > 0
                  ? `Importate ${res.importedCount} plăți și ${res.downloadedLocalPdfCount} dovezi PDF locale.`
                  : `Importate ${res.importedCount} plăți în istoric.`,
                'success'
              );
              return res;
            }
            const now = new Date();
            const nowIso = now.toISOString();
            const cutoffDate = new Date(now.getFullYear(), now.getMonth() - 11, 1);
            const cutoffYm = `${cutoffDate.getFullYear()}-${String(cutoffDate.getMonth() + 1).padStart(2, '0')}`;
            let importedCount = 0;
            let alreadyExistedCount = 0;
            let downloadedLocalPdfCount = 0;
            let skippedDownloadNoBlobCount = 0;
            const activeKeys = new Set<string>();
            for (const tr of demoBundle.transfers) {
              if (!(NON_LOCKING_STATUSES as readonly string[]).includes(tr.status)) {
                activeKeys.add(`${tr.portalAccountId}:${tr.consumptionId}:${tr.invoiceId}`);
              }
            }
            const added: PaymentTransfer[] = [];
            for (const inv of demoBundle.snapshot.invoices) {
              if (
                activePortalAccountId &&
                demoBundle.snapshot.portalAccounts.length >= 2 &&
                inv.portalAccountId !== activePortalAccountId
              ) {
                continue;
              }
              if (!inv.isPaid || inv.isHidden) continue;
              const paid = stringToBani(inv.paidAmountBani);
              const suma = stringToBani(inv.sumaBani);
              const eff = paid > 0n ? paid : suma > 0n ? suma : 0n;
              if (eff <= 0n) continue;
              if (input.scope === 'current_year' && !inv.issueDate.startsWith(`${now.getFullYear()}-`)) {
                continue;
              }
              if (
                input.scope === 'last_12_months' &&
                (!/^\d{4}-\d{2}/.test(inv.issueDate) || inv.issueDate.slice(0, 7) < cutoffYm)
              ) {
                continue;
              }
              const key = `${inv.portalAccountId}:${inv.consumptionId}:${inv.invoiceId}`;
              if (activeKeys.has(key)) {
                alreadyExistedCount++;
                continue;
              }
              const blobId = inv.documentsBlobId?.trim() || null;
              const hasDemoLocal = input.downloadLocalPdfs && Boolean(blobId);
              if (input.downloadLocalPdfs) {
                if (blobId) downloadedLocalPdfCount++;
                else skippedDownloadNoBlobCount++;
              }
              added.push({
                id: `tr_demo_portal_${inv.invoiceId}_${Date.now()}`,
                batchId: null,
                portalAccountId: inv.portalAccountId,
                consumptionId: inv.consumptionId,
                invoiceId: inv.invoiceId,
                invoiceNumber: inv.invoiceNumber,
                locationName: inv.locationName,
                providerName: inv.providerName,
                issueDate: inv.issueDate,
                amountBani: baniToString(eff),
                currency: 'RON',
                sourceIban: '',
                destinationIban: inv.destinationIban || MUNTENIA_CONFERENCE_IBAN,
                beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
                paymentReference:
                  inv.referintaConferinta?.trim() || `${inv.providerName} / ${inv.invoiceNumber}`,
                referenceCompacted: false,
                status: 'COMPLETED',
                bankOrderId: null,
                bankPrintedReference: inv.opNumber?.trim() || null,
                balanceBeforeBani: null,
                balanceAfterBani: null,
                preSubmitOrderIds: [],
                proofSource: 'portal_existing',
                proofVerificationMethod: 'portal_existing_verified',
                stagingPdfPath: null,
                archivedPdfPath: hasDemoLocal ? `/demo/${inv.invoiceNumber}.pdf` : null,
                pdfSha256: null,
                pdfSizeBytes: null,
                portalBlobId: blobId,
                portalVerifiedAt: nowIso,
                whatsappMode: null,
                whatsappAckAt: null,
                skipWhatsApp: true,
                bankConfirmedAt:
                  inv.opDate && /^\d{4}-\d{2}-\d{2}/.test(inv.opDate)
                    ? inv.opDate.slice(0, 10)
                    : null,
                submittedAt: null,
                pushExpiresAt: null,
                lastErrorCode: null,
                lastErrorMessageRo: null,
                lastErrorTechnical: null,
                createdAt: nowIso,
                updatedAt: nowIso
              });
              importedCount++;
            }
            if (added.length > 0) {
              setDemoBundle((prev) => ({ ...prev, transfers: [...added, ...prev.transfers] }));
            }
            showToast(`Mod demonstrativ: ${importedCount} plăți legate în istoric.`, 'success');
            return {
              scope: input.scope,
              importedCount,
              alreadyExistedCount,
              downloadedLocalPdfCount,
              downloadFailedCount: 0,
              skippedDownloadNoBlobCount,
              downloadWarnings: []
            };
          }}
          onClose={() => {
            setPortalHistoryProgress(null);
            setPortalHistoryImportOpen(false);
          }}
        />
      ) : null}

      {/* Monthly / Annual Community Report & CSV Export Modal */}
      {reportModalOpen ? (
        <RaportModal
          locations={snapshot.locations}
          portalAccounts={snapshot.portalAccounts}
          activePortalAccountId={activePortalAccountId}
          availableYears={availableReportYears}
          onGenerateReport={handleGenerateCommunityReport}
          onExportCsv={handleExportCommunityReportCsv}
          onExportCashierPdf={handleExportCashierMonthlyPdf}
          onJumpToInvoice={(invoiceRecordId) => {
            setReportModalOpen(false);
            handleJumpToInvoice(invoiceRecordId);
          }}
          onClose={() => setReportModalOpen(false)}
        />
      ) : null}

      {/* Pre-payment Cashier Amount Request Modal (non-proof) */}
      {solicitaSumaInvoice ? (
        <SolicitaSumaModal
          invoice={solicitaSumaInvoice}
          location={
            snapshot.locations.find(
              (l) =>
                l.portalAccountId === solicitaSumaInvoice.portalAccountId &&
                l.consumptionId === solicitaSumaInvoice.consumptionId
            ) ?? null
          }
          portalAccount={
            snapshot.portalAccounts.find((a) => a.id === solicitaSumaInvoice.portalAccountId) ??
            null
          }
          settings={settings}
          transfers={transfers}
          lastRequestedAtIso={cashierRequestLog[solicitaSumaInvoice.id] ?? null}
          onRecordRequestAction={handleRecordCashierRequestAction}
          onGoToSettings={() => {
            setSolicitaSumaInvoice(null);
            setActiveTab('setari');
          }}
          onClose={() => setSolicitaSumaInvoice(null)}
        />
      ) : null}

      {/* Invoice-level Advance Allocation / Management Modal */}
      {advanceModalMode ? (
        <AlocaAvansModal
          mode={advanceModalMode}
          invoices={scopedSnapshot.invoices}
          locations={scopedSnapshot.locations}
          advanceSources={scopedSnapshot.advanceSources ?? []}
          advanceAllocations={scopedSnapshot.advanceAllocations ?? []}
          advanceReconciliations={scopedSnapshot.advanceReconciliations ?? []}
          onCreateSource={handleCreateAdvanceSource}
          onArchiveSource={handleArchiveAdvanceSource}
          onAllocate={handleAllocateAdvance}
          onAllocateBatch={handleAllocateAdvanceBatch}
          onReverseAllocation={handleReverseAdvanceAllocation}
          onRecordCheckpoint={handleRecordAdvanceCheckpoint}
          onRecordAdjustment={handleRecordAdvanceAdjustment}
          onReverseReconciliation={handleReverseAdvanceReconciliation}
          onPickAdvanceDocumentFile={() =>
            hasBridge() ? window.api.pickAdvanceDocumentFile() : Promise.resolve(null)
          }
          onOpenAdvanceDocument={async (reconciliationId) => {
            if (isDemoMode) {
              showToast('Deschidere document (mod demonstrativ).', 'info');
              return;
            }
            await window.api.openAdvanceDocument(reconciliationId);
          }}
          onUploadAdvancePortalProof={handleUploadAdvancePortalProof}
          onVerifyAdvancePortalProof={handleVerifyAdvancePortalProof}
          onClose={() => setAdvanceModalMode(null)}
        />
      ) : null}

      {/* Mid-transfer Close Guard Modal */}
      {closeGuardReason ? (
        <CloseGuardModal
          reasonRo={closeGuardReason}
          onRespond={(allowClose) => {
            setCloseGuardReason(null);
            if (hasBridge()) {
              void window.api.respondToCloseGuard(allowClose);
            }
          }}
        />
      ) : null}

      {/* Calm Apple Toast Stack */}
      {toasts.length > 0 ? (
        <div className="toast-stack" aria-live="polite">
          {toasts.map((t) => (
            <div key={t.id} className="toast">
              {t.tone === 'success' ? (
                <CheckCircle2 size={16} color="var(--green)" style={{ flexShrink: 0 }} />
              ) : (
                <Info size={16} color="var(--accent)" style={{ flexShrink: 0 }} />
              )}
              <span style={{ flex: 1 }}>{t.text}</span>
              <button
                type="button"
                className="icon-btn"
                style={{ width: 22, height: 22 }}
                onClick={() => setToasts((prev) => prev.filter((x) => x.id !== t.id))}
                aria-label="Închide notificarea"
              >
                <X size={13} />
              </button>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
};
