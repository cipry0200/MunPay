import { describe, expect, it, vi } from 'vitest';
import {
  IPC_CHANNELS,
  RecoverMissingPdfSchema,
  StartBatchSchema
} from '../src/shared/ipc-contracts';
import { registerIpcHandlers, type IpcHandlerDeps } from '../src/main/ipc/handlers';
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
import type { PaymentOrchestrator } from '../src/main/core/payment-orchestrator';

const SYNTH_IBAN_A = 'RO49AAAA1B31007593840000';
const SYNTH_IBAN_B = 'RO09BCYP0000001234567890';

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeSyntheticSettings(): AppSettings {
  return {
    defaultSourceIban: SYNTH_IBAN_B,
    defaultSourceLabel: 'Cont sintetic RON',
    allowedConferenceIbans: [SYNTH_IBAN_A],
    amountWarningBani: '50000',
    amountHardBlockBani: '1500000',
    whatsappMode: 'wa_me_manual',
    whatsappAutoSendTosAccepted: false,
    customBrowserPath: '',
    remoteManifestEnabled: true,
    remoteManifestUrl: '',
    proofTemplateTu: 'Salut {{casier}}',
    proofTemplatePolite: 'Buna ziua {{casier}}',
    reimbursementTemplateTu: 'Salut {{casier}} decont',
    reimbursementTemplatePolite: 'Buna ziua {{casier}} decont',
    hasStoredGeorgeUserId: true,
    hasCompletedOnboarding: true,
    manifestVersion: '1.0.0-test',
    manifestGeorgeReady: true
  };
}

function makeSyntheticTransfer(overrides?: Partial<PaymentTransfer>): PaymentTransfer {
  const now = '2026-12-25T10:00:00.000Z';
  return {
    id: 'tr_synth_1',
    batchId: null,
    portalAccountId: 'acct_synth_1',
    consumptionId: '101',
    invoiceId: 'inv_101',
    invoiceNumber: 'SYN-0001',
    locationName: 'Locatie Sintetica 1',
    providerName: 'FURNIZOR TEST SRL',
    issueDate: '2026-12-10',
    amountBani: '42000',
    currency: 'RON',
    sourceIban: SYNTH_IBAN_B,
    destinationIban: SYNTH_IBAN_A,
    beneficiaryName: 'BENEFICIAR TEST',
    paymentReference: 'FURNIZOR TEST SRL/1001/SYN-0001',
    referenceCompacted: false,
    status: 'PORTAL_UPLOADED',
    bankOrderId: 'DR00000000000001',
    balanceBeforeBani: '500000',
    balanceAfterBani: '458000',
    preSubmitOrderIds: [],
    proofSource: 'george_cdp',
    proofVerificationMethod: 'official_modal_dom_verified',
    stagingPdfPath: null,
    archivedPdfPath: '/tmp/synth/proof.pdf',
    pdfSha256: 'abc123',
    pdfSizeBytes: 12000,
    portalBlobId: 'blob_1',
    portalVerifiedAt: now,
    whatsappMode: null,
    whatsappAckAt: null,
    bankConfirmedAt: now,
    submittedAt: now,
    pushExpiresAt: null,
    lastErrorCode: null,
    lastErrorMessageRo: null,
    lastErrorTechnical: null,
    createdAt: now,
    updatedAt: now,
    ...overrides
  };
}

function makeSyntheticInvoice(): InvoiceRecord {
  return {
    id: 'acct_synth_1:101:inv_101',
    portalAccountId: 'acct_synth_1',
    consumptionId: '101',
    invoiceId: 'inv_101',
    locationName: 'Locatie Sintetica 1',
    providerName: 'FURNIZOR TEST SRL',
    cif: 'RO12345678',
    invoiceNumber: 'SYN-0001',
    referintaConferinta: '1001',
    issueDate: '2026-12-10',
    dueDate: '2026-12-28',
    sumaBani: '42000',
    paidAmountBani: '0',
    remainingBani: '42000',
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
    destinationIban: SYNTH_IBAN_A,
    payEnabled: true,
    activeTransferId: null,
    activeTransferStatus: null,
    updatedAt: '2026-12-25T10:00:00.000Z'
  };
}

function makeValidStartBatchInput() {
  return {
    invoiceRecordIds: ['acct_synth_1:101:inv_101'],
    sourceIban: SYNTH_IBAN_B,
    allowDuplicateSiblings: false,
    confirmedWarnings: true,
    expectedPreviews: [
      {
        invoiceRecordId: 'acct_synth_1:101:inv_101',
        amountBani: '42000',
        destinationIban: SYNTH_IBAN_A,
        paymentReference: 'FURNIZOR TEST SRL/1001/SYN-0001',
        beneficiaryName: 'BENEFICIAR TEST',
        issueDate: '2026-12-10'
      }
    ]
  };
}

