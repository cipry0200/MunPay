/**
 * Internal Main-Process module interfaces.
 * Parallel Stage B workers implement against these exact contracts without file collisions:
 * - core-backend: storage/* + core/*
 * - browser-adapters: browser/* + adapters/*
 * - product-architect: main/index.ts + main/ipc/* + renderer/src/*
 */

import type {
  AdvanceAllocation,
  AdvanceCutoffMode,
  AdvanceReconciliation,
  AdvanceSource,
  AdvanceSourceKind,
  AppSettings,
  BackupAdvanceDocumentEntry,
  BackupDocumentEntry,
  BackupExportResult,
  BackupImportPreview,
  BackupImportSummary,
  BackupMode,
  BackupPortalAccountMeta,
  BackupRestoreConflict,
  BackupSourcePlatform,
  BankStatusEvidence,
  BatchProofImportPreview,
  BatchProofImportResult,
  BatchRunProgress,
  BrowserDiscoveryResult,
  CashierRequest,
  CashierSettlement,
  ChurchLocation,
  DiagnosticReport,
  HiddenInvoiceRecord,
  ImportedStatementEntry,
  InvoiceLineItem,
  InvoiceRecord,
  LocationRule,
  ManualPdfInspection,
  MonthlyCommunityReport,
  PaymentTransfer,
  PortalAccount,
  PortalAccountKind,
  ProofVerificationMethod,
  ReconciliationItem,
  ReportDateAxis,
  SourceAccountInfo,
  StatementCsvImportPreview,
  StatementCsvImportResult,
  StatementImportProgressEvent,
  SyncProgressEvent,
  TransferStatus,
  UpdateSettingsInput,
  WhatsAppMessageKind,
  WhatsAppMode,
  WhatsAppSessionStatus
} from '../shared/types';
import type { SelectorManifest } from '../shared/selector-schema';
import type { BrowserContext, Page } from 'playwright-core';

// ---------------------------------------------------------------------------
// 1. Storage & Security
// ---------------------------------------------------------------------------

export interface UpsertPortalAccountData {
  id: string;
  label: string;
  email: string;
  kind: PortalAccountKind;
  lastSyncAt?: string | null;
  lastAnafSyncAt?: string | null;
}

export interface UpsertLocationData {
  portalAccountId: string;
  consumptionId: string;
  name: string;
  iban: string;
  payEnabled: boolean;
  payOpEnabled: boolean;
  dashboardBalanceBani: string;
  computedBalanceBani: string;
  balanceReconciled: boolean;
  lastSyncAt: string;
  rule?: LocationRule;
}

export interface CreateTransferData {
  id: string;
  batchId: string | null;
  portalAccountId: string;
  consumptionId: string;
  invoiceId: string;
  invoiceNumber: string;
  locationName: string;
  providerName: string;
  issueDate: string;
  amountBani: string;
  sourceIban: string;
  destinationIban: string;
  beneficiaryName: string;
  paymentReference: string;
  referenceCompacted: boolean;
  status: TransferStatus;
  proofSource?: PaymentTransfer['proofSource'];
  proofVerificationMethod?: ProofVerificationMethod | null;
  stagingPdfPath?: string | null;
  archivedPdfPath?: string | null;
  pdfSha256?: string | null;
  pdfSizeBytes?: number | null;
  portalBlobId?: string | null;
  portalVerifiedAt?: string | null;
  whatsappTemplateMode?: WhatsAppMessageKind | null;
  skipWhatsApp?: boolean;
  bankConfirmedAt?: string | null;
  bankVerifiedAt?: string | null;
  bankStatusEvidence?: BankStatusEvidence | null;
  bankPrintedReference?: string | null;
}

