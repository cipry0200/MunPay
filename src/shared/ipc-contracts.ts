/**
 * Strict Zod schemas for IPC requests and the typed `WindowApi` bridge
 * exposed via `contextBridge.exposeInMainWorld('api', ...)`.
 *
 * All monetary amounts (`*Bani`) are decimal integer strings.
 */

import { z } from 'zod';
import { TRANSFER_STATUSES } from './fsm';
import type {
  AdvanceAllocation,
  AdvanceOverview,
  AdvanceReconciliation,
  AdvanceSource,
  AppSettings,
  BackupExportResult,
  BackupImportPreview,
  BackupImportSummary,
  BackupMode,
  BatchProofImportPreview,
  BatchProofImportResult,
  BatchRunProgress,
  BrowserDiscoveryResult,
  CashierMonthlyPdfExportResult,
  ChurchLocation,
  DashboardSnapshot,
  DiagnosticReport,
  InvoiceLineItem,
  LocalProofCleanupResult,
  LocalProofStorageStats,
  ManualAttachCommitResult,
  ManualPdfInspection,
  MonthlyCommunityReport,
  OpenTransferProofResult,
  PaymentTransfer,
  PortalAccount,
  PortalHistoryImportPreview,
  PortalHistoryImportProgressEvent,
  PortalHistoryImportResult,
  PortalHistoryScope,
  PreparedPaymentPreview,
  SourceAccountInfo,
  StatementCsvImportPreview,
  StatementCsvImportResult,
  StatementImportProgressEvent,
  SyncProgressEvent,
  UpdateSettingsInput,
  UploadAdvancePortalProofResult,
  VerifyAdvancePortalProofResult,
  WhatsAppSessionStatus
} from './types';

export const BaniStringSchema = z
  .string()
  .trim()
  .regex(/^-?\d+$/, 'Suma în bani trebuie să fie un șir întreg.');

export const PositiveBaniStringSchema = z
  .string()
  .trim()
  .regex(/^[1-9]\d*$/, 'Suma trebuie să fie pozitivă.');

export const IbanSchema = z
  .string()
  .trim()
  .min(15)
  .max(42)
  .transform((s) => s.replace(/[\s-]+/g, '').toUpperCase());

export const LocationRuleSchema = z.enum([
  'BANK_TRANSFER',
  'SKIP_EXTERNAL_FUND',
  'TRACK_ADVANCE',
  'PERSONAL_NO_CASHIER'
]);

export const FormalitySchema = z.enum(['tu', 'dumneavoastra']);
export const WhatsAppModeSchema = z.enum(['wa_me_manual', 'web_cdp_auto']);
export const PortalAccountKindSchema = z.enum(['biserici', 'personal']);
export const TransferStatusSchema = z.enum(TRANSFER_STATUSES);

export const SavePortalAccountSchema = z.object({
  id: z.string().min(1).max(64).optional(),
  label: z.string().trim().min(1).max(80),
  email: z.string().trim().email(),
  password: z.string().min(1).max(256).optional(),
  kind: PortalAccountKindSchema
});

export const DeletePortalAccountSchema = z.object({
  portalAccountId: z.string().min(1).max(64)
});

export const SyncInvoicesSchema = z.object({
  portalAccountId: z.string().min(1).max(64).optional()
});

export const SetInvoiceHiddenSchema = z.object({
  invoiceRecordId: z.string().min(1).max(160),
  hidden: z.boolean(),
  reason: z.string().trim().max(120).optional()
});

export const SetInvoicesHiddenBulkSchema = z.object({
  invoiceRecordIds: z.array(z.string().min(1).max(160)).min(1).max(200),
  hidden: z.boolean(),
  reason: z.string().trim().max(120).optional()
});

export const PositiveBaniSchema = z
  .string()
  .trim()
  .regex(/^[1-9]\d{0,14}$/, 'Suma în bani trebuie să fie pozitivă.');

export const NonNegativeBaniSchema = z
  .string()
  .trim()
  .regex(/^(0|[1-9]\d{0,14})$/, 'Suma în bani trebuie să fie 0 sau pozitivă.');

export const SignedNonZeroBaniSchema = z
  .string()
  .trim()
  .regex(/^-?[1-9]\d{0,14}$/, 'Ajustarea în bani trebuie să fie un număr întreg nenul.');

