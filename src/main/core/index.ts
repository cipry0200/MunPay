export {
  classifyAndReconcileInvoices,
  isDummyConferenceRef,
  type RawPortalInvoiceRow,
  type RawLocationInvoiceInput,
  type ClassifiedLocationSummary,
  type ClassifiedPortalAccountResult
} from './invoice-sync';
export {
  PdfVerifier,
  MAX_PORTAL_UPLOAD_BYTES,
  MIN_OFFICIAL_BCR_PDF_BYTES,
  TARGET_IMAGE_MAX_BYTES,
  buildAmountSearchVariants,
  type PdfTextExtractor,
  type ImageDownscaler
} from './pdf-verifier';
export {
  LocalTesseractOcrEngine,
  encodePdfImageToPng,
  upscalePdfImageBilinear2x,
  resolveOfflineOcrResources,
  type IPdfOcrEngine,
  type PdfOcrErrorCode,
  type PdfOcrResult,
  type OfflineOcrResources,
  type LocalTesseractOcrOptions
} from './local-ocr';
export {
  PaymentOrchestrator,
  type PaymentOrchestratorDeps,
  type PowerSaveBlockerHook
} from './payment-orchestrator';
export { DiagnosticRedactor } from './diagnostic-redactor';
export {
  startMonotonicTimer,
  measureStageMetric,
  sanitizeStageCode,
  formatAnonymousStageLog,
  STAGE_DIAGNOSTIC_CODES,
  type BankStageName,
  type StageOutcomeCode,
  type StageDiagnosticCode,
  type StageTimingMetric
} from './stage-telemetry';
export {
  stripDiacritics,
  normalizeMatchText,
  extractCurrencyAmounts,
  hasExactRonAmount,
  hasExactDebitRonAmount,
  hasExactBoundedReference,
  classifyBankStatusText,
  classifyDetailedBankStatus,
  extractDateDayNumbers,
  extractProvenBankDateIso,
  extractBankPrintedReference,
  extractSourceAccountHolder,
  matchesTimeWindow,
  verifyOfficialModalDom,
  verifyExpandedDrRowForImageReceiptModal,
  matchDebitTransactionRow,
  matchLegacyOrderRow,
  matchFailedOrderRow,
  matchFailedOrderRows,
  matchFailedOrderText,
  type BankStatusKind,
  type DetailedBankStatusKind,
  type BankStatusEvidence,
  type ModalVerificationCode,
  type OfficialModalSnapshot,
  type DetailedStatusClassification,
  type OfficialModalVerificationResult,
  type ParsedCurrencyAmount,
  type TimeWindowOptions,
  type MatchCollectionResult
} from './transaction-matcher';
export {
  PLACEHOLDER_IMPORTED_EMAIL,
  isPersonalScope,
  toBucharestDateOnly,
  toBucharestMonth
} from './date-utils';
export {
  BatchImporter,
  detectCsvDelimiter,
  parseRfc4180Csv,
  parseCsvDateToIso,
  parseCsvAmountToBani,
  computeStatementRowFingerprint,
  parseStatementCsvContent,
  MAX_STATEMENT_CSV_BYTES,
  type BatchImporterDeps
} from './batch-importer';
export {
  buildStatementMatchIndex,
  matchStatementRowWithIndex,
  matchStatementPreviewFromContent,
  isRowIbanCompatible,
  type IndexedTransfer,
  type IndexedInvoice,
  type StatementMatchIndex,
  type StatementRowMatchResult,
  type MatchStatementPreviewInput
} from './statement-matcher';
export {
  ReportsService,
  neutralizeCsvFormula,
  type ReportsServiceDeps
} from './reports-service';
export {
  buildCashierMonthlySummaryData,
  renderCashierMonthlyPdfBytes,
  renderCashierMonthlyPdfBuffer,
  type CashierMonthlySummaryRow,
  type CashierMonthlySummaryData,
  type BuildCashierSummaryOptions
} from './report-pdf-builder';
export {
  ProofRetentionService,
  type ProofRetentionServiceDeps
} from './proof-retention';
export {
  PortalHistoryImporter,
  normalizePortalOpDate,
  normalizePortalOpNumber,
  computeEffectivePaidAmountBani,
  matchesPortalHistoryScope,
  type PortalHistoryImporterDeps
} from './portal-history-importer';