export interface TransitionTransferPatch {
  status: TransferStatus;
  sourceIban?: string;
  bankOrderId?: string | null;
  bankPrintedReference?: string | null;
  balanceBeforeBani?: string | null;
  balanceAfterBani?: string | null;
  preSubmitOrderIds?: string[];
  proofSource?: PaymentTransfer['proofSource'];
  proofVerificationMethod?: ProofVerificationMethod | null;
  stagingPdfPath?: string | null;
  archivedPdfPath?: string | null;
  pdfSha256?: string | null;
  pdfSizeBytes?: number | null;
  portalBlobId?: string | null;
  portalVerifiedAt?: string | null;
  whatsappMode?: PaymentTransfer['whatsappMode'];
  whatsappAckAt?: string | null;
  whatsappTemplateMode?: WhatsAppMessageKind | null;
  skipWhatsApp?: boolean;
  bankConfirmedAt?: string | null;
  bankVerifiedAt?: string | null;
  bankStatusEvidence?: BankStatusEvidence | null;
  submittedAt?: string | null;
  pushExpiresAt?: string | null;
  lastErrorCode?: string | null;
  lastErrorMessageRo?: string | null;
  lastErrorTechnical?: string | null;
}

export interface TransferFilter {
  portalAccountId?: string;
  consumptionId?: string;
  month?: string;
  status?: TransferStatus;
}

export interface BackupPayloadV1 {
  formatVersion: 1;
  exportedAt: string;
  settings: Partial<AppSettings>;
  portalAccounts?: BackupPortalAccountMeta[];
  locations: ChurchLocation[];
  transfers: PaymentTransfer[];
}

export interface BackupPayloadV2 {
  formatVersion: 2;
  schemaVersion: number;
  appVersion?: string;
  sourcePlatform?: BackupSourcePlatform;
  mode: BackupMode;
  exportedAt: string;
  settings: Partial<AppSettings>;
  portalAccounts?: BackupPortalAccountMeta[];
  locations: ChurchLocation[];
  transfers: PaymentTransfer[];
  documents: BackupDocumentEntry[];
  missingDocumentTransferIds?: string[];
  corruptedDocumentTransferIds?: string[];
  cashierRequests?: CashierRequest[];
  cashierSettlements?: CashierSettlement[];
  importedStatementEntries?: ImportedStatementEntry[];
  hiddenInvoices?: HiddenInvoiceRecord[];
  advanceSources?: AdvanceSource[];
  advanceAllocations?: AdvanceAllocation[];
  advanceReconciliations?: AdvanceReconciliation[];
  advanceDocuments?: BackupAdvanceDocumentEntry[];
}

export type BackupPayload = BackupPayloadV1 | BackupPayloadV2;

export interface BackupMergePreviewStats {
  transfersToInsert: number;
  transfersToUpdate: number;
  transfersProtectedLocal: number;
  conflicts: BackupRestoreConflict[];
  isOlderThanLocalHistory: boolean;
  isFreshDevice: boolean;
}

export interface ILedgerStore {
  open(): void;
  close(): void;
  createWalSnapshot(destinationPath: string): string;

  // Portal accounts
  listPortalAccounts(): PortalAccount[];
  getPortalAccount(id: string): PortalAccount | null;
  upsertPortalAccount(data: UpsertPortalAccountData): PortalAccount;
  reconnectImportedPortalAccount?(input: {
    portalAccountId: string;
    label: string;
    email: string;
  }): PortalAccount;
  deletePortalAccount(id: string): void;

  // Locations
  listLocations(portalAccountId?: string): ChurchLocation[];
  getLocation(portalAccountId: string, consumptionId: string): ChurchLocation | null;
  upsertLocationFromSync(data: UpsertLocationData): ChurchLocation;
  updateLocationConfig(
    portalAccountId: string,
    consumptionId: string,
    patch: Pick<
      ChurchLocation,
      'rule' | 'cashierName' | 'cashierPhoneE164' | 'formality' | 'sendReimbursementTemplate'
    >
  ): ChurchLocation;

  // Invoices
  replaceInvoicesForAccount(portalAccountId: string, invoices: InvoiceRecord[]): void;
  listInvoices(portalAccountId?: string): InvoiceRecord[];
  getInvoiceByRecordId(invoiceRecordId: string): InvoiceRecord | null;
  markInvoicePaidFromPortalProof?(input: {
    portalAccountId: string;
    consumptionId: string;
    invoiceId: string;
    documentsBlobId: string | null;
    verifiedAt: string;
    onlyIfUnpaid?: boolean;
  }): void;

