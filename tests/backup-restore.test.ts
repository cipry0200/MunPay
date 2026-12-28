import { createCipheriv, createHash, randomBytes, scryptSync } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Optional FS fault injector used ONLY inside Scenario 12 (ENOSPC rollback tests).
// Defaults to null -> pure passthrough to native macOS filesystem in all other tests.
interface FsFaultHooks {
  onWriteFileSync?: (path: string) => void;
  onCopyFileSync?: (src: string, dest: string) => void;
  onRenameSync?: (src: string, dest: string) => void;
}
const fsFaultHooks: FsFaultHooks = {};

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    writeFileSync: ((...args: Parameters<typeof actual.writeFileSync>) => {
      if (fsFaultHooks.onWriteFileSync && typeof args[0] === 'string') {
        fsFaultHooks.onWriteFileSync(args[0]);
      }
      return actual.writeFileSync(...args);
    }) as typeof actual.writeFileSync,
    copyFileSync: ((...args: Parameters<typeof actual.copyFileSync>) => {
      if (
        fsFaultHooks.onCopyFileSync &&
        typeof args[0] === 'string' &&
        typeof args[1] === 'string'
      ) {
        fsFaultHooks.onCopyFileSync(args[0], args[1]);
      }
      return actual.copyFileSync(...args);
    }) as typeof actual.copyFileSync,
    renameSync: ((...args: Parameters<typeof actual.renameSync>) => {
      if (
        fsFaultHooks.onRenameSync &&
        typeof args[0] === 'string' &&
        typeof args[1] === 'string'
      ) {
        fsFaultHooks.onRenameSync(args[0], args[1]);
      }
      return actual.renameSync(...args);
    }) as typeof actual.renameSync
  };
});

import {
  MUNTENIA_CONFERENCE_BENEFICIARY,
  MUNTENIA_CONFERENCE_IBAN
} from '../src/shared/iban';
import { IPC_CHANNELS } from '../src/shared/ipc-contracts';
import type { SelectorManifest } from '../src/shared/selector-schema';
import type {
  AppSettings,
  BackupImportSummary,
  BatchRunProgress,
  BrowserDiscoveryResult,
  ChurchLocation,
  DiagnosticReport,
  InvoiceRecord,
  ManualAttachCommitResult,
  ManualPdfInspection,
  PaymentTransfer,
  PortalAccount,
  PreparedPaymentPreview,
  SourceAccountInfo,
  WhatsAppSessionStatus
} from '../src/shared/types';
import {
  DiagnosticRedactor,
  PaymentOrchestrator,
  PdfVerifier
} from '../src/main/core';
import { registerIpcHandlers, type IpcHandlerDeps } from '../src/main/ipc/handlers';
import type {
  BackupPayload,
  BackupPayloadV1,
  BackupPayloadV2,
  IBcrGeorgeAdapter,
  IManualAttachAdapter,
  IPortalAdapter,
  ISelectorManifestService,
  IWhatsAppMessenger
} from '../src/main/interfaces';
import {
  ArchiveFs,
  BackupCrypto,
  isSafePortableRelPath,
  LedgerStore,
  normalizePortableRelPath,
  SecretVault,
  type SafeStorageBackend
} from '../src/main/storage';

// ---------------------------------------------------------------------------
// Synthetic constants — ZERO real accounts, data, keys, IBANs, or paths
// ---------------------------------------------------------------------------

const SYNTH_PASSPHRASE = 'Synth-Backup-Passphrase-2026!';
const SYNTH_WRONG_PASS = 'Wrong-Backup-Passphrase-9999!';
const SYNTH_SOURCE_IBAN = 'RO49AAAA1B31007593840000';
const SYNTH_GEORGE_USER = '77001122';
const SYNTH_PORTAL_PASS = 'SynthPortalSecret!42';
const SYNTH_COOKIE_MARKER = 'SYNTH_SESSION_COOKIE_ABC123XYZ';
const SYNTH_PRIVATE_KEY_MARKER = 'SYNTH_PRIVATE_KEY_DO_NOT_EXPORT';
const SYNTH_BROWSER_PATH = '/opt/synth-browser/chrome-synthetic';
const SYNTH_PHONE = '+40700000101';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'um-backup-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  fsFaultHooks.onWriteFileSync = undefined;
  fsFaultHooks.onCopyFileSync = undefined;
  fsFaultHooks.onRenameSync = undefined;
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeEnospcError(detail = 'simulated disk full'): NodeJS.ErrnoException {
  const err = new Error(`ENOSPC: no space left on device, ${detail}`) as NodeJS.ErrnoException;
  err.code = 'ENOSPC';
  return err;
}

function makeSafeMockVault(userDataDir: string): SecretVault {
  const backend: SafeStorageBackend = {
    isReady: () => true,
    isEncryptionAvailable: () => true,
    encryptString: (plain) =>
      Buffer.from(`SYNTH:${Buffer.from(plain, 'utf8').toString('base64')}`),
    decryptString: (buf) => {
      const s = buf.toString('utf8');
      if (!s.startsWith('SYNTH:')) throw new Error('Corrupt synthetic vault');
      return Buffer.from(s.slice(6), 'base64').toString('utf8');
    }
  };
  const vault = new SecretVault(userDataDir, backend);
  vault.initAfterAppReady();
  return vault;
}

function makeFakeManifestService(): ISelectorManifestService {
  const manifest = JSON.parse(
    readFileSync(join(process.cwd(), 'selectors/muntenia-v1.json'), 'utf8')
  ) as SelectorManifest;
  return {
    getManifest: () => manifest,
    getSourceInfo: () => ({ version: manifest.manifestVersion, source: 'bundled' }),
    refreshFromRemote: async () => ({ updated: false, version: manifest.manifestVersion }),
    verifyRawManifest: () => manifest
  };
}

function makeValidPdfBuffer(tag: string, sizePad = 2048): Buffer {
  return Buffer.concat([
    Buffer.from(`%PDF-1.6\n% Synthetic test proof: ${tag}\n`),
    Buffer.alloc(sizePad, 0x20),
    Buffer.from('\n%%EOF\n')
  ]);
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function listFilesRecursive(root: string): string[] {
  if (!existsSync(root)) return [];
  const results: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        results.push(relative(root, full).split(sep).join('/'));
      }
    }
  };
  walk(root);
  return results.sort();
}

function snapshotDoveziHashes(archiveRoot: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rel of listFilesRecursive(archiveRoot)) {
    out[rel] = sha256Hex(readFileSync(join(archiveRoot, rel)));
  }
  return out;
}

function encryptRawEnvelope(
  magic: string,
  payload: unknown,
  passphrase: string,
  targetPath: string
): void {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = scryptSync(passphrase, salt, 32, { N: 16384, r: 8, p: 1 });
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  writeFileSync(
    targetPath,
    JSON.stringify({
      magic,
      kdf: 'scrypt',
      saltB64: salt.toString('base64'),
      ivB64: iv.toString('base64'),
      tagB64: tag.toString('base64'),
      ciphertextB64: ciphertext.toString('base64')
    }),
    'utf8'
  );
}

interface DeviceEnv {
  rootDir: string;
  userDataDir: string;
  documentsDir: string;
  dbPath: string;
  backupsDir: string;
  ledger: LedgerStore;
  vault: SecretVault;
  archiveFs: ArchiveFs;
  backupCrypto: BackupCrypto;
  close(): void;
}

function createDeviceEnv(label = 'dev'): DeviceEnv {
  const rootDir = makeTempDir(`um-${label}-`);
  const userDataDir = join(rootDir, 'userData');
  const documentsDir = join(rootDir, 'Documents');
  const dbPath = join(userDataDir, 'ledger.sqlite');
  const archiveFs = new ArchiveFs({ userDataDir, documentsDir });
  const backupsDir = archiveFs.getBackupsDir();
  const ledger = new LedgerStore({ dbPath, backupsDir });
  ledger.open();
  const vault = makeSafeMockVault(userDataDir);
  // Construct BackupCrypto with backupsDir (and archiveFs when supported)
  const backupCrypto = new (BackupCrypto as unknown as new (
    dir: string,
    fs?: ArchiveFs
  ) => BackupCrypto)(backupsDir, archiveFs);

  return {
    rootDir,
    userDataDir,
    documentsDir,
    dbPath,
    backupsDir,
    ledger,
    vault,
    archiveFs,
    backupCrypto,
    close: () => ledger.close()
  };
}

function seedBaseAccountAndLocation(env: DeviceEnv, opts?: { accountId?: string; locId?: string }) {
  const accountId = opts?.accountId ?? 'acct_synth_1';
  const locId = opts?.locId ?? 'loc_101';

  env.ledger.upsertPortalAccount({
    id: accountId,
    label: 'Cont Sintetic Test',
    email: 'synth@example.invalid',
    kind: 'biserici',
    lastSyncAt: '2026-12-10T09:00:00.000Z',
    lastAnafSyncAt: '2026-12-10T08:55:00.000Z'
  });
  env.vault.setPortalPassword(accountId, SYNTH_PORTAL_PASS);
  env.vault.setGeorgeUserId(SYNTH_GEORGE_USER);

  env.ledger.updateSettings({
    defaultSourceIban: SYNTH_SOURCE_IBAN,
    defaultSourceLabel: 'Cont Sintetic RON',
    allowedConferenceIbans: [MUNTENIA_CONFERENCE_IBAN],
    amountWarningBani: '100000',
    amountHardBlockBani: '2000000',
    whatsappMode: 'wa_me_manual',
    customBrowserPath: SYNTH_BROWSER_PATH,
    hasCompletedOnboarding: true
  });

  env.ledger.upsertLocationFromSync({
    portalAccountId: accountId,
    consumptionId: locId,
    name: 'Biserica Sintetica Alfa',
    iban: MUNTENIA_CONFERENCE_IBAN,
    payEnabled: true,
    payOpEnabled: false,
    dashboardBalanceBani: '-42000',
    computedBalanceBani: '-42000',
    balanceReconciled: true,
    lastSyncAt: '2026-12-10T09:00:00.000Z',
    rule: 'BANK_TRANSFER'
  });
  env.ledger.updateLocationConfig(accountId, locId, {
    rule: 'BANK_TRANSFER',
    cashierName: 'Casier Sintetic',
    cashierPhoneE164: SYNTH_PHONE,
    formality: 'dumneavoastra',
    sendReimbursementTemplate: false
  });

  return { accountId, locId };
}

function makeInvoice(
  over: Partial<InvoiceRecord> & Pick<InvoiceRecord, 'portalAccountId' | 'consumptionId' | 'invoiceId' | 'invoiceNumber'>
): InvoiceRecord {
  const amount = over.remainingBani ?? over.sumaBani ?? '42000';
  return {
    id: `${over.portalAccountId}:${over.consumptionId}:${over.invoiceId}`,
    locationName: 'Biserica Sintetica Alfa',
    providerName: 'FURNIZOR SINTETIC SRL',
    cif: 'RO11223344',
    referintaConferinta: '8801',
    issueDate: '2026-12-10',
    dueDate: '2026-12-28',
    sumaBani: amount,
    paidAmountBani: '0',
    remainingBani: amount,
    currencyId: 'RON',
    paidFlag: false,
    paymentStatus: 0,
    isPaid: false,
    documentsBlobId: null,
    hasAttachment: false,
    opNumber: null,
    opDate: null,
    classification: 'PAYABLE',
    blockingReason: null,
    sharedSiblingLocations: [],
    offsettingPairInvoiceIds: [],
    destinationIban: MUNTENIA_CONFERENCE_IBAN,
    payEnabled: true,
    activeTransferId: null,
    activeTransferStatus: null,
    updatedAt: '2026-12-10T10:00:00.000Z',
    ...over
  };
}

