/**
 * Smart Local Proof Retention, On-Demand Portal Fetch & SafetyCard Pinned-Sheet Tests.
 *
 * Strictly offline, temporary directories & SQLite DBs, mocked fetch/browser,
 * synthetic data only, zero network calls, zero real banking data.
 */

import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MunteniaEUtilitatiAdapter,
  type CleanStockBrowserHandle,
  type PortalCookie,
  type PortalCookieStore
} from '../src/main/adapters/portal/muntenia-eutilitati';
import { ProofRetentionService, ReportsService } from '../src/main/core';
import { registerIpcHandlers } from '../src/main/ipc/handlers';
import { IPC_CHANNELS } from '../src/shared/ipc-contracts';
import type {
  IBrowserSessionSupervisor,
  IPortalAdapter,
  ISecretVault,
  ISelectorManifestService
} from '../src/main/interfaces';
import {
  ArchiveFs,
  LedgerStore,
  formatArchiveMonthFolder,
  formatShortProviderForFilename,
  normalizePortableRelPath
} from '../src/main/storage';
import { GeorgeIdHelpDisclosure } from '../src/renderer/src/components/GeorgeIdHelpDisclosure';
import { PortalLoginHelpDisclosure } from '../src/renderer/src/components/PortalLoginHelpDisclosure';
import { SafetyCard } from '../src/renderer/src/components/SafetyCard';
import { FacturiScreen } from '../src/renderer/src/screens/FacturiScreen';
import { IstoricDoveziScreen } from '../src/renderer/src/screens/IstoricDoveziScreen';
import { OnboardingSheet } from '../src/renderer/src/screens/OnboardingSheet';
import { MUNTENIA_CONFERENCE_BENEFICIARY, MUNTENIA_CONFERENCE_IBAN } from '../src/shared/iban';
import type {
  AppSettings,
  ChurchLocation,
  DashboardSnapshot,
  InvoiceRecord,
  PaymentTransfer,
  PortalAccount,
  PreparedPaymentPreview
} from '../src/shared/types';

const SYNTH_SOURCE_IBAN = 'RO49AAAA1B31007593840000';
const SYNTH_DEST_IBAN = MUNTENIA_CONFERENCE_IBAN;
const SYNTH_PDF_BYTES = Buffer.from(
  '%PDF-1.6\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n',
  'ascii'
);
const SYNTH_JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);

const tempDirs: string[] = [];
function makeTempDir(prefix = 'um-retention-test-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  }
});

const SAMPLE_PORTAL_ACCOUNT: PortalAccount = {
  id: 'acc_synth',
  label: 'District Test',
  email: 'test@local.invalid',
  kind: 'biserici',
  lastSyncAt: '2026-12-26T09:00:00.000Z',
  createdAt: '2026-01-01T00:00:00.000Z'
};

function makeVault(password: string | null = 'synthetic-pass'): ISecretVault {
  return {
    initAfterAppReady: () => {},
    isAvailable: () => true,
    needsReauth: () => false,
    getGeorgeUserId: () => 'GEORGE-SYNTH',
    setGeorgeUserId: () => {},
    deleteGeorgeUserId: () => {},
    getPortalPassword: () => password,
    setPortalPassword: () => {},
    deletePortalPassword: () => {},
    getPortalCookies: () => null,
    setPortalCookies: () => {},
    deletePortalCookies: () => {},
    clearAll: () => {}
  };
}

function createFixture(options?: {
  portalAdapter?: Partial<IPortalAdapter>;
  vaultPassword?: string | null;
}) {
  const dir = makeTempDir();
  const userDataDir = join(dir, 'userData');
  const documentsDir = join(dir, 'docs');
  const dbPath = join(dir, 'ledger.sqlite');
  mkdirSync(userDataDir, { recursive: true });
  mkdirSync(documentsDir, { recursive: true });

  const archiveFs = new ArchiveFs({ userDataDir, documentsDir });
  const ledger = new LedgerStore({ dbPath, backupsDir: join(userDataDir, 'backups') });
  ledger.open();
  ledger.upsertPortalAccount({
    id: SAMPLE_PORTAL_ACCOUNT.id,
    label: SAMPLE_PORTAL_ACCOUNT.label,
    email: SAMPLE_PORTAL_ACCOUNT.email,
    kind: SAMPLE_PORTAL_ACCOUNT.kind
  });
  ledger.upsertLocationFromSync({
    portalAccountId: SAMPLE_PORTAL_ACCOUNT.id,
    consumptionId: 'loc_1',
    name: 'Biserica Veche',
    iban: SYNTH_DEST_IBAN,
    payEnabled: true,
    payOpEnabled: true,
    dashboardBalanceBani: '10000',
    computedBalanceBani: '10000',
    balanceReconciled: true,
    lastSyncAt: '2026-12-26T09:00:00.000Z',
    rule: 'BANK_TRANSFER'
  });

  const auditLogs: Array<{ level: string; message: string }> = [];
  const portalAdapter: IPortalAdapter = {
    loginAndSync: async () => {
      throw new Error('unused');
    },
    fetchInvoiceDetails: async () => [],
    uploadPaymentProof: async () => {
      throw new Error('unused');
    },
    verifyInvoicePaidWithProof: async () => {
      throw new Error('unused');
    },
    ...options?.portalAdapter
  };

  const service = new ProofRetentionService({
    ledger,
    archiveFs,
    portalAdapter,
    vault: makeVault(options?.vaultPassword),
    onAudit: (level, message) => auditLogs.push({ level, message })
  });

  const writeTempPdf = (name: string, bytes: Buffer = SYNTH_PDF_BYTES): string => {
    const p = join(dir, name);
    writeFileSync(p, bytes);
    return p;
  };

  return { dir, userDataDir, documentsDir, archiveFs, ledger, service, auditLogs, writeTempPdf };
}

function createDummySupervisor(): IBrowserSessionSupervisor {
  return {
    checkBrowserInstalled: () => ({
      found: true,
      browser: 'chrome',
      executablePath: '/usr/bin/fake-chrome',
      checkedPaths: []
    }),
    openSession: async () => {
      throw new Error('unused');
    },
    closeSession: async () => {},
    closeAll: async () => {},
    isSessionOpen: () => false
  };
}

function createDummyManifestService(): ISelectorManifestService {
  return {
    load: () => {
      throw new Error('unused');
    },
    getManifest: () =>
      ({
        version: '1.1.0',
        portal: {
          loginUrl: 'https://muntenia.e-utilitati.ro/login',
          dashboardUrl: 'https://muntenia.e-utilitati.ro/panel/dashboard',
          loginEmailInput: 'input[name="email"]',
          loginPasswordInput: 'input[name="password"]',
          login2faInput: 'input[name="code"]',
          loginRememberCheckbox: 'input[name="remember"]',
          turnstileContainer: '.cf-turnstile',
          turnstileIframe: 'iframe[src*="turnstile"]',
          logoutIndicator: 'a[href*="logout"]'
        },
        george: {
          referenceMaxLen: 140,
          bannedActionTexts: [],
          bannedSelectors: []
        }
      }) as ReturnType<ISelectorManifestService['getManifest']>,
    getSource: () => 'bundled',
    isGeorgeReady: () => true,
    refreshRemoteIfEnabled: async () => false
  };
}

function makeCookieStore(initial: PortalCookie[]): PortalCookieStore & {
  saved: PortalCookie[] | null;
  cleared: number;
} {
  let current: PortalCookie[] | null = [...initial];
  const store = {
    saved: null as PortalCookie[] | null,
    cleared: 0,
    load: () => current,
    save: (_accountId: string, cookies: PortalCookie[]) => {
      current = [...cookies];
      store.saved = [...cookies];
    },
    clear: () => {
      current = null;
      store.cleared += 1;
    }
  };
  return store;
}

const VALID_COOKIES: PortalCookie[] = [
  {
    name: 'stejarultech_session',
    value: 'sess_synth_1',
    domain: 'muntenia.e-utilitati.ro',
    path: '/'
  },
  {
    name: 'XSRF-TOKEN',
    value: 'xsrf_synth_1',
    domain: 'muntenia.e-utilitati.ro',
    path: '/'
  }
];

function makeReauthBrowserHandle(refreshedCookies: PortalCookie[]): CleanStockBrowserHandle {
  const fakePage = {
    isClosed: () => false,
    url: () => 'https://muntenia.e-utilitati.ro/panel/dashboard',
    goto: async () => undefined,
    waitForLoadState: async () => undefined,
    locator: (sel: string) => ({
      isVisible: async () => false,
      count: async () => (sel.includes('logout') ? 1 : 0)
    }),
    content: async () => '<html><a href="/logout">Iesi</a></html>'
  };
  return {
    connectCdp: async () => ({
      browser: { close: async () => undefined } as never,
      context: {
        cookies: async () => refreshedCookies
      } as never,
      page: fakePage as never
    }),
    listTabs: async () => [
      {
        id: 't1',
        type: 'page',
        title: 'Portal',
        url: 'https://muntenia.e-utilitati.ro/panel/dashboard'
      }
    ],
    isAlive: () => true,
    terminate: vi.fn(async () => {})
  } as unknown as CleanStockBrowserHandle;
}

