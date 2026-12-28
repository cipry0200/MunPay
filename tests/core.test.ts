import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  extractDashboardRowAmounts,
  formatRon,
  parseDashboardAmountToBani,
  parseRawDecimalToBani
} from '../src/shared/money';
import {
  isAllowedConferenceIban,
  MUNTENIA_CONFERENCE_BENEFICIARY,
  MUNTENIA_CONFERENCE_IBAN
} from '../src/shared/iban';
import {
  ArchiveFs,
  BackupCrypto,
  LedgerStore,
  SecretVault,
  type SafeStorageBackend
} from '../src/main/storage';
import { LATEST_SCHEMA_VERSION } from '../src/main/storage/ledger-schema';
import {
  classifyAndReconcileInvoices,
  DiagnosticRedactor,
  PaymentOrchestrator,
  PdfVerifier
} from '../src/main/core';
import { applyLocationRuleToInvoice } from '../src/main/ipc/handlers';
import { OpenExternalSchema, SaveGeorgeUserIdSchema } from '../src/shared/ipc-contracts';
import type {
  IBcrGeorgeAdapter,
  IManualAttachAdapter,
  IPortalAdapter,
  ISelectorManifestService,
  IWhatsAppMessenger
} from '../src/main/interfaces';
import type { SelectorManifest } from '../src/shared/selector-schema';
import type { InvoiceRecord } from '../src/shared/types';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'um-core-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function buildExpectedPreviews(orchestrator: PaymentOrchestrator, invoiceRecordIds: string[]) {
  return orchestrator.prepareBatch(invoiceRecordIds).map((p) => ({
    invoiceRecordId: p.invoiceRecordId,
    amountBani: p.amountBani,
    destinationIban: p.destinationIban,
    paymentReference: p.paymentReference,
    beneficiaryName: p.beneficiaryName,
    issueDate: p.issueDate
  }));
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeMockVault(initialReady = true): SafeStorageBackend & { setReady: (r: boolean) => void; setBreakDecrypt: (b: boolean) => void } {
  let ready = initialReady;
  let breakDecrypt = false;
  return {
    setReady: (r) => {
      ready = r;
    },
    setBreakDecrypt: (b) => {
      breakDecrypt = b;
    },
    isReady: () => ready,
    isEncryptionAvailable: () => true,
    encryptString: (plain) => Buffer.from(`ENC:${Buffer.from(plain, 'utf8').toString('base64')}`),
    decryptString: (buf) => {
      if (breakDecrypt) throw new Error('Keychain hash mismatch');
      const s = buf.toString('utf8');
      if (!s.startsWith('ENC:')) throw new Error('Corrupt vault');
      return Buffer.from(s.slice(4), 'base64').toString('utf8');
    }
  };
}

function loadBundledManifest(): SelectorManifest {
  return JSON.parse(
    readFileSync(join(process.cwd(), 'selectors/muntenia-v1.json'), 'utf8')
  ) as SelectorManifest;
}

function makeFakeManifestService(): ISelectorManifestService {
  const manifest = loadBundledManifest();
  return {
    getManifest: () => manifest,
    getSourceInfo: () => ({ version: manifest.manifestVersion, source: 'bundled' }),
    refreshFromRemote: async () => ({ updated: false, version: manifest.manifestVersion }),
    verifyRawManifest: () => manifest
  };
}

// ---------------------------------------------------------------------------
// 1. Raw-JSON bigint bani parsing
// ---------------------------------------------------------------------------

describe('money raw-JSON bigint bani parsing', () => {
  it('parses variable-decimal raw JSON tokens without IEEE-754 float coercion', () => {
    const rawJson =
      '{"recordsTotal":4,"data":[' +
      '{"suma":38.2,"paid_amount":0},' +
      '{"suma":125,"paid_amount":25.5},' +
      '{"suma":-1439.86,"paid_amount":null},' +
      '{"suma":90071992547409.93,"paid_amount":0}' +
      ']}';
    const amounts = extractDashboardRowAmounts(rawJson);
    expect(amounts[0]!.sumaBani).toBe(3820n);
    expect(amounts[1]!.sumaBani).toBe(12500n);
    expect(amounts[1]!.paidAmountBani).toBe(2550n);
    expect(amounts[2]!.sumaBani).toBe(-143986n);
    // Exceeds JS safe integer when converted to bani — impossible with float!
    expect(amounts[3]!.sumaBani).toBe(9007199254740993n);
  });

  it('parses Romanian dashboard balance strings and formats RON', () => {
    expect(parseDashboardAmountToBani('-1 439,86 lei')).toBe(-143986n);
    expect(parseDashboardAmountToBani('1.234,56 RON')).toBe(123456n);
    expect(parseDashboardAmountToBani('0,00 lei')).toBe(0n);
    expect(parseRawDecimalToBani('19.99')).toBe(1999n);
    expect(formatRon(123456n)).toBe('1.234,56 RON');
    expect(formatRon(-143986n)).toBe('-1.439,86 RON');
  });

  it('rejects non-zero sub-ban precision', () => {
    expect(() => parseRawDecimalToBani('10.123')).toThrow();
  });
});

// ---------------------------------------------------------------------------
// 2. All 6 Empirical 309-Invoice Muntenia Anomalies
// ---------------------------------------------------------------------------

describe('classifyAndReconcileInvoices (309-invoice anomalies)', () => {
  it('handles paid==1/status==0, unpaid+blob, partial==2, credit/zero, +X/-X pairs, shared invoice_id, dummy ref & reconciliation', () => {
    const result = classifyAndReconcileInvoices('acct1', [
      {
        consumptionId: '101',
        locationName: 'Biserica Speranța',
        destinationIban: MUNTENIA_CONFERENCE_IBAN,
        payEnabled: true,
        rule: 'BANK_TRANSFER',
        dashboardBalanceTextOrBani: '-250,50 lei', // 100.50 (payable) + 150.00 (unpaid_with_proof) = 250.50 ->Wait let's include exact sum!
        recordsTotal: 7,
        rows: [
          // Anomaly #1: paid == 1 while payment_status == 0
          {
            provider_name: 'ENGIE ROMANIA S.A.',
            invoice_number: 'ENG-SHARED',
            invoice_id: '5001',
            referinta_conferinta: '1234',
            issue_date: '2026-11-10',
            due_date: '2026-11-30',
            suma: 200,
            currencyID: 'RON',
            paid: 1,
            payment_status: 0,
            paid_amount: 0
          },
          // Anomaly #2: paid == 0 WITH documentsBlob_id != null
          {
            provider_name: 'COMPANIA DE APA',
            invoice_number: 'APA-002',
            invoice_id: '5002',
            referinta_conferinta: '1234',
            issue_date: '2026-11-11',
            due_date: null,
            suma: 150,
            currencyID: 'RON',
            paid: 0,
            payment_status: 0,
            documentsBlob_id: 9981
          },
          // Anomaly #3: payment_status == 2 (partial)
          {
            provider_name: 'PPC ENERGIE',
            invoice_number: 'PPC-003',
            invoice_id: '5003',
            referinta_conferinta: '1234',
            issue_date: '2026-11-12',
            due_date: '2026-12-01',
            suma: 100,
            paid_amount: 40,
            currencyID: 'RON',
            paid: 0,
            payment_status: 2
          },
          // Anomaly #4a: zero invoice
          {
            provider_name: 'ENEL',
            invoice_number: 'ENL-000',
            invoice_id: '5004',
            referinta_conferinta: '1234',
            issue_date: '2026-11-12',
            suma: 0,
            currencyID: 'RON',
            paid: 0,
            payment_status: 0
          },
          // Anomaly #4b: offsetting +X / -X pair
          {
            provider_name: 'EON ENERGIE',
            invoice_number: 'EON-POS',
            invoice_id: '5005',
            referinta_conferinta: '1234',
            issue_date: '2026-11-13',
            suma: 75.5,
            currencyID: 'RON',
            paid: 0,
            payment_status: 0
          },
          {
            provider_name: 'EON ENERGIE',
            invoice_number: 'EON-NEG',
            invoice_id: '5006',
            referinta_conferinta: '1234',
            issue_date: '2026-11-14',
            suma: -75.5,
            currencyID: 'RON',
            paid: 0,
            payment_status: 0
          },
          // Normal payable invoice
          {
            provider_name: 'ENGIE ROMANIA S.A.',
            invoice_number: 'ENG-PAY',
            invoice_id: '5007',
            referinta_conferinta: '1234',
            issue_date: '2026-12-01',
            due_date: '2026-12-20',
            suma: 40.5,
            currencyID: 'RON',
            paid: 0,
            payment_status: 0
          }
        ]
      },
      {
        consumptionId: '102',
        locationName: 'Biserica Sola',
        destinationIban: MUNTENIA_CONFERENCE_IBAN,
        payEnabled: true,
        rule: 'BANK_TRANSFER',
        dashboardBalanceTextOrBani: '-100,00 lei',
        recordsTotal: 2,
        rows: [
          // Anomaly #5: shared invoice_id/number across sibling location
          {
            provider_name: 'ENGIE ROMANIA S.A.',
            invoice_number: 'ENG-SHARED',
            invoice_id: '5001',
            referinta_conferinta: 'dummy',
            issue_date: '2026-11-10',
            suma: 100,
            currencyID: 'RON',
            paid: 0,
            payment_status: 0
          }
        ]
      }
    ]);

    const byId = new Map(result.invoices.map((i) => [i.id, i]));
    expect(byId.get('acct1:101:5001')!.isPaid).toBe(true);
    expect(byId.get('acct1:101:5001')!.classification).toBe('PAID');
    expect(byId.get('acct1:101:5001')!.sharedSiblingLocations).toEqual(['102']);

    expect(byId.get('acct1:101:5002')!.classification).toBe('UNPAID_WITH_PROOF');
    expect(byId.get('acct1:101:5002')!.dueDate).toBeNull();
    expect(byId.get('acct1:101:5003')!.classification).toBe('PARTIAL_PAID');
    expect(byId.get('acct1:101:5004')!.classification).toBe('CREDIT_OR_ZERO');
    expect(byId.get('acct1:101:5005')!.classification).toBe('OFFSETTING_PAIR');
    expect(byId.get('acct1:101:5006')!.classification).toBe('OFFSETTING_PAIR');
    expect(byId.get('acct1:101:5007')!.classification).toBe('PAYABLE');

    // Anomaly #6: dummy ref blocked on sibling
    expect(byId.get('acct1:102:5001')!.classification).toBe('BLOCKED_DUMMY_REF');
    expect(byId.get('acct1:102:5001')!.sharedSiblingLocations).toEqual(['101']);

    // Loc 101 unpaid sum: 150 + 60 + 0 + 75.5 - 75.5 + 40.5 = 250.50 -> exact match!
    expect(result.locationSummaries[0]!.balanceReconciled).toBe(true);
    expect(result.locationSummaries[0]!.computedBalanceBani).toBe('25050');
    // Loc 102 truncated (recordsTotal=2, fetched=1) -> NEVER reconciled!
    expect(result.locationSummaries[1]!.truncated).toBe(true);
    expect(result.locationSummaries[1]!.balanceReconciled).toBe(false);
    expect(result.allBalancesReconciled).toBe(false);
    expect(result.totalPayableBani).toBe('4050');
  });
});

// ---------------------------------------------------------------------------
// 3. SQLite WAL + readBigInts + Partial UNIQUE + VACUUM INTO + Backup Merge
// ---------------------------------------------------------------------------