  // Transfers (enforces partial UNIQUE index + FSM assertLegalTransition)
  createTransfer(data: CreateTransferData): PaymentTransfer;
  getTransfer(transferId: string): PaymentTransfer | null;
  getActiveTransferForInvoice(
    portalAccountId: string,
    consumptionId: string,
    invoiceId: string
  ): PaymentTransfer | null;
  listTransfers(filter?: TransferFilter): PaymentTransfer[];
  listAttentionItems(nowIso?: string): ReconciliationItem[];
  transitionTransfer(transferId: string, patch: TransitionTransferPatch): PaymentTransfer;
  deleteFailedTransfer?(transferId: string): boolean;
  deleteAllNonExecutedTransfers?(): number;
  pruneSupersededFailedAttempts?(target?: {
    portalAccountId: string;
    consumptionId: string;
    invoiceId: string;
  }): number;
  appendAuditEvent?: (
    scope: string,
    level: 'info' | 'warn' | 'error',
    message: string,
    entityId?: string | null
  ) => void;

  // Settings (non-secret values)
  getSettings(): AppSettings;
  updateSettings(patch: UpdateSettingsInput): AppSettings;

  // Backup export/merge helpers (excludes secrets & browser sessions)
  exportBackupPayload(options?: { formatVersion?: 1 | 2; mode?: BackupMode }): BackupPayload;
  previewBackupMerge?(payload: BackupPayload): BackupMergePreviewStats;
  mergeBackupPayload(
    payload: BackupPayload,
    options?: {
      restoredPathByTransferId?: ReadonlyMap<string, string>;
      markPostRestoreSyncRequired?: boolean;
      postRestoreSyncReasonRo?: string | null;
    }
  ): Omit<BackupImportSummary, 'imported' | 'safetySnapshotPath'>;

  // Phase 3: Pastoral Cashier Ledger & Imported Statements
  upsertCashierRequest?(req: CashierRequest): CashierRequest;
  listCashierRequests?(filter?: {
    portalAccountId?: string;
    consumptionId?: string;
    invoiceRecordId?: string;
  }): CashierRequest[];
  createCashierSettlement?(settlement: CashierSettlement): CashierSettlement;
  getCashierSettlement?(settlementId: string): CashierSettlement | null;
  listCashierSettlements?(filter?: {
    portalAccountId?: string;
    consumptionId?: string;
  }): CashierSettlement[];
  insertImportedStatementEntries?(entries: ImportedStatementEntry[]): {
    insertedCount: number;
    skippedDuplicateCount: number;
  };
  listImportedStatementEntries?(): ImportedStatementEntry[];
  hasArchivedPdfSha256?(sha256: string): boolean;
  listHiddenInvoices?(): HiddenInvoiceRecord[];
  setInvoiceHidden?(input: {
    portalAccountId: string;
    consumptionId: string;
    invoiceId: string;
    hidden: boolean;
    reason?: string;
    hiddenAt?: string;
  }): void;

