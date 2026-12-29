/**
 * Shared domain contracts for Utilități Muntenia.
 * INVARIANT: All monetary (`*Bani`) values crossing IPC or JSON serialization
 * are decimal integer strings (e.g. "123456" for 1.234,56 RON, "-143986" for -1.439,86 RON).
 * Never put raw `BigInt` or floating-point numbers in these types.
 */

import type { TransferStatus } from './fsm';
import type { FormalityRegister } from './templates';

export type { TransferStatus, FormalityRegister };

export type LocationRule =
  | 'BANK_TRANSFER'
  | 'SKIP_EXTERNAL_FUND'
  | 'TRACK_ADVANCE'
  | 'PERSONAL_NO_CASHIER';

export type WhatsAppMode = 'wa_me_manual' | 'web_cdp_auto';

export type PortalAccountKind = 'biserici' | 'personal';

export type InvoiceClassification =
  | 'PAYABLE'
  | 'PAID'
  | 'CREDIT_OR_ZERO'
  | 'OFFSETTING_PAIR'
  | 'UNPAID_WITH_PROOF'
  | 'PARTIAL_PAID'
  | 'BLOCKED_DUMMY_REF'
  | 'BLOCKED_RULE'
  | 'UNKNOWN_CURRENCY';

export type ProofSource = 'george_cdp' | 'manual_attach' | 'portal_existing';

export type BankStatusEvidence = 'executed' | 'registered';

export type DeliveryMode =
  | 'wa_me_manual'
  | 'auto_cdp'
  | 'skipped_personal'
  | 'skipped_no_phone'
  | 'skipped_user';

export type WhatsAppMessageKind = 'proof' | 'reimbursement';

export interface BackupPortalAccountMeta {
  id: string;
  label: string;
  kind: PortalAccountKind;
}