describe('1. ProofRetentionService auto-cleanup eligibility, containment, empty-dir pruning & report preservation', () => {
  it('deletes ONLY old COMPLETED + portalBlobId + portalVerifiedAt archived proofs, prunes empty parent dirs, protects all others, and preserves SQLite/reports', () => {
    const fx = createFixture();
    const now = new Date('2026-12-26T12:00:00.000Z');
    const srcPdf = fx.writeTempPdf('src.pdf', SYNTH_PDF_BYTES);

    // 1) Eligible old COMPLETED transfer (86 days old > 30 days)
    const oldArchived = fx.archiveFs.archiveProofPdf({
      sourceFilePath: srcPdf,
      issueDate: '2026-09-20',
      locationName: 'Biserica Veche',
      providerName: 'ENGIE TEST',
      invoiceNumber: 'OLD-1001',
      bankOrderId: 'DR00000000001001'
    });
    fx.ledger.createTransfer({
      id: 'tr_old_completed',
      batchId: null,
      portalAccountId: SAMPLE_PORTAL_ACCOUNT.id,
      consumptionId: 'loc_1',
      invoiceId: 'inv_old',
      invoiceNumber: 'OLD-1001',
      locationName: 'Biserica Veche',
      providerName: 'ENGIE TEST',
      issueDate: '2026-09-20',
      amountBani: '12550',
      sourceIban: SYNTH_SOURCE_IBAN,
      destinationIban: SYNTH_DEST_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: 'ENGIE TEST/0101/OLD-1001',
      referenceCompacted: false,
      status: 'COMPLETED',
      proofSource: 'george_cdp',
      proofVerificationMethod: 'pdf_ocr_verified',
      archivedPdfPath: oldArchived.archivedPath,
      pdfSha256: oldArchived.sha256,
      pdfSizeBytes: oldArchived.sizeBytes,
      portalBlobId: '5001',
      portalVerifiedAt: '2026-10-01T10:00:00.000Z',
      bankConfirmedAt: '2026-10-01',
      bankPrintedReference: '261001A999000111'
    });

    // Helper to seed protected transfers with distinct archived files
    const seedProtected = (
      id: string,
      invoiceNo: string,
      overrides: Partial<Parameters<LedgerStore['createTransfer']>[0]>
    ): string => {
      const archived = fx.archiveFs.archiveProofPdf({
        sourceFilePath: srcPdf,
        issueDate: '2026-12-10',
        locationName: 'Biserica Protejata',
        providerName: 'ENGIE TEST',
        invoiceNumber: invoiceNo,
        bankOrderId: `DR0000000${invoiceNo.replace(/\D/g, '').padStart(7, '0')}`
      });
      fx.ledger.createTransfer({
        id,
        batchId: null,
        portalAccountId: SAMPLE_PORTAL_ACCOUNT.id,
        consumptionId: 'loc_1',
        invoiceId: `inv_${id}`,
        invoiceNumber: invoiceNo,
        locationName: 'Biserica Protejata',
        providerName: 'ENGIE TEST',
        issueDate: '2026-12-10',
        amountBani: '5000',
        sourceIban: SYNTH_SOURCE_IBAN,
        destinationIban: SYNTH_DEST_IBAN,
        beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
        paymentReference: `ENGIE TEST/0101/${invoiceNo}`,
        referenceCompacted: false,
        status: 'COMPLETED',
        proofSource: 'george_cdp',
        proofVerificationMethod: 'pdf_ocr_verified',
        archivedPdfPath: archived.archivedPath,
        pdfSha256: archived.sha256,
        pdfSizeBytes: archived.sizeBytes,
        portalBlobId: `600${invoiceNo.replace(/\D/g, '')}`,
        portalVerifiedAt: '2026-10-01T10:00:00.000Z',
        bankConfirmedAt: '2026-10-01',
        ...overrides
      });
      return archived.archivedPath;
    };

    const protectedPaths = [
      // Recent COMPLETED (< 30 days)
      seedProtected('tr_recent', 'REC-2001', { portalVerifiedAt: '2026-12-15T10:00:00.000Z' }),
      // COMPLETED lacking portalBlobId
      seedProtected('tr_no_blob', 'NOB-2002', { portalBlobId: null }),
      // COMPLETED lacking portalVerifiedAt
      seedProtected('tr_no_ver_at', 'NVA-2003', { portalVerifiedAt: null }),
      // PARTIAL_FAILED_PDF
      seedProtected('tr_pf_pdf', 'PFP-2004', { status: 'PARTIAL_FAILED_PDF' }),
      // PARTIAL_FAILED_PORTAL
      seedProtected('tr_pf_portal', 'PFO-2005', { status: 'PARTIAL_FAILED_PORTAL' }),
      // PARTIAL_FAILED_WHATSAPP (even with portalBlobId + old portalVerifiedAt!)
      seedProtected('tr_pf_wa', 'PFW-2006', { status: 'PARTIAL_FAILED_WHATSAPP' }),
      // UNKNOWN_PENDING_RECONCILE
      seedProtected('tr_unknown', 'UNK-2007', { status: 'UNKNOWN_PENDING_RECONCILE' }),
      // PORTAL_UPLOADED (not yet COMPLETED!)
      seedProtected('tr_portal_up', 'PUP-2008', { status: 'PORTAL_UPLOADED' })
    ];

    // External file outside archiveRoot: containment guard MUST refuse deletion & keep file intact
    const outsideFile = fx.writeTempPdf('outside-secret.pdf', SYNTH_PDF_BYTES);
    fx.ledger.createTransfer({
      id: 'tr_outside_archive',
      batchId: null,
      portalAccountId: SAMPLE_PORTAL_ACCOUNT.id,
      consumptionId: 'loc_1',
      invoiceId: 'inv_out',
      invoiceNumber: 'OUT-9001',
      locationName: 'Biserica Externa',
      providerName: 'ENGIE TEST',
      issueDate: '2026-09-20',
      amountBani: '1000',
      sourceIban: SYNTH_SOURCE_IBAN,
      destinationIban: SYNTH_DEST_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: 'ENGIE TEST/0101/OUT-9001',
      referenceCompacted: false,
      status: 'COMPLETED',
      archivedPdfPath: outsideFile,
      pdfSha256: oldArchived.sha256,
      pdfSizeBytes: oldArchived.sizeBytes,
      portalBlobId: '5999',
      portalVerifiedAt: '2026-10-01T10:00:00.000Z',
      bankConfirmedAt: '2026-10-01'
    });

    // Direct containment test on ArchiveFs (outside path & archiveRoot itself)
    expect(fx.archiveFs.deleteArchivedProofIfContained(outsideFile)).toEqual({
      deleted: false,
      freedBytes: 0
    });
    expect(fx.archiveFs.deleteArchivedProofIfContained(fx.archiveFs.getArchiveRoot())).toEqual({
      deleted: false,
      freedBytes: 0
    });
    expect(existsSync(outsideFile)).toBe(true);

    const statsBefore = fx.service.getStats(now);
    expect(statsBefore.retentionDays).toBe(30);
    expect(statsBefore.fileCount).toBe(9); // 1 old + 8 protected inside archiveRoot

    const result = fx.service.cleanupExpiredLocalProofs({ now });
    expect(result.deletedCount).toBe(1);
    expect(result.freedBytes).toBe(SYNTH_PDF_BYTES.byteLength);
    expect(result.remainingFileCount).toBe(8);
    expect(result.skippedProtectedCount).toBe(9); // 8 protected + 1 refused outside-archive path

    // Old file deleted AND empty church subfolder pruned, while archiveRoot still exists!
    expect(existsSync(oldArchived.archivedPath)).toBe(false);
    expect(existsSync(dirname(oldArchived.archivedPath))).toBe(false);
    expect(existsSync(fx.archiveFs.getArchiveRoot())).toBe(true);

    // All 8 protected files + outside file remain untouched on disk
    for (const p of protectedPaths) {
      expect(existsSync(p)).toBe(true);
    }
    expect(existsSync(outsideFile)).toBe(true);

    // External transfer's archivedPdfPath was NOT cleared because containment refused deletion
    expect(fx.ledger.getTransfer('tr_outside_archive')?.archivedPdfPath).toBe(outsideFile);

    // SQLite metadata & reports fully preserved on cleaned COMPLETED transfer
    const cleaned = fx.ledger.getTransfer('tr_old_completed')!;
    expect(cleaned.status).toBe('COMPLETED');
    expect(cleaned.archivedPdfPath).toBeNull();
    expect(cleaned.portalBlobId).toBe('5001');
    expect(cleaned.portalVerifiedAt).toBe('2026-10-01T10:00:00.000Z');
    expect(cleaned.pdfSha256).toBe(oldArchived.sha256);
    expect(cleaned.pdfSizeBytes).toBe(oldArchived.sizeBytes);
    expect(cleaned.proofVerificationMethod).toBe('pdf_ocr_verified');
    expect(cleaned.bankPrintedReference).toBe('261001A999000111');

    // Seed matching invoice so ReportsService includes OLD-1001 in payment_date report
    fx.ledger.replaceInvoicesForAccount(SAMPLE_PORTAL_ACCOUNT.id, [
      {
        id: `${SAMPLE_PORTAL_ACCOUNT.id}:loc_1:inv_old`,
        portalAccountId: SAMPLE_PORTAL_ACCOUNT.id,
        consumptionId: 'loc_1',
        invoiceId: 'inv_old',
        locationName: 'Biserica Veche',
        providerName: 'ENGIE TEST',
        cif: 'RO123456',
        invoiceNumber: 'OLD-1001',
        referintaConferinta: '0101',
        issueDate: '2026-09-20',
        dueDate: '2026-10-20',
        sumaBani: '12550',
        paidAmountBani: '12550',
        remainingBani: '0',
        currencyId: 'RON',
        paidFlag: true,
        paymentStatus: 1,
        isPaid: true,
        documentsBlobId: '5001',
        hasAttachment: true,
        opNumber: 'DR00000000001001',
        opDate: '2026-10-01',
        classification: 'ALREADY_PAID',
        blockingReason: null,
        sharedSiblingLocations: [],
        offsettingPairInvoiceIds: [],
        destinationIban: SYNTH_DEST_IBAN,
        payEnabled: true,
        updatedAt: '2026-10-01T10:00:00.000Z'
      }
    ]);

    // ReportsService still counts the cleaned transfer in October 2026 payment report
    const reports = new ReportsService({ ledger: fx.ledger });
    const octReport = reports.generateReport({ axis: 'payment_date', month: '2026-10' });
    expect(
      octReport.rows.some((r) => r.invoiceNumber === 'OLD-1001' && r.paidToConferenceBani === '12550')
    ).toBe(true);
    expect(octReport.totals.paidToConferenceBani).toBe('12550');

    // Audit log is anonymized (zero paths or IBANs)
    expect(fx.auditLogs).toHaveLength(1);
    expect(fx.auditLogs[0]!.message).toContain('1 fișiere eliminate');
    expect(fx.auditLogs[0]!.message).not.toContain(SYNTH_SOURCE_IBAN);
    expect(fx.auditLogs[0]!.message).not.toContain(oldArchived.archivedPath);

    fx.ledger.close();
  });

  it('prunes empty year+church directories all the way up to archiveRoot without ever deleting archiveRoot', () => {
    const fx = createFixture();
    const now = new Date('2026-12-26T12:00:00.000Z');
    const srcPdf = fx.writeTempPdf('only.pdf', SYNTH_PDF_BYTES);
    const archived = fx.archiveFs.archiveProofPdf({
      sourceFilePath: srcPdf,
      issueDate: '2025-05-10',
      locationName: 'Biserica Singura',
      providerName: 'APA TEST',
      invoiceNumber: 'ONLY-1',
      bankOrderId: 'DR00000000000001'
    });
    fx.ledger.createTransfer({
      id: 'tr_only',
      batchId: null,
      portalAccountId: SAMPLE_PORTAL_ACCOUNT.id,
      consumptionId: 'loc_1',
      invoiceId: 'inv_only',
      invoiceNumber: 'ONLY-1',
      locationName: 'Biserica Singura',
      providerName: 'APA TEST',
      issueDate: '2025-05-10',
      amountBani: '1000',
      sourceIban: SYNTH_SOURCE_IBAN,
      destinationIban: SYNTH_DEST_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: 'APA TEST/0101/ONLY-1',
      referenceCompacted: false,
      status: 'COMPLETED',
      archivedPdfPath: archived.archivedPath,
      pdfSha256: archived.sha256,
      pdfSizeBytes: archived.sizeBytes,
      portalBlobId: '7001',
      portalVerifiedAt: '2025-05-12T10:00:00.000Z',
      bankConfirmedAt: '2025-05-12'
    });

    const yearDir = join(fx.archiveFs.getArchiveRoot(), '2025');
    expect(existsSync(yearDir)).toBe(true);

    const res = fx.service.cleanupExpiredLocalProofs({ now });
    expect(res.deletedCount).toBe(1);
    expect(res.remainingFileCount).toBe(0);
    expect(res.remainingBytes).toBe(0);
    expect(existsSync(yearDir)).toBe(false);
    expect(existsSync(fx.archiveFs.getArchiveRoot())).toBe(true);

    fx.ledger.close();
  });
});