export const AdvanceCutoffModeSchema = z.enum(['cutoff_date', 'as_of_now']);

const IsoDateSchema = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Data trebuie să fie în format YYYY-MM-DD.');

export const ListAdvanceSchema = z
  .object({
    portalAccountId: z.string().min(1).max(64).optional(),
    consumptionId: z.string().min(1).max(32).optional(),
    includeArchived: z.boolean().optional(),
    includeReversed: z.boolean().optional()
  })
  .optional();

export const InitialAdvanceCheckpointSchema = z.object({
  cutoffMode: AdvanceCutoffModeSchema,
  effectiveDate: IsoDateSchema,
  confirmedBalanceBani: NonNegativeBaniSchema,
  sourceDocumentPath: z.string().trim().min(1).max(1024).optional(),
  note: z.string().trim().max(240).optional()
});

export const CreateAdvanceSourceSchema = z
  .object({
    portalAccountId: z.string().min(1).max(64),
    consumptionId: z.string().min(1).max(32),
    locationName: z.string().trim().max(160).optional(),
    providerName: z.string().trim().max(160).optional(),
    allowAnyProvider: z.boolean().optional(),
    sourceKind: z.enum(['invoice_paid', 'manual_credit']),
    sourceInvoiceRecordId: z.string().min(1).max(160).optional(),
    sourceInvoiceNumber: z.string().trim().max(80).optional(),
    sourceTransferId: z.string().min(1).max(80).optional(),
    initialAmountBani: PositiveBaniSchema,
    note: z.string().trim().max(240).optional(),
    initialCheckpoint: InitialAdvanceCheckpointSchema.optional()
  })
  .superRefine((data, ctx) => {
    const providerMissing = !data.providerName?.trim();
    if (
      !data.allowAnyProvider &&
      ((data.sourceKind === 'manual_credit' && providerMissing) ||
        (data.sourceKind === 'invoice_paid' && data.providerName !== undefined && providerMissing))
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['providerName'],
        message:
          'Selectează un furnizor pentru acest avans sau bifează explicit „Valabil pentru orice furnizor”.'
      });
    }
  });

export const UpdateAdvanceSourceSchema = z
  .object({
    advanceSourceId: z.string().min(1).max(80),
    providerName: z.string().trim().max(160).optional(),
    allowAnyProvider: z.boolean().optional(),
    note: z.string().trim().max(240).optional()
  })
  .refine(
    (data) =>
      data.providerName !== undefined ||
      data.allowAnyProvider !== undefined ||
      data.note !== undefined,
    {
      message: 'Specificați furnizorul sau o notă de actualizat.'
    }
  )
  .superRefine((data, ctx) => {
    if (data.providerName !== undefined && !data.providerName.trim() && data.allowAnyProvider !== true) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['providerName'],
        message:
          'Selectează un furnizor sau bifează explicit „Valabil pentru orice furnizor”.'
      });
    }
  });

export const RecordAdvanceCheckpointSchema = z.object({
  advanceSourceId: z.string().min(1).max(80),
  cutoffMode: AdvanceCutoffModeSchema,
  effectiveDate: IsoDateSchema,
  confirmedBalanceBani: NonNegativeBaniSchema,
  sourceDocumentPath: z.string().trim().min(1).max(1024).optional(),
  note: z.string().trim().max(240).optional()
});

export const RecordAdvanceAdjustmentSchema = z.object({
  advanceSourceId: z.string().min(1).max(80),
  effectiveDate: IsoDateSchema,
  deltaBani: SignedNonZeroBaniSchema,
  linkedInvoiceRecordId: z.string().min(1).max(160).optional(),
  sourceDocumentPath: z.string().trim().min(1).max(1024).optional(),
  note: z.string().trim().max(240).optional()
});

export const ReverseAdvanceReconciliationSchema = z.object({
  reconciliationId: z.string().min(1).max(80),
  note: z.string().trim().max(240).optional()
});

export const OpenAdvanceDocumentSchema = z.object({
  reconciliationId: z.string().min(1).max(80)
});

export const UploadAdvancePortalProofSchema = z.object({
  invoiceRecordId: z.string().min(1).max(160),
  filePath: z.string().trim().min(1).max(1024).optional(),
  reconciliationId: z.string().min(1).max(80).optional()
});

export const VerifyAdvancePortalProofSchema = z.object({
  invoiceRecordId: z.string().min(1).max(160)
});