describe('LedgerStore + BackupCrypto + SecretVault + ArchiveFs', () => {
  it('enforces partial UNIQUE allowing retry after non-locking statuses and blocking active duplicates', () => {
    const dir = makeTempDir();
    const store = new LedgerStore({ dbPath: join(dir, 'ledger.sqlite') });
    store.open();

    store.upsertPortalAccount({
      id: 'p1',
      label: 'Cont Biserici',
      email: 'pastor@example.ro',
      kind: 'biserici'
    });

    const baseTransfer = {
      batchId: null,
      portalAccountId: 'p1',
      consumptionId: '101',
      invoiceId: 'inv-1',
      invoiceNumber: 'F-001',
      locationName: 'Biserica Alfa',
      providerName: 'ENGIE',
      issueDate: '2026-12-01',
      amountBani: '9007199254740993',
      sourceIban: 'RO49AAAA1B31007593840000',
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: 'ENGIE/1234/F-001',
      referenceCompacted: false
    };

    // First attempt aborted -> retry allowed
    store.createTransfer({ ...baseTransfer, id: 't1', status: 'ABORTED' });
    // Second attempt expired -> retry allowed
    store.createTransfer({ ...baseTransfer, id: 't2', status: 'EXPIRED_NOT_EXECUTED' });
    // Third attempt active -> MUST preserve exact big integer!
    const t3 = store.createTransfer({ ...baseTransfer, id: 't3', status: 'INITIATING' });
    expect(t3.amountBani).toBe('9007199254740993');

    // Fourth duplicate active -> MUST throw UNIQUE constraint!
    expect(() =>
      store.createTransfer({ ...baseTransfer, id: 't4', status: 'USER_CONFIRMED' })
    ).toThrow(/UNIQUE/);

    // Duplicate bank_order_id -> MUST throw UNIQUE constraint!
    store.transitionTransfer('t3', { status: 'AWAITING_BIOMETRIC_PAY' });
    store.transitionTransfer('t3', { status: 'GEORGE_CONFIRMED', bankOrderId: 'ORD-999' });
    expect(() => {
      const t5 = store.createTransfer({
        ...baseTransfer,
        id: 't5',
        invoiceId: 'inv-2',
        invoiceNumber: 'F-002',
        status: 'AWAITING_BIOMETRIC_PAY'
      });
      store.transitionTransfer(t5.id, { status: 'GEORGE_CONFIRMED', bankOrderId: 'ORD-999' });
    }).toThrow(/UNIQUE/);

    // WAL-safe snapshot via VACUUM INTO
    const snapPath = join(dir, 'snap.sqlite');
    store.createWalSnapshot(snapPath);
    expect(existsSync(snapPath)).toBe(true);
    store.close();
  });

  it('encrypts backup without secrets and performs non-destructive merge preserving COMPLETED and UNKNOWN_PENDING_RECONCILE', () => {
    const dir = makeTempDir();
    const backupsDir = join(dir, 'backups');
    const storeA = new LedgerStore({ dbPath: join(dir, 'a.sqlite'), backupsDir });
    storeA.open();
    storeA.upsertPortalAccount({
      id: 'p1',
      label: 'Biserici',
      email: 'a@b.ro',
      kind: 'biserici'
    });
    storeA.upsertLocationFromSync({
      portalAccountId: 'p1',
      consumptionId: '101',
      name: 'Biserica Alfa',
      iban: MUNTENIA_CONFERENCE_IBAN,
      payEnabled: true,
      payOpEnabled: false,
      dashboardBalanceBani: '-10000',
      computedBalanceBani: '-10000',
      balanceReconciled: true,
      lastSyncAt: '2026-12-01T10:00:00Z'
    });
    storeA.createTransfer({
      id: 't-older',
      batchId: null,
      portalAccountId: 'p1',
      consumptionId: '101',
      invoiceId: 'inv-1',
      invoiceNumber: 'F-001',
      locationName: 'Biserica Alfa',
      providerName: 'ENGIE',
      issueDate: '2026-12-01',
      amountBani: '10000',
      sourceIban: 'RO49AAAA1B31007593840000',
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: 'ENGIE/1234/F-001',
      referenceCompacted: false,
      status: 'INITIATING'
    });

    const crypto = new BackupCrypto(backupsDir);
    const backupFile = join(dir, 'test.muntenia-backup');
    const exp = crypto.exportEncrypted(storeA, 'parola-sigura-123', backupFile);
    expect(exp.exported).toBe(true);

    // Ensure decrypted payload excludes secrets
    const decrypted = crypto.decryptFromFile(backupFile, 'parola-sigura-123');
    const rawStr = JSON.stringify(decrypted);
    expect(rawStr).not.toContain('password');
    expect(rawStr).not.toContain('georgeUserId');
    expect(() => crypto.decryptFromFile(backupFile, 'wrong-passphrase')).toThrow();

    // Merge into storeB where inv-1 is already COMPLETED and inv-2 is UNKNOWN_PENDING_RECONCILE
    const storeB = new LedgerStore({ dbPath: join(dir, 'b.sqlite'), backupsDir });
    storeB.open();
    storeB.upsertPortalAccount({ id: 'p1', label: 'Biserici', email: 'a@b.ro', kind: 'biserici' });
    storeB.createTransfer({
      id: 't-older',
      batchId: null,
      portalAccountId: 'p1',
      consumptionId: '101',
      invoiceId: 'inv-1',
      invoiceNumber: 'F-001',
      locationName: 'Biserica Alfa',
      providerName: 'ENGIE',
      issueDate: '2026-12-01',
      amountBani: '10000',
      sourceIban: 'RO49AAAA1B31007593840000',
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: 'ENGIE/1234/F-001',
      referenceCompacted: false,
      status: 'COMPLETED'
    });

    const summary = crypto.importEncryptedMerge(storeB, 'parola-sigura-123', backupFile);
    expect(summary.imported).toBe(true);
    expect(summary.safetySnapshotPath && existsSync(summary.safetySnapshotPath)).toBe(true);
    expect(summary.transfersProtectedKept).toBe(1);
    expect(storeB.getTransfer('t-older')!.status).toBe('COMPLETED');

    storeA.close();
    storeB.close();
  });

  it('guards SecretVault before app.whenReady() and survives decryptString failure without crash', () => {
    const dir = makeTempDir();
    const backend = makeMockVault(false);
    const vault = new SecretVault(dir, backend);
    expect(() => vault.initAfterAppReady()).toThrow(/whenReady/);

    backend.setReady(true);
    vault.initAfterAppReady();
    vault.setGeorgeUserId('12345678');
    expect(vault.getGeorgeUserId()).toBe('12345678');

    // Encrypted portal cookie persistence & deletion
    const cookieJson = JSON.stringify([{ name: 'stejarultech_session', value: 'tok', domain: 'muntenia.e-utilitati.ro', path: '/' }]);
    vault.setPortalCookies('acct1', cookieJson);
    expect(vault.getPortalCookies('acct1')).toBe(cookieJson);
    const vaultReloaded = new SecretVault(dir, backend);
    vaultReloaded.initAfterAppReady();
    expect(vaultReloaded.getPortalCookies('acct1')).toBe(cookieJson);
    vaultReloaded.deletePortalCookies('acct1');
    expect(vaultReloaded.getPortalCookies('acct1')).toBeNull();

    // Simulate unsigned macOS update changing Keychain hash
    backend.setBreakDecrypt(true);
    const vault2 = new SecretVault(dir, backend);
    vault2.initAfterAppReady();
    expect(vault2.needsReauth()).toBe(true);
    expect(vault2.hasGeorgeUserId()).toBe(false);
  });

  it('protects PARTIAL_FAILED and UNKNOWN_PENDING_RECONCILE staging dirs during TTL cleanup', () => {
    const dir = makeTempDir();
    const archive = new ArchiveFs({
      userDataDir: join(dir, 'userData'),
      documentsDir: join(dir, 'Documents')
    });
    const protectedDir = archive.ensureStagingDir('tr-protected');
    const expiredDir = archive.ensureStagingDir('tr-expired');
    writeFileSync(join(protectedDir, 'proof.pdf'), 'pdf');
    writeFileSync(join(expiredDir, 'proof.pdf'), 'pdf');

    const removed = archive.cleanupExpiredStaging(new Set(['tr-protected']), -1); // -1h forces cutoff in future
    expect(removed).toBe(1);
    expect(existsSync(protectedDir)).toBe(true);
    expect(existsSync(expiredDir)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 4. PdfVerifier (contradictions + raster-only Tranzactie_DR)
// ---------------------------------------------------------------------------

describe('PdfVerifier', () => {
  it('validates matching bank proof and detects wrong-PDF contradictions and raster-only PDFs', async () => {
    const dir = makeTempDir();
    const pdfPath = join(dir, 'proof.pdf');
    writeFileSync(pdfPath, '%PDF-1.4 fake\n%%EOF\n');

    const goodVerifier = new PdfVerifier({
      extractTextFn: async () =>
        `Confirmare plata instant Catre ${MUNTENIA_CONFERENCE_IBAN} De la RO49AAAA1B31007593840000 125,50 RON ENGIE/1234/F-100 ORD-42`
    });
    const ok = await goodVerifier.verifyBankProof(pdfPath, {
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      sourceIban: 'RO49AAAA1B31007593840000',
      amountBani: '12550',
      paymentReference: 'ENGIE/1234/F-100',
      bankOrderId: 'ORD-42'
    });
    expect(ok.valid).toBe(true);

    const wrongInspect = await goodVerifier.inspectManualProof(pdfPath, {
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      amountBani: '99900',
      invoiceNumber: 'F-999'
    });
    expect(wrongInspect.contradictions.length).toBeGreaterThanOrEqual(2);
    expect(wrongInspect.requiresVisualConfirmation).toBe(true);

    const rasterVerifier = new PdfVerifier({ extractTextFn: async () => '   ' });
    const rasterInspect = await rasterVerifier.inspectManualProof(pdfPath, {
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      amountBani: '12550',
      invoiceNumber: 'F-100'
    });
    expect(rasterInspect.hasTextLayer).toBe(false);
    expect(rasterInspect.contradictions).toEqual([]);
    expect(rasterInspect.requiresVisualConfirmation).toBe(true);
  });

  it('verifies official_bcr_server_pdf via header/%%EOF/size/modalDomVerified and rejects truncated, unverified, missing, or non-PDF bytes', () => {
    const dir = makeTempDir();
    const officialPdfPath = join(dir, 'official.pdf');
    writeFileSync(
      officialPdfPath,
      Buffer.concat([Buffer.from('%PDF-1.6\n'), Buffer.alloc(12_000, 0x20), Buffer.from('\n%%EOF\n')])
    );

    const truncatedPdfPath = join(dir, 'truncated.pdf');
    writeFileSync(
      truncatedPdfPath,
      Buffer.concat([Buffer.from('%PDF-1.6\n'), Buffer.alloc(12_000, 0x20)])
    );

    const fakePdfPath = join(dir, 'fake.pdf');
    writeFileSync(
      fakePdfPath,
      Buffer.concat([Buffer.from('<html>'), Buffer.alloc(12_000, 0x20), Buffer.from('\n%%EOF\n')])
    );

    const tinyPdfPath = join(dir, 'tiny.pdf');
    writeFileSync(tinyPdfPath, '%PDF-1.6 small\n%%EOF\n');

    const verifier = new PdfVerifier({ extractTextFn: async () => '' });

    const ok = verifier.verifyOfficialBankPdf(officialPdfPath, { modalDomVerified: true });
    expect(ok.valid).toBe(true);
    expect(ok.hasTextLayer).toBe(false);
    expect(ok.contradictions).toEqual([]);

    const truncated = verifier.verifyOfficialBankPdf(truncatedPdfPath, { modalDomVerified: true });
    expect(truncated.valid).toBe(false);
    expect(truncated.contradictions.some((c) => c.includes('%%EOF'))).toBe(true);

    const missing = verifier.verifyOfficialBankPdf(join(dir, 'does-not-exist.pdf'), {
      modalDomVerified: true
    });
    expect(missing.valid).toBe(false);
    expect(missing.sizeBytes).toBe(0);

    const unverifiedModal = verifier.verifyOfficialBankPdf(officialPdfPath, { modalDomVerified: false });
    expect(unverifiedModal.valid).toBe(false);
    expect(unverifiedModal.contradictions.length).toBeGreaterThan(0);

    const notPdf = verifier.verifyOfficialBankPdf(fakePdfPath, { modalDomVerified: true });
    expect(notPdf.valid).toBe(false);

    const tooSmall = verifier.verifyOfficialBankPdf(tinyPdfPath, { modalDomVerified: true });
    expect(tooSmall.valid).toBe(false);
  });

  it('verifyOfficialBankPdfStrict requires bounded invoiceNumber and blocks bypass of mismatched paymentReference', async () => {
    const dir = makeTempDir();
    const pdfPath = join(dir, 'strict-text.pdf');
    writeFileSync(
      pdfPath,
      Buffer.from(
        '%PDF-1.4\n' +
          '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n' +
          '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n' +
          '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>\nendobj\n' +
          'xref\n0 4\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \n' +
          'trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n183\n%%EOF\n',
        'latin1'
      )
    );

    // Substring "101" appears inside IBAN RO10123... and another payment reference.
    const substringOnlyVerifier = new PdfVerifier({
      extractTextFn: async () =>
        `Confirmare plata ${MUNTENIA_CONFERENCE_IBAN} De la RO1012300000000000000001 Suma -250,00 RON Detalii ENGIE/9999/OTHER-999`
    });

    // 1. Short numeric invoiceNumber "101" must NOT bypass a mismatched paymentReference.
    const bypassAttempt = await substringOnlyVerifier.verifyOfficialBankPdfStrict(pdfPath, {
      modalDomVerified: true,
      expected: {
        destinationIban: MUNTENIA_CONFERENCE_IBAN,
        amountBani: '25000',
        paymentReference: 'ENGIE/1234/101',
        invoiceNumber: '101'
      }
    });
    expect(bypassAttempt.valid).toBe(false);
    expect(bypassAttempt.matchesReference).toBe(false);
    expect(bypassAttempt.matchesInvoiceNumber).toBe(false);

    // 2. Even if invoiceNumber appears bounded standalone, mismatched paymentReference must still fail.
    const standaloneInvMismatchRefVerifier = new PdfVerifier({
      extractTextFn: async () =>
        `Confirmare plata ${MUNTENIA_CONFERENCE_IBAN} Suma -250,00 RON Factura 101 Detalii ENGIE/9999/OTHER-999`
    });
    const refMismatch = await standaloneInvMismatchRefVerifier.verifyOfficialBankPdfStrict(pdfPath, {
      modalDomVerified: true,
      expected: {
        destinationIban: MUNTENIA_CONFERENCE_IBAN,
        amountBani: '25000',
        paymentReference: 'ENGIE/1234/101',
        invoiceNumber: '101'
      }
    });
    expect(refMismatch.valid).toBe(false);
    expect(refMismatch.matchesReference).toBe(false);
    expect(refMismatch.matchesInvoiceNumber).toBe(true);

    // 3. Without paymentReference, substring "101" inside "RO10123..." must FAIL.
    const noRefSubstring = await substringOnlyVerifier.verifyOfficialBankPdfStrict(pdfPath, {
      modalDomVerified: true,
      expected: {
        destinationIban: MUNTENIA_CONFERENCE_IBAN,
        amountBani: '25000',
        invoiceNumber: '101'
      }
    });
    expect(noRefSubstring.valid).toBe(false);
    expect(noRefSubstring.matchesInvoiceNumber).toBe(false);

    // 4. Without paymentReference, bounded invoiceNumber "101" must PASS (with explicit bank status).
    const noRefBounded = new PdfVerifier({
      extractTextFn: async () =>
        `Confirmare plata ${MUNTENIA_CONFERENCE_IBAN} Suma -250,00 RON Factura 101 Tranzactia a fost inregistrata.`
    });
    const noRefOk = await noRefBounded.verifyOfficialBankPdfStrict(pdfPath, {
      modalDomVerified: true,
      expected: {
        destinationIban: MUNTENIA_CONFERENCE_IBAN,
        amountBani: '25000',
        invoiceNumber: '101'
      }
    });
    expect(noRefOk.valid).toBe(true);
    expect(noRefOk.matchesInvoiceNumber).toBe(true);
  });

  it('verifyOfficialBankPdfStrict, verifyBankProof, and inspectManualProof block short/long RESPINS, contradicting DR, blank PDFs, and accept valid raster & non-DR BCR refs', async () => {
    const dir = makeTempDir();

    const makeRasterPdf = (minBytes = 12_000): Buffer => {
      const w = 300;
      const h = 200;
      const rowBytes = Math.ceil(w / 8);
      const imgBytes = Buffer.alloc(rowBytes * h, 0xff);
      // Paint deterministic dark receipt bars (~5% pixels at 0x00 on 0xFF background)
      for (let y = 20; y < 30; y++) {
        for (let x = 0; x < rowBytes; x++) imgBytes[y * rowBytes + x] = 0x00;
      }
      const pad = ' '.repeat(Math.max(0, minBytes - imgBytes.length));
      const content = `q 300 0 0 200 0 0 cm /Im1 Do Q\n${pad}`;
      const objs: Buffer[] = [
        Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'ascii'),
        Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'ascii'),
        Buffer.from(
          '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /XObject << /Im1 5 0 R >> >> /Contents 4 0 R >>',
          'ascii'
        ),
        Buffer.from(`<< /Length ${content.length} >>\nstream\n${content}endstream`, 'ascii'),
        Buffer.concat([
          Buffer.from(
            `<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceGray /BitsPerComponent 1 /Length ${imgBytes.length} >>\nstream\n`,
            'ascii'
          ),
          imgBytes,
          Buffer.from('\nendstream', 'ascii')
        ])
      ];
      const parts: Buffer[] = [Buffer.from('%PDF-1.6\n', 'ascii')];
      const offsets: number[] = [];
      let pos = parts[0]!.length;
      for (let i = 0; i < objs.length; i++) {
        offsets.push(pos);
        const chunk = Buffer.concat([
          Buffer.from(`${i + 1} 0 obj\n`, 'ascii'),
          objs[i]!,
          Buffer.from('\nendobj\n', 'ascii')
        ]);
        parts.push(chunk);
        pos += chunk.length;
      }
      const xrefPos = pos;
      let trailer = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
      for (const off of offsets) trailer += `${String(off).padStart(10, '0')} 00000 n \n`;
      trailer += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
      parts.push(Buffer.from(trailer, 'ascii'));
      return Buffer.concat(parts);
    };

    const makeBlankRectPdf = (padBytes = 12_000): Buffer => {
      const stream = `q 0 0 100 100 re f Q\n${' '.repeat(padBytes)}`;
      const objs = [
        '<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R >>',
        `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`
      ];
      let doc = '%PDF-1.6\n';
      const offsets: number[] = [];
      for (let i = 0; i < objs.length; i++) {
        offsets.push(doc.length);
        doc += `${i + 1} 0 obj\n${objs[i]}\nendobj\n`;
      }
      const xrefPos = doc.length;
      doc += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
      for (const off of offsets) doc += `${String(off).padStart(10, '0')} 00000 n \n`;
      doc += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
      return Buffer.from(doc, 'ascii');
    };

    const rasterPath = join(dir, 'real-raster.pdf');
    writeFileSync(rasterPath, makeRasterPdf(12_000));
    const blankPath = join(dir, 'blank-rect.pdf');
    writeFileSync(blankPath, makeBlankRectPdf(12_000));

    const expected = {
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      sourceIban: 'RO49AAAA1B31007593840000',
      amountBani: '25000',
      paymentReference: 'ENGIE/1234/F-200',
      invoiceNumber: 'F-200',
      bankOrderId: 'DR00000000000100'
    };

    // 1. Short "RESPINS" (>10KB) rejected
    const shortRejected = new PdfVerifier({ extractTextFn: async () => 'RESPINS' });
    const resShort = await shortRejected.verifyOfficialBankPdfStrict(rasterPath, {
      modalDomVerified: true,
      expected
    });
    expect(resShort.valid).toBe(false);
    expect(resShort.contradictions.some((c) => /respins/i.test(c))).toBe(true);

    // 2. Long text + valid fields + "RESPINS" rejected
    const longRejected = new PdfVerifier({
      extractTextFn: async () =>
        `Confirmare ${MUNTENIA_CONFERENCE_IBAN} De la RO49AAAA1B31007593840000 Suma -250,00 RON ENGIE/1234/F-200 Status: RESPINS`
    });
    const resLongRej = await longRejected.verifyOfficialBankPdfStrict(rasterPath, {
      modalDomVerified: true,
      expected
    });
    expect(resLongRej.valid).toBe(false);

    // 3. Long text + valid fields + different DR... rejected
    const wrongDr = new PdfVerifier({
      extractTextFn: async () =>
        `Confirmare ${MUNTENIA_CONFERENCE_IBAN} De la RO49AAAA1B31007593840000 Suma -250,00 RON ENGIE/1234/F-200 Ordin DR99999999999999`
    });
    const resWrongDr = await wrongDr.verifyOfficialBankPdfStrict(rasterPath, {
      modalDomVerified: true,
      expected
    });
    expect(resWrongDr.valid).toBe(false);
    expect(resWrongDr.matchesOrderId).toBe(false);

    // 4. Long text + valid fields + BCR non-DR printed reference accepted (matchesOrderId: null),
    // and ordinary Romanian words starting with "Dr" must NOT be flagged as contradicting DR IDs.
    const nonDrRef = new PdfVerifier({
      extractTextFn: async () =>
        `Confirmare De la RO49AAAA1B31007593840000 Catre ${MUNTENIA_CONFERENCE_IBAN} Suma -250,00 RON ENGIE/1234/F-200 Ref 260101S000000001 Biserica Dragomiresti Toate drepturile rezervate. Tranzactia a fost inregistrata.`
    });
    const resNonDr = await nonDrRef.verifyOfficialBankPdfStrict(rasterPath, {
      modalDomVerified: true,
      expected
    });
    expect(resNonDr.valid).toBe(true);
    expect(resNonDr.matchesOrderId).toBeNull();

    // 4b. Underscore-prefixed filename token (e.g. Tranzactie_DRSYNTH9999.pdf) MUST be caught as contradicting DRSYNTH0001.
    const underscoreWrongDr = new PdfVerifier({
      extractTextFn: async () =>
        `Confirmare ${MUNTENIA_CONFERENCE_IBAN} De la RO49AAAA1B31007593840000 Suma -250,00 RON ENGIE/1234/F-200 Tranzactie_DRSYNTH9999.pdf`
    });
    const resUnderscoreDr = await underscoreWrongDr.verifyOfficialBankPdfStrict(rasterPath, {
      modalDomVerified: true,
      expected: { ...expected, bankOrderId: 'DRSYNTH0001' }
    });
    expect(resUnderscoreDr.valid).toBe(false);
    expect(resUnderscoreDr.matchesOrderId).toBe(false);

    // 6. Dark-bar-only non-text raster PDF MUST be rejected (pixel contrast alone NEVER proves identity!).
    const emptyText = new PdfVerifier({ extractTextFn: async () => '' });
    const resBlank = await emptyText.verifyOfficialBankPdfStrict(blankPath, {
      modalDomVerified: true,
      expected
    });
    expect(resBlank.valid).toBe(false);
    expect(resBlank.contradictions.some((c) => /imaginea oficială/i.test(c))).toBe(true);

    const resRasterNoOcr = await new PdfVerifier({ extractTextFn: async () => '', ocrEngine: null }).verifyOfficialBankPdfStrict(rasterPath, {
      modalDomVerified: true,
      expected
    });
    expect(resRasterNoOcr.valid).toBe(false);
    expect(resRasterNoOcr.reasonCode).toBe('PDF_OCR_UNAVAILABLE');
    expect(resRasterNoOcr.matchesDestinationIban).toBeNull();
    expect(resRasterNoOcr.matchesSourceIban).toBeNull();
    expect(resRasterNoOcr.matchesAmount).toBeNull();
    expect(resRasterNoOcr.matchesReference).toBeNull();
    expect(resRasterNoOcr.matchesInvoiceNumber).toBeNull();
    expect(resRasterNoOcr.matchesOrderId).toBeNull();

    // 6b. Readable raster PDF verified via local OCR succeeds with honest null DR ID.
    const resRasterOcr = await new PdfVerifier({
      extractTextFn: async () => '',
      ocrEngine: {
        isAvailable: () => true,
        recognizePng: async () => ({
          ok: true,
          text: `Titular: ION TEST\nCod IBAN RO49AAAA1B31007593840000\nPartener: ${MUNTENIA_CONFERENCE_BENEFICIARY}\nCod IBAN ${MUNTENIA_CONFERENCE_IBAN}\nSuma -250,00 RON\nDetaliile platii: ENGIE/1234/F-200\nTranzactia a fost inregistrata.`,
          confidence: 94,
          durationMs: 5,
          imageWidth: 300,
          imageHeight: 200,
          lang: 'ron+eng'
        })
      }
    }).verifyOfficialBankPdfStrict(rasterPath, {
      modalDomVerified: true,
      expected
    });
    expect(resRasterOcr.valid).toBe(true);
    expect(resRasterOcr.hasTextLayer).toBe(false);
    expect(resRasterOcr.verificationSource).toBe('local_ocr');
    expect(resRasterOcr.matchesDestinationIban).toBe(true);
    expect(resRasterOcr.matchesSourceIban).toBe(true);
    expect(resRasterOcr.matchesAmount).toBe(true);
    expect(resRasterOcr.matchesReference).toBe(true);
    expect(resRasterOcr.matchesInvoiceNumber).toBe(true);
    expect(resRasterOcr.matchesOrderId).toBeNull();

    // 7. verifyBankProof and inspectManualProof reject "RESPINS" and contradicting DR...
    const bpShort = await shortRejected.verifyBankProof(rasterPath, expected);
    expect(bpShort.valid).toBe(false);
    expect(bpShort.contradictions.some((c) => /respins/i.test(c))).toBe(true);

    const bpWrongDr = await wrongDr.verifyBankProof(rasterPath, expected);
    expect(bpWrongDr.valid).toBe(false);
    expect(bpWrongDr.matchesOrderId).toBe(false);

    const manualShort = await shortRejected.inspectManualProof(rasterPath, expected);
    expect(manualShort.contradictions.some((c) => /respins/i.test(c))).toBe(true);
    expect(manualShort.requiresVisualConfirmation).toBe(true);

    const manualWrongDr = await wrongDr.inspectManualProof(rasterPath, expected);
    expect(manualWrongDr.contradictions.some((c) => /ordinului bancar \(DR\)/i.test(c))).toBe(true);
    expect(manualWrongDr.requiresVisualConfirmation).toBe(true);
  });

  it('rejects solid blank-white image PDFs, swapped IBAN roles, old Data decontarii (colon/space/newline), and mixed DR IDs', async () => {
    const dir = makeTempDir();
    const makeWhiteRasterPdf = (minBytes = 12_000): Buffer => {
      const w = 300;
      const h = 200;
      const imgBytes = Buffer.alloc(Math.ceil(w / 8) * h, 0xff); // solid white 255
      const pad = ' '.repeat(Math.max(0, minBytes - imgBytes.length));
      const content = `q 300 0 0 200 0 0 cm /Im1 Do Q\n${pad}`;
      const objs: Buffer[] = [
        Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'ascii'),
        Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'ascii'),
        Buffer.from(
          '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /XObject << /Im1 5 0 R >> >> /Contents 4 0 R >>',
          'ascii'
        ),
        Buffer.from(`<< /Length ${content.length} >>\nstream\n${content}endstream`, 'ascii'),
        Buffer.concat([
          Buffer.from(
            `<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceGray /BitsPerComponent 1 /Length ${imgBytes.length} >>\nstream\n`,
            'ascii'
          ),
          imgBytes,
          Buffer.from('\nendstream', 'ascii')
        ])
      ];
      const parts: Buffer[] = [Buffer.from('%PDF-1.6\n', 'ascii')];
      const offsets: number[] = [];
      let pos = parts[0]!.length;
      for (let i = 0; i < objs.length; i++) {
        offsets.push(pos);
        const chunk = Buffer.concat([
          Buffer.from(`${i + 1} 0 obj\n`, 'ascii'),
          objs[i]!,
          Buffer.from('\nendobj\n', 'ascii')
        ]);
        parts.push(chunk);
        pos += chunk.length;
      }
      const xrefPos = pos;
      let trailer = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
      for (const off of offsets) trailer += `${String(off).padStart(10, '0')} 00000 n \n`;
      trailer += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
      parts.push(Buffer.from(trailer, 'ascii'));
      return Buffer.concat(parts);
    };

    const whitePath = join(dir, 'blank-white.pdf');
    writeFileSync(whitePath, makeWhiteRasterPdf(12_000));

    const expected = {
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      sourceIban: 'RO49AAAA1B31007593840000',
      amountBani: '25000',
      paymentReference: 'ENGIE/1234/F-200',
      invoiceNumber: 'F-200',
      bankOrderId: 'DRSYNTH0001',
      submittedAt: '2026-12-26T10:00:00Z',
      now: new Date('2026-12-26T10:05:00Z')
    };

    // 1. Blank white 300x200 image rejected (must NOT fall back to raw /Subtype /Image dict check).
    const emptyText = new PdfVerifier({ extractTextFn: async () => '' });
    const whiteRes = await emptyText.verifyOfficialBankPdfStrict(whitePath, {
      modalDomVerified: true,
      expected
    });
    expect(whiteRes.valid).toBe(false);

    // 2. Swapped IBAN roles rejected in both verifyOfficialBankPdfStrict and verifyBankProof.
    const swappedVerifier = new PdfVerifier({
      extractTextFn: async () =>
        `Titular: ${MUNTENIA_CONFERENCE_IBAN} Partener: RO49AAAA1B31007593840000 Suma -250,00 RON ENGIE/1234/F-200 Data decontarii 26.12.2026 Ordin DRSYNTH0001`
    });
    const swappedStrict = await swappedVerifier.verifyOfficialBankPdfStrict(whitePath, {
      modalDomVerified: true,
      expected
    });
    expect(swappedStrict.valid).toBe(false);
    expect(swappedStrict.contradictions.some((c) => /inversate/i.test(c))).toBe(true);

    const swappedBp = await swappedVerifier.verifyBankProof(whitePath, expected);
    expect(swappedBp.valid).toBe(false);
    expect(swappedBp.contradictions.some((c) => /inversate/i.test(c))).toBe(true);

    // 3. Old Data decontarii rejected across ': ', ' ', and '\n' separators.
    for (const sep of [': ', ' ', '\n']) {
      const oldDateVerifier = new PdfVerifier({
        extractTextFn: async () =>
          `Tiparit la 26.12.2026\nDe la RO49AAAA1B31007593840000 Catre ${MUNTENIA_CONFERENCE_IBAN} Suma -250,00 RON ENGIE/1234/F-200 Data decontarii${sep}01.01.2020 Ordin DRSYNTH0001`
      });
      const oldStrict = await oldDateVerifier.verifyOfficialBankPdfStrict(whitePath, {
        modalDomVerified: true,
        expected
      });
      expect(oldStrict.valid).toBe(false);
      expect(oldStrict.contradictions.some((c) => /data operațiunii/i.test(c))).toBe(true);

      const oldBp = await oldDateVerifier.verifyBankProof(whitePath, expected);
      expect(oldBp.valid).toBe(false);
      expect(oldBp.contradictions.some((c) => /data operațiunii/i.test(c))).toBe(true);

      const oldManual = await oldDateVerifier.inspectManualProof(whitePath, expected);
      expect(oldManual.contradictions.some((c) => /data operațiunii/i.test(c))).toBe(true);
    }

    // 4. Mixed DR IDs (contains expected + another DR) rejected in both strict and verifyBankProof.
    const mixedDrVerifier = new PdfVerifier({
      extractTextFn: async () =>
        `De la RO49AAAA1B31007593840000 Catre ${MUNTENIA_CONFERENCE_IBAN} Suma -250,00 RON ENGIE/1234/F-200 Data decontarii 26.12.2026 Ordin DRSYNTH0001 Ref DRSYNTH9999`
    });
    const mixedStrict = await mixedDrVerifier.verifyOfficialBankPdfStrict(whitePath, {
      modalDomVerified: true,
      expected
    });
    expect(mixedStrict.valid).toBe(false);
    expect(mixedStrict.matchesOrderId).toBe(false);

    const mixedBp = await mixedDrVerifier.verifyBankProof(whitePath, expected);
    expect(mixedBp.valid).toBe(false);
    expect(mixedBp.matchesOrderId).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 5. PaymentOrchestrator Safety Walls, Stop-After-Current & Read-Only Resume
// ---------------------------------------------------------------------------

describe('PaymentOrchestrator safety walls & batch runner', () => {
  function setupHarness() {
    const dir = makeTempDir();
    const ledger = new LedgerStore({ dbPath: join(dir, 'ledger.sqlite') });
    ledger.open();
    const vaultBackend = makeMockVault(true);
    const vault = new SecretVault(dir, vaultBackend);
    vault.initAfterAppReady();
    vault.setGeorgeUserId('99887766');
    vault.setPortalPassword('acct1', 'super-secret-pass');

    ledger.upsertPortalAccount({ id: 'acct1', label: 'Biserici', email: 'p@b.ro', kind: 'biserici' });
    ledger.updateSettings({
      defaultSourceIban: 'RO49AAAA1B31007593840000',
      amountWarningBani: '50000',
      amountHardBlockBani: '1500000'
    });

    ledger.upsertLocationFromSync({
      portalAccountId: 'acct1',
      consumptionId: '1',
      name: 'Biserica Normală',
      iban: MUNTENIA_CONFERENCE_IBAN,
      payEnabled: true,
      payOpEnabled: false,
      dashboardBalanceBani: '-20000',
      computedBalanceBani: '-20000',
      balanceReconciled: true,
      lastSyncAt: '2026-12-01T10:00:00Z',
      rule: 'BANK_TRANSFER'
    });
    ledger.updateLocationConfig('acct1', '1', {
      rule: 'BANK_TRANSFER',
      cashierName: 'Ion Casier',
      cashierPhoneE164: '+40740111222',
      formality: 'tu',
      sendReimbursementTemplate: false
    });

    ledger.upsertLocationFromSync({
      portalAccountId: 'acct1',
      consumptionId: '2',
      name: 'Biserica Fond Extern',
      iban: MUNTENIA_CONFERENCE_IBAN,
      payEnabled: true,
      payOpEnabled: false,
      dashboardBalanceBani: '-10000',
      computedBalanceBani: '-10000',
      balanceReconciled: true,
      lastSyncAt: '2026-12-01T10:00:00Z',
      rule: 'SKIP_EXTERNAL_FUND'
    });

    ledger.upsertLocationFromSync({
      portalAccountId: 'acct1',
      consumptionId: '3',
      name: 'Locuință Personală',
      iban: MUNTENIA_CONFERENCE_IBAN,
      payEnabled: true,
      payOpEnabled: false,
      dashboardBalanceBani: '-10000',
      computedBalanceBani: '-10000',
      balanceReconciled: true,
      lastSyncAt: '2026-12-01T10:00:00Z',
      rule: 'PERSONAL_NO_CASHIER'
    });

    const mkInv = (over: Partial<InvoiceRecord> & Pick<InvoiceRecord, 'consumptionId' | 'invoiceId' | 'invoiceNumber'>): InvoiceRecord => ({
      id: `acct1:${over.consumptionId}:${over.invoiceId}`,
      portalAccountId: 'acct1',
      locationName: 'Biserica Normală',
      providerName: 'ENGIE ROMANIA S.A.',
      cif: 'RO123',
      referintaConferinta: '1234',
      issueDate: '2026-12-01',
      dueDate: '2026-12-20',
      sumaBani: '10000',
      paidAmountBani: '0',
      remainingBani: '10000',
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
      updatedAt: '2026-12-01T10:00:00Z',
      ...over
    });

    ledger.replaceInvoicesForAccount('acct1', [
      mkInv({ consumptionId: '1', invoiceId: '10', invoiceNumber: 'F-010', sumaBani: '10000', remainingBani: '10000' }),
      mkInv({ consumptionId: '1', invoiceId: '11', invoiceNumber: 'F-011', sumaBani: '10000', remainingBani: '10000' }),
      mkInv({ consumptionId: '1', invoiceId: '12', invoiceNumber: 'F-012', sumaBani: '2000000', remainingBani: '2000000' }),
      mkInv({ consumptionId: '1', invoiceId: '13', invoiceNumber: 'F-013', destinationIban: 'RO49AAAA1B31007593840000' }),
      mkInv({ consumptionId: '2', invoiceId: '20', invoiceNumber: 'F-020', locationName: 'Biserica Fond Extern' }),
      mkInv({ consumptionId: '3', invoiceId: '30', invoiceNumber: 'F-030', locationName: 'Locuință Personală' })
    ]);

    const archiveFs = new ArchiveFs({ userDataDir: join(dir, 'userData'), documentsDir: join(dir, 'Docs') });
    const pdfVerifier = new PdfVerifier({
      extractTextFn: async () =>
        `Confirmare ${MUNTENIA_CONFERENCE_IBAN} RO49AAAA1B31007593840000 100,00 RON ENGIE ROMANIA S.A./1234/F-010 ORD-1 DR000123456 DR-STAGE-1`
    });
    const redactor = new DiagnosticRedactor();

    const executeSingleTransfer = vi.fn<IBcrGeorgeAdapter['executeSingleTransfer']>();
    const closeBankSession = vi.fn(async () => {});
    const georgeAdapter: IBcrGeorgeAdapter = {
      discoverSourceAccounts: async () => [],
      openBankSession: async () => {},
      closeBankSession,
      executeSingleTransfer,
      captureOrderPdf: async ({ stagingPdfPath }) => {
        writeFileSync(stagingPdfPath, '%PDF-1.4 recaptured');
        return { pdfPath: stagingPdfPath, sizeBytes: 19 };
      },
      reconcileOrder: async () => ({ outcome: 'still_unknown', messageRo: 'Încă în așteptare.' })
    };

    const uploadPaymentProof = vi.fn<IPortalAdapter['uploadPaymentProof']>(async () => ({
      verified: true,
      portalBlobId: 'BLOB-77',
      verifiedAt: '2026-12-01T10:05:00Z',
      siblingUpdatedIds: [],
      dashboardDeltaMatched: true
    }));

    const portalAdapter: IPortalAdapter = {
      syncAll: async () => {
        throw new Error('not used');
      },
      getInvoiceLines: async () => [],
      uploadPaymentProof,
      verifyInvoicePaidWithProof: async () => ({
        isPaid: false,
        documentsBlobId: null,
        found: true,
        remainingBani: '10000',
        destinationIban: MUNTENIA_CONFERENCE_IBAN,
        currencyId: 'RON',
        paymentStatus: 0
      })
    };

    const sendProof = vi.fn<IWhatsAppMessenger['sendProof']>(async () => ({
      kind: 'wa_me_opened',
      waMeUrl: 'https://wa.me/40740111222',
      messageText: 'ok'
    }));

    const whatsappMessenger: IWhatsAppMessenger = {
      checkWebSession: async () => ({ mode: 'wa_me_manual', state: 'idle', messageRo: 'ok' }),
      buildWaMeUrl: (phone, msg) => `https://wa.me/${phone.replace('+', '')}?text=${encodeURIComponent(msg)}`,
      sendProof
    };

    const manualAttachAdapter: IManualAttachAdapter = {
      inspectPdfOrImage: async () => ({
        sourcePath: '/tmp/dummy.pdf',
        sizeBytes: 100,
        mimeType: 'application/pdf',
        isImage: false,
        wasDownscaled: false,
        downscaledPath: null,
        hasTextLayer: true,
        extractedTextSample: 'sample',
        matchesAmount: true,
        matchesInvoiceNumber: true,
        matchesIban: true,
        detectedAmountHint: '100,00 RON',
        contradictions: [],
        previewDataUrl: null,
        requiresVisualConfirmation: false
      }),
      copyAndPrepareProof: (_inv, filePath) => {
        const res = archiveFs.archiveProofPdf({
          sourceFilePath: filePath,
          issueDate: '2026-12-01',
          locationName: 'Locuință Personală',
          providerName: 'ENGIE',
          invoiceNumber: 'F-030'
        });
        return { ...res, wasDownscaled: false };
      }
    };

    const orchestrator = new PaymentOrchestrator({
      ledger,
      vault,
      archiveFs,
      pdfVerifier,
      portalAdapter,
      georgeAdapter,
      manualAttachAdapter,
      whatsappMessenger,
      selectorManifest: makeFakeManifestService(),
      redactor
    });

    return {
      dir,
      ledger,
      orchestrator,
      executeSingleTransfer,
      closeBankSession,
      uploadPaymentProof,
      sendProof
    };
  }

  it('hard-blocks SKIP_EXTERNAL_FUND, bad IBAN allowlist, and >15.000 RON ceiling', () => {
    const h = setupHarness();
    expect(isAllowedConferenceIban('RO49AAAA1B31007593840000')).toBe(false);

    const [pFund, pCeiling, pBadIban, pPersonal] = h.orchestrator.prepareBatch([
      'acct1:2:20',
      'acct1:1:12',
      'acct1:1:13',
      'acct1:3:30'
    ]);
    expect(pFund!.hardBlocks.some((b) => b.includes('Plătit din alt fond'))).toBe(true);
    expect(pCeiling!.exceedsHardBlockCeiling).toBe(true);
    expect(pCeiling!.hardBlocks.some((b) => b.includes('plafonul maxim'))).toBe(true);
    expect(pBadIban!.hardBlocks.some((b) => b.includes('IBAN'))).toBe(true);
    expect(pPersonal!.whatsappBlockedReason).toContain('personală');
    expect(pPersonal!.cashierPhoneE164).toBe('');
    h.ledger.close();
  });

  it('enforces stop-after-current and never sends WhatsApp for PERSONAL_NO_CASHIER in Manual-Attach', async () => {
    const h = setupHarness();
    const todayRo = (() => {
      const [y, m, d] = new Date().toISOString().slice(0, 10).split('-');
      return `${d}.${m}.${y}`;
    })();
    (h.orchestrator as unknown as { deps: { pdfVerifier: PdfVerifier } }).deps.pdfVerifier =
      new PdfVerifier({
        extractTextFn: async () =>
          `Titular: ION TEST\nCod IBAN RO49AAAA1B31007593840000\nPartener: ${MUNTENIA_CONFERENCE_BENEFICIARY}\nCod IBAN ${MUNTENIA_CONFERENCE_IBAN}\n-100,00 RON\nENGIE ROMANIA S.A./1234/F-010\nORD-1\nData decontarii: ${todayRo}\nTranzactia a fost inregistrata.`
      });

    h.executeSingleTransfer.mockImplementationOnce(async ({ stagingPdfPath }) => {
      writeFileSync(stagingPdfPath, '%PDF-1.4 proof\n%%EOF\n');
      h.orchestrator.requestStopAfterCurrent();
      return {
        kind: 'confirmed',
        bankOrderId: 'ORD-1',
        balanceBeforeBani: '50000',
        balanceAfterBani: '40000',
        preSubmitOrderIds: [],
        pdfCapturedPath: stagingPdfPath
      };
    });

    const batch = await h.orchestrator.startBatch({
      invoiceRecordIds: ['acct1:1:10', 'acct1:1:11'],
      sourceIban: 'RO49AAAA1B31007593840000',
      confirmedWarnings: true,
      expectedPreviews: buildExpectedPreviews(h.orchestrator, ['acct1:1:10', 'acct1:1:11'])
    });

    expect(h.executeSingleTransfer).toHaveBeenCalledTimes(1);
    expect(h.closeBankSession).toHaveBeenCalledTimes(1);
    expect(h.uploadPaymentProof).toHaveBeenCalledTimes(1);
    expect(batch.items[0]!.status).toBe('PORTAL_UPLOADED');
    expect(batch.items[1]!.step).toBe('stopped');

    // Manual-attach on PERSONAL_NO_CASHIER must complete WITHOUT calling WhatsApp
    const dummyPdf = join(h.dir, 'personal.pdf');
    writeFileSync(dummyPdf, '%PDF-1.4 personal');
    h.sendProof.mockClear();
    const manualRes = await h.orchestrator.commitManualAttach({
      invoiceRecordId: 'acct1:3:30',
      filePath: dummyPdf,
      visualConfirmed: true,
      contradictionOverrideConfirmed: true
    });
    expect(manualRes.transfer.status).toBe('COMPLETED');
    expect(manualRes.whatsappMode).toBe('skipped_personal');
    expect(h.sendProof).not.toHaveBeenCalled();

    h.ledger.close();
  });

  it('performs read-only retryPortalUpload without ever reopening executeSingleTransfer', async () => {
    const h = setupHarness();
    const t = h.ledger.createTransfer({
      id: 'tr-partial-portal',
      batchId: null,
      portalAccountId: 'acct1',
      consumptionId: '1',
      invoiceId: '11',
      invoiceNumber: 'F-011',
      locationName: 'Biserica Normală',
      providerName: 'ENGIE',
      issueDate: '2026-12-01',
      amountBani: '10000',
      sourceIban: 'RO49AAAA1B31007593840000',
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: 'ENGIE/1234/F-011',
      referenceCompacted: false,
      status: 'PARTIAL_FAILED_PORTAL',
      archivedPdfPath: join(h.dir, 'saved.pdf')
    });
    writeFileSync(t.archivedPdfPath!, '%PDF-1.4 saved\n%%EOF\n');
    (h.orchestrator as unknown as { deps: { pdfVerifier: PdfVerifier } }).deps.pdfVerifier =
      new PdfVerifier({
        extractTextFn: async () =>
          `Titular: ION TEST\nCod IBAN RO49AAAA1B31007593840000\nPartener: ${MUNTENIA_CONFERENCE_BENEFICIARY}\nCod IBAN ${MUNTENIA_CONFERENCE_IBAN}\n-100,00 RON\nENGIE/1234/F-011\nTranzactia a fost inregistrata.`
      });

    const resumed = await h.orchestrator.resumeTransfer(t.id);
    expect(resumed.status).toBe('PORTAL_UPLOADED');
    expect(h.executeSingleTransfer).not.toHaveBeenCalled();
    expect(h.uploadPaymentProof).toHaveBeenCalledTimes(1);
    h.ledger.close();
  });

  it('moves unexpected executeSingleTransfer exceptions into UNKNOWN_PENDING_RECONCILE', async () => {
    const h = setupHarness();
    h.executeSingleTransfer.mockRejectedValueOnce(new Error('Target page, context or browser has been closed'));

    const batch = await h.orchestrator.startBatch({
      invoiceRecordIds: ['acct1:1:10', 'acct1:1:11'],
      sourceIban: 'RO49AAAA1B31007593840000',
      confirmedWarnings: true,
      expectedPreviews: buildExpectedPreviews(h.orchestrator, ['acct1:1:10', 'acct1:1:11'])
    });

    expect(batch.phase).toBe('halted');
    expect(batch.items[0]!.status).toBe('UNKNOWN_PENDING_RECONCILE');
    expect(batch.items[1]!.step).toBe('stopped');
    const saved = h.ledger.getTransfer(batch.items[0]!.transferId)!;
    expect(saved.status).toBe('UNKNOWN_PENDING_RECONCILE');
    expect(saved.pushExpiresAt).not.toBeNull();
    expect(h.ledger.listAttentionItems().some((a) => a.transferId === saved.id)).toBe(true);
    h.ledger.close();
  });

  it('recovers stranded INITIATING and AWAITING_BIOMETRIC_PAY transfers via recoverStaleInFlightTransfers()', () => {
    const h = setupHarness();
    h.ledger.createTransfer({
      id: 'tr-stale-init',
      batchId: null,
      portalAccountId: 'acct1',
      consumptionId: '1',
      invoiceId: '10',
      invoiceNumber: 'F-010',
      locationName: 'Biserica Normală',
      providerName: 'ENGIE',
      issueDate: '2026-12-01',
      amountBani: '10000',
      sourceIban: 'RO49AAAA1B31007593840000',
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: 'ENGIE/1234/F-010',
      referenceCompacted: false,
      status: 'INITIATING'
    });
    h.ledger.createTransfer({
      id: 'tr-stale-bio',
      batchId: null,
      portalAccountId: 'acct1',
      consumptionId: '1',
      invoiceId: '11',
      invoiceNumber: 'F-011',
      locationName: 'Biserica Normală',
      providerName: 'ENGIE',
      issueDate: '2026-12-01',
      amountBani: '10000',
      sourceIban: 'RO49AAAA1B31007593840000',
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: 'ENGIE/1234/F-011',
      referenceCompacted: false,
      status: 'AWAITING_BIOMETRIC_PAY'
    });

    const recovered = h.orchestrator.recoverStaleInFlightTransfers();
    expect(recovered).toHaveLength(2);
    for (const r of recovered) {
      expect(r.status).toBe('UNKNOWN_PENDING_RECONCILE');
      expect(r.pushExpiresAt).not.toBeNull();
    }
    expect(h.ledger.listAttentionItems()).toHaveLength(2);
    h.ledger.close();
  });

  it('allows portal_existing transfer with null archivedPdfPath in wa_me_manual mode', async () => {
    const h = setupHarness();
    h.ledger.updateSettings({ whatsappMode: 'wa_me_manual' });
    const t = h.ledger.createTransfer({
      id: 'tr-portal-existing',
      batchId: null,
      portalAccountId: 'acct1',
      consumptionId: '1',
      invoiceId: '10',
      invoiceNumber: 'F-010',
      locationName: 'Biserica Normală',
      providerName: 'ENGIE',
      issueDate: '2026-12-01',
      amountBani: '10000',
      sourceIban: 'RO49AAAA1B31007593840000',
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: 'ENGIE/1234/F-010',
      referenceCompacted: false,
      status: 'PORTAL_UPLOADED',
      proofSource: 'portal_existing',
      archivedPdfPath: null,
      portalBlobId: 'BLOB-99'
    });

    const after = await h.orchestrator.sendWhatsAppForTransfer({ transferId: t.id });
    expect(after.status).toBe('PORTAL_UPLOADED');
    expect(after.whatsappMode).toBe('wa_me_manual');
    expect(h.sendProof).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'wa_me_manual', archivedPdfPath: '' })
    );
    h.ledger.close();
  });

  it('calls discoverSourceAccounts strictly AFTER openBankSession when sourceIban is blank (single George ID login)', async () => {
    const h = setupHarness();
    h.ledger.updateSettings({ defaultSourceIban: '' });
    const callOrder: string[] = [];

    const openSpy = vi.fn(async () => {
      callOrder.push('openBankSession');
    });
    const discoverSpy = vi.fn(async () => {
      callOrder.push('discoverSourceAccounts');
      return [
        {
          iban: 'RO49AAAA1B31007593840000',
          label: 'Cont curent RON',
          currency: 'RON',
          availableBalanceBani: '50000',
          isDefault: false
        }
      ];
    });
    h.executeSingleTransfer.mockImplementationOnce(async ({ stagingPdfPath, sourceIban }) => {
      callOrder.push(`executeSingleTransfer:${sourceIban}`);
      writeFileSync(stagingPdfPath, '%PDF-1.4 proof\n%%EOF\n');
      return {
        kind: 'confirmed',
        bankOrderId: 'ORD-1',
        balanceBeforeBani: '50000',
        balanceAfterBani: '40000',
        preSubmitOrderIds: [],
        pdfCapturedPath: stagingPdfPath
      };
    });

    // Replace adapter methods cleanly for order assertion
    const adapter = (h.orchestrator as unknown as { deps: { georgeAdapter: IBcrGeorgeAdapter } }).deps.georgeAdapter;
    adapter.openBankSession = openSpy;
    adapter.discoverSourceAccounts = discoverSpy;

    await h.orchestrator.startBatch({
      invoiceRecordIds: ['acct1:1:10'],
      sourceIban: '',
      confirmedWarnings: true,
      expectedPreviews: buildExpectedPreviews(h.orchestrator, ['acct1:1:10'])
    });

    expect(callOrder).toEqual([
      'openBankSession',
      'discoverSourceAccounts',
      'executeSingleTransfer:RO49AAAA1B31007593840000'
    ]);
    expect(h.ledger.getSettings().defaultSourceIban).toBe('RO49AAAA1B31007593840000');
    h.ledger.close();
  });

  it('forwards expectedModal in retryPdfCapture for official BCR server PDF recovery', async () => {
    const h = setupHarness();
    const t = h.ledger.createTransfer({
      id: 'tr-retry-official',
      batchId: null,
      portalAccountId: 'acct1',
      consumptionId: '1',
      invoiceId: '10',
      invoiceNumber: 'F-010',
      locationName: 'Biserica Normală',
      providerName: 'ENGIE',
      issueDate: '2026-12-01',
      amountBani: '10000',
      sourceIban: 'RO49AAAA1B31007593840000',
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: 'ENGIE ROMANIA S.A./1234/F-010',
      referenceCompacted: false,
      status: 'PARTIAL_FAILED_PDF'
    });
    h.ledger.transitionTransfer(t.id, { status: 'PARTIAL_FAILED_PDF', bankOrderId: 'DR000123456' });

    const captureSpy = vi.fn<IBcrGeorgeAdapter['captureOrderPdf']>(async ({ stagingPdfPath }) => {
      writeFileSync(
        stagingPdfPath,
        (() => {
          const w = 300;
          const h = 200;
          const rowBytes = Math.ceil(w / 8);
          const imgBytes = Buffer.alloc(rowBytes * h, 0xff);
          for (let y = 20; y < 30; y++) {
            for (let x = 0; x < rowBytes; x++) imgBytes[y * rowBytes + x] = 0x00;
          }
          const content = `q 300 0 0 200 0 0 cm /Im1 Do Q\n${' '.repeat(5_000)}`;
          const objs: Buffer[] = [
            Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'ascii'),
            Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'ascii'),
            Buffer.from(
              '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /XObject << /Im1 5 0 R >> >> /Contents 4 0 R >>',
              'ascii'
            ),
            Buffer.from(`<< /Length ${content.length} >>\nstream\n${content}endstream`, 'ascii'),
            Buffer.concat([
              Buffer.from(
                `<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceGray /BitsPerComponent 1 /Length ${imgBytes.length} >>\nstream\n`,
                'ascii'
              ),
              imgBytes,
              Buffer.from('\nendstream', 'ascii')
            ])
          ];
          const parts: Buffer[] = [Buffer.from('%PDF-1.6\n', 'ascii')];
          const offsets: number[] = [];
          let pos = parts[0]!.length;
          for (let i = 0; i < objs.length; i++) {
            offsets.push(pos);
            const chunk = Buffer.concat([
              Buffer.from(`${i + 1} 0 obj\n`, 'ascii'),
              objs[i]!,
              Buffer.from('\nendobj\n', 'ascii')
            ]);
            parts.push(chunk);
            pos += chunk.length;
          }
          const xrefPos = pos;
          let trailer = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
          for (const off of offsets) trailer += `${String(off).padStart(10, '0')} 00000 n \n`;
          trailer += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
          parts.push(Buffer.from(trailer, 'ascii'));
          return Buffer.concat(parts);
        })()
      );
      return {
        pdfPath: stagingPdfPath,
        sizeBytes: 12_016,
        proofCaptureMethod: 'official_bcr_server_pdf',
        modalDomVerified: true
      };
    });
    const deps = (
      h.orchestrator as unknown as {
        deps: { georgeAdapter: IBcrGeorgeAdapter; pdfVerifier: PdfVerifier };
      }
    ).deps;
    deps.georgeAdapter.captureOrderPdf = captureSpy;
    deps.pdfVerifier = new PdfVerifier({
      extractTextFn: async () =>
        `Titular: ION TEST\nCod IBAN RO49AAAA1B31007593840000\nPartener: ${MUNTENIA_CONFERENCE_BENEFICIARY}\nCod IBAN ${MUNTENIA_CONFERENCE_IBAN}\n-100,00 RON\nENGIE ROMANIA S.A./1234/F-010\nDR000123456\nTranzactia a fost inregistrata.`
    });

    const resumed = await h.orchestrator.retryPdfCapture(t.id);
    expect(captureSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        bankOrderId: 'DR000123456',
        expectedModal: {
          sourceIban: 'RO49AAAA1B31007593840000',
          destinationIban: MUNTENIA_CONFERENCE_IBAN,
          amountBani: '10000',
          paymentReference: 'ENGIE ROMANIA S.A./1234/F-010'
        }
      })
    );
    expect(resumed.status).toBe('PORTAL_UPLOADED');
    h.ledger.close();
  });

  it('verifies and archives PDF strictly BEFORE closeBankSession, persists submittedAt/pushExpiresAt, and halts batch with portal progress on Phase B failure', async () => {
    const h = setupHarness();
    const events: string[] = [];
    const progressMessages: string[] = [];

    const adapter = (
      h.orchestrator as unknown as {
        deps: {
          georgeAdapter: IBcrGeorgeAdapter;
          archiveFs: ArchiveFs;
          pdfVerifier: PdfVerifier;
          onBatchProgress?: (p: import('../src/shared/types').BatchRunProgress) => void;
        };
      }
    ).deps;
    const todayRo = (() => {
      const [y, m, d] = new Date().toISOString().slice(0, 10).split('-');
      return `${d}.${m}.${y}`;
    })();
    adapter.pdfVerifier = new PdfVerifier({
      extractTextFn: async () =>
        `Titular: ION TEST\nCod IBAN RO49AAAA1B31007593840000\nPartener: ${MUNTENIA_CONFERENCE_BENEFICIARY}\nCod IBAN ${MUNTENIA_CONFERENCE_IBAN}\n-100,00 RON\nENGIE ROMANIA S.A./1234/F-010\nDR-STAGE-1\nData decontarii: ${todayRo}\nTranzactia a fost inregistrata.`
    });

    const origArchive = adapter.archiveFs.archiveProofPdf.bind(adapter.archiveFs);
    adapter.archiveFs.archiveProofPdf = (arg) => {
      events.push('archiveProofPdf');
      return origArchive(arg);
    };
    adapter.georgeAdapter.closeBankSession = vi.fn(async () => {
      events.push('closeBankSession');
    });
    adapter.onBatchProgress = (prog) => {
      progressMessages.push(prog.detailRo);
    };

    const appendSpy = vi.spyOn(h.ledger, 'appendAuditEvent');

    h.executeSingleTransfer.mockImplementationOnce(async ({ stagingPdfPath, onStatus }) => {
      onStatus?.('awaiting_biometric', 'Aprobare pe telefon…');
      onStatus?.('capturing_pdf', 'Descărcare PDF…');
      writeFileSync(
        stagingPdfPath,
        (() => {
          const w = 300;
          const h = 200;
          const rowBytes = Math.ceil(w / 8);
          const imgBytes = Buffer.alloc(rowBytes * h, 0xff);
          for (let y = 20; y < 30; y++) {
            for (let x = 0; x < rowBytes; x++) imgBytes[y * rowBytes + x] = 0x00;
          }
          const content = `q 300 0 0 200 0 0 cm /Im1 Do Q\n${' '.repeat(5_000)}`;
          const objs: Buffer[] = [
            Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'ascii'),
            Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'ascii'),
            Buffer.from(
              '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /XObject << /Im1 5 0 R >> >> /Contents 4 0 R >>',
              'ascii'
            ),
            Buffer.from(`<< /Length ${content.length} >>\nstream\n${content}endstream`, 'ascii'),
            Buffer.concat([
              Buffer.from(
                `<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceGray /BitsPerComponent 1 /Length ${imgBytes.length} >>\nstream\n`,
                'ascii'
              ),
              imgBytes,
              Buffer.from('\nendstream', 'ascii')
            ])
          ];
          const parts: Buffer[] = [Buffer.from('%PDF-1.6\n', 'ascii')];
          const offsets: number[] = [];
          let pos = parts[0]!.length;
          for (let i = 0; i < objs.length; i++) {
            offsets.push(pos);
            const chunk = Buffer.concat([
              Buffer.from(`${i + 1} 0 obj\n`, 'ascii'),
              objs[i]!,
              Buffer.from('\nendobj\n', 'ascii')
            ]);
            parts.push(chunk);
            pos += chunk.length;
          }
          const xrefPos = pos;
          let trailer = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
          for (const off of offsets) trailer += `${String(off).padStart(10, '0')} 00000 n \n`;
          trailer += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
          parts.push(Buffer.from(trailer, 'ascii'));
          return Buffer.concat(parts);
        })()
      );
      events.push('executeSingleTransfer:done');
      return {
        kind: 'confirmed',
        bankOrderId: 'DR-STAGE-1',
        balanceBeforeBani: '50000',
        balanceAfterBani: '40000',
        preSubmitOrderIds: [],
        pdfCapturedPath: stagingPdfPath,
        proofCaptureMethod: 'official_bcr_server_pdf',
        modalDomVerified: true,
        submittedAt: '2026-12-24T22:41:40.000Z',
        pushExpiresAt: '2026-12-24T22:46:40.000Z'
      };
    });

    h.uploadPaymentProof.mockImplementationOnce(async ({ onProgress }) => {
      events.push('uploadPaymentProof');
      onProgress?.({
        portalAccountId: 'acct1',
        stage: 'loading_table',
        messageRo: 'Se așteaptă încărcarea tabelului de facturi…'
      });
      const portalErr = Object.assign(
        new Error('Factura nu a fost găsită pe pagina lunii de emitere.'),
        { technical: 'ROW_NOT_FOUND consumption=1 month=2026-12' }
      );
      throw portalErr;
    });

    const batch = await h.orchestrator.startBatch({
      invoiceRecordIds: ['acct1:1:10'],
      sourceIban: 'RO49AAAA1B31007593840000',
      confirmedWarnings: true,
      expectedPreviews: buildExpectedPreviews(h.orchestrator, ['acct1:1:10'])
    });

    // Strict event order: execute -> archive (after PDF verify) -> closeBankSession -> portal upload
    expect(events).toEqual([
      'executeSingleTransfer:done',
      'archiveProofPdf',
      'closeBankSession',
      'uploadPaymentProof'
    ]);
    // Phase B failure MUST halt the batch (never report phase === 'completed'!)
    expect(batch.phase).toBe('halted');
    expect(batch.items[0]!.status).toBe('PARTIAL_FAILED_PORTAL');
    expect(batch.items[0]!.step).toBe('needs_attention');
    expect(batch.items[0]!.errorCode).toBe('PORTAL_UPLOAD_ERROR');
    expect(progressMessages).toContain('Se așteaptă încărcarea tabelului de facturi…');

    const saved = h.ledger.getTransfer(batch.items[0]!.transferId)!;
    expect(saved.submittedAt).toBe('2026-12-24T22:41:40.000Z');
    expect(saved.pushExpiresAt).toBe('2026-12-24T22:46:40.000Z');
    expect(saved.lastErrorTechnical).toContain('ROW_NOT_FOUND consumption=1 month=2026-12');
    expect(appendSpy.mock.calls.length).toBeGreaterThanOrEqual(5);

    // Retry failure MUST throw after persisting PARTIAL_FAILED_PORTAL so UI never advances to WhatsApp
    h.uploadPaymentProof.mockRejectedValueOnce(new Error('Portal timeout'));
    await expect(h.orchestrator.retryPortalUpload(saved.id)).rejects.toThrow(/Reia încărcarea/);
    expect(h.ledger.getTransfer(saved.id)!.status).toBe('PARTIAL_FAILED_PORTAL');

    // Retry success advances cleanly to PORTAL_UPLOADED
    const retried = await h.orchestrator.retryPortalUpload(saved.id);
    expect(retried.status).toBe('PORTAL_UPLOADED');
    h.ledger.close();
  });

  it('fails fast with MISSING_LOCAL_PDF before launching portal if archived PDF is absent on disk, and completes PERSONAL_NO_CASHIER on retryPortalUpload', async () => {
    const h = setupHarness();
    const tMissing = h.ledger.createTransfer({
      id: 'tr-missing-pdf',
      batchId: null,
      portalAccountId: 'acct1',
      consumptionId: '1',
      invoiceId: '10',
      invoiceNumber: 'F-010',
      locationName: 'Biserica Normală',
      providerName: 'ENGIE',
      issueDate: '2026-12-01',
      amountBani: '10000',
      sourceIban: 'RO49AAAA1B31007593840000',
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: 'ENGIE/1234/F-010',
      referenceCompacted: false,
      status: 'PARTIAL_FAILED_PORTAL',
      archivedPdfPath: join(h.dir, 'missing-on-disk.pdf')
    });

    await expect(h.orchestrator.retryPortalUpload(tMissing.id)).rejects.toThrow(/PDF local/);
    expect(h.uploadPaymentProof).not.toHaveBeenCalled();

    const personalPdf = join(h.dir, 'personal-saved.pdf');
    writeFileSync(personalPdf, '%PDF-1.6 personal\n%%EOF\n');
    (h.orchestrator as unknown as { deps: { pdfVerifier: PdfVerifier } }).deps.pdfVerifier =
      new PdfVerifier({
        extractTextFn: async () =>
          `Titular: ION TEST\nCod IBAN RO49AAAA1B31007593840000\nPartener: ${MUNTENIA_CONFERENCE_BENEFICIARY}\nCod IBAN ${MUNTENIA_CONFERENCE_IBAN}\n-100,00 RON\nENGIE/1234/F-030\nTranzactia a fost inregistrata.`
      });
    const tPersonal = h.ledger.createTransfer({
      id: 'tr-personal-retry',
      batchId: null,
      portalAccountId: 'acct1',
      consumptionId: '3',
      invoiceId: '30',
      invoiceNumber: 'F-030',
      locationName: 'Locuință Personală',
      providerName: 'ENGIE',
      issueDate: '2026-12-01',
      amountBani: '10000',
      sourceIban: 'RO49AAAA1B31007593840000',
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: 'ENGIE/1234/F-030',
      referenceCompacted: false,
      status: 'PARTIAL_FAILED_PORTAL',
      archivedPdfPath: personalPdf
    });

    const completedPersonal = await h.orchestrator.retryPortalUpload(tPersonal.id);
    expect(completedPersonal.status).toBe('COMPLETED');
    expect(completedPersonal.whatsappMode).toBe('skipped_personal');
    expect(h.sendProof).not.toHaveBeenCalled();
    h.ledger.close();
  });
});

