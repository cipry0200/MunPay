/**
 * Narrow, Zod-validated IPC handler registry for all `IPC_CHANNELS`.
 *
 * Security & UX invariants:
 * - Every incoming payload is parsed with strict Zod schemas from `src/shared/ipc-contracts.ts`.
 * - Monetary amounts (`*Bani`) are always decimal integer strings (never `BigInt` or float).
 * - Internal errors are mapped to calm, jargon-free Romanian messages while technical details
 *   are scrubbed via `DiagnosticRedactor`.
 */

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import type { BrowserWindow, IpcMain } from 'electron';
import {
  AllocateAdvanceBatchSchema,
  AllocateAdvanceSchema,
  ArchiveAdvanceSourceSchema,
  BackupExportSchema,
  BackupImportSchema,
  BackupPassphraseSchema,
  CleanupProofsSchema,
  CommitManualAttachSchema,
  CommitPortalHistoryImportSchema,
  CreateAdvanceSourceSchema,
  DeletePortalAccountSchema,
  GetInvoiceLinesSchema,
  ImportCommitProofsSchema,
  ImportCommitStatementCsvSchema,
  InspectManualPdfSchema,
  IPC_CHANNELS,
  ListAdvanceSchema,
  ListTransfersFilterSchema,
  ManualResolveReconcileSchema,
  MarkCashierNotifiedSchema,
  OpenAdvanceDocumentSchema,
  OpenExternalSchema,
  OpenPathSchema,
  PortalAlreadyPaidSendCashierSchema,
  PrepareBatchSchema,
  PreviewPortalHistoryImportSchema,
  ReconnectPortalAccountSchema,
  RecordAdvanceAdjustmentSchema,
  RecordAdvanceCheckpointSchema,
  RecoverMissingPdfSchema,
  ReportsExportPdfSchema,
  ReportsGenerateSchema,
  ReverseAdvanceAllocationSchema,
  ReverseAdvanceReconciliationSchema,
  SaveGeorgeUserIdSchema,
  SavePortalAccountSchema,
  SendWhatsAppSchema,
  SetInvoiceHiddenSchema,
  SetInvoicesHiddenBulkSchema,
  StartBatchSchema,
  SyncInvoicesSchema,
  TransferIdSchema,
  UpdateAdvanceSourceSchema,
  UpdateLocationConfigSchema,
  UpdateSettingsSchema,
  UploadAdvancePortalProofSchema,
  VerifyAdvancePortalProofSchema
} from '../../shared/ipc-contracts';
import { getInvoiceNetToPayBani } from '../../shared/advance';
import { baniToString, stringToBani } from '../../shared/money';
import { normalizeRoPhone } from '../../shared/phone';
import { isDummyConferenceRef } from '../core/invoice-sync';
import {
  buildCashierMonthlySummaryData,
  PortalHistoryImporter,
  renderCashierMonthlyPdfBuffer,
  type ProofRetentionService
} from '../core';
import type {
  AppSettings,
  BackupExportResult,
  BackupImportPreview,
  BackupImportSummary,
  BatchProofImportPreview,
  CashierMonthlyPdfExportResult,
  DashboardSnapshot,
  InvoiceRecord,
  LocationRule,
  PortalAccount,
  PortalHistoryImportProgressEvent,
  StatementCsvImportPreview,
  StatementImportProgressEvent
} from '../../shared/types';
import type {
  IArchiveFs,
  IBackupCrypto,
  IBatchImporter,
  IBcrGeorgeAdapter,
  IBrowserSessionSupervisor,
  IDiagnosticRedactor,
  ILedgerStore,
  IManualAttachAdapter,
  IPortalAdapter,
  IReportsService,
  ISecretVault,
  ISelectorManifestService,
  IWhatsAppMessenger
} from '../interfaces';
import type { PaymentOrchestrator } from '../core/payment-orchestrator';

export interface IpcHandlerDeps {
  ipcMain: Pick<IpcMain, 'handle' | 'removeHandler'>;
  getMainWindow: () => BrowserWindow | null;
  appVersion: string;
  ledger: ILedgerStore & {
    clearTransferLocalPdfAfterCleanup?: (transferId: string) => void;
  };
  vault: ISecretVault & { deletePortalCookies?: (portalAccountId: string) => void };
  archiveFs?: IArchiveFs;
  proofRetention?: ProofRetentionService;
  backupCrypto: IBackupCrypto;
  browserSupervisor: IBrowserSessionSupervisor;
  selectorManifest: ISelectorManifestService & { setRemoteEnabled?: (enabled: boolean) => void };
  portalAdapter: IPortalAdapter;
  georgeAdapter: IBcrGeorgeAdapter;
  manualAttachAdapter: IManualAttachAdapter;
  whatsappMessenger: IWhatsAppMessenger;
  orchestrator: PaymentOrchestrator;
  batchImporter?: IBatchImporter;
  portalHistoryImporter?: PortalHistoryImporter;
  reportsService?: IReportsService;
  redactor: IDiagnosticRedactor & {
    registerSensitiveValue?: (value: string | null | undefined, kind?: 'secret' | 'name') => void;
  };
  osActions: {
    pickProofFile(): Promise<string | null>;
    pickAdvanceDocumentFile?(): Promise<string | null>;
    pickMultipleProofFiles?(): Promise<string[]>;
    pickStatementCsvFile?(): Promise<string | null>;
    pickReportCsvSavePath?(defaultFileName: string): Promise<string | null>;
    pickReportPdfSavePath?(defaultFileName: string): Promise<string | null>;
    pickBackupSavePath(): Promise<string | null>;
    pickBackupOpenPath(): Promise<string | null>;
    openPdf(filePath: string): Promise<void>;
    revealFile(filePath: string): Promise<void>;
    openProofFolder?(): Promise<void>;
    openExternal(url: string): Promise<void>;
    writeClipboardText(text: string): void;
  };
  onCloseGuardResponse: (allowClose: boolean) => void;
  onRegisterExternalBusyCheck?: (fn: () => void) => void;
}

type ExclusiveOpKind =
  | 'sync'
  | 'backup_export'
  | 'backup_preview'
  | 'backup_import'
  | 'bank_session'
  | 'whatsapp_session'
  | 'portal_lines'
  | 'import_proofs'
  | 'import_statement'
  | 'import_portal_history'
  | 'export_report'
  | 'proof_cleanup';

const PREVIEW_TOKEN_TTL_MS = 5 * 60 * 1000;

interface ActiveExclusiveOp {
  kind: ExclusiveOpKind;
  labelRo: string;
}

const SENSITIVE_SETTING_KEYS: ReadonlyArray<keyof AppSettings> = [
  'allowedConferenceIbans',
  'amountWarningBani',
  'amountHardBlockBani',
  'defaultSourceIban',
  'defaultSourceLabel',
  'sourceIbanByAccountId',
  'whatsappMode',
  'whatsappAutoSendTosAccepted',
  'customBrowserPath',
  'remoteManifestEnabled',
  'remoteManifestUrl'
];

export function applyLocationRuleToInvoice(inv: InvoiceRecord, rule: LocationRule): InvoiceRecord {
  // Never override terminal / empirical-anomaly classifications
  if (
    inv.isPaid ||
    inv.classification === 'PAID' ||
    inv.classification === 'UNPAID_WITH_PROOF' ||
    inv.classification === 'PARTIAL_PAID' ||
    inv.classification === 'OFFSETTING_PAIR' ||
    inv.classification === 'CREDIT_OR_ZERO'
  ) {
    return inv;
  }

  if (rule === 'SKIP_EXTERNAL_FUND') {
    return {
      ...inv,
      classification: 'BLOCKED_RULE',
      blockingReason: 'Locație marcată „Plătit din alt fond” — exclusă de la plata prin BCR George.'
    };
  }

  // BANK_TRANSFER, PERSONAL_NO_CASHIER, or legacy TRACK_ADVANCE: if previously BLOCKED_RULE, recompute cleanly
  if (inv.classification === 'BLOCKED_RULE') {
    if (isDummyConferenceRef(inv.referintaConferinta)) {
      return {
        ...inv,
        classification: 'BLOCKED_DUMMY_REF',
        blockingReason:
          'Lipsește codul de referință al conferinței (sau este marcaj provizoriu). Nu se poate iniția transfer standard.'
      };
    }
    if (inv.currencyId !== 'RON') {
      return {
        ...inv,
        classification: 'UNKNOWN_CURRENCY',
        blockingReason: inv.currencyId
          ? `Monedă nesuportată (${inv.currencyId}) — nu se poate iniția transfer automat în RON.`
          : 'Moneda nu este specificată pe portal — confirmați explicit că suma este în RON.'
      };
    }
    return {
      ...inv,
      classification: 'PAYABLE',
      blockingReason: null
    };
  }

  return inv;
}

function hydrateAccount(account: PortalAccount, vault: ISecretVault): PortalAccount {
  return {
    ...account,
    hasStoredPassword: vault.hasPortalPassword(account.id)
  };
}

function hydrateSettings(
  settings: AppSettings,
  vault: ISecretVault,
  selectorManifest: ISelectorManifestService
): AppSettings {
  const info = selectorManifest.getSourceInfo();
  const manifest = selectorManifest.getManifest();
  return {
    ...settings,
    hasStoredGeorgeUserId: vault.hasGeorgeUserId(),
    manifestVersion: info.version,
    manifestGeorgeReady: !manifest.george.phase0Pending
  };
}