export const ArchiveAdvanceSourceSchema = z.object({
  advanceSourceId: z.string().min(1).max(80)
});

export const AllocateAdvanceSchema = z.object({
  advanceSourceId: z.string().min(1).max(80),
  targetInvoiceRecordId: z.string().min(1).max(160),
  allocatedBani: PositiveBaniSchema,
  note: z.string().trim().max(240).optional()
});

export const AllocateAdvanceBatchItemSchema = z.object({
  targetInvoiceRecordId: z.string().min(1).max(160),
  allocatedBani: PositiveBaniSchema.optional()
});

export const AllocateAdvanceBatchSchema = z
  .object({
    advanceSourceId: z.string().min(1).max(80),
    items: z.array(AllocateAdvanceBatchItemSchema).min(1).max(100),
    note: z.string().trim().max(240).optional()
  })
  .superRefine((data, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < data.items.length; i++) {
      const id = data.items[i]!.targetInvoiceRecordId;
      if (seen.has(id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['items', i, 'targetInvoiceRecordId'],
          message: 'Lista de facturi selectate conține intrări duplicate.'
        });
      }
      seen.add(id);
    }
  });

export const ReverseAdvanceAllocationSchema = z.object({
  allocationId: z.string().min(1).max(80),
  note: z.string().trim().max(240).optional()
});

export const GetInvoiceLinesSchema = z.object({
  portalAccountId: z.string().min(1).max(64),
  consumptionId: z.string().min(1).max(32),
  month: z.string().regex(/^\d{4}-\d{2}$/),
  invoiceNumber: z.string().min(1).max(64)
});

export const UpdateLocationConfigSchema = z.object({
  portalAccountId: z.string().min(1).max(64),
  consumptionId: z.string().min(1).max(32),
  rule: LocationRuleSchema,
  cashierName: z.string().trim().max(100),
  cashierPhone: z.string().trim().max(32),
  formality: FormalitySchema,
  sendReimbursementTemplate: z.boolean()
});

export const PrepareBatchSchema = z.object({
  invoiceRecordIds: z.array(z.string().min(1).max(160)).min(1).max(50),
  allowDuplicateSiblings: z.boolean().optional().default(false)
});

export const ExpectedPreviewSchema = z.object({
  invoiceRecordId: z.string().min(1).max(160),
  amountBani: PositiveBaniStringSchema,
  destinationIban: IbanSchema,
  paymentReference: z.string().min(1).max(200),
  beneficiaryName: z.string().trim().min(1).max(160).optional(),
  issueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()
});

export const StartBatchSchema = z
  .object({
    invoiceRecordIds: z.array(z.string().min(1).max(160)).min(1).max(50),
    sourceIban: z.union([z.literal(''), IbanSchema]),
    allowDuplicateSiblings: z.boolean().optional().default(false),
    confirmedWarnings: z.boolean(),
    skipWhatsAppInvoiceIds: z.array(z.string().min(1).max(160)).max(50).optional().default([]),
    whatsappTemplateByInvoiceId: z
      .record(z.string().min(1).max(160), z.enum(['proof', 'reimbursement']))
      .optional()
      .default({}),
    expectedPreviews: z.array(ExpectedPreviewSchema).min(1).max(50)
  })
  .superRefine((data, ctx) => {
    const invoiceIdSet = new Set<string>();
    for (let i = 0; i < data.invoiceRecordIds.length; i++) {
      const id = data.invoiceRecordIds[i]!;
      if (invoiceIdSet.has(id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['invoiceRecordIds', i],
          message: 'Lista de facturi selectate conține intrări duplicate.'
        });
      }
      invoiceIdSet.add(id);
    }

    const previewIdSet = new Set<string>();
    for (let i = 0; i < data.expectedPreviews.length; i++) {
      const id = data.expectedPreviews[i]!.invoiceRecordId;
      if (previewIdSet.has(id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['expectedPreviews', i, 'invoiceRecordId'],
          message: 'Lista de previzualizări confirmate conține intrări duplicate.'
        });
      }
      previewIdSet.add(id);
    }

    if (data.expectedPreviews.length !== data.invoiceRecordIds.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['expectedPreviews'],
        message:
          'Numărul previzualizărilor confirmate trebuie să corespundă exact numărului de facturi selectate.'
      });
      return;
    }

    for (const id of invoiceIdSet) {
      if (!previewIdSet.has(id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['expectedPreviews'],
          message:
            'Previzualizările confirmate nu acoperă exact toate facturile selectate.'
        });
        return;
      }
    }
  });