describe('2. retentionDays = 0 disables cleanup completely & settings validation', () => {
  it('performs zero deletions when localProofRetentionDays is 0 (Permanent) and rejects invalid retention values', () => {
    const fx = createFixture();
    const srcPdf = fx.writeTempPdf('keep.pdf', SYNTH_PDF_BYTES);
    const archived = fx.archiveFs.archiveProofPdf({
      sourceFilePath: srcPdf,
      issueDate: '2024-01-10',
      locationName: 'Biserica Permanenta',
      providerName: 'ENGIE TEST',
      invoiceNumber: 'PERM-1',
      bankOrderId: 'DR00000000000999'
    });
    fx.ledger.createTransfer({
      id: 'tr_perm',
      batchId: null,
      portalAccountId: SAMPLE_PORTAL_ACCOUNT.id,
      consumptionId: 'loc_1',
      invoiceId: 'inv_perm',
      invoiceNumber: 'PERM-1',
      locationName: 'Biserica Permanenta',
      providerName: 'ENGIE TEST',
      issueDate: '2024-01-10',
      amountBani: '2500',
      sourceIban: SYNTH_SOURCE_IBAN,
      destinationIban: SYNTH_DEST_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: 'ENGIE TEST/0101/PERM-1',
      referenceCompacted: false,
      status: 'COMPLETED',
      archivedPdfPath: archived.archivedPath,
      pdfSha256: archived.sha256,
      pdfSizeBytes: archived.sizeBytes,
      portalBlobId: '8001',
      portalVerifiedAt: '2024-01-15T10:00:00.000Z',
      bankConfirmedAt: '2024-01-15'
    });

    expect(() => fx.ledger.updateSettings({ localProofRetentionDays: 15 })).toThrow(/0, 7, 30 sau 90/);

    const updated = fx.ledger.updateSettings({ localProofRetentionDays: 0 });
    expect(updated.localProofRetentionDays).toBe(0);

    const now = new Date('2026-12-26T12:00:00.000Z');
    const stats = fx.service.getStats(now);
    expect(stats.retentionDays).toBe(0);
    expect(stats.eligibleForCleanupCount).toBe(0);
    expect(stats.fileCount).toBe(1);

    const res = fx.service.cleanupExpiredLocalProofs({ now });
    expect(res.deletedCount).toBe(0);
    expect(res.freedBytes).toBe(0);
    expect(res.skippedProtectedCount).toBe(1);
    expect(existsSync(archived.archivedPath)).toBe(true);
    expect(fx.ledger.getTransfer('tr_perm')?.archivedPdfPath).toBe(archived.archivedPath);

    // Backup export/merge preserves localProofRetentionDays: 0
    const backup = fx.ledger.exportBackupPayload({ formatVersion: 2, mode: 'metadata_only' });
    expect(backup.settings.localProofRetentionDays).toBe(0);

    const fxRestore = createFixture();
    fxRestore.ledger.mergeBackupPayload(backup);
    expect(fxRestore.ledger.getSettings().localProofRetentionDays).toBe(0);

    fx.ledger.close();
    fxRestore.ledger.close();
  });
});

