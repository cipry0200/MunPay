import { createCipheriv, randomBytes, scryptSync } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MUNTENIA_CONFERENCE_BENEFICIARY,
  MUNTENIA_CONFERENCE_IBAN
} from '../src/shared/iban';
import { IPC_CHANNELS } from '../src/shared/ipc-contracts';
import type { SelectorManifest } from '../src/shared/selector-schema';
import type { CashierSettlement, InvoiceRecord } from '../src/shared/types';
import {
  DiagnosticRedactor,
  PaymentOrchestrator,
  PdfVerifier,
  PLACEHOLDER_IMPORTED_EMAIL,
  ReportsService
} from '../src/main/core';
import { registerIpcHandlers, type IpcHandlerDeps } from '../src/main/ipc/handlers';
import type {
  BackupPayloadV1,
  BackupPayloadV2,
  IBcrGeorgeAdapter,
  IManualAttachAdapter,
  IPortalAdapter,
  IWhatsAppMessenger
} from '../src/main/interfaces';
import {
  ArchiveFs,
  BackupCrypto,
  BACKUP_MAGIC_V1,
  LATEST_SCHEMA_VERSION,
  LedgerStore,
  SCHEMA_V1_DDL
} from '../src/main/storage';
import { SCHEMA_V4_TABLES_DDL, SCHEMA_V5_TABLES_DDL } from '../src/main/storage/ledger-schema';
import * as demoDataModule from '../src/renderer/src/demo/demoData';

const SYNTH_PASSPHRASE = 'Synth-V5-Backup-Pass-2026!';
const SYNTH_SOURCE_IBAN = 'RO49AAAA1B31007593840000';
const tempDirs: string[] = [];

function makeTempEnv(label = 'v5-hidden') {
  const rootDir = mkdtempSync(join(tmpdir(), `um-${label}-`));
  tempDirs.push(rootDir);
  const userDataDir = join(rootDir, 'userData');
  const documentsDir = join(rootDir, 'documents');
  const dbPath = join(userDataDir, 'ledger.sqlite');
  const archiveFs = new ArchiveFs({ userDataDir, documentsDir });
  const backupsDir = archiveFs.getBackupsDir();
  const ledger = new LedgerStore({ dbPath, backupsDir });
  ledger.open();
  const backupCrypto = new BackupCrypto(backupsDir, archiveFs);
  return { rootDir, userDataDir, documentsDir, dbPath, backupsDir, ledger, archiveFs, backupCrypto };
}

function makeMinimalValidPdf(marker: string): Buffer {
  return Buffer.from(
    `%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n% ${marker}\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n`,
    'utf8'
  );
}

function makeInvoice(
  overrides: Partial<InvoiceRecord> & {
    portalAccountId: string;
    consumptionId: string;
    invoiceId: string;
    invoiceNumber: string;
    sumaBani: string;
  }
): InvoiceRecord {
  const id = `${overrides.portalAccountId}:${overrides.consumptionId}:${overrides.invoiceId}`;
  const paidFlag = overrides.paidFlag ?? false;
  const isPaid = overrides.isPaid ?? paidFlag;
  const paidAmountBani = overrides.paidAmountBani ?? (isPaid ? overrides.sumaBani : '0');
  const remainingBani =
    overrides.remainingBani ?? (BigInt(overrides.sumaBani) - BigInt(paidAmountBani)).toString();

  return {
    id,
    portalAccountId: overrides.portalAccountId,
    consumptionId: overrides.consumptionId,
    invoiceId: overrides.invoiceId,
    locationName: overrides.locationName ?? 'Biserica Alfa (Sintetic)',
    providerName: overrides.providerName ?? 'Energie Muntenia SA',
    cif: overrides.cif ?? 'RO12345678',
    invoiceNumber: overrides.invoiceNumber,
    referintaConferinta: overrides.referintaConferinta ?? `REF-${overrides.invoiceId}`,
    issueDate: overrides.issueDate ?? '2026-12-05',
    dueDate: overrides.dueDate !== undefined ? overrides.dueDate : '2026-12-28',
    sumaBani: overrides.sumaBani,
    paidAmountBani,
    remainingBani,
    currencyId: overrides.currencyId ?? 'RON',
    paidFlag,
    paymentStatus: overrides.paymentStatus ?? (isPaid ? 1 : 0),
    isPaid,
    documentsBlobId: overrides.documentsBlobId ?? null,
    hasAttachment: overrides.hasAttachment ?? false,
    opNumber: overrides.opNumber ?? null,
    opDate: overrides.opDate ?? null,
    classification: overrides.classification ?? (isPaid ? 'PAID' : 'PAYABLE'),
    blockingReason: overrides.blockingReason ?? null,
    sharedSiblingLocations: overrides.sharedSiblingLocations ?? [],
    offsettingPairInvoiceIds: overrides.offsettingPairInvoiceIds ?? [],
    destinationIban: overrides.destinationIban ?? MUNTENIA_CONFERENCE_IBAN,
    payEnabled: overrides.payEnabled ?? true,
    activeTransferId: overrides.activeTransferId ?? null,
    activeTransferStatus: overrides.activeTransferStatus ?? null,
    updatedAt: overrides.updatedAt ?? '2026-12-10T10:00:00.000Z'
  };
}