export const TransferIdSchema = z.object({
  transferId: z.string().min(1).max(128)
});

export const RecoverMissingPdfSchema = z.object({
  transferId: z.string().min(1).max(128),
  filePath: z.string().min(1).max(1024),
  visualConfirmed: z.boolean()
});

export const ManualResolveReconcileSchema = z.object({
  transferId: z.string().min(1).max(128),
  outcome: z.enum(['not_executed', 'executed_with_pdf']),
  pdfFilePath: z.string().min(1).max(1024).optional(),
  userAttested: z.literal(true)
});

export const InspectManualPdfSchema = z.object({
  invoiceRecordId: z.string().min(1).max(160),
  filePath: z.string().min(1).max(1024)
});

export const CommitManualAttachSchema = z.object({
  invoiceRecordId: z.string().min(1).max(160),
  filePath: z.string().min(1).max(1024),
  visualConfirmed: z.boolean(),
  contradictionOverrideConfirmed: z.boolean(),
  skipPortalUploadIfAlreadyDone: z.boolean().optional().default(false),
  skipWhatsApp: z.boolean().optional().default(false)
});

export const PortalAlreadyPaidSendCashierSchema = z.object({
  invoiceRecordId: z.string().min(1).max(160)
});

export const SendWhatsAppSchema = z.object({
  transferId: z.string().min(1).max(128),
  mode: WhatsAppModeSchema.optional(),
  forceResendAfterDedupWarning: z.boolean().optional().default(false),
  explicitManualSend: z.boolean().optional().default(false),
  templateMode: z.enum(['proof', 'reimbursement']).optional()
});

export const MarkCashierNotifiedSchema = z.object({
  transferId: z.string().min(1).max(128),
  skippedNoPhone: z.boolean().optional().default(false),
  skippedByUser: z.boolean().optional().default(false)
});

export const ListTransfersFilterSchema = z.object({
  portalAccountId: z.string().max(64).optional(),
  consumptionId: z.string().max(32).optional(),
  month: z.string().regex(/^\d{4}-\d{2}$/).optional(),
  status: TransferStatusSchema.optional()
});

export const UpdateSettingsSchema = z.object({
  defaultSourceIban: IbanSchema.optional(),
  defaultSourceLabel: z.string().trim().max(80).optional(),
  allowedConferenceIbans: z.array(IbanSchema).min(1).max(10).optional(),
  amountWarningBani: PositiveBaniStringSchema.optional(),
  amountHardBlockBani: PositiveBaniStringSchema.optional(),
  whatsappMode: WhatsAppModeSchema.optional(),
  whatsappAutoSendTosAccepted: z.boolean().optional(),
  customBrowserPath: z.string().trim().max(1024).optional(),
  remoteManifestEnabled: z.boolean().optional(),
  remoteManifestUrl: z.string().trim().max(512).optional(),
  proofTemplateTu: z.string().min(1).max(2000).optional(),
  proofTemplatePolite: z.string().min(1).max(2000).optional(),
  reimbursementTemplateTu: z.string().min(1).max(2000).optional(),
  reimbursementTemplatePolite: z.string().min(1).max(2000).optional(),
  advanceRequestTemplateTu: z.string().min(1).max(2000).optional(),
  advanceRequestTemplatePolite: z.string().min(1).max(2000).optional(),
  hasCompletedOnboarding: z.boolean().optional(),
  localProofRetentionDays: z.union([z.literal(0), z.literal(7), z.literal(30), z.literal(90)]).optional(),
  activePortalAccountId: z.string().min(1).max(64).nullable().optional(),
  sourceIbanByAccountId: z
    .record(
      z.string().min(1).max(64),
      z.object({
        iban: z.union([z.literal(''), IbanSchema]),
        label: z.string().trim().max(80)
      })
    )
    .optional(),
  invoicesGroupBy: z.enum(['churches', 'months']).optional(),
  locationOrderByAccount: z
    .record(
      z.string().trim().min(1).max(64),
      z.array(z.string().trim().min(1).max(64)).max(200)
    )
    .refine((rec) => Object.keys(rec).length <= 100, {
      message: 'Ordinea locațiilor conține prea multe conturi.'
    })
    .optional()
});