  // Invoice-level Advance Ledger (schema v11 + v12 reconciliations)
  listAdvanceSources?(filter?: {
    portalAccountId?: string;
    consumptionId?: string;
    includeArchived?: boolean;
  }): AdvanceSource[];
  getAdvanceSource?(advanceSourceId: string): AdvanceSource | null;
  listAdvanceAllocations?(filter?: {
    portalAccountId?: string;
    consumptionId?: string;
    advanceSourceId?: string;
    targetInvoiceRecordId?: string;
    includeReversed?: boolean;
  }): AdvanceAllocation[];
  listAdvanceReconciliations?(filter?: {
    advanceSourceId?: string;
    portalAccountId?: string;
    consumptionId?: string;
    includeReversed?: boolean;
  }): AdvanceReconciliation[];
  getAdvanceReconciliation?(reconciliationId: string): AdvanceReconciliation | null;
  createAdvanceSource?(input: {
    portalAccountId: string;
    consumptionId: string;
    locationName?: string;
    providerName?: string;
    providerCif?: string | null;
    allowAnyProvider?: boolean;
    sourceKind: AdvanceSourceKind;
    sourceInvoiceRecordId?: string | null;
    sourceInvoiceNumber?: string;
    sourceTransferId?: string | null;
    initialAmountBani: string;
    note?: string;
    initialCheckpoint?: {
      cutoffMode: AdvanceCutoffMode;
      effectiveDate: string;
      confirmedBalanceBani: string;
      documentRelPath?: string | null;
      documentFileName?: string;
      documentSha256?: string | null;
      documentSizeBytes?: number | null;
      note?: string;
    };
  }): AdvanceSource;
  updateAdvanceSource?(input: {
    advanceSourceId: string;
    providerName?: string;
    providerCif?: string | null;
    allowAnyProvider?: boolean;
    note?: string;
  }): AdvanceSource;
  archiveAdvanceSource?(advanceSourceId: string): AdvanceSource;
  allocateAdvanceToInvoice?(input: {
    advanceSourceId: string;
    targetInvoiceRecordId: string;
    allocatedBani: string;
    note?: string;
  }): { source: AdvanceSource; allocation: AdvanceAllocation };
  allocateAdvanceBatch?(input: {
    advanceSourceId: string;
    items: Array<{ targetInvoiceRecordId: string; allocatedBani?: string }>;
    note?: string;
  }): {
    source: AdvanceSource;
    allocations: AdvanceAllocation[];
    skippedInvoiceIds: string[];
  };
  reverseAdvanceAllocation?(
    allocationId: string,
    note?: string
  ): { source: AdvanceSource; allocation: AdvanceAllocation };
  recordAdvanceCheckpoint?(input: {
    advanceSourceId: string;
    cutoffMode: AdvanceCutoffMode;
    effectiveDate: string;
    confirmedBalanceBani: string;
    documentRelPath?: string | null;
    documentFileName?: string;
    documentSha256?: string | null;
    documentSizeBytes?: number | null;
    note?: string;
  }): { source: AdvanceSource; reconciliation: AdvanceReconciliation };
  recordAdvanceAdjustment?(input: {
    advanceSourceId: string;
    effectiveDate: string;
    deltaBani: string;
    linkedInvoiceRecordId?: string | null;
    documentRelPath?: string | null;
    documentFileName?: string;
    documentSha256?: string | null;
    documentSizeBytes?: number | null;
    note?: string;
  }): { source: AdvanceSource; reconciliation: AdvanceReconciliation };
  reverseAdvanceReconciliation?(
    reconciliationId: string,
    note?: string
  ): { source: AdvanceSource; reconciliation: AdvanceReconciliation };
  markAdvanceAllocationsPortalUploadPending?(input: {
    targetInvoiceRecordId: string;
    startedAt?: string;
    portalProofRelPath?: string | null;
  }): void;
  markAdvanceAllocationsPortalUploaded?(input: {
    targetInvoiceRecordId: string;
    portalBlobId: string | null;
    verifiedAt: string;
    portalProofRelPath: string | null;
  }): void;
  clearAdvanceAllocationsPortalUploadPending?(input: {
    targetInvoiceRecordId: string;
    checkedAt: string;
    reasonRo: string;
  }): void;
}

export interface ISecretVault {
  initAfterAppReady(): void;
  isAvailable(): boolean;
  needsReauth(): boolean;
  setPortalPassword(portalAccountId: string, password: string): void;
  getPortalPassword(portalAccountId: string): string | null;
  hasPortalPassword(portalAccountId: string): boolean;
  deletePortalPassword(portalAccountId: string): void;
  setGeorgeUserId(userId: string): void;
  getGeorgeUserId(): string | null;
  hasGeorgeUserId(): boolean;
  clearGeorgeUserId(): void;
}