function seedAccounts(ledger: LedgerStore): void {
  ledger.upsertPortalAccount({
    id: 'acc-church',
    label: 'District Sintetic Biserici',
    email: 'biserici@example.invalid',
    kind: 'biserici'
  });
  ledger.upsertLocationFromSync({
    portalAccountId: 'acc-church',
    consumptionId: 'loc-alfa',
    name: 'Biserica Alfa (Sintetic)',
    iban: MUNTENIA_CONFERENCE_IBAN,
    payEnabled: true,
    payOpEnabled: false,
    dashboardBalanceBani: '0',
    computedBalanceBani: '0',
    balanceReconciled: true,
    lastSyncAt: '2026-12-10T10:00:00.000Z',
    rule: 'BANK_TRANSFER'
  });
  ledger.updateLocationConfig('acc-church', 'loc-alfa', {
    rule: 'BANK_TRANSFER',
    cashierName: 'Andrei Test',
    cashierPhoneE164: '+40700000201',
    formality: 'tu',
    sendReimbursementTemplate: false
  });
  ledger.updateSettings({ defaultSourceIban: SYNTH_SOURCE_IBAN });
}

function seedLegacyDbAtVersion(dbPath: string, version: 1 | 2 | 3): void {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode=WAL;');
  db.exec('PRAGMA foreign_keys=ON;');
  db.exec(SCHEMA_V1_DDL);
  db.exec(`PRAGMA user_version = ${version};`);

  db.prepare(
    `INSERT INTO portal_accounts (id, label, email, kind, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(
    'legacy-acc',
    'Cont Vechi',
    'legacy@example.invalid',
    'biserici',
    '2026-01-01T00:00:00.000Z',
    '2026-01-01T00:00:00.000Z'
  );

  db.prepare(
    `INSERT INTO church_locations (
       portal_account_id, consumption_id, name, iban, pay_enabled, pay_op_enabled,
       rule, cashier_name, cashier_phone_e164, formality, send_reimbursement_template,
       dashboard_balance_bani, computed_balance_bani, balance_reconciled, updated_at
     ) VALUES (?, ?, ?, ?, 1, 0, 'BANK_TRANSFER', 'Ion Vechi', '+40700000999', 'tu', 0, 0, 0, 1, '2026-01-01T00:00:00.000Z')`
  ).run('legacy-acc', 'legacy-loc', 'Biserica Veche', MUNTENIA_CONFERENCE_IBAN);

  db.prepare(
    `INSERT INTO payment_transfers (
       id, portal_account_id, consumption_id, invoice_id, invoice_number,
       location_name, provider_name, issue_date, amount_bani, currency,
       source_iban, destination_iban, beneficiary_name, payment_reference,
       reference_compacted, status, bank_order_id, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'RON', ?, ?, ?, ?, 0, 'COMPLETED', ?, ?, ?)`
  ).run(
    'legacy-tr-1',
    'legacy-acc',
    'legacy-loc',
    'inv-old-1',
    'OLD-001',
    'Biserica Veche',
    'Furnizor Vechi',
    '2026-01-15',
    123456n,
    SYNTH_SOURCE_IBAN,
    MUNTENIA_CONFERENCE_IBAN,
    MUNTENIA_CONFERENCE_BENEFICIARY,
    'Furnizor/REF/OLD-001',
    'ORD-OLD-1',
    '2026-01-16T10:00:00.000Z',
    '2026-01-16T10:00:00.000Z'
  );
  db.close();
}

function encryptLegacyV1Backup(payload: BackupPayloadV1, passphrase: string, targetPath: string): void {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = scryptSync(passphrase, salt, 32, { N: 16384, r: 8, p: 1 });
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  const envelope = {
    magic: BACKUP_MAGIC_V1,
    kdf: 'scrypt',
    saltB64: salt.toString('base64'),
    ivB64: iv.toString('base64'),
    tagB64: tag.toString('base64'),
    ciphertextB64: ciphertext.toString('base64')
  };
  writeFileSync(targetPath, JSON.stringify(envelope, null, 2), 'utf8');
}

function makeFakeIpc(ledger: LedgerStore, archiveFs: ArchiveFs, backupCrypto: BackupCrypto) {
  const handlers = new Map<string, (event: unknown, payload: unknown) => Promise<unknown>>();
  const mainFrame = { id: 1 };
  const fakeEvent = { senderFrame: mainFrame };
  const fakeIpcMain = {
    handle: (channel: string, fn: (event: unknown, payload: unknown) => Promise<unknown>) => {
      handlers.set(channel, fn);
    },
    removeHandler: (channel: string) => {
      handlers.delete(channel);
    }
  };
  const deps = {
    ipcMain: fakeIpcMain,
    getMainWindow: () =>
      ({
        isDestroyed: () => false,
        webContents: { mainFrame, send: vi.fn() }
      }) as unknown as ReturnType<IpcHandlerDeps['getMainWindow']>,
    ledger,
    vault: {
      initAfterAppReady: () => {},
      isAvailable: () => true,
      needsReauth: () => false,
      setPortalPassword: () => {},
      getPortalPassword: () => null,
      hasPortalPassword: () => false,
      deletePortalPassword: () => {},
      setGeorgeUserId: () => {},
      getGeorgeUserId: () => '77001122',
      hasGeorgeUserId: () => true,
      clearGeorgeUserId: () => {}
    },
    archiveFs,
    backupCrypto,
    browserSupervisor: {
      discoverBrowser: () => ({
        found: false,
        browser: null,
        executablePath: null,
        channel: null,
        checkedPaths: []
      }),
      launchProfile: vi.fn(),
      closeProfile: vi.fn(),
      closeAll: vi.fn(),
      isProfileActive: () => false
    },
    manifestService: {
      getManifest: () => ({} as ReturnType<IpcHandlerDeps['manifestService']['getManifest']>),
      getSourceInfo: () => ({ version: '1.0.0', source: 'bundled' as const }),
      refreshFromRemote: async () => ({ updated: false, version: '1.0.0' }),
      verifyRawManifest: vi.fn()
    },
    portalAdapter: {} as IpcHandlerDeps['portalAdapter'],
    bankAdapter: {} as IpcHandlerDeps['bankAdapter'],
    whatsappMessenger: {} as IpcHandlerDeps['whatsappMessenger'],
    manualAttachAdapter: {} as IpcHandlerDeps['manualAttachAdapter'],
    orchestrator: {
      isRunning: () => false,
      getActiveBatch: () => null,
      requestStopAfterCurrent: vi.fn()
    } as unknown as IpcHandlerDeps['orchestrator'],
    redactor: {
      record: vi.fn(),
      redactString: (s: string) => s,
      buildReport: vi.fn()
    },
    reportsService: new ReportsService({ ledger }),
    appVersion: '0.3.0-test',
    osActions: {
      pickProofFile: async () => null,
      pickBackupSavePath: async () => null,
      pickBackupOpenPath: async () => null,
      openPath: async () => {},
      revealFile: () => {},
      openExternal: async () => {},
      writeClipboard: () => {},
      respondToCloseGuard: () => {}
    }
  } satisfies IpcHandlerDeps;

  registerIpcHandlers(deps);
  return { handlers, fakeEvent };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  }
});

describe('Schema v6 migrations (v1/v2/v3/v5 -> v6)', () => {
  it.each([1, 2, 3] as const)(
    'migrates real SQLite DB from v%i to v6 with pre-migration snapshot, hidden_invoices table, and skip_whatsapp column',
    (fromVer) => {
      const rootDir = mkdtempSync(join(tmpdir(), `um-mig-v${fromVer}-`));
      tempDirs.push(rootDir);
      const dbPath = join(rootDir, 'ledger.sqlite');
      const backupsDir = join(rootDir, 'backups');
      seedLegacyDbAtVersion(dbPath, fromVer);

      const ledger = new LedgerStore({ dbPath, backupsDir });
      ledger.open();

      const checkDb = new DatabaseSync(dbPath);
      const uvRow = checkDb.prepare('PRAGMA user_version').get() as { user_version: number };
      expect(Number(uvRow.user_version)).toBe(LATEST_SCHEMA_VERSION);
      expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(9);

      const tables = (
        checkDb
          .prepare("SELECT name FROM sqlite_master WHERE type='table'")
          .all() as Array<{ name: string }>
      ).map((t) => t.name);
      expect(tables).toContain('hidden_invoices');
      const cols = (
        checkDb.prepare('PRAGMA table_info(payment_transfers)').all() as Array<{ name: string }>
      ).map((c) => c.name);
      expect(cols).toContain('skip_whatsapp');
      expect(cols).toContain('whatsapp_template_mode');
      expect(cols).toContain('bank_verified_at');
      expect(cols).toContain('bank_status_evidence');
      checkDb.close();

      const snaps = readdirSync(backupsDir).filter((f) => f.startsWith(`pre-migration-v${fromVer}-`));
      expect(snaps.length).toBeGreaterThanOrEqual(1);

      expect(ledger.getTransfer('legacy-tr-1')?.amountBani).toBe('123456');
      expect(ledger.getPortalAccount('legacy-acc')?.email).toBe('legacy@example.invalid');

      ledger.close();
    }
  );

  it('migrates v5 DB idempotently to v6, creates pre-migration-v5 snapshot, preserves hidden invoices, and backfills skip_whatsapp', () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'um-mig-v5-'));
    tempDirs.push(rootDir);
    const dbPath = join(rootDir, 'ledger.sqlite');
    const backupsDir = join(rootDir, 'backups');

    // Construct a real v5 DB (without skip_whatsapp column)
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode=WAL;');
    db.exec('PRAGMA foreign_keys=ON;');
    // Strip skip_whatsapp from payment_transfers DDL to simulate real pre-v6 schema
    db.exec(SCHEMA_V1_DDL.replace(/skip_whatsapp\s+INTEGER\s+NOT\s+NULL\s+DEFAULT\s+0,?\s*/i, ''));
    db.exec(SCHEMA_V4_TABLES_DDL);
    db.exec(SCHEMA_V5_TABLES_DDL);
    db.exec('PRAGMA user_version = 5;');

    db.prepare(
      `INSERT INTO portal_accounts (id, label, email, kind, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run('acc-v5', 'Cont V5', 'v5@example.invalid', 'biserici', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
    db.prepare(
      `INSERT INTO hidden_invoices (portal_account_id, consumption_id, invoice_id, reason, hidden_at)
       VALUES (?, ?, ?, ?, ?)`
    ).run('acc-v5', 'loc-v5', 'inv-hid-v5', 'Acoperită din avans', '2026-12-02T00:00:00.000Z');
    db.prepare(
      `INSERT INTO payment_transfers (
         id, portal_account_id, consumption_id, invoice_id, invoice_number,
         location_name, provider_name, issue_date, amount_bani, currency,
         source_iban, destination_iban, beneficiary_name, payment_reference,
         reference_compacted, status, bank_order_id, whatsapp_mode, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'RON', ?, ?, ?, ?, 0, 'COMPLETED', ?, 'skipped_user', ?, ?)`
    ).run(
      'tr-v5-skip',
      'acc-v5',
      'loc-v5',
      'inv-skip-v5',
      'V5-001',
      'Biserica V5',
      'Energie',
      '2026-12-01',
      15000n,
      SYNTH_SOURCE_IBAN,
      MUNTENIA_CONFERENCE_IBAN,
      MUNTENIA_CONFERENCE_BENEFICIARY,
      'REF-V5-1',
      'ORD-V5-1',
      '2026-12-02T10:00:00.000Z',
      '2026-12-02T10:00:00.000Z'
    );
    db.close();

    // First open: migrates v5 -> v6
    const ledger1 = new LedgerStore({ dbPath, backupsDir });
    ledger1.open();
    expect(ledger1.getTransfer('tr-v5-skip')?.skipWhatsApp).toBe(true);
    expect(ledger1.getTransfer('tr-v5-skip')?.whatsappMode).toBe('skipped_user');
    expect(ledger1.listHiddenInvoices!()).toHaveLength(1);
    expect(ledger1.listHiddenInvoices!()[0]!.invoiceId).toBe('inv-hid-v5');
    ledger1.close();

    const snaps = readdirSync(backupsDir).filter((f) => f.startsWith('pre-migration-v5-'));
    expect(snaps).toHaveLength(1);

    // Second open: idempotent (no duplicate snapshot, values intact)
    const ledger2 = new LedgerStore({ dbPath, backupsDir });
    ledger2.open();
    expect(ledger2.getTransfer('tr-v5-skip')?.skipWhatsApp).toBe(true);
    expect(ledger2.listHiddenInvoices!()).toHaveLength(1);
    ledger2.close();
    expect(readdirSync(backupsDir).filter((f) => f.startsWith('pre-migration-v5-'))).toHaveLength(1);
  });

  it('migrates v6 DB idempotently to v7, creates pre-migration-v6 snapshot, preserves skip_whatsapp + hidden_invoices, and adds whatsapp_template_mode', () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'um-mig-v6-'));
    tempDirs.push(rootDir);
    const dbPath = join(rootDir, 'ledger.sqlite');
    const backupsDir = join(rootDir, 'backups');

    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode=WAL;');
    db.exec('PRAGMA foreign_keys=ON;');
    db.exec(SCHEMA_V1_DDL.replace(/whatsapp_template_mode\s+TEXT,?\s*/i, ''));
    db.exec(SCHEMA_V4_TABLES_DDL);
    db.exec(SCHEMA_V5_TABLES_DDL);
    db.exec('PRAGMA user_version = 6;');

    db.prepare(
      `INSERT INTO portal_accounts (id, label, email, kind, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run('acc-v6', 'Cont V6', 'v6@example.invalid', 'biserici', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
    db.prepare(
      `INSERT INTO hidden_invoices (portal_account_id, consumption_id, invoice_id, reason, hidden_at)
       VALUES (?, ?, ?, ?, ?)`
    ).run('acc-v6', 'loc-v6', 'inv-hid-v6', 'Biserică inactivă', '2026-12-02T00:00:00.000Z');
    db.prepare(
      `INSERT INTO payment_transfers (
         id, portal_account_id, consumption_id, invoice_id, invoice_number,
         location_name, provider_name, issue_date, amount_bani, currency,
         source_iban, destination_iban, beneficiary_name, payment_reference,
         reference_compacted, status, bank_order_id, whatsapp_mode, skip_whatsapp, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'RON', ?, ?, ?, ?, 0, 'COMPLETED', ?, 'skipped_user', 1, ?, ?)`
    ).run(
      'tr-v6-skip',
      'acc-v6',
      'loc-v6',
      'inv-skip-v6',
      'V6-001',
      'Biserica V6',
      'Energie',
      '2026-12-01',
      25000n,
      SYNTH_SOURCE_IBAN,
      MUNTENIA_CONFERENCE_IBAN,
      MUNTENIA_CONFERENCE_BENEFICIARY,
      'REF-V6-1',
      'ORD-V6-1',
      '2026-12-02T10:00:00.000Z',
      '2026-12-02T10:00:00.000Z'
    );
    db.close();

    const ledger1 = new LedgerStore({ dbPath, backupsDir });
    ledger1.open();
    expect(ledger1.getTransfer('tr-v6-skip')?.skipWhatsApp).toBe(true);
    expect(ledger1.getTransfer('tr-v6-skip')?.whatsappTemplateMode).toBeNull();
    expect(ledger1.listHiddenInvoices!()).toHaveLength(1);
    ledger1.close();

    const snaps = readdirSync(backupsDir).filter((f) => f.startsWith('pre-migration-v6-'));
    expect(snaps).toHaveLength(1);

    const ledger2 = new LedgerStore({ dbPath, backupsDir });
    ledger2.open();
    expect(ledger2.getTransfer('tr-v6-skip')?.skipWhatsApp).toBe(true);
    expect(ledger2.listHiddenInvoices!()).toHaveLength(1);
    ledger2.close();
    expect(readdirSync(backupsDir).filter((f) => f.startsWith('pre-migration-v6-'))).toHaveLength(1);
  });
});

describe('Hidden invoices lifecycle, guards, reports & backup persistence', () => {
  it('persists hidden state across sync, excludes from reports, hard-blocks prepareBatch, protects active transfers via IPC, and roundtrips in V2 backup', async () => {
    const src = makeTempEnv('hidden-src');
    seedAccounts(src.ledger);

    const invHidden = makeInvoice({
      portalAccountId: 'acc-church',
      consumptionId: 'loc-alfa',
      invoiceId: 'hid-1',
      invoiceNumber: 'HID-101',
      referintaConferinta: 'REFH101',
      issueDate: '2026-12-10',
      sumaBani: '15000'
    });
    const invVisible = makeInvoice({
      portalAccountId: 'acc-church',
      consumptionId: 'loc-alfa',
      invoiceId: 'vis-1',
      invoiceNumber: 'VIS-202',
      referintaConferinta: 'REFV202',
      issueDate: '2026-12-12',
      sumaBani: '25000'
    });
    const invUnknown = makeInvoice({
      portalAccountId: 'acc-church',
      consumptionId: 'loc-alfa',
      invoiceId: 'unk-1',
      invoiceNumber: 'UNK-303',
      referintaConferinta: 'REFU303',
      issueDate: '2026-12-14',
      sumaBani: '35000'
    });
    const invPartialPdf = makeInvoice({
      portalAccountId: 'acc-church',
      consumptionId: 'loc-alfa',
      invoiceId: 'ppdf-1',
      invoiceNumber: 'PPDF-404',
      referintaConferinta: 'REFP404',
      issueDate: '2026-12-15',
      sumaBani: '45000'
    });
    src.ledger.replaceInvoicesForAccount('acc-church', [
      invHidden,
      invVisible,
      invUnknown,
      invPartialPdf
    ]);

    // Seed blocking active transfers
    src.ledger.createTransfer({
      id: 'tr-unk',
      batchId: null,
      portalAccountId: 'acc-church',
      consumptionId: 'loc-alfa',
      invoiceId: 'unk-1',
      invoiceNumber: 'UNK-303',
      locationName: invUnknown.locationName,
      providerName: invUnknown.providerName,
      issueDate: invUnknown.issueDate,
      amountBani: '35000',
      sourceIban: SYNTH_SOURCE_IBAN,
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: 'REFU303',
      referenceCompacted: false,
      status: 'INITIATING'
    });
    src.ledger.transitionTransfer('tr-unk', {
      status: 'UNKNOWN_PENDING_RECONCILE',
      submittedAt: '2026-12-14T10:00:00.000Z',
      pushExpiresAt: '2026-12-14T10:05:00.000Z'
    });

    src.ledger.createTransfer({
      id: 'tr-ppdf',
      batchId: null,
      portalAccountId: 'acc-church',
      consumptionId: 'loc-alfa',
      invoiceId: 'ppdf-1',
      invoiceNumber: 'PPDF-404',
      locationName: invPartialPdf.locationName,
      providerName: invPartialPdf.providerName,
      issueDate: invPartialPdf.issueDate,
      amountBani: '45000',
      sourceIban: SYNTH_SOURCE_IBAN,
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: 'REFP404',
      referenceCompacted: false,
      status: 'AWAITING_BIOMETRIC_PAY'
    });
    src.ledger.transitionTransfer('tr-ppdf', {
      status: 'GEORGE_CONFIRMED',
      bankOrderId: 'ORD-PPDF-1',
      bankConfirmedAt: '2026-12-15T10:00:00.000Z'
    });
    src.ledger.transitionTransfer('tr-ppdf', {
      status: 'PARTIAL_FAILED_PDF'
    });

    const { handlers, fakeEvent } = makeFakeIpc(src.ledger, src.archiveFs, src.backupCrypto);

    // IPC invoice:setHidden refuses hiding UNKNOWN_PENDING_RECONCILE & PARTIAL_FAILED_PDF
    await expect(
      handlers.get(IPC_CHANNELS.invoiceSetHidden)!(fakeEvent, {
        invoiceRecordId: invUnknown.id,
        hidden: true,
        reason: 'test'
      })
    ).rejects.toThrow(/plată activă sau în curs de verificare/i);
    await expect(
      handlers.get(IPC_CHANNELS.invoiceSetHidden)!(fakeEvent, {
        invoiceRecordId: invPartialPdf.id,
        hidden: true,
        reason: 'test'
      })
    ).rejects.toThrow(/plată activă sau în curs de verificare/i);

    // Hide safe unpaid invoice via IPC
    await handlers.get(IPC_CHANNELS.invoiceSetHidden)!(fakeEvent, {
      invoiceRecordId: invHidden.id,
      hidden: true,
      reason: 'Acoperită din avans'
    });
    expect(src.ledger.getInvoiceByRecordId(invHidden.id)?.isHidden).toBe(true);
    expect(src.ledger.getInvoiceByRecordId(invHidden.id)?.hiddenReason).toBe('Acoperită din avans');

    // Persists across replaceInvoicesForAccount sync
    src.ledger.replaceInvoicesForAccount('acc-church', [
      invHidden,
      invVisible,
      invUnknown,
      invPartialPdf
    ]);
    expect(src.ledger.getInvoiceByRecordId(invHidden.id)?.isHidden).toBe(true);

    // Excluded from ReportsService on both axes
    const reports = new ReportsService({ ledger: src.ledger });
    const invAxis = reports.generateReport({ axis: 'invoice_month', month: '2026-12' });
    expect(invAxis.rows.some((r) => r.invoiceRecordId === invHidden.id)).toBe(false);
    expect(invAxis.rows.some((r) => r.invoiceRecordId === invVisible.id)).toBe(true);

    const payAxis = reports.generateReport({ axis: 'payment_date' });
    expect(payAxis.rows.some((r) => r.invoiceRecordId === invHidden.id)).toBe(false);

    // Hard-blocked in PaymentOrchestrator.prepareBatch
    const orchestrator = new PaymentOrchestrator({
      ledger: src.ledger,
      vault: {
        initAfterAppReady: () => {},
        isAvailable: () => true,
        needsReauth: () => false,
        setPortalPassword: () => {},
        getPortalPassword: () => null,
        hasPortalPassword: () => false,
        deletePortalPassword: () => {},
        setGeorgeUserId: () => {},
        getGeorgeUserId: () => '77001122',
        hasGeorgeUserId: () => true,
        clearGeorgeUserId: () => {}
      },
      archiveFs: src.archiveFs,
      portalAdapter: {} as IPortalAdapter,
      georgeAdapter: {} as IBcrGeorgeAdapter,
      manualAttachAdapter: {} as IManualAttachAdapter,
      whatsappMessenger: {} as IWhatsAppMessenger,
      pdfVerifier: new PdfVerifier(),
      selectorManifest: {
        getManifest: () =>
          ({ george: { referenceMaxLen: 70 } }) as unknown as SelectorManifest,
        getSourceInfo: () => ({ version: '1.0.0', source: 'bundled' }),
        refreshFromRemote: async () => ({ updated: false, version: '1.0.0' }),
        verifyRawManifest: () => ({} as SelectorManifest)
      },
      redactor: new DiagnosticRedactor()
    });

    const previews = orchestrator.prepareBatch([invHidden.id, invVisible.id]);
    const hidPreview = previews.find((p) => p.invoiceRecordId === invHidden.id)!;
    const visPreview = previews.find((p) => p.invoiceRecordId === invVisible.id)!;
    expect(hidPreview.hardBlocks.some((b) => /ascunsă/i.test(b))).toBe(true);
    expect(visPreview.hardBlocks).toEqual([]);

    // Backup V2 export/restore preserves hiddenInvoices
    const bkpFile = join(src.rootDir, 'hidden-v5.muntenia-backup');
    const exp = src.backupCrypto.exportEncrypted(src.ledger, SYNTH_PASSPHRASE, bkpFile, {
      mode: 'full',
      archiveFs: src.archiveFs
    });
    expect(exp.exported).toBe(true);

    const dst = makeTempEnv('hidden-dst');
    dst.backupCrypto.importEncryptedMerge(dst.ledger, SYNTH_PASSPHRASE, bkpFile, {
      archiveFs: dst.archiveFs
    });
    const restoredHidden = dst.ledger.listHiddenInvoices!();
    expect(restoredHidden).toHaveLength(1);
    expect(restoredHidden[0]!.invoiceId).toBe('hid-1');
    expect(restoredHidden[0]!.reason).toBe('Acoperită din avans');

    // Syncing invoices on dst joins restored hidden flag automatically
    dst.ledger.replaceInvoicesForAccount('acc-church', [invHidden, invVisible]);
    expect(dst.ledger.getInvoiceByRecordId(invHidden.id)?.isHidden).toBe(true);

    // Un-hiding restores visibility & reports cleanly
    await handlers.get(IPC_CHANNELS.invoiceSetHidden)!(fakeEvent, {
      invoiceRecordId: invHidden.id,
      hidden: false
    });
    expect(src.ledger.getInvoiceByRecordId(invHidden.id)?.isHidden).toBe(false);
    const afterUnhide = reports.generateReport({ axis: 'invoice_month', month: '2026-12' });
    expect(afterUnhide.rows.some((r) => r.invoiceRecordId === invHidden.id)).toBe(true);
    expect(
      orchestrator.prepareBatch([invHidden.id])[0]!.hardBlocks.some((b) => /ascunsă/i.test(b))
    ).toBe(false);

    src.ledger.close();
    dst.ledger.close();
  });
});

describe('Imported account reconnect, backup backwards compatibility & divergent-settlement guard', () => {
  it('reconnects imported placeholder account preserving FKs and rejects non-placeholder accounts', () => {
    const src = makeTempEnv('reconn-src');
    seedAccounts(src.ledger);
    const inv = makeInvoice({
      portalAccountId: 'acc-church',
      consumptionId: 'loc-alfa',
      invoiceId: 'rc-1',
      invoiceNumber: 'RC-101',
      sumaBani: '12000'
    });
    src.ledger.replaceInvoicesForAccount('acc-church', [inv]);

    const pdfSrc = join(src.rootDir, 'rc1.pdf');
    writeFileSync(pdfSrc, makeMinimalValidPdf('RC-1'));
    const archived = src.archiveFs.archiveProofPdf({
      sourceFilePath: pdfSrc,
      issueDate: inv.issueDate,
      locationName: inv.locationName,
      providerName: inv.providerName,
      invoiceNumber: inv.invoiceNumber,
      bankOrderId: 'ORD-RC1'
    });
    src.ledger.createTransfer({
      id: 'tr-rc-1',
      batchId: null,
      portalAccountId: 'acc-church',
      consumptionId: 'loc-alfa',
      invoiceId: 'rc-1',
      invoiceNumber: 'RC-101',
      locationName: inv.locationName,
      providerName: inv.providerName,
      issueDate: inv.issueDate,
      amountBani: '12000',
      sourceIban: SYNTH_SOURCE_IBAN,
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: 'REF-RC1',
      referenceCompacted: false,
      status: 'COMPLETED',
      bankOrderId: 'ORD-RC1',
      archivedPdfPath: archived.archivedPath,
      pdfSha256: archived.sha256,
      pdfSizeBytes: archived.sizeBytes
    });

    const bkpPath = join(src.rootDir, 'reconn.muntenia-backup');
    src.backupCrypto.exportEncrypted(src.ledger, SYNTH_PASSPHRASE, bkpPath, {
      mode: 'full',
      archiveFs: src.archiveFs
    });

    const dst = makeTempEnv('reconn-dst');
    dst.backupCrypto.importEncryptedMerge(dst.ledger, SYNTH_PASSPHRASE, bkpPath, {
      archiveFs: dst.archiveFs
    });

    expect(dst.ledger.getPortalAccount('acc-church')?.email).toBe(PLACEHOLDER_IMPORTED_EMAIL);
    expect(dst.ledger.getSettings().postRestoreSyncRequired).toBe(true);
    expect(existsSync(dst.ledger.getTransfer('tr-rc-1')!.archivedPdfPath!)).toBe(true);

    const reconnected = dst.ledger.reconnectImportedPortalAccount!({
      portalAccountId: 'acc-church',
      label: 'District Reconectat',
      email: 'reconectat@example.invalid'
    });
    expect(reconnected.email).toBe('reconectat@example.invalid');
    expect(dst.ledger.listLocations('acc-church')).toHaveLength(1);
    expect(dst.ledger.getTransfer('tr-rc-1')?.portalAccountId).toBe('acc-church');

    expect(() =>
      dst.ledger.reconnectImportedPortalAccount!({
        portalAccountId: 'acc-church',
        label: 'Alt nume',
        email: 'alt@example.invalid'
      })
    ).toThrow();

    src.ledger.close();
    dst.ledger.close();
  });

  it('keeps V1/V2-v3 backup compatibility and blocks divergent-history cashier settlements at storage layer', () => {
    const compat = makeTempEnv('compat');

    // Legacy V1 backup
    const v1File = join(compat.rootDir, 'legacy.v1.muntenia-backup');
    const v1Payload: BackupPayloadV1 = {
      formatVersion: 1,
      exportedAt: '2026-06-01T10:00:00.000Z',
      settings: { defaultSourceIban: SYNTH_SOURCE_IBAN },
      locations: [
        {
          portalAccountId: 'v1-acc',
          consumptionId: 'v1-loc',
          name: 'Biserica V1',
          iban: MUNTENIA_CONFERENCE_IBAN,
          payEnabled: true,
          payOpEnabled: false,
          rule: 'BANK_TRANSFER',
          cashierName: 'Casier V1',
          cashierPhoneE164: '+40700000111',
          formality: 'tu',
          sendReimbursementTemplate: false,
          dashboardBalanceBani: '0',
          computedBalanceBani: '0',
          balanceReconciled: true,
          lastSyncAt: '2026-06-01T09:00:00.000Z',
          updatedAt: '2026-06-01T09:00:00.000Z'
        }
      ],
      transfers: []
    };
    encryptLegacyV1Backup(v1Payload, SYNTH_PASSPHRASE, v1File);
    expect(
      compat.backupCrypto.importEncryptedMerge(compat.ledger, SYNTH_PASSPHRASE, v1File, {
        archiveFs: compat.archiveFs
      }).imported
    ).toBe(true);
    expect(compat.ledger.getLocation('v1-acc', 'v1-loc')?.name).toBe('Biserica V1');

    // Legacy V2-v3 backup
    const v3File = join(compat.rootDir, 'legacy.v3.muntenia-backup');
    const v3Payload: BackupPayloadV2 = {
      formatVersion: 2,
      schemaVersion: 3,
      mode: 'metadata_only',
      exportedAt: '2026-09-01T10:00:00.000Z',
      settings: { defaultSourceLabel: 'Cont V3' },
      locations: [
        {
          portalAccountId: 'v3-acc',
          consumptionId: 'v3-loc',
          name: 'Biserica V3',
          iban: MUNTENIA_CONFERENCE_IBAN,
          payEnabled: true,
          payOpEnabled: false,
          rule: 'TRACK_ADVANCE',
          cashierName: 'Casier V3',
          cashierPhoneE164: '+40700000222',
          formality: 'dumneavoastra',
          sendReimbursementTemplate: true,
          dashboardBalanceBani: '0',
          computedBalanceBani: '0',
          balanceReconciled: true,
          lastSyncAt: '2026-09-01T09:00:00.000Z',
          updatedAt: '2026-09-01T09:00:00.000Z'
        }
      ],
      transfers: [],
      documents: []
    };
    compat.backupCrypto.encryptToFile(v3Payload, SYNTH_PASSPHRASE, v3File);
    expect(
      compat.backupCrypto.importEncryptedMerge(compat.ledger, SYNTH_PASSPHRASE, v3File, {
        archiveFs: compat.archiveFs
      }).imported
    ).toBe(true);
    expect(compat.ledger.getLocation('v3-acc', 'v3-loc')?.name).toBe('Biserica V3');

    // Storage-layer divergent-history settlement conflict guard
    const envA = makeTempEnv('div-a');
    const envB = makeTempEnv('div-b');
    seedAccounts(envA.ledger);
    seedAccounts(envB.ledger);
    const inv107 = makeInvoice({
      portalAccountId: 'acc-church',
      consumptionId: 'loc-alfa',
      invoiceId: 'div-107',
      invoiceNumber: 'DIV-107',
      sumaBani: '107'
    });
    envA.ledger.replaceInvoicesForAccount('acc-church', [inv107]);
    envB.ledger.replaceInvoicesForAccount('acc-church', [inv107]);

    const makeRawSettlement = (id: string): CashierSettlement => ({
      id,
      portalAccountId: 'acc-church',
      consumptionId: 'loc-alfa',
      locationName: inv107.locationName,
      kind: 'advance_from_cashier',
      reversesSettlementId: null,
      method: 'cash',
      totalAmountBani: '107',
      settledAt: '2026-12-20',
      reference: '',
      note: 'legacy storage fixture',
      allocations: [
        {
          id: `${id}-alloc`,
          settlementId: id,
          invoiceRecordId: inv107.id,
          invoiceId: inv107.invoiceId,
          invoiceNumber: inv107.invoiceNumber,
          amountBani: '107'
        }
      ],
      createdAt: '2026-12-20T10:00:00.000Z'
    });
    envA.ledger.createCashierSettlement!(makeRawSettlement('uuid-a'));
    envB.ledger.createCashierSettlement!(makeRawSettlement('uuid-b'));

    const backupA = join(envA.rootDir, 'div-a.muntenia-backup');
    envA.backupCrypto.exportEncrypted(envA.ledger, SYNTH_PASSPHRASE, backupA, {
      mode: 'full',
      archiveFs: envA.archiveFs
    });

    const preview = envB.backupCrypto.previewImport!(envB.ledger, SYNTH_PASSPHRASE, backupA, {
      archiveFs: envB.archiveFs
    });
    expect(preview.hasBlockingConflicts).toBe(true);
    expect(preview.conflicts.some((c) => c.reason === 'cashier_settlement_divergent')).toBe(true);

    expect(() =>
      envB.backupCrypto.importEncryptedMerge(envB.ledger, SYNTH_PASSPHRASE, backupA, {
        archiveFs: envB.archiveFs
      })
    ).toThrow(/DIV-107|divergent|conflict/i);

    expect(envB.ledger.listCashierSettlements!()).toHaveLength(1);
    expect(envB.ledger.listCashierSettlements!()[0]!.id).toBe('uuid-b');

    const bEntries = readdirSync(envB.backupsDir);
    expect(bEntries.some((f) => f.startsWith('pre-restore-'))).toBe(true);
    expect(bEntries.some((f) => f.startsWith('restore-staging-'))).toBe(false);

    compat.ledger.close();
    envA.ledger.close();
    envB.ledger.close();
  });
});

describe('Isolated Demo bundle & Zero AI SDKs check', () => {
  it('validates synthetic demo bundle structure safely', () => {
    const factory =
      (demoDataModule as Record<string, unknown>).createDemoBundle ??
      (demoDataModule as Record<string, unknown>).createInitialDemoBundle;
    expect(typeof factory).toBe('function');

    const bundle = (factory as () => Record<string, unknown>)();
    expect(bundle).toBeTruthy();
    const snapshot = bundle.snapshot as {
      portalAccounts: unknown[];
      locations: unknown[];
      invoices: unknown[];
    };
    expect(Array.isArray(snapshot.portalAccounts)).toBe(true);
    expect(snapshot.portalAccounts.length).toBeGreaterThan(0);
    expect(Array.isArray(snapshot.locations)).toBe(true);
    expect(snapshot.locations.length).toBeGreaterThan(0);
    expect(Array.isArray(snapshot.invoices)).toBe(true);
    expect(snapshot.invoices.length).toBeGreaterThan(0);
  });

  it('guarantees package.json contains zero AI SDK dependencies', () => {
    const pkgRaw = readFileSync(join(process.cwd(), 'package.json'), 'utf8');
    const pkg = JSON.parse(pkgRaw) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const allDeps = [
      ...Object.keys(pkg.dependencies ?? {}),
      ...Object.keys(pkg.devDependencies ?? {})
    ];
    const forbiddenPatterns = [
      /^openai$/i,
      /^@anthropic-ai\//i,
      /^@google\/generative-ai$/i,
      /^@google\/genai$/i,
      /^ai$/i,
      /^langchain$/i,
      /^@langchain\//i,
      /^ollama$/i,
      /^cohere-ai$/i,
      /^@mistralai\//i,
      /^@huggingface\//i
    ];
    expect(allDeps.filter((dep) => forbiddenPatterns.some((re) => re.test(dep)))).toEqual([]);
  });

  it('aligns package.json version with demoData diagnostic appVersion at 0.6.1-beta.1', () => {
    const pkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')) as {
      version: string;
    };
    const buildDemoDiag = (demoDataModule as Record<string, unknown>).buildDemoDiagnostics as
      | ((browser: unknown) => { appVersion: string })
      | undefined;
    expect(pkg.version).toBe('0.6.1-beta.1');
    if (typeof buildDemoDiag === 'function') {
      const diag = buildDemoDiag({
        found: true,
        browser: 'chrome',
        executablePath: '/opt/demo/chrome',
        channel: 'chrome',
        checkedPaths: []
      });
      expect(diag.appVersion).toBe(pkg.version);
    } else {
      const demoSrc = readFileSync(
        join(process.cwd(), 'src/renderer/src/demo/demoData.ts'),
        'utf8'
      );
      expect(demoSrc).toContain(`appVersion: '${pkg.version}'`);
    }
  });
});