export const CleanupProofsSchema = z
  .object({
    retentionDays: z.union([z.literal(0), z.literal(7), z.literal(30), z.literal(90)]).optional()
  })
  .optional();

export const ReconnectPortalAccountSchema = z.object({
  portalAccountId: z.string().min(1).max(64),
  label: z.string().trim().min(1).max(80),
  email: z.string().trim().email(),
  password: z.string().min(1).max(256)
});

export const ReportDateAxisSchema = z.enum(['invoice_month', 'payment_date']);

export const ImportCommitProofsSchema = z.object({
  previewToken: z.string().min(8).max(128),
  items: z
    .array(
      z.object({
        fileIndex: z.number().int().min(0).max(200),
        invoiceRecordId: z.string().min(1).max(160),
        visualConfirmed: z.boolean()
      })
    )
    .min(1)
    .max(200)
});

export const ImportCommitStatementCsvSchema = z.object({
  previewToken: z.string().min(8).max(128),
  decisions: z
    .array(
      z.object({
        rowIndex: z.number().int().min(0).max(5000),
        fingerprint: z.string().min(8).max(128),
        selectedTransferId: z.string().min(1).max(128).nullable(),
        selectedInvoiceRecordId: z.string().min(1).max(160).nullable()
      })
    )
    .min(1)
    .max(5000)
});

export const ReportsGenerateSchema = z.object({
  axis: ReportDateAxisSchema.default('invoice_month'),
  year: z.number().int().min(2000).max(2100).nullable().optional(),
  month: z.string().regex(/^\d{4}-\d{2}$/).nullable().optional(),
  portalAccountId: z.string().max(64).nullable().optional(),
  consumptionId: z.string().max(32).nullable().optional()
});

export const ReportsExportPdfSchema = ReportsGenerateSchema;

export const PortalHistoryScopeSchema = z.enum(['all', 'current_year', 'last_12_months']);

export const PreviewPortalHistoryImportSchema = z.object({
  scope: PortalHistoryScopeSchema.optional().default('all'),
  portalAccountId: z.string().min(1).max(64).nullable().optional()
});

export const CommitPortalHistoryImportSchema = z.object({
  scope: PortalHistoryScopeSchema.optional().default('all'),
  downloadLocalPdfs: z.boolean().optional().default(false),
  portalAccountId: z.string().min(1).max(64).nullable().optional()
});

export const SaveGeorgeUserIdSchema = z.object({
  userId: z
    .string()
    .transform((s) => s.replace(/[\s\u00A0\u200B-\u200D\uFEFF]+/g, ''))
    .pipe(z.string().min(3).max(64))
});

export const BackupPassphraseSchema = z.object({
  passphrase: z.string().min(8).max(256)
});

export const BackupModeSchema = z.enum(['full', 'metadata_only']);

export const BackupExportSchema = z.object({
  passphrase: z.string().min(8).max(256),
  mode: BackupModeSchema.optional().default('full')
});

export const BackupImportSchema = z.object({
  passphrase: z.string().min(8).max(256),
  previewToken: z.string().min(8).max(128).optional()
});

export const OpenPathSchema = z.object({
  filePath: z.string().min(1).max(1024)
});

export const OpenExternalSchema = z.object({
  url: z.string().url().refine(
    (u) => u.startsWith('https://'),
    'Doar linkuri securizate HTTPS sunt permise.'
  )
});