export interface IArchiveFs {
  getStagingPdfPath(transferId: string): string;
  ensureStagingDir(transferId: string): string;
  archiveProofPdf(input: {
    sourceFilePath: string;
    issueDate: string;
    locationName: string;
    providerName: string;
    invoiceNumber: string;
    bankOrderId?: string | null;
  }): { archivedPath: string; sha256: string; sizeBytes: number };
  archiveAdvanceDocument?(input: {
    sourceFilePath: string;
    effectiveDate: string;
    locationName: string;
    providerName?: string;
  }): {
    archivedPath: string;
    portableRelPath: string;
    fileName: string;
    sha256: string;
    sizeBytes: number;
  };
  resolvePortableRelativePath?(portableRelPath: string): string | null;
  cleanupExpiredStaging(activeProtectedTransferIds: Set<string>, ttlHours?: number): number;
  getBackupsDir(): string;
  getArchiveRoot?(): string;
  computeFileSha256(filePath: string): { sha256: string; sizeBytes: number };
  toPortableRelativePath?(archivedPath: string): string | null;
  restoreDocumentFromStaging?(input: {
    stagedFilePath: string;
    portableRelPath: string;
    expectedSha256: string;
  }): { archivedPath: string; sha256: string; sizeBytes: number; alreadyExisted: boolean };
  getProofCacheDir(): string;
  getCachedProofPath(blobId: string, ext?: string): string;
  cleanupProofCache(maxAgeMs?: number): number;
  deleteArchivedProofIfContained(archivedPath: string): { deleted: boolean; freedBytes: number };
  getArchiveDiskStats(): { fileCount: number; totalBytes: number };
}

export interface IBackupCrypto {
  encryptToFile(payload: BackupPayload, passphrase: string, targetPath: string): void;
  decryptFromFile(sourcePath: string, passphrase: string): BackupPayload;
  exportEncrypted(
    ledger: ILedgerStore,
    passphrase: string,
    targetPath: string,
    options?: { mode?: BackupMode; archiveFs?: IArchiveFs; appVersion?: string }
  ): BackupExportResult;
  previewImport?(
    ledger: ILedgerStore,
    passphrase: string,
    sourcePath: string,
    options?: { archiveFs?: IArchiveFs }
  ): BackupImportPreview;
  importEncryptedMerge(
    ledger: ILedgerStore,
    passphrase: string,
    sourcePath: string,
    options?: { archiveFs?: IArchiveFs }
  ): BackupImportSummary;
}

// ---------------------------------------------------------------------------
// 2. Browser Supervision & Signed Selector Manifest
// ---------------------------------------------------------------------------

export type BrowserProfileName =
  | 'muntenia-portal'
  | `muntenia-portal-${string}`
  | 'bcr-george'
  | 'whatsapp-web';

export interface ManagedBrowserSession {
  profile: BrowserProfileName;
  context: BrowserContext;
  page: Page;
  browserKind: 'chrome' | 'msedge' | 'custom';
  close(): Promise<void>;
}

export interface IBrowserSessionSupervisor {
  discoverBrowser(customPath?: string): BrowserDiscoveryResult;
  launchProfile(
    profile: BrowserProfileName,
    options?: { customBrowserPath?: string }
  ): Promise<ManagedBrowserSession>;
  closeProfile(profile: BrowserProfileName): Promise<void>;
  closeAll(): Promise<void>;
  isProfileActive(profile: BrowserProfileName): boolean;
}

export interface ISelectorManifestService {
  getManifest(): SelectorManifest;
  getSourceInfo(): { version: string; source: 'bundled' | 'remote_verified' };
  refreshFromRemote(url: string): Promise<{ updated: boolean; version: string; reason?: string }>;
  verifyRawManifest(rawJson: string, signatureBase64: string): SelectorManifest;
}

// ---------------------------------------------------------------------------
// 3. Adapters (Portal, Bank, Manual Attach, WhatsApp)
// ---------------------------------------------------------------------------

export interface RawPortalSyncResult {
  portalAccountId: string;
  anafSyncAt: string;
  dashboardTotalBani: string;
  locations: Array<{
    consumptionId: string;
    name: string;
    iban: string;
    payEnabled: boolean;
    payOpEnabled: boolean;
    dashboardBalanceBani: string;
    computedBalanceBani: string;
    balanceReconciled: boolean;
    recordsTotal: number;
    fetchedCount: number;
    truncated: boolean;
  }>;
  invoices: InvoiceRecord[];
}

export interface PortalUploadInput {
  portalAccount: PortalAccount;
  password: string;
  consumptionId: string;
  invoiceId: string;
  invoiceNumber: string;
  issueDate: string; // drives ?month=YYYY-MM
  proofFilePath: string;
  siblingConsumptionIds?: string[];
  onProgress?: (event: SyncProgressEvent) => void;
}

export interface PortalUploadResult {
  verified: boolean;
  portalBlobId: string | null;
  verifiedAt: string;
  siblingUpdatedIds: string[];
  dashboardDeltaMatched: boolean;
}