function buildDashboardSnapshot(deps: IpcHandlerDeps): DashboardSnapshot {
  const portalAccounts = deps.ledger
    .listPortalAccounts()
    .map((a) => hydrateAccount(a, deps.vault));
  const locations = deps.ledger.listLocations();
  const invoices = deps.ledger.listInvoices();
  const attentionItems = deps.ledger.listAttentionItems();

  let totalPayable = 0n;
  for (const inv of invoices) {
    if (
      inv.classification === 'PAYABLE' &&
      !inv.activeTransferId &&
      !inv.isHidden &&
      !inv.advanceOverAllocated
    ) {
      const net = getInvoiceNetToPayBani(inv);
      if (net > 0n) {
        totalPayable += net;
      }
    }
  }

  let totalDashboardBalance = 0n;
  for (const loc of locations) {
    totalDashboardBalance += stringToBani(loc.dashboardBalanceBani);
  }

  const lastAnafSyncAt =
    portalAccounts
      .map((a) => a.lastAnafSyncAt)
      .filter((v): v is string => Boolean(v))
      .sort()
      .at(-1) ?? null;

  const lastLocalSyncAt =
    portalAccounts
      .map((a) => a.lastSyncAt)
      .filter((v): v is string => Boolean(v))
      .sort()
      .at(-1) ?? null;

  const settings = deps.ledger.getSettings();
  const placeholderAccountsCount = portalAccounts.filter(
    (a) => a.email.trim().toLowerCase() === 'importat@local.invalid'
  ).length;

  return {
    portalAccounts,
    locations,
    invoices,
    attentionItems,
    totalPayableBani: baniToString(totalPayable),
    totalDashboardBalanceBani: baniToString(totalDashboardBalance),
    allBalancesReconciled: locations.every((l) => l.balanceReconciled),
    truncatedLocationIds: [],
    lastAnafSyncAt,
    lastLocalSyncAt,
    needsKeychainReauth: deps.vault.needsReauth(),
    hasCompletedOnboarding: settings.hasCompletedOnboarding,
    postRestoreSyncRequired: Boolean(settings.postRestoreSyncRequired),
    postRestoreSyncReasonRo: settings.postRestoreSyncReasonRo ?? null,
    placeholderAccountsCount,
    advanceSources: deps.ledger.listAdvanceSources?.({ includeArchived: true }) ?? [],
    advanceAllocations: deps.ledger.listAdvanceAllocations?.({ includeReversed: true }) ?? [],
    advanceReconciliations: deps.ledger.listAdvanceReconciliations?.({ includeReversed: true }) ?? []
  };
}

function sanitizePdfFilenamePart(raw: string, fallback: string): string {
  const normalized = raw
    .replace(/[ăâ]/g, 'a')
    .replace(/[ĂÂ]/g, 'A')
    .replace(/î/g, 'i')
    .replace(/Î/g, 'I')
    .replace(/[șş]/g, 's')
    .replace(/[ȘŞ]/g, 'S')
    .replace(/[țţ]/g, 't')
    .replace(/[ȚŢ]/g, 'T')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 64);
  return normalized || fallback;
}

async function pickReportPdfSavePath(
  deps: IpcHandlerDeps,
  defaultFileName: string
): Promise<string | null> {
  if (typeof deps.osActions.pickReportPdfSavePath === 'function') {
    return deps.osActions.pickReportPdfSavePath(defaultFileName);
  }
  const electronMod = await import('electron');
  const win = deps.getMainWindow();
  const options = {
    title: 'Salvați rezumatul PDF pentru casier',
    defaultPath: defaultFileName,
    filters: [{ name: 'Document PDF', extensions: ['pdf'] }]
  };
  const res = win
    ? await electronMod.dialog.showSaveDialog(win, options)
    : await electronMod.dialog.showSaveDialog(options);
  return res.canceled ? null : (res.filePath ?? null);
}

function toSafeRoError(err: unknown, redactor: IDiagnosticRedactor, scope: string): Error {
  const raw = err instanceof Error ? err.message : String(err);
  redactor.record(scope, 'error', raw);

  // Strip obvious technical jargon if it slips in unexpectedly
  const scrubbed = redactor
    .redactString(raw)
    .replace(/\b(SQLite|CDP|SHA-256|CSRF\s*419|Turnstile|DOM|E\.164)\b/gi, '')
    .trim();
  return new Error(scrubbed || 'A apărut o eroare neașteptată. Încercați din nou.');
}