export const IPC_CHANNELS = {
  // Dashboard & Portal
  dashboardGetSnapshot: 'dashboard:getSnapshot',
  portalSaveAccount: 'portal:saveAccount',
  portalReconnectAccount: 'portal:reconnectAccount',
  portalDeleteAccount: 'portal:deleteAccount',
  portalSyncInvoices: 'portal:syncInvoices',
  portalGetInvoiceLines: 'portal:getInvoiceLines',
  locationUpdateConfig: 'location:updateConfig',
  invoiceSetHidden: 'invoice:setHidden',
  invoiceSetHiddenBulk: 'invoice:setHiddenBulk',

  // Invoice-level Advance Ledger
  advanceList: 'advance:list',
  advanceCreateSource: 'advance:createSource',
  advanceUpdateSource: 'advance:updateSource',
  advanceArchiveSource: 'advance:archiveSource',
  advanceAllocate: 'advance:allocate',
  advanceAllocateBatch: 'advance:allocateBatch',
  advanceReverseAllocation: 'advance:reverseAllocation',
  advanceRecordCheckpoint: 'advance:recordCheckpoint',
  advanceRecordAdjustment: 'advance:recordAdjustment',
  advanceReverseReconciliation: 'advance:reverseReconciliation',
  advancePickDocumentFile: 'advance:pickDocumentFile',
  advanceOpenDocument: 'advance:openDocument',
  advanceUploadPortalProof: 'advance:uploadPortalProof',
  advanceVerifyPortalProof: 'advance:verifyPortalProof',

  // Bank & Batch Payment
  bankDiscoverSourceAccounts: 'bank:discoverSourceAccounts',
  bankSaveGeorgeUserId: 'bank:saveGeorgeUserId',
  bankPrepareBatch: 'bank:prepareBatch',
  bankStartBatch: 'bank:startBatch',
  bankStopAfterCurrent: 'bank:stopAfterCurrent',
  bankGetActiveBatch: 'bank:getActiveBatch',

  // Recovery & Reconciliation
  transferList: 'transfer:list',
  transferAutoReconcile: 'transfer:autoReconcile',
  transferManualResolve: 'transfer:manualResolve',
  transferRetryPdfCapture: 'transfer:retryPdfCapture',
  transferRetryPortalUpload: 'transfer:retryPortalUpload',
  transferRecoverMissingPdf: 'transfer:recoverMissingPdf',
  transferDeleteFailed: 'transfer:deleteFailed',
  transferClearFailed: 'transfer:clearFailed',
  transferOpenProof: 'transfer:openProof',

  // Manual Attach Fallback
  manualPickProofFile: 'manual:pickProofFile',
  manualInspectPdf: 'manual:inspectPdf',
  manualCommitAttach: 'manual:commitAttach',
  manualPortalAlreadyPaidCashierOnly: 'manual:portalAlreadyPaidCashierOnly',

  // WhatsApp
  whatsappCheckSession: 'whatsapp:checkSession',
  whatsappStartSend: 'whatsapp:startSend',
  whatsappMarkCashierNotified: 'whatsapp:markCashierNotified',

  // Settings, Backup, Browser, Diagnostics
  settingsGet: 'settings:get',
  settingsUpdate: 'settings:update',
  storageGetProofStats: 'storage:getProofStats',
  storageCleanupProofs: 'storage:cleanupProofs',
  storageOpenProofFolder: 'storage:openProofFolder',
  browserCheck: 'browser:check',
  backupExport: 'backup:export',
  backupPreview: 'backup:preview',
  backupImport: 'backup:import',
  diagnosticsBuild: 'diagnostics:build',
  diagnosticsCopyRedacted: 'diagnostics:copyRedacted',

  // Batch Imports & Community Reports
  importPreviewProofs: 'import:previewProofs',
  importCommitProofs: 'import:commitProofs',
  importPreviewStatementCsv: 'import:previewStatementCsv',
  importCommitStatementCsv: 'import:commitStatementCsv',
  importPreviewPortalHistory: 'import:previewPortalHistory',
  importCommitPortalHistory: 'import:commitPortalHistory',
  reportsGenerate: 'reports:generate',
  reportsExportCsv: 'reports:exportCsv',
  reportsExportPdf: 'reports:exportPdf',

  // Safe OS actions
  osOpenPdf: 'os:openPdf',
  osRevealFile: 'os:revealFile',
  osOpenExternal: 'os:openExternal',
  appConfirmCloseResponse: 'app:confirmCloseResponse',

  // Main -> Renderer push events
  eventDashboardUpdated: 'event:dashboardUpdated',
  eventSyncProgress: 'event:syncProgress',
  eventBatchProgress: 'event:batchProgress',
  eventWhatsAppStatus: 'event:whatsappStatus',
  eventCloseGuardRequested: 'event:closeGuardRequested',
  eventPortalHistoryImportProgress: 'event:portalHistoryImportProgress',
  importProgress: 'import:progress'
} as const;

export type IpcChannel = (typeof IPC_CHANNELS)[keyof typeof IPC_CHANNELS];