export interface PortalAccount {
  id: string;
  label: string;
  email: string;
  kind: PortalAccountKind;
  hasStoredPassword: boolean;
  lastSyncAt: string | null;
  lastAnafSyncAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ChurchLocation {
  portalAccountId: string;
  consumptionId: string;
  name: string;
  iban: string;
  payEnabled: boolean; // data-pay == "1"
  payOpEnabled: boolean; // data-pay-op == "1"
  rule: LocationRule;
  cashierName: string;
  cashierPhoneE164: string; // "" or "+407XXXXXXXX"
  formality: FormalityRegister;
  sendReimbursementTemplate: boolean;
  dashboardBalanceBani: string;
  computedBalanceBani: string;
  balanceReconciled: boolean;
  lastSyncAt: string | null;
  updatedAt: string;
}

export interface InvoiceRecord {
  id: string; // composite key `${portalAccountId}:${consumptionId}:${invoiceId}`
  portalAccountId: string;
  consumptionId: string;
  invoiceId: string;
  locationName: string;
  providerName: string;
  cif: string;
  invoiceNumber: string;
  referintaConferinta: string;
  issueDate: string; // YYYY-MM-DD
  dueDate: string | null; // YYYY-MM-DD | null
  sumaBani: string; // exact integer bani string
  paidAmountBani: string; // exact integer bani string
  remainingBani: string; // sumaBani - paidAmountBani
  currencyId: string; // "RON" or ""
  paidFlag: boolean; // raw paid == 1
  paymentStatus: number; // raw payment_status (0/1/2)
  isPaid: boolean; // paid == 1 || payment_status == 1
  documentsBlobId: string | null;
  hasAttachment: boolean; // e-Factura supplier appendix (NOT payment proof)
  opNumber: string | null;
  opDate: string | null;
  classification: InvoiceClassification;
  blockingReason: string | null;
  sharedSiblingLocations: string[]; // other consumptionIds sharing same invoice_id/number
  offsettingPairInvoiceIds: string[]; // unpaid +X / -X pairs within same location + provider
  destinationIban: string;
  payEnabled: boolean;
  activeTransferId: string | null;
  activeTransferStatus: TransferStatus | null;
  isHidden?: boolean;
  hiddenReason?: string | null;
  hiddenAt?: string | null;
  advanceCoveredBani?: string;
  netToPayBani?: string;
  advanceOverAllocated?: boolean;
  advancePortalPaidConflict?: boolean;
  advancePortalBlobId?: string | null;
  advancePortalVerifiedAt?: string | null;
  advancePortalUploadState?: AdvancePortalUploadState | null;
  advanceDoubleCountingConflict?: boolean;
  updatedAt: string;
}

export type AdvanceSourceKind = 'invoice_paid' | 'manual_credit';
export type AdvanceSourceStatus = 'active' | 'archived';
export type AdvanceAllocationStatus = 'active' | 'reversed';
export type AdvancePortalUploadState = 'pending_uncertain' | 'confirmed';
export type AdvanceReconciliationKind = 'checkpoint' | 'adjustment';
export type AdvanceCutoffMode = 'cutoff_date' | 'as_of_now';
export type AdvanceReconciliationStatus = 'active' | 'reversed';

export interface AdvanceReconciliation {
  id: string;
  advanceSourceId: string;
  kind: AdvanceReconciliationKind;
  cutoffMode: AdvanceCutoffMode | null;
  effectiveDate: string; // YYYY-MM-DD
  confirmedBalanceBani: string | null;
  deltaBani: string; // signed integer bani string
  linkedInvoiceRecordId: string | null;
  documentRelPath: string | null;
  documentFileName: string;
  documentSha256: string | null;
  documentSizeBytes: number | null;
  note: string;
  status: AdvanceReconciliationStatus;
  createdAt: string;
  reversedAt: string | null;
}

export interface AdvanceSource {
  id: string;
  portalAccountId: string;
  consumptionId: string;
  locationName: string;
  providerName: string;
  providerCif?: string | null;
  sourceKind: AdvanceSourceKind;
  sourceInvoiceRecordId: string | null;
  sourceInvoiceNumber: string;
  sourceTransferId: string | null;
  sourceIssueDate?: string | null;
  initialAmountBani: string;
  consumedBani: string;
  remainingBani: string;
  activeCheckpoint?: AdvanceReconciliation | null;
  anchorBalanceBani?: string;
  postAnchorConsumedBani?: string;
  postAnchorAdjustmentsBani?: string;
  includedInAnchorCount?: number;
  includedInAnchorBani?: string;
  postAnchorCount?: number;
  note: string;
  status: AdvanceSourceStatus;
  createdAt: string;
  updatedAt: string;
}

export interface AdvanceAllocation {
  id: string;
  advanceSourceId: string;
  targetInvoiceRecordId: string;
  portalAccountId: string;
  consumptionId: string;
  targetInvoiceId: string;
  targetInvoiceNumber: string;
  targetProviderName: string;
  targetIssueDate: string;
  allocatedBani: string;
  status: AdvanceAllocationStatus;
  note: string;
  createdAt: string;
  reversedAt: string | null;
  includedInAnchor?: boolean;
  portalBlobId?: string | null;
  portalVerifiedAt?: string | null;
  portalProofRelPath?: string | null;
  portalUploadState?: AdvancePortalUploadState | null;
}

export interface AdvanceOverview {
  sources: AdvanceSource[];
  allocations: AdvanceAllocation[];
  reconciliations?: AdvanceReconciliation[];
}

export interface UploadAdvancePortalProofResult {
  invoiceRecordId: string;
  portalBlobId: string | null;
  verifiedAt: string;
  portalProofRelPath: string | null;
  siblingUpdatedIds: string[];
}

export interface VerifyAdvancePortalProofResult {
  invoiceRecordId: string;
  outcome: 'confirmed' | 'not_found_on_portal' | 'paid_without_proof' | 'inconclusive';
  portalBlobId: string | null;
  verifiedAt: string;
  messageRo: string;
}

export interface HiddenInvoiceRecord {
  portalAccountId: string;
  consumptionId: string;
  invoiceId: string;
  reason: string;
  hiddenAt: string;
}

export interface InvoiceLineItem {
  description: string;
  details?: string;
  quantity: string;
  unit?: string;
  unitPrice: string;
  total: string;
  vat: string;
  period?: string;
  totalEstimated?: boolean;
  vatIncluded?: 'included' | 'excluded' | 'unknown';
}

export interface SourceAccountInfo {
  iban: string;
  label: string;
  currency: 'RON' | string;
  availableBalanceBani: string | null;
  isDefault: boolean;
}

export type ProofVerificationMethod =
  | 'official_modal_dom_verified'
  | 'pdf_text_verified'
  | 'pdf_ocr_verified'
  | 'manual_visual_confirmed'
  | 'portal_existing_verified';

export interface PaymentTransfer {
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
  currency: 'RON';
  sourceIban: string;
  destinationIban: string;
  beneficiaryName: string;
  paymentReference: string;
  referenceCompacted: boolean;
  status: TransferStatus;
  bankOrderId: string | null;
  bankPrintedReference?: string | null;
  balanceBeforeBani: string | null;
  balanceAfterBani: string | null;
  preSubmitOrderIds: string[];
  proofSource: ProofSource | null;
  proofVerificationMethod: ProofVerificationMethod | null;
  stagingPdfPath: string | null;
  archivedPdfPath: string | null;
  pdfSha256: string | null;
  pdfSizeBytes: number | null;
  portalBlobId: string | null;
  portalVerifiedAt: string | null;
  whatsappMode: DeliveryMode | null;
  whatsappAckAt: string | null;
  whatsappTemplateMode?: WhatsAppMessageKind | null;
  skipWhatsApp?: boolean;
  bankConfirmedAt: string | null;
  bankVerifiedAt?: string | null;
  bankStatusEvidence?: BankStatusEvidence | null;
  submittedAt: string | null;
  pushExpiresAt: string | null; // submittedAt + 300s
  lastErrorCode: string | null;
  lastErrorMessageRo: string | null;
  lastErrorTechnical: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ReconciliationItem {
  transferId: string;
  portalAccountId: string;
  consumptionId: string;
  invoiceId: string;
  invoiceNumber: string;
  locationName: string;
  providerName: string;
  amountBani: string;
  status: TransferStatus;
  submittedAt: string | null;
  pushExpiresAt: string | null;
  secondsRemaining: number;
  canManualResolve: boolean; // true once pushExpiresAt has passed
  bankOrderId: string | null;
  archivedPdfPath: string | null;
  lastErrorMessageRo: string | null;
}

export interface DashboardSnapshot {
  portalAccounts: PortalAccount[];
  locations: ChurchLocation[];
  invoices: InvoiceRecord[];
  attentionItems: ReconciliationItem[];
  totalPayableBani: string;
  totalDashboardBalanceBani: string;
  allBalancesReconciled: boolean;
  truncatedLocationIds: string[];
  lastAnafSyncAt: string | null;
  lastLocalSyncAt: string | null;
  needsKeychainReauth: boolean;
  hasCompletedOnboarding: boolean;
  postRestoreSyncRequired?: boolean;
  postRestoreSyncReasonRo?: string | null;
  placeholderAccountsCount?: number;
  advanceSources?: AdvanceSource[];
  advanceAllocations?: AdvanceAllocation[];
  advanceReconciliations?: AdvanceReconciliation[];
}

export interface AppSettings {
  defaultSourceIban: string;
  defaultSourceLabel: string;
  allowedConferenceIbans: string[];
  amountWarningBani: string; // default "50000" (500 RON)
  amountHardBlockBani: string; // default "1500000" (15.000 RON)
  whatsappMode: WhatsAppMode;
  whatsappAutoSendTosAccepted: boolean;
  customBrowserPath: string;
  remoteManifestEnabled: boolean;
  remoteManifestUrl: string;
  proofTemplateTu: string;
  proofTemplatePolite: string;
  reimbursementTemplateTu: string;
  reimbursementTemplatePolite: string;
  advanceRequestTemplateTu?: string;
  advanceRequestTemplatePolite?: string;
  hasStoredGeorgeUserId: boolean;
  hasCompletedOnboarding: boolean;
  manifestVersion: string;
  manifestGeorgeReady: boolean;
  postRestoreSyncRequired?: boolean;
  postRestoreSyncReasonRo?: string | null;
  lastRestoredBackupAt?: string | null;
  localProofRetentionDays: number; // default 30; 0 = keep permanently; allowed: 0 | 7 | 30 | 90
  activePortalAccountId?: string | null;
  sourceIbanByAccountId?: Record<string, { iban: string; label: string }>;
  invoicesGroupBy?: 'churches' | 'months';
  locationOrderByAccount?: Record<string, string[]>;
}

export interface UpdateSettingsInput {
  defaultSourceIban?: string;
  defaultSourceLabel?: string;
  allowedConferenceIbans?: string[];
  amountWarningBani?: string;
  amountHardBlockBani?: string;
  whatsappMode?: WhatsAppMode;
  whatsappAutoSendTosAccepted?: boolean;
  customBrowserPath?: string;
  remoteManifestEnabled?: boolean;
  remoteManifestUrl?: string;
  proofTemplateTu?: string;
  proofTemplatePolite?: string;
  reimbursementTemplateTu?: string;
  reimbursementTemplatePolite?: string;
  advanceRequestTemplateTu?: string;
  advanceRequestTemplatePolite?: string;
  hasCompletedOnboarding?: boolean;
  postRestoreSyncRequired?: boolean;
  postRestoreSyncReasonRo?: string | null;
  lastRestoredBackupAt?: string | null;
  localProofRetentionDays?: number;
  activePortalAccountId?: string | null;
  sourceIbanByAccountId?: Record<string, { iban: string; label: string }>;
  invoicesGroupBy?: 'churches' | 'months';
  locationOrderByAccount?: Record<string, string[]>;
}

export interface LocalProofStorageStats {
  fileCount: number;
  totalBytes: number;
  eligibleForCleanupCount: number;
  retentionDays: number;
}

export interface LocalProofCleanupResult {
  deletedCount: number;
  freedBytes: number;
  skippedProtectedCount: number;
  remainingFileCount: number;
  remainingBytes: number;
}

export interface OpenTransferProofResult {
  filePath: string;
  source: 'local' | 'portal_cache';
}

export interface BrowserDiscoveryResult {
  found: boolean;
  browser: 'chrome' | 'msedge' | 'custom' | null;
  executablePath: string | null;
  channel: 'chrome' | 'msedge' | null;
  checkedPaths: string[];
}

export type BatchItemStep =
  | 'queued'
  | 'awaiting_george_id'
  | 'capturing_pdf'
  | 'uploading_portal'
  | 'sending_whatsapp'
  | 'done'
  | 'needs_attention'
  | 'stopped'
  | 'failed_pre_submit';

export interface BatchItemProgress {
  transferId: string;
  invoiceRecordId: string;
  invoiceNumber: string;
  locationName: string;
  providerName: string;
  amountBani: string;
  status: TransferStatus;
  step: BatchItemStep;
  messageRo: string;
  archivedPdfPath: string | null;
  errorCode: string | null;
  bankConfirmed?: boolean;
  portalUploaded?: boolean;
  whatsappSkippedByUser?: boolean;
  whatsappDeliveryUncertain?: boolean;
}

export interface BatchRunProgress {
  batchId: string;
  phase: 'preflight' | 'bank_phase_a' | 'post_phase_b' | 'completed' | 'halted';
  activeIndex: number;
  totalCount: number;
  stopAfterCurrentRequested: boolean;
  items: BatchItemProgress[];
  headlineRo: string;
  detailRo: string;
  updatedAt: string;
}

export interface PreparedPaymentPreview {
  invoiceRecordId: string;
  portalAccountId: string;
  consumptionId: string;
  invoiceId: string;
  invoiceNumber: string;
  locationName: string;
  providerName: string;
  issueDate: string;
  amountBani: string;
  invoiceRemainingBani?: string;
  advanceCoveredBani?: string;
  sourceIban: string;
  destinationIban: string;
  beneficiaryName: string;
  paymentReference: string;
  referenceCompacted: boolean;
  exceedsReferenceLimit: boolean;
  exceedsWarningCeiling: boolean;
  exceedsHardBlockCeiling: boolean;
  cashierName: string;
  cashierPhoneE164: string;
  missingCashierPhone?: boolean;
  isPersonalLocation?: boolean;
  whatsappPreviewText: string;
  defaultWhatsappTemplateMode?: WhatsAppMessageKind;
  whatsappPreviewProofText?: string;
  whatsappPreviewReimbursementText?: string;
  minorNotes?: string[];
  whatsappBlockedReason: string | null;
  warnings: string[];
  hardBlocks: string[];
  matchingActiveAdvance?: {
    sourceId: string;
    remainingBani: string;
    providerName: string;
    locationName: string;
  } | null;
}

export interface ManualPdfInspection {
  sourcePath: string;
  sizeBytes: number;
  mimeType: string;
  isImage: boolean;
  wasDownscaled: boolean;
  downscaledPath: string | null;
  hasTextLayer: boolean;
  extractedTextSample: string;
  matchesAmount: boolean | null;
  matchesInvoiceNumber: boolean | null;
  matchesIban: boolean | null;
  detectedAmountHint: string | null;
  contradictions: string[];
  previewDataUrl: string | null; // Base64 PNG for Page 1 raster preview or downscaled image
  requiresVisualConfirmation: boolean;
}

export type BackupMode = 'full' | 'metadata_only';

export type BackupSourcePlatform = 'macos' | 'windows' | 'linux' | 'unknown';

export interface BackupDocumentEntry {
  transferId: string;
  portableRelPath: string; // POSIX relative path (no drive letters, no `..`, no absolute prefix)
  fileName: string;
  mimeType: string;
  sha256: string;
  sizeBytes: number;
  contentB64: string;
  verifiedAtExport: boolean;
}

export interface BackupAdvanceDocumentEntry {
  reconciliationId: string;
  portableRelPath: string;
  fileName: string;
  mimeType: string;
  sha256: string;
  sizeBytes: number;
  contentB64: string;
  verifiedAtExport: boolean;
}

export interface BackupRestoreConflict {
  transferId: string;
  invoiceNumber: string;
  locationName: string;
  reason:
    | 'local_higher_or_protected'
    | 'bank_order_mismatch'
    | 'amount_mismatch'
    | 'unique_invoice_conflict'
    | 'cashier_settlement_divergent';
  localStatus: TransferStatus;
  incomingStatus: TransferStatus;
  detailRo: string;
}

export interface BackupImportPreview {
  formatVersion: 1 | 2;
  exportedAt: string;
  schemaVersion: number;
  sourcePlatform: BackupSourcePlatform;
  locationsCount: number;
  transfersCount: number;
  documentsCount: number;
  documentsValidCount: number;
  documentsCorruptedCount: number;
  documentsMissingRefCount: number;
  transfersToInsert: number;
  transfersToUpdate: number;
  transfersProtectedLocal: number;
  conflicts: BackupRestoreConflict[];
  isOlderThanLocalHistory: boolean;
  isFreshDevice: boolean;
  requiresPostRestoreSync: boolean;
  hasBlockingConflicts?: boolean;
  warnings: string[];
  previewToken?: string;
  cancelled?: boolean;
}

export interface BackupExportResult {
  exported: boolean;
  filePath: string | null;
  recordCount: number;
  locationCount: number;
  cancelled?: boolean;
  formatVersion?: 1 | 2;
  mode?: BackupMode;
  documentsIncluded?: number;
  documentsMissing?: number;
  documentsCorrupted?: number;
  warnings?: string[];
}

export interface BackupImportSummary {
  imported: boolean;
  cancelled?: boolean;
  safetySnapshotPath: string | null;
  locationsMerged: number;
  transfersInserted: number;
  transfersUpdated: number;
  transfersProtectedKept: number;
  warnings: string[];
  formatVersion?: 1 | 2;
  documentsRestored?: number;
  documentsAlreadyPresent?: number;
  documentsMissing?: number;
  documentsCorrupted?: number;
  conflicts?: BackupRestoreConflict[];
  requiresPostRestoreSync?: boolean;
  postRestoreSyncReasonRo?: string | null;
}

export interface DiagnosticReport {
  generatedAt: string;
  appVersion: string;
  platform: string;
  arch: string;
  electronVersion: string;
  nodeVersion: string;
  browserStatus: BrowserDiscoveryResult;
  manifestVersion: string;
  manifestSource: 'bundled' | 'remote_verified';
  attentionCount: number;
  recentEvents: Array<{
    at: string;
    scope: string;
    level: 'info' | 'warn' | 'error';
    message: string;
  }>;
  redactedText: string;
}

export interface WhatsAppSessionStatus {
  mode: WhatsAppMode;
  state: 'idle' | 'qr_required' | 'connected' | 'error';
  messageRo: string;
}

export interface ManualAttachCommitResult {
  transfer: PaymentTransfer;
  portalUploaded: boolean;
  whatsappReady: boolean;
  whatsappMode: DeliveryMode;
  waMeUrl: string | null;
  whatsappMessageText: string | null;
}

export interface SyncProgressEvent {
  portalAccountId: string;
  stage:
    | 'auth'
    | 'turnstile_wait'
    | 'two_factor_wait'
    | 'dashboard'
    | 'locations'
    | 'loading_table'
    | 'uploading_proof'
    | 'verifying_upload'
    | 'done'
    | 'error';
  messageRo: string;
  current?: number;
  total?: number;
}

// ---------------------------------------------------------------------------
// Phase 3: Pastoral Cashier Ledger, Batch Imports & Community Reports
// ---------------------------------------------------------------------------

export type CashierRequestMode = 'advance_request' | 'reimbursement_request';
export type CashierRequestStatus = 'drafted' | 'opened_whatsapp' | 'confirmed_sent' | 'cancelled';

export interface CashierRequest {
  id: string;
  portalAccountId: string;
  consumptionId: string;
  invoiceRecordId: string;
  invoiceId: string;
  invoiceNumber: string;
  mode: CashierRequestMode;
  status: CashierRequestStatus;
  requestedBani: string;
  messageText: string;
  requestedAt: string;
  note: string;
  updatedAt: string;
}

export type CashierSettlementKind =
  | 'advance_from_cashier'
  | 'reimbursement_from_cashier'
  | 'reversal';

export type CashierPaymentMethod = 'cash' | 'bank_transfer';

export interface CashierSettlementAllocation {
  id: string;
  settlementId: string;
  invoiceRecordId: string;
  invoiceId: string;
  invoiceNumber: string;
  amountBani: string; // positive for receipts/reimbursements, negative for reversals
}

export interface CashierSettlement {
  id: string;
  portalAccountId: string;
  consumptionId: string;
  locationName: string;
  kind: CashierSettlementKind;
  reversesSettlementId: string | null;
  method: CashierPaymentMethod;
  totalAmountBani: string;
  settledAt: string;
  reference: string;
  note: string;
  allocations: CashierSettlementAllocation[];
  createdAt: string;
}

export interface InvoiceCashierSummary {
  invoiceRecordId: string;
  invoiceAmountBani: string;
  paidToConference: boolean;
  paidToConferenceAt: string | null;
  latestRequestMode: CashierRequestMode | null;
  latestRequestStatus: CashierRequestStatus | null;
  advanceReceivedBani: string;
  reimbursedBani: string;
  netSettledBani: string;
  remainingToCollectBani: string;
  advanceHeldUnpaidBani: string;
  toRecoverFromCashierBani: string;
  isPersonalLocation: boolean;
  historicalPaidUntracked?: boolean;
}

export interface PastoralDashboardSummary {
  toPayConferenceBani: string;
  overdueConferenceBani: string;
  overdueCount: number;
  attentionCount: number;
  missingOrUnuploadedProofsCount: number;
  requestedFromCashiersBani: string;
  advancesHeldBani: string;
  toRecoverFromCashiersBani: string;
  settledAndPaidBani: string;
  unreconciledPlaceholderAccountsCount: number;
}

export interface CashierOverview {
  summaries: InvoiceCashierSummary[];
  requests: CashierRequest[];
  settlements: CashierSettlement[];
  dashboardSummary: PastoralDashboardSummary;
}

export type StatementMatchConfidence =
  | 'exact'
  | 'manual_confirmed'
  | 'ambiguous'
  | 'unmatched'
  | 'duplicate';

export interface ImportedStatementEntry {
  id: string;
  fingerprint: string;
  sourceFileName: string;
  bookingDate: string;
  amountBani: string;
  currency: string;
  direction: 'debit' | 'credit';
  counterpartyName: string;
  counterpartyIban: string;
  paymentReference: string;
  bankOrderId: string | null;
  matchedTransferId: string | null;
  matchedInvoiceRecordId: string | null;
  matchConfidence: StatementMatchConfidence;
  importedAt: string;
}

export interface BatchProofPreviewItem {
  filePath: string;
  fileName: string;
  sizeBytes: number;
  sha256: string;
  duplicateKind: 'none' | 'in_batch' | 'already_archived';
  hasTextLayer: boolean;
  requiresVisualConfirmation: boolean;
  proposedInvoiceRecordId: string | null;
  proposedInvoiceNumber: string | null;
  proposedLocationName: string | null;
  candidateInvoiceRecordIds: string[];
  matchConfidence: 'exact' | 'ambiguous' | 'unmatched' | 'duplicate';
  warnings: string[];
  errors: string[];
}

export interface BatchProofImportPreview {
  previewToken?: string;
  items: BatchProofPreviewItem[];
  totalFiles: number;
  exactCount: number;
  ambiguousCount: number;
  unmatchedCount: number;
  duplicateCount: number;
  invalidCount: number;
  warnings: string[];
  cancelled?: boolean;
}

export interface BatchProofImportResult {
  importedCount: number;
  skippedDuplicateCount: number;
  skippedInvalidCount: number;
  archivedTransferIds: string[];
  warnings: string[];
}

export interface StatementCsvPreviewRow {
  rowIndex: number;
  fingerprint: string;
  bookingDate: string;
  amountBani: string;
  currency: string;
  direction: 'debit' | 'credit';
  counterpartyName: string;
  counterpartyIban: string;
  paymentReference: string;
  bankOrderId: string | null;
  isDuplicate: boolean;
  proposedTransferId: string | null;
  proposedInvoiceRecordId: string | null;
  proposedInvoiceNumber: string | null;
  candidateTransferIds: string[];
  matchConfidence: StatementMatchConfidence;
  warnings: string[];
}

export interface StatementCsvImportPreview {
  previewToken?: string;
  sourceFileName: string;
  delimiter: ',' | ';';
  rows: StatementCsvPreviewRow[];
  totalRows: number;
  duplicateCount: number;
  exactCount: number;
  ambiguousCount: number;
  unmatchedCount: number;
  parseErrors: string[];
  cancelled?: boolean;
}

export interface StatementImportProgressEvent {
  phase: 'reading' | 'parsing' | 'matching' | 'done';
  processedRows: number;
  totalRows: number;
  percent: number;
  messageRo: string;
}

export interface StatementCsvImportResult {
  importedCount: number;
  skippedDuplicateCount: number;
  skippedErrorCount: number;
  warnings: string[];
}

export type ReportDateAxis = 'invoice_month' | 'payment_date';

export interface CommunityReportRow {
  period: string; // YYYY-MM or 'nedatat'
  portalAccountId: string;
  consumptionId: string;
  locationName: string;
  invoiceRecordId: string;
  invoiceNumber: string;
  providerName: string;
  invoiceMonth: string;
  issueDate: string;
  dueDate: string | null;
  paidAt: string | null;
  invoiceAmountBani: string;
  paidToConferenceBani: string;
  coveredByAdvanceBani?: string;
  unpaidBani: string;
  isPersonalLocation: boolean;
  isOffsettingPair?: boolean;
  isPartialPaid?: boolean;
  hasDataContradiction?: boolean;
  dataContradictionNoteRo?: string | null;
  statusLabelRo: string;
}

export interface CommunityReportGroup {
  period: string;
  portalAccountId: string;
  consumptionId: string;
  locationName: string;
  invoiceCount: number;
  invoicedBani: string;
  paidToConferenceBani: string;
  coveredByAdvanceBani?: string;
  unpaidBani: string;
}

export interface CashierMonthlyPdfExportResult {
  exported: boolean;
  cancelled?: boolean;
  filePath: string | null;
  confirmedCount: number;
  totalConfirmedBani: string;
  excludedUncertainCount: number;
}

export interface MonthlyCommunityReport {
  axis: ReportDateAxis;
  year: number | null;
  month: string | null;
  consumptionId: string | null;
  generatedAt: string;
  rows: CommunityReportRow[];
  groups: CommunityReportGroup[];
  totals: {
    invoiceCount: number;
    invoicedBani: string;
    paidToConferenceBani: string;
    coveredByAdvanceBani?: string;
    unpaidBani: string;
  };
}

export type PortalHistoryScope = 'all' | 'current_year' | 'last_12_months';

export interface PortalHistoryImportPreview {
  scope: PortalHistoryScope;
  totalPaidOnPortal: number;
  alreadyInHistoryCount: number;
  newToImportCount: number;
  withProofBlobCount: number;
  withoutProofBlobCount: number;
  downloadableMissingLocalCount: number;
  totalAmountBani: string;
  churchesCount: number;
  oldestIssueDate: string | null;
  newestIssueDate: string | null;
}

export interface PortalHistoryImportProgressEvent {
  stage: 'linking' | 'downloading' | 'done';
  current: number;
  total: number;
  downloadedCount: number;
  failedDownloadCount: number;
  messageRo: string;
}

export interface PortalHistoryImportResult {
  scope: PortalHistoryScope;
  importedCount: number;
  alreadyExistedCount: number;
  downloadedLocalPdfCount: number;
  downloadFailedCount: number;
  skippedDownloadNoBlobCount: number;
  downloadWarnings: string[];
}