describe('3. MunteniaEUtilitatiAdapter.downloadProofBlob validation & re-auth', () => {
  it('downloads %PDF- atomically (mode 0600, exact sha256) and accepts valid JPEG blobs via mocked fetch', async () => {
    const dir = makeTempDir();
    const cookieStore = makeCookieStore(VALID_COOKIES);
    const fetchImpl = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith('/panel/dashboard')) {
        return new Response('<html><a href="/logout">Iesi</a></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' }
        });
      }
      if (url.endsWith('/panel/file12345')) {
        return new Response(SYNTH_PDF_BYTES, {
          status: 200,
          headers: { 'content-type': 'application/pdf' }
        });
      }
      if (url.endsWith('/panel/file67890')) {
        return new Response(SYNTH_JPEG_BYTES, {
          status: 200,
          headers: { 'content-type': 'image/jpeg' }
        });
      }
      return new Response('not found', { status: 404 });
    });

    const adapter = new MunteniaEUtilitatiAdapter({
      supervisor: createDummySupervisor(),
      manifestService: createDummyManifestService(),
      cookieStore,
      fetchImpl: fetchImpl as unknown as typeof fetch
    });

    const destPdf = join(dir, 'cache', '12345.pdf');
    const pdfRes = await adapter.downloadProofBlob(
      SAMPLE_PORTAL_ACCOUNT,
      'secret',
      '12345',
      destPdf
    );
    expect(pdfRes.filePath).toBe(destPdf);
    expect(pdfRes.sizeBytes).toBe(SYNTH_PDF_BYTES.byteLength);
    expect(pdfRes.contentType).toBe('application/pdf');
    expect(pdfRes.sha256).toBe(createHash('sha256').update(SYNTH_PDF_BYTES).digest('hex'));
    expect(readFileSync(destPdf).equals(SYNTH_PDF_BYTES)).toBe(true);
    if (process.platform !== 'win32') {
      expect(statSync(destPdf).mode & 0o777).toBe(0o600);
    }
    // Zero leftover .tmp files
    expect(readdirSync(join(dir, 'cache')).filter((f) => f.includes('.tmp'))).toHaveLength(0);

    const destJpg = join(dir, 'cache', '67890.jpg');
    const jpgRes = await adapter.downloadProofBlob(
      SAMPLE_PORTAL_ACCOUNT,
      'secret',
      '67890',
      destJpg
    );
    expect(jpgRes.contentType).toBe('image/jpeg');
    expect(readFileSync(destJpg).equals(SYNTH_JPEG_BYTES)).toBe(true);
  });

  it('re-authenticates once cleanly on HTML login page (succeeding on retry, failing cleanly if HTML persists)', async () => {
    const dir = makeTempDir();

    // Case A: HTML login page -> single clean re-auth -> valid PDF on retry
    let attemptA = 0;
    const launcherA = vi.fn(async () => makeReauthBrowserHandle(VALID_COOKIES));
    const fetchA = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith('/panel/dashboard')) {
        return new Response('<html><a href="/logout">Iesi</a></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' }
        });
      }
      attemptA++;
      if (attemptA === 1) {
        return new Response('<!DOCTYPE html><html><body>Login</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' }
        });
      }
      return new Response(SYNTH_PDF_BYTES, {
        status: 200,
        headers: { 'content-type': 'application/pdf' }
      });
    });

    const adapterA = new MunteniaEUtilitatiAdapter({
      supervisor: createDummySupervisor(),
      manifestService: createDummyManifestService(),
      cookieStore: makeCookieStore(VALID_COOKIES),
      fetchImpl: fetchA as unknown as typeof fetch,
      cleanBrowserLauncher: launcherA,
      cleanLoginSilentWaitMs: 20,
      cleanLoginPollIntervalMs: 10,
      cleanLoginTimeoutMs: 500
    });

    const destA = join(dir, 'retry-ok.pdf');
    const resA = await adapterA.downloadProofBlob(SAMPLE_PORTAL_ACCOUNT, 'secret', '9001', destA);
    expect(resA.sizeBytes).toBe(SYNTH_PDF_BYTES.byteLength);
    expect(launcherA).toHaveBeenCalledTimes(1);
    expect(existsSync(destA)).toBe(true);

    // Case B: HTML persists even after single re-auth -> rejects cleanly, writes zero files
    const launcherB = vi.fn(async () => makeReauthBrowserHandle(VALID_COOKIES));
    const fetchB = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith('/panel/dashboard')) {
        return new Response('<html><a href="/logout">Iesi</a></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' }
        });
      }
      return new Response('<!DOCTYPE html><html><body>Login required</body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' }
      });
    });

    const adapterB = new MunteniaEUtilitatiAdapter({
      supervisor: createDummySupervisor(),
      manifestService: createDummyManifestService(),
      cookieStore: makeCookieStore(VALID_COOKIES),
      fetchImpl: fetchB as unknown as typeof fetch,
      cleanBrowserLauncher: launcherB,
      cleanLoginSilentWaitMs: 20,
      cleanLoginPollIntervalMs: 10,
      cleanLoginTimeoutMs: 500
    });

    const destB = join(dir, 'still-html.pdf');
    await expect(
      adapterB.downloadProofBlob(SAMPLE_PORTAL_ACCOUNT, 'secret', '9002', destB)
    ).rejects.toThrow(/pagină HTML/i);
    expect(launcherB).toHaveBeenCalledTimes(1);
    expect(existsSync(destB)).toBe(false);
  });

  it('rejects invalid blobId, corrupt non-PDF/non-image payload, and payloads > 10 MB', async () => {
    const dir = makeTempDir();
    const oversized = Buffer.alloc(10_485_761, 0x20);
    Buffer.from('%PDF-1.6\n').copy(oversized, 0);

    const fetchImpl = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith('/panel/dashboard')) {
        return new Response('<html><a href="/logout">Iesi</a></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' }
        });
      }
      if (url.endsWith('/panel/file111')) {
        return new Response(Buffer.from('CORRUPT NOT A PDF OR IMAGE'), {
          status: 200,
          headers: { 'content-type': 'application/octet-stream' }
        });
      }
      if (url.endsWith('/panel/file222')) {
        return new Response(oversized, {
          status: 200,
          headers: { 'content-type': 'application/pdf' }
        });
      }
      return new Response('err', { status: 500 });
    });

    const adapter = new MunteniaEUtilitatiAdapter({
      supervisor: createDummySupervisor(),
      manifestService: createDummyManifestService(),
      cookieStore: makeCookieStore(VALID_COOKIES),
      fetchImpl: fetchImpl as unknown as typeof fetch
    });

    await expect(
      adapter.downloadProofBlob(SAMPLE_PORTAL_ACCOUNT, 'secret', '../etc/passwd', join(dir, 'bad1.pdf'))
    ).rejects.toThrow(/invalid/i);
    await expect(
      adapter.downloadProofBlob(SAMPLE_PORTAL_ACCOUNT, 'secret', 'abc123', join(dir, 'bad2.pdf'))
    ).rejects.toThrow(/invalid/i);
    expect(fetchImpl).not.toHaveBeenCalled();

    const badMagicPath = join(dir, 'bad-magic.pdf');
    await expect(
      adapter.downloadProofBlob(SAMPLE_PORTAL_ACCOUNT, 'secret', '111', badMagicPath)
    ).rejects.toThrow(/format valid PDF, JPEG sau PNG/i);
    expect(existsSync(badMagicPath)).toBe(false);

    const bigPath = join(dir, 'too-big.pdf');
    await expect(
      adapter.downloadProofBlob(SAMPLE_PORTAL_ACCOUNT, 'secret', '222', bigPath)
    ).rejects.toThrow(/10 MB/i);
    expect(existsSync(bigPath)).toBe(false);
  });
});

describe('4. ensureLocalProofForTransfer local -> portal_cache -> cache reuse -> cleanupProofCache(0)', () => {
  it('returns local when present, downloads once on demand into proof-cache after cleanup, reuses cache, and clears via cleanupProofCache(0)', async () => {
    const downloadSpy = vi.fn(
      async (
        _acc: PortalAccount,
        _pw: string,
        _blobId: string,
        destFilePath: string
      ) => {
        mkdirSync(dirname(destFilePath), { recursive: true, mode: 0o700 });
        writeFileSync(destFilePath, SYNTH_PDF_BYTES, { mode: 0o600 });
        return {
          filePath: destFilePath,
          sizeBytes: SYNTH_PDF_BYTES.byteLength,
          contentType: 'application/pdf',
          sha256: createHash('sha256').update(SYNTH_PDF_BYTES).digest('hex')
        };
      }
    );

    const fx = createFixture({
      portalAdapter: { downloadProofBlob: downloadSpy }
    });

    const srcPdf = fx.writeTempPdf('local.pdf', SYNTH_PDF_BYTES);
    const archived = fx.archiveFs.archiveProofPdf({
      sourceFilePath: srcPdf,
      issueDate: '2026-08-10',
      locationName: 'Biserica Cache',
      providerName: 'ENGIE TEST',
      invoiceNumber: 'CACHE-1',
      bankOrderId: 'DR00000000008888'
    });

    fx.ledger.createTransfer({
      id: 'tr_cache_test',
      batchId: null,
      portalAccountId: SAMPLE_PORTAL_ACCOUNT.id,
      consumptionId: 'loc_1',
      invoiceId: 'inv_cache',
      invoiceNumber: 'CACHE-1',
      locationName: 'Biserica Cache',
      providerName: 'ENGIE TEST',
      issueDate: '2026-08-10',
      amountBani: '4200',
      sourceIban: SYNTH_SOURCE_IBAN,
      destinationIban: SYNTH_DEST_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: 'ENGIE TEST/0101/CACHE-1',
      referenceCompacted: false,
      status: 'COMPLETED',
      archivedPdfPath: archived.archivedPath,
      pdfSha256: archived.sha256,
      pdfSizeBytes: archived.sizeBytes,
      portalBlobId: '44556',
      portalVerifiedAt: '2026-08-11T10:00:00.000Z',
      bankConfirmedAt: '2026-08-11'
    });

    // 1. Local file exists -> returns 'local' with 0 portal calls
    const localRes = await fx.service.ensureLocalProofForTransfer('tr_cache_test');
    expect(localRes).toEqual({ filePath: archived.archivedPath, source: 'local' });
    expect(downloadSpy).toHaveBeenCalledTimes(0);

    // 2. Run auto-cleanup -> local archive removed, SQLite archivedPdfPath = null
    const cleanup = fx.service.cleanupExpiredLocalProofs({
      now: new Date('2026-12-26T12:00:00.000Z')
    });
    expect(cleanup.deletedCount).toBe(1);
    expect(existsSync(archived.archivedPath)).toBe(false);

    // 3. Open again -> downloads on-demand into proof-cache
    const firstCacheRes = await fx.service.ensureLocalProofForTransfer('tr_cache_test');
    expect(firstCacheRes.source).toBe('portal_cache');
    expect(firstCacheRes.filePath).toContain('proof-cache');
    expect(existsSync(firstCacheRes.filePath)).toBe(true);
    expect(downloadSpy).toHaveBeenCalledTimes(1);

    // 4. Open a second time -> reuses valid cache without re-downloading
    const secondCacheRes = await fx.service.ensureLocalProofForTransfer('tr_cache_test');
    expect(secondCacheRes).toEqual(firstCacheRes);
    expect(downloadSpy).toHaveBeenCalledTimes(1);

    // 5. cleanupProofCache(0) clears ephemeral cache cleanly
    const removed = fx.archiveFs.cleanupProofCache(0);
    expect(removed).toBe(1);
    expect(existsSync(firstCacheRes.filePath)).toBe(false);

    // 6. Opening again downloads cleanly after cache wipe
    const afterWipeRes = await fx.service.ensureLocalProofForTransfer('tr_cache_test');
    expect(afterWipeRes.source).toBe('portal_cache');
    expect(existsSync(afterWipeRes.filePath)).toBe(true);
    expect(downloadSpy).toHaveBeenCalledTimes(2);

    // 7. Transfer with neither local file nor portalBlobId fails clearly
    fx.ledger.createTransfer({
      id: 'tr_nowhere',
      batchId: null,
      portalAccountId: SAMPLE_PORTAL_ACCOUNT.id,
      consumptionId: 'loc_1',
      invoiceId: 'inv_nowhere',
      invoiceNumber: 'NOWHERE-1',
      locationName: 'Biserica Cache',
      providerName: 'ENGIE TEST',
      issueDate: '2026-08-10',
      amountBani: '1000',
      sourceIban: SYNTH_SOURCE_IBAN,
      destinationIban: SYNTH_DEST_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: 'ENGIE TEST/0101/NOWHERE-1',
      referenceCompacted: false,
      status: 'COMPLETED',
      archivedPdfPath: null,
      portalBlobId: null,
      bankConfirmedAt: '2026-08-11'
    });
    await expect(fx.service.ensureLocalProofForTransfer('tr_nowhere')).rejects.toThrow(
      /nici local, nici pe portal/i
    );

    fx.ledger.close();
  });
});

