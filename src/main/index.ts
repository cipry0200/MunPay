/**
 * Electron Main Process Entry Point — Utilități Muntenia.
 *
 * Security & Reliability invariants:
 * - Single-instance lock (`app.requestSingleInstanceLock()`).
 * - `SecretVault` (`safeStorage`) & `LedgerStore` strictly initialized AFTER `app.whenReady()`.
 * - Hardened `BrowserWindow` (`contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`).
 * - Active-transfer close/quit guard + `powerSaveBlocker` during sequential bank execution.
 * - Guaranteed `supervisor.closeAll()` and `ledger.close()` on shutdown.
 */

import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, resolve, sep } from 'node:path';
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  nativeTheme,
  powerSaveBlocker,
  shell
} from 'electron';
import { IPC_CHANNELS } from '../shared/ipc-contracts';
import { ATTENTION_STATUSES } from '../shared/fsm';
import {
  ArchiveFs,
  BackupCrypto,
  LedgerStore,
  SecretVault
} from './storage';
import {
  BatchImporter,
  DiagnosticRedactor,
  PaymentOrchestrator,
  PdfVerifier,
  PortalHistoryImporter,
  ProofRetentionService,
  ReportsService
} from './core';
import {
  BrowserSessionSupervisor,
  SelectorManifestService
} from './browser';
import {
  BcrGeorgeAdapter,
  ManualAttachAdapter,
  MunteniaEUtilitatiAdapter,
  WhatsAppMessenger,
  type PortalCookie
} from './adapters';
import { registerIpcHandlers } from './ipc/handlers';

const LIGHT_BG = '#F5F5F7';
const DARK_BG = '#141416';
const LIGHT_FG = '#1D1D1F';
const DARK_FG = '#F5F5F7';

let mainWindow: BrowserWindow | null = null;
let allowImmediateQuit = false;
let isCleaningUp = false;
let cleanupHandlers: (() => void) | null = null;

// Dev-only sandbox isolation via MUNPAY_SANDBOX_USER_DATA env var.
// When set (dev only, i.e. app not packaged), redirects ALL user-scoped state
// (SQLite, vault, browser profiles, staging, cookies) to an isolated directory
// and skips the single-instance lock so a sandbox can run alongside production.
// Production builds ignore the variable entirely.
const sandboxUserData = !app.isPackaged ? process.env.MUNPAY_SANDBOX_USER_DATA : undefined;
if (sandboxUserData) {
  mkdirSync(sandboxUserData, { recursive: true });
  app.setPath('userData', sandboxUserData);
}

// Single-instance lock so two app windows can never contend on SQLite or Chrome profiles
const gotLock = sandboxUserData ? true : app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

function resolveBundledSelectorsDir(): string {
  if (app.isPackaged) {
    return join(process.resourcesPath, 'selectors');
  }
  const candidates = [
    join(app.getAppPath(), 'selectors'),
    join(__dirname, '../../selectors'),
    join(process.cwd(), 'selectors')
  ];
  for (const c of candidates) {
    if (existsSync(join(c, 'muntenia-v1.json'))) {
      return c;
    }
  }
  return candidates[0]!;
}

function resolveBundledOcrDir(): string | undefined {
  if (app.isPackaged) {
    return join(process.resourcesPath, 'ocr');
  }
  return undefined;
}

function resolveAppIconPngPath(): string | undefined {
  if (app.isPackaged) return undefined;
  const candidates = [
    join(app.getAppPath(), 'build', 'icon.png'),
    join(__dirname, '../../build/icon.png')
  ];
  for (const c of candidates) {
    if (existsSync(c)) {
      return c;
    }
  }
  return undefined;
}

function getThemeColors() {
  const dark = nativeTheme.shouldUseDarkColors;
  return {
    bg: dark ? DARK_BG : LIGHT_BG,
    fg: dark ? DARK_FG : LIGHT_FG
  };
}