function createHarness() {
  const handlers = new Map<string, (event: unknown, arg?: unknown) => Promise<unknown>>();
  let orchestratorRunning = false;
  let registeredExternalBusyCheck: (() => void) | null = null;

  const account: PortalAccount = {
    id: 'acct_synth_1',
    label: 'Cont Sintetic',
    email: 'test@example.invalid',
    kind: 'biserici',
    hasStoredPassword: true,
    lastSyncAt: null,
    lastAnafSyncAt: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z'
  };

  const location: ChurchLocation = {
    portalAccountId: 'acct_synth_1',
    consumptionId: '101',
    name: 'Locatie Sintetica 1',
    iban: SYNTH_IBAN_A,
    payEnabled: true,
    payOpEnabled: false,
    rule: 'BANK_TRANSFER',
    cashierName: 'Casier Test',
    cashierPhoneE164: '+40700000001',
    formality: 'tu',
    sendReimbursementTemplate: false,
    dashboardBalanceBani: '42000',
    computedBalanceBani: '42000',
    balanceReconciled: true,
    lastSyncAt: null,
    updatedAt: '2026-12-01T00:00:00.000Z'
  };

  const settings = makeSyntheticSettings();
  const invoice = makeSyntheticInvoice();
  const transfer = makeSyntheticTransfer();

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
    electronVersion: '37.10.3',
    nodeVersion: '22.21.1',
    browserStatus,
    manifestVersion: '1.0.0-test',
    manifestSource: 'bundled',
    attentionCount: 0,
    recentEvents: [],
    redactedText: 'redacted'
  };

  const batchResult: BatchRunProgress = {
    batchId: 'batch_synth_1',
    phase: 'completed',
    activeIndex: 0,
    totalCount: 1,
    stopAfterCurrentRequested: false,
    items: [
      {
        transferId: transfer.id,
        invoiceRecordId: invoice.id,
        invoiceNumber: invoice.invoiceNumber,
        locationName: invoice.locationName,
        providerName: invoice.providerName,
        amountBani: invoice.remainingBani,
        status: 'COMPLETED',
        step: 'done',
        messageRo: 'Finalizat',
        archivedPdfPath: transfer.archivedPdfPath,
        errorCode: null
      }
    ],
    headlineRo: 'Finalizat',
    detailRo: 'Finalizat',
    updatedAt: '2026-12-25T10:00:00.000Z'
  };

  const manualCommitResult: ManualAttachCommitResult = {
    transfer,
    portalUploaded: true,
    whatsappReady: false,
    whatsappMode: 'wa_me_manual',
    waMeUrl: null,
    whatsappMessageText: null
  };

  const manualInspection: ManualPdfInspection = {
    sourcePath: '/tmp/synth/manual.pdf',
    sizeBytes: 12000,
    mimeType: 'application/pdf',
    isImage: false,
    wasDownscaled: false,
    downscaledPath: null,
    hasTextLayer: true,
    extractedTextSample: 'ok',
    matchesAmount: true,
    matchesInvoiceNumber: true,
    matchesIban: true,
    detectedAmountHint: '420,00 RON',
    contradictions: [],
    previewDataUrl: null,
    requiresVisualConfirmation: false
  };

  const ledger = {
    open: vi.fn(),
    close: vi.fn(),
    createWalSnapshot: vi.fn(() => '/tmp/synth/snap.sqlite'),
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
    deleteFailedTransfer: vi.fn(() => true),
    deleteAllNonExecutedTransfers: vi.fn(() => 2),
    pruneSupersededFailedAttempts: vi.fn(() => 0),
    appendAuditEvent: vi.fn(),
    getSettings: vi.fn(() => ({ ...settings })),
    updateSettings: vi.fn((patch: Partial<AppSettings>) => ({ ...settings, ...patch })),
    exportBackupPayload: vi.fn(),
    mergeBackupPayload: vi.fn()
  };

  const vault = {
    initAfterAppReady: vi.fn(),
    isAvailable: vi.fn(() => true),
    needsReauth: vi.fn(() => false),
    setPortalPassword: vi.fn(),
    getPortalPassword: vi.fn(() => 'synth-pass'),
    hasPortalPassword: vi.fn(() => true),
    deletePortalPassword: vi.fn(),
    deletePortalCookies: vi.fn(),
    setGeorgeUserId: vi.fn(),
    getGeorgeUserId: vi.fn(() => 'SYNTHUSER1'),
    hasGeorgeUserId: vi.fn(() => true),
    clearGeorgeUserId: vi.fn()
  };

  const backupSummary: BackupImportSummary = {
    imported: true,
    safetySnapshotPath: '/tmp/synth/pre-import.sqlite',
    locationsMerged: 1,
    transfersInserted: 0,
    transfersUpdated: 0,
    transfersProtectedKept: 1,
    warnings: []
  };

  const backupCrypto = {
    encryptToFile: vi.fn(),
    decryptFromFile: vi.fn(),
    exportEncrypted: vi.fn(() => ({
      exported: true,
      filePath: '/tmp/synth/out.muntenia-backup',
      recordCount: 1,
      locationCount: 1
    })),
    importEncryptedMerge: vi.fn(() => backupSummary)
  };

  const browserSupervisor = {
    discoverBrowser: vi.fn(() => browserStatus),
    launchProfile: vi.fn(),
    closeProfile: vi.fn(),
    closeAll: vi.fn(),
    isProfileActive: vi.fn(() => false)
  };

  const selectorManifest = {
    getManifest: vi.fn(() => ({ george: { phase0Pending: false } }) as never),
    getSourceInfo: vi.fn(() => ({ version: '1.0.0-test', source: 'bundled' as const })),
    refreshFromRemote: vi.fn(),
    verifyRawManifest: vi.fn(),
    setRemoteEnabled: vi.fn()
  };

  const portalAdapter = {
    syncAll: vi.fn(async () => ({
      portalAccountId: account.id,
      anafSyncAt: '2026-12-25 10:00:00',
      dashboardTotalBani: '42000',
      locations: [
        {
          consumptionId: '101',
          name: location.name,
          iban: SYNTH_IBAN_A,
          payEnabled: true,
          payOpEnabled: false,
          dashboardBalanceBani: '42000',
          computedBalanceBani: '42000',
          balanceReconciled: true,
          recordsTotal: 1,
          fetchedCount: 1,
          truncated: false
        }
      ],
      invoices: [invoice]
    })),
    getInvoiceLines: vi.fn(async () => [
      { description: 'Linie test', quantity: '1', unitPrice: '420,00', total: '420,00', vat: '19%' }
    ]),
    uploadPaymentProof: vi.fn(),
    verifyInvoicePaidWithProof: vi.fn()
  };

  const georgeAdapter = {
    discoverSourceAccounts: vi.fn(async (): Promise<SourceAccountInfo[]> => [
      {
        iban: SYNTH_IBAN_B,
        label: 'Cont sintetic RON',
        currency: 'RON',
        availableBalanceBani: '500000',
        isDefault: true
      }
    ]),
    openBankSession: vi.fn(),
    closeBankSession: vi.fn(),
    executeSingleTransfer: vi.fn(),
    captureOrderPdf: vi.fn(),
    reconcileOrder: vi.fn()
  };

  const manualAttachAdapter = {
    inspectPdfOrImage: vi.fn(async () => manualInspection),
    copyAndPrepareProof: vi.fn()
  };

  const whatsappMessenger = {
    checkWebSession: vi.fn(async (): Promise<WhatsAppSessionStatus> => ({
      mode: 'web_cdp_auto',
      state: 'connected',
      messageRo: 'Conectat'
    })),
    buildWaMeUrl: vi.fn(() => 'https://wa.me/40700000001'),
    sendProof: vi.fn()
  };

  const preview: PreparedPaymentPreview = {
    invoiceRecordId: invoice.id,
    portalAccountId: invoice.portalAccountId,
    consumptionId: invoice.consumptionId,
    invoiceId: invoice.invoiceId,
    invoiceNumber: invoice.invoiceNumber,
    locationName: invoice.locationName,
    providerName: invoice.providerName,
    issueDate: invoice.issueDate,
    amountBani: invoice.remainingBani,
    sourceIban: SYNTH_IBAN_B,
    destinationIban: SYNTH_IBAN_A,
    beneficiaryName: 'BENEFICIAR TEST',
    paymentReference: 'FURNIZOR TEST SRL/1001/SYN-0001',
    referenceCompacted: false,
    exceedsReferenceLimit: false,
    exceedsWarningCeiling: false,
    exceedsHardBlockCeiling: false,
    cashierName: 'Casier Test',
    cashierPhoneE164: '+40700000001',
    whatsappPreviewText: 'Salut',
    whatsappBlockedReason: null,
    warnings: [],
    hardBlocks: []
  };

  const orchestrator = {
    isRunning: vi.fn(() => orchestratorRunning),
    getActiveBatch: vi.fn(() => (orchestratorRunning ? batchResult : null)),
    requestStopAfterCurrent: vi.fn(),
    prepareBatch: vi.fn(() => [preview]),
    startBatch: vi.fn(async () => batchResult),
    autoReconcileTransfer: vi.fn(async () => transfer),
    manualResolveReconcile: vi.fn(async () => transfer),
    retryPdfCapture: vi.fn(async () => transfer),
    retryPortalUpload: vi.fn(async () => transfer),
    recoverMissingArchivedPdf: vi.fn(async () => transfer),
    commitManualAttach: vi.fn(async () => manualCommitResult),
    portalAlreadyPaidCashierOnly: vi.fn(async () => manualCommitResult),
    sendWhatsAppForTransfer: vi.fn(async () => transfer),
    markCashierNotified: vi.fn(() => ({ ...transfer, status: 'COMPLETED' as const }))
  };

  const redactor = {
    record: vi.fn(),
    redactString: vi.fn((s: string) => s),
    buildReport: vi.fn(() => diagReport),
    registerSensitiveValue: vi.fn()
  };

  const osActions = {
    pickProofFile: vi.fn(async () => '/tmp/synth/picked.pdf'),
    pickBackupSavePath: vi.fn(async () => '/tmp/synth/save.muntenia-backup'),
    pickBackupOpenPath: vi.fn(async () => '/tmp/synth/open.muntenia-backup'),
    openPdf: vi.fn(async () => undefined),
    revealFile: vi.fn(async () => undefined),
    openExternal: vi.fn(async () => undefined),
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
    ledger: ledger as unknown as IpcHandlerDeps['ledger'],
    vault: vault as unknown as IpcHandlerDeps['vault'],
    backupCrypto: backupCrypto as unknown as IpcHandlerDeps['backupCrypto'],
    browserSupervisor: browserSupervisor as unknown as IpcHandlerDeps['browserSupervisor'],
    selectorManifest: selectorManifest as unknown as IpcHandlerDeps['selectorManifest'],
    portalAdapter: portalAdapter as unknown as IpcHandlerDeps['portalAdapter'],
    georgeAdapter: georgeAdapter as unknown as IpcHandlerDeps['georgeAdapter'],
    manualAttachAdapter: manualAttachAdapter as unknown as IpcHandlerDeps['manualAttachAdapter'],
    whatsappMessenger: whatsappMessenger as unknown as IpcHandlerDeps['whatsappMessenger'],
    orchestrator: orchestrator as unknown as PaymentOrchestrator,
    redactor: redactor as unknown as IpcHandlerDeps['redactor'],
    osActions,
    onCloseGuardResponse: vi.fn(),
    onRegisterExternalBusyCheck: (fn) => {
      registeredExternalBusyCheck = fn;
    }
  };

  const unregister = registerIpcHandlers(deps);

  async function invoke<T = unknown>(channel: string, arg?: unknown): Promise<T> {
    const fn = handlers.get(channel);
    if (!fn) throw new Error(`Missing handler for channel ${channel}`);
    return (await fn({}, arg)) as T;
  }

  return {
    invoke,
    unregister,
    setOrchestratorRunning: (val: boolean) => {
      orchestratorRunning = val;
    },
    getExternalBusyCheck: () => registeredExternalBusyCheck,
    ledger,
    vault,
    backupCrypto,
    portalAdapter,
    georgeAdapter,
    whatsappMessenger,
    orchestrator,
    osActions
  };
}