describe('5. SSR render checks: SafetyCard pinned sheet footer & IstoricDoveziScreen portal-archived row', () => {
  const samplePreview: PreparedPaymentPreview = {
    invoiceRecordId: 'acc_synth:loc_1:inv_1',
    portalAccountId: SAMPLE_PORTAL_ACCOUNT.id,
    consumptionId: 'loc_1',
    invoiceId: 'inv_1',
    locationName: 'Biserica Test',
    providerName: 'ENGIE TEST SA',
    invoiceNumber: 'SYNTH-1001',
    issueDate: '2026-12-15',
    dueDate: '2027-01-15',
    amountBani: '3239',
    destinationIban: SYNTH_DEST_IBAN,
    beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
    paymentReference: 'ENGIE TEST SA/0101/SYNTH-1001',
    referenceCompacted: false,
    exceedsReferenceLimit: false,
    warnings: ['Factură cu scadență apropiată — verificați suma.'],
    minorNotes: [],
    hardBlocks: [],
    cashierName: 'Casier Test',
    cashierPhoneE164: '+40700000001',
    isPersonalLocation: false,
    missingCashierPhone: false,
    whatsappPreviewText: 'Dovada platii test',
    whatsappDefaultTemplateMode: 'proof',
    whatsappPreviewByMode: {
      proof: 'Dovada platii test',
      reimbursement: 'Dovada si decontare test'
    }
  };

  it('SafetyCard renders .safety-sheet-layout, .safety-scroll-area, pinned .safety-sheet-footer, clickable warning hint, and isolated WhatsApp switch', () => {
    const htmlWithWarning = renderToStaticMarkup(
      React.createElement(SafetyCard, {
        previews: [samplePreview],
        allowedConferenceIbans: [SYNTH_DEST_IBAN],
        sourceAccounts: [
          {
            iban: SYNTH_SOURCE_IBAN,
            label: 'Cont curent test',
            balanceBani: '50000',
            currency: 'RON',
            selected: true
          }
        ],
        selectedSourceIban: SYNTH_SOURCE_IBAN,
        onSelectSourceIban: vi.fn(),
        georgeReady: true,
        whatsappMode: 'wa_me_manual',
        onConfirmStart: vi.fn(),
        onSwitchToManualAttach: vi.fn(),
        onCancel: vi.fn(),
        starting: false
      })
    );

    expect(htmlWithWarning).toContain('class="safety-sheet-layout"');
    expect(htmlWithWarning).toContain('class="safety-scroll-area"');
    expect(htmlWithWarning).toContain('class="sheet-footer safety-sheet-footer"');
    expect(htmlWithWarning).toContain('Bifează atenționarea de mai sus');
    expect(htmlWithWarning).toContain('Confirmă și deschide George');
    expect(htmlWithWarning).toContain('role="switch"');

    // Without warnings, clickable warning scroll hint is omitted
    const htmlNoWarning = renderToStaticMarkup(
      React.createElement(SafetyCard, {
        previews: [{ ...samplePreview, warnings: [] }],
        allowedConferenceIbans: [SYNTH_DEST_IBAN],
        sourceAccounts: [],
        selectedSourceIban: SYNTH_SOURCE_IBAN,
        onSelectSourceIban: vi.fn(),
        georgeReady: true,
        whatsappMode: 'wa_me_manual',
        onConfirmStart: vi.fn(),
        onSwitchToManualAttach: vi.fn(),
        onCancel: vi.fn(),
        starting: false
      })
    );
    expect(htmlNoWarning).toContain('class="sheet-footer safety-sheet-footer"');
    expect(htmlNoWarning).not.toContain('Bifează atenționarea de mai sus');
  });

  it('IstoricDoveziScreen renders "Arhivată pe portal" and "Deschide de pe portal" for auto-cleaned COMPLETED rows without missing-PDF recovery error', () => {
    const cleanedTransfer: PaymentTransfer = {
      id: 'tr_portal_archived_ssr',
      batchId: null,
      portalAccountId: SAMPLE_PORTAL_ACCOUNT.id,
      consumptionId: 'loc_1',
      invoiceId: 'inv_1',
      invoiceNumber: 'ARCH-3001',
      locationName: 'Biserica Test',
      providerName: 'ENGIE TEST SA',
      issueDate: '2026-10-05',
      amountBani: '12550',
      sourceIban: SYNTH_SOURCE_IBAN,
      destinationIban: SYNTH_DEST_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: 'ENGIE TEST SA/0101/ARCH-3001',
      referenceCompacted: false,
      status: 'COMPLETED',
      bankOrderId: 'DR00000000003001',
      bankPrintedReference: '261010A999000111',
      balanceBeforeBani: null,
      balanceAfterBani: null,
      preSubmitOrderIds: [],
      proofSource: 'george_cdp',
      proofVerificationMethod: 'pdf_ocr_verified',
      stagingPdfPath: null,
      archivedPdfPath: null,
      pdfSha256: 'a'.repeat(64),
      pdfSizeBytes: 250000,
      portalBlobId: '98765',
      portalVerifiedAt: '2026-10-10T10:00:00.000Z',
      whatsappMode: 'wa_me_manual',
      whatsappAckAt: '2026-10-10T10:05:00.000Z',
      whatsappTemplateMode: 'proof',
      skipWhatsApp: false,
      bankConfirmedAt: '2026-10-10',
      bankVerifiedAt: '2026-10-10T10:00:00.000Z',
      bankStatusEvidence: 'registered',
      submittedAt: '2026-10-10T09:59:00.000Z',
      pushExpiresAt: null,
      lastErrorCode: null,
      lastErrorMessageRo: null,
      lastErrorTechnical: null,
      createdAt: '2026-10-10T09:58:00.000Z',
      updatedAt: '2026-10-10T10:05:00.000Z'
    };

    const loc: ChurchLocation = {
      portalAccountId: SAMPLE_PORTAL_ACCOUNT.id,
      consumptionId: 'loc_1',
      name: 'Biserica Test',
      iban: SYNTH_DEST_IBAN,
      payEnabled: true,
      payOpEnabled: true,
      dashboardBalanceBani: '0',
      computedBalanceBani: '0',
      balanceReconciled: true,
      lastSyncAt: '2026-12-26T09:00:00.000Z',
      rule: 'BANK_TRANSFER',
      cashierName: 'Casier Test',
      cashierPhoneE164: '+40700000001',
      formality: 'tu',
      sendReimbursementTemplate: false,
      reimbursementTemplatePreference: null
    };

    const html = renderToStaticMarkup(
      React.createElement(IstoricDoveziScreen, {
        transfers: [cleanedTransfer],
        locations: [loc],
        portalAccounts: [SAMPLE_PORTAL_ACCOUNT],
        busyTransferId: null,
        onOpenPdf: vi.fn(),
        onOpenTransferProof: vi.fn(),
        onRevealPdf: vi.fn(),
        onResumeTransfer: vi.fn(),
        onAutoReconcile: vi.fn(),
        onDeleteFailedTransfer: vi.fn(),
        onClearFailedTransfers: vi.fn(),
        onSendWhatsAppForTransfer: vi.fn(),
        onMarkCompletedWithoutWhatsApp: vi.fn(),
        onRecoverMissingPdf: vi.fn()
      })
    );

    expect(html).toContain('Arhivată pe portal');
    expect(html).toContain('Deschide de pe portal');
    expect(html).toContain('Trimite dovada din nou');
    expect(html).not.toContain('Recuperează PDF');
    expect(html).not.toContain('Atașează PDF lipsă');
    expect(html).not.toContain('MISSING_LOCAL_PDF');
  });

  it('registers storage:openProofFolder as a no-arg IPC handler calling osActions.openProofFolder', async () => {
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const openProofFolder = vi.fn(async () => {});
    const fakeIpc = {
      handle: (channel: string, fn: (...args: unknown[]) => unknown) => {
        handlers.set(channel, fn);
      },
      removeHandler: (channel: string) => {
        handlers.delete(channel);
      }
    };
    const cleanup = registerIpcHandlers({
      ipcMain: fakeIpc as unknown as Parameters<typeof registerIpcHandlers>[0]['ipcMain'],
      getMainWindow: () => null,
      appVersion: '0.4.1',
      ledger: { listPortalAccounts: () => [], listLocations: () => [], listInvoices: () => [], listTransfers: () => [], getSettings: () => ({}) } as never,
      vault: { isAvailable: () => true, needsReauth: () => false } as never,
      archiveFs: {} as never,
      backupCrypto: {} as never,
      browserSupervisor: {} as never,
      selectorManifest: {} as never,
      portalAdapter: {} as never,
      georgeAdapter: {} as never,
      manualAttachAdapter: {} as never,
      whatsappMessenger: {} as never,
      orchestrator: { isRunning: () => false } as never,
      redactor: { record: () => {} } as never,
      osActions: {
        pickProofFile: async () => null,
        pickBackupSavePath: async () => null,
        pickBackupOpenPath: async () => null,
        openPdf: async () => {},
        revealFile: async () => {},
        openProofFolder,
        openExternal: async () => {},
        writeClipboardText: () => {}
      },
      onCloseGuardResponse: () => {}
    });
    try {
      const fn = handlers.get(IPC_CHANNELS.storageOpenProofFolder);
      expect(fn).toBeDefined();
      await fn!({}, { filePath: '/etc/passwd' });
      expect(openProofFolder).toHaveBeenCalledTimes(1);
      expect(openProofFolder).toHaveBeenCalledWith();
    } finally {
      cleanup();
    }
  });
});