export interface WindowApi {
  // Dashboard & Portal
  getDashboardSnapshot(): Promise<DashboardSnapshot>;
  savePortalAccount(input: z.infer<typeof SavePortalAccountSchema>): Promise<PortalAccount>;
  reconnectPortalAccount(input: z.infer<typeof ReconnectPortalAccountSchema>): Promise<PortalAccount>;
  deletePortalAccount(portalAccountId: string): Promise<void>;
  syncInvoices(portalAccountId?: string): Promise<DashboardSnapshot>;
  getInvoiceLines(input: z.infer<typeof GetInvoiceLinesSchema>): Promise<InvoiceLineItem[]>;
  updateLocationConfig(input: z.infer<typeof UpdateLocationConfigSchema>): Promise<ChurchLocation>;
  setInvoiceHidden(input: z.infer<typeof SetInvoiceHiddenSchema>): Promise<DashboardSnapshot>;
  setInvoicesHiddenBulk(
    input: z.infer<typeof SetInvoicesHiddenBulkSchema>
  ): Promise<DashboardSnapshot>;

  // Invoice-level Advance Ledger
  listAdvances(input?: z.infer<typeof ListAdvanceSchema>): Promise<AdvanceOverview>;
  createAdvanceSource(input: z.infer<typeof CreateAdvanceSourceSchema>): Promise<AdvanceSource>;
  updateAdvanceSource(input: z.infer<typeof UpdateAdvanceSourceSchema>): Promise<AdvanceSource>;
  archiveAdvanceSource(advanceSourceId: string): Promise<AdvanceSource>;
  allocateAdvance(input: z.infer<typeof AllocateAdvanceSchema>): Promise<{
    source: AdvanceSource;
    allocation: AdvanceAllocation;
  }>;
  allocateAdvanceBatch(input: z.infer<typeof AllocateAdvanceBatchSchema>): Promise<{
    source: AdvanceSource;
    allocations: AdvanceAllocation[];
    skippedInvoiceIds: string[];
  }>;
  reverseAdvanceAllocation(
    input: z.infer<typeof ReverseAdvanceAllocationSchema>
  ): Promise<{
    source: AdvanceSource;
    allocation: AdvanceAllocation;
  }>;
  recordAdvanceCheckpoint(
    input: z.infer<typeof RecordAdvanceCheckpointSchema>
  ): Promise<{
    source: AdvanceSource;
    reconciliation: AdvanceReconciliation;
  }>;
  recordAdvanceAdjustment(
    input: z.infer<typeof RecordAdvanceAdjustmentSchema>
  ): Promise<{
    source: AdvanceSource;
    reconciliation: AdvanceReconciliation;
  }>;
  reverseAdvanceReconciliation(
    input: z.infer<typeof ReverseAdvanceReconciliationSchema>
  ): Promise<{
    source: AdvanceSource;
    reconciliation: AdvanceReconciliation;
  }>;
  pickAdvanceDocumentFile(): Promise<string | null>;
  openAdvanceDocument(reconciliationId: string): Promise<void>;
  uploadAdvancePortalProof(
    input: z.infer<typeof UploadAdvancePortalProofSchema>
  ): Promise<UploadAdvancePortalProofResult>;
  verifyAdvancePortalProof(
    input: z.infer<typeof VerifyAdvancePortalProofSchema>
  ): Promise<VerifyAdvancePortalProofResult>;

  // Bank & Batch Payment
  discoverSourceAccounts(): Promise<SourceAccountInfo[]>;
  saveGeorgeUserId(userId: string): Promise<void>;
  prepareBatch(input: z.input<typeof PrepareBatchSchema>): Promise<PreparedPaymentPreview[]>;
  startBatch(input: z.input<typeof StartBatchSchema>): Promise<BatchRunProgress>;
  stopAfterCurrent(): Promise<void>;
  getActiveBatch(): Promise<BatchRunProgress | null>;

  // Recovery & Reconciliation
  listTransfers(filter?: z.infer<typeof ListTransfersFilterSchema>): Promise<PaymentTransfer[]>;
  autoReconcileTransfer(transferId: string): Promise<PaymentTransfer>;
  manualResolveReconcile(
    input: z.infer<typeof ManualResolveReconcileSchema>
  ): Promise<PaymentTransfer>;
  retryPdfCapture(transferId: string): Promise<PaymentTransfer>;
  retryPortalUpload(transferId: string): Promise<PaymentTransfer>;
  recoverMissingPdf(input: z.infer<typeof RecoverMissingPdfSchema>): Promise<PaymentTransfer>;
  deleteFailedTransfer(transferId: string): Promise<{ deleted: boolean }>;
  clearFailedTransfers(): Promise<{ deletedCount: number }>;
  openTransferProof(transferId: string): Promise<OpenTransferProofResult>;

