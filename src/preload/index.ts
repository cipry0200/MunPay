import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import { IPC_CHANNELS, type WindowApi } from '../shared/ipc-contracts';
import type {
  BatchRunProgress,
  DashboardSnapshot,
  PortalHistoryImportProgressEvent,
  StatementImportProgressEvent,
  SyncProgressEvent,
  WhatsAppSessionStatus
} from '../shared/types';

function subscribe<T>(channel: string, listener: (payload: T) => void): () => void {
  const handler = (_event: IpcRendererEvent, payload: T): void => {
    listener(payload);
  };
  ipcRenderer.on(channel, handler);
  return () => {
    ipcRenderer.removeListener(channel, handler);
  };
}

const api: WindowApi = {
  // Dashboard & Portal
  getDashboardSnapshot: () => ipcRenderer.invoke(IPC_CHANNELS.dashboardGetSnapshot),
  savePortalAccount: (input) => ipcRenderer.invoke(IPC_CHANNELS.portalSaveAccount, input),
  reconnectPortalAccount: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.portalReconnectAccount, input),
  deletePortalAccount: (portalAccountId) =>
    ipcRenderer.invoke(IPC_CHANNELS.portalDeleteAccount, { portalAccountId }),
  syncInvoices: (portalAccountId) =>
    ipcRenderer.invoke(IPC_CHANNELS.portalSyncInvoices, { portalAccountId }),
  getInvoiceLines: (input) => ipcRenderer.invoke(IPC_CHANNELS.portalGetInvoiceLines, input),
  updateLocationConfig: (input) => ipcRenderer.invoke(IPC_CHANNELS.locationUpdateConfig, input),
  setInvoiceHidden: (input) => ipcRenderer.invoke(IPC_CHANNELS.invoiceSetHidden, input),
  setInvoicesHiddenBulk: (input) => ipcRenderer.invoke(IPC_CHANNELS.invoiceSetHiddenBulk, input),

  // Invoice-level Advance Ledger
  listAdvances: (input) => ipcRenderer.invoke(IPC_CHANNELS.advanceList, input ?? {}),
  createAdvanceSource: (input) => ipcRenderer.invoke(IPC_CHANNELS.advanceCreateSource, input),
  updateAdvanceSource: (input) => ipcRenderer.invoke(IPC_CHANNELS.advanceUpdateSource, input),
  archiveAdvanceSource: (advanceSourceId) =>
    ipcRenderer.invoke(IPC_CHANNELS.advanceArchiveSource, { advanceSourceId }),
  allocateAdvance: (input) => ipcRenderer.invoke(IPC_CHANNELS.advanceAllocate, input),
  allocateAdvanceBatch: (input) => ipcRenderer.invoke(IPC_CHANNELS.advanceAllocateBatch, input),
  reverseAdvanceAllocation: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.advanceReverseAllocation, input),
  recordAdvanceCheckpoint: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.advanceRecordCheckpoint, input),
  recordAdvanceAdjustment: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.advanceRecordAdjustment, input),
  reverseAdvanceReconciliation: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.advanceReverseReconciliation, input),
  pickAdvanceDocumentFile: () =>
    ipcRenderer.invoke(IPC_CHANNELS.advancePickDocumentFile),
  openAdvanceDocument: (reconciliationId) =>
    ipcRenderer.invoke(IPC_CHANNELS.advanceOpenDocument, { reconciliationId }),
  uploadAdvancePortalProof: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.advanceUploadPortalProof, input),
  verifyAdvancePortalProof: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.advanceVerifyPortalProof, input),

  // Bank & Batch Payment
  discoverSourceAccounts: () => ipcRenderer.invoke(IPC_CHANNELS.bankDiscoverSourceAccounts),
  saveGeorgeUserId: (userId) => ipcRenderer.invoke(IPC_CHANNELS.bankSaveGeorgeUserId, { userId }),
  prepareBatch: (input) => ipcRenderer.invoke(IPC_CHANNELS.bankPrepareBatch, input),
  startBatch: (input) => ipcRenderer.invoke(IPC_CHANNELS.bankStartBatch, input),
  stopAfterCurrent: () => ipcRenderer.invoke(IPC_CHANNELS.bankStopAfterCurrent),
  getActiveBatch: () => ipcRenderer.invoke(IPC_CHANNELS.bankGetActiveBatch),

  // Recovery & Reconciliation
  listTransfers: (filter) => ipcRenderer.invoke(IPC_CHANNELS.transferList, filter ?? {}),
  autoReconcileTransfer: (transferId) =>
    ipcRenderer.invoke(IPC_CHANNELS.transferAutoReconcile, { transferId }),
  manualResolveReconcile: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.transferManualResolve, input),
  retryPdfCapture: (transferId) =>
    ipcRenderer.invoke(IPC_CHANNELS.transferRetryPdfCapture, { transferId }),
  retryPortalUpload: (transferId) =>
    ipcRenderer.invoke(IPC_CHANNELS.transferRetryPortalUpload, { transferId }),
  recoverMissingPdf: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.transferRecoverMissingPdf, input),
  deleteFailedTransfer: (transferId) =>
    ipcRenderer.invoke(IPC_CHANNELS.transferDeleteFailed, { transferId }),
  clearFailedTransfers: () => ipcRenderer.invoke(IPC_CHANNELS.transferClearFailed),

  // Manual Attach Fallback
  pickProofFile: () => ipcRenderer.invoke(IPC_CHANNELS.manualPickProofFile),
  inspectManualPdf: (input) => ipcRenderer.invoke(IPC_CHANNELS.manualInspectPdf, input),
  commitManualAttach: (input) => ipcRenderer.invoke(IPC_CHANNELS.manualCommitAttach, input),
  portalAlreadyPaidCashierOnly: (invoiceRecordId) =>
    ipcRenderer.invoke(IPC_CHANNELS.manualPortalAlreadyPaidCashierOnly, { invoiceRecordId }),

  // WhatsApp
  checkWhatsAppSession: () => ipcRenderer.invoke(IPC_CHANNELS.whatsappCheckSession),
  startWhatsAppSend: (input) => ipcRenderer.invoke(IPC_CHANNELS.whatsappStartSend, input),
  markCashierNotified: (input) => ipcRenderer.invoke(IPC_CHANNELS.whatsappMarkCashierNotified, input),

  // Settings, Backup, Browser, Diagnostics
  getSettings: () => ipcRenderer.invoke(IPC_CHANNELS.settingsGet),
  updateSettings: (input) => ipcRenderer.invoke(IPC_CHANNELS.settingsUpdate, input),
  getLocalProofStorageStats: () => ipcRenderer.invoke(IPC_CHANNELS.storageGetProofStats),
  cleanupLocalProofs: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.storageCleanupProofs, input ?? {}),
  openLocalProofFolder: () => ipcRenderer.invoke(IPC_CHANNELS.storageOpenProofFolder),
  openTransferProof: (transferId) =>
    ipcRenderer.invoke(IPC_CHANNELS.transferOpenProof, { transferId }),
  checkBrowser: () => ipcRenderer.invoke(IPC_CHANNELS.browserCheck),
  exportBackup: (passphrase, mode) =>
    ipcRenderer.invoke(IPC_CHANNELS.backupExport, mode ? { passphrase, mode } : { passphrase }),
  previewBackup: (passphrase) =>
    ipcRenderer.invoke(IPC_CHANNELS.backupPreview, { passphrase }),
  importBackup: (passphrase, previewToken) =>
    ipcRenderer.invoke(
      IPC_CHANNELS.backupImport,
      previewToken ? { passphrase, previewToken } : { passphrase }
    ),
  buildDiagnostics: () => ipcRenderer.invoke(IPC_CHANNELS.diagnosticsBuild),
  copyRedactedDiagnostics: () => ipcRenderer.invoke(IPC_CHANNELS.diagnosticsCopyRedacted),

  // Batch Imports & Community Reports
  previewProofImport: () => ipcRenderer.invoke(IPC_CHANNELS.importPreviewProofs),
  commitProofImport: (input) => ipcRenderer.invoke(IPC_CHANNELS.importCommitProofs, input),
  previewStatementCsvImport: () => ipcRenderer.invoke(IPC_CHANNELS.importPreviewStatementCsv),
  commitStatementCsvImport: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.importCommitStatementCsv, input),
  previewPortalHistoryImport: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.importPreviewPortalHistory, input ?? {}),
  commitPortalHistoryImport: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.importCommitPortalHistory, input),
  generateCommunityReport: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.reportsGenerate, input ?? {}),
  exportCommunityReportCsv: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.reportsExportCsv, input ?? {}),
  exportCommunityReportPdf: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.reportsExportPdf, input ?? {}),

  // Safe OS actions
  openPdf: (filePath) => ipcRenderer.invoke(IPC_CHANNELS.osOpenPdf, { filePath }),
  revealFile: (filePath) => ipcRenderer.invoke(IPC_CHANNELS.osRevealFile, { filePath }),
  openExternal: (url) => ipcRenderer.invoke(IPC_CHANNELS.osOpenExternal, { url }),
  respondToCloseGuard: (allowClose) =>
    ipcRenderer.invoke(IPC_CHANNELS.appConfirmCloseResponse, { allowClose }),

  // Events
  onDashboardUpdated: (listener) =>
    subscribe<DashboardSnapshot>(IPC_CHANNELS.eventDashboardUpdated, listener),
  onSyncProgress: (listener) =>
    subscribe<SyncProgressEvent>(IPC_CHANNELS.eventSyncProgress, listener),
  onBatchProgress: (listener) =>
    subscribe<BatchRunProgress>(IPC_CHANNELS.eventBatchProgress, listener),
  onWhatsAppStatus: (listener) =>
    subscribe<WhatsAppSessionStatus>(IPC_CHANNELS.eventWhatsAppStatus, listener),
  onCloseGuardRequested: (listener) =>
    subscribe<{ reasonRo: string }>(IPC_CHANNELS.eventCloseGuardRequested, listener),
  onPortalHistoryImportProgress: (listener) =>
    subscribe<PortalHistoryImportProgressEvent>(
      IPC_CHANNELS.eventPortalHistoryImportProgress,
      listener
    ),
  onImportProgress: (listener) =>
    subscribe<StatementImportProgressEvent>(IPC_CHANNELS.importProgress, listener)
};

contextBridge.exposeInMainWorld('api', api);