function writeArchivedPdfForTransfer(
  env: DeviceEnv,
  input: {
    tag: string;
    issueDate: string;
    locationName: string;
    providerName: string;
    invoiceNumber: string;
    bankOrderId: string;
  }
) {
  const srcPdf = join(env.rootDir, `src-${input.tag}.pdf`);
  const bytes = makeValidPdfBuffer(input.tag);
  writeFileSync(srcPdf, bytes);
  return env.archiveFs.archiveProofPdf({
    sourceFilePath: srcPdf,
    issueDate: input.issueDate,
    locationName: input.locationName,
    providerName: input.providerName,
    invoiceNumber: input.invoiceNumber,
    bankOrderId: input.bankOrderId
  });
}

function createOrchestratorWithMocks(env: DeviceEnv) {
  const georgeAdapter: IBcrGeorgeAdapter = {
    discoverSourceAccounts: vi.fn(async () => []),
    openBankSession: vi.fn(async () => {}),
    closeBankSession: vi.fn(async () => {}),
    executeSingleTransfer: vi.fn(async () => {
      throw new Error('georgeAdapter.executeSingleTransfer MUST NOT be called in backup/D05 tests');
    }),
    captureOrderPdf: vi.fn(async () => {
      throw new Error('georgeAdapter.captureOrderPdf MUST NOT be called in backup/D05 tests');
    }),
    reconcileOrder: vi.fn(async () => ({
      outcome: 'still_unknown' as const,
      messageRo: 'still unknown'
    }))
  };

  const portalAdapter: IPortalAdapter = {
    syncAll: vi.fn(async () => ({
      portalAccountId: 'acct_synth_1',
      anafSyncAt: '2026-12-25 10:00:00',
      dashboardTotalBani: '0',
      locations: [],
      invoices: []
    })),
    getInvoiceLines: vi.fn(async () => []),
    uploadPaymentProof: vi.fn(async () => ({
      verified: true,
      portalBlobId: 'blob_synth_recovered_1',
      verifiedAt: '2026-12-25T12:00:00.000Z',
      siblingUpdatedIds: [],
      dashboardDeltaMatched: true
    })),
    verifyInvoicePaidWithProof: vi.fn(async () => ({
      isPaid: false,
      documentsBlobId: null,
      found: true
    }))
  };

  const manualAttachAdapter: IManualAttachAdapter = {
    inspectPdfOrImage: vi.fn(async (_inv, filePath) => ({
      sourcePath: filePath,
      sizeBytes: statSync(filePath).size,
      mimeType: 'application/pdf',
      isImage: false,
      wasDownscaled: false,
      downscaledPath: null,
      hasTextLayer: true,
      extractedTextSample: 'SYNTHETIC PROOF TEXT',
      matchesAmount: true,
      matchesInvoiceNumber: true,
      matchesIban: true,
      detectedAmountHint: null,
      contradictions: [],
      previewDataUrl: null,
      requiresVisualConfirmation: false
    })),
    copyAndPrepareProof: vi.fn((inv, filePath) => {
      const archived = env.archiveFs.archiveProofPdf({
        sourceFilePath: filePath,
        issueDate: inv.issueDate,
        locationName: inv.locationName,
        providerName: inv.providerName,
        invoiceNumber: inv.invoiceNumber
      });
      return { ...archived, wasDownscaled: false };
    })
  };

  const whatsappMessenger: IWhatsAppMessenger = {
    checkWebSession: vi.fn(async () => ({
      mode: 'wa_me_manual' as const,
      state: 'idle' as const,
      messageRo: 'idle'
    })),
    buildWaMeUrl: vi.fn(() => 'https://wa.me/40700000101'),
    sendProof: vi.fn(async () => ({
      kind: 'wa_me_opened' as const,
      waMeUrl: 'https://wa.me/40700000101',
      messageText: 'synth'
    }))
  };

  const pdfVerifier = new PdfVerifier({
    ocrEngine: null,
    extractTextFn: async () =>
      [
        MUNTENIA_CONFERENCE_BENEFICIARY,
        '-420,00 RON',
        'Titular: ION TEST',
        `Cod IBAN ${SYNTH_SOURCE_IBAN}`,
        `Partener: ${MUNTENIA_CONFERENCE_BENEFICIARY}`,
        `Cod IBAN ${MUNTENIA_CONFERENCE_IBAN}`,
        'Detaliile platii: FURNIZOR/8801/SYN-14001',
        'Data decontarii: 14.12.2026',
        'Tranzactia a fost inregistrata.'
      ].join('\n')
  });

  const redactor = new DiagnosticRedactor();
  const orchestrator = new PaymentOrchestrator({
    ledger: env.ledger,
    vault: env.vault,
    archiveFs: env.archiveFs,
    pdfVerifier,
    portalAdapter,
    georgeAdapter,
    manualAttachAdapter,
    whatsappMessenger,
    selectorManifest: makeFakeManifestService(),
    redactor
  });

  return {
    orchestrator,
    georgeAdapter,
    portalAdapter,
    manualAttachAdapter,
    whatsappMessenger
  };
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createIpcConcurrencyHarness() {
  const handlers = new Map<string, (event: unknown, arg?: unknown) => Promise<unknown>>();
  let orchestratorRunning = false;
  let registeredExternalBusyCheck: (() => void) | null = null;

  const settings: AppSettings = {
    defaultSourceIban: SYNTH_SOURCE_IBAN,
    defaultSourceLabel: 'Cont sintetic',
    allowedConferenceIbans: [MUNTENIA_CONFERENCE_IBAN],
    amountWarningBani: '50000',
    amountHardBlockBani: '1500000',
    whatsappMode: 'wa_me_manual',
    whatsappAutoSendTosAccepted: false,
    customBrowserPath: '',
    remoteManifestEnabled: true,
    remoteManifestUrl: '',
    proofTemplateTu: 'Salut {{casier}}',
    proofTemplatePolite: 'Buna ziua {{casier}}',
    reimbursementTemplateTu: 'Salut {{casier}}',
    reimbursementTemplatePolite: 'Buna ziua {{casier}}',
    hasStoredGeorgeUserId: true,
    hasCompletedOnboarding: true,
    manifestVersion: '1.0.0-test',
    manifestGeorgeReady: true,
    postRestoreSyncRequired: false,
    postRestoreSyncReasonRo: null
  };

  const account: PortalAccount = {
    id: 'acct_synth_1',
    label: 'Cont Sintetic',
    email: 'synth@example.invalid',
    kind: 'biserici',
    hasStoredPassword: true,
    lastSyncAt: null,
    lastAnafSyncAt: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z'
  };

  const location: ChurchLocation = {
    portalAccountId: 'acct_synth_1',
    consumptionId: 'loc_101',
    name: 'Biserica Sintetica Alfa',
    iban: MUNTENIA_CONFERENCE_IBAN,
    payEnabled: true,
    payOpEnabled: false,
    rule: 'BANK_TRANSFER',
    cashierName: 'Casier Test',
    cashierPhoneE164: SYNTH_PHONE,
    formality: 'tu',
    sendReimbursementTemplate: false,
    dashboardBalanceBani: '42000',
    computedBalanceBani: '42000',
    balanceReconciled: true,
    lastSyncAt: null,
    updatedAt: '2026-12-01T00:00:00.000Z'
  };

  const invoice = makeInvoice({
    portalAccountId: 'acct_synth_1',
    consumptionId: 'loc_101',
    invoiceId: 'inv_101',
    invoiceNumber: 'SYN-0101'
  });

  const transfer: PaymentTransfer = {
    id: 'tr_synth_1',
    batchId: null,
    portalAccountId: 'acct_synth_1',
    consumptionId: 'loc_101',
    invoiceId: 'inv_101',
    invoiceNumber: 'SYN-0101',
    locationName: 'Biserica Sintetica Alfa',
    providerName: 'FURNIZOR SINTETIC SRL',
    issueDate: '2026-12-10',
    amountBani: '42000',
    currency: 'RON',
    sourceIban: SYNTH_SOURCE_IBAN,
    destinationIban: MUNTENIA_CONFERENCE_IBAN,
    beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
    paymentReference: 'FURNIZOR/8801/SYN-0101',
    referenceCompacted: false,
    status: 'PORTAL_UPLOADED',
    bankOrderId: 'DR_SYNTH_001',
    balanceBeforeBani: null,
    balanceAfterBani: null,
    preSubmitOrderIds: [],
    proofSource: 'george_cdp',
    proofVerificationMethod: 'official_modal_dom_verified',
    stagingPdfPath: null,
    archivedPdfPath: null,
    pdfSha256: null,
    pdfSizeBytes: null,
    portalBlobId: 'blob_1',
    portalVerifiedAt: '2026-12-10T10:00:00.000Z',
    whatsappMode: null,
    whatsappAckAt: null,
    bankConfirmedAt: '2026-12-10T10:00:00.000Z',
    submittedAt: '2026-12-10T10:00:00.000Z',
    pushExpiresAt: null,
    lastErrorCode: null,
    lastErrorMessageRo: null,
    lastErrorTechnical: null,
    createdAt: '2026-12-10T10:00:00.000Z',
    updatedAt: '2026-12-10T10:00:00.000Z'
  };

  const browserStatus: BrowserDiscoveryResult = {
    found: true,
    browser: 'chrome',
    executablePath: '/usr/bin/fake-chrome',
    channel: 'chrome',
    checkedPaths: []
  };

  const diagReport: DiagnosticReport = {
    generatedAt: '2026-12-25T10:00:00.000Z',
    appVersion: '0.1.2-test',
    platform: 'darwin',
    arch: 'arm64',
    electronVersion: '37.2.0',
    nodeVersion: process.version,
    browserStatus,
    manifestVersion: '1.0.0-test',
    manifestSource: 'bundled',
    attentionCount: 0,
    recentEvents: [],
    redactedText: 'redacted'
  };

  const batchResult: BatchRunProgress = {
    batchId: 'batch_synth',
    phase: 'completed',
    activeIndex: 0,
    totalCount: 1,
    stopAfterCurrentRequested: false,
    items: [],
    headlineRo: 'Finalizat',
    detailRo: 'Finalizat',
    updatedAt: '2026-12-25T10:00:00.000Z'
  };

  const previewSummary = {
    formatVersion: 2 as const,
    exportedAt: '2026-12-25T10:00:00.000Z',
    schemaVersion: 2,
    sourcePlatform: 'macos' as const,
    locationsCount: 1,
    transfersCount: 1,
    documentsCount: 1,
    documentsValidCount: 1,
    documentsCorruptedCount: 0,
    documentsMissingRefCount: 0,
    transfersToInsert: 1,
    transfersToUpdate: 0,
    transfersProtectedLocal: 0,
    conflicts: [],
    isOlderThanLocalHistory: false,
    isFreshDevice: false,
    requiresPostRestoreSync: true,
    warnings: []
  };

  const importSummary: BackupImportSummary = {
    imported: true,
    safetySnapshotPath: '/tmp/synth/pre-restore.sqlite',
    locationsMerged: 1,
    transfersInserted: 1,
    transfersUpdated: 0,
    transfersProtectedKept: 0,
    warnings: [],
    formatVersion: 2,
    documentsRestored: 1,
    documentsAlreadyPresent: 0,
    documentsMissing: 0,
    documentsCorrupted: 0,
    conflicts: [],
    requiresPostRestoreSync: true,
    postRestoreSyncReasonRo: 'Sincronizați portalul după restaurare.'
  };

  const backupCrypto = {
    encryptToFile: vi.fn(),
    decryptFromFile: vi.fn(),
    exportEncrypted: vi.fn(() => ({
      exported: true,
      filePath: '/tmp/synth/out.muntenia-backup',
      recordCount: 1,
      locationCount: 1,
      formatVersion: 2 as const,
      mode: 'full' as const,
      documentsIncluded: 1,
      documentsMissing: 0,
      documentsCorrupted: 0,
      warnings: []
    })),
    previewImport: vi.fn(() => previewSummary),
    importEncryptedMerge: vi.fn(() => importSummary)
  };

  const portalAdapter = {
    syncAll: vi.fn(async () => ({
      portalAccountId: 'acct_synth_1',
      anafSyncAt: '2026-12-25 10:00:00',
      dashboardTotalBani: '0',
      locations: [],
      invoices: []
    })),
    getInvoiceLines: vi.fn(async () => []),
    uploadPaymentProof: vi.fn(),
    verifyInvoicePaidWithProof: vi.fn()
  };

  const orchestrator = {
    isRunning: vi.fn(() => orchestratorRunning),
    getActiveBatch: vi.fn(() => null),
    requestStopAfterCurrent: vi.fn(),
    prepareBatch: vi.fn((): PreparedPaymentPreview[] => []),
    startBatch: vi.fn(async () => batchResult),
    autoReconcileTransfer: vi.fn(async () => transfer),
    manualResolveReconcile: vi.fn(async () => transfer),
    retryPdfCapture: vi.fn(async () => transfer),
    retryPortalUpload: vi.fn(async () => transfer),
    recoverMissingArchivedPdf: vi.fn(async () => transfer),
    commitManualAttach: vi.fn(
      async (): Promise<ManualAttachCommitResult> => ({
        transfer,
        portalUploaded: true,
        whatsappReady: false,
        whatsappMode: 'wa_me_manual',
        waMeUrl: null,
        whatsappMessageText: null
      })
    ),
    portalAlreadyPaidCashierOnly: vi.fn(),
    sendWhatsAppForTransfer: vi.fn(async () => transfer),
    markCashierNotified: vi.fn(() => transfer)
  };

  const osActions = {
    pickProofFile: vi.fn(async () => '/tmp/synth/proof.pdf'),
    pickBackupSavePath: vi.fn(async () => '/tmp/synth/save.muntenia-backup'),
    pickBackupOpenPath: vi.fn(async () => '/tmp/synth/open.muntenia-backup'),
    openPdf: vi.fn(async () => {}),
    revealFile: vi.fn(async () => {}),
    openExternal: vi.fn(async () => {}),
    writeClipboardText: vi.fn()
  };

  const deps: IpcHandlerDeps = {
    ipcMain: {
      handle: (channel, listener) => {
        handlers.set(channel, listener as (event: unknown, arg?: unknown) => Promise<unknown>);
      },
      removeHandler: (channel) => {
        handlers.delete(channel);
      }
    },
    getMainWindow: () => null,
    appVersion: '0.1.2-test',
    ledger: {
      open: vi.fn(),
      close: vi.fn(),
      createWalSnapshot: vi.fn(),
      listPortalAccounts: vi.fn(() => [account]),
      getPortalAccount: vi.fn(() => account),
      upsertPortalAccount: vi.fn(() => account),
      deletePortalAccount: vi.fn(),
      listLocations: vi.fn(() => [location]),
      getLocation: vi.fn(() => location),
      upsertLocationFromSync: vi.fn(() => location),
      updateLocationConfig: vi.fn(() => location),
      replaceInvoicesForAccount: vi.fn(),
      listInvoices: vi.fn(() => [invoice]),
      getInvoiceByRecordId: vi.fn(() => invoice),
      createTransfer: vi.fn(() => transfer),
      getTransfer: vi.fn(() => transfer),
      getActiveTransferForInvoice: vi.fn(() => null),
      listTransfers: vi.fn(() => [transfer]),
      listAttentionItems: vi.fn(() => []),
      transitionTransfer: vi.fn(() => transfer),
      getSettings: vi.fn(() => settings),
      updateSettings: vi.fn((patch) => Object.assign(settings, patch)),
      exportBackupPayload: vi.fn(),
      mergeBackupPayload: vi.fn()
    } as unknown as IpcHandlerDeps['ledger'],
    vault: {
      initAfterAppReady: vi.fn(),
      isAvailable: vi.fn(() => true),
      needsReauth: vi.fn(() => false),
      setPortalPassword: vi.fn(),
      getPortalPassword: vi.fn(() => SYNTH_PORTAL_PASS),
      hasPortalPassword: vi.fn(() => true),
      deletePortalPassword: vi.fn(),
      setGeorgeUserId: vi.fn(),
      getGeorgeUserId: vi.fn(() => SYNTH_GEORGE_USER),
      hasGeorgeUserId: vi.fn(() => true),
      clearGeorgeUserId: vi.fn()
    },
    backupCrypto: backupCrypto as unknown as IpcHandlerDeps['backupCrypto'],
    browserSupervisor: {
      discoverBrowser: vi.fn(() => browserStatus),
      launchProfile: vi.fn(),
      closeProfile: vi.fn(),
      closeAll: vi.fn(),
      isProfileActive: vi.fn(() => false)
    },
    selectorManifest: makeFakeManifestService(),
    portalAdapter: portalAdapter as unknown as IpcHandlerDeps['portalAdapter'],
    georgeAdapter: {
      discoverSourceAccounts: vi.fn(async (): Promise<SourceAccountInfo[]> => []),
      openBankSession: vi.fn(),
      closeBankSession: vi.fn(),
      executeSingleTransfer: vi.fn(),
      captureOrderPdf: vi.fn(),
      reconcileOrder: vi.fn()
    },
    manualAttachAdapter: {
      inspectPdfOrImage: vi.fn(async (): Promise<ManualPdfInspection> => ({
        sourcePath: '/tmp/synth/manual.pdf',
        sizeBytes: 1000,
        mimeType: 'application/pdf',
        isImage: false,
        wasDownscaled: false,
        downscaledPath: null,
        hasTextLayer: true,
        extractedTextSample: '',
        matchesAmount: true,
        matchesInvoiceNumber: true,
        matchesIban: true,
        detectedAmountHint: null,
        contradictions: [],
        previewDataUrl: null,
        requiresVisualConfirmation: false
      })),
      copyAndPrepareProof: vi.fn()
    },
    whatsappMessenger: {
      checkWebSession: vi.fn(async (): Promise<WhatsAppSessionStatus> => ({
        mode: 'wa_me_manual',
        state: 'idle',
        messageRo: 'idle'
      })),
      buildWaMeUrl: vi.fn(() => 'https://wa.me/40700000101'),
      sendProof: vi.fn()
    },
    orchestrator: orchestrator as unknown as PaymentOrchestrator,
    redactor: {
      record: vi.fn(),
      redactString: (s: string) => s,
      buildReport: vi.fn(() => diagReport)
    },
    osActions,
    onCloseGuardResponse: vi.fn(),
    onRegisterExternalBusyCheck: (fn) => {
      registeredExternalBusyCheck = fn;
    }
  };

  const unregister = registerIpcHandlers(deps);
  return {
    invoke: async (channel: string, arg?: unknown) => {
      const fn = handlers.get(channel);
      if (!fn) throw new Error(`Missing handler for ${channel}`);
      return fn({}, arg);
    },
    setOrchestratorRunning: (val: boolean) => {
      orchestratorRunning = val;
    },
    getExternalBusyCheck: () => registeredExternalBusyCheck,
    backupCrypto,
    portalAdapter,
    orchestrator,
    osActions,
    unregister
  };
}

// ---------------------------------------------------------------------------
// Test suite — Phase 2 Backup & Restore (all 14 scenarios)
// ---------------------------------------------------------------------------

describe('Phase 2 Backup & Restore (V2 encrypted archive + D05 + concurrency)', () => {
  // 1. Full V2 export + restore on same machine (native macOS filesystem)
  it('1. [native macOS FS] exports and restores a full V2 backup on the same machine preserving settings, locations, transfers, proofVerificationMethod, bankConfirmedAt, and SHA-256 verified PDFs', () => {
    const env = createDeviceEnv('s1-same');
    const { accountId, locId } = seedBaseAccountAndLocation(env);

    const pdf1 = writeArchivedPdfForTransfer(env, {
      tag: 's1-proof-1',
      issueDate: '2026-12-05',
      locationName: 'Biserica Sintetica Alfa',
      providerName: 'FURNIZOR SINTETIC SRL',
      invoiceNumber: 'SYN-1001',
      bankOrderId: 'DR_S1_001'
    });

    env.ledger.createTransfer({
      id: 'tr_s1_1',
      batchId: 'batch_s1',
      portalAccountId: accountId,
      consumptionId: locId,
      invoiceId: 'inv_s1_1',
      invoiceNumber: 'SYN-1001',
      locationName: 'Biserica Sintetica Alfa',
      providerName: 'FURNIZOR SINTETIC SRL',
      issueDate: '2026-12-05',
      amountBani: '42000',
      sourceIban: SYNTH_SOURCE_IBAN,
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: 'FURNIZOR/8801/SYN-1001',
      referenceCompacted: false,
      status: 'COMPLETED',
      proofSource: 'george_cdp',
      proofVerificationMethod: 'official_modal_dom_verified',
      archivedPdfPath: pdf1.archivedPath,
      pdfSha256: pdf1.sha256,
      pdfSizeBytes: pdf1.sizeBytes,
      bankConfirmedAt: '2026-12-05T11:22:33.000Z'
    });
    env.ledger.transitionTransfer('tr_s1_1', {
      status: 'COMPLETED',
      bankOrderId: 'DR_S1_001',
      portalBlobId: 'blob_s1_1',
      portalVerifiedAt: '2026-12-05T11:25:00.000Z',
      whatsappMode: 'wa_me_manual',
      whatsappAckAt: '2026-12-05T11:30:00.000Z',
      bankConfirmedAt: '2026-12-05T11:22:33.000Z'
    });

    const backupFile = join(env.rootDir, 'full-v2.muntenia-backup');
    const exp = env.backupCrypto.exportEncrypted(env.ledger, SYNTH_PASSPHRASE, backupFile, {
      mode: 'full',
      archiveFs: env.archiveFs,
      appVersion: '0.1.2-test'
    });

    expect(exp.exported).toBe(true);
    expect(exp.formatVersion).toBe(2);
    expect(exp.mode).toBe('full');
    expect(exp.recordCount).toBe(1);
    expect(exp.locationCount).toBe(1);
    expect(exp.documentsIncluded).toBe(1);
    expect(exp.documentsMissing).toBe(0);
    expect(exp.documentsCorrupted).toBe(0);

    const payload = env.backupCrypto.decryptFromFile(backupFile, SYNTH_PASSPHRASE) as BackupPayloadV2;
    expect(payload.formatVersion).toBe(2);
    expect(payload.documents).toHaveLength(1);
    expect(payload.documents[0]!.sha256).toBe(pdf1.sha256);

    // Restore on same archive root into a fresh SQLite DB simulating same-machine reinstall
    const db2 = new LedgerStore({
      dbPath: join(env.userDataDir, 'ledger-reinstall.sqlite'),
      backupsDir: env.backupsDir
    });
    db2.open();
    try {
      const summary = env.backupCrypto.importEncryptedMerge(db2, SYNTH_PASSPHRASE, backupFile, {
        archiveFs: env.archiveFs
      });
      expect(summary.imported).toBe(true);
      expect(summary.formatVersion).toBe(2);
      expect(summary.locationsMerged).toBe(1);
      expect(summary.transfersInserted).toBe(1);
      expect(summary.documentsAlreadyPresent).toBe(1);
      expect(summary.documentsMissing).toBe(0);
      expect(summary.documentsCorrupted).toBe(0);
      expect(summary.safetySnapshotPath && existsSync(summary.safetySnapshotPath)).toBe(true);

      const restored = db2.getTransfer('tr_s1_1')!;
      expect(restored.status).toBe('COMPLETED');
      expect(restored.bankOrderId).toBe('DR_S1_001');
      expect(restored.proofVerificationMethod).toBe('official_modal_dom_verified');
      expect(restored.bankConfirmedAt).toBe('2026-12-05T11:22:33.000Z');
      expect(restored.archivedPdfPath).toBe(pdf1.archivedPath);
      expect(existsSync(restored.archivedPdfPath!)).toBe(true);
      expect(env.archiveFs.computeFileSha256(restored.archivedPdfPath!).sha256).toBe(pdf1.sha256);

      const restoredLoc = db2.getLocation(accountId, locId)!;
      expect(restoredLoc.name).toBe('Biserica Sintetica Alfa');
      expect(restoredLoc.cashierPhoneE164).toBe(SYNTH_PHONE);
      expect(db2.getSettings().defaultSourceIban).toBe(SYNTH_SOURCE_IBAN);
    } finally {
      db2.close();
      env.close();
    }
  });

  // 2. Full V2 restore on fresh device -> portable paths remapped + postRestoreSyncRequired hard-blocks prepareBatch
  it('2. [native macOS FS] restores full V2 backup on a fresh device remapping portable paths and hard-blocking prepareBatch until portal sync clears postRestoreSyncRequired', () => {
    const devA = createDeviceEnv('s2-devA');
    const devB = createDeviceEnv('s2-devB');
    try {
      const { accountId, locId } = seedBaseAccountAndLocation(devA);
      const pdfA = writeArchivedPdfForTransfer(devA, {
        tag: 's2-proof-devA',
        issueDate: '2026-12-08',
        locationName: 'Biserica Sintetica Alfa',
        providerName: 'FURNIZOR SINTETIC SRL',
        invoiceNumber: 'SYN-2001',
        bankOrderId: 'DR_S2_001'
      });

      devA.ledger.createTransfer({
        id: 'tr_s2_1',
        batchId: null,
        portalAccountId: accountId,
        consumptionId: locId,
        invoiceId: 'inv_s2_1',
        invoiceNumber: 'SYN-2001',
        locationName: 'Biserica Sintetica Alfa',
        providerName: 'FURNIZOR SINTETIC SRL',
        issueDate: '2026-12-08',
        amountBani: '42000',
        sourceIban: SYNTH_SOURCE_IBAN,
        destinationIban: MUNTENIA_CONFERENCE_IBAN,
        beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
        paymentReference: 'FURNIZOR/8801/SYN-2001',
        referenceCompacted: false,
        status: 'COMPLETED',
        proofSource: 'george_cdp',
        proofVerificationMethod: 'official_modal_dom_verified',
        archivedPdfPath: pdfA.archivedPath,
        pdfSha256: pdfA.sha256,
        pdfSizeBytes: pdfA.sizeBytes,
        bankConfirmedAt: '2026-12-08T10:00:00.000Z'
      });

      const backupFile = join(devA.rootDir, 'portable-v2.muntenia-backup');
      devA.backupCrypto.exportEncrypted(devA.ledger, SYNTH_PASSPHRASE, backupFile, {
        mode: 'full',
        archiveFs: devA.archiveFs
      });

      const preview = devB.backupCrypto.previewImport!(devB.ledger, SYNTH_PASSPHRASE, backupFile, {
        archiveFs: devB.archiveFs
      });
      expect(preview.formatVersion).toBe(2);
      expect(preview.isFreshDevice).toBe(true);
      expect(preview.requiresPostRestoreSync).toBe(true);
      expect(preview.documentsValidCount).toBe(1);

      const summary = devB.backupCrypto.importEncryptedMerge(
        devB.ledger,
        SYNTH_PASSPHRASE,
        backupFile,
        { archiveFs: devB.archiveFs }
      );
      expect(summary.imported).toBe(true);
      expect(summary.documentsRestored).toBe(1);
      expect(summary.requiresPostRestoreSync).toBe(true);

      const restored = devB.ledger.getTransfer('tr_s2_1')!;
      expect(restored.archivedPdfPath).toBeTruthy();
      expect(restored.archivedPdfPath!.startsWith(devB.archiveFs.getArchiveRoot!())).toBe(true);
      expect(restored.archivedPdfPath!.startsWith(devA.rootDir)).toBe(false);
      expect(existsSync(restored.archivedPdfPath!)).toBe(true);
      expect(devB.archiveFs.computeFileSha256(restored.archivedPdfPath!).sha256).toBe(pdfA.sha256);

      expect(devB.ledger.getSettings().postRestoreSyncRequired).toBe(true);

      // Prepare batch on fresh device MUST hard-block new bank payments until sync clears flag
      const unpaidInv = makeInvoice({
        portalAccountId: accountId,
        consumptionId: locId,
        invoiceId: 'inv_s2_new',
        invoiceNumber: 'SYN-2002'
      });
      devB.ledger.replaceInvoicesForAccount(accountId, [unpaidInv]);
      const { orchestrator } = createOrchestratorWithMocks(devB);
      const blocked = orchestrator.prepareBatch([unpaidInv.id]);
      expect(blocked[0]!.hardBlocks.length).toBeGreaterThan(0);
      expect(blocked[0]!.hardBlocks.join(' ').toLowerCase()).toMatch(/restaur|sincron/);

      // Clearing postRestoreSyncRequired lifts the post-restore hard block
      devB.ledger.updateSettings({
        postRestoreSyncRequired: false,
        postRestoreSyncReasonRo: null
      });
      const unblocked = orchestrator.prepareBatch([unpaidInv.id]);
      expect(unblocked[0]!.hardBlocks.join(' ').toLowerCase()).not.toMatch(/restaur.*sincron|sincron.*restaur/);
      expect(unblocked[0]!.hardBlocks).toHaveLength(0);
    } finally {
      devA.close();
      devB.close();
    }
  });

  // 3. Simulated cross-OS portable paths vs native macOS filesystem
  it('3. [simulated cross-OS path tests + native macOS FS] accepts valid POSIX portable relative paths and rejects traversal, absolute paths, drive letters, backslashes, reserved Windows names, and illegal characters', () => {
    const env = createDeviceEnv('s3-paths');
    try {
      const stagedDir = env.archiveFs.ensureStagingDir('tr_s3_stage');
      const stagedPdf = join(stagedDir, 'proof.pdf');
      const bytes = makeValidPdfBuffer('s3-portable');
      writeFileSync(stagedPdf, bytes);
      const sha = sha256Hex(bytes);

      // Valid POSIX relative path restores cleanly on native macOS temp FS
      const validRel = '2026/Biserica Sintetica Alfa/Dovada_2026-12-08_SYN-3001.pdf';
      const restored = env.archiveFs.restoreDocumentFromStaging!({
        stagedFilePath: stagedPdf,
        portableRelPath: validRel,
        expectedSha256: sha
      });
      expect(restored.archivedPath.startsWith(env.archiveFs.getArchiveRoot!())).toBe(true);
      expect(existsSync(restored.archivedPath)).toBe(true);
      expect(restored.sha256).toBe(sha);

      // toPortableRelativePath converts native macOS path to forward-slash relative path
      expect(env.archiveFs.toPortableRelativePath!(restored.archivedPath)).toBe(validRel);
      expect(env.archiveFs.toPortableRelativePath!('/outside/archive/secret.pdf')).toBeNull();

      // Simulated cross-OS malicious/invalid paths must all be rejected cleanly
      const invalidPaths = [
        '../escape.pdf',
        '2026/../../escape.pdf',
        '/etc/passwd',
        '/Users/fake/Documents/proof.pdf',
        'C:\\Users\\fake\\proof.pdf',
        'D:/Dovezi/2026/proof.pdf',
        '2026\\Biserica\\proof.pdf',
        '2026/Biserica/CON.pdf',
        '2026/Biserica/NUL.pdf',
        '2026/Biserica/PRN.pdf',
        '2026/Biserica/AUX.pdf',
        '2026/Biserica/COM1.pdf',
        '2026/Biserica/LPT1.pdf',
        '2026/Biserica/bad<name>.pdf',
        '2026/Biserica/bad:name.pdf',
        '2026/Biserica/bad"name.pdf',
        '2026/Biserica/bad|name.pdf',
        '2026/Biserica/bad?name.pdf',
        '2026/Biserica/bad*name.pdf',
        '',
        '2026/trailing-dot./proof.pdf',
        '2026/trailing-space /proof.pdf'
      ];

      // Direct pure cross-OS validator checks (simulated Windows/POSIX paths)
      expect(normalizePortableRelPath(validRel)).toBe(validRel);
      expect(isSafePortableRelPath(validRel)).toBe(true);

      for (const badPath of invalidPaths) {
        expect(
          isSafePortableRelPath(badPath),
          `Expected isSafePortableRelPath(${JSON.stringify(badPath)}) to be false`
        ).toBe(false);
        expect(
          normalizePortableRelPath(badPath),
          `Expected normalizePortableRelPath(${JSON.stringify(badPath)}) to be null`
        ).toBeNull();
        expect(
          () =>
            env.archiveFs.restoreDocumentFromStaging!({
              stagedFilePath: stagedPdf,
              portableRelPath: badPath,
              expectedSha256: sha
            }),
          `Expected rejection for simulated cross-OS path: ${JSON.stringify(badPath)}`
        ).toThrow();
      }
    } finally {
      env.close();
    }
  });

  // 4. Legacy V1 backup compatibility (MUNTENIA_BACKUP_V1, metadata only)
  it('4. [native macOS FS] imports legacy MUNTENIA_BACKUP_V1 metadata-only backups safely, reports missing PDFs, and enables postRestoreSyncRequired', () => {
    const env = createDeviceEnv('s4-v1');
    try {
      const legacyPayload: BackupPayloadV1 = {
        formatVersion: 1,
        exportedAt: '2026-11-15T08:00:00.000Z',
        settings: {
          defaultSourceIban: SYNTH_SOURCE_IBAN,
          amountWarningBani: '75000',
          amountHardBlockBani: '1500000'
        },
        locations: [
          {
            portalAccountId: 'acct_legacy',
            consumptionId: 'loc_leg_1',
            name: 'Biserica Legacy',
            iban: MUNTENIA_CONFERENCE_IBAN,
            payEnabled: true,
            payOpEnabled: false,
            rule: 'BANK_TRANSFER',
            cashierName: 'Casier Legacy',
            cashierPhoneE164: SYNTH_PHONE,
            formality: 'dumneavoastra',
            sendReimbursementTemplate: false,
            dashboardBalanceBani: '0',
            computedBalanceBani: '0',
            balanceReconciled: true,
            lastSyncAt: '2026-11-15T07:55:00.000Z',
            updatedAt: '2026-11-15T07:55:00.000Z'
          }
        ],
        transfers: [
          {
            id: 'tr_legacy_1',
            batchId: null,
            portalAccountId: 'acct_legacy',
            consumptionId: 'loc_leg_1',
            invoiceId: 'inv_leg_1',
            invoiceNumber: 'LEG-0001',
            locationName: 'Biserica Legacy',
            providerName: 'FURNIZOR LEGACY',
            issueDate: '2026-11-10',
            amountBani: '31000',
            currency: 'RON',
            sourceIban: SYNTH_SOURCE_IBAN,
            destinationIban: MUNTENIA_CONFERENCE_IBAN,
            beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
            paymentReference: 'FURNIZOR/100/LEG-0001',
            referenceCompacted: false,
            status: 'COMPLETED',
            bankOrderId: 'DR_LEGACY_1',
            balanceBeforeBani: null,
            balanceAfterBani: null,
            preSubmitOrderIds: [],
            proofSource: 'george_cdp',
            proofVerificationMethod: null,
            stagingPdfPath: '/dead/old/staging/proof.pdf',
            archivedPdfPath: '/dead/old/machine/Dovezi/2026/proof.pdf',
            pdfSha256: 'a'.repeat(64),
            pdfSizeBytes: 1234,
            portalBlobId: 'blob_leg_1',
            portalVerifiedAt: '2026-11-10T10:00:00.000Z',
            whatsappMode: 'wa_me_manual',
            whatsappAckAt: '2026-11-10T10:05:00.000Z',
            bankConfirmedAt: null,
            submittedAt: '2026-11-10T09:59:00.000Z',
            pushExpiresAt: null,
            lastErrorCode: null,
            lastErrorMessageRo: null,
            lastErrorTechnical: null,
            createdAt: '2026-11-10T09:58:00.000Z',
            updatedAt: '2026-11-10T10:05:00.000Z'
          }
        ]
      };

      const v1File = join(env.rootDir, 'legacy-v1.muntenia-backup');
      encryptRawEnvelope('MUNTENIA_BACKUP_V1', legacyPayload, SYNTH_PASSPHRASE, v1File);

      const preview = env.backupCrypto.previewImport!(env.ledger, SYNTH_PASSPHRASE, v1File, {
        archiveFs: env.archiveFs
      });
      expect(preview.formatVersion).toBe(1);
      expect(preview.transfersCount).toBe(1);
      expect(preview.documentsCount).toBe(0);
      expect(preview.documentsMissingRefCount).toBe(1);
      expect(preview.requiresPostRestoreSync).toBe(true);

      const summary = env.backupCrypto.importEncryptedMerge(
        env.ledger,
        SYNTH_PASSPHRASE,
        v1File,
        { archiveFs: env.archiveFs }
      );
      expect(summary.imported).toBe(true);
      expect(summary.formatVersion).toBe(1);
      expect(summary.transfersInserted).toBe(1);
      expect(summary.documentsMissing).toBe(1);
      expect(summary.requiresPostRestoreSync).toBe(true);
      expect(env.ledger.getSettings().postRestoreSyncRequired).toBe(true);

      const restored = env.ledger.getTransfer('tr_legacy_1')!;
      expect(restored.archivedPdfPath).toBeNull();
      expect(restored.stagingPdfPath).toBeNull();
    } finally {
      env.close();
    }
  });

  // 5. Secret exclusion audit
  it('5. [native macOS FS] strips all secrets, vault fields, customBrowserPath, cookies, private keys, and absolute local paths from decrypted V2 payloads', () => {
    const env = createDeviceEnv('s5-secrets');
    try {
      const { accountId, locId } = seedBaseAccountAndLocation(env);
      const pdf = writeArchivedPdfForTransfer(env, {
        tag: 's5-proof',
        issueDate: '2026-12-09',
        locationName: 'Biserica Sintetica Alfa',
        providerName: 'FURNIZOR SINTETIC SRL',
        invoiceNumber: 'SYN-5001',
        bankOrderId: 'DR_S5_001'
      });

      const fakeStaging = join(env.archiveFs.ensureStagingDir('tr_s5_1'), 'proof.pdf');
      writeFileSync(fakeStaging, makeValidPdfBuffer('s5-staging'));

      env.ledger.createTransfer({
        id: 'tr_s5_1',
        batchId: null,
        portalAccountId: accountId,
        consumptionId: locId,
        invoiceId: 'inv_s5_1',
        invoiceNumber: 'SYN-5001',
        locationName: 'Biserica Sintetica Alfa',
        providerName: 'FURNIZOR SINTETIC SRL',
        issueDate: '2026-12-09',
        amountBani: '42000',
        sourceIban: SYNTH_SOURCE_IBAN,
        destinationIban: MUNTENIA_CONFERENCE_IBAN,
        beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
        paymentReference: 'FURNIZOR/8801/SYN-5001',
        referenceCompacted: false,
        status: 'COMPLETED',
        proofSource: 'george_cdp',
        stagingPdfPath: fakeStaging,
        archivedPdfPath: pdf.archivedPath,
        pdfSha256: pdf.sha256,
        pdfSizeBytes: pdf.sizeBytes
      });

      // Also test defensive stripping in encryptToFile directly with injected secret-shaped properties
      const backupFile = join(env.rootDir, 'audit-v2.muntenia-backup');
      env.backupCrypto.exportEncrypted(env.ledger, SYNTH_PASSPHRASE, backupFile, {
        mode: 'full',
        archiveFs: env.archiveFs
      });

      const decrypted = env.backupCrypto.decryptFromFile(backupFile, SYNTH_PASSPHRASE) as BackupPayloadV2;
      const serialized = JSON.stringify(decrypted);

      expect(serialized).not.toContain(SYNTH_PORTAL_PASS);
      expect(serialized).not.toContain(SYNTH_GEORGE_USER);
      expect(serialized).not.toContain(SYNTH_BROWSER_PATH);
      expect(serialized).not.toContain(env.rootDir);
      expect(serialized).not.toContain(env.userDataDir);
      expect(serialized).not.toContain(env.documentsDir);

      const sObj = decrypted.settings as Record<string, unknown>;
      expect(sObj.customBrowserPath).toBeUndefined();
      expect(sObj.hasStoredGeorgeUserId).toBeUndefined();
      expect(sObj.password).toBeUndefined();
      expect(sObj.portalPassword).toBeUndefined();
      expect(sObj.georgeUserId).toBeUndefined();
      expect(sObj.cookies).toBeUndefined();
      expect(sObj.session).toBeUndefined();
      expect(sObj.privateKey).toBeUndefined();

      for (const tr of decrypted.transfers) {
        expect(tr.archivedPdfPath).toBeNull();
        expect(tr.stagingPdfPath).toBeNull();
      }

      // Direct encryptToFile sanitization check with poisoned secret fields
      const poisonedPayload = {
        ...decrypted,
        settings: {
          ...decrypted.settings,
          password: SYNTH_PORTAL_PASS,
          portalPassword: SYNTH_PORTAL_PASS,
          georgeUserId: SYNTH_GEORGE_USER,
          hasStoredGeorgeUserId: true,
          cookies: SYNTH_COOKIE_MARKER,
          session: SYNTH_COOKIE_MARKER,
          privateKey: SYNTH_PRIVATE_KEY_MARKER,
          customBrowserPath: SYNTH_BROWSER_PATH
        }
      } as unknown as BackupPayload;

      const poisonedFile = join(env.rootDir, 'poisoned-v2.muntenia-backup');
      env.backupCrypto.encryptToFile(poisonedPayload, SYNTH_PASSPHRASE, poisonedFile);
      const reDecrypted = env.backupCrypto.decryptFromFile(poisonedFile, SYNTH_PASSPHRASE);
      const reStr = JSON.stringify(reDecrypted);

      expect(reStr).not.toContain(SYNTH_PORTAL_PASS);
      expect(reStr).not.toContain(SYNTH_GEORGE_USER);
      expect(reStr).not.toContain(SYNTH_COOKIE_MARKER);
      expect(reStr).not.toContain(SYNTH_PRIVATE_KEY_MARKER);
      expect(reStr).not.toContain(SYNTH_BROWSER_PATH);
    } finally {
      env.close();
    }
  });

  // 6. Wrong passphrase, tampered ciphertext/auth-tag, and truncated backup file
  it('6. [native macOS FS] cleanly rejects wrong passphrase, tampered ciphertext, tampered auth-tag, and truncated backup with ZERO changes to SQLite or Dovezi/', () => {
    const src = createDeviceEnv('s6-src');
    const dst = createDeviceEnv('s6-dst');
    try {
      const { accountId, locId } = seedBaseAccountAndLocation(src);
      const pdf = writeArchivedPdfForTransfer(src, {
        tag: 's6-src-proof',
        issueDate: '2026-12-06',
        locationName: 'Biserica Sintetica Alfa',
        providerName: 'FURNIZOR SINTETIC SRL',
        invoiceNumber: 'SYN-6001',
        bankOrderId: 'DR_S6_001'
      });
      src.ledger.createTransfer({
        id: 'tr_s6_1',
        batchId: null,
        portalAccountId: accountId,
        consumptionId: locId,
        invoiceId: 'inv_s6_1',
        invoiceNumber: 'SYN-6001',
        locationName: 'Biserica Sintetica Alfa',
        providerName: 'FURNIZOR SINTETIC SRL',
        issueDate: '2026-12-06',
        amountBani: '42000',
        sourceIban: SYNTH_SOURCE_IBAN,
        destinationIban: MUNTENIA_CONFERENCE_IBAN,
        beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
        paymentReference: 'FURNIZOR/8801/SYN-6001',
        referenceCompacted: false,
        status: 'COMPLETED',
        archivedPdfPath: pdf.archivedPath,
        pdfSha256: pdf.sha256,
        pdfSizeBytes: pdf.sizeBytes
      });

      const validBackup = join(src.rootDir, 'valid.muntenia-backup');
      src.backupCrypto.exportEncrypted(src.ledger, SYNTH_PASSPHRASE, validBackup, {
        mode: 'full',
        archiveFs: src.archiveFs
      });

      const rawEnvelope = JSON.parse(readFileSync(validBackup, 'utf8')) as {
        ciphertextB64: string;
        tagB64: string;
        [k: string]: unknown;
      };

      // Flip a byte in ciphertext
      const ctBuf = Buffer.from(rawEnvelope.ciphertextB64, 'base64');
      ctBuf[0] = (ctBuf[0]! ^ 0xff) & 0xff;
      const tamperedCtPath = join(src.rootDir, 'tampered-ct.muntenia-backup');
      writeFileSync(
        tamperedCtPath,
        JSON.stringify({ ...rawEnvelope, ciphertextB64: ctBuf.toString('base64') })
      );

      // Flip a byte in auth tag
      const tagBuf = Buffer.from(rawEnvelope.tagB64, 'base64');
      tagBuf[0] = (tagBuf[0]! ^ 0xff) & 0xff;
      const tamperedTagPath = join(src.rootDir, 'tampered-tag.muntenia-backup');
      writeFileSync(
        tamperedTagPath,
        JSON.stringify({ ...rawEnvelope, tagB64: tagBuf.toString('base64') })
      );

      // Truncate file
      const truncatedPath = join(src.rootDir, 'truncated.muntenia-backup');
      const fullText = readFileSync(validBackup, 'utf8');
      writeFileSync(truncatedPath, fullText.slice(0, Math.floor(fullText.length / 2)));

      // Seed baseline in dst so we prove existing data stays untouched
      seedBaseAccountAndLocation(dst, { accountId: 'acct_dst_keep', locId: 'loc_dst_keep' });
      const beforeDovezi = snapshotDoveziHashes(dst.archiveFs.getArchiveRoot!());
      const beforeLocations = dst.ledger.listLocations();
      const beforeTransfers = dst.ledger.listTransfers();
      const beforeSettings = dst.ledger.getSettings();

      const cases = [
        { label: 'wrong passphrase', path: validBackup, pass: SYNTH_WRONG_PASS },
        { label: 'tampered ciphertext', path: tamperedCtPath, pass: SYNTH_PASSPHRASE },
        { label: 'tampered auth tag', path: tamperedTagPath, pass: SYNTH_PASSPHRASE },
        { label: 'truncated file', path: truncatedPath, pass: SYNTH_PASSPHRASE }
      ];

      for (const c of cases) {
        expect(
          () =>
            dst.backupCrypto.importEncryptedMerge(dst.ledger, c.pass, c.path, {
              archiveFs: dst.archiveFs
            }),
          `Expected failure for ${c.label}`
        ).toThrow();

        expect(dst.ledger.listLocations()).toEqual(beforeLocations);
        expect(dst.ledger.listTransfers()).toEqual(beforeTransfers);
        expect(dst.ledger.getSettings()).toEqual(beforeSettings);
        expect(snapshotDoveziHashes(dst.archiveFs.getArchiveRoot!())).toEqual(beforeDovezi);
      }
    } finally {
      src.close();
      dst.close();
    }
  });

  // 7. Tampered embedded document (SHA-256 mismatch inside V2 backup)
  it('7. [native macOS FS] rejects a tampered embedded PDF (SHA-256 mismatch inside V2 backup) without writing it to Dovezi/ and reports documentsCorrupted + warnings', () => {
    const src = createDeviceEnv('s7-src');
    const dst = createDeviceEnv('s7-dst');
    try {
      const { accountId, locId } = seedBaseAccountAndLocation(src);
      const pdf = writeArchivedPdfForTransfer(src, {
        tag: 's7-original',
        issueDate: '2026-12-07',
        locationName: 'Biserica Sintetica Alfa',
        providerName: 'FURNIZOR SINTETIC SRL',
        invoiceNumber: 'SYN-7001',
        bankOrderId: 'DR_S7_001'
      });

      src.ledger.createTransfer({
        id: 'tr_s7_1',
        batchId: null,
        portalAccountId: accountId,
        consumptionId: locId,
        invoiceId: 'inv_s7_1',
        invoiceNumber: 'SYN-7001',
        locationName: 'Biserica Sintetica Alfa',
        providerName: 'FURNIZOR SINTETIC SRL',
        issueDate: '2026-12-07',
        amountBani: '42000',
        sourceIban: SYNTH_SOURCE_IBAN,
        destinationIban: MUNTENIA_CONFERENCE_IBAN,
        beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
        paymentReference: 'FURNIZOR/8801/SYN-7001',
        referenceCompacted: false,
        status: 'COMPLETED',
        archivedPdfPath: pdf.archivedPath,
        pdfSha256: pdf.sha256,
        pdfSizeBytes: pdf.sizeBytes
      });

      const validFile = join(src.rootDir, 'valid-s7.muntenia-backup');
      src.backupCrypto.exportEncrypted(src.ledger, SYNTH_PASSPHRASE, validFile, {
        mode: 'full',
        archiveFs: src.archiveFs
      });

      const payload = src.backupCrypto.decryptFromFile(validFile, SYNTH_PASSPHRASE) as BackupPayloadV2;
      expect(payload.documents).toHaveLength(1);
      // Corrupt embedded PDF bytes while leaving original sha256 intact
      const corruptedBytes = makeValidPdfBuffer('s7-TAMPERED-CONTENT');
      payload.documents[0]!.contentB64 = corruptedBytes.toString('base64');

      const tamperedDocBackup = join(src.rootDir, 'tampered-doc-v2.muntenia-backup');
      src.backupCrypto.encryptToFile(payload, SYNTH_PASSPHRASE, tamperedDocBackup);

      const preview = dst.backupCrypto.previewImport!(
        dst.ledger,
        SYNTH_PASSPHRASE,
        tamperedDocBackup,
        { archiveFs: dst.archiveFs }
      );
      expect(preview.documentsCorruptedCount).toBe(1);
      expect(preview.warnings.length).toBeGreaterThan(0);

      const summary = dst.backupCrypto.importEncryptedMerge(
        dst.ledger,
        SYNTH_PASSPHRASE,
        tamperedDocBackup,
        { archiveFs: dst.archiveFs }
      );
      expect(summary.documentsCorrupted).toBe(1);
      expect(summary.documentsRestored).toBe(0);
      expect(summary.warnings.length).toBeGreaterThan(0);
      expect(listFilesRecursive(dst.archiveFs.getArchiveRoot!())).toHaveLength(0);

      const restored = dst.ledger.getTransfer('tr_s7_1')!;
      expect(restored.archivedPdfPath).toBeNull();
    } finally {
      src.close();
      dst.close();
    }
  });

  // 8. Missing document at export time AND missing document at restore time
  it('8. [native macOS FS] explicitly reports missing documents at both export time and restore time without keeping dead paths', () => {
    const src = createDeviceEnv('s8-src');
    const dst = createDeviceEnv('s8-dst');
    try {
      const { accountId, locId } = seedBaseAccountAndLocation(src);

      const presentPdf = writeArchivedPdfForTransfer(src, {
        tag: 's8-present',
        issueDate: '2026-12-08',
        locationName: 'Biserica Sintetica Alfa',
        providerName: 'FURNIZOR SINTETIC SRL',
        invoiceNumber: 'SYN-8001',
        bankOrderId: 'DR_S8_001'
      });
      const deadPath = join(src.archiveFs.getArchiveRoot!(), '2026', 'Biserica Sintetica Alfa', 'DELETED.pdf');

      src.ledger.createTransfer({
        id: 'tr_s8_present',
        batchId: null,
        portalAccountId: accountId,
        consumptionId: locId,
        invoiceId: 'inv_s8_1',
        invoiceNumber: 'SYN-8001',
        locationName: 'Biserica Sintetica Alfa',
        providerName: 'FURNIZOR SINTETIC SRL',
        issueDate: '2026-12-08',
        amountBani: '42000',
        sourceIban: SYNTH_SOURCE_IBAN,
        destinationIban: MUNTENIA_CONFERENCE_IBAN,
        beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
        paymentReference: 'FURNIZOR/8801/SYN-8001',
        referenceCompacted: false,
        status: 'COMPLETED',
        archivedPdfPath: presentPdf.archivedPath,
        pdfSha256: presentPdf.sha256,
        pdfSizeBytes: presentPdf.sizeBytes
      });

      src.ledger.createTransfer({
        id: 'tr_s8_missing',
        batchId: null,
        portalAccountId: accountId,
        consumptionId: locId,
        invoiceId: 'inv_s8_2',
        invoiceNumber: 'SYN-8002',
        locationName: 'Biserica Sintetica Alfa',
        providerName: 'FURNIZOR SINTETIC SRL',
        issueDate: '2026-12-08',
        amountBani: '19000',
        sourceIban: SYNTH_SOURCE_IBAN,
        destinationIban: MUNTENIA_CONFERENCE_IBAN,
        beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
        paymentReference: 'FURNIZOR/8801/SYN-8002',
        referenceCompacted: false,
        status: 'PARTIAL_FAILED_PORTAL',
        archivedPdfPath: deadPath,
        pdfSha256: 'b'.repeat(64),
        pdfSizeBytes: 5000
      });

      const backupFile = join(src.rootDir, 'missing-doc-v2.muntenia-backup');
      const exp = src.backupCrypto.exportEncrypted(src.ledger, SYNTH_PASSPHRASE, backupFile, {
        mode: 'full',
        archiveFs: src.archiveFs
      });
      expect(exp.documentsIncluded).toBe(1);
      expect(exp.documentsMissing).toBe(1);
      expect((exp.warnings ?? []).length).toBeGreaterThan(0);

      // Restore on fresh device
      const summary = dst.backupCrypto.importEncryptedMerge(
        dst.ledger,
        SYNTH_PASSPHRASE,
        backupFile,
        { archiveFs: dst.archiveFs }
      );
      expect(summary.documentsRestored).toBe(1);
      expect(summary.documentsMissing).toBe(1);

      const restoredPresent = dst.ledger.getTransfer('tr_s8_present')!;
      expect(restoredPresent.archivedPdfPath && existsSync(restoredPresent.archivedPdfPath)).toBe(true);

      const restoredMissing = dst.ledger.getTransfer('tr_s8_missing')!;
      expect(restoredMissing.archivedPdfPath).toBeNull();
    } finally {
      src.close();
      dst.close();
    }
  });

  // 9. Conflict detection & non-regression
  it('9. [native macOS FS] never regresses local COMPLETED or UNKNOWN_PENDING_RECONCILE transfers and reports bankOrderId/amountBani conflicts in conflicts[]', () => {
    const src = createDeviceEnv('s9-src');
    const dst = createDeviceEnv('s9-dst');
    try {
      const { accountId, locId } = seedBaseAccountAndLocation(src);
      seedBaseAccountAndLocation(dst, { accountId, locId });

      // Incoming backup has lower-status rows with conflicting bankOrderId and amountBani
      src.ledger.createTransfer({
        id: 'tr_s9_completed',
        batchId: null,
        portalAccountId: accountId,
        consumptionId: locId,
        invoiceId: 'inv_s9_1',
        invoiceNumber: 'SYN-9001',
        locationName: 'Biserica Sintetica Alfa',
        providerName: 'FURNIZOR SINTETIC SRL',
        issueDate: '2026-12-09',
        amountBani: '99999', // conflicts with local 42000
        sourceIban: SYNTH_SOURCE_IBAN,
        destinationIban: MUNTENIA_CONFERENCE_IBAN,
        beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
        paymentReference: 'FURNIZOR/8801/SYN-9001',
        referenceCompacted: false,
        status: 'PARTIAL_FAILED_PORTAL'
      });
      src.ledger.transitionTransfer('tr_s9_completed', {
        status: 'PARTIAL_FAILED_PORTAL',
        bankOrderId: 'DR_INCOMING_CONFLICT'
      });

      src.ledger.createTransfer({
        id: 'tr_s9_unknown',
        batchId: null,
        portalAccountId: accountId,
        consumptionId: locId,
        invoiceId: 'inv_s9_2',
        invoiceNumber: 'SYN-9002',
        locationName: 'Biserica Sintetica Alfa',
        providerName: 'FURNIZOR SINTETIC SRL',
        issueDate: '2026-12-09',
        amountBani: '15000',
        sourceIban: SYNTH_SOURCE_IBAN,
        destinationIban: MUNTENIA_CONFERENCE_IBAN,
        beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
        paymentReference: 'FURNIZOR/8801/SYN-9002',
        referenceCompacted: false,
        status: 'ABORTED'
      });

      // Local destination has COMPLETED and UNKNOWN_PENDING_RECONCILE
      dst.ledger.createTransfer({
        id: 'tr_s9_completed',
        batchId: null,
        portalAccountId: accountId,
        consumptionId: locId,
        invoiceId: 'inv_s9_1',
        invoiceNumber: 'SYN-9001',
        locationName: 'Biserica Sintetica Alfa',
        providerName: 'FURNIZOR SINTETIC SRL',
        issueDate: '2026-12-09',
        amountBani: '42000',
        sourceIban: SYNTH_SOURCE_IBAN,
        destinationIban: MUNTENIA_CONFERENCE_IBAN,
        beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
        paymentReference: 'FURNIZOR/8801/SYN-9001',
        referenceCompacted: false,
        status: 'COMPLETED'
      });
      dst.ledger.transitionTransfer('tr_s9_completed', {
        status: 'COMPLETED',
        bankOrderId: 'DR_LOCAL_PROTECTED'
      });

      dst.ledger.createTransfer({
        id: 'tr_s9_unknown',
        batchId: null,
        portalAccountId: accountId,
        consumptionId: locId,
        invoiceId: 'inv_s9_2',
        invoiceNumber: 'SYN-9002',
        locationName: 'Biserica Sintetica Alfa',
        providerName: 'FURNIZOR SINTETIC SRL',
        issueDate: '2026-12-09',
        amountBani: '15000',
        sourceIban: SYNTH_SOURCE_IBAN,
        destinationIban: MUNTENIA_CONFERENCE_IBAN,
        beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
        paymentReference: 'FURNIZOR/8801/SYN-9002',
        referenceCompacted: false,
        status: 'UNKNOWN_PENDING_RECONCILE'
      });

      const backupFile = join(src.rootDir, 'conflict-v2.muntenia-backup');
      src.backupCrypto.exportEncrypted(src.ledger, SYNTH_PASSPHRASE, backupFile, {
        mode: 'metadata_only',
        archiveFs: src.archiveFs
      });

      const preview = dst.backupCrypto.previewImport!(dst.ledger, SYNTH_PASSPHRASE, backupFile, {
        archiveFs: dst.archiveFs
      });
      expect(preview.transfersProtectedLocal).toBe(2);
      const previewReasons = preview.conflicts.map((c) => c.reason);
      expect(previewReasons).toContain('bank_order_mismatch');
      expect(previewReasons).toContain('amount_mismatch');

      const summary = dst.backupCrypto.importEncryptedMerge(
        dst.ledger,
        SYNTH_PASSPHRASE,
        backupFile,
        { archiveFs: dst.archiveFs }
      );
      expect(summary.transfersProtectedKept).toBe(2);
      expect(summary.transfersUpdated).toBe(0);
      expect((summary.conflicts ?? []).length).toBeGreaterThanOrEqual(2);

      const localCompleted = dst.ledger.getTransfer('tr_s9_completed')!;
      expect(localCompleted.status).toBe('COMPLETED');
      expect(localCompleted.bankOrderId).toBe('DR_LOCAL_PROTECTED');
      expect(localCompleted.amountBani).toBe('42000');

      const localUnknown = dst.ledger.getTransfer('tr_s9_unknown')!;
      expect(localUnknown.status).toBe('UNKNOWN_PENDING_RECONCILE');
    } finally {
      src.close();
      dst.close();
    }
  });

  // 10. Idempotent repeated restore of same V2 backup
  it('10. [native macOS FS] restores the exact same V2 backup idempotently with 0 inserts, 0 updates, 0 duplicate files, and documentsAlreadyPresent reported', () => {
    const src = createDeviceEnv('s10-src');
    const dst = createDeviceEnv('s10-dst');
    try {
      const { accountId, locId } = seedBaseAccountAndLocation(src);
      const pdf = writeArchivedPdfForTransfer(src, {
        tag: 's10-idempotent',
        issueDate: '2026-12-10',
        locationName: 'Biserica Sintetica Alfa',
        providerName: 'FURNIZOR SINTETIC SRL',
        invoiceNumber: 'SYN-10001',
        bankOrderId: 'DR_S10_001'
      });

      src.ledger.createTransfer({
        id: 'tr_s10_1',
        batchId: null,
        portalAccountId: accountId,
        consumptionId: locId,
        invoiceId: 'inv_s10_1',
        invoiceNumber: 'SYN-10001',
        locationName: 'Biserica Sintetica Alfa',
        providerName: 'FURNIZOR SINTETIC SRL',
        issueDate: '2026-12-10',
        amountBani: '42000',
        sourceIban: SYNTH_SOURCE_IBAN,
        destinationIban: MUNTENIA_CONFERENCE_IBAN,
        beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
        paymentReference: 'FURNIZOR/8801/SYN-10001',
        referenceCompacted: false,
        status: 'COMPLETED',
        archivedPdfPath: pdf.archivedPath,
        pdfSha256: pdf.sha256,
        pdfSizeBytes: pdf.sizeBytes
      });

      const backupFile = join(src.rootDir, 'idem-v2.muntenia-backup');
      src.backupCrypto.exportEncrypted(src.ledger, SYNTH_PASSPHRASE, backupFile, {
        mode: 'full',
        archiveFs: src.archiveFs
      });

      const first = dst.backupCrypto.importEncryptedMerge(
        dst.ledger,
        SYNTH_PASSPHRASE,
        backupFile,
        { archiveFs: dst.archiveFs }
      );
      expect(first.transfersInserted).toBe(1);
      expect(first.documentsRestored).toBe(1);
      const filesAfterFirst = listFilesRecursive(dst.archiveFs.getArchiveRoot!());

      const second = dst.backupCrypto.importEncryptedMerge(
        dst.ledger,
        SYNTH_PASSPHRASE,
        backupFile,
        { archiveFs: dst.archiveFs }
      );
      expect(second.transfersInserted).toBe(0);
      expect(second.transfersUpdated).toBe(0);
      expect(second.documentsRestored).toBe(0);
      expect(second.documentsAlreadyPresent).toBe(1);
      expect(listFilesRecursive(dst.archiveFs.getArchiveRoot!())).toEqual(filesAfterFirst);
    } finally {
      src.close();
      dst.close();
    }
  });

  // 11. Old backup restored after newer local payments
  it('11. [native macOS FS] protects newer local payments when restoring an older backup, enables postRestoreSyncRequired, and blocks re-paying those invoices', () => {
    const env = createDeviceEnv('s11-old');
    try {
      const { accountId, locId } = seedBaseAccountAndLocation(env);

      // Older payment at T1
      env.ledger.createTransfer({
        id: 'tr_s11_old',
        batchId: null,
        portalAccountId: accountId,
        consumptionId: locId,
        invoiceId: 'inv_s11_old',
        invoiceNumber: 'SYN-11001',
        locationName: 'Biserica Sintetica Alfa',
        providerName: 'FURNIZOR SINTETIC SRL',
        issueDate: '2026-12-01',
        amountBani: '20000',
        sourceIban: SYNTH_SOURCE_IBAN,
        destinationIban: MUNTENIA_CONFERENCE_IBAN,
        beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
        paymentReference: 'FURNIZOR/8801/SYN-11001',
        referenceCompacted: false,
        status: 'COMPLETED'
      });

      const oldBackupFile = join(env.rootDir, 'old-t1.muntenia-backup');
      env.backupCrypto.exportEncrypted(env.ledger, SYNTH_PASSPHRASE, oldBackupFile, {
        mode: 'metadata_only',
        archiveFs: env.archiveFs
      });
      // Backdate exportedAt to simulate an older backup reliably
      const oldPayload = env.backupCrypto.decryptFromFile(oldBackupFile, SYNTH_PASSPHRASE) as BackupPayloadV2;
      oldPayload.exportedAt = '2026-12-01T10:00:00.000Z';
      env.backupCrypto.encryptToFile(oldPayload, SYNTH_PASSPHRASE, oldBackupFile);

      // Newer local payments at T2 (not present in oldBackupFile)
      env.ledger.createTransfer({
        id: 'tr_s11_newer_done',
        batchId: null,
        portalAccountId: accountId,
        consumptionId: locId,
        invoiceId: 'inv_s11_new1',
        invoiceNumber: 'SYN-11002',
        locationName: 'Biserica Sintetica Alfa',
        providerName: 'FURNIZOR SINTETIC SRL',
        issueDate: '2026-12-20',
        amountBani: '35000',
        sourceIban: SYNTH_SOURCE_IBAN,
        destinationIban: MUNTENIA_CONFERENCE_IBAN,
        beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
        paymentReference: 'FURNIZOR/8801/SYN-11002',
        referenceCompacted: false,
        status: 'COMPLETED'
      });

      env.ledger.createTransfer({
        id: 'tr_s11_newer_pending',
        batchId: null,
        portalAccountId: accountId,
        consumptionId: locId,
        invoiceId: 'inv_s11_new2',
        invoiceNumber: 'SYN-11003',
        locationName: 'Biserica Sintetica Alfa',
        providerName: 'FURNIZOR SINTETIC SRL',
        issueDate: '2026-12-21',
        amountBani: '41000',
        sourceIban: SYNTH_SOURCE_IBAN,
        destinationIban: MUNTENIA_CONFERENCE_IBAN,
        beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
        paymentReference: 'FURNIZOR/8801/SYN-11003',
        referenceCompacted: false,
        status: 'UNKNOWN_PENDING_RECONCILE'
      });

      const preview = env.backupCrypto.previewImport!(env.ledger, SYNTH_PASSPHRASE, oldBackupFile, {
        archiveFs: env.archiveFs
      });
      expect(preview.isOlderThanLocalHistory).toBe(true);
      expect(preview.requiresPostRestoreSync).toBe(true);

      const summary = env.backupCrypto.importEncryptedMerge(
        env.ledger,
        SYNTH_PASSPHRASE,
        oldBackupFile,
        { archiveFs: env.archiveFs }
      );
      expect(summary.requiresPostRestoreSync).toBe(true);
      expect(env.ledger.getSettings().postRestoreSyncRequired).toBe(true);

      // Both newer local payments remain intact
      expect(env.ledger.getTransfer('tr_s11_newer_done')?.status).toBe('COMPLETED');
      expect(env.ledger.getTransfer('tr_s11_newer_pending')?.status).toBe('UNKNOWN_PENDING_RECONCILE');

      // prepareBatch hard-blocks re-paying newer invoices
      const invDone = makeInvoice({
        portalAccountId: accountId,
        consumptionId: locId,
        invoiceId: 'inv_s11_new1',
        invoiceNumber: 'SYN-11002'
      });
      const invPending = makeInvoice({
        portalAccountId: accountId,
        consumptionId: locId,
        invoiceId: 'inv_s11_new2',
        invoiceNumber: 'SYN-11003'
      });
      env.ledger.replaceInvoicesForAccount(accountId, [invDone, invPending]);
      const { orchestrator } = createOrchestratorWithMocks(env);
      const previews = orchestrator.prepareBatch([invDone.id, invPending.id]);
      expect(previews[0]!.hardBlocks.length).toBeGreaterThan(0);
      expect(previews[1]!.hardBlocks.length).toBeGreaterThan(0);
    } finally {
      env.close();
    }
  });

  // 12. Interruption & disk-full (ENOSPC) rollback during staging AND during SQLite merge
  it('12. [native macOS FS + simulated ENOSPC] rolls back cleanly on ENOSPC during staging and during SQLite merge, preserving DB and pre-existing Dovezi/, deleting newly copied files, keeping WAL snapshot, and removing staging dir', () => {
    const src = createDeviceEnv('s12-src');
    const dst = createDeviceEnv('s12-dst');
    try {
      const { accountId, locId } = seedBaseAccountAndLocation(src);
      for (const n of [1, 2]) {
        const pdf = writeArchivedPdfForTransfer(src, {
          tag: `s12-pdf-${n}`,
          issueDate: '2026-12-12',
          locationName: 'Biserica Sintetica Alfa',
          providerName: 'FURNIZOR SINTETIC SRL',
          invoiceNumber: `SYN-1200${n}`,
          bankOrderId: `DR_S12_00${n}`
        });
        src.ledger.createTransfer({
          id: `tr_s12_${n}`,
          batchId: null,
          portalAccountId: accountId,
          consumptionId: locId,
          invoiceId: `inv_s12_${n}`,
          invoiceNumber: `SYN-1200${n}`,
          locationName: 'Biserica Sintetica Alfa',
          providerName: 'FURNIZOR SINTETIC SRL',
          issueDate: '2026-12-12',
          amountBani: '10000',
          sourceIban: SYNTH_SOURCE_IBAN,
          destinationIban: MUNTENIA_CONFERENCE_IBAN,
          beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
          paymentReference: `FURNIZOR/8801/SYN-1200${n}`,
          referenceCompacted: false,
          status: 'COMPLETED',
          archivedPdfPath: pdf.archivedPath,
          pdfSha256: pdf.sha256,
          pdfSizeBytes: pdf.sizeBytes
        });
      }

      const backupFile = join(src.rootDir, 'two-docs-v2.muntenia-backup');
      src.backupCrypto.exportEncrypted(src.ledger, SYNTH_PASSPHRASE, backupFile, {
        mode: 'full',
        archiveFs: src.archiveFs
      });

      // Seed a pre-existing file in dst Dovezi/ + pre-existing row in dst SQLite
      seedBaseAccountAndLocation(dst, { accountId: 'acct_existing', locId: 'loc_existing' });
      const existingPdf = writeArchivedPdfForTransfer(dst, {
        tag: 's12-existing-keep',
        issueDate: '2026-12-01',
        locationName: 'Biserica Existenta',
        providerName: 'FURNIZOR EXISTENT',
        invoiceNumber: 'EX-0001',
        bankOrderId: 'DR_EX_001'
      });
      const baselineDovezi = snapshotDoveziHashes(dst.archiveFs.getArchiveRoot!());
      const baselineTransfers = dst.ledger.listTransfers();
      const stagingParent = join(dst.userDataDir, 'staging');

      // Phase A: Simulated ENOSPC during staging write
      fsFaultHooks.onWriteFileSync = (filePath) => {
        if (filePath.includes('restore-staging') || filePath.includes('staging')) {
          throw makeEnospcError('staging write');
        }
      };
      expect(() =>
        dst.backupCrypto.importEncryptedMerge(dst.ledger, SYNTH_PASSPHRASE, backupFile, {
          archiveFs: dst.archiveFs
        })
      ).toThrow(/ENOSPC|spațiu/i);
      fsFaultHooks.onWriteFileSync = undefined;

      expect(dst.ledger.listTransfers()).toEqual(baselineTransfers);
      expect(snapshotDoveziHashes(dst.archiveFs.getArchiveRoot!())).toEqual(baselineDovezi);
      expect(existsSync(existingPdf.archivedPath)).toBe(true);
      expect(
        readdirSync(dst.backupsDir).filter((n) => n.startsWith('restore-staging-'))
      ).toHaveLength(0);
      if (existsSync(stagingParent)) {
        const leftoverRestoreDirs = readdirSync(stagingParent).filter((n) => n.includes('restore'));
        expect(leftoverRestoreDirs).toHaveLength(0);
      }

      // Phase B: Simulated ENOSPC during SQLite merge (after files were copied to Dovezi/)
      const origMerge = dst.ledger.mergeBackupPayload.bind(dst.ledger);
      vi.spyOn(dst.ledger, 'mergeBackupPayload').mockImplementationOnce((payload, opts) => {
        void payload;
        void opts;
        throw makeEnospcError('sqlite merge');
      });

      expect(() =>
        dst.backupCrypto.importEncryptedMerge(dst.ledger, SYNTH_PASSPHRASE, backupFile, {
          archiveFs: dst.archiveFs
        })
      ).toThrow(/ENOSPC|spațiu/i);

      // WAL snapshot must still exist for safety
      const snapshots = readdirSync(dst.backupsDir).filter(
        (f) => f.startsWith('pre-restore-') && f.endsWith('.sqlite')
      );
      expect(snapshots.length).toBeGreaterThanOrEqual(1);

      // Pre-existing DB state & Dovezi/ preserved; newly copied files rolled back
      expect(dst.ledger.listTransfers()).toEqual(baselineTransfers);
      expect(snapshotDoveziHashes(dst.archiveFs.getArchiveRoot!())).toEqual(baselineDovezi);
      expect(existsSync(existingPdf.archivedPath)).toBe(true);
      expect(
        readdirSync(dst.backupsDir).filter((n) => n.startsWith('restore-staging-'))
      ).toHaveLength(0);
      if (existsSync(stagingParent)) {
        const leftoverRestoreDirs = readdirSync(stagingParent).filter((n) => n.includes('restore'));
        expect(leftoverRestoreDirs).toHaveLength(0);
      }

      // Restore spy so sanity check works
      void origMerge;
    } finally {
      src.close();
      dst.close();
    }
  });

  // 13. Concurrency: backupPreview / backupExport / backupImport vs payment/sync + async-dialog race
  it('13. [IPC concurrency harness] blocks backupPreview/backupExport/backupImport during payment or sync, blocks payment/sync during restore, and closes async-dialog races', async () => {
    const h = createIpcConcurrencyHarness();
    try {
      // A. While payment is running -> backupPreview, backupExport, backupImport MUST reject
      h.setOrchestratorRunning(true);
      await expect(
        h.invoke(IPC_CHANNELS.backupPreview, { passphrase: SYNTH_PASSPHRASE })
      ).rejects.toThrow();
      await expect(
        h.invoke(IPC_CHANNELS.backupExport, { passphrase: SYNTH_PASSPHRASE, mode: 'full' })
      ).rejects.toThrow();
      await expect(
        h.invoke(IPC_CHANNELS.backupImport, { passphrase: SYNTH_PASSPHRASE })
      ).rejects.toThrow();
      h.setOrchestratorRunning(false);

      // B. While sync is active -> backupPreview, backupExport, backupImport MUST reject
      const syncGate = createDeferred<Awaited<ReturnType<typeof h.portalAdapter.syncAll>>>();
      h.portalAdapter.syncAll.mockImplementationOnce(() => syncGate.promise);
      const syncPromise = h.invoke(IPC_CHANNELS.portalSyncInvoices, {});
      await Promise.resolve();

      await expect(
        h.invoke(IPC_CHANNELS.backupPreview, { passphrase: SYNTH_PASSPHRASE })
      ).rejects.toThrow();
      await expect(
        h.invoke(IPC_CHANNELS.backupExport, { passphrase: SYNTH_PASSPHRASE, mode: 'full' })
      ).rejects.toThrow();
      await expect(
        h.invoke(IPC_CHANNELS.backupImport, { passphrase: SYNTH_PASSPHRASE })
      ).rejects.toThrow();

      syncGate.resolve({
        portalAccountId: 'acct_synth_1',
        anafSyncAt: '2026-12-25 10:00:00',
        dashboardTotalBani: '0',
        locations: [],
        invoices: []
      });
      await syncPromise;

      // C. While backupImport merge runs -> payment & sync MUST reject
      const mergeGate = createDeferred<BackupImportSummary>();
      h.backupCrypto.importEncryptedMerge.mockImplementationOnce(
        () => mergeGate.promise as unknown as BackupImportSummary
      );
      const importPromise = h.invoke(IPC_CHANNELS.backupImport, {
        passphrase: SYNTH_PASSPHRASE
      });
      await Promise.resolve();
      await Promise.resolve();

      await expect(h.invoke(IPC_CHANNELS.portalSyncInvoices, {})).rejects.toThrow();
      await expect(
        h.invoke(IPC_CHANNELS.bankStartBatch, {
          invoiceRecordIds: ['acct_synth_1:loc_101:inv_101'],
          sourceIban: SYNTH_SOURCE_IBAN,
          allowDuplicateSiblings: false,
          confirmedWarnings: true,
          expectedPreviews: [
            {
              invoiceRecordId: 'acct_synth_1:loc_101:inv_101',
              amountBani: '42000',
              destinationIban: MUNTENIA_CONFERENCE_IBAN,
              paymentReference: 'FURNIZOR/8801/SYN-0101',
              beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
              issueDate: '2026-12-10'
            }
          ]
        })
      ).rejects.toThrow();

      mergeGate.resolve({
        imported: true,
        safetySnapshotPath: '/tmp/synth/snap.sqlite',
        locationsMerged: 1,
        transfersInserted: 0,
        transfersUpdated: 0,
        transfersProtectedKept: 1,
        warnings: []
      });
      await expect(importPromise).resolves.toMatchObject({ imported: true });

      // D. Async-dialog race on backupExport when payment starts while save dialog is open
      const savePickerGate = createDeferred<string | null>();
      h.osActions.pickBackupSavePath.mockImplementationOnce(() => savePickerGate.promise);
      const exportPromise = h.invoke(IPC_CHANNELS.backupExport, {
        passphrase: SYNTH_PASSPHRASE,
        mode: 'full'
      });
      await Promise.resolve();
      h.setOrchestratorRunning(true);
      savePickerGate.resolve('/tmp/synth/race-export.muntenia-backup');
      await expect(exportPromise).rejects.toThrow();
      expect(h.backupCrypto.exportEncrypted).not.toHaveBeenCalled();
      h.setOrchestratorRunning(false);

      // E. Async-dialog race on backupPreview when payment starts while open dialog is open
      const previewPickerGate = createDeferred<string | null>();
      h.osActions.pickBackupOpenPath.mockImplementationOnce(() => previewPickerGate.promise);
      const previewPromise = h.invoke(IPC_CHANNELS.backupPreview, {
        passphrase: SYNTH_PASSPHRASE
      });
      await Promise.resolve();
      h.setOrchestratorRunning(true);
      previewPickerGate.resolve('/tmp/synth/race-preview.muntenia-backup');
      await expect(previewPromise).rejects.toThrow();
      expect(h.backupCrypto.previewImport).not.toHaveBeenCalled();
      h.setOrchestratorRunning(false);
    } finally {
      h.unregister();
    }
  });

  // 14. Post-restore D05 recovery without duplicate payment
  it('14. [native macOS FS + mocked adapters] fails retryPortalUpload with MISSING_LOCAL_PDF after metadata-only restore and recovers via recoverMissingArchivedPdf with 0 georgeAdapter calls', async () => {
    const src = createDeviceEnv('s14-src');
    const dst = createDeviceEnv('s14-dst');
    try {
      const { accountId, locId } = seedBaseAccountAndLocation(src);
      src.ledger.createTransfer({
        id: 'tr_s14_1',
        batchId: null,
        portalAccountId: accountId,
        consumptionId: locId,
        invoiceId: 'inv_s14_1',
        invoiceNumber: 'SYN-14001',
        locationName: 'Biserica Sintetica Alfa',
        providerName: 'FURNIZOR SINTETIC SRL',
        issueDate: '2026-12-14',
        amountBani: '42000',
        sourceIban: SYNTH_SOURCE_IBAN,
        destinationIban: MUNTENIA_CONFERENCE_IBAN,
        beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
        paymentReference: 'FURNIZOR/8801/SYN-14001',
        referenceCompacted: false,
        status: 'PARTIAL_FAILED_PORTAL',
        archivedPdfPath: null,
        pdfSha256: 'c'.repeat(64),
        pdfSizeBytes: 2048,
        bankConfirmedAt: '2026-12-14T12:00:00.000Z'
      });

      const backupFile = join(src.rootDir, 'd05-meta.muntenia-backup');
      src.backupCrypto.exportEncrypted(src.ledger, SYNTH_PASSPHRASE, backupFile, {
        mode: 'metadata_only',
        archiveFs: src.archiveFs
      });

      // Restore on fresh device (no PDF present)
      dst.backupCrypto.importEncryptedMerge(dst.ledger, SYNTH_PASSPHRASE, backupFile, {
        archiveFs: dst.archiveFs
      });
      dst.vault.setPortalPassword(accountId, SYNTH_PORTAL_PASS);
      const restoredInv = makeInvoice({
        portalAccountId: accountId,
        consumptionId: locId,
        invoiceId: 'inv_s14_1',
        invoiceNumber: 'SYN-14001'
      });
      dst.ledger.replaceInvoicesForAccount(accountId, [restoredInv]);

      const { orchestrator, georgeAdapter, portalAdapter } = createOrchestratorWithMocks(dst);

      // Step 1: retryPortalUpload MUST reject safely and persist MISSING_LOCAL_PDF
      await expect(orchestrator.retryPortalUpload('tr_s14_1')).rejects.toThrow(
        /Lipsește fișierul PDF local verificat/
      );
      const afterRetry = dst.ledger.getTransfer('tr_s14_1')!;
      expect(afterRetry.status).toBe('PARTIAL_FAILED_PORTAL');
      expect(afterRetry.lastErrorCode).toBe('MISSING_LOCAL_PDF');
      expect(portalAdapter.uploadPaymentProof).not.toHaveBeenCalled();
      expect(georgeAdapter.openBankSession).not.toHaveBeenCalled();
      expect(georgeAdapter.executeSingleTransfer).not.toHaveBeenCalled();
      expect(georgeAdapter.captureOrderPdf).not.toHaveBeenCalled();

      // Step 2: recoverMissingArchivedPdf validates, archives, uploads -> PORTAL_UPLOADED with 0 george calls
      const replacementPdf = join(dst.rootDir, 'replacement-d05.pdf');
      const replacementBytes = makeValidPdfBuffer('s14-replacement');
      writeFileSync(replacementPdf, replacementBytes);

      const recovered = await orchestrator.recoverMissingArchivedPdf!({
        transferId: 'tr_s14_1',
        filePath: replacementPdf,
        visualConfirmed: true
      });
      expect(recovered.status).toBe('PORTAL_UPLOADED');
      expect(recovered.archivedPdfPath && existsSync(recovered.archivedPdfPath)).toBe(true);
      expect(recovered.pdfSha256).toBe(sha256Hex(replacementBytes));
      expect(recovered.portalBlobId).toBe('blob_synth_recovered_1');
      expect(portalAdapter.uploadPaymentProof).toHaveBeenCalledTimes(1);

      // ZERO calls to any BCR George adapter method
      expect(georgeAdapter.discoverSourceAccounts).not.toHaveBeenCalled();
      expect(georgeAdapter.openBankSession).not.toHaveBeenCalled();
      expect(georgeAdapter.closeBankSession).not.toHaveBeenCalled();
      expect(georgeAdapter.executeSingleTransfer).not.toHaveBeenCalled();
      expect(georgeAdapter.captureOrderPdf).not.toHaveBeenCalled();
      expect(georgeAdapter.reconcileOrder).not.toHaveBeenCalled();
    } finally {
      src.close();
      dst.close();
    }
  });
});