export function registerIpcHandlers(deps: IpcHandlerDeps): () => void {
  const { ipcMain } = deps;
  const registeredChannels: string[] = [];
  const silentSyncInFlight = new Set<string>();
  const previewTokens = new Map<string, { sourcePath: string; expiresAt: number }>();
  const proofImportTokens = new Map<
    string,
    { items: Array<{ filePath: string; expectedSha256: string }>; expiresAt: number }
  >();
  const statementImportTokens = new Map<
    string,
    { filePath: string; expectedSha256: string; expiresAt: number }
  >();
  let activeExclusiveOp: ActiveExclusiveOp | null = null;

  function computeFileSha256Hex(filePath: string): string {
    if (!existsSync(filePath)) {
      throw new Error('Fișierul selectat nu mai există pe disc. Repetați previzualizarea.');
    }
    const raw = readFileSync(filePath);
    return createHash('sha256').update(raw).digest('hex');
  }

  function pruneExpiredPreviewTokens(): void {
    const now = Date.now();
    for (const [token, entry] of previewTokens.entries()) {
      if (entry.expiresAt <= now) {
        previewTokens.delete(token);
      }
    }
    for (const [token, entry] of proofImportTokens.entries()) {
      if (entry.expiresAt <= now) {
        proofImportTokens.delete(token);
      }
    }
    for (const [token, entry] of statementImportTokens.entries()) {
      if (entry.expiresAt <= now) {
        statementImportTokens.delete(token);
      }
    }
  }

  function issuePreviewToken(sourcePath: string): string {
    pruneExpiredPreviewTokens();
    const token = randomUUID();
    previewTokens.set(token, {
      sourcePath,
      expiresAt: Date.now() + PREVIEW_TOKEN_TTL_MS
    });
    return token;
  }

  function consumePreviewToken(token: string): string {
    pruneExpiredPreviewTokens();
    const entry = previewTokens.get(token);
    previewTokens.delete(token);
    if (!entry) {
      throw new Error(
        'Previzualizarea copiei de siguranță a expirat sau a fost deja utilizată. Selectați din nou fișierul de backup.'
      );
    }
    return entry.sourcePath;
  }

  function issueProofImportToken(
    items: Array<{ filePath: string; expectedSha256: string }>
  ): string {
    pruneExpiredPreviewTokens();
    const token = randomUUID();
    proofImportTokens.set(token, {
      items: items.map((i) => ({ filePath: i.filePath, expectedSha256: i.expectedSha256 })),
      expiresAt: Date.now() + PREVIEW_TOKEN_TTL_MS
    });
    return token;
  }

  function consumeProofImportToken(
    token: string
  ): Array<{ filePath: string; expectedSha256: string }> {
    pruneExpiredPreviewTokens();
    const entry = proofImportTokens.get(token);
    proofImportTokens.delete(token);
    if (!entry) {
      throw new Error(
        'Previzualizarea dovezilor selectate a expirat sau a fost deja utilizată. Selectați din nou fișierele.'
      );
    }
    return entry.items;
  }

  function issueStatementImportToken(filePath: string, expectedSha256: string): string {
    pruneExpiredPreviewTokens();
    const token = randomUUID();
    statementImportTokens.set(token, {
      filePath,
      expectedSha256,
      expiresAt: Date.now() + PREVIEW_TOKEN_TTL_MS
    });
    return token;
  }

  function consumeStatementImportToken(
    token: string
  ): { filePath: string; expectedSha256: string } {
    pruneExpiredPreviewTokens();
    const entry = statementImportTokens.get(token);
    statementImportTokens.delete(token);
    if (!entry) {
      throw new Error(
        'Previzualizarea extrasului CSV a expirat sau a fost deja utilizată. Selectați din nou fișierul.'
      );
    }
    return { filePath: entry.filePath, expectedSha256: entry.expectedSha256 };
  }

  function assertExternalIdle(): void {
    if (activeExclusiveOp !== null) {
      throw new Error(
        `Operațiunea nu poate porni acum deoarece este în desfășurare: ${activeExclusiveOp.labelRo}. Așteptați finalizarea și încercați din nou.`
      );
    }
  }

  function assertIdle(): void {
    if (deps.orchestrator.isRunning()) {
      throw new Error(
        'Există o operațiune de plată sau recuperare în desfășurare. Așteptați finalizarea înainte de a continua.'
      );
    }
    assertExternalIdle();
  }

  async function runExclusive<T>(
    kind: ExclusiveOpKind,
    labelRo: string,
    fn: () => Promise<T> | T
  ): Promise<T> {
    assertIdle();
    activeExclusiveOp = { kind, labelRo };
    try {
      return await fn();
    } finally {
      if (activeExclusiveOp?.kind === kind) {
        activeExclusiveOp = null;
      }
    }
  }

  deps.onRegisterExternalBusyCheck?.(assertExternalIdle);

  function sendDashboardUpdated(snapshot: DashboardSnapshot): void {
    const win = deps.getMainWindow();
    if (!win) return;
    if (typeof win.isDestroyed === 'function' && win.isDestroyed()) return;
    win.webContents.send(IPC_CHANNELS.eventDashboardUpdated, snapshot);
  }

  async function executeSyncForAccounts(
    portalAccountId: string | undefined,
    allowInteractiveLogin: boolean,
    emitProgress: boolean
  ): Promise<DashboardSnapshot> {
    const accounts = portalAccountId
      ? [deps.ledger.getPortalAccount(portalAccountId)].filter(
          (a): a is PortalAccount => a !== null
        )
      : deps.ledger.listPortalAccounts();

    if (accounts.length === 0) {
      if (!allowInteractiveLogin) return buildDashboardSnapshot(deps);
      throw new Error('Nu există niciun cont e-utilitati configurat.');
    }

    let syncedAccountCount = 0;

    for (const account of accounts) {
      const password = deps.vault.getPortalPassword(account.id);
      if (!password) {
        if (!allowInteractiveLogin) continue;
        throw new Error(
          `Parola pentru contul „${account.label}” lipsește. Reintroduceți parola în Setări.`
        );
      }
      const syncResult = await deps.portalAdapter.syncAll(
        account,
        password,
        emitProgress
          ? (event) => {
              const win = deps.getMainWindow();
              if (win && !(typeof win.isDestroyed === 'function' && win.isDestroyed())) {
                win.webContents.send(IPC_CHANNELS.eventSyncProgress, event);
              }
            }
          : undefined,
        allowInteractiveLogin ? undefined : { allowInteractiveLogin: false }
      );

      // If an exclusive op or payment started while a background silent sync was awaiting HTTP,
      // discard the stale silent sync write instead of racing the active operation.
      if (!allowInteractiveLogin && (deps.orchestrator.isRunning() || activeExclusiveOp !== null)) {
        return buildDashboardSnapshot(deps);
      }

      const now = new Date().toISOString();
      deps.ledger.upsertPortalAccount({
        id: account.id,
        label: account.label,
        email: account.email,
        kind: account.kind,
        lastSyncAt: now,
        lastAnafSyncAt: syncResult.anafSyncAt || null
      });

      const ruleByConsumptionId = new Map<string, LocationRule>();
      for (const loc of syncResult.locations) {
        const savedLoc = deps.ledger.upsertLocationFromSync({
          portalAccountId: account.id,
          consumptionId: loc.consumptionId,
          name: loc.name,
          iban: loc.iban,
          payEnabled: loc.payEnabled,
          payOpEnabled: loc.payOpEnabled,
          dashboardBalanceBani: loc.dashboardBalanceBani,
          computedBalanceBani: loc.computedBalanceBani,
          balanceReconciled: loc.balanceReconciled,
          lastSyncAt: now
        });
        ruleByConsumptionId.set(savedLoc.consumptionId, savedLoc.rule);
      }

      const ruleAppliedInvoices = syncResult.invoices.map((inv) => {
        const rule = ruleByConsumptionId.get(inv.consumptionId);
        return rule ? applyLocationRuleToInvoice(inv, rule) : inv;
      });
      deps.ledger.replaceInvoicesForAccount(account.id, ruleAppliedInvoices);
      syncedAccountCount++;
      if (accounts.length > 1) {
        sendDashboardUpdated(buildDashboardSnapshot(deps));
      }
    }

    if (!portalAccountId && syncedAccountCount === accounts.length && accounts.length > 0) {
      const currentSettings = deps.ledger.getSettings();
      if (currentSettings.postRestoreSyncRequired) {
        deps.ledger.updateSettings({
          postRestoreSyncRequired: false,
          postRestoreSyncReasonRo: null
        });
      }
    }

    const snap = buildDashboardSnapshot(deps);
    sendDashboardUpdated(snap);
    if (allowInteractiveLogin) {
      const mainWin = deps.getMainWindow();
      if (mainWin && !(typeof mainWin.isDestroyed === 'function' && mainWin.isDestroyed())) {
        try {
          if (typeof mainWin.isMinimized === 'function' && mainWin.isMinimized()) {
            mainWin.restore?.();
          }
          mainWin.show?.();
          mainWin.focus?.();
        } catch {
          // Best-effort focus restore after interactive browser login
        }
      }
    }
    return snap;
  }

  async function syncAccountsAndPersist(
    portalAccountId: string | undefined,
    options?: { allowInteractiveLogin?: boolean; emitProgress?: boolean }
  ): Promise<DashboardSnapshot> {
    const allowInteractiveLogin = options?.allowInteractiveLogin !== false;
    const emitProgress = options?.emitProgress !== false;
    const key = portalAccountId ?? '__all__';

    if (!allowInteractiveLogin) {
      if (
        deps.orchestrator.isRunning() ||
        activeExclusiveOp !== null ||
        silentSyncInFlight.has(key) ||
        silentSyncInFlight.has('__all__')
      ) {
        return buildDashboardSnapshot(deps);
      }
      silentSyncInFlight.add(key);
      try {
        return await executeSyncForAccounts(portalAccountId, false, emitProgress);
      } finally {
        silentSyncInFlight.delete(key);
      }
    }

    return runExclusive('sync', 'sincronizarea facturilor din portal', () =>
      executeSyncForAccounts(portalAccountId, true, emitProgress)
    );
  }

  function pushSnapshotAndSilentSync(portalAccountId?: string): void {
    sendDashboardUpdated(buildDashboardSnapshot(deps));
    void syncAccountsAndPersist(portalAccountId, {
      allowInteractiveLogin: false,
      emitProgress: false
    }).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      deps.redactor.record('auto-sync', 'warn', msg);
    });
  }

  function handle<TResult>(
    channel: string,
    fn: (rawArg: unknown) => Promise<TResult> | TResult
  ): void {
    registeredChannels.push(channel);
    ipcMain.handle(channel, async (event, rawArg: unknown) => {
      try {
        const win = deps.getMainWindow();
        if (win && event?.senderFrame && win.webContents?.mainFrame && event.senderFrame !== win.webContents.mainFrame) {
          throw new Error('Cerere IPC respinsă: sursă neautorizată.');
        }
        return await fn(rawArg);
      } catch (err) {
        throw toSafeRoError(err, deps.redactor, channel);
      }
    });
  }

  // -------------------------------------------------------------------------
  // Dashboard & Portal
  // -------------------------------------------------------------------------

  handle(IPC_CHANNELS.dashboardGetSnapshot, () => buildDashboardSnapshot(deps));

  handle(IPC_CHANNELS.portalSaveAccount, (raw) => {
    assertIdle();
    const input = SavePortalAccountSchema.parse(raw);
    const id = input.id ?? `acct_${randomUUID()}`;
    const existing = deps.ledger.getPortalAccount(id);
    if (!input.password && !existing) {
      throw new Error('Introduceți parola contului e-utilitati.');
    }
    const normalizedEmail = input.email.trim().toLowerCase();
    const duplicate = deps.ledger
      .listPortalAccounts()
      .find((a) => a.id !== id && a.email.trim().toLowerCase() === normalizedEmail);
    if (duplicate) {
      throw new Error(
        `Emailul „${input.email.trim()}” este deja configurat pentru contul „${duplicate.label}”.`
      );
    }
    const isNew = !existing;
    const emailChanged = Boolean(
      existing && existing.email.trim().toLowerCase() !== normalizedEmail
    );
    const saved = deps.ledger.upsertPortalAccount({
      id,
      label: input.label,
      email: input.email,
      kind: input.kind
    });
    try {
      if (emailChanged) {
        deps.vault.deletePortalCookies?.(id);
      }
      if (input.password) {
        deps.vault.setPortalPassword(id, input.password);
        deps.redactor.registerSensitiveValue?.(input.password, 'secret');
      }
    } catch (err) {
      if (isNew) {
        try {
          deps.ledger.deletePortalAccount(id);
        } catch {
          // Best-effort cleanup so no passwordless orphan row remains
        }
      }
      throw err;
    }
    return hydrateAccount(saved, deps.vault);
  });

  handle(IPC_CHANNELS.portalReconnectAccount, (raw) => {
    assertIdle();
    const input = ReconnectPortalAccountSchema.parse(raw);
    if (input.email.trim().toLowerCase() === 'importat@local.invalid') {
      throw new Error('Introduceți adresa reală de email a contului e-utilitati.');
    }
    const existing = deps.ledger.getPortalAccount(input.portalAccountId);
    if (!existing) {
      throw new Error('Contul selectat pentru reconectare nu a fost găsit.');
    }
    const updated =
      typeof deps.ledger.reconnectImportedPortalAccount === 'function'
        ? deps.ledger.reconnectImportedPortalAccount({
            portalAccountId: input.portalAccountId,
            label: input.label,
            email: input.email
          })
        : deps.ledger.upsertPortalAccount({
            id: existing.id,
            label: input.label,
            email: input.email,
            kind: existing.kind
          });
    deps.vault.setPortalPassword(updated.id, input.password);
    sendDashboardUpdated(buildDashboardSnapshot(deps));
    return hydrateAccount(updated, deps.vault);
  });

  handle(IPC_CHANNELS.portalDeleteAccount, (raw) => {
    assertIdle();
    const { portalAccountId } = DeletePortalAccountSchema.parse(raw);
    deps.vault.deletePortalCookies?.(portalAccountId);
    deps.vault.deletePortalPassword(portalAccountId);
    deps.ledger.deletePortalAccount(portalAccountId);
  });

  handle(IPC_CHANNELS.portalSyncInvoices, async (raw) => {
    const { portalAccountId } = SyncInvoicesSchema.parse(raw ?? {});
    return syncAccountsAndPersist(portalAccountId, {
      allowInteractiveLogin: true,
      emitProgress: true
    });
  });

  handle(IPC_CHANNELS.portalGetInvoiceLines, async (raw) => {
    const input = GetInvoiceLinesSchema.parse(raw);
    return runExclusive('portal_lines', 'citirea liniilor facturii din portal', async () => {
      const account = deps.ledger.getPortalAccount(input.portalAccountId);
      const password = deps.vault.getPortalPassword(input.portalAccountId);
      if (!account || !password) {
        throw new Error('Contul sau parola portalului lipsește.');
      }
      return deps.portalAdapter.getInvoiceLines(
        account,
        password,
        input.consumptionId,
        input.month,
        input.invoiceNumber
      );
    });
  });

  handle(IPC_CHANNELS.locationUpdateConfig, (raw) => {
    assertIdle();
    const input = UpdateLocationConfigSchema.parse(raw);
    let phoneE164 = '';
    if (input.cashierPhone.trim() !== '') {
      const normalized = normalizeRoPhone(input.cashierPhone);
      if (!normalized) {
        throw new Error('Numărul de telefon trebuie să fie un număr românesc valid (ex. 0740 123 456).');
      }
      phoneE164 = normalized;
    }

    const updated = deps.ledger.updateLocationConfig(input.portalAccountId, input.consumptionId, {
      rule: input.rule,
      cashierName: input.cashierName,
      cashierPhoneE164: phoneE164,
      formality: input.formality,
      sendReimbursementTemplate: input.sendReimbursementTemplate
    });

    if (input.cashierName.trim()) {
      deps.redactor.registerSensitiveValue?.(input.cashierName, 'name');
    }

    // Reclassify cached invoices immediately so FacturiScreen & totalPayableBani honor the rule
    const existingInvoices = deps.ledger.listInvoices(input.portalAccountId);
    if (existingInvoices.length > 0) {
      const updatedInvoices = existingInvoices.map((inv) =>
        inv.consumptionId === input.consumptionId
          ? applyLocationRuleToInvoice(inv, input.rule)
          : inv
      );
      deps.ledger.replaceInvoicesForAccount(input.portalAccountId, updatedInvoices);
    }

    return updated;
  });

  const HIDE_BLOCKING_STATUSES = new Set<string>([
    'INITIATING',
    'AWAITING_BIOMETRIC_PAY',
    'UNKNOWN_PENDING_RECONCILE',
    'GEORGE_CONFIRMED',
    'PDF_VERIFIED',
    'PARTIAL_FAILED_PDF',
    'PARTIAL_FAILED_PORTAL'
  ]);

  function validateInvoiceHiddenTarget(invoiceRecordId: string, hidden: boolean): InvoiceRecord {
    const inv = deps.ledger.getInvoiceByRecordId(invoiceRecordId);
    if (!inv) {
      throw new Error('Factura selectată nu a fost găsită.');
    }
    if (hidden) {
      const active = deps.ledger.getActiveTransferForInvoice(
        inv.portalAccountId,
        inv.consumptionId,
        inv.invoiceId
      );
      if (active && HIDE_BLOCKING_STATUSES.has(active.status)) {
        throw new Error(
          `Factura ${inv.invoiceNumber} are o plată activă sau în curs de verificare și nu poate fi ascunsă până nu se clarifică situația ei.`
        );
      }
    }
    if (typeof deps.ledger.setInvoiceHidden !== 'function') {
      throw new Error('Funcția de ascundere a facturilor nu este disponibilă.');
    }
    return inv;
  }

  function commitInvoiceHidden(inv: InvoiceRecord, hidden: boolean, reason?: string): void {
    deps.ledger.setInvoiceHidden!({
      portalAccountId: inv.portalAccountId,
      consumptionId: inv.consumptionId,
      invoiceId: inv.invoiceId,
      hidden,
      reason: reason ?? ''
    });
  }

  handle(IPC_CHANNELS.invoiceSetHidden, (raw) => {
    assertIdle();
    const input = SetInvoiceHiddenSchema.parse(raw);
    const inv = validateInvoiceHiddenTarget(input.invoiceRecordId, input.hidden);
    commitInvoiceHidden(inv, input.hidden, input.reason);
    const snap = buildDashboardSnapshot(deps);
    sendDashboardUpdated(snap);
    return snap;
  });

  handle(IPC_CHANNELS.invoiceSetHiddenBulk, (raw) => {
    assertIdle();
    const input = SetInvoicesHiddenBulkSchema.parse(raw);
    // Atomic pre-pass: validate EVERY invoice before mutating ANY row.
    const validatedTargets = input.invoiceRecordIds.map((id) =>
      validateInvoiceHiddenTarget(id, input.hidden)
    );
    for (const inv of validatedTargets) {
      commitInvoiceHidden(inv, input.hidden, input.reason);
    }
    const snap = buildDashboardSnapshot(deps);
    sendDashboardUpdated(snap);
    return snap;
  });

  // -------------------------------------------------------------------------
  // Bank & Batch Payment
  // -------------------------------------------------------------------------

  handle(IPC_CHANNELS.bankDiscoverSourceAccounts, async () => {
    return runExclusive('bank_session', 'citirea conturilor din BCR George', async () => {
      const userId = deps.vault.getGeorgeUserId();
      if (!userId) {
        throw new Error('Configurați mai întâi codul de utilizator BCR George.');
      }
      return deps.georgeAdapter.discoverSourceAccounts(userId);
    });
  });

  handle(IPC_CHANNELS.bankSaveGeorgeUserId, (raw) => {
    assertIdle();
    const { userId } = SaveGeorgeUserIdSchema.parse(raw);
    deps.vault.setGeorgeUserId(userId);
    deps.redactor.registerSensitiveValue?.(userId, 'secret');
  });

  handle(IPC_CHANNELS.bankPrepareBatch, (raw) => {
    const input = PrepareBatchSchema.parse(raw);
    return deps.orchestrator.prepareBatch(input.invoiceRecordIds, {
      allowDuplicateSiblings: input.allowDuplicateSiblings
    });
  });

  handle(IPC_CHANNELS.bankStartBatch, async (raw) => {
    assertIdle();
    const input = StartBatchSchema.parse(raw);
    const result = await deps.orchestrator.startBatch({
      invoiceRecordIds: input.invoiceRecordIds,
      sourceIban: input.sourceIban,
      allowDuplicateSiblings: input.allowDuplicateSiblings,
      confirmedWarnings: input.confirmedWarnings,
      skipWhatsAppInvoiceIds: input.skipWhatsAppInvoiceIds,
      whatsappTemplateByInvoiceId: input.whatsappTemplateByInvoiceId,
      expectedPreviews: input.expectedPreviews
    });
    const hasVerifiedProof = result.items.some(
      (item) =>
        item.status === 'PORTAL_UPLOADED' ||
        item.status === 'CASHIER_NOTIFIED' ||
        item.status === 'COMPLETED'
    );
    if (hasVerifiedProof) {
      pushSnapshotAndSilentSync(undefined);
    }
    return result;
  });

  handle(IPC_CHANNELS.bankStopAfterCurrent, () => {
    deps.orchestrator.requestStopAfterCurrent();
  });

  handle(IPC_CHANNELS.bankGetActiveBatch, () => deps.orchestrator.getActiveBatch());

  // -------------------------------------------------------------------------
  // Recovery & Reconciliation
  // -------------------------------------------------------------------------

  handle(IPC_CHANNELS.transferList, (raw) => {
    const filter = ListTransfersFilterSchema.parse(raw ?? {});
    return deps.ledger.listTransfers(filter);
  });

  handle(IPC_CHANNELS.transferAutoReconcile, async (raw) => {
    assertIdle();
    const { transferId } = TransferIdSchema.parse(raw);
    const transfer = await deps.orchestrator.autoReconcileTransfer(transferId);
    if (
      transfer.status === 'PORTAL_UPLOADED' ||
      transfer.status === 'CASHIER_NOTIFIED' ||
      transfer.status === 'COMPLETED'
    ) {
      pushSnapshotAndSilentSync(transfer.portalAccountId);
    }
    return transfer;
  });

  handle(IPC_CHANNELS.transferManualResolve, async (raw) => {
    assertIdle();
    const input = ManualResolveReconcileSchema.parse(raw);
    return deps.orchestrator.manualResolveReconcile(input);
  });

  handle(IPC_CHANNELS.transferRetryPdfCapture, async (raw) => {
    assertIdle();
    const { transferId } = TransferIdSchema.parse(raw);
    const transfer = await deps.orchestrator.retryPdfCapture(transferId);
    if (
      transfer.status === 'PORTAL_UPLOADED' ||
      transfer.status === 'CASHIER_NOTIFIED' ||
      transfer.status === 'COMPLETED'
    ) {
      pushSnapshotAndSilentSync(transfer.portalAccountId);
    }
    return transfer;
  });

  handle(IPC_CHANNELS.transferRetryPortalUpload, async (raw) => {
    assertIdle();
    const { transferId } = TransferIdSchema.parse(raw);
    const transfer = await deps.orchestrator.retryPortalUpload(transferId);
    if (
      transfer.status === 'PORTAL_UPLOADED' ||
      transfer.status === 'CASHIER_NOTIFIED' ||
      transfer.status === 'COMPLETED'
    ) {
      pushSnapshotAndSilentSync(transfer.portalAccountId);
    }
    return transfer;
  });

  handle(IPC_CHANNELS.transferRecoverMissingPdf, async (raw) => {
    assertIdle();
    const input = RecoverMissingPdfSchema.parse(raw);
    if (typeof deps.orchestrator.recoverMissingArchivedPdf !== 'function') {
      throw new Error('Recuperarea dovezii lipsă nu este disponibilă în această versiune.');
    }
    const transfer = await deps.orchestrator.recoverMissingArchivedPdf(input);
    if (
      transfer.status === 'PORTAL_UPLOADED' ||
      transfer.status === 'CASHIER_NOTIFIED' ||
      transfer.status === 'COMPLETED'
    ) {
      pushSnapshotAndSilentSync(transfer.portalAccountId);
    }
    return transfer;
  });

  handle(IPC_CHANNELS.transferDeleteFailed, (raw) => {
    assertIdle();
    const { transferId } = TransferIdSchema.parse(raw);
    const deleted = deps.ledger.deleteFailedTransfer?.(transferId) ?? false;
    if (deleted) {
      deps.ledger.appendAuditEvent?.(
        'history',
        'info',
        'Încercare neexecutată ștearsă din istoric.',
        transferId
      );
      sendDashboardUpdated(buildDashboardSnapshot(deps));
    }
    return { deleted };
  });

  handle(IPC_CHANNELS.transferClearFailed, () => {
    assertIdle();
    const deletedCount = deps.ledger.deleteAllNonExecutedTransfers?.() ?? 0;
    if (deletedCount > 0) {
      deps.ledger.appendAuditEvent?.(
        'history',
        'info',
        `Au fost șterse ${deletedCount} încercări neexecutate din istoric.`
      );
      sendDashboardUpdated(buildDashboardSnapshot(deps));
    }
    return { deletedCount };
  });

  // -------------------------------------------------------------------------
  // Manual Attach Fallback
  // -------------------------------------------------------------------------

  handle(IPC_CHANNELS.manualPickProofFile, () => deps.osActions.pickProofFile());

  handle(IPC_CHANNELS.manualInspectPdf, async (raw) => {
    const input = InspectManualPdfSchema.parse(raw);
    const inv = deps.ledger.getInvoiceByRecordId(input.invoiceRecordId);
    if (!inv) {
      throw new Error('Factura selectată nu a fost găsită.');
    }
    return deps.manualAttachAdapter.inspectPdfOrImage(inv, input.filePath);
  });

  handle(IPC_CHANNELS.manualCommitAttach, async (raw) => {
    assertIdle();
    const input = CommitManualAttachSchema.parse(raw);
    const result = await deps.orchestrator.commitManualAttach(input);
    if (result.portalUploaded) {
      pushSnapshotAndSilentSync(result.transfer.portalAccountId);
    }
    return result;
  });

  handle(IPC_CHANNELS.manualPortalAlreadyPaidCashierOnly, async (raw) => {
    assertIdle();
    const { invoiceRecordId } = PortalAlreadyPaidSendCashierSchema.parse(raw);
    const result = await deps.orchestrator.portalAlreadyPaidCashierOnly(invoiceRecordId);
    if (result.portalUploaded) {
      pushSnapshotAndSilentSync(result.transfer.portalAccountId);
    }
    return result;
  });

  // -------------------------------------------------------------------------
  // WhatsApp
  // -------------------------------------------------------------------------

  handle(IPC_CHANNELS.whatsappCheckSession, async () => {
    return runExclusive('whatsapp_session', 'verificarea sesiunii WhatsApp Web', async () => {
      return deps.whatsappMessenger.checkWebSession((status) => {
        deps.getMainWindow()?.webContents.send(IPC_CHANNELS.eventWhatsAppStatus, status);
      });
    });
  });

  handle(IPC_CHANNELS.whatsappStartSend, async (raw) => {
    assertIdle();
    const input = SendWhatsAppSchema.parse(raw);
    const existing = deps.ledger.getTransfer(input.transferId);
    const shouldTemporarilyFetchFromPortal =
      Boolean(
        deps.proofRetention &&
          existing &&
          existing.status === 'COMPLETED' &&
          (!existing.archivedPdfPath || !existsSync(existing.archivedPdfPath)) &&
          existing.portalBlobId
      );

    if (shouldTemporarilyFetchFromPortal && existing && deps.proofRetention) {
      const ensured = await deps.proofRetention.ensureLocalProofForTransfer(existing.id);
      const usedPortalCache = ensured.source === 'portal_cache';
      deps.ledger.transitionTransfer(existing.id, {
        status: existing.status,
        archivedPdfPath: ensured.filePath
      });
      try {
        const res = await deps.orchestrator.sendWhatsAppForTransfer({
          transferId: input.transferId,
          mode: input.mode,
          forceResendAfterDedupWarning: input.forceResendAfterDedupWarning,
          explicitManualSend: input.explicitManualSend,
          templateMode: input.templateMode
        });
        return usedPortalCache ? { ...res, archivedPdfPath: null } : res;
      } finally {
        if (usedPortalCache) {
          deps.ledger.clearTransferLocalPdfAfterCleanup?.(existing.id);
        }
      }
    }

    return deps.orchestrator.sendWhatsAppForTransfer({
      transferId: input.transferId,
      mode: input.mode,
      forceResendAfterDedupWarning: input.forceResendAfterDedupWarning,
      explicitManualSend: input.explicitManualSend,
      templateMode: input.templateMode
    });
  });

  handle(IPC_CHANNELS.whatsappMarkCashierNotified, (raw) => {
    assertIdle();
    const input = MarkCashierNotifiedSchema.parse(raw);
    const transfer = deps.orchestrator.markCashierNotified(input.transferId, {
      skippedNoPhone: input.skippedNoPhone,
      skippedByUser: input.skippedByUser
    });
    pushSnapshotAndSilentSync(transfer.portalAccountId);
    return transfer;
  });

  // -------------------------------------------------------------------------
  // Settings, Backup, Browser, Diagnostics
  // -------------------------------------------------------------------------

  handle(IPC_CHANNELS.settingsGet, () =>
    hydrateSettings(deps.ledger.getSettings(), deps.vault, deps.selectorManifest)
  );

  handle(IPC_CHANNELS.settingsUpdate, (raw) => {
    const input = UpdateSettingsSchema.parse(raw);
    const touchesSensitiveSetting = SENSITIVE_SETTING_KEYS.some(
      (key) => input[key as keyof typeof input] !== undefined
    );
    if (touchesSensitiveSetting) {
      assertIdle();
    }
    const updated = deps.ledger.updateSettings(input);
    if (input.remoteManifestEnabled !== undefined) {
      deps.selectorManifest.setRemoteEnabled?.(input.remoteManifestEnabled);
    }
    return hydrateSettings(updated, deps.vault, deps.selectorManifest);
  });

  handle(IPC_CHANNELS.browserCheck, () => {
    const settings = deps.ledger.getSettings();
    return deps.browserSupervisor.discoverBrowser(settings.customBrowserPath || undefined);
  });

  handle(IPC_CHANNELS.backupExport, async (raw): Promise<BackupExportResult> => {
    assertIdle();
    const { passphrase, mode } = BackupExportSchema.parse(raw);
    const targetPath = await deps.osActions.pickBackupSavePath();
    if (!targetPath) {
      return {
        exported: false,
        cancelled: true,
        filePath: null,
        recordCount: 0,
        locationCount: 0
      };
    }
    return runExclusive('backup_export', 'exportul copiei de siguranță', async () =>
      deps.backupCrypto.exportEncrypted(deps.ledger, passphrase, targetPath, {
        mode,
        archiveFs: deps.archiveFs,
        appVersion: deps.appVersion
      })
    );
  });

  handle(IPC_CHANNELS.backupPreview, async (raw): Promise<BackupImportPreview> => {
    assertIdle();
    const { passphrase } = BackupPassphraseSchema.parse(raw);
    const sourcePath = await deps.osActions.pickBackupOpenPath();
    if (!sourcePath) {
      return {
        formatVersion: 2,
        exportedAt: '',
        schemaVersion: 3,
        sourcePlatform: 'unknown',
        locationsCount: 0,
        transfersCount: 0,
        documentsCount: 0,
        documentsValidCount: 0,
        documentsCorruptedCount: 0,
        documentsMissingRefCount: 0,
        transfersToInsert: 0,
        transfersToUpdate: 0,
        transfersProtectedLocal: 0,
        conflicts: [],
        isOlderThanLocalHistory: false,
        isFreshDevice: false,
        requiresPostRestoreSync: false,
        warnings: [],
        cancelled: true
      };
    }
    return runExclusive('backup_preview', 'previzualizarea copiei de siguranță', async () => {
      if (typeof deps.backupCrypto.previewImport !== 'function') {
        throw new Error('Previzualizarea copiei de siguranță nu este disponibilă.');
      }
      const preview = await deps.backupCrypto.previewImport(deps.ledger, passphrase, sourcePath, {
        archiveFs: deps.archiveFs
      });
      const previewToken = issuePreviewToken(sourcePath);
      return {
        ...preview,
        previewToken,
        cancelled: false
      };
    });
  });

  handle(IPC_CHANNELS.backupImport, async (raw): Promise<BackupImportSummary> => {
    assertIdle();
    const { passphrase, previewToken } = BackupImportSchema.parse(raw);
    const sourcePath = previewToken
      ? consumePreviewToken(previewToken)
      : await deps.osActions.pickBackupOpenPath();
    if (!sourcePath) {
      return {
        imported: false,
        cancelled: true,
        safetySnapshotPath: null,
        locationsMerged: 0,
        transfersInserted: 0,
        transfersUpdated: 0,
        transfersProtectedKept: 0,
        warnings: []
      };
    }
    // Re-check and atomically acquire exclusive lock AFTER async OS file dialog / token lookup
    return runExclusive('backup_import', 'restaurarea copiei de siguranță', async () => {
      const summary = await deps.backupCrypto.importEncryptedMerge(
        deps.ledger,
        passphrase,
        sourcePath,
        { archiveFs: deps.archiveFs }
      );
      if (summary.imported) {
        sendDashboardUpdated(buildDashboardSnapshot(deps));
      }
      return summary;
    });
  });

  handle(IPC_CHANNELS.diagnosticsBuild, () => {
    const settings = deps.ledger.getSettings();
    const info = deps.selectorManifest.getSourceInfo();
    return deps.redactor.buildReport({
      appVersion: deps.appVersion,
      browserStatus: deps.browserSupervisor.discoverBrowser(settings.customBrowserPath || undefined),
      manifestVersion: info.version,
      manifestSource: info.source,
      attentionCount: deps.ledger.listAttentionItems().length
    });
  });

  handle(IPC_CHANNELS.diagnosticsCopyRedacted, () => {
    const settings = deps.ledger.getSettings();
    const info = deps.selectorManifest.getSourceInfo();
    const report = deps.redactor.buildReport({
      appVersion: deps.appVersion,
      browserStatus: deps.browserSupervisor.discoverBrowser(settings.customBrowserPath || undefined),
      manifestVersion: info.version,
      manifestSource: info.source,
      attentionCount: deps.ledger.listAttentionItems().length
    });
    deps.osActions.writeClipboardText(report.redactedText);
    return report.redactedText;
  });

  // -------------------------------------------------------------------------
  // Batch Imports & Community Reports
  // -------------------------------------------------------------------------

  handle(IPC_CHANNELS.importPreviewProofs, async (): Promise<BatchProofImportPreview> => {
    assertIdle();
    if (!deps.batchImporter) {
      throw new Error('Importul multiplu de dovezi nu este disponibil.');
    }
    const filePaths = (await deps.osActions.pickMultipleProofFiles?.()) ?? [];
    if (filePaths.length === 0) {
      return {
        items: [],
        totalFiles: 0,
        exactCount: 0,
        ambiguousCount: 0,
        unmatchedCount: 0,
        duplicateCount: 0,
        invalidCount: 0,
        warnings: [],
        cancelled: true
      };
    }
    return runExclusive('import_proofs', 'previzualizarea dovezilor selectate', async () => {
      const preview = await deps.batchImporter!.previewProofFiles(filePaths);
      const previewToken = issueProofImportToken(
        preview.items.map((item) => ({
          filePath: item.filePath,
          expectedSha256: item.sha256
        }))
      );
      return {
        ...preview,
        previewToken,
        cancelled: false
      };
    });
  });

  handle(IPC_CHANNELS.importCommitProofs, async (raw) => {
    assertIdle();
    const input = ImportCommitProofsSchema.parse(raw);
    if (!deps.batchImporter) {
      throw new Error('Importul multiplu de dovezi nu este disponibil.');
    }
    const boundItems = consumeProofImportToken(input.previewToken);
    const resolvedItems = input.items.map((item) => {
      const bound = boundItems[item.fileIndex];
      if (!bound) {
        throw new Error('Fișierul selectat nu corespunde previzualizării curente.');
      }
      if (!bound.expectedSha256 || !bound.expectedSha256.trim()) {
        throw new Error(
          'Amprenta de integritate a fișierului lipsește din previzualizare. Selectați din nou fișierele.'
        );
      }
      return {
        filePath: bound.filePath,
        expectedSha256: bound.expectedSha256,
        invoiceRecordId: item.invoiceRecordId,
        visualConfirmed: item.visualConfirmed
      };
    });
    return runExclusive('import_proofs', 'importul dovezilor în arhivă', async () => {
      const result = await deps.batchImporter!.commitProofFiles({ items: resolvedItems });
      sendDashboardUpdated(buildDashboardSnapshot(deps));
      return result;
    });
  });

  handle(IPC_CHANNELS.importPreviewStatementCsv, async (): Promise<StatementCsvImportPreview> => {
    assertIdle();
    if (!deps.batchImporter) {
      throw new Error('Importul extrasului CSV nu este disponibil.');
    }
    const filePath = (await deps.osActions.pickStatementCsvFile?.()) ?? null;
    if (!filePath) {
      return {
        sourceFileName: '',
        delimiter: ',',
        rows: [],
        totalRows: 0,
        duplicateCount: 0,
        exactCount: 0,
        ambiguousCount: 0,
        unmatchedCount: 0,
        parseErrors: [],
        cancelled: true
      };
    }
    return runExclusive('import_statement', 'citirea extrasului bancar CSV', async () => {
      const expectedSha256 = computeFileSha256Hex(filePath);
      const emitImportProgress = (evt: StatementImportProgressEvent): void => {
        const win = deps.getMainWindow();
        if (!win) return;
        if (typeof win.isDestroyed === 'function' && win.isDestroyed()) return;
        win.webContents.send(IPC_CHANNELS.importProgress, evt);
      };
      const preview =
        typeof deps.batchImporter!.previewStatementCsvAsync === 'function'
          ? await deps.batchImporter!.previewStatementCsvAsync(filePath, emitImportProgress)
          : deps.batchImporter!.previewStatementCsv(filePath);
      const previewToken = issueStatementImportToken(filePath, expectedSha256);
      return {
        ...preview,
        previewToken,
        cancelled: false
      };
    });
  });

  handle(IPC_CHANNELS.importCommitStatementCsv, async (raw) => {
    assertIdle();
    const input = ImportCommitStatementCsvSchema.parse(raw);
    if (!deps.batchImporter) {
      throw new Error('Importul extrasului CSV nu este disponibil.');
    }
    const bound = consumeStatementImportToken(input.previewToken);
    if (!bound.expectedSha256 || !bound.expectedSha256.trim()) {
      throw new Error(
        'Amprenta de integritate a extrasului CSV lipsește din previzualizare. Selectați din nou fișierul.'
      );
    }
    return runExclusive('import_statement', 'importul extrasului bancar CSV', async () => {
      const currentSha256 = computeFileSha256Hex(bound.filePath);
      if (currentSha256 !== bound.expectedSha256) {
        throw new Error(
          'Fișierul extrasului CSV a fost modificat pe disc după previzualizare. Selectați din nou fișierul.'
        );
      }
      const result = deps.batchImporter!.commitStatementCsv({
        filePath: bound.filePath,
        decisions: input.decisions
      });
      sendDashboardUpdated(buildDashboardSnapshot(deps));
      return result;
    });
  });

  handle(IPC_CHANNELS.importPreviewPortalHistory, (raw) => {
    const input = PreviewPortalHistoryImportSchema.parse(raw ?? {});
    const importer =
      deps.portalHistoryImporter ??
      new PortalHistoryImporter({
        ledger: deps.ledger,
        archiveFs: deps.archiveFs,
        portalAdapter: deps.portalAdapter,
        vault: deps.vault,
        onAudit: (level, msg) => deps.redactor.record('import', level, msg)
      });
    return importer.preview(input.scope, input.portalAccountId ?? null);
  });

  handle(IPC_CHANNELS.importCommitPortalHistory, async (raw) => {
    assertIdle();
    const input = CommitPortalHistoryImportSchema.parse(raw ?? {});
    const importer =
      deps.portalHistoryImporter ??
      new PortalHistoryImporter({
        ledger: deps.ledger,
        archiveFs: deps.archiveFs,
        portalAdapter: deps.portalAdapter,
        vault: deps.vault,
        onAudit: (level, msg) => deps.redactor.record('import', level, msg)
      });
    return runExclusive(
      'import_portal_history',
      'importul istoricului din platformă',
      async () => {
        const result = await importer.commit({
          scope: input.scope,
          portalAccountId: input.portalAccountId ?? null,
          downloadLocalPdfs: input.downloadLocalPdfs,
          onProgress: (evt: PortalHistoryImportProgressEvent) => {
            const win = deps.getMainWindow();
            if (win && !(typeof win.isDestroyed === 'function' && win.isDestroyed())) {
              win.webContents.send(IPC_CHANNELS.eventPortalHistoryImportProgress, evt);
            }
          }
        });
        sendDashboardUpdated(buildDashboardSnapshot(deps));
        return result;
      }
    );
  });

  handle(IPC_CHANNELS.reportsGenerate, (raw) => {
    const input = ReportsGenerateSchema.parse(raw ?? {});
    if (!deps.reportsService) {
      throw new Error('Serviciul de rapoarte nu este disponibil.');
    }
    return deps.reportsService.generateReport({
      axis: input.axis,
      year: input.year ?? null,
      month: input.month ?? null,
      portalAccountId: input.portalAccountId ?? null,
      consumptionId: input.consumptionId ?? null
    });
  });

  handle(IPC_CHANNELS.reportsExportCsv, async (raw) => {
    assertIdle();
    const input = ReportsGenerateSchema.parse(raw ?? {});
    if (!deps.reportsService) {
      throw new Error('Serviciul de rapoarte nu este disponibil.');
    }
    const suffix = input.month ?? (input.year ? String(input.year) : 'complet');
    const defaultFileName = `Raport-Utilitati-Muntenia-${suffix}.csv`;
    const targetPath = (await deps.osActions.pickReportCsvSavePath?.(defaultFileName)) ?? null;
    if (!targetPath) {
      return { exported: false, cancelled: true, filePath: null };
    }
    return runExclusive('export_report', 'exportul raportului CSV', () => {
      const report = deps.reportsService!.generateReport({
        axis: input.axis,
        year: input.year ?? null,
        month: input.month ?? null,
        portalAccountId: input.portalAccountId ?? null,
        consumptionId: input.consumptionId ?? null
      });
      const rawCsv = deps.reportsService!.exportReportCsv(report);
      const csvWithBom = rawCsv.startsWith('\uFEFF') ? rawCsv : `\uFEFF${rawCsv}`;
      const tmpPath = `${targetPath}.tmp.${randomUUID()}`;
      try {
        writeFileSync(tmpPath, csvWithBom, 'utf8');
        renameSync(tmpPath, targetPath);
      } catch (err) {
        try {
          unlinkSync(tmpPath);
        } catch {
          // ignore cleanup failure
        }
        throw err;
      }
      return { exported: true, cancelled: false, filePath: targetPath };
    });
  });

  handle(
    IPC_CHANNELS.reportsExportPdf,
    async (raw): Promise<CashierMonthlyPdfExportResult> => {
      assertIdle();
      const input = ReportsExportPdfSchema.parse(raw ?? {});
      if (!deps.reportsService) {
        throw new Error('Serviciul de rapoarte nu este disponibil.');
      }

      const resolveValidatedSummary = () => {
        const locations = deps.ledger.listLocations();
        const accounts = deps.ledger.listPortalAccounts();
        const transfers = deps.ledger.listTransfers();
        const accountById = new Map(accounts.map((a) => [a.id, a]));

        let resolvedChurchName: string | undefined;

        if (input.portalAccountId) {
          const acct = accountById.get(input.portalAccountId);
          if (acct?.kind === 'personal') {
            throw new Error(
              'Rezumatul PDF pentru casier nu se generează pentru locațiile personale.'
            );
          }
        }

        if (input.consumptionId) {
          const matchingLocs = locations.filter(
            (l) =>
              l.consumptionId === input.consumptionId &&
              (!input.portalAccountId || l.portalAccountId === input.portalAccountId)
          );
          if (matchingLocs.length === 0) {
            throw new Error('Comunitatea selectată nu a fost găsită.');
          }
          if (!input.portalAccountId && matchingLocs.length > 1) {
            throw new Error(
              'Selectați o singură biserică specifică pentru a exporta rezumatul PDF pentru casier.'
            );
          }
          const loc = matchingLocs[0]!;
          const acct = accountById.get(loc.portalAccountId);
          if (loc.rule === 'PERSONAL_NO_CASHIER' || acct?.kind === 'personal') {
            throw new Error(
              'Rezumatul PDF pentru casier nu se generează pentru locațiile personale.'
            );
          }
          resolvedChurchName = loc.name;
        }

        const report = deps.reportsService!.generateReport({
          axis: input.axis,
          year: input.year ?? null,
          month: input.month ?? null,
          portalAccountId: input.portalAccountId ?? null,
          consumptionId: input.consumptionId ?? null
        });

        if (!input.consumptionId) {
          const distinctChurches = new Map<string, string>();
          let sawPersonal = false;
          for (const row of report.rows) {
            if (row.isPersonalLocation) {
              sawPersonal = true;
              continue;
            }
            const loc = locations.find(
              (l) =>
                l.portalAccountId === row.portalAccountId && l.consumptionId === row.consumptionId
            );
            const acct = accountById.get(row.portalAccountId);
            if (loc?.rule === 'PERSONAL_NO_CASHIER' || acct?.kind === 'personal') {
              sawPersonal = true;
              continue;
            }
            distinctChurches.set(
              `${row.portalAccountId}::${row.consumptionId}`,
              loc?.name || row.locationName
            );
          }

          if (distinctChurches.size === 0) {
            if (sawPersonal) {
              throw new Error(
                'Rezumatul PDF pentru casier nu se generează pentru locațiile personale.'
              );
            }
            throw new Error(
              'Selectați o biserică specifică pentru a exporta rezumatul PDF pentru casier.'
            );
          }
          if (distinctChurches.size > 1) {
            throw new Error(
              'Selectați o singură biserică specifică pentru a exporta rezumatul PDF pentru casier.'
            );
          }
          resolvedChurchName = Array.from(distinctChurches.values())[0];
        }

        const summary = buildCashierMonthlySummaryData(report, transfers, locations, {
          churchNameOverride: resolvedChurchName
        });
        return summary;
      };

      const previewSummary = resolveValidatedSummary();
      const churchSlug = sanitizePdfFilenamePart(previewSummary.churchName, 'biserica');
      const periodRaw = input.month ?? (input.year ? String(input.year) : 'complet');
      const periodSlug = sanitizePdfFilenamePart(periodRaw, 'complet');
      const defaultFileName = `${churchSlug}-${periodSlug}.pdf`;

      const targetPath = await pickReportPdfSavePath(deps, defaultFileName);
      if (!targetPath) {
        return {
          exported: false,
          cancelled: true,
          filePath: null,
          confirmedCount: 0,
          totalConfirmedBani: '0',
          excludedUncertainCount: 0
        };
      }

      return runExclusive('export_report', 'exportul rezumatului PDF pentru casier', () => {
        const freshSummary = resolveValidatedSummary();
        const pdfBuffer = renderCashierMonthlyPdfBuffer(freshSummary);
        const tmpPath = `${targetPath}.tmp.${randomUUID()}`;
        try {
          writeFileSync(tmpPath, pdfBuffer);
          renameSync(tmpPath, targetPath);
        } catch (err) {
          try {
            unlinkSync(tmpPath);
          } catch {
            // ignore cleanup failure
          }
          throw err;
        }
        return {
          exported: true,
          cancelled: false,
          filePath: targetPath,
          confirmedCount: freshSummary.confirmedCount,
          totalConfirmedBani: freshSummary.totalConfirmedBani,
          excludedUncertainCount: freshSummary.excludedUncertainCount
        };
      });
    }
  );

  // -------------------------------------------------------------------------
  // Local proof retention & on-demand portal proof opening
  // -------------------------------------------------------------------------

  handle(IPC_CHANNELS.storageGetProofStats, () => {
    if (!deps.proofRetention) {
      throw new Error('Serviciul de retenție locală nu este disponibil.');
    }
    return deps.proofRetention.getStats();
  });

  handle(IPC_CHANNELS.storageCleanupProofs, async (raw) => {
    if (!deps.proofRetention) {
      throw new Error('Serviciul de retenție locală nu este disponibil.');
    }
    const input = CleanupProofsSchema.parse(raw ?? {});
    return runExclusive('proof_cleanup', 'curățarea dovezilor locale', async () => {
      const result = deps.proofRetention!.cleanupExpiredLocalProofs({
        forceRetentionDays: input?.retentionDays
      });
      if (result.deletedCount > 0) {
        deps.getMainWindow()?.webContents.send(
          IPC_CHANNELS.eventDashboardUpdated,
          buildDashboardSnapshot(deps)
        );
      }
      return result;
    });
  });

  handle(IPC_CHANNELS.transferOpenProof, async (raw) => {
    if (!deps.proofRetention) {
      throw new Error('Serviciul de deschidere a dovezilor nu este disponibil.');
    }
    const { transferId } = TransferIdSchema.parse(raw);
    const res = await deps.proofRetention.ensureLocalProofForTransfer(transferId);
    await deps.osActions.openPdf(res.filePath);
    return res;
  });

  handle(IPC_CHANNELS.storageOpenProofFolder, async () => {
    if (!deps.osActions.openProofFolder) {
      throw new Error('Deschiderea folderului nu este disponibilă.');
    }
    await deps.osActions.openProofFolder();
  });

  // -------------------------------------------------------------------------
  // Invoice-level Advance Ledger
  // -------------------------------------------------------------------------

  handle(IPC_CHANNELS.advanceList, (raw) => {
    const filter = ListAdvanceSchema.parse(raw ?? undefined);
    return {
      sources: deps.ledger.listAdvanceSources?.(filter) ?? [],
      allocations: deps.ledger.listAdvanceAllocations?.(filter) ?? [],
      reconciliations: deps.ledger.listAdvanceReconciliations?.(filter) ?? []
    };
  });

  handle(IPC_CHANNELS.advanceCreateSource, (raw) => {
    assertIdle();
    const input = CreateAdvanceSourceSchema.parse(raw);
    if (!deps.ledger.createAdvanceSource) {
      throw new Error('Evidența avansurilor nu este disponibilă în această versiune.');
    }
    let initialCheckpointMeta:
      | Parameters<NonNullable<ILedgerStore['createAdvanceSource']>>[0]['initialCheckpoint']
      | undefined;
    if (input.initialCheckpoint) {
      const cp = input.initialCheckpoint;
      let docMeta: {
        documentRelPath?: string | null;
        documentFileName?: string;
        documentSha256?: string | null;
        documentSizeBytes?: number | null;
      } = {};
      if (cp.sourceDocumentPath) {
        if (!deps.archiveFs?.archiveAdvanceDocument) {
          throw new Error('Arhivarea documentelor de avans nu este disponibilă.');
        }
        const loc = deps.ledger.getLocation(input.portalAccountId, input.consumptionId);
        const archived = deps.archiveFs.archiveAdvanceDocument({
          sourceFilePath: cp.sourceDocumentPath,
          effectiveDate: cp.effectiveDate,
          locationName: input.locationName || loc?.name || input.consumptionId,
          providerName: input.providerName
        });
        docMeta = {
          documentRelPath: archived.portableRelPath,
          documentFileName: archived.fileName,
          documentSha256: archived.sha256,
          documentSizeBytes: archived.sizeBytes
        };
      }
      initialCheckpointMeta = {
        cutoffMode: cp.cutoffMode,
        effectiveDate: cp.effectiveDate,
        confirmedBalanceBani: cp.confirmedBalanceBani,
        ...docMeta,
        note: cp.note
      };
    }
    const created = deps.ledger.createAdvanceSource({
      portalAccountId: input.portalAccountId,
      consumptionId: input.consumptionId,
      locationName: input.locationName,
      providerName: input.providerName,
      allowAnyProvider: input.allowAnyProvider,
      sourceKind: input.sourceKind,
      sourceInvoiceRecordId: input.sourceInvoiceRecordId,
      sourceInvoiceNumber: input.sourceInvoiceNumber,
      sourceTransferId: input.sourceTransferId,
      initialAmountBani: input.initialAmountBani,
      note: input.note,
      initialCheckpoint: initialCheckpointMeta
    });
    sendDashboardUpdated(buildDashboardSnapshot(deps));
    return created;
  });

  handle(IPC_CHANNELS.advanceUpdateSource, (raw) => {
    assertIdle();
    const input = UpdateAdvanceSourceSchema.parse(raw);
    if (!deps.ledger.updateAdvanceSource) {
      throw new Error('Evidența avansurilor nu este disponibilă în această versiune.');
    }
    const updated = deps.ledger.updateAdvanceSource({
      advanceSourceId: input.advanceSourceId,
      providerName: input.providerName,
      allowAnyProvider: input.allowAnyProvider,
      note: input.note
    });
    sendDashboardUpdated(buildDashboardSnapshot(deps));
    return updated;
  });

  handle(IPC_CHANNELS.advanceArchiveSource, (raw) => {
    assertIdle();
    const { advanceSourceId } = ArchiveAdvanceSourceSchema.parse(raw);
    if (!deps.ledger.archiveAdvanceSource) {
      throw new Error('Evidența avansurilor nu este disponibilă în această versiune.');
    }
    const archived = deps.ledger.archiveAdvanceSource(advanceSourceId);
    sendDashboardUpdated(buildDashboardSnapshot(deps));
    return archived;
  });

  handle(IPC_CHANNELS.advanceAllocate, (raw) => {
    assertIdle();
    const input = AllocateAdvanceSchema.parse(raw);
    if (!deps.ledger.allocateAdvanceToInvoice) {
      throw new Error('Evidența avansurilor nu este disponibilă în această versiune.');
    }
    const result = deps.ledger.allocateAdvanceToInvoice(input);
    sendDashboardUpdated(buildDashboardSnapshot(deps));
    return result;
  });

  handle(IPC_CHANNELS.advanceAllocateBatch, (raw) => {
    assertIdle();
    const input = AllocateAdvanceBatchSchema.parse(raw);
    if (!deps.ledger.allocateAdvanceBatch) {
      throw new Error('Evidența avansurilor nu este disponibilă în această versiune.');
    }
    const result = deps.ledger.allocateAdvanceBatch(input);
    sendDashboardUpdated(buildDashboardSnapshot(deps));
    return result;
  });

  handle(IPC_CHANNELS.advanceReverseAllocation, (raw) => {
    assertIdle();
    const { allocationId, note } = ReverseAdvanceAllocationSchema.parse(raw);
    if (!deps.ledger.reverseAdvanceAllocation) {
      throw new Error('Evidența avansurilor nu este disponibilă în această versiune.');
    }
    const result = deps.ledger.reverseAdvanceAllocation(allocationId, note);
    sendDashboardUpdated(buildDashboardSnapshot(deps));
    return result;
  });

  handle(IPC_CHANNELS.advanceRecordCheckpoint, (raw) => {
    assertIdle();
    const input = RecordAdvanceCheckpointSchema.parse(raw);
    if (!deps.ledger.recordAdvanceCheckpoint || !deps.ledger.getAdvanceSource) {
      throw new Error('Reconcilierea avansurilor nu este disponibilă în această versiune.');
    }
    let docMeta: {
      documentRelPath?: string | null;
      documentFileName?: string;
      documentSha256?: string | null;
      documentSizeBytes?: number | null;
    } = {};
    if (input.sourceDocumentPath) {
      if (!deps.archiveFs?.archiveAdvanceDocument) {
        throw new Error('Arhivarea documentelor de avans nu este disponibilă.');
      }
      const src = deps.ledger.getAdvanceSource(input.advanceSourceId);
      if (!src) throw new Error('Sursa de avans nu a fost găsită.');
      const archived = deps.archiveFs.archiveAdvanceDocument({
        sourceFilePath: input.sourceDocumentPath,
        effectiveDate: input.effectiveDate,
        locationName: src.locationName,
        providerName: src.providerName
      });
      docMeta = {
        documentRelPath: archived.portableRelPath,
        documentFileName: archived.fileName,
        documentSha256: archived.sha256,
        documentSizeBytes: archived.sizeBytes
      };
    }
    const result = deps.ledger.recordAdvanceCheckpoint({
      advanceSourceId: input.advanceSourceId,
      cutoffMode: input.cutoffMode,
      effectiveDate: input.effectiveDate,
      confirmedBalanceBani: input.confirmedBalanceBani,
      ...docMeta,
      note: input.note
    });
    sendDashboardUpdated(buildDashboardSnapshot(deps));
    return result;
  });

  handle(IPC_CHANNELS.advanceRecordAdjustment, (raw) => {
    assertIdle();
    const input = RecordAdvanceAdjustmentSchema.parse(raw);
    if (!deps.ledger.recordAdvanceAdjustment || !deps.ledger.getAdvanceSource) {
      throw new Error('Ajustările de avans nu sunt disponibile în această versiune.');
    }
    let docMeta: {
      documentRelPath?: string | null;
      documentFileName?: string;
      documentSha256?: string | null;
      documentSizeBytes?: number | null;
    } = {};
    if (input.sourceDocumentPath) {
      if (!deps.archiveFs?.archiveAdvanceDocument) {
        throw new Error('Arhivarea documentelor de avans nu este disponibilă.');
      }
      const src = deps.ledger.getAdvanceSource(input.advanceSourceId);
      if (!src) throw new Error('Sursa de avans nu a fost găsită.');
      const archived = deps.archiveFs.archiveAdvanceDocument({
        sourceFilePath: input.sourceDocumentPath,
        effectiveDate: input.effectiveDate,
        locationName: src.locationName,
        providerName: src.providerName
      });
      docMeta = {
        documentRelPath: archived.portableRelPath,
        documentFileName: archived.fileName,
        documentSha256: archived.sha256,
        documentSizeBytes: archived.sizeBytes
      };
    }
    const result = deps.ledger.recordAdvanceAdjustment({
      advanceSourceId: input.advanceSourceId,
      effectiveDate: input.effectiveDate,
      deltaBani: input.deltaBani,
      linkedInvoiceRecordId: input.linkedInvoiceRecordId,
      ...docMeta,
      note: input.note
    });
    sendDashboardUpdated(buildDashboardSnapshot(deps));
    return result;
  });

  handle(IPC_CHANNELS.advanceReverseReconciliation, (raw) => {
    assertIdle();
    const { reconciliationId, note } = ReverseAdvanceReconciliationSchema.parse(raw);
    if (!deps.ledger.reverseAdvanceReconciliation) {
      throw new Error('Anularea reperelor contabile nu este disponibilă în această versiune.');
    }
    const result = deps.ledger.reverseAdvanceReconciliation(reconciliationId, note);
    sendDashboardUpdated(buildDashboardSnapshot(deps));
    return result;
  });

  handle(IPC_CHANNELS.advancePickDocumentFile, async () => {
    if (deps.osActions.pickAdvanceDocumentFile) {
      return deps.osActions.pickAdvanceDocumentFile();
    }
    return deps.osActions.pickProofFile();
  });

  handle(IPC_CHANNELS.advanceOpenDocument, async (raw) => {
    const { reconciliationId } = OpenAdvanceDocumentSchema.parse(raw);
    const recon = deps.ledger.getAdvanceReconciliation?.(reconciliationId) ?? null;
    if (!recon || !recon.documentRelPath) {
      throw new Error('Acest reper contabil nu are un document atașat.');
    }
    const resolvedPath = deps.archiveFs?.resolvePortableRelativePath?.(recon.documentRelPath) ?? null;
    if (!resolvedPath || !existsSync(resolvedPath)) {
      throw new Error('Documentul atașat nu mai există în arhiva locală.');
    }
    await deps.osActions.openPdf(resolvedPath);
  });

  handle(IPC_CHANNELS.advanceUploadPortalProof, async (raw) => {
    assertIdle();
    const input = UploadAdvancePortalProofSchema.parse(raw);
    const inv = deps.ledger.getInvoiceByRecordId(input.invoiceRecordId);
    const result = await deps.orchestrator.uploadAdvanceProofToPortal(input);
    if (inv) {
      pushSnapshotAndSilentSync(inv.portalAccountId);
    } else {
      sendDashboardUpdated(buildDashboardSnapshot(deps));
    }
    return result;
  });

  handle(IPC_CHANNELS.advanceVerifyPortalProof, async (raw) => {
    assertIdle();
    const input = VerifyAdvancePortalProofSchema.parse(raw);
    const inv = deps.ledger.getInvoiceByRecordId(input.invoiceRecordId);
    const result = await deps.orchestrator.verifyAdvancePortalProof(input.invoiceRecordId);
    if (inv) {
      pushSnapshotAndSilentSync(inv.portalAccountId);
    } else {
      sendDashboardUpdated(buildDashboardSnapshot(deps));
    }
    return result;
  });

  // -------------------------------------------------------------------------
  // Safe OS Actions
  // -------------------------------------------------------------------------

  handle(IPC_CHANNELS.osOpenPdf, async (raw) => {
    const { filePath } = OpenPathSchema.parse(raw);
    await deps.osActions.openPdf(filePath);
  });

  handle(IPC_CHANNELS.osRevealFile, async (raw) => {
    const { filePath } = OpenPathSchema.parse(raw);
    await deps.osActions.revealFile(filePath);
  });

  handle(IPC_CHANNELS.osOpenExternal, async (raw) => {
    const { url } = OpenExternalSchema.parse(raw);
    await deps.osActions.openExternal(url);
  });

  handle(IPC_CHANNELS.appConfirmCloseResponse, (raw) => {
    const allowClose = Boolean(
      raw && typeof raw === 'object' && 'allowClose' in raw && (raw as { allowClose: unknown }).allowClose
    );
    deps.onCloseGuardResponse(allowClose);
  });

  return () => {
    previewTokens.clear();
    proofImportTokens.clear();
    statementImportTokens.clear();
    deps.onRegisterExternalBusyCheck?.(() => undefined);
    for (const channel of registeredChannels) {
      ipcMain.removeHandler(channel);
    }
  };
}