  // Manual Attach Fallback
  pickProofFile(): Promise<string | null>;
  inspectManualPdf(input: z.infer<typeof InspectManualPdfSchema>): Promise<ManualPdfInspection>;
  commitManualAttach(input: z.input<typeof CommitManualAttachSchema>): Promise<ManualAttachCommitResult>;
  portalAlreadyPaidCashierOnly(invoiceRecordId: string): Promise<ManualAttachCommitResult>;

  // WhatsApp
  checkWhatsAppSession(): Promise<WhatsAppSessionStatus>;
  startWhatsAppSend(input: z.input<typeof SendWhatsAppSchema>): Promise<PaymentTransfer>;
  markCashierNotified(input: z.input<typeof MarkCashierNotifiedSchema>): Promise<PaymentTransfer>;

  // Settings, Backup, Browser, Diagnostics
  getSettings(): Promise<AppSettings>;
  updateSettings(input: UpdateSettingsInput): Promise<AppSettings>;
  getLocalProofStorageStats(): Promise<LocalProofStorageStats>;
  cleanupLocalProofs(input?: { retentionDays?: number }): Promise<LocalProofCleanupResult>;
  openLocalProofFolder(): Promise<void>;
  checkBrowser(): Promise<BrowserDiscoveryResult>;
  exportBackup(passphrase: string, mode?: BackupMode): Promise<BackupExportResult>;
  previewBackup(passphrase: string): Promise<BackupImportPreview>;
  importBackup(passphrase: string, previewToken?: string): Promise<BackupImportSummary>;
  buildDiagnostics(): Promise<DiagnosticReport>;
  copyRedactedDiagnostics(): Promise<string>;

  // Batch Imports & Community Reports
  previewProofImport(): Promise<BatchProofImportPreview>;
  commitProofImport(
    input: z.infer<typeof ImportCommitProofsSchema>
  ): Promise<BatchProofImportResult>;
  previewStatementCsvImport(): Promise<StatementCsvImportPreview>;
  commitStatementCsvImport(
    input: z.infer<typeof ImportCommitStatementCsvSchema>
  ): Promise<StatementCsvImportResult>;
  previewPortalHistoryImport(input?: {
    scope?: PortalHistoryScope;
    portalAccountId?: string | null;
  }): Promise<PortalHistoryImportPreview>;
  commitPortalHistoryImport(input: {
    scope: PortalHistoryScope;
    downloadLocalPdfs: boolean;
    portalAccountId?: string | null;
  }): Promise<PortalHistoryImportResult>;
  generateCommunityReport(
    input: z.input<typeof ReportsGenerateSchema>
  ): Promise<MonthlyCommunityReport>;
  exportCommunityReportCsv(
    input: z.input<typeof ReportsGenerateSchema>
  ): Promise<{ exported: boolean; cancelled?: boolean; filePath: string | null }>;
  exportCommunityReportPdf(
    input: z.input<typeof ReportsExportPdfSchema>
  ): Promise<CashierMonthlyPdfExportResult>;

  // Safe OS actions
  openPdf(filePath: string): Promise<void>;
  revealFile(filePath: string): Promise<void>;
  openExternal(url: string): Promise<void>;
  respondToCloseGuard(allowClose: boolean): Promise<void>;

  // Events (returns unsubscribe function)
  onDashboardUpdated(listener: (snapshot: DashboardSnapshot) => void): () => void;
  onSyncProgress(listener: (event: SyncProgressEvent) => void): () => void;
  onBatchProgress(listener: (progress: BatchRunProgress) => void): () => void;
  onWhatsAppStatus(listener: (status: WhatsAppSessionStatus) => void): () => void;
  onCloseGuardRequested(listener: (payload: { reasonRo: string }) => void): () => void;
  onPortalHistoryImportProgress(
    listener: (event: PortalHistoryImportProgressEvent) => void
  ): () => void;
  onImportProgress?: (cb: (evt: StatementImportProgressEvent) => void) => () => void;
}