function parseSmokeScreenshotArg(): string | null {
  if (process.env.UT_SMOKE_TEST !== '1') return null;
  for (const arg of process.argv) {
    if (arg.startsWith('--capture-screenshot=')) {
      const value = arg.slice('--capture-screenshot='.length).trim();
      return value.length > 0 ? value : null;
    }
  }
  return null;
}

function createMainWindow(): BrowserWindow {
  const colors = getThemeColors();
  const isMac = process.platform === 'darwin';
  const isWin = process.platform === 'win32';
  const devIconPath = resolveAppIconPngPath();

  const win = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 960,
    minHeight: 660,
    show: false,
    backgroundColor: colors.bg,
    title: 'MunPay',
    ...(process.platform !== 'darwin' && devIconPath ? { icon: devIconPath } : {}),
    ...(isMac
      ? {
          titleBarStyle: 'hiddenInset' as const,
          trafficLightPosition: { x: 16, y: 18 }
        }
      : isWin
        ? {
            titleBarStyle: 'hidden' as const,
            titleBarOverlay: {
              color: colors.bg,
              symbolColor: colors.fg,
              height: 44
            }
          }
        : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      devTools: !app.isPackaged
    }
  });

  // Update Windows titleBarOverlay dynamically when OS theme toggles
  const onThemeUpdated = (): void => {
    if (isWin && !win.isDestroyed()) {
      const next = getThemeColors();
      win.setTitleBarOverlay({
        color: next.bg,
        symbolColor: next.fg,
        height: 44
      });
    }
  };
  nativeTheme.on('updated', onThemeUpdated);
  win.on('closed', () => {
    nativeTheme.removeListener('updated', onThemeUpdated);
    if (mainWindow === win) {
      mainWindow = null;
    }
  });

  // Security: deny in-app popups and block navigation outside the bundled renderer directory
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  const rendererRoot = resolve(__dirname, '../renderer');
  win.webContents.on('will-navigate', (event, targetUrl) => {
    const devUrl = !app.isPackaged ? process.env.ELECTRON_RENDERER_URL : undefined;
    let isAllowed = false;
    if (devUrl && targetUrl.startsWith(devUrl)) {
      isAllowed = true;
    } else if (targetUrl.startsWith('file://')) {
      try {
        const parsed = new URL(targetUrl);
        const navPath = resolve(decodeURIComponent(parsed.pathname));
        const normalizedRoot = rendererRoot.endsWith(sep) ? rendererRoot : rendererRoot + sep;
        isAllowed = navPath === rendererRoot || navPath.startsWith(normalizedRoot);
      } catch {
        isAllowed = false;
      }
    }
    if (!isAllowed) {
      event.preventDefault();
    }
  });

  let revealFallbackTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
    revealWindow();
  }, 1_500);
  const clearRevealTimer = (): void => {
    if (revealFallbackTimer !== null) {
      clearTimeout(revealFallbackTimer);
      revealFallbackTimer = null;
    }
  };
  const revealWindow = (): void => {
    clearRevealTimer();
    if (!win.isDestroyed()) {
      if (!win.isVisible()) win.show();
      win.focus();
    }
  };

  win.once('show', clearRevealTimer);
  win.once('closed', clearRevealTimer);
  win.once('ready-to-show', revealWindow);
  win.webContents.once('did-finish-load', revealWindow);

  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) {
    void win.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'));
  }

  return win;
}