describe('6. Monthly 3-level archive layout (Year/Church/Month/ShortProvider_Invoice.pdf)', () => {
  it('organizes archived proofs chronologically by month with short Finder-friendly provider filenames', () => {
    expect(formatArchiveMonthFolder('2026-01-19')).toBe('01 Ianuarie');
    expect(formatArchiveMonthFolder('2026-12-27')).toBe('12 Decembrie');
    expect(formatArchiveMonthFolder('2026-03')).toBe('03 Martie');
    expect(formatArchiveMonthFolder('invalid')).toBe('00 Necunoscuta');

    expect(formatShortProviderForFilename('ELECTRICA FURNIZARE SA')).toBe('Electrica');
    expect(formatShortProviderForFilename('ENGIE ROMANIA SA')).toBe('Engie');
    expect(formatShortProviderForFilename('PPC Energie S.A.')).toBe('PPC_Energie');
    expect(formatShortProviderForFilename('S.C. HIDROELECTRICA S.A.')).toBe('Hidroelectrica');
    expect(formatShortProviderForFilename('COMPANIA DE APA SRL')).toBe('Compania_De_Apa');
    expect(formatShortProviderForFilename('COMPANIA DE APA REGIONALA EXEMPLU SA')).toBe(
      'Compania_De_Apa'
    );
    expect(formatShortProviderForFilename('ELECTRICADISTRIBUTIEEXTRALUNGA SA')).toBe(
      'Electricadistributieex'
    );

    const fx = createFixture();
    const srcPdf = fx.writeTempPdf('sample.pdf', SYNTH_PDF_BYTES);

    const a1 = fx.archiveFs.archiveProofPdf({
      sourceFilePath: srcPdf,
      issueDate: '2026-01-19',
      locationName: 'Biserica Nord',
      providerName: 'ELECTRICA FURNIZARE SA',
      invoiceNumber: 'EFI2600000001',
      bankOrderId: 'DR20260120999999'
    });
    const rel1 = fx.archiveFs.toPortableRelativePath(a1.archivedPath);
    expect(rel1).toBe('2026/Biserica Nord/01 Ianuarie/Electrica_EFI2600000001.pdf');
    expect(normalizePortableRelPath(rel1!)).toBe(rel1);

    const a2 = fx.archiveFs.archiveProofPdf({
      sourceFilePath: srcPdf,
      issueDate: '2026-01-22',
      locationName: 'Biserica Nord',
      providerName: 'ENGIE ROMANIA SA',
      invoiceNumber: '10900000001'
    });
    expect(fx.archiveFs.toPortableRelativePath(a2.archivedPath)).toBe(
      '2026/Biserica Nord/01 Ianuarie/Engie_10900000001.pdf'
    );

    const a3 = fx.archiveFs.archiveProofPdf({
      sourceFilePath: srcPdf,
      issueDate: '2026-12-05',
      locationName: 'Biserica Nord',
      providerName: 'PPC Energie S.A.',
      invoiceNumber: '26EI00000001'
    });
    expect(fx.archiveFs.toPortableRelativePath(a3.archivedPath)).toBe(
      '2026/Biserica Nord/12 Decembrie/PPC_Energie_26EI00000001.pdf'
    );

    // Same SHA-256 is idempotent
    const a1Dup = fx.archiveFs.archiveProofPdf({
      sourceFilePath: srcPdf,
      issueDate: '2026-01-19',
      locationName: 'Biserica Nord',
      providerName: 'ELECTRICA FURNIZARE SA',
      invoiceNumber: 'EFI2600000001'
    });
    expect(a1Dup.archivedPath).toBe(a1.archivedPath);

    // Different bytes with identical invoice/provider appends short SHA-256 suffix without overwriting
    const diffPdf = fx.writeTempPdf('sample-diff.pdf', Buffer.concat([SYNTH_PDF_BYTES, Buffer.from('%v2\n')]));
    const a1Diff = fx.archiveFs.archiveProofPdf({
      sourceFilePath: diffPdf,
      issueDate: '2026-01-19',
      locationName: 'Biserica Nord',
      providerName: 'ELECTRICA FURNIZARE SA',
      invoiceNumber: 'EFI2600000001'
    });
    expect(a1Diff.archivedPath).not.toBe(a1.archivedPath);
    expect(fx.archiveFs.toPortableRelativePath(a1Diff.archivedPath)).toBe(
      `2026/Biserica Nord/01 Ianuarie/Electrica_EFI2600000001_${a1Diff.sha256.slice(0, 8)}.pdf`
    );

    // Deleting all files in all months prunes Month -> Church -> Year while preserving archiveRoot
    expect(fx.archiveFs.deleteArchivedProofIfContained(a1.archivedPath).deleted).toBe(true);
    expect(fx.archiveFs.deleteArchivedProofIfContained(a1Diff.archivedPath).deleted).toBe(true);
    expect(fx.archiveFs.deleteArchivedProofIfContained(a2.archivedPath).deleted).toBe(true);
    expect(existsSync(join(fx.archiveFs.getArchiveRoot(), '2026', 'Biserica Nord', '01 Ianuarie'))).toBe(false);
    expect(existsSync(join(fx.archiveFs.getArchiveRoot(), '2026', 'Biserica Nord', '12 Decembrie'))).toBe(true);
    expect(fx.archiveFs.deleteArchivedProofIfContained(a3.archivedPath).deleted).toBe(true);
    expect(existsSync(join(fx.archiveFs.getArchiveRoot(), '2026'))).toBe(false);
    expect(existsSync(fx.archiveFs.getArchiveRoot())).toBe(true);

    // Legacy 2-level path stays 100% compatible with delete/backup validation
    const legacyDir = join(fx.archiveFs.getArchiveRoot(), '2026', 'Biserica Nord');
    mkdirSync(legacyDir, { recursive: true });
    const legacyFile = join(legacyDir, 'Dovada_2026-01-10_ELECTRICA_OLD1.pdf');
    writeFileSync(legacyFile, SYNTH_PDF_BYTES);
    expect(fx.archiveFs.toPortableRelativePath(legacyFile)).toBe(
      '2026/Biserica Nord/Dovada_2026-01-10_ELECTRICA_OLD1.pdf'
    );
    expect(fx.archiveFs.deleteArchivedProofIfContained(legacyFile).deleted).toBe(true);
    expect(existsSync(legacyDir)).toBe(false);
    expect(existsSync(fx.archiveFs.getArchiveRoot())).toBe(true);

    fx.ledger.close();
  });

  it('reorganizes legacy 2-level archived proofs into monthly folders atomically without altering timestamps or SHA-256', () => {
    const fx = createFixture();
    const archiveRoot = fx.archiveFs.getArchiveRoot();
    const shaOf = (buf: Buffer) => createHash('sha256').update(buf).digest('hex');

    const seedLegacy = (opts: {
      id: string;
      year: string;
      church: string;
      legacyFileName: string;
      issueDate: string;
      providerName: string;
      invoiceNumber: string;
      bytes: Buffer;
      dbSha?: string | null;
      status?: PaymentTransfer['status'];
      portalVerifiedAt?: string | null;
    }) => {
      const legacyDir = join(archiveRoot, opts.year, opts.church);
      mkdirSync(legacyDir, { recursive: true });
      const legacyPath = join(legacyDir, opts.legacyFileName);
      writeFileSync(legacyPath, opts.bytes);
      const actualSha = shaOf(opts.bytes);
      fx.ledger.createTransfer({
        id: opts.id,
        batchId: null,
        portalAccountId: SAMPLE_PORTAL_ACCOUNT.id,
        consumptionId: 'loc_1',
        invoiceId: `inv_${opts.id}`,
        invoiceNumber: opts.invoiceNumber,
        locationName: opts.church,
        providerName: opts.providerName,
        issueDate: opts.issueDate,
        amountBani: '1234',
        sourceIban: SYNTH_SOURCE_IBAN,
        destinationIban: SYNTH_DEST_IBAN,
        beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
        paymentReference: `${opts.providerName}/0101/${opts.invoiceNumber}`,
        referenceCompacted: false,
        status: opts.status ?? 'COMPLETED',
        archivedPdfPath: legacyPath,
        pdfSha256: opts.dbSha !== undefined ? opts.dbSha : actualSha,
        pdfSizeBytes: opts.bytes.byteLength,
        portalBlobId: '5500',
        portalVerifiedAt: opts.portalVerifiedAt ?? '2026-12-01T10:00:00.000Z',
        bankConfirmedAt: '2026-12-01'
      });
      return { legacyPath, actualSha };
    };

    const p1 = seedLegacy({
      id: 'tr_leg_1',
      year: '2026',
      church: 'Biserica Test',
      legacyFileName: 'Dovada_2026-01-19_ELECTRICA_FURNIZARE_SA_EFITEST1_DR0001.pdf',
      issueDate: '2026-01-19',
      providerName: 'ELECTRICA FURNIZARE SA',
      invoiceNumber: 'EFITEST1',
      bytes: Buffer.concat([SYNTH_PDF_BYTES, Buffer.from('%p1\n')]),
      portalVerifiedAt: '2026-01-20T09:15:00.000Z'
    });
    const p2 = seedLegacy({
      id: 'tr_leg_2',
      year: '2026',
      church: 'Biserica Apa',
      legacyFileName: 'Dovada_2026-11-30_COMPANIA_DE_APA_NORD_99001122_DR0002.pdf',
      issueDate: '2026-11-30',
      providerName: 'COMPANIA DE APA REGIONALA EXEMPLU SA',
      invoiceNumber: '99001122',
      bytes: Buffer.concat([SYNTH_PDF_BYTES, Buffer.from('%p2\n')]),
      portalVerifiedAt: '2026-12-01T12:00:00.000Z'
    });
    const pMismatch = seedLegacy({
      id: 'tr_leg_bad_sha',
      year: '2026',
      church: 'Biserica Corupta',
      legacyFileName: 'Dovada_2026-03-10_ENGIE_BAD1.pdf',
      issueDate: '2026-03-10',
      providerName: 'ENGIE ROMANIA SA',
      invoiceNumber: 'BAD1',
      bytes: Buffer.concat([SYNTH_PDF_BYTES, Buffer.from('%bad\n')]),
      dbSha: 'f'.repeat(64)
    });
    const pInFlight = seedLegacy({
      id: 'tr_leg_inflight',
      year: '2026',
      church: 'Biserica Zbor',
      legacyFileName: 'Dovada_2026-03-11_ENGIE_FLY1.pdf',
      issueDate: '2026-03-11',
      providerName: 'ENGIE ROMANIA SA',
      invoiceNumber: 'FLY1',
      bytes: Buffer.concat([SYNTH_PDF_BYTES, Buffer.from('%fly\n')]),
      status: 'INITIATING'
    });

    // Outside archiveRoot file must be ignored completely
    const outsideFile = fx.writeTempPdf('outside-legacy.pdf', SYNTH_PDF_BYTES);
    fx.ledger.createTransfer({
      id: 'tr_leg_outside',
      batchId: null,
      portalAccountId: SAMPLE_PORTAL_ACCOUNT.id,
      consumptionId: 'loc_1',
      invoiceId: 'inv_leg_out',
      invoiceNumber: 'OUT-LEG',
      locationName: 'Biserica Afara',
      providerName: 'ENGIE ROMANIA SA',
      issueDate: '2026-02-10',
      amountBani: '100',
      sourceIban: SYNTH_SOURCE_IBAN,
      destinationIban: SYNTH_DEST_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: 'ENGIE/0101/OUT-LEG',
      referenceCompacted: false,
      status: 'COMPLETED',
      archivedPdfPath: outsideFile,
      pdfSha256: shaOf(SYNTH_PDF_BYTES),
      pdfSizeBytes: SYNTH_PDF_BYTES.byteLength,
      portalBlobId: '5501',
      portalVerifiedAt: '2026-02-12T10:00:00.000Z',
      bankConfirmedAt: '2026-02-12'
    });

    const before1 = fx.ledger.getTransfer('tr_leg_1')!;
    const before2 = fx.ledger.getTransfer('tr_leg_2')!;

    const firstRun = fx.service.reorganizeLegacyArchivedProofs();
    expect(firstRun).toEqual({ movedCount: 2, skippedCount: 3 });

    const after1 = fx.ledger.getTransfer('tr_leg_1')!;
    const after2 = fx.ledger.getTransfer('tr_leg_2')!;

    expect(fx.archiveFs.toPortableRelativePath(after1.archivedPdfPath!)).toBe(
      '2026/Biserica Test/01 Ianuarie/Electrica_EFITEST1.pdf'
    );
    expect(fx.archiveFs.toPortableRelativePath(after2.archivedPdfPath!)).toBe(
      '2026/Biserica Apa/11 Noiembrie/Compania_De_Apa_99001122.pdf'
    );

    // Old files deleted & metadata strictly untouched
    expect(existsSync(p1.legacyPath)).toBe(false);
    expect(existsSync(p2.legacyPath)).toBe(false);
    expect(existsSync(after1.archivedPdfPath!)).toBe(true);
    expect(existsSync(after2.archivedPdfPath!)).toBe(true);
    expect(after1.updatedAt).toBe(before1.updatedAt);
    expect(after1.portalVerifiedAt).toBe(before1.portalVerifiedAt);
    expect(after1.pdfSha256).toBe(before1.pdfSha256);
    expect(after1.status).toBe(before1.status);
    expect(after2.updatedAt).toBe(before2.updatedAt);
    expect(after2.portalVerifiedAt).toBe(before2.portalVerifiedAt);
    expect(after2.pdfSha256).toBe(before2.pdfSha256);
    expect(after2.status).toBe(before2.status);

    // Mismatched SHA-256, in-flight, and outside files stay untouched
    expect(existsSync(pMismatch.legacyPath)).toBe(true);
    expect(fx.ledger.getTransfer('tr_leg_bad_sha')?.archivedPdfPath).toBe(pMismatch.legacyPath);
    expect(existsSync(pInFlight.legacyPath)).toBe(true);
    expect(fx.ledger.getTransfer('tr_leg_inflight')?.archivedPdfPath).toBe(pInFlight.legacyPath);
    expect(existsSync(outsideFile)).toBe(true);
    expect(fx.ledger.getTransfer('tr_leg_outside')?.archivedPdfPath).toBe(outsideFile);

    // Audit message is anonymized
    expect(fx.auditLogs).toHaveLength(1);
    expect(fx.auditLogs[0]!.message).toContain('2 fișiere mutate');
    expect(fx.auditLogs[0]!.message).not.toContain('Biserica Test');
    expect(fx.auditLogs[0]!.message).not.toContain('EFITEST1');

    // Second run is a clean idempotent no-op
    const secondRun = fx.service.reorganizeLegacyArchivedProofs();
    expect(secondRun.movedCount).toBe(0);
    expect(secondRun.skippedCount).toBe(5);
    expect(fx.auditLogs).toHaveLength(1);

    fx.ledger.close();
  });
});