// ---------------------------------------------------------------------------
// 5b. Location rule reclassification & HTTPS-only OpenExternalSchema
// ---------------------------------------------------------------------------

describe('IPC hardening & LocationRule reclassification', () => {
  it('applies and reverts SKIP_EXTERNAL_FUND/TRACK_ADVANCE without overriding PAID/anomalies', () => {
    const base: InvoiceRecord = {
      id: 'acct1:1:10',
      portalAccountId: 'acct1',
      consumptionId: '1',
      invoiceId: '10',
      locationName: 'Test',
      providerName: 'ENGIE',
      cif: '',
      invoiceNumber: 'F-1',
      referintaConferinta: '1234',
      issueDate: '2026-12-01',
      dueDate: null,
      sumaBani: '1000',
      paidAmountBani: '0',
      remainingBani: '1000',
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
      updatedAt: '2026-12-01T00:00:00Z'
    };

    const blocked = applyLocationRuleToInvoice(base, 'SKIP_EXTERNAL_FUND');
    expect(blocked.classification).toBe('BLOCKED_RULE');
    const restored = applyLocationRuleToInvoice(blocked, 'BANK_TRANSFER');
    expect(restored.classification).toBe('PAYABLE');
    expect(restored.blockingReason).toBeNull();

    const paid = { ...base, isPaid: true, classification: 'PAID' as const };
    expect(applyLocationRuleToInvoice(paid, 'SKIP_EXTERNAL_FUND').classification).toBe('PAID');
  });

  it('restricts OpenExternalSchema strictly to HTTPS URLs', () => {
    expect(OpenExternalSchema.safeParse({ url: 'https://wa.me/40740111222' }).success).toBe(true);
    expect(OpenExternalSchema.safeParse({ url: 'http://example.com' }).success).toBe(false);
    expect(OpenExternalSchema.safeParse({ url: 'file:///etc/passwd' }).success).toBe(false);
  });

  it('strips all whitespace and invisible Unicode chars in SaveGeorgeUserIdSchema', () => {
    const parsed = SaveGeorgeUserIdSchema.parse({ userId: ' 1234\u00A05678\u200B\uFEFF ' });
    expect(parsed.userId).toBe('12345678');
    expect(SaveGeorgeUserIdSchema.safeParse({ userId: '  12 ' }).success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 6. DiagnosticRedactor PII/Secret scrubbing
// ---------------------------------------------------------------------------

describe('DiagnosticRedactor', () => {
  it('redacts IBANs, George User IDs, passwords/cookies, phones, emails, and cashier names', () => {
    const redactor = new DiagnosticRedactor();
    redactor.registerSensitiveValue('99887766', 'secret');
    redactor.registerSensitiveValue('Ion Popescu', 'name');

    const dirty =
      `Login pastor@biserica.ro password=MyPassword! userId=99887766 ` +
      `stejarultech_session=abc123def _token=csrf999 ` +
      `IBAN ${MUNTENIA_CONFERENCE_IBAN} și RO98 RNCB 0074 0292 3624 0001 ` +
      `Casier Ion Popescu tel 0740 123 456 / +40740999888`;

    const clean = redactor.redactString(dirty);
    expect(clean).not.toContain('pastor@biserica.ro');
    expect(clean).not.toContain('MyPassword!');
    expect(clean).not.toContain('99887766');
    expect(clean).not.toContain('abc123def');
    expect(clean).not.toContain('csrf999');
    expect(clean).not.toContain(MUNTENIA_CONFERENCE_IBAN);
    expect(clean).not.toContain('0074 0292 3624 0001');
    expect(clean).not.toContain('Ion Popescu');
    expect(clean).not.toContain('0740 123 456');
    expect(clean).not.toContain('+40740999888');
  });

  it('redacts valid IBANs while keeping BCR order IDs like DR00000000000002 readable', () => {
    const redactor = new DiagnosticRedactor();
    const raw =
      `Ordin BCR DR00000000000002 către ${MUNTENIA_CONFERENCE_IBAN} și ` +
      `RO98 RNCB 0074 0292 3624 0001 finalizat.`;
    const clean = redactor.redactString(raw);
    expect(clean).toContain('DR00000000000002');
    expect(clean).not.toContain(MUNTENIA_CONFERENCE_IBAN);
    expect(clean).not.toContain('0074 0292 3624 0001');
    expect(clean).toContain('[IBAN]');
  });
});

// ---------------------------------------------------------------------------
// 7. Safe Failed-Attempt Deletion & Auto-Pruning
// ---------------------------------------------------------------------------

describe('LedgerStore safe failed-attempt deletion & auto-pruning', () => {
  const mkBase = () => ({
    batchId: null,
    portalAccountId: 'p1',
    consumptionId: '101',
    invoiceId: 'inv-1',
    invoiceNumber: 'F-001',
    locationName: 'Biserica Alfa',
    providerName: 'ENGIE',
    issueDate: '2026-12-01',
    amountBani: '7',
    sourceIban: 'RO49AAAA1B31007593840000',
    destinationIban: MUNTENIA_CONFERENCE_IBAN,
    beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
    paymentReference: 'ENGIE/1234/F-001',
    referenceCompacted: false
  });

  it('allows deleting only non-executed failed attempts and blocks real/reconcile/linked rows', () => {
    const dir = makeTempDir();
    const store = new LedgerStore({ dbPath: join(dir, 'ledger.sqlite') });
    store.open();
    store.upsertPortalAccount({ id: 'p1', label: 'Biserici', email: 'a@b.ro', kind: 'biserici' });

    const base = mkBase();
    store.createTransfer({ ...base, id: 'f-aborted', status: 'ABORTED' });
    store.createTransfer({ ...base, id: 'f-rejected', status: 'REJECTED_PRE_SUBMIT' });
    store.createTransfer({ ...base, id: 'f-expired', status: 'EXPIRED_NOT_EXECUTED' });
    store.createTransfer({ ...base, id: 'f-completed', invoiceId: 'inv-2', status: 'COMPLETED' });
    store.createTransfer({ ...base, id: 'f-uploaded', invoiceId: 'inv-3', status: 'PORTAL_UPLOADED' });
    store.createTransfer({ ...base, id: 'f-unknown', invoiceId: 'inv-4', status: 'UNKNOWN_PENDING_RECONCILE' });

    // Failed row that somehow carries bank_order_id MUST be protected
    store.createTransfer({ ...base, id: 'f-with-order', invoiceId: 'inv-5', status: 'INITIATING' });
    store.transitionTransfer('f-with-order', { status: 'AWAITING_BIOMETRIC_PAY' });
    store.transitionTransfer('f-with-order', { status: 'GEORGE_CONFIRMED', bankOrderId: 'DR000999' });

    expect(store.deleteFailedTransfer('f-aborted')).toBe(true);
    expect(store.getTransfer('f-aborted')).toBeNull();
    expect(store.deleteFailedTransfer('f-rejected')).toBe(true);
    expect(store.deleteFailedTransfer('f-expired')).toBe(true);
    expect(store.deleteFailedTransfer('nonexistent')).toBe(false);

    expect(() => store.deleteFailedTransfer('f-completed')).toThrow(/neexecutate/);
    expect(() => store.deleteFailedTransfer('f-uploaded')).toThrow(/neexecutate/);
    expect(() => store.deleteFailedTransfer('f-unknown')).toThrow(/neexecutate/);
    expect(() => store.deleteFailedTransfer('f-with-order')).toThrow(/neexecutate/);

    // deleteAllNonExecutedTransfers only removes eligible non-executed rows
    store.createTransfer({ ...base, id: 'f-aborted-2', invoiceId: 'inv-6', status: 'ABORTED' });
    store.createTransfer({ ...base, id: 'f-expired-2', invoiceId: 'inv-7', status: 'EXPIRED_NOT_EXECUTED' });
    const cleared = store.deleteAllNonExecutedTransfers();
    expect(cleared).toBe(2);
    expect(store.getTransfer('f-completed')).not.toBeNull();
    expect(store.getTransfer('f-uploaded')).not.toBeNull();
    expect(store.getTransfer('f-unknown')).not.toBeNull();
    expect(store.getTransfer('f-with-order')).not.toBeNull();
    store.close();
  });

  it('prunes superseded failed attempts both directly and automatically on LedgerStore.open()', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'ledger.sqlite');
    const store = new LedgerStore({ dbPath });
    store.open();
    store.upsertPortalAccount({ id: 'p1', label: 'Biserici', email: 'a@b.ro', kind: 'biserici' });

    const base = mkBase();
    // Invoice inv-1: 2 failed attempts + 1 completed payment -> failed ones should be pruned on open()!
    store.createTransfer({ ...base, id: 'old-fail-1', status: 'ABORTED' });
    store.createTransfer({ ...base, id: 'old-fail-2', status: 'EXPIRED_NOT_EXECUTED' });
    store.createTransfer({ ...base, id: 'real-ok', status: 'COMPLETED' });
    // Invoice inv-2: only failed attempt (no succeeded transfer) -> MUST stay until user deletes!
    store.createTransfer({ ...base, id: 'keep-fail', invoiceId: 'inv-2', status: 'ABORTED' });
    store.close();

    // Reopen triggers automatic pruneSupersededFailedAttempts()
    const reopened = new LedgerStore({ dbPath });
    reopened.open();
    expect(reopened.getTransfer('old-fail-1')).toBeNull();
    expect(reopened.getTransfer('old-fail-2')).toBeNull();
    expect(reopened.getTransfer('real-ok')).not.toBeNull();
    expect(reopened.getTransfer('keep-fail')).not.toBeNull();

    // Now inv-2 succeeds -> targeted prune removes keep-fail cleanly
    reopened.createTransfer({ ...base, id: 'inv-2-uploaded', invoiceId: 'inv-2', status: 'PORTAL_UPLOADED' });
    const pruned = reopened.pruneSupersededFailedAttempts({
      portalAccountId: 'p1',
      consumptionId: '101',
      invoiceId: 'inv-2'
    });
    expect(pruned).toBe(1);
    expect(reopened.getTransfer('keep-fail')).toBeNull();
    expect(reopened.getTransfer('inv-2-uploaded')).not.toBeNull();
    reopened.close();
  });
});

// ---------------------------------------------------------------------------
// 7. Instant cache update & startup backfill for portal-verified transfers
// ---------------------------------------------------------------------------

describe('post-upload instant cache sync and startup reconciliation', () => {
  const baseInv = (overrides: Partial<InvoiceRecord> = {}): InvoiceRecord => ({
    id: 'acct-1:235:9290',
    portalAccountId: 'acct-1',
    consumptionId: '235',
    invoiceId: '9290',
    locationName: 'Titu',
    providerName: 'COMPANIA DE APA SA',
    cif: '10084149',
    invoiceNumber: '99001122',
    referintaConferinta: '0236',
    issueDate: '2026-11-30',
    dueDate: '2026-12-15',
    sumaBani: '7',
    paidAmountBani: '0',
    remainingBani: '7',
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
    updatedAt: '2026-12-24T22:00:00Z',
    ...overrides
  });

  it('markInvoicePaidFromPortalProof updates invoices_cache and recomputes location balance', () => {
    const dir = makeTempDir();
    const store = new LedgerStore(join(dir, 'ledger.sqlite'));
    store.open();
    try {
      store.upsertPortalAccount({
        id: 'acct-1',
        label: 'Muntenia',
        email: 'pastor@muntenia.ro',
        kind: 'biserici'
      });
      store.upsertLocationFromSync({
        portalAccountId: 'acct-1',
        consumptionId: '235',
        name: 'Titu',
        iban: MUNTENIA_CONFERENCE_IBAN,
        payEnabled: true,
        payOpEnabled: true,
        dashboardBalanceBani: '-107',
        computedBalanceBani: '107',
        balanceReconciled: true,
        lastSyncAt: '2026-12-24T22:00:00Z'
      });
      store.replaceInvoicesForAccount('acct-1', [
        baseInv(),
        baseInv({
          id: 'acct-1:235:9291',
          invoiceId: '9291',
          invoiceNumber: '24891450',
          sumaBani: '100',
          remainingBani: '100'
        })
      ]);

      store.markInvoicePaidFromPortalProof({
        portalAccountId: 'acct-1',
        consumptionId: '235',
        invoiceId: '9290',
        documentsBlobId: '14863',
        verifiedAt: '2026-12-24T23:11:27.123Z'
      });

      const paidInv = store.getInvoiceByRecordId('acct-1:235:9290')!;
      expect(paidInv.isPaid).toBe(true);
      expect(paidInv.paidFlag).toBe(true);
      expect(paidInv.remainingBani).toBe('0');
      expect(paidInv.paidAmountBani).toBe('7');
      expect(paidInv.documentsBlobId).toBe('14863');
      expect(paidInv.hasAttachment).toBe(true);
      expect(paidInv.classification).toBe('PAID');

      const loc = store.getLocation('acct-1', '235')!;
      expect(loc.computedBalanceBani).toBe('100');
      // Dashboard balance truth from portal is preserved until silent portal sync updates it
      expect(loc.dashboardBalanceBani).toBe('-107');
    } finally {
      store.close();
    }
  });

  it('reconcileVerifiedTransfersIntoCache backfills stale unpaid rows on open()', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'ledger.sqlite');

    const store1 = new LedgerStore(dbPath);
    store1.open();
    store1.upsertPortalAccount({
      id: 'acct-1',
      label: 'Muntenia',
      email: 'pastor@muntenia.ro',
      kind: 'biserici'
    });
    store1.upsertLocationFromSync({
      portalAccountId: 'acct-1',
      consumptionId: '235',
      name: 'Titu',
      iban: MUNTENIA_CONFERENCE_IBAN,
      payEnabled: true,
      payOpEnabled: true,
      dashboardBalanceBani: '-7',
      computedBalanceBani: '7',
      balanceReconciled: true,
      lastSyncAt: '2026-12-24T22:00:00Z'
    });
    store1.replaceInvoicesForAccount('acct-1', [baseInv()]);

    store1.createTransfer({
      id: 'tr-done-1',
      batchId: null,
      portalAccountId: 'acct-1',
      consumptionId: '235',
      invoiceId: '9290',
      invoiceNumber: '99001122',
      locationName: 'Titu',
      providerName: 'COMPANIA DE APA SA',
      issueDate: '2026-11-30',
      amountBani: '7',
      sourceIban: 'RO49RNCB0082000000000001',
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: 'COMPANIA DE APA SA/0236/99001122',
      referenceCompacted: false,
      status: 'PORTAL_UPLOADED',
      portalBlobId: '14863',
      portalVerifiedAt: '2026-12-24T23:11:27.123Z'
    });
    store1.transitionTransfer('tr-done-1', {
      status: 'CASHIER_NOTIFIED',
      whatsappAckAt: '2026-12-24T23:11:30.628Z'
    });
    store1.transitionTransfer('tr-done-1', { status: 'COMPLETED' });
    // Before reopen, simulate stale cache left unpaid
    expect(store1.getInvoiceByRecordId('acct-1:235:9290')!.isPaid).toBe(false);
    store1.close();

    const store2 = new LedgerStore(dbPath);
    store2.open();
    try {
      const inv = store2.getInvoiceByRecordId('acct-1:235:9290')!;
      expect(inv.isPaid).toBe(true);
      expect(inv.paidFlag).toBe(true);
      expect(inv.remainingBani).toBe('0');
      expect(inv.documentsBlobId).toBe('14863');
      expect(inv.classification).toBe('PAID');
      expect(store2.getLocation('acct-1', '235')!.computedBalanceBani).toBe('0');
    } finally {
      store2.close();
    }
  });

  it('PaymentOrchestrator.retryPortalUpload marks primary and verified sibling invoices paid immediately', async () => {
    const dir = makeTempDir();
    const pdfPath = join(dir, 'proof.pdf');
    writeFileSync(pdfPath, Buffer.from('%PDF-1.6\n%%EOF\n'));

    const store = new LedgerStore(join(dir, 'ledger.sqlite'));
    store.open();
    const vault = new SecretVault(dir, makeMockVault(true));
    vault.initAfterAppReady();
    vault.setPortalPassword('acct-1', 'secret-pass');

    try {
      store.upsertPortalAccount({
        id: 'acct-1',
        label: 'Muntenia',
        email: 'pastor@muntenia.ro',
        kind: 'biserici'
      });
      for (const [cid, name] of [
        ['235', 'Titu'],
        ['304', 'Romanesti']
      ] as const) {
        store.upsertLocationFromSync({
          portalAccountId: 'acct-1',
          consumptionId: cid,
          name,
          iban: MUNTENIA_CONFERENCE_IBAN,
          payEnabled: true,
          payOpEnabled: true,
          dashboardBalanceBani: '-7',
          computedBalanceBani: '7',
          balanceReconciled: true,
          lastSyncAt: '2026-12-24T22:00:00Z'
        });
      }
      store.replaceInvoicesForAccount('acct-1', [
        baseInv({ sharedSiblingLocations: ['304'] }),
        baseInv({
          id: 'acct-1:304:9290',
          consumptionId: '304',
          locationName: 'Romanesti',
          sharedSiblingLocations: ['235']
        })
      ]);

      store.createTransfer({
        id: 'tr-partial-1',
        batchId: null,
        portalAccountId: 'acct-1',
        consumptionId: '235',
        invoiceId: '9290',
        invoiceNumber: '99001122',
        locationName: 'Titu',
        providerName: 'COMPANIA DE APA SA',
        issueDate: '2026-11-30',
        amountBani: '7',
        sourceIban: 'RO49RNCB0082000000000001',
        destinationIban: MUNTENIA_CONFERENCE_IBAN,
        beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
        paymentReference: 'COMPANIA DE APA SA/0236/99001122',
        referenceCompacted: false,
        status: 'PARTIAL_FAILED_PORTAL',
        bankOrderId: 'DR00000000000001',
        archivedPdfPath: pdfPath
      });

      const portalAdapter: IPortalAdapter = {
        syncAll: vi.fn(),
        getInvoiceLines: vi.fn(),
        verifyInvoicePaidWithProof: vi.fn(),
        uploadPaymentProof: vi.fn(async () => ({
          verified: true,
          portalBlobId: '14863',
          verifiedAt: '2026-12-24T23:11:27.123Z',
          siblingUpdatedIds: ['304'],
          dashboardDeltaMatched: true
        }))
      };

      const orchestrator = new PaymentOrchestrator({
        ledger: store,
        vault,
        archiveFs: new ArchiveFs({
          documentsDir: join(dir, 'docs'),
          userDataDir: dir
        }),
        pdfVerifier: new PdfVerifier({
          extractTextFn: async () =>
            `Titular: ION TEST\nCod IBAN RO49RNCB0082000000000001\nPartener: ${MUNTENIA_CONFERENCE_BENEFICIARY}\nCod IBAN ${MUNTENIA_CONFERENCE_IBAN}\n-0,07 RON\nCOMPANIA DE APA SA/0236/99001122\nDR00000000000001\nTranzactia a fost inregistrata.`
        }),
        portalAdapter,
        georgeAdapter: {} as IBcrGeorgeAdapter,
        manualAttachAdapter: {} as IManualAttachAdapter,
        whatsappMessenger: {
          buildWaMeUrl: () => 'https://wa.me/40740111222',
          checkWebSession: vi.fn(),
          sendProof: vi.fn()
        } as unknown as IWhatsAppMessenger,
        redactor: new DiagnosticRedactor(),
        manifestService: makeFakeManifestService()
      });

      const res = await orchestrator.retryPortalUpload('tr-partial-1');
      expect(res.status).toBe('PORTAL_UPLOADED');

      const primary = store.getInvoiceByRecordId('acct-1:235:9290')!;
      const sibling = store.getInvoiceByRecordId('acct-1:304:9290')!;
      expect(primary.isPaid).toBe(true);
      expect(primary.classification).toBe('PAID');
      expect(primary.documentsBlobId).toBe('14863');
      expect(sibling.isPaid).toBe(true);
      expect(sibling.classification).toBe('PAID');
      expect(sibling.documentsBlobId).toBe('14863');
    } finally {
      store.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 8. Astra v0.1.1 Audit Regression Suite (5.4, 6.1–6.4, 6.6–6.7, SQLite v1->v2)
// ---------------------------------------------------------------------------

describe('Astra v0.1.1 safety, recovery, integrity & migration regressions', () => {
  it('recoverStaleInFlightTransfers recovers all 7 intermediate states and autoReconcileTransfer lands in PARTIAL_FAILED_PDF', () => {
    const dir = makeTempDir();
    const store = new LedgerStore(join(dir, 'ledger.sqlite'));
    store.open();
    const vault = new SecretVault(dir, makeMockVault(true));
    vault.initAfterAppReady();
    vault.setGeorgeUserId('user1');

    try {
      store.upsertPortalAccount({ id: 'a1', label: 'M', email: 'p@m.ro', kind: 'biserici' });
      const mkTransfer = (id: string, invoiceId: string, finalStatus: 'DISCOVERED' | 'USER_CONFIRMED' | 'INITIATING' | 'AWAITING_BIOMETRIC_PAY' | 'GEORGE_CONFIRMED' | 'PDF_VERIFIED' | 'CASHIER_NOTIFIED') => {
        store.createTransfer({
          id,
          batchId: null,
          portalAccountId: 'a1',
          consumptionId: '1',
          invoiceId,
          invoiceNumber: `INV-${invoiceId}`,
          locationName: 'Loc',
          providerName: 'Furnizor',
          issueDate: '2026-12-01',
          amountBani: '1000',
          sourceIban: 'RO49AAAA1B31007593840000',
          destinationIban: MUNTENIA_CONFERENCE_IBAN,
          beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
          paymentReference: `Furnizor/1234/INV-${invoiceId}`,
          referenceCompacted: false,
          status: 'DISCOVERED'
        });
        if (finalStatus === 'DISCOVERED') return;
        store.transitionTransfer(id, { status: 'USER_CONFIRMED' });
        if (finalStatus === 'USER_CONFIRMED') return;
        store.transitionTransfer(id, { status: 'INITIATING' });
        if (finalStatus === 'INITIATING') return;
        store.transitionTransfer(id, { status: 'AWAITING_BIOMETRIC_PAY' });
        if (finalStatus === 'AWAITING_BIOMETRIC_PAY') return;
        store.transitionTransfer(id, { status: 'GEORGE_CONFIRMED', bankOrderId: `DR-${invoiceId}` });
        if (finalStatus === 'GEORGE_CONFIRMED') return;
        store.transitionTransfer(id, { status: 'PDF_VERIFIED' });
        if (finalStatus === 'PDF_VERIFIED') return;
        store.transitionTransfer(id, { status: 'PORTAL_UPLOADED', portalBlobId: `B-${invoiceId}` });
        store.transitionTransfer(id, { status: 'CASHIER_NOTIFIED', whatsappAckAt: '2026-12-25T10:00:00Z' });
      };

      mkTransfer('t-disc', '1', 'DISCOVERED');
      mkTransfer('t-conf', '2', 'USER_CONFIRMED');
      mkTransfer('t-init', '3', 'INITIATING');
      mkTransfer('t-bio', '4', 'AWAITING_BIOMETRIC_PAY');
      mkTransfer('t-geo', '5', 'GEORGE_CONFIRMED');
      mkTransfer('t-pdf', '6', 'PDF_VERIFIED');
      mkTransfer('t-not', '7', 'CASHIER_NOTIFIED');

      const orchestrator = new PaymentOrchestrator({
        ledger: store,
        vault,
        archiveFs: new ArchiveFs({ userDataDir: dir, documentsDir: join(dir, 'docs') }),
        pdfVerifier: new PdfVerifier({
          extractTextFn: async () =>
            `Titular: ION TEST\nCod IBAN RO49RNCB0082000000000001\nPartener: ${MUNTENIA_CONFERENCE_BENEFICIARY}\nCod IBAN ${MUNTENIA_CONFERENCE_IBAN}\n-0,07 RON\nCOMPANIA DE APA SA/0236/99001122\nDR00000000000001\nTranzactia a fost inregistrata.`
        }),
        portalAdapter: {} as IPortalAdapter,
        georgeAdapter: {} as IBcrGeorgeAdapter,
        manualAttachAdapter: {} as IManualAttachAdapter,
        whatsappMessenger: {} as IWhatsAppMessenger,
        selectorManifest: makeFakeManifestService(),
        redactor: new DiagnosticRedactor()
      });

      orchestrator.recoverStaleInFlightTransfers();
      expect(store.getTransfer('t-disc')!.status).toBe('ABORTED');
      expect(store.getTransfer('t-conf')!.status).toBe('ABORTED');
      expect(store.getTransfer('t-init')!.status).toBe('UNKNOWN_PENDING_RECONCILE');
      expect(store.getTransfer('t-bio')!.status).toBe('UNKNOWN_PENDING_RECONCILE');
      expect(store.getTransfer('t-geo')!.status).toBe('PARTIAL_FAILED_PDF');
      expect(store.getTransfer('t-pdf')!.status).toBe('PARTIAL_FAILED_PORTAL');
      expect(store.getTransfer('t-not')!.status).toBe('COMPLETED');

      // Repeated restart recovery must be idempotent
      expect(orchestrator.recoverStaleInFlightTransfers()).toEqual([]);

      const attentionIds = store.listAttentionItems().map((a) => a.transferId);
      expect(attentionIds).toContain('t-init');
      expect(attentionIds).toContain('t-bio');
      expect(attentionIds).toContain('t-geo');
      expect(attentionIds).toContain('t-pdf');
      expect(attentionIds).not.toContain('t-not');
    } finally {
      store.close();
    }
  });

  it('autoReconcileTransfer transitions found_transmis into PARTIAL_FAILED_PDF (visible in attention items)', async () => {
    const dir = makeTempDir();
    const store = new LedgerStore(join(dir, 'ledger.sqlite'));
    store.open();
    const vault = new SecretVault(dir, makeMockVault(true));
    vault.initAfterAppReady();
    vault.setGeorgeUserId('user1');

    try {
      store.upsertPortalAccount({ id: 'a1', label: 'M', email: 'p@m.ro', kind: 'biserici' });
      store.createTransfer({
        id: 't-rec',
        batchId: null,
        portalAccountId: 'a1',
        consumptionId: '1',
        invoiceId: '9',
        invoiceNumber: 'INV-9',
        locationName: 'Loc',
        providerName: 'Furnizor',
        issueDate: '2026-12-01',
        amountBani: '1000',
        sourceIban: 'RO49AAAA1B31007593840000',
        destinationIban: MUNTENIA_CONFERENCE_IBAN,
        beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
        paymentReference: 'Furnizor/1234/INV-9',
        referenceCompacted: false,
        status: 'UNKNOWN_PENDING_RECONCILE'
      });

      const orchestrator = new PaymentOrchestrator({
        ledger: store,
        vault,
        archiveFs: new ArchiveFs({ userDataDir: dir, documentsDir: join(dir, 'docs') }),
        pdfVerifier: new PdfVerifier({
          extractTextFn: async () =>
            `Titular: ION TEST\nCod IBAN RO49RNCB0082000000000001\nPartener: ${MUNTENIA_CONFERENCE_BENEFICIARY}\nCod IBAN ${MUNTENIA_CONFERENCE_IBAN}\n-0,07 RON\nCOMPANIA DE APA SA/0236/99001122\nDR00000000000001\nTranzactia a fost inregistrata.`
        }),
        portalAdapter: {} as IPortalAdapter,
        georgeAdapter: {
          reconcileOrder: async () => ({
            outcome: 'found_transmis',
            bankOrderId: 'DR-REC-9',
            balanceAfterBani: '5000',
            messageRo: 'Găsit'
          })
        } as unknown as IBcrGeorgeAdapter,
        manualAttachAdapter: {} as IManualAttachAdapter,
        whatsappMessenger: {} as IWhatsAppMessenger,
        selectorManifest: makeFakeManifestService(),
        redactor: new DiagnosticRedactor()
      });

      const out = await orchestrator.autoReconcileTransfer('t-rec');
      expect(out.status).toBe('PARTIAL_FAILED_PDF');
      expect(out.bankOrderId).toBe('DR-REC-9');
      expect(store.listAttentionItems().some((a) => a.transferId === 't-rec')).toBe(true);
    } finally {
      store.close();
    }
  });

  it('blocks startBatch live before opening George on paid/blob/changed amount/changed IBAN/EUR/preview drift (C01–C05, C12)', async () => {
    const dir = makeTempDir();
    const store = new LedgerStore(join(dir, 'ledger.sqlite'));
    store.open();
    const vault = new SecretVault(dir, makeMockVault(true));
    vault.initAfterAppReady();
    vault.setGeorgeUserId('user1');
    vault.setPortalPassword('a1', 'secret');

    try {
      store.upsertPortalAccount({ id: 'a1', label: 'M', email: 'p@m.ro', kind: 'biserici' });
      store.upsertLocationFromSync({
        portalAccountId: 'a1',
        consumptionId: '1',
        name: 'Biserica A',
        iban: MUNTENIA_CONFERENCE_IBAN,
        payEnabled: true,
        payOpEnabled: false,
        dashboardBalanceBani: '-10000',
        computedBalanceBani: '10000',
        balanceReconciled: true,
        lastSyncAt: '2026-12-25T10:00:00Z'
      });
      store.replaceInvoicesForAccount('a1', [
        {
          id: 'a1:1:10',
          portalAccountId: 'a1',
          consumptionId: '1',
          invoiceId: '10',
          locationName: 'Biserica A',
          providerName: 'ENGIE',
          cif: '123',
          invoiceNumber: 'F-10',
          referintaConferinta: '1234',
          issueDate: '2026-12-01',
          dueDate: '2026-12-15',
          sumaBani: '10000',
          paidAmountBani: '0',
          remainingBani: '10000',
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
          updatedAt: '2026-12-25T10:00:00Z'
        }
      ]);

      const openBankSession = vi.fn(async () => undefined);
      let liveResp: Awaited<ReturnType<IPortalAdapter['verifyInvoicePaidWithProof']>> = {
        isPaid: false,
        documentsBlobId: null,
        found: true,
        remainingBani: '10000',
        destinationIban: MUNTENIA_CONFERENCE_IBAN,
        currencyId: 'RON',
        paymentStatus: 0
      };

      const orchestrator = new PaymentOrchestrator({
        ledger: store,
        vault,
        archiveFs: new ArchiveFs({ userDataDir: dir, documentsDir: join(dir, 'docs') }),
        pdfVerifier: new PdfVerifier({
          extractTextFn: async () =>
            `Titular: ION TEST\nCod IBAN RO49RNCB0082000000000001\nPartener: ${MUNTENIA_CONFERENCE_BENEFICIARY}\nCod IBAN ${MUNTENIA_CONFERENCE_IBAN}\n-0,07 RON\nCOMPANIA DE APA SA/0236/99001122\nDR00000000000001\nTranzactia a fost inregistrata.`
        }),
        portalAdapter: {
          syncAll: vi.fn(),
          getInvoiceLines: vi.fn(),
          uploadPaymentProof: vi.fn(),
          verifyInvoicePaidWithProof: async () => liveResp
        },
        georgeAdapter: {
          openBankSession,
          closeBankSession: async () => undefined
        } as unknown as IBcrGeorgeAdapter,
        manualAttachAdapter: {} as IManualAttachAdapter,
        whatsappMessenger: {} as IWhatsAppMessenger,
        selectorManifest: makeFakeManifestService(),
        redactor: new DiagnosticRedactor()
      });

      // C12: Preview drift
      await expect(
        orchestrator.startBatch({
          invoiceRecordIds: ['a1:1:10'],
          sourceIban: 'RO49AAAA1B31007593840000',
          confirmedWarnings: true,
          expectedPreviews: [
            {
              invoiceRecordId: 'a1:1:10',
              amountBani: '9999',
              destinationIban: MUNTENIA_CONFERENCE_IBAN,
              paymentReference: 'ENGIE/1234/F-10'
            }
          ]
        })
      ).rejects.toThrow(/modificat/);

      const expectedPreviews = buildExpectedPreviews(orchestrator, ['a1:1:10']);

      // C02: Amount changed on portal
      liveResp = { ...liveResp, remainingBani: '15000' };
      await expect(
        orchestrator.startBatch({
          invoiceRecordIds: ['a1:1:10'],
          sourceIban: 'RO49AAAA1B31007593840000',
          confirmedWarnings: true,
          expectedPreviews
        })
      ).rejects.toThrow(/Suma facturii/);

      // C03: IBAN changed on portal
      liveResp = { ...liveResp, remainingBani: '10000', destinationIban: 'RO49AAAA1B31007593840000' };
      await expect(
        orchestrator.startBatch({
          invoiceRecordIds: ['a1:1:10'],
          sourceIban: 'RO49AAAA1B31007593840000',
          confirmedWarnings: true,
          expectedPreviews
        })
      ).rejects.toThrow(/IBAN/);

      // C05: Proof blob already exists
      liveResp = { ...liveResp, destinationIban: MUNTENIA_CONFERENCE_IBAN, documentsBlobId: '555' };
      await expect(
        orchestrator.startBatch({
          invoiceRecordIds: ['a1:1:10'],
          sourceIban: 'RO49AAAA1B31007593840000',
          confirmedWarnings: true,
          expectedPreviews
        })
      ).rejects.toThrow(/dovadă/);

      // A12: EUR on portal
      liveResp = { ...liveResp, documentsBlobId: null, currencyId: 'EUR' };
      await expect(
        orchestrator.startBatch({
          invoiceRecordIds: ['a1:1:10'],
          sourceIban: 'RO49AAAA1B31007593840000',
          confirmedWarnings: true,
          expectedPreviews
        })
      ).rejects.toThrow(/EUR/);

      // C04: Missing invoice on portal
      liveResp = { isPaid: false, documentsBlobId: null, found: false };
      await expect(
        orchestrator.startBatch({
          invoiceRecordIds: ['a1:1:10'],
          sourceIban: 'RO49AAAA1B31007593840000',
          confirmedWarnings: true,
          expectedPreviews
        })
      ).rejects.toThrow(/nu mai apare/);

      // C01: Already paid on portal
      liveResp = { isPaid: true, documentsBlobId: '777', found: true };
      await expect(
        orchestrator.startBatch({
          invoiceRecordIds: ['a1:1:10'],
          sourceIban: 'RO49AAAA1B31007593840000',
          confirmedWarnings: true,
          expectedPreviews
        })
      ).rejects.toThrow(/achitată/);

      expect(openBankSession).not.toHaveBeenCalled();
    } finally {
      store.close();
    }
  });

  it('hard-blocks two collective sibling rows in the same batch and preserves already-paid sibling blob', () => {
    const dir = makeTempDir();
    const store = new LedgerStore(join(dir, 'ledger.sqlite'));
    store.open();
    const vault = new SecretVault(dir, makeMockVault(true));
    vault.initAfterAppReady();
    vault.setGeorgeUserId('user1');

    try {
      store.upsertPortalAccount({ id: 'a1', label: 'M', email: 'p@m.ro', kind: 'biserici' });
      for (const [cid, name] of [
        ['152', 'Biserica Nord'],
        ['235', 'Titu']
      ] as const) {
        store.upsertLocationFromSync({
          portalAccountId: 'a1',
          consumptionId: cid,
          name,
          iban: MUNTENIA_CONFERENCE_IBAN,
          payEnabled: true,
          payOpEnabled: false,
          dashboardBalanceBani: '-158',
          computedBalanceBani: '158',
          balanceReconciled: true,
          lastSyncAt: '2026-12-25T10:00:00Z'
        });
      }
      store.replaceInvoicesForAccount('a1', [
        {
          id: 'a1:152:6908',
          portalAccountId: 'a1',
          consumptionId: '152',
          invoiceId: '6908',
          locationName: 'Biserica Nord',
          providerName: 'ELECTRICA',
          cif: '123',
          invoiceNumber: 'EFI1',
          referintaConferinta: '0149',
          issueDate: '2026-03-17',
          dueDate: '2026-03-27',
          sumaBani: '158',
          paidAmountBani: '0',
          remainingBani: '158',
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
          sharedSiblingLocations: ['235'],
          offsettingPairInvoiceIds: [],
          destinationIban: MUNTENIA_CONFERENCE_IBAN,
          payEnabled: true,
          activeTransferId: null,
          activeTransferStatus: null,
          updatedAt: '2026-12-25T10:00:00Z'
        },
        {
          id: 'a1:235:6908',
          portalAccountId: 'a1',
          consumptionId: '235',
          invoiceId: '6908',
          locationName: 'Titu',
          providerName: 'ELECTRICA',
          cif: '123',
          invoiceNumber: 'EFI1',
          referintaConferinta: '0236',
          issueDate: '2026-03-17',
          dueDate: '2026-03-27',
          sumaBani: '8672',
          paidAmountBani: '0',
          remainingBani: '8672',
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
          sharedSiblingLocations: ['152'],
          offsettingPairInvoiceIds: [],
          destinationIban: MUNTENIA_CONFERENCE_IBAN,
          payEnabled: true,
          activeTransferId: null,
          activeTransferStatus: null,
          updatedAt: '2026-12-25T10:00:00Z'
        }
      ]);

      const orchestrator = new PaymentOrchestrator({
        ledger: store,
        vault,
        archiveFs: new ArchiveFs({ userDataDir: dir, documentsDir: join(dir, 'docs') }),
        pdfVerifier: new PdfVerifier({
          extractTextFn: async () =>
            `Titular: ION TEST\nCod IBAN RO49RNCB0082000000000001\nPartener: ${MUNTENIA_CONFERENCE_BENEFICIARY}\nCod IBAN ${MUNTENIA_CONFERENCE_IBAN}\n-0,07 RON\nCOMPANIA DE APA SA/0236/99001122\nDR00000000000001\nTranzactia a fost inregistrata.`
        }),
        portalAdapter: {} as IPortalAdapter,
        georgeAdapter: {} as IBcrGeorgeAdapter,
        manualAttachAdapter: {} as IManualAttachAdapter,
        whatsappMessenger: {} as IWhatsAppMessenger,
        selectorManifest: makeFakeManifestService(),
        redactor: new DiagnosticRedactor()
      });

      const previews = orchestrator.prepareBatch(['a1:152:6908', 'a1:235:6908'], {
        allowDuplicateSiblings: true
      });
      expect(previews[1]!.hardBlocks.some((b) => b.includes('comună'))).toBe(true);

      // Mark Titu paid with its own blob=11007; sibling update with onlyIfUnpaid=true MUST NOT overwrite it!
      store.markInvoicePaidFromPortalProof({
        portalAccountId: 'a1',
        consumptionId: '235',
        invoiceId: '6908',
        documentsBlobId: '11007',
        verifiedAt: '2026-12-01T10:00:00Z'
      });
      store.markInvoicePaidFromPortalProof({
        portalAccountId: 'a1',
        consumptionId: '235',
        invoiceId: '6908',
        documentsBlobId: '99999',
        verifiedAt: '2026-12-25T10:00:00Z',
        onlyIfUnpaid: true
      });
      expect(store.getInvoiceByRecordId('a1:235:6908')!.documentsBlobId).toBe('11007');
    } finally {
      store.close();
    }
  });

  it('validates documents in manualResolveReconcile, detects SHA-256 tamper, and uses real payment date in WhatsApp (D01, D04, D09)', async () => {
    const dir = makeTempDir();
    const fakeTxt = join(dir, 'not-a-pdf.pdf');
    writeFileSync(fakeTxt, 'just plain text not a pdf');
    const validPdf = join(dir, 'valid.pdf');
    writeFileSync(validPdf, '%PDF-1.6\n1 0 obj<<>>endobj\n%%EOF\n');

    const store = new LedgerStore(join(dir, 'ledger.sqlite'));
    store.open();
    const vault = new SecretVault(dir, makeMockVault(true));
    vault.initAfterAppReady();
    vault.setPortalPassword('a1', 'secret');

    try {
      store.upsertPortalAccount({ id: 'a1', label: 'M', email: 'p@m.ro', kind: 'biserici' });
      store.upsertLocationFromSync({
        portalAccountId: 'a1',
        consumptionId: '1',
        name: 'Titu',
        iban: MUNTENIA_CONFERENCE_IBAN,
        payEnabled: true,
        payOpEnabled: false,
        dashboardBalanceBani: '-1000',
        computedBalanceBani: '1000',
        balanceReconciled: true,
        lastSyncAt: '2026-12-25T10:00:00Z'
      });
      store.updateLocationConfig('a1', '1', {
        rule: 'BANK_TRANSFER',
        cashierName: 'Casier',
        cashierPhoneE164: '+40740111222',
        formality: 'tu',
        sendReimbursementTemplate: false
      });
      store.updateSettings({ whatsappMode: 'wa_me_manual' });
      store.createTransfer({
        id: 't-man',
        batchId: null,
        portalAccountId: 'a1',
        consumptionId: '1',
        invoiceId: '50',
        invoiceNumber: 'F-50',
        locationName: 'Titu',
        providerName: 'APA',
        issueDate: '2026-12-01',
        amountBani: '1000',
        sourceIban: 'RO49AAAA1B31007593840000',
        destinationIban: MUNTENIA_CONFERENCE_IBAN,
        beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
        paymentReference: 'APA/0236/F-50',
        referenceCompacted: false,
        status: 'UNKNOWN_PENDING_RECONCILE'
      });
      store.transitionTransfer('t-man', {
        status: 'UNKNOWN_PENDING_RECONCILE',
        submittedAt: '2026-12-21T09:00:00Z',
        pushExpiresAt: '2026-12-21T09:05:00Z'
      });

      const sendProof = vi.fn<IWhatsAppMessenger['sendProof']>(async () => ({
        kind: 'wa_me_opened',
        waMeUrl: 'https://wa.me/40740111222',
        messageText: 'ok'
      }));

      const orchestrator = new PaymentOrchestrator({
        ledger: store,
        vault,
        archiveFs: new ArchiveFs({ userDataDir: dir, documentsDir: join(dir, 'docs') }),
        pdfVerifier: new PdfVerifier({
          extractTextFn: async () =>
            `Titular: ION TEST\nCod IBAN RO49RNCB0082000000000001\nPartener: ${MUNTENIA_CONFERENCE_BENEFICIARY}\nCod IBAN ${MUNTENIA_CONFERENCE_IBAN}\n-0,07 RON\nCOMPANIA DE APA SA/0236/99001122\nDR00000000000001\nTranzactia a fost inregistrata.`
        }),
        portalAdapter: {
          syncAll: vi.fn(),
          getInvoiceLines: vi.fn(),
          verifyInvoicePaidWithProof: vi.fn(),
          uploadPaymentProof: vi.fn(async () => ({
            verified: true,
            portalBlobId: '901',
            verifiedAt: '2026-12-25T10:00:00Z',
            siblingUpdatedIds: [],
            dashboardDeltaMatched: true
          }))
        },
        georgeAdapter: {} as IBcrGeorgeAdapter,
        manualAttachAdapter: {} as IManualAttachAdapter,
        whatsappMessenger: {
          checkWebSession: vi.fn(),
          buildWaMeUrl: () => 'https://wa.me/40740111222',
          sendProof
        },
        selectorManifest: makeFakeManifestService(),
        redactor: new DiagnosticRedactor(),
        now: () => new Date('2026-12-25T12:00:00Z')
      });

      // D01: Fake non-PDF MUST be rejected
      await expect(
        orchestrator.manualResolveReconcile({
          transferId: 't-man',
          outcome: 'executed_with_pdf',
          pdfFilePath: fakeTxt,
          userAttested: true
        })
      ).rejects.toThrow(/PDF valid/);

      // B10: Valid PDF is archived, marked verified, AND immediately uploaded to portal
      const uploaded = await orchestrator.manualResolveReconcile({
        transferId: 't-man',
        outcome: 'executed_with_pdf',
        pdfFilePath: validPdf,
        userAttested: true
      });
      expect(uploaded.status).toBe('PORTAL_UPLOADED');
      expect(uploaded.proofVerificationMethod).toBe('manual_visual_confirmed');

      // D09: When bankConfirmedAt is null, WhatsApp MUST NOT invent submittedAt/today as proven payment date
      await orchestrator.sendWhatsAppForTransfer({ transferId: 't-man' });
      expect(sendProof.mock.calls[0]?.[0].messageText).toContain('conform dovezii atașate');
      expect(sendProof.mock.calls[0]?.[0].messageText).not.toContain('2026-12-25');

      // D09: When bankConfirmedAt is proven, WhatsApp MUST show that real bankConfirmedAt date (2026-12-21)
      store.transitionTransfer('t-man', {
        status: 'PORTAL_UPLOADED',
        bankConfirmedAt: '2026-12-21T09:00:00.000Z'
      });
      await orchestrator.sendWhatsAppForTransfer({ transferId: 't-man' });
      expect(sendProof.mock.calls[1]?.[0].messageText).toContain('2026-12-21');
      expect(sendProof.mock.calls[1]?.[0].messageText).not.toContain('2026-12-25');

      // D04: Tampering with archived PDF after archive triggers PDF_INTEGRITY_MISMATCH before WhatsApp send
      writeFileSync(uploaded.archivedPdfPath!, '%PDF-1.6\ntampered!\n%%EOF\n');
      const tampered = await orchestrator.sendWhatsAppForTransfer({ transferId: 't-man' });
      expect(tampered.status).toBe('PARTIAL_FAILED_WHATSAPP');
      expect(tampered.lastErrorCode).toBe('PDF_INTEGRITY_MISMATCH');
    } finally {
      store.close();
    }
  });

  it('migrates SQLite schema v1 -> v3 with pre-migration snapshot, proof_verification_method, and bank_confirmed_at columns', () => {
    const dir = makeTempDir('sqlite-v1-v3');
    const dbPath = join(dir, 'ledger.sqlite');
    const backupsDir = join(dir, 'backups');

    // Bootstrap schema via LedgerStore, then downgrade to v1 using raw SQLite
    const initial = new LedgerStore({ dbPath, backupsDir });
    initial.open();
    initial.close();

    const raw = new DatabaseSync(dbPath);
    raw.exec('ALTER TABLE payment_transfers DROP COLUMN proof_verification_method;');
    raw.exec('ALTER TABLE payment_transfers DROP COLUMN bank_confirmed_at;');
    raw.exec('PRAGMA user_version = 1;');
    const v1Cols = raw.prepare('PRAGMA table_info(payment_transfers)').all() as Array<{ name: string }>;
    expect(v1Cols.some((c) => c.name === 'proof_verification_method')).toBe(false);
    expect(v1Cols.some((c) => c.name === 'bank_confirmed_at')).toBe(false);
    raw.close();

    // Reopen via LedgerStore -> should snapshot v1 and migrate cleanly to v4
    const migrated = new LedgerStore({ dbPath, backupsDir });
    migrated.open();
    migrated.close();

    const check = new DatabaseSync(dbPath);
    const versionRow = check.prepare('PRAGMA user_version').get() as { user_version: number };
    const v4Cols = check.prepare('PRAGMA table_info(payment_transfers)').all() as Array<{ name: string }>;
    const v4Tables = (check.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((t) => t.name);
    check.close();

    expect(versionRow.user_version).toBe(LATEST_SCHEMA_VERSION);
    expect(v4Cols.some((c) => c.name === 'proof_verification_method')).toBe(true);
    expect(v4Cols.some((c) => c.name === 'bank_confirmed_at')).toBe(true);
    expect(v4Cols.some((c) => c.name === 'bank_verified_at')).toBe(true);
    expect(v4Cols.some((c) => c.name === 'bank_status_evidence')).toBe(true);
    expect(v4Cols.some((c) => c.name === 'bank_printed_reference')).toBe(true);
    expect(v4Cols.some((c) => c.name === 'skip_whatsapp')).toBe(true);
    expect(v4Cols.some((c) => c.name === 'whatsapp_template_mode')).toBe(true);
    expect(v4Tables).toContain('hidden_invoices');
    expect(v4Tables).toContain('invoice_cashier_requests');
    expect(v4Tables).toContain('cashier_settlements');
    expect(v4Tables).toContain('imported_statement_entries');
    const snapshots = readdirSync(backupsDir).filter((f) => f.startsWith('pre-migration-v1-') && f.endsWith('.sqlite'));
    expect(snapshots.length).toBe(1);
  });

  it('enforces exact RON amounts and rejects corrupted/truncated PDFs in PdfVerifier (5.1, D01, D02)', async () => {
    const dir = makeTempDir('pdf-strict');
    const validPdf = join(dir, 'valid.pdf');
    writeFileSync(validPdf, '%PDF-1.4\nbody\n%%EOF\n');

    const verifier = new PdfVerifier({
      extractTextFn: async () =>
        `Confirmare ${MUNTENIA_CONFERENCE_IBAN} De la RO49AAAA1B31007593840000 1.100,00 RON ENGIE/1234/F-100 ORD-99`
    });
    const wrongAmount = await verifier.verifyBankProof(validPdf, {
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      sourceIban: 'RO49AAAA1B31007593840000',
      amountBani: '10000',
      paymentReference: 'ENGIE/1234/F-100',
      bankOrderId: 'ORD-99'
    });
    expect(wrongAmount.valid).toBe(false);
    expect(wrongAmount.matchesAmount).toBe(false);

    const fakePdf = join(dir, 'fake.pdf');
    writeFileSync(fakePdf, 'not actually a pdf file at all');
    const fakeInspect = await verifier.inspectManualProof(fakePdf, {
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      amountBani: '10000',
      invoiceNumber: 'F-100'
    });
    expect(fakeInspect.hasTextLayer).toBe(false);
    expect(fakeInspect.contradictions.length).toBeGreaterThanOrEqual(1);
    expect(fakeInspect.requiresVisualConfirmation).toBe(true);

    const truncatedPdf = join(dir, 'truncated.pdf');
    writeFileSync(truncatedPdf, '%PDF-1.4\nbody without trailer marker');
    const truncInspect = await verifier.inspectManualProof(truncatedPdf, {
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      amountBani: '10000',
      invoiceNumber: 'F-100'
    });
    expect(truncInspect.hasTextLayer).toBe(false);
    expect(truncInspect.contradictions.length).toBeGreaterThanOrEqual(1);
    expect(truncInspect.requiresVisualConfirmation).toBe(true);
  });

  it('rejects concurrent orchestrator operations via mutex guard (Astra 3.8)', async () => {
    const dir = makeTempDir('mutex-guard');
    const store = new LedgerStore(join(dir, 'ledger.sqlite'));
    store.open();
    const vault = new SecretVault(dir, makeMockVault(true));
    vault.initAfterAppReady();
    vault.setGeorgeUserId('user1');
    store.upsertPortalAccount({ id: 'a1', label: 'M', email: 'p@m.ro', kind: 'biserici' });
    vault.setPortalPassword('a1', 'pw');
    store.createTransfer({
      id: 't-mutex',
      batchId: null,
      portalAccountId: 'a1',
      consumptionId: '1',
      invoiceId: '999',
      invoiceNumber: 'F-999',
      locationName: 'Titu',
      providerName: 'Furnizor',
      issueDate: '2026-12-01',
      amountBani: '1000',
      sourceIban: 'RO49AAAA1B31007593840000',
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: 'Furnizor/1234/F-999',
      referenceCompacted: false,
      status: 'DISCOVERED'
    });
    store.transitionTransfer('t-mutex', { status: 'USER_CONFIRMED' });
    store.transitionTransfer('t-mutex', { status: 'INITIATING' });
    store.transitionTransfer('t-mutex', {
      status: 'UNKNOWN_PENDING_RECONCILE',
      submittedAt: '2026-12-20T10:00:00.000Z',
      pushExpiresAt: '2026-12-20T10:05:00.000Z'
    });

    let releaseReconcile!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseReconcile = resolve;
    });
    const orchestrator = new PaymentOrchestrator({
      ledger: store,
      vault,
      archiveFs: new ArchiveFs({ userDataDir: dir, documentsDir: join(dir, 'docs') }),
      pdfVerifier: new PdfVerifier(),
      portalAdapter: { verifyInvoicePaidWithProof: vi.fn() } as unknown as IPortalAdapter,
      georgeAdapter: {
        reconcileOrder: async () => {
          await gate;
          return { outcome: 'still_unknown', messageRo: 'incert' };
        }
      } as unknown as IBcrGeorgeAdapter,
      manualAttachAdapter: {} as unknown as IManualAttachAdapter,
      whatsappMessenger: {} as unknown as IWhatsAppMessenger,
      selectorManifest: makeFakeManifestService(),
      redactor: new DiagnosticRedactor(),
      now: () => new Date('2026-12-25T10:00:00.000Z')
    });

    try {
      const first = orchestrator.autoReconcileTransfer('t-mutex');
      expect(orchestrator.isRunning()).toBe(true);
      await expect(
        orchestrator.manualResolveReconcile({
          transferId: 't-mutex',
          outcome: 'not_executed',
          userAttested: true
        })
      ).rejects.toThrow(/în desfășurare|rulează/i);
      releaseReconcile();
      await first;
      expect(orchestrator.isRunning()).toBe(false);
    } finally {
      store.close();
    }
  });
});