if (gotLock) {
  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  void app.whenReady().then(() => {
    const smokeTrace = (step: string): void => {
      if (process.env.UT_SMOKE_TEST === '1') {
        process.stderr.write(`[smoke-trace] ${step}\n`);
      }
    };
    smokeTrace('whenReady');
    if (!app.isPackaged && process.platform === 'darwin') {
      const devIconPath = resolveAppIconPngPath();
      if (devIconPath) {
        try {
          app.dock?.setIcon(devIconPath);
        } catch {
          // Best-effort dev Dock icon
        }
      }
    }
    const userDataDir = app.getPath('userData');
    const documentsDir = app.getPath('documents');
    const backupsDir = join(userDataDir, 'backups');
    const selectorsDir = resolveBundledSelectorsDir();
    smokeTrace(`paths resolved selectorsDir=${selectorsDir}`);

    // 1. Storage & Security (strictly after app.whenReady!)
    const archiveFs = new ArchiveFs({ userDataDir, documentsDir });
    const ledger = new LedgerStore({
      dbPath: join(userDataDir, 'ledger.sqlite'),
      backupsDir
    });
    ledger.open();
    smokeTrace('ledger opened');

    const vault = new SecretVault(userDataDir);
    vault.initAfterAppReady();
    smokeTrace('vault ready');

    const backupCrypto = new BackupCrypto(archiveFs.getBackupsDir(), archiveFs);
    const redactor = new DiagnosticRedactor();

    // Register known sensitive values for diagnostic redaction
    const existingGeorgeId = vault.getGeorgeUserId();
    if (existingGeorgeId) redactor.registerSensitiveValue(existingGeorgeId, 'secret');
    for (const loc of ledger.listLocations()) {
      if (loc.cashierName) redactor.registerSensitiveValue(loc.cashierName, 'name');
    }

    // 2. Browser Supervisor & Ed25519 Signed Selector Manifest
    const selectorManifest = new SelectorManifestService({
      bundledManifestPath: join(selectorsDir, 'muntenia-v1.json'),
      bundledSignaturePath: join(selectorsDir, 'muntenia-v1.json.sig'),
      cachedRemoteDir: join(userDataDir, 'selectors-cache'),
      remoteEnabled: ledger.getSettings().remoteManifestEnabled,
      onLog: (level, msg) => redactor.record('selector-manifest', level, msg)
    });

    const browserSupervisor = new BrowserSessionSupervisor({
      userDataDir,
      onLog: (level, msg) => redactor.record('browser', level, msg),
      beforeActivateProcessWindow: async () => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        try {
          await mainWindow.webContents
            .executeJavaScript(
              '(() => { const el = document.activeElement; if (el && typeof el.blur === "function") el.blur(); })()',
              false
            )
            .catch(() => undefined);
          if (process.platform === 'darwin') {
            mainWindow.blur();
            await new Promise((r) => setTimeout(r, 80));
          }
        } catch {
          // Best-effort release of secureTextInput / focus before raising Chrome
        }
      }
    });

    // 3. Core Services & Adapters
    const pdfVerifier = new PdfVerifier({ ocrLangPath: resolveBundledOcrDir() });
    const batchImporter = new BatchImporter({ ledger, archiveFs, pdfVerifier });
    const reportsService = new ReportsService({ ledger });
    const portalAdapter = new MunteniaEUtilitatiAdapter({
      supervisor: browserSupervisor,
      manifestService: selectorManifest,
      cookieStore: {
        load: (id) => {
          const raw = vault.getPortalCookies(id);
          if (!raw) return null;
          try {
            const parsed: unknown = JSON.parse(raw);
            return Array.isArray(parsed) ? (parsed as PortalCookie[]) : null;
          } catch {
            return null;
          }
        },
        save: (id, cookies) => vault.setPortalCookies(id, JSON.stringify(cookies)),
        clear: (id) => vault.deletePortalCookies(id)
      }
    });
    const georgeAdapter = new BcrGeorgeAdapter({
      supervisor: browserSupervisor,
      manifestService: selectorManifest,
      onLog: (level, msg) => redactor.record('george', level, msg)
    });
    const manualAttachAdapter = new ManualAttachAdapter({
      archiveFs,
      pdfVerifier,
      portalAdapter,
      tempDir: join(userDataDir, 'tmp-manual')
    });
    const whatsappMessenger = new WhatsAppMessenger({
      supervisor: browserSupervisor,
      manifestService: selectorManifest,
      clipboardWrite: (text) => clipboard.writeText(text),
      openExternal: (url) => shell.openExternal(url),
      showItemInFolder: (filePath) => shell.showItemInFolder(filePath)
    });

    let externalBusyCheck: (() => void) | null = null;

    const orchestrator = new PaymentOrchestrator({
      ledger,
      vault,
      archiveFs,
      pdfVerifier,
      portalAdapter,
      georgeAdapter,
      manualAttachAdapter,
      whatsappMessenger,
      selectorManifest,
      redactor,
      assertExternalNotBusy: () => {
        externalBusyCheck?.();
      },
      powerSaveBlocker: {
        start: () => powerSaveBlocker.start('prevent-app-suspension'),
        stop: (id) => {
          if (powerSaveBlocker.isStarted(id)) {
            powerSaveBlocker.stop(id);
          }
        }
      },
      onBatchProgress: (progress) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send(IPC_CHANNELS.eventBatchProgress, progress);
        }
      }
    });

    // 4. Crash recovery: move any stranded INITIATING / AWAITING_BIOMETRIC_PAY rows
    // into UNKNOWN_PENDING_RECONCILE BEFORE running staging cleanup or showing UI.
    orchestrator.recoverStaleInFlightTransfers();

    const protectedIds = new Set<string>();
    for (const status of ATTENTION_STATUSES) {
      for (const tr of ledger.listTransfers({ status })) {
        protectedIds.add(tr.id);
      }
    }
    archiveFs.cleanupExpiredStaging(protectedIds);

    const proofRetention = new ProofRetentionService({
      ledger,
      archiveFs,
      portalAdapter,
      vault,
      onAudit: (level, msg) => redactor.record('retention', level, msg)
    });

    const portalHistoryImporter = new PortalHistoryImporter({
      ledger,
      archiveFs,
      portalAdapter,
      vault,
      onAudit: (level, msg) => redactor.record('import', level, msg)
    });

    try {
      archiveFs.cleanupProofCache();
      proofRetention.reorganizeLegacyArchivedProofs();
      proofRetention.cleanupExpiredLocalProofs();
    } catch {
      // Non-blocking startup retention cleanup
    }

    const assertConfinedLocalPath = (filePath: string): string => {
      const allowedExts = new Set([
        '.pdf',
        '.jpg',
        '.jpeg',
        '.png',
        '.bmp',
        '.tiff',
        '.tif',
        '.xlsx',
        '.xls',
        '.csv'
      ]);
      const resolvedTarget = existsSync(filePath) ? realpathSync(filePath) : resolve(filePath);
      const ext = extname(resolvedTarget).toLowerCase();
      if (!allowedExts.has(ext)) {
        throw new Error('Tipul fișierului nu este permis pentru acces direct.');
      }
      const allowedRoots = [archiveFs.getArchiveRoot(), userDataDir].map((r) => {
        const base = existsSync(r) ? realpathSync(r) : resolve(r);
        return base.endsWith(sep) ? base : base + sep;
      });
      const insideAllowed = allowedRoots.some((root) => resolvedTarget.startsWith(root));
      if (!insideAllowed) {
        throw new Error('Fișierul se află în afara folderului de dovezi al aplicației.');
      }
      return resolvedTarget;
    };

    // Create window & wire IPC handlers
    smokeTrace('before createMainWindow');
    mainWindow = createMainWindow();
    smokeTrace('after createMainWindow');

    const confirmActiveQuit = (win: BrowserWindow | null): boolean => {
      const choice = dialog.showMessageBoxSync(win ?? undefined!, {
        type: 'warning',
        buttons: ['Rămâi în aplicație', 'Închide oricum'],
        defaultId: 0,
        cancelId: 0,
        title: 'Plată în desfășurare',
        message: 'Există o plată în curs de desfășurare.',
        detail:
          'Dacă închideți aplicația acum, transferul ar putea rămâne neconfirmat și va necesita verificare în George. Recomandăm să așteptați finalizarea sau să folosiți „Oprește după plata curentă”.'
      });
      return choice === 1;
    };

    cleanupHandlers = registerIpcHandlers({
      ipcMain,
      getMainWindow: () => mainWindow,
      appVersion: app.getVersion(),
      ledger,
      vault,
      archiveFs,
      backupCrypto,
      browserSupervisor,
      selectorManifest,
      portalAdapter,
      georgeAdapter,
      manualAttachAdapter,
      whatsappMessenger,
      orchestrator,
      batchImporter,
      portalHistoryImporter,
      reportsService,
      proofRetention,
      redactor,
      onRegisterExternalBusyCheck: (fn) => {
        externalBusyCheck = fn;
      },
      osActions: {
        pickProofFile: async () => {
          const res = await dialog.showOpenDialog({
            title: 'Selectați dovada de plată (PDF sau imagine)',
            properties: ['openFile'],
            filters: [
              { name: 'Dovezi acceptate', extensions: ['pdf', 'jpeg', 'jpg', 'png', 'bmp', 'tiff'] }
            ]
          });
          return res.canceled ? null : res.filePaths[0] ?? null;
        },
        pickAdvanceDocumentFile: async () => {
          const res = await dialog.showOpenDialog({
            title: 'Selectați tabelul contabilității sau dovada avansului',
            properties: ['openFile'],
            filters: [
              {
                name: 'Tabele și dovezi acceptate',
                extensions: ['pdf', 'xlsx', 'xls', 'csv', 'jpeg', 'jpg', 'png']
              }
            ]
          });
          return res.canceled ? null : res.filePaths[0] ?? null;
        },
        pickMultipleProofFiles: async () => {
          const res = await dialog.showOpenDialog({
            title: 'Selectați una sau mai multe dovezi de plată (PDF sau imagini)',
            properties: ['openFile', 'multiSelections'],
            filters: [
              {
                name: 'Dovezi acceptate',
                extensions: ['pdf', 'jpeg', 'jpg', 'png', 'bmp', 'tiff', 'tif']
              }
            ]
          });
          return res.canceled ? [] : res.filePaths;
        },
        pickStatementCsvFile: async () => {
          const res = await dialog.showOpenDialog({
            title: 'Selectați extrasul bancar în format CSV',
            properties: ['openFile'],
            filters: [{ name: 'Extras bancar CSV', extensions: ['csv', 'txt'] }]
          });
          return res.canceled ? null : res.filePaths[0] ?? null;
        },
        pickReportCsvSavePath: async (defaultFileName: string) => {
          const res = await dialog.showSaveDialog({
            title: 'Salvați raportul comunităților (CSV)',
            defaultPath: defaultFileName,
            filters: [{ name: 'Raport CSV', extensions: ['csv'] }]
          });
          return res.canceled ? null : res.filePath ?? null;
        },
        pickBackupSavePath: async () => {
          const stamp = new Date().toISOString().slice(0, 10);
          const res = await dialog.showSaveDialog({
            title: 'Salvați backup-ul criptat',
            defaultPath: `MunPay-${stamp}.muntenia-backup`,
            filters: [{ name: 'Backup MunPay', extensions: ['muntenia-backup'] }]
          });
          return res.canceled ? null : res.filePath ?? null;
        },
        pickBackupOpenPath: async () => {
          const res = await dialog.showOpenDialog({
            title: 'Selectați fișierul de backup criptat',
            properties: ['openFile'],
            filters: [{ name: 'Backup MunPay', extensions: ['muntenia-backup'] }]
          });
          return res.canceled ? null : res.filePaths[0] ?? null;
        },
        openPdf: async (filePath) => {
          const resolvedTarget = assertConfinedLocalPath(filePath);
          const err = await shell.openPath(resolvedTarget);
          if (err) throw new Error(`Nu am putut deschide fișierul: ${err}`);
        },
        revealFile: async (filePath) => {
          const resolvedTarget = assertConfinedLocalPath(filePath);
          shell.showItemInFolder(resolvedTarget);
        },
        openProofFolder: async () => {
          const dir = archiveFs.getArchiveRoot();
          mkdirSync(dir, { recursive: true });
          const err = await shell.openPath(dir);
          if (err) throw new Error(`Nu am putut deschide folderul: ${err}`);
        },
        openExternal: async (url) => {
          await shell.openExternal(url);
        },
        writeClipboardText: (text) => {
          clipboard.writeText(text);
        }
      },
      onCloseGuardResponse: (allowClose) => {
        if (allowClose) {
          allowImmediateQuit = true;
          app.quit();
        }
      }
    });

    // Guard window close during active bank transfer
    mainWindow.on('close', (event) => {
      if (!allowImmediateQuit && orchestrator.isRunning()) {
        event.preventDefault();
        if (confirmActiveQuit(mainWindow)) {
          allowImmediateQuit = true;
          app.quit();
        }
      }
    });

    // Optional smoke-test screenshot & runtime self-check hook (strictly gated by UT_SMOKE_TEST=1)
    const smokeShotPath = parseSmokeScreenshotArg();
    if (smokeShotPath && mainWindow) {
      const targetWin = mainWindow;
      const demoShotPath = process.env.UT_SMOKE_DEMO_SCREENSHOT || '';
      const reportPath = process.env.UT_SMOKE_REPORT_PATH || '';
      targetWin.webContents.once('did-finish-load', () => {
        setTimeout(() => {
          void (async () => {
            const checks: Record<string, unknown> = {
              platform: process.platform,
              arch: process.arch,
              isPackaged: app.isPackaged,
              electronVersion: process.versions.electron,
              nodeVersion: process.versions.node,
              chromeVersion: process.versions.chrome,
              vaultAvailable: vault.isAvailable(),
              vaultNeedsReauth: vault.needsReauth(),
              manifestInfo: selectorManifest.getSourceInfo(),
              selectorsDir,
              ledgerOpen: true
            };
            try {
              checks.hasWindowApi = await targetWin.webContents.executeJavaScript(
                'typeof window.api === "object" && typeof window.api.getDashboardSnapshot === "function"'
              );
              const snapshot = await targetWin.webContents.executeJavaScript(
                'window.api.getDashboardSnapshot()'
              );
              checks.dashboardSnapshotOk = Boolean(snapshot && Array.isArray(snapshot.invoices));
              checks.unpdfLoaded = typeof (await import('unpdf')).extractText === 'function';
              checks.playwrightLoaded = typeof (await import('playwright-core')).chromium?.launchPersistentContext === 'function';

              const smokeOcrPos = process.env.UT_SMOKE_OCR_PDF_PATH || '';
              const smokeOcrNeg = process.env.UT_SMOKE_OCR_NEGATIVE_PDF_PATH || '';
              const smokeOcrExpectRaw = process.env.UT_SMOKE_OCR_EXPECT_JSON || '';
              if (smokeOcrPos && smokeOcrExpectRaw) {
                const ocrDir = resolveBundledOcrDir() ?? '';
                const expected = JSON.parse(smokeOcrExpectRaw);
                const posRes = await pdfVerifier.verifyOfficialBankPdfStrict(smokeOcrPos, {
                  modalDomVerified: true,
                  expected
                });
                checks.ocrDirExists = Boolean(ocrDir && existsSync(ocrDir));
                checks.ocrPositive = {
                  valid: posRes.valid,
                  outcome: posRes.outcome,
                  reasonCode: posRes.reasonCode,
                  verificationSource: posRes.verificationSource,
                  ocrConfidence: posRes.ocrConfidence,
                  ocrDurationMs: posRes.ocrDurationMs,
                  matchesStatus: posRes.matchesStatus,
                  matchesAmount: posRes.matchesAmount,
                  matchesSourceIban: posRes.matchesSourceIban,
                  matchesDestinationIban: posRes.matchesDestinationIban,
                  matchesIbanRoles: posRes.matchesIbanRoles,
                  matchesBeneficiaryName: posRes.matchesBeneficiaryName,
                  matchesSourceHolder: posRes.matchesSourceHolder,
                  matchesInvoiceNumber: posRes.matchesInvoiceNumber,
                  matchesReference: posRes.matchesReference,
                  matchesLocationCode: posRes.matchesLocationCode,
                  matchesBankPrintedReference: posRes.matchesBankPrintedReference,
                  matchesOrderId: posRes.matchesOrderId,
                  matchesSettlementDate: posRes.matchesSettlementDate,
                  missingEssentialFields: posRes.missingEssentialFields
                };
                if (smokeOcrNeg) {
                  const negRes = await pdfVerifier.verifyOfficialBankPdfStrict(smokeOcrNeg, {
                    modalDomVerified: true,
                    expected
                  });
                  checks.ocrNegative = {
                    valid: negRes.valid,
                    outcome: negRes.outcome,
                    reasonCode: negRes.reasonCode,
                    verificationSource: negRes.verificationSource,
                    ocrConfidence: negRes.ocrConfidence,
                    ocrDurationMs: negRes.ocrDurationMs,
                    matchesInvoiceNumber: negRes.matchesInvoiceNumber
                  };
                }
              }

              const image = await targetWin.webContents.capturePage();
              mkdirSync(dirname(smokeShotPath), { recursive: true });
              writeFileSync(smokeShotPath, image.toPNG());

              if (demoShotPath) {
                const clicked = await targetWin.webContents.executeJavaScript(`(() => {
                  const btns = Array.from(document.querySelectorAll('button'));
                  const demoBtn = btns.find(b => /demonstrativ|demo/i.test(b.textContent || ''));
                  if (demoBtn) { demoBtn.click(); return demoBtn.textContent; }
                  return null;
                })()`);
                checks.demoButtonClicked = clicked;
                await new Promise((r) => setTimeout(r, 900));
                const demoImg = await targetWin.webContents.capturePage();
                mkdirSync(dirname(demoShotPath), { recursive: true });
                writeFileSync(demoShotPath, demoImg.toPNG());
              }
            } catch (err) {
              checks.error = err instanceof Error ? err.message : String(err);
            } finally {
              if (reportPath) {
                mkdirSync(dirname(reportPath), { recursive: true });
                writeFileSync(reportPath, JSON.stringify(checks, null, 2));
              }
              allowImmediateQuit = true;
              app.quit();
            }
          })();
        }, 1200);
      });
    }

    // Graceful cleanup of spawned browser children + SQLite WAL close
    const performShutdownCleanup = async (): Promise<void> => {
      if (isCleaningUp) return;
      isCleaningUp = true;
      try {
        // Ensure any forced-quit in-flight bank transfer becomes UNKNOWN_PENDING_RECONCILE
        orchestrator.recoverStaleInFlightTransfers();
        cleanupHandlers?.();
        cleanupHandlers = null;
        await pdfVerifier.dispose?.();
        await browserSupervisor.closeAll();
        try {
          archiveFs.cleanupProofCache(0);
        } catch {
          // Non-blocking shutdown proof cache cleanup
        }
      } catch (err) {
        redactor.record('shutdown', 'warn', err instanceof Error ? err.message : String(err));
      } finally {
        try {
          ledger.close();
        } catch {
          // Ignore double-close errors
        }
      }
    };

    app.on('before-quit', (event) => {
      if (!allowImmediateQuit && orchestrator.isRunning()) {
        event.preventDefault();
        if (confirmActiveQuit(mainWindow)) {
          allowImmediateQuit = true;
          void performShutdownCleanup().finally(() => app.exit(0));
        }
        return;
      }
      if (!isCleaningUp) {
        event.preventDefault();
        allowImmediateQuit = true;
        void performShutdownCleanup().finally(() => app.exit(0));
      }
    });

    process.once('SIGINT', () => {
      allowImmediateQuit = true;
      void performShutdownCleanup().finally(() => app.exit(0));
    });
    process.once('SIGTERM', () => {
      allowImmediateQuit = true;
      void performShutdownCleanup().finally(() => app.exit(0));
    });

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        mainWindow = createMainWindow();
      } else if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
      }
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin' || allowImmediateQuit) {
      app.quit();
    }
  });
}