describe('7. GeorgeIdHelpDisclosure interactive walkthrough SSR checks', () => {
  it('renders all 4 BCR George steps and synthetic placeholders with zero real PII', () => {
    const html = renderToStaticMarkup(
      React.createElement(GeorgeIdHelpDisclosure, { defaultOpen: true })
    );

    expect(html).toContain('Unde găsesc ID-ul de utilizator George?');
    expect(html).toContain('Profil');
    expect(html).toContain('Autentificare și Semnare');
    expect(html).toContain('ID utilizator și alias');
    expect(html).toContain('Copiază');
    expect(html).toContain('Pas 1/4');
    expect(html).toContain('alias-ul este opțional');
    expect(html).toContain('Acasă');

    // Also verify default SSR step 0 uses strictly synthetic UI with no IBANs or account numbers
    expect(html).toContain('george-phone');
    expect(html).toContain('george-target-ring');
    expect(html).not.toMatch(/\b\d{8}\b/);
    expect(html).not.toMatch(/\bRO\d{2}[A-Z0-9]{10,}\b/);
  });
});

describe('8. PortalLoginHelpDisclosure interactive walkthrough SSR checks', () => {
  it('renders all 3 e-utilitati login steps with synthetic placeholders and zero real emails/IBANs', () => {
    const html = renderToStaticMarkup(
      React.createElement(PortalLoginHelpDisclosure, { defaultOpen: true })
    );

    expect(html).toContain('Cum decurge prima conectare la e-utilități?');
    expect(html).toContain('Success!');
    expect(html).toContain('Păstrează-mă conectat');
    expect(html).toContain('Intră în cont');
    expect(html).toContain('Pas 1/3');
    expect(html).toContain('exemplu@muntenia.ro');
    expect(html).toContain('portal-mini-browser');
    expect(html).not.toMatch(/\bRO\d{2}[A-Z0-9]{10,}\b/);
  });
});