describe('StartBatchSchema & RecoverMissingPdfSchema validation', () => {
  it('accepts complete, unique expectedPreviews with optional beneficiaryName and issueDate', () => {
    const parsed = StartBatchSchema.parse({
      invoiceRecordIds: ['acct_1:10:inv_1', 'acct_1:10:inv_2'],
      sourceIban: 'RO09 BCYP 0000 0012 3456 7890',
      confirmedWarnings: true,
      expectedPreviews: [
        {
          invoiceRecordId: 'acct_1:10:inv_2',
          amountBani: '13500',
          destinationIban: 'RO49 AAAA 1B31 0075 9384 0000',
          paymentReference: 'REF/1001/2',
          beneficiaryName: 'BENEFICIAR TEST',
          issueDate: '2026-12-11'
        },
        {
          invoiceRecordId: 'acct_1:10:inv_1',
          amountBani: '42000',
          destinationIban: SYNTH_IBAN_A,
          paymentReference: 'REF/1001/1'
        }
      ]
    });
    expect(parsed.sourceIban).toBe(SYNTH_IBAN_B);
    expect(parsed.expectedPreviews[0]?.destinationIban).toBe(SYNTH_IBAN_A);
    expect(parsed.expectedPreviews[0]?.beneficiaryName).toBe('BENEFICIAR TEST');
    expect(parsed.expectedPreviews[0]?.issueDate).toBe('2026-12-11');
  });

  it('rejects omitted, empty, wrong-length, mismatched-set, or duplicate expectedPreviews', () => {
    const base = makeValidStartBatchInput();

    // Omitted expectedPreviews
    const { expectedPreviews: _omitted, ...withoutPreviews } = base;
    expect(StartBatchSchema.safeParse(withoutPreviews).success).toBe(false);

    // Empty expectedPreviews
    expect(StartBatchSchema.safeParse({ ...base, expectedPreviews: [] }).success).toBe(false);

    // Wrong length (2 invoiceRecordIds, 1 preview)
    expect(
      StartBatchSchema.safeParse({
        ...base,
        invoiceRecordIds: ['acct_synth_1:101:inv_101', 'acct_synth_1:101:inv_102']
      }).success
    ).toBe(false);

    // Mismatched ID set
    expect(
      StartBatchSchema.safeParse({
        ...base,
        expectedPreviews: [
          {
            ...base.expectedPreviews[0]!,
            invoiceRecordId: 'acct_synth_1:101:inv_999'
          }
        ]
      }).success
    ).toBe(false);

    // Duplicate invoiceRecordIds
    expect(
      StartBatchSchema.safeParse({
        ...base,
        invoiceRecordIds: ['acct_synth_1:101:inv_101', 'acct_synth_1:101:inv_101'],
        expectedPreviews: [base.expectedPreviews[0]!, base.expectedPreviews[0]!]
      }).success
    ).toBe(false);

    // Duplicate expectedPreviews[].invoiceRecordId (different invoiceRecordIds)
    expect(
      StartBatchSchema.safeParse({
        ...base,
        invoiceRecordIds: ['acct_synth_1:101:inv_101', 'acct_synth_1:101:inv_102'],
        expectedPreviews: [base.expectedPreviews[0]!, base.expectedPreviews[0]!]
      }).success
    ).toBe(false);
  });

  it('validates RecoverMissingPdfSchema strictly', () => {
    expect(
      RecoverMissingPdfSchema.safeParse({
        transferId: 'tr_synth_1',
        filePath: '/tmp/synth/recovered.pdf',
        visualConfirmed: true
      }).success
    ).toBe(true);
    expect(
      RecoverMissingPdfSchema.safeParse({
        transferId: '',
        filePath: '/tmp/synth/recovered.pdf',
        visualConfirmed: true
      }).success
    ).toBe(false);
  });
});