export interface IPortalAdapter {
  syncAll(
    portalAccount: PortalAccount,
    password: string,
    onProgress?: (event: SyncProgressEvent) => void,
    options?: { allowInteractiveLogin?: boolean }
  ): Promise<RawPortalSyncResult>;

  getInvoiceLines(
    portalAccount: PortalAccount,
    password: string,
    consumptionId: string,
    month: string,
    invoiceNumber: string
  ): Promise<InvoiceLineItem[]>;

  uploadPaymentProof(input: PortalUploadInput): Promise<PortalUploadResult>;

  verifyInvoicePaidWithProof(
    portalAccount: PortalAccount,
    password: string,
    consumptionId: string,
    invoiceId: string,
    issueDate: string
  ): Promise<{
    isPaid: boolean;
    documentsBlobId: string | null;
    found?: boolean;
    remainingBani?: string;
    destinationIban?: string;
    currencyId?: string;
    paymentStatus?: number;
  }>;

  downloadProofBlob?(
    portalAccount: PortalAccount,
    password: string,
    blobId: string,
    destFilePath: string
  ): Promise<{ filePath: string; sizeBytes: number; contentType: string; sha256: string }>;
}

export interface BankTransferExecutionInput {
  transferId: string;
  georgeUserId: string;
  sourceIban: string;
  destinationIban: string;
  beneficiaryName: string;
  amountBani: string;
  paymentReference: string;
  stagingPdfPath: string;
  onBeforeSubmit?: (intent: {
    sourceIban: string;
    preSubmitOrderIds: string[];
    balanceBeforeBani: string | null;
    submittedAt: string;
    pushExpiresAt: string;
  }) => void | Promise<void>;
  onStatus?: (
    phase: 'login' | 'awaiting_biometric' | 'confirming' | 'capturing_pdf' | 'logging_out',
    messageRo: string
  ) => void;
}

export type BankProofCaptureMethod = 'official_bcr_server_pdf' | 'cdp_print_fallback';

export type BankTransferExecutionOutcome =
  | {
      kind: 'confirmed';
      bankOrderId: string;
      balanceBeforeBani: string | null;
      balanceAfterBani: string | null;
      preSubmitOrderIds: string[];
      pdfCapturedPath: string | null;
      pdfErrorMessageRo?: string;
      proofCaptureMethod?: BankProofCaptureMethod;
      modalDomVerified?: boolean;
      bankConfirmedAt?: string | null;
      bankTransactionDate?: string | null;
      bankVerifiedAt?: string | null;
      bankStatusEvidence?: BankStatusEvidence | null;
      bankPrintedReference?: string | null;
      sourceHolderName?: string | null;
      submittedAt?: string;
      pushExpiresAt?: string;
    }
  | {
      kind: 'rejected_pre_submit';
      errorCode: string;
      messageRo: string;
      technical?: string;
    }
  | {
      kind: 'aborted';
      errorCode: string;
      messageRo: string;
      technical?: string;
    }
  | {
      kind: 'unknown_pending_reconcile';
      submittedAt: string;
      pushExpiresAt: string;
      preSubmitOrderIds: string[];
      balanceBeforeBani: string | null;
      errorCode: string;
      messageRo: string;
      technical?: string;
    };

export interface BankReconcileResult {
  outcome: 'found_transmis' | 'confirmed_not_executed' | 'still_unknown';
  bankOrderId?: string;
  balanceAfterBani?: string | null;
  bankConfirmedAt?: string | null;
  bankTransactionDate?: string | null;
  bankVerifiedAt?: string | null;
  bankStatusEvidence?: BankStatusEvidence | null;
  bankPrintedReference?: string | null;
  sourceHolderName?: string | null;
  pdfCapturedPath?: string | null;
  proofCaptureMethod?: BankProofCaptureMethod;
  modalDomVerified?: boolean;
  pdfErrorMessageRo?: string;
  diagnosticCode?: string;
  messageRo: string;
}