describe('9. FacturiScreen expand/collapse all & OnboardingSheet Step 2 SSR checks', () => {
  it('renders global and per-year expand/collapse controls in FacturiScreen with zero nested buttons', () => {
    const makeSynthInvoice = (
      id: string,
      consumptionId: string,
      locationName: string,
      providerName: string,
      invoiceNumber: string,
      issueDate: string,
      dueDate: string,
      remainingBani: string
    ): InvoiceRecord => ({
      id,
      portalAccountId: 'acc_synth',
      consumptionId,
      invoiceId: id,
      locationName,
      providerName,
      cif: 'RO123456',
      invoiceNumber,
      referintaConferinta: `${providerName}/01/${invoiceNumber}`,
      issueDate,
      dueDate,
      sumaBani: remainingBani,
      paidAmountBani: '0',
      remainingBani,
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
      destinationIban: SYNTH_DEST_IBAN,
      payEnabled: true,
      activeTransferId: null,
      activeTransferStatus: null,
      isHidden: false,
      hiddenReason: null,
      hiddenAt: null,
      updatedAt: '2026-12-28T10:00:00.000Z'
    });

    const sampleInvoices: InvoiceRecord[] = [
      makeSynthInvoice('1001', 'loc_1', 'Biserica Nord', 'ENGIE EXEMPLU SA', 'INV-2026-012', '2026-12-10', '2027-01-10', '15000'),
      makeSynthInvoice('1002', 'loc_1', 'Biserica Nord', 'PPC EXEMPLU SA', 'INV-2026-011', '2026-11-10', '2026-12-10', '9500'),
      makeSynthInvoice('1003', 'loc_2', 'Biserica Sud', 'APA EXEMPLU SA', 'INV-2026-005', '2026-05-10', '2026-06-10', '22000'),
      makeSynthInvoice('999', 'loc_2', 'Biserica Sud', 'ENGIE EXEMPLU SA', 'INV-2025-012', '2025-12-10', '2026-01-10', '12000')
    ];

    const snapshot: DashboardSnapshot = {
      portalAccounts: [
        {
          id: 'acc_synth',
          label: 'District Test',
          email: 'exemplu@muntenia.ro',
          kind: 'church',
          hasStoredPassword: true,
          lastSyncAt: '2026-12-28T10:00:00.000Z',
          lastAnafSyncAt: '2026-12-28T09:00:00.000Z'
        }
      ],
      locations: [],
      invoices: sampleInvoices,
      attentionItems: [],
      totalPayableBani: '58500',
      totalDashboardBalanceBani: '58500',
      allBalancesReconciled: true,
      truncatedLocationIds: [],
      lastAnafSyncAt: '2026-12-28T09:00:00.000Z',
      lastLocalSyncAt: '2026-12-28T10:00:00.000Z',
      needsKeychainReauth: false,
      hasCompletedOnboarding: true
    };

    const html = renderToStaticMarkup(
      React.createElement(FacturiScreen, {
        snapshot,
        invoicesGroupBy: 'months',
        syncing: false,
        syncProgress: null,
        busyTransferId: null,
        isDemoMode: true,
        onSync: async () => {},
        onStartPaySelected: () => {},
        onOpenManualAttach: () => {},
        onOpenPortalAlreadyPaidCashierOnly: () => {},
        onLoadInvoiceLines: async () => [],
        onAutoReconcile: () => {},
        onResumePartial: () => {},
        onManualResolve: async () => {},
        onPickProofFile: async () => null,
        onGoToSettings: () => {},
        onEnterDemoMode: () => {}
      })
    );

    expect(html).toContain('Deschide toate');
    expect(html).toContain('Deschide tot anul');
    expect(html).toContain('year-divider-row');
    expect(html).toContain('year-divider-toggle');
    expect(html).toContain('year-divider-actions');
    expect(html).not.toContain('<button[^>]*year-divider-btn');
    // Guard against nested <button> inside <button>
    expect(html).not.toMatch(/<button\b[^>]*>(?:(?!<\/button>).)*<button\b/s);
  });

  it('renders OnboardingSheet Step 2 with Apple-Settings location cards and clean select controls', () => {
    const locations: ChurchLocation[] = [
      {
        portalAccountId: 'acc_synth',
        consumptionId: 'loc_1',
        name: 'Biserica Nord Exemplu',
        iban: SYNTH_DEST_IBAN,
        payEnabled: true,
        payOpEnabled: true,
        dashboardBalanceBani: '0',
        computedBalanceBani: '0',
        balanceReconciled: true,
        rule: 'BANK_TRANSFER',
        cashierName: 'Fr. Andrei Test',
        cashierPhone: '0740123456',
        formality: 'tu',
        sendReimbursementTemplate: false,
        lastSyncAt: '2026-12-28T10:00:00.000Z'
      },
      {
        portalAccountId: 'acc_synth',
        consumptionId: 'loc_2',
        name: 'Locuință Personală Exemplu',
        iban: null,
        payEnabled: false,
        payOpEnabled: false,
        dashboardBalanceBani: '0',
        computedBalanceBani: '0',
        balanceReconciled: true,
        rule: 'PERSONAL_NO_CASHIER',
        cashierName: '',
        cashierPhone: '',
        formality: 'tu',
        sendReimbursementTemplate: false,
        lastSyncAt: '2026-12-28T10:00:00.000Z'
      }
    ];

    const html = renderToStaticMarkup(
      React.createElement(OnboardingSheet, {
        locations,
        initialStep: 2,
        settings: {
          onboardingCompleted: false,
          whatsappMode: 'safe_clipboard',
          whatsappTosAccepted: false,
          georgeUserIdHint: null,
          hasStoredGeorgeUserId: false,
          browserPathOverride: null,
          theme: 'dark',
          postRestoreSyncRequired: false,
          postRestoreSyncReasonRo: null,
          autoCleanupEnabled: true,
          proofRetentionDays: 30,
          lastProofCleanupAt: null,
          lastProofCleanupDeletedCount: 0,
          proofArchiveDir: '/tmp/synth-archive'
        } as AppSettings,
        syncProgress: null,
        onSavePortalAndSync: async () => {},
        onUpdateLocation: async () => {},
        onSaveBankAndWhatsApp: async () => {},
        onComplete: async () => {},
        onEnterDemoMode: () => {}
      })
    );

    expect(html).toContain('2. Biserici și Casieri');
    expect(html).toContain('onboard-loc-card');
    expect(html).not.toContain('onboard-loc-select');
    expect(html).toContain('onboard-status-pill');
    expect(html).toContain('Cont personal');
    expect(html).toContain('onboard-loc-grid');
    expect(html).toContain('onboard-loc-addressing');
    expect(html).toContain('2 locații');
    expect(html).toContain('Biserica Nord Exemplu');
    expect(html).toContain('Locuință Personală Exemplu');
    expect(html).toContain('Per-tu (Salut!)');
    expect(html).toContain('Politețe (Bună ziua!)');
  });
});