describe('IPC concurrency, bidirectional mutual exclusion & sensitive mutation locks', () => {
  it('blocks every protected mutation and exclusive handler while orchestrator.isRunning() is true', async () => {
    const h = createHarness();
    h.setOrchestratorRunning(true);

    const protectedCalls: Array<[string, () => Promise<unknown>]> = [
      [
        'portalSaveAccount',
        () =>
          h.invoke(IPC_CHANNELS.portalSaveAccount, {
            label: 'Test',
            email: 'test@example.invalid',
            password: 'secret',
            kind: 'biserici'
          })
      ],
      [
        'portalDeleteAccount',
        () => h.invoke(IPC_CHANNELS.portalDeleteAccount, { portalAccountId: 'acct_synth_1' })
      ],
      ['portalSyncInvoices', () => h.invoke(IPC_CHANNELS.portalSyncInvoices, {})],
      [
        'portalGetInvoiceLines',
        () =>
          h.invoke(IPC_CHANNELS.portalGetInvoiceLines, {
            portalAccountId: 'acct_synth_1',
            consumptionId: '101',
            month: '2026-12',
            invoiceNumber: 'SYN-0001'
          })
      ],
      [
        'locationUpdateConfig',
        () =>
          h.invoke(IPC_CHANNELS.locationUpdateConfig, {
            portalAccountId: 'acct_synth_1',
            consumptionId: '101',
            rule: 'BANK_TRANSFER',
            cashierName: 'Casier',
            cashierPhone: '0700000001',
            formality: 'tu',
            sendReimbursementTemplate: false
          })
      ],
      ['bankDiscoverSourceAccounts', () => h.invoke(IPC_CHANNELS.bankDiscoverSourceAccounts)],
      ['bankSaveGeorgeUserId', () => h.invoke(IPC_CHANNELS.bankSaveGeorgeUserId, { userId: 'NEWUSER9' })],
      ['bankStartBatch', () => h.invoke(IPC_CHANNELS.bankStartBatch, makeValidStartBatchInput())],
      ['transferAutoReconcile', () => h.invoke(IPC_CHANNELS.transferAutoReconcile, { transferId: 'tr_synth_1' })],
      [
        'transferManualResolve',
        () =>
          h.invoke(IPC_CHANNELS.transferManualResolve, {
            transferId: 'tr_synth_1',
            outcome: 'not_executed',
            userAttested: true
          })
      ],
      ['transferRetryPdfCapture', () => h.invoke(IPC_CHANNELS.transferRetryPdfCapture, { transferId: 'tr_synth_1' })],
      [
        'transferRetryPortalUpload',
        () => h.invoke(IPC_CHANNELS.transferRetryPortalUpload, { transferId: 'tr_synth_1' })
      ],
      [
        'transferRecoverMissingPdf',
        () =>
          h.invoke(IPC_CHANNELS.transferRecoverMissingPdf, {
            transferId: 'tr_synth_1',
            filePath: '/tmp/synth/recovered.pdf',
            visualConfirmed: true
          })
      ],
      ['transferDeleteFailed', () => h.invoke(IPC_CHANNELS.transferDeleteFailed, { transferId: 'tr_synth_1' })],
      ['transferClearFailed', () => h.invoke(IPC_CHANNELS.transferClearFailed)],
      [
        'manualCommitAttach',
        () =>
          h.invoke(IPC_CHANNELS.manualCommitAttach, {
            invoiceRecordId: 'acct_synth_1:101:inv_101',
            filePath: '/tmp/synth/manual.pdf',
            visualConfirmed: true,
            contradictionOverrideConfirmed: false
          })
      ],
      [
        'manualPortalAlreadyPaidCashierOnly',
        () =>
          h.invoke(IPC_CHANNELS.manualPortalAlreadyPaidCashierOnly, {
            invoiceRecordId: 'acct_synth_1:101:inv_101'
          })
      ],
      ['whatsappCheckSession', () => h.invoke(IPC_CHANNELS.whatsappCheckSession)],
      ['whatsappStartSend', () => h.invoke(IPC_CHANNELS.whatsappStartSend, { transferId: 'tr_synth_1' })],
      [
        'whatsappMarkCashierNotified',
        () => h.invoke(IPC_CHANNELS.whatsappMarkCashierNotified, { transferId: 'tr_synth_1' })
      ],
      ['backupImport', () => h.invoke(IPC_CHANNELS.backupImport, { passphrase: 'test-passphrase-123' })]
    ];

    for (const [name, call] of protectedCalls) {
      await expect(call(), `${name} must reject when orchestrator is running`).rejects.toThrow();
    }

    // Every single one of the 10 sensitive settings fields MUST reject while busy
    const sensitiveSettingPayloads: Array<Record<string, unknown>> = [
      { allowedConferenceIbans: [SYNTH_IBAN_A] },
      { amountWarningBani: '60000' },
      { amountHardBlockBani: '900000' },
      { defaultSourceIban: SYNTH_IBAN_B },
      { defaultSourceLabel: 'Alt cont' },
      { whatsappMode: 'web_cdp_auto' },
      { whatsappAutoSendTosAccepted: true },
      { customBrowserPath: '/usr/bin/chrome' },
      { remoteManifestEnabled: false },
      { remoteManifestUrl: 'https://example.invalid/manifest.json' }
    ];

    for (const payload of sensitiveSettingPayloads) {
      await expect(
        h.invoke(IPC_CHANNELS.settingsUpdate, payload),
        `settingsUpdate(${Object.keys(payload).join(',')}) must reject while busy`
      ).rejects.toThrow();
    }

    // Non-sensitive setting (e.g. template wording) still allowed
    await expect(
      h.invoke(IPC_CHANNELS.settingsUpdate, { proofTemplateTu: 'Salut {{casier}}!' })
    ).resolves.toBeDefined();

    expect(h.backupCrypto.importEncryptedMerge).not.toHaveBeenCalled();
    expect(h.orchestrator.startBatch).not.toHaveBeenCalled();
    expect(h.orchestrator.recoverMissingArchivedPdf).not.toHaveBeenCalled();
    h.unregister();
  });

  it('enforces bidirectional mutual exclusion while portalSyncInvoices is active', async () => {
    const h = createHarness();
    const syncGate = createDeferred<Awaited<ReturnType<typeof h.portalAdapter.syncAll>>>();
    h.portalAdapter.syncAll.mockImplementationOnce(() => syncGate.promise);

    const syncPromise = h.invoke(IPC_CHANNELS.portalSyncInvoices, {});
    await Promise.resolve();

    // Direct orchestrator external busy hook must throw while sync is running
    const externalCheck = h.getExternalBusyCheck();
    expect(externalCheck).toBeTruthy();
    expect(() => externalCheck!()).toThrow();

    // All orchestrator-mutating & sensitive ops reject while sync runs
    await expect(
      h.invoke(IPC_CHANNELS.bankStartBatch, makeValidStartBatchInput())
    ).rejects.toThrow();
    await expect(
      h.invoke(IPC_CHANNELS.transferAutoReconcile, { transferId: 'tr_synth_1' })
    ).rejects.toThrow();
    await expect(
      h.invoke(IPC_CHANNELS.transferManualResolve, {
        transferId: 'tr_synth_1',
        outcome: 'not_executed',
        userAttested: true
      })
    ).rejects.toThrow();
    await expect(
      h.invoke(IPC_CHANNELS.transferRetryPdfCapture, { transferId: 'tr_synth_1' })
    ).rejects.toThrow();
    await expect(
      h.invoke(IPC_CHANNELS.transferRetryPortalUpload, { transferId: 'tr_synth_1' })
    ).rejects.toThrow();
    await expect(
      h.invoke(IPC_CHANNELS.transferRecoverMissingPdf, {
        transferId: 'tr_synth_1',
        filePath: '/tmp/synth/recovered.pdf',
        visualConfirmed: true
      })
    ).rejects.toThrow();
    await expect(
      h.invoke(IPC_CHANNELS.manualCommitAttach, {
        invoiceRecordId: 'acct_synth_1:101:inv_101',
        filePath: '/tmp/synth/manual.pdf',
        visualConfirmed: true,
        contradictionOverrideConfirmed: false
      })
    ).rejects.toThrow();
    await expect(
      h.invoke(IPC_CHANNELS.manualPortalAlreadyPaidCashierOnly, {
        invoiceRecordId: 'acct_synth_1:101:inv_101'
      })
    ).rejects.toThrow();
    await expect(
      h.invoke(IPC_CHANNELS.whatsappStartSend, { transferId: 'tr_synth_1' })
    ).rejects.toThrow();
    await expect(
      h.invoke(IPC_CHANNELS.whatsappMarkCashierNotified, { transferId: 'tr_synth_1' })
    ).rejects.toThrow();
    await expect(
      h.invoke(IPC_CHANNELS.backupImport, { passphrase: 'test-passphrase-123' })
    ).rejects.toThrow();
    await expect(h.invoke(IPC_CHANNELS.bankDiscoverSourceAccounts)).rejects.toThrow();
    await expect(
      h.invoke(IPC_CHANNELS.portalGetInvoiceLines, {
        portalAccountId: 'acct_synth_1',
        consumptionId: '101',
        month: '2026-12',
        invoiceNumber: 'SYN-0001'
      })
    ).rejects.toThrow();

    // Release sync
    syncGate.resolve({
      portalAccountId: 'acct_synth_1',
      anafSyncAt: '2026-12-25 10:00:00',
      dashboardTotalBani: '42000',
      locations: [],
      invoices: []
    });
    await syncPromise;

    // Lock released cleanly
    expect(() => externalCheck!()).not.toThrow();
    await expect(
      h.invoke(IPC_CHANNELS.transferRecoverMissingPdf, {
        transferId: 'tr_synth_1',
        filePath: '/tmp/synth/recovered.pdf',
        visualConfirmed: true
      })
    ).resolves.toBeDefined();
    expect(h.orchestrator.recoverMissingArchivedPdf).toHaveBeenCalledTimes(1);
    h.unregister();
  });

  it('closes the async-dialog race on backupImport when payment or sync starts during file picker', async () => {
    // Race A: payment starts while pickBackupOpenPath() is pending
    const h1 = createHarness();
    const pickerGate1 = createDeferred<string | null>();
    h1.osActions.pickBackupOpenPath.mockImplementationOnce(() => pickerGate1.promise);

    const importPromise1 = h1.invoke(IPC_CHANNELS.backupImport, {
      passphrase: 'test-passphrase-123'
    });
    await Promise.resolve();

    // Payment begins while OS open-file dialog is still open
    h1.setOrchestratorRunning(true);
    pickerGate1.resolve('/tmp/synth/archive.muntenia-backup');

    await expect(importPromise1).rejects.toThrow();
    expect(h1.backupCrypto.importEncryptedMerge).not.toHaveBeenCalled();
    h1.unregister();

    // Race B: sync starts while pickBackupOpenPath() is pending
    const h2 = createHarness();
    const pickerGate2 = createDeferred<string | null>();
    const syncGate2 = createDeferred<Awaited<ReturnType<typeof h2.portalAdapter.syncAll>>>();
    h2.osActions.pickBackupOpenPath.mockImplementationOnce(() => pickerGate2.promise);
    h2.portalAdapter.syncAll.mockImplementationOnce(() => syncGate2.promise);

    const importPromise2 = h2.invoke(IPC_CHANNELS.backupImport, {
      passphrase: 'test-passphrase-123'
    });
    await Promise.resolve();

    const syncPromise2 = h2.invoke(IPC_CHANNELS.portalSyncInvoices, {});
    await Promise.resolve();

    pickerGate2.resolve('/tmp/synth/archive.muntenia-backup');
    await expect(importPromise2).rejects.toThrow();
    expect(h2.backupCrypto.importEncryptedMerge).not.toHaveBeenCalled();

    syncGate2.resolve({
      portalAccountId: 'acct_synth_1',
      anafSyncAt: '2026-12-25 10:00:00',
      dashboardTotalBani: '0',
      locations: [],
      invoices: []
    });
    await syncPromise2;
    h2.unregister();
  });

  it('blocks bankStartBatch, transferManualResolve, and sync while backupImport merge is executing', async () => {
    const h = createHarness();
    const mergeGate = createDeferred<BackupImportSummary>();
    h.backupCrypto.importEncryptedMerge.mockImplementationOnce(
      () => mergeGate.promise as unknown as BackupImportSummary
    );

    const importPromise = h.invoke(IPC_CHANNELS.backupImport, {
      passphrase: 'test-passphrase-123'
    });
    // Wait a tick for pickBackupOpenPath() to resolve and enter runExclusive('backup_import', ...)
    await Promise.resolve();
    await Promise.resolve();

    expect(() => h.getExternalBusyCheck()!()).toThrow();
    await expect(
      h.invoke(IPC_CHANNELS.bankStartBatch, makeValidStartBatchInput())
    ).rejects.toThrow();
    await expect(
      h.invoke(IPC_CHANNELS.transferManualResolve, {
        transferId: 'tr_synth_1',
        outcome: 'not_executed',
        userAttested: true
      })
    ).rejects.toThrow();
    await expect(h.invoke(IPC_CHANNELS.portalSyncInvoices, {})).rejects.toThrow();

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
    expect(() => h.getExternalBusyCheck()!()).not.toThrow();
    h.unregister();
  });

  it('serializes shared browser sessions (bank_session, whatsapp_session, portal_lines)', async () => {
    const h = createHarness();

    // 1. bankDiscoverSourceAccounts vs concurrent bankDiscoverSourceAccounts & bankStartBatch
    const bankGate = createDeferred<SourceAccountInfo[]>();
    h.georgeAdapter.discoverSourceAccounts.mockImplementationOnce(() => bankGate.promise);

    const discover1 = h.invoke(IPC_CHANNELS.bankDiscoverSourceAccounts);
    await Promise.resolve();

    await expect(h.invoke(IPC_CHANNELS.bankDiscoverSourceAccounts)).rejects.toThrow();
    await expect(
      h.invoke(IPC_CHANNELS.bankStartBatch, makeValidStartBatchInput())
    ).rejects.toThrow();

    bankGate.resolve([]);
    await discover1;

    // 2. whatsappCheckSession vs whatsappStartSend
    const waGate = createDeferred<WhatsAppSessionStatus>();
    h.whatsappMessenger.checkWebSession.mockImplementationOnce(() => waGate.promise);

    const waCheck = h.invoke(IPC_CHANNELS.whatsappCheckSession);
    await Promise.resolve();

    await expect(
      h.invoke(IPC_CHANNELS.whatsappStartSend, { transferId: 'tr_synth_1' })
    ).rejects.toThrow();
    await expect(h.invoke(IPC_CHANNELS.whatsappCheckSession)).rejects.toThrow();

    waGate.resolve({ mode: 'web_cdp_auto', state: 'connected', messageRo: 'Conectat' });
    await waCheck;
    await expect(
      h.invoke(IPC_CHANNELS.whatsappStartSend, { transferId: 'tr_synth_1' })
    ).resolves.toBeDefined();

    // 3. portalGetInvoiceLines vs portalSyncInvoices & bankStartBatch & backupImport
    const linesGate = createDeferred<Array<{ description: string; quantity: string; unitPrice: string; total: string; vat: string }>>();
    h.portalAdapter.getInvoiceLines.mockImplementationOnce(() => linesGate.promise);

    const linesPromise = h.invoke(IPC_CHANNELS.portalGetInvoiceLines, {
      portalAccountId: 'acct_synth_1',
      consumptionId: '101',
      month: '2026-12',
      invoiceNumber: 'SYN-0001'
    });
    await Promise.resolve();

    await expect(h.invoke(IPC_CHANNELS.portalSyncInvoices, {})).rejects.toThrow();
    await expect(
      h.invoke(IPC_CHANNELS.bankStartBatch, makeValidStartBatchInput())
    ).rejects.toThrow();
    await expect(
      h.invoke(IPC_CHANNELS.backupImport, { passphrase: 'test-passphrase-123' })
    ).rejects.toThrow();

    linesGate.resolve([]);
    await linesPromise;
    h.unregister();
  });

  it('always keeps read-only handlers and bankStopAfterCurrent available while payment is running', async () => {
    const h = createHarness();
    h.setOrchestratorRunning(true);

    await expect(h.invoke(IPC_CHANNELS.dashboardGetSnapshot)).resolves.toBeDefined();
    await expect(h.invoke(IPC_CHANNELS.transferList, {})).resolves.toBeDefined();
    await expect(
      h.invoke(IPC_CHANNELS.bankPrepareBatch, { invoiceRecordIds: ['acct_synth_1:101:inv_101'] })
    ).resolves.toBeDefined();
    await expect(h.invoke(IPC_CHANNELS.bankGetActiveBatch)).resolves.toBeDefined();
    await expect(h.invoke(IPC_CHANNELS.settingsGet)).resolves.toBeDefined();
    await expect(h.invoke(IPC_CHANNELS.browserCheck)).resolves.toBeDefined();
    await expect(h.invoke(IPC_CHANNELS.diagnosticsBuild)).resolves.toBeDefined();
    await expect(h.invoke(IPC_CHANNELS.diagnosticsCopyRedacted)).resolves.toBe('redacted');
    await expect(
      h.invoke(IPC_CHANNELS.manualInspectPdf, {
        invoiceRecordId: 'acct_synth_1:101:inv_101',
        filePath: '/tmp/synth/manual.pdf'
      })
    ).resolves.toBeDefined();
    await expect(
      h.invoke(IPC_CHANNELS.osOpenPdf, { filePath: '/tmp/synth/proof.pdf' })
    ).resolves.toBeUndefined();
    await expect(
      h.invoke(IPC_CHANNELS.osRevealFile, { filePath: '/tmp/synth/proof.pdf' })
    ).resolves.toBeUndefined();
    await expect(
      h.invoke(IPC_CHANNELS.osOpenExternal, { url: 'https://example.invalid' })
    ).resolves.toBeUndefined();
    await expect(h.invoke(IPC_CHANNELS.bankStopAfterCurrent)).resolves.toBeUndefined();
    expect(h.orchestrator.requestStopAfterCurrent).toHaveBeenCalledTimes(1);

    h.unregister();
  });

  it('executes invoice:setHiddenBulk atomically — hides 0 invoices if any ID has a hide-blocking active transfer', async () => {
    const h = createHarness();
    const invValid = makeSyntheticInvoice();
    const invLocked: InvoiceRecord = {
      ...invValid,
      id: 'acct_synth_1:101:inv_locked',
      invoiceId: 'inv_locked',
      invoiceNumber: 'SYN-LOCKED'
    };
    const lockedTransfer = makeSyntheticTransfer({
      id: 'tr_locked',
      invoiceId: 'inv_locked',
      invoiceNumber: 'SYN-LOCKED',
      status: 'UNKNOWN_PENDING_RECONCILE'
    });
    const setInvoiceHidden = vi.fn();

    h.ledger.getInvoiceByRecordId = vi.fn((id: string) => {
      if (id === invValid.id) return invValid;
      if (id === invLocked.id) return invLocked;
      return null;
    });
    h.ledger.getActiveTransferForInvoice = vi.fn((_acc: string, _loc: string, invoiceId: string) => {
      if (invoiceId === 'inv_locked') return lockedTransfer;
      return null;
    });
    (h.ledger as unknown as { setInvoiceHidden: typeof setInvoiceHidden }).setInvoiceHidden =
      setInvoiceHidden;

    await expect(
      h.invoke(IPC_CHANNELS.invoiceSetHiddenBulk, {
        invoiceRecordIds: [invValid.id, invLocked.id],
        hidden: true,
        reason: 'Acoperită din avans'
      })
    ).rejects.toThrow(/plată activă sau în curs de verificare/i);

    expect(setInvoiceHidden).not.toHaveBeenCalled();

    // Valid-only bulk hide succeeds atomically
    await expect(
      h.invoke(IPC_CHANNELS.invoiceSetHiddenBulk, {
        invoiceRecordIds: [invValid.id],
        hidden: true,
        reason: 'Acoperită din avans'
      })
    ).resolves.toBeDefined();
    expect(setInvoiceHidden).toHaveBeenCalledTimes(1);

    h.unregister();
  });
});