export interface IBcrGeorgeAdapter {
  discoverSourceAccounts(georgeUserId: string): Promise<SourceAccountInfo[]>;
  openBankSession(georgeUserId: string): Promise<void>;
  closeBankSession(): Promise<void>;
  executeSingleTransfer(input: BankTransferExecutionInput): Promise<BankTransferExecutionOutcome>;
  captureOrderPdf(input: {
    georgeUserId: string;
    bankOrderId: string;
    stagingPdfPath: string;
    expectedModal?: {
      sourceIban: string;
      destinationIban: string;
      amountBani: string;
      paymentReference: string;
    };
  }): Promise<{
    pdfPath: string;
    sizeBytes: number;
    proofCaptureMethod?: BankProofCaptureMethod;
    modalDomVerified?: boolean;
    bankTransactionDate?: string | null;
    bankVerifiedAt?: string | null;
    bankStatusEvidence?: BankStatusEvidence | null;
    bankPrintedReference?: string | null;
    sourceHolderName?: string | null;
  }>;
  reconcileOrder(input: {
    georgeUserId: string;
    sourceIban: string;
    destinationIban: string;
    beneficiaryName?: string;
    amountBani: string;
    paymentReference: string;
    preSubmitOrderIds: string[];
    balanceBeforeBani: string | null;
    submittedAt?: string | null;
    pushExpiresAt: string | null;
    stagingPdfPath?: string;
    signal?: AbortSignal;
  }): Promise<BankReconcileResult>;
}

export interface IManualAttachAdapter {
  inspectPdfOrImage(
    invoice: InvoiceRecord,
    filePath: string,
    options?: { expectedAmountBani?: string }
  ): Promise<ManualPdfInspection>;
  copyAndPrepareProof(invoice: InvoiceRecord, filePath: string): {
    archivedPath: string;
    sha256: string;
    sizeBytes: number;
    wasDownscaled: boolean;
  };
}

export interface WhatsAppSendInput {
  mode: WhatsAppMode;
  cashierPhoneE164: string;
  messageText: string;
  archivedPdfPath: string;
  invoiceNumber: string;
  bankOrderId: string | null;
  forceResendAfterDedupWarning?: boolean;
  onStatus?: (status: WhatsAppSessionStatus) => void;
}

export type WhatsAppSendOutcome =
  | {
      kind: 'wa_me_opened';
      waMeUrl: string;
      messageText: string;
    }
  | {
      kind: 'auto_sent_acked';
      ackAt: string;
    }
  | {
      kind: 'dedup_warning';
      messageRo: string;
    }
  | {
      kind: 'invalid_number';
      messageRo: string;
    }
  | {
      kind: 'uncertain_delivery';
      messageRo: string;
      technical?: string;
    }
  | {
      kind: 'partial_failed';
      errorCode?: string;
      messageRo: string;
      technical?: string;
    };

export interface IWhatsAppMessenger {
  checkWebSession(onStatus?: (status: WhatsAppSessionStatus) => void): Promise<WhatsAppSessionStatus>;
  buildWaMeUrl(cashierPhoneE164: string, messageText: string): string;
  sendProof(input: WhatsAppSendInput): Promise<WhatsAppSendOutcome>;
}

// ---------------------------------------------------------------------------
// 4. Core Domain Services
// ---------------------------------------------------------------------------

export interface PdfVerifyExpectation {
  destinationIban: string;
  sourceIban?: string;
  amountBani: string;
  paymentReference?: string;
  invoiceNumber?: string;
  locationCode?: string;
  beneficiaryName?: string;
  sourceHolderName?: string;
  bankOrderId?: string | null;
  bankPrintedReference?: string | null;
  expectedSettlementDateIso?: string | null;
  submittedAt?: string | null;
  now?: string | Date;
}

export type PdfVerifyOutcome = 'verified' | 'contradiction' | 'manual_review_required';
export type PdfVerificationSource = 'native_text' | 'local_ocr' | 'none';

