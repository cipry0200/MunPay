/**
 * PortalHistoryImporter ("Importă din platformă") & UI SSR tests.
 * Strictly offline, temporary SQLite/ArchiveFs, mocked portal downloads,
 * 100% synthetic data, zero network calls, zero PII.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  computeEffectivePaidAmountBani,
  matchesPortalHistoryScope,
  normalizePortalOpDate,
  normalizePortalOpNumber,
  PortalHistoryImporter,
  ProofRetentionService,
  ReportsService
} from '../src/main/core';
import { registerIpcHandlers } from '../src/main/ipc/handlers';
import type { IPortalAdapter, ISecretVault } from '../src/main/interfaces';
import { ArchiveFs, LedgerStore } from '../src/main/storage';
import { PortalHistoryImportModal } from '../src/renderer/src/components/PortalHistoryImportModal';
import { IstoricDoveziScreen } from '../src/renderer/src/screens/IstoricDoveziScreen';
import { MUNTENIA_CONFERENCE_IBAN } from '../src/shared/iban';
import { IPC_CHANNELS } from '../src/shared/ipc-contracts';
import type {
  InvoiceRecord,
  PaymentTransfer,
  PortalAccount,
  PortalHistoryImportProgressEvent
} from '../src/shared/types';

const SYNTH_PDF_BYTES = Buffer.from(
  '%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n',
  'utf8'
);

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

const tempDirs: string[] = [];

function createFixture(options?: {
  now?: Date;
  downloadImpl?: (blobId: string, destPath: string) => Promise<{ filePath: string; sizeBytes: number; contentType: string; sha256: string }>;
}) {
  const root = mkdtempSync(join(tmpdir(), 'munpay-portal-hist-'));
  tempDirs.push(root);
  const userDataDir = join(root, 'userData');
  const docsDir = join(root, 'docs');
  mkdirSync(userDataDir, { recursive: true });
  mkdirSync(docsDir, { recursive: true });

  const ledger = new LedgerStore(join(userDataDir, 'ledger.sqlite'));
  ledger.open();
  const archiveFs = new ArchiveFs({ userDataDir, documentsDir: docsDir });
  const now = options?.now ?? new Date('2026-12-28T18:00:00.000Z');

  const account: PortalAccount = {
    id: 'acc_synth',
    label: 'District Exemplu',
    email: 'exemplu@muntenia.ro',
    kind: 'biserici',
    hasStoredPassword: true,
    lastSyncAt: now.toISOString(),
    lastAnafSyncAt: now.toISOString(),
    createdAt: now.toISOString(),
    updatedAt: now.toISOString()
  };
  ledger.upsertPortalAccount({
    id: account.id,
    label: account.label,
    email: account.email,
    kind: account.kind,
    lastSyncAt: account.lastSyncAt,
    lastAnafSyncAt: account.lastAnafSyncAt
  });
  ledger.upsertLocationFromSync({
    portalAccountId: account.id,
    consumptionId: '101',
    name: 'Biserica Nord',
    iban: MUNTENIA_CONFERENCE_IBAN,
    payEnabled: true,
    payOpEnabled: true,
    dashboardBalanceBani: '0',
    computedBalanceBani: '0',
    balanceReconciled: true,
    lastSyncAt: now.toISOString()
  });
  ledger.upsertLocationFromSync({
    portalAccountId: account.id,
    consumptionId: '102',
    name: 'Biserica Sud',
    iban: MUNTENIA_CONFERENCE_IBAN,
    payEnabled: true,
    payOpEnabled: true,
    dashboardBalanceBani: '0',
    computedBalanceBani: '0',
    balanceReconciled: true,
    lastSyncAt: now.toISOString()
  });

  const downloadSpy = vi.fn(
    async (
      _acc: PortalAccount,
      _pw: string,
      blobId: string,
      destFilePath: string
    ) => {
      if (options?.downloadImpl) {
        return options.downloadImpl(blobId, destFilePath);
      }
      mkdirSync(dirname(destFilePath), { recursive: true });
      writeFileSync(destFilePath, SYNTH_PDF_BYTES);
      return {
        filePath: destFilePath,
        sizeBytes: SYNTH_PDF_BYTES.byteLength,
        contentType: 'application/pdf',
        sha256: sha256Hex(SYNTH_PDF_BYTES)
      };
    }
  );

  const portalAdapter = {
    downloadProofBlob: downloadSpy
  } as unknown as IPortalAdapter;

  const vault: ISecretVault = {
    initAfterAppReady: () => {},
    isAvailable: () => true,
    needsReauth: () => false,
    setPortalPassword: () => {},
    getPortalPassword: (id: string) => (id === account.id ? 'synth-pass' : null),
    hasPortalPassword: (id: string) => id === account.id,
    deletePortalPassword: () => {},
    setGeorgeUserId: () => {},
    getGeorgeUserId: () => null,
    hasGeorgeUserId: () => false,
    clearGeorgeUserId: () => {}
  };

  const auditLogs: Array<{ level: string; message: string }> = [];
  const importer = new PortalHistoryImporter({
    ledger,
    archiveFs,
    portalAdapter,
    vault,
    now: () => now,
    throttleMs: 0,
    onAudit: (level, message) => auditLogs.push({ level, message })
  });

  return { root, ledger, archiveFs, portalAdapter, vault, downloadSpy, account, importer, auditLogs, now };
}

function makeInv(overrides: Partial<InvoiceRecord> & { invoiceId: string; consumptionId: string }): InvoiceRecord {
  const locationName = overrides.consumptionId === '101' ? 'Biserica Nord' : 'Biserica Sud';
  return {
    id: `acc_synth:${overrides.consumptionId}:${overrides.invoiceId}`,
    portalAccountId: 'acc_synth',
    consumptionId: overrides.consumptionId,
    invoiceId: overrides.invoiceId,
    locationName,
    providerName: 'ENGIE EXEMPLU SA',
    cif: 'RO123456',
    invoiceNumber: `INV-${overrides.invoiceId}`,
    referintaConferinta: `ENGIE/${overrides.consumptionId}/INV-${overrides.invoiceId}`,
    issueDate: '2026-11-10',
    dueDate: '2026-12-10',
    sumaBani: '10000',
    paidAmountBani: '10000',
    remainingBani: '0',
    currencyId: 'RON',
    paidFlag: true,
    paymentStatus: 0,
    isPaid: true,
    documentsBlobId: '5001',
    hasAttachment: false,
    opNumber: 'OP-SHARED-77',
    opDate: '2026-11-15',
    classification: 'PAID',
    blockingReason: null,
    sharedSiblingLocations: [],
    offsettingPairInvoiceIds: [],
    destinationIban: MUNTENIA_CONFERENCE_IBAN,
    payEnabled: true,
    activeTransferId: null,
    activeTransferStatus: null,
    updatedAt: '2026-12-28T10:00:00.000Z',
    ...overrides
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('PortalHistoryImporter helpers', () => {
  it('normalizes portal OP dates, OP numbers, paid amounts, and scope filters accurately', () => {
    expect(normalizePortalOpDate('2026-11-15 10:22:00')).toBe('2026-11-15');
    expect(normalizePortalOpDate('15.11.2026')).toBe('2026-11-15');
    expect(normalizePortalOpDate('0000-00-00')).toBeNull();
    expect(normalizePortalOpDate('invalid')).toBeNull();
    expect(normalizePortalOpDate(null)).toBeNull();

    expect(normalizePortalOpNumber('OP-123')).toBe('OP-123');
    expect(normalizePortalOpNumber('0')).toBeNull();
    expect(normalizePortalOpNumber('dummy')).toBeNull();
    expect(normalizePortalOpNumber('-')).toBeNull();

    expect(computeEffectivePaidAmountBani(makeInv({ invoiceId: '1', consumptionId: '101', sumaBani: '10000', paidAmountBani: '0' }))).toBe(10000n);
    expect(computeEffectivePaidAmountBani(makeInv({ invoiceId: '2', consumptionId: '101', sumaBani: '10000', paidAmountBani: '8500' }))).toBe(8500n);
    expect(computeEffectivePaidAmountBani(makeInv({ invoiceId: '3', consumptionId: '101', sumaBani: '-5000', paidAmountBani: '0' }))).toBe(0n);

    const refNow = new Date('2026-12-28T10:00:00.000Z');
    expect(matchesPortalHistoryScope('2026-01-05', 'last_12_months', refNow)).toBe(true);
    expect(matchesPortalHistoryScope('2025-12-29', 'last_12_months', refNow)).toBe(false);
    expect(matchesPortalHistoryScope('2026-02-01', 'current_year', refNow)).toBe(true);
    expect(matchesPortalHistoryScope('2025-12-31', 'current_year', refNow)).toBe(false);

    const febNow = new Date('2027-02-15T10:00:00.000Z');
    expect(matchesPortalHistoryScope('2026-03-01', 'last_12_months', febNow)).toBe(true);
    expect(matchesPortalHistoryScope('2026-02-28', 'last_12_months', febNow)).toBe(false);
  });
});

describe('PortalHistoryImporter preview & commit workflows', () => {
  it('previews scopes accurately, excludes unpaid/hidden/credit/existing rows, and commits link-only idempotently', async () => {
    const fx = createFixture();
    fx.ledger.replaceInvoicesForAccount('acc_synth', [
      // Valid paid 2026 with blob + ISO opDate + shared opNumber
      makeInv({ invoiceId: '1', consumptionId: '101', issueDate: '2026-12-05', sumaBani: '15000', paidAmountBani: '15000', documentsBlobId: '9001', opNumber: 'OP-SHARED-99', opDate: '2026-12-06' }),
      // Valid paid 2026 WITHOUT blob + RO opDate + SAME opNumber (must NOT hit UNIQUE(bank_order_id)!)
      makeInv({ invoiceId: '2', consumptionId: '102', issueDate: '2026-08-10', sumaBani: '22000', paidAmountBani: '0', documentsBlobId: null, opNumber: 'OP-SHARED-99', opDate: '12.08.2026' }),
      // Valid paid 2025 with blob
      makeInv({ invoiceId: '3', consumptionId: '101', issueDate: '2025-11-20', sumaBani: '8000', paidAmountBani: '8000', documentsBlobId: '9003', opNumber: null, opDate: null }),
      // Unpaid -> excluded
      makeInv({ invoiceId: '4', consumptionId: '101', isPaid: false, paidFlag: false, classification: 'PAYABLE', remainingBani: '5000', paidAmountBani: '0' }),
      // Paid credit (<= 0) -> excluded
      makeInv({ invoiceId: '5', consumptionId: '101', sumaBani: '-4000', paidAmountBani: '0', remainingBani: '0' }),
      // Hidden paid -> excluded
      makeInv({ invoiceId: '6', consumptionId: '101', issueDate: '2026-10-01', documentsBlobId: '9006' })
    ]);
    fx.ledger.setInvoiceHidden({
      portalAccountId: 'acc_synth',
      consumptionId: '101',
      invoiceId: '6',
      hidden: true,
      reason: 'Test hidden'
    });

    const prevAll = fx.importer.preview('all');
    expect(prevAll).toEqual({
      scope: 'all',
      totalPaidOnPortal: 3,
      alreadyInHistoryCount: 0,
      newToImportCount: 3,
      withProofBlobCount: 2,
      withoutProofBlobCount: 1,
      downloadableMissingLocalCount: 2,
      totalAmountBani: '45000',
      churchesCount: 2,
      oldestIssueDate: '2025-11-20',
      newestIssueDate: '2026-12-05'
    });

    const prev2026 = fx.importer.preview('current_year');
    expect(prev2026.newToImportCount).toBe(2);
    expect(prev2026.totalAmountBani).toBe('37000');

    const progressEvents: PortalHistoryImportProgressEvent[] = [];
    const res1 = await fx.importer.commit({
      scope: 'all',
      downloadLocalPdfs: false,
      onProgress: (e) => progressEvents.push(e)
    });
    expect(res1).toEqual({
      scope: 'all',
      importedCount: 3,
      alreadyExistedCount: 0,
      downloadedLocalPdfCount: 0,
      downloadFailedCount: 0,
      skippedDownloadNoBlobCount: 0,
      downloadWarnings: []
    });
    expect(fx.downloadSpy).not.toHaveBeenCalled();
    expect(progressEvents.some((e) => e.stage === 'linking')).toBe(true);
    expect(progressEvents.some((e) => e.stage === 'done')).toBe(true);

    const transfers = fx.ledger.listTransfers();
    expect(transfers).toHaveLength(3);
    const tr1 = transfers.find((t) => t.invoiceId === '1')!;
    const tr2 = transfers.find((t) => t.invoiceId === '2')!;
    const tr3 = transfers.find((t) => t.invoiceId === '3')!;

    expect(tr1.status).toBe('COMPLETED');
    expect(tr1.proofSource).toBe('portal_existing');
    expect(tr1.proofVerificationMethod).toBe('portal_existing_verified');
    expect(tr1.archivedPdfPath).toBeNull();
    expect(tr1.portalBlobId).toBe('9001');
    expect(tr1.portalVerifiedAt).toBe(fx.now.toISOString());
    expect(tr1.bankConfirmedAt).toBe('2026-12-06');
    expect(tr1.bankOrderId).toBeNull();
    expect(tr1.bankPrintedReference).toBe('OP-SHARED-99');
    expect(tr1.skipWhatsApp).toBe(true);

    expect(tr2.bankConfirmedAt).toBe('2026-08-12');
    expect(tr2.bankPrintedReference).toBe('OP-SHARED-99');
    expect(tr2.amountBani).toBe('22000');

    expect(tr3.bankConfirmedAt).toBeNull();
    expect(tr3.bankPrintedReference).toBeNull();

    // Idempotent second run
    const res2 = await fx.importer.commit({ scope: 'all', downloadLocalPdfs: false });
    expect(res2.importedCount).toBe(0);
    expect(res2.alreadyExistedCount).toBe(3);
    expect(fx.ledger.listTransfers()).toHaveLength(3);

    // On-demand viewing via ProofRetentionService works on link-only row
    const retention = new ProofRetentionService({
      ledger: fx.ledger,
      archiveFs: fx.archiveFs,
      portalAdapter: fx.portalAdapter,
      vault: fx.vault
    });
    const opened = await retention.ensureLocalProofForTransfer(tr1.id);
    expect(opened.source).toBe('portal_cache');
    expect(existsSync(opened.filePath)).toBe(true);
    expect(fx.downloadSpy).toHaveBeenCalledTimes(1);

    // ReportsService must NOT double-count imported history
    const reports = new ReportsService({ ledger: fx.ledger, now: () => fx.now });
    const repByMonth = reports.generateReport({ axis: 'invoice_month' });
    expect(repByMonth.totals.invoiceCount).toBe(5); // 3 paid + 1 unpaid + 1 credit note (hidden excluded)
    expect(repByMonth.totals.paidToConferenceBani).toBe('45000');
    const repByPay = reports.generateReport({ axis: 'payment_date', year: 2026 });
    expect(repByPay.totals.paidToConferenceBani).toBe('37000');

    // Audit log stays anonymous (counts only)
    expect(fx.auditLogs[0]?.message).not.toContain('Biserica Nord');
    expect(fx.auditLogs[0]?.message).not.toContain('OP-SHARED-99');

    fx.ledger.close();
  });

  it('upgrades existing link-only rows with local PDFs, handles single download failure gracefully, and cleans staging', async () => {
    const fx = createFixture({
      downloadImpl: async (blobId, destPath) => {
        if (blobId === 'fail_blob') {
          throw new Error('HTTP 500 simulated');
        }
        mkdirSync(dirname(destPath), { recursive: true });
        writeFileSync(destPath, SYNTH_PDF_BYTES);
        return {
          filePath: destPath,
          sizeBytes: SYNTH_PDF_BYTES.byteLength,
          contentType: 'application/pdf',
          sha256: sha256Hex(SYNTH_PDF_BYTES)
        };
      }
    });

    fx.ledger.replaceInvoicesForAccount('acc_synth', [
      makeInv({ invoiceId: '10', consumptionId: '101', issueDate: '2026-03-10', documentsBlobId: 'ok_blob_1' }),
      makeInv({ invoiceId: '11', consumptionId: '102', issueDate: '2026-04-10', documentsBlobId: 'fail_blob' }),
      makeInv({ invoiceId: '12', consumptionId: '101', issueDate: '2026-05-10', documentsBlobId: null })
    ]);

    // First import link-only
    await fx.importer.commit({ scope: 'all', downloadLocalPdfs: false });
    expect(fx.importer.preview('all').downloadableMissingLocalCount).toBe(2);

    // Upgrade with local PDF download
    const res = await fx.importer.commit({ scope: 'all', downloadLocalPdfs: true });
    expect(res.importedCount).toBe(0);
    expect(res.alreadyExistedCount).toBe(3);
    expect(res.downloadedLocalPdfCount).toBe(1);
    expect(res.downloadFailedCount).toBe(1);
    expect(res.downloadWarnings).toHaveLength(1);
    expect(res.downloadWarnings[0]).not.toContain('Biserica');

    const trOk = fx.ledger.listTransfers().find((t) => t.invoiceId === '10')!;
    const trFail = fx.ledger.listTransfers().find((t) => t.invoiceId === '11')!;
    expect(trOk.archivedPdfPath).toBeTruthy();
    expect(existsSync(trOk.archivedPdfPath!)).toBe(true);
    expect(fx.archiveFs.toPortableRelativePath(trOk.archivedPdfPath!)).toBe(
      '2026/Biserica Nord/03 Martie/Engie_Exemplu_INV-10.pdf'
    );
    expect(trOk.pdfSha256).toBe(sha256Hex(SYNTH_PDF_BYTES));
    expect(trOk.portalVerifiedAt).toBe(fx.now.toISOString());
    expect(existsSync(fx.archiveFs.getStagingPdfPath(trOk.id))).toBe(false);

    // Failed item link remains intact
    expect(trFail.status).toBe('COMPLETED');
    expect(trFail.archivedPdfPath).toBeNull();
    expect(trFail.portalBlobId).toBe('fail_blob');
    expect(existsSync(fx.archiveFs.getStagingPdfPath(trFail.id))).toBe(false);

    fx.ledger.close();
  });

  it('registers import:previewPortalHistory and import:commitPortalHistory IPC handlers', async () => {
    const fx = createFixture();
    fx.ledger.replaceInvoicesForAccount('acc_synth', [
      makeInv({ invoiceId: '20', consumptionId: '101', issueDate: '2026-10-10', documentsBlobId: 'blob_20' })
    ]);

    const handlers = new Map<string, (e: unknown, payload: unknown) => unknown>();
    registerIpcHandlers({
      ipcMain: {
        handle: (ch, fn) => {
          handlers.set(ch, fn as (e: unknown, payload: unknown) => unknown);
        },
        removeHandler: (ch) => {
          handlers.delete(ch);
        }
      },
      getMainWindow: () => null,
      appVersion: '0.4.1',
      ledger: fx.ledger,
      vault: fx.vault,
      archiveFs: fx.archiveFs,
      portalHistoryImporter: fx.importer,
      backupCrypto: {} as never,
      browserSupervisor: { discoverBrowser: () => ({ found: false, browser: null, executablePath: null, channel: null, checkedPaths: [] }) } as never,
      selectorManifest: { getSourceInfo: () => ({ version: '1', source: 'bundled' }) } as never,
      portalAdapter: fx.portalAdapter,
      georgeAdapter: {} as never,
      manualAttachAdapter: {} as never,
      whatsappMessenger: {} as never,
      orchestrator: { isRunning: () => false, getActiveBatchProgress: () => null } as never,
      redactor: { record: () => {}, redactString: (s: string) => s, buildReport: () => ({ redactedText: '' }) } as never,
      osActions: {
        pickProofFile: async () => null,
        pickBackupSavePath: async () => null,
        pickBackupOpenPath: async () => null,
        openPdf: async () => {},
        revealFile: async () => {},
        openExternal: async () => {},
        writeClipboardText: () => {}
      },
      onCloseGuardResponse: () => {}
    });

    const preview = await handlers.get(IPC_CHANNELS.importPreviewPortalHistory)?.({}, { scope: 'all' });
    expect((preview as { newToImportCount: number }).newToImportCount).toBe(1);

    const committed = await handlers.get(IPC_CHANNELS.importCommitPortalHistory)?.({}, {
      scope: 'all',
      downloadLocalPdfs: false
    });
    expect((committed as { importedCount: number }).importedCount).toBe(1);
    fx.ledger.close();
  });
});

describe('PortalHistoryImportModal & IstoricDoveziScreen SSR checks', () => {
  it('renders PortalHistoryImportModal with fast default copy and unchecked optional local download', () => {
    const html = renderToStaticMarkup(
      React.createElement(PortalHistoryImportModal, {
        localProofRetentionDays: 30,
        isDemoMode: false,
        progress: null,
        onPreview: async () => ({
          scope: 'all',
          totalPaidOnPortal: 0,
          alreadyInHistoryCount: 0,
          newToImportCount: 0,
          withProofBlobCount: 0,
          withoutProofBlobCount: 0,
          downloadableMissingLocalCount: 0,
          totalAmountBani: '0',
          churchesCount: 0,
          oldestIssueDate: null,
          newestIssueDate: null
        }),
        onCommit: async () => ({
          scope: 'all',
          importedCount: 0,
          alreadyExistedCount: 0,
          downloadedLocalPdfCount: 0,
          downloadFailedCount: 0,
          skippedDownloadNoBlobCount: 0,
          downloadWarnings: []
        }),
        onClose: () => {}
      })
    );
    expect(html).toContain('Importă din platformă');
    expect(html).toContain('Mod rapid (implicit — 0 MB pe disc)');
    expect(html).toContain('Descarcă și copiile PDF local pe calculator');
    expect(html).not.toContain('checked=""');
  });

  it('renders Importă din platformă CTA in IstoricDoveziScreen empty state and clean portal_existing row', () => {
    const emptyHtml = renderToStaticMarkup(
      React.createElement(IstoricDoveziScreen, {
        transfers: [],
        locations: [],
        busyTransferId: null,
        importablePortalPaidCount: 42,
        onOpenPortalHistoryImport: () => {},
        onOpenPdf: async () => {},
        onRevealPdf: async () => {},
        onResumeTransfer: () => {},
        onAutoReconcile: () => {},
        onDeleteFailedTransfer: async () => {},
        onClearFailedTransfers: async () => {},
        onSendWhatsAppForTransfer: async () => {},
        onMarkCompletedWithoutWhatsApp: async () => {},
        onRecoverMissingPdf: () => {}
      })
    );
    expect(emptyHtml).toContain('Importă din platformă');
    expect(emptyHtml).toContain('42 plăți găsite');

    const importedTransfer: PaymentTransfer = {
      id: 'tr_portal_synth',
      batchId: null,
      portalAccountId: 'acc_synth',
      consumptionId: '101',
      invoiceId: 'inv_1',
      invoiceNumber: 'INV-2026-100',
      locationName: 'Biserica Nord',
      providerName: 'ENGIE EXEMPLU SA',
      issueDate: '2026-11-10',
      amountBani: '15000',
      currency: 'RON',
      sourceIban: '',
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      beneficiaryName: 'Conferinta Muntenia',
      paymentReference: 'ENGIE/101/INV-2026-100',
      referenceCompacted: false,
      status: 'COMPLETED',
      bankOrderId: null,
      bankPrintedReference: '123456',
      balanceBeforeBani: null,
      balanceAfterBani: null,
      preSubmitOrderIds: [],
      proofSource: 'portal_existing',
      proofVerificationMethod: 'portal_existing_verified',
      stagingPdfPath: null,
      archivedPdfPath: null,
      pdfSha256: null,
      pdfSizeBytes: null,
      portalBlobId: '9001',
      portalVerifiedAt: '2026-12-28T10:00:00.000Z',
      whatsappMode: null,
      whatsappAckAt: null,
      skipWhatsApp: true,
      bankConfirmedAt: null,
      submittedAt: null,
      pushExpiresAt: null,
      lastErrorCode: null,
      lastErrorMessageRo: null,
      lastErrorTechnical: null,
      createdAt: '2026-12-28T10:00:00.000Z',
      updatedAt: '2026-12-28T10:00:00.000Z'
    };

    const rowHtml = renderToStaticMarkup(
      React.createElement(IstoricDoveziScreen, {
        transfers: [importedTransfer],
        locations: [],
        busyTransferId: null,
        onOpenPortalHistoryImport: () => {},
        onOpenPdf: async () => {},
        onOpenTransferProof: async () => {},
        onRevealPdf: async () => {},
        onResumeTransfer: () => {},
        onAutoReconcile: () => {},
        onDeleteFailedTransfer: async () => {},
        onClearFailedTransfers: async () => {},
        onSendWhatsAppForTransfer: async () => {},
        onMarkCompletedWithoutWhatsApp: async () => {},
        onRecoverMissingPdf: () => {}
      })
    );
    expect(rowHtml).toContain('Achitată pe portal');
    expect(rowHtml).toContain('Deschide de pe portal');
    expect(rowHtml).not.toContain('Data plății necunoscută');
    expect(rowHtml).not.toContain('Trimite dovada din nou');
    expect(rowHtml).not.toContain('>Trimite dovada<');
  });
});