export interface PdfVerifyResult {
  valid: boolean;
  hasTextLayer: boolean;
  sizeBytes: number;
  sha256: string;
  matchesDestinationIban: boolean | null;
  matchesSourceIban: boolean | null;
  matchesAmount: boolean | null;
  matchesReference: boolean | null;
  matchesInvoiceNumber: boolean | null;
  matchesOrderId: boolean | null;
  contradictions: string[];
  extractedTextSample: string;
  outcome?: PdfVerifyOutcome;
  reasonCode?: string;
  verificationSource?: PdfVerificationSource;
  manualReviewRequired?: boolean;
  ocrConfidence?: number | null;
  ocrDurationMs?: number | null;
  matchesStatus?: boolean | null;
  matchesSettlementDate?: boolean | null;
  matchesIbanRoles?: boolean | null;
  matchesSourceHolder?: boolean | null;
  matchesBeneficiaryName?: boolean | null;
  matchesLocationCode?: boolean | null;
  matchesBankPrintedReference?: boolean | null;
  missingEssentialFields?: string[];
}

export interface IPdfVerifier {
  verifyOfficialBankPdf?(
    filePath: string,
    options: { modalDomVerified: boolean }
  ): PdfVerifyResult;
  verifyOfficialBankPdfStrict?(
    filePath: string,
    options: { modalDomVerified: boolean; expected?: PdfVerifyExpectation }
  ): Promise<PdfVerifyResult>;
  verifyBankProof(filePath: string, expected: PdfVerifyExpectation): Promise<PdfVerifyResult>;
  inspectManualProof(filePath: string, expected: PdfVerifyExpectation): Promise<ManualPdfInspection>;
  dispose?(): Promise<void>;
}

export interface IDiagnosticRedactor {
  record(scope: string, level: 'info' | 'warn' | 'error', message: string): void;
  redactString(input: string): string;
  buildReport(extra: {
    appVersion: string;
    browserStatus: BrowserDiscoveryResult;
    manifestVersion: string;
    manifestSource: 'bundled' | 'remote_verified';
    attentionCount: number;
  }): DiagnosticReport;
}

export interface IPaymentOrchestrator {
  isRunning(): boolean;
  getActiveBatch(): BatchRunProgress | null;
  requestStopAfterCurrent(): void;
  recoverMissingArchivedPdf?(input: {
    transferId: string;
    filePath: string;
    visualConfirmed: boolean;
  }): Promise<PaymentTransfer>;
  markCashierNotified?(
    transferId: string,
    options?: boolean | { skippedNoPhone?: boolean; skippedByUser?: boolean }
  ): PaymentTransfer;
  startBatch?(input: {
    invoiceRecordIds: string[];
    sourceIban: string;
    allowDuplicateSiblings?: boolean;
    confirmedWarnings: boolean;
    skipWhatsAppInvoiceIds?: string[];
    whatsappTemplateByInvoiceId?: Record<string, WhatsAppMessageKind>;
    expectedPreviews: Array<{
      invoiceRecordId: string;
      amountBani: string;
      destinationIban: string;
      paymentReference: string;
      beneficiaryName?: string;
      issueDate?: string;
    }>;
  }): Promise<BatchRunProgress>;
  sendWhatsAppForTransfer?(input: {
    transferId: string;
    mode?: WhatsAppMode;
    forceResendAfterDedupWarning?: boolean;
    explicitManualSend?: boolean;
    templateMode?: WhatsAppMessageKind;
  }): Promise<PaymentTransfer>;
}

export interface IBatchImporter {
  previewProofFiles(filePaths: string[]): Promise<BatchProofImportPreview>;
  commitProofFiles(input: {
    items: Array<{
      filePath: string;
      expectedSha256?: string;
      invoiceRecordId: string;
      visualConfirmed: boolean;
    }>;
  }): Promise<BatchProofImportResult>;
  previewStatementCsv(filePath: string): StatementCsvImportPreview;
  previewStatementCsvAsync?(
    filePath: string,
    onProgress?: (evt: StatementImportProgressEvent) => void
  ): Promise<StatementCsvImportPreview>;
  commitStatementCsv(input: {
    filePath: string;
    decisions: Array<{
      rowIndex: number;
      fingerprint: string;
      selectedTransferId: string | null;
      selectedInvoiceRecordId: string | null;
    }>;
  }): StatementCsvImportResult;
}

export interface IReportsService {
  generateReport(input: {
    axis: ReportDateAxis;
    year?: number | null;
    month?: string | null;
    portalAccountId?: string | null;
    consumptionId?: string | null;
  }): MonthlyCommunityReport;
  exportReportCsv(report: MonthlyCommunityReport): string;
}
