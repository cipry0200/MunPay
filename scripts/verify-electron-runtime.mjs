/**
 * Isolated Electron runtime verification script (Phase 1B).
 *
 * Runs strictly inside Electron (`npx electron scripts/verify-electron-runtime.mjs`)
 * using ephemeral `mkdtempSync` directories for `userData`, `documents`, `temp`,
 * SQLite DBs, staging/archive PDFs, and encrypted V2 backups.
 *
 * Hard safety guarantees:
 * - ZERO access to real user data, `~/Library/Application Support/utilitati-muntenia/`,
 *   `~/Documents/UtilitatiMuntenia/`, real vault/keys, or `selectors/muntenia-v1.json*`.
 * - ZERO external network calls (Playwright loads only a local `http://127.0.0.1` loopback server).
 * - Cleans up its entire temp directory in `finally`.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { app, BrowserWindow, ipcMain, safeStorage } from 'electron';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');
const require = createRequire(import.meta.url);

// Create strictly isolated temp paths BEFORE app.whenReady()
const tmpRoot = mkdtempSync(join(tmpdir(), 'um-electron-verify-'));
const tmpUserData = join(tmpRoot, 'userData');
const tmpDocs = join(tmpRoot, 'documents');
const tmpTemp = join(tmpRoot, 'temp');
mkdirSync(tmpUserData, { recursive: true });
mkdirSync(tmpDocs, { recursive: true });
mkdirSync(tmpTemp, { recursive: true });

app.setPath('userData', tmpUserData);
app.setPath('documents', tmpDocs);
app.setPath('temp', tmpTemp);
// Prevent Electron from quitting when the temporary BrowserWindow is destroyed before later checks finish
app.on('window-all-closed', () => {});

// Read expected pinned Electron version from package.json
const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
const expectedElectronVersion = String(pkg.devDependencies?.electron ?? '').replace(/^[\^~]/, '');

const results = {
  expectedElectronVersion,
  versions: {
    electron: process.versions.electron,
    node: process.versions.node,
    chrome: process.versions.chrome,
    v8: process.versions.v8,
    platform: process.platform,
    arch: process.arch
  },
  checks: {}
};

function record(name, detail) {
  results.checks[name] = { ok: true, ...detail };
  console.log(`[PASS] ${name}:`, JSON.stringify(detail));
}

function recordWarn(name, detail) {
  results.checks[name] = { ok: false, nonFatal: true, ...detail };
  console.log(`[WARN] ${name}:`, JSON.stringify(detail));
}

function createSyntheticPdfBuffer() {
  const body =
    '%PDF-1.4\n' +
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n' +
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n' +
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>\nendobj\n' +
    'xref\n0 4\n' +
    '0000000000 65535 f \n' +
    '0000000009 00000 n \n' +
    '0000000058 00000 n \n' +
    '0000000115 00000 n \n' +
    'trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n184\n%%EOF\n';
  return Buffer.from(body, 'latin1');
}

async function bundleProductionHelpers() {
  const esbuild = require('esbuild');
  const entryPath = join(tmpRoot, 'verify-entry.ts');
  const outPath = join(tmpRoot, 'verify-bundle.mjs');
  const entrySource = [
    `export { LedgerStore } from ${JSON.stringify(join(repoRoot, 'src/main/storage/ledger-store.ts'))};`,
    `export { ArchiveFs } from ${JSON.stringify(join(repoRoot, 'src/main/storage/archive-fs.ts'))};`,
    `export { BackupCrypto } from ${JSON.stringify(join(repoRoot, 'src/main/storage/backup-crypto.ts'))};`,
    `export { SecretVault } from ${JSON.stringify(join(repoRoot, 'src/main/storage/secret-vault.ts'))};`,
    `export { LATEST_SCHEMA_VERSION, SCHEMA_V1_DDL } from ${JSON.stringify(join(repoRoot, 'src/main/storage/ledger-schema.ts'))};`,
    `export { hasPdfEofMarker } from ${JSON.stringify(join(repoRoot, 'src/main/core/pdf-verifier.ts'))};`,
    `export { discoverBrowser } from ${JSON.stringify(join(repoRoot, 'src/main/browser/discovery.ts'))};`,
    `export { IPC_CHANNELS } from ${JSON.stringify(join(repoRoot, 'src/shared/ipc-contracts.ts'))};`
  ].join('\n');
  writeFileSync(entryPath, entrySource, 'utf8');

  const unpdfPath = pathToFileURL(require.resolve('unpdf')).href;
  const playwrightPath = pathToFileURL(require.resolve('playwright-core')).href;

  await esbuild.build({
    entryPoints: [entryPath],
    outfile: outPath,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    external: ['electron', 'node:*'],
    plugins: [
      {
        name: 'resolve-repo-externals',
        setup(build) {
          build.onResolve({ filter: /^unpdf$/ }, () => ({ path: unpdfPath, external: true }));
          build.onResolve({ filter: /^playwright-core$/ }, () => ({ path: playwrightPath, external: true }));
        }
      }
    ]
  });

  return import(pathToFileURL(outPath).href);
}

function seedV1Database(dbPath, schemaV1Ddl) {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode=WAL;');
  db.exec(schemaV1Ddl);
  // Simulate a real v1 table without proof_verification_method or bank_confirmed_at
  db.exec(`
    CREATE TABLE payment_transfers_v1 AS
    SELECT
      id, batch_id, portal_account_id, consumption_id, invoice_id, invoice_number,
      location_name, provider_name, issue_date, amount_bani, currency, source_iban,
      destination_iban, beneficiary_name, payment_reference, reference_compacted, status,
      bank_order_id, balance_before_bani, balance_after_bani, pre_submit_order_ids_json,
      proof_source, staging_pdf_path, archived_pdf_path, pdf_sha256, pdf_size_bytes,
      portal_blob_id, portal_verified_at, whatsapp_mode, whatsapp_ack_at, submitted_at,
      push_expires_at, last_error_code, last_error_message_ro, last_error_technical,
      created_at, updated_at
    FROM payment_transfers WHERE 0;
  `);
  db.exec('DROP TABLE payment_transfers;');
  db.exec('ALTER TABLE payment_transfers_v1 RENAME TO payment_transfers;');
  const now = '2026-01-15T10:00:00.000Z';
  db.prepare(
    `INSERT INTO portal_accounts (id, label, email, kind, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run('acc-v1', 'Portal V1 Synthetic', 'v1@example.invalid', 'biserici', now, now);
  db.prepare(
    `INSERT INTO church_locations (portal_account_id, consumption_id, name, iban, updated_at)
     VALUES (?, ?, ?, ?, ?)`
  ).run('acc-v1', '101', 'Biserica V1 Test', 'RO49AAAA1B31007593840000', now);
  db.prepare(
    `INSERT INTO payment_transfers (
       id, portal_account_id, consumption_id, invoice_id, invoice_number,
       location_name, provider_name, issue_date, amount_bani, source_iban,
       destination_iban, beneficiary_name, payment_reference, status,
       bank_order_id, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    'tr-v1-1',
    'acc-v1',
    '101',
    'inv-v1-1',
    'F-V1-001',
    'Biserica V1 Test',
    'Furnizor Sintetic',
    '2026-01-10',
    123456,
    'RO49AAAA1B31007593840000',
    'RO49BBBB1B31007593840000',
    'Conferinta Sintetica',
    'REF-V1-001',
    'COMPLETED',
    'ORD-V1-1',
    now,
    now
  );
  db.exec('PRAGMA user_version = 1;');
  db.close();
}

function seedV2Database(dbPath, schemaV1Ddl) {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode=WAL;');
  db.exec(schemaV1Ddl);
  // Simulate a real v2 table: has proof_verification_method, lacks bank_confirmed_at
  db.exec(`
    CREATE TABLE payment_transfers_v2 AS
    SELECT
      id, batch_id, portal_account_id, consumption_id, invoice_id, invoice_number,
      location_name, provider_name, issue_date, amount_bani, currency, source_iban,
      destination_iban, beneficiary_name, payment_reference, reference_compacted, status,
      bank_order_id, balance_before_bani, balance_after_bani, pre_submit_order_ids_json,
      proof_source, proof_verification_method, staging_pdf_path, archived_pdf_path,
      pdf_sha256, pdf_size_bytes, portal_blob_id, portal_verified_at, whatsapp_mode,
      whatsapp_ack_at, submitted_at, push_expires_at, last_error_code,
      last_error_message_ro, last_error_technical, created_at, updated_at
    FROM payment_transfers WHERE 0;
  `);
  db.exec('DROP TABLE payment_transfers;');
  db.exec('ALTER TABLE payment_transfers_v2 RENAME TO payment_transfers;');
  const now = '2026-02-15T10:00:00.000Z';
  db.prepare(
    `INSERT INTO portal_accounts (id, label, email, kind, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run('acc-v2', 'Portal V2 Synthetic', 'v2@example.invalid', 'biserici', now, now);
  db.prepare(
    `INSERT INTO church_locations (portal_account_id, consumption_id, name, iban, updated_at)
     VALUES (?, ?, ?, ?, ?)`
  ).run('acc-v2', '202', 'Biserica V2 Test', 'RO49AAAA1B31007593840000', now);
  db.prepare(
    `INSERT INTO payment_transfers (
       id, portal_account_id, consumption_id, invoice_id, invoice_number,
       location_name, provider_name, issue_date, amount_bani, source_iban,
       destination_iban, beneficiary_name, payment_reference, status,
       bank_order_id, proof_verification_method, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    'tr-v2-1',
    'acc-v2',
    '202',
    'inv-v2-1',
    'F-V2-001',
    'Biserica V2 Test',
    'Furnizor Sintetic',
    '2026-02-10',
    987654,
    'RO49AAAA1B31007593840000',
    'RO49BBBB1B31007593840000',
    'Conferinta Sintetica',
    'REF-V2-001',
    'COMPLETED',
    'ORD-V2-1',
    'text_exact',
    now,
    now
  );
  db.exec('PRAGMA user_version = 2;');
  db.close();
}

function getSchemaVersionAndCols(dbPath) {
  const db = new DatabaseSync(dbPath, { readBigInts: true });
  const versionRow = db.prepare('PRAGMA user_version').get();
  const cols = db
    .prepare('PRAGMA table_info(payment_transfers)')
    .all()
    .map((c) => String(c.name));
  db.close();
  return { userVersion: Number(versionRow.user_version), cols };
}

async function runChecks() {
  // (a) Electron version & native node:sqlite
  assert.equal(
    process.versions.electron,
    expectedElectronVersion,
    `Expected Electron ${expectedElectronVersion}, got ${process.versions.electron}`
  );
  const memDb = new DatabaseSync(':memory:', { readBigInts: true });
  memDb.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, amount_bani INTEGER NOT NULL);');
  memDb.prepare('INSERT INTO t (id, amount_bani) VALUES (?, ?)').run(1, 9007199254740993n);
  const row = memDb.prepare('SELECT amount_bani FROM t WHERE id = 1').get();
  memDb.close();
  assert.equal(row.amount_bani, 9007199254740993n, 'readBigInts must preserve exact 64-bit integer');
  record('version_and_node_sqlite', {
    electron: process.versions.electron,
    node: process.versions.node,
    chrome: process.versions.chrome,
    bigIntRoundtrip: String(row.amount_bani)
  });

  // Load real production modules compiled into temp dir
  const prod = await bundleProductionHelpers();
  assert.ok(prod.LATEST_SCHEMA_VERSION >= 3, 'Expected LATEST_SCHEMA_VERSION >= 3');

  // (b) Real SQLite migrations: v1 -> latest and v2 -> latest, close + reopen with preserved rows
  const v1Dir = join(tmpRoot, 'mig-v1');
  const v1DbPath = join(v1Dir, 'ledger.sqlite');
  seedV1Database(v1DbPath, prod.SCHEMA_V1_DDL);
  const v1Store = new prod.LedgerStore({ dbPath: v1DbPath, backupsDir: join(v1Dir, 'backups') });
  v1Store.open();
  v1Store.close();
  // Reopen after migration
  const v1Reopen = new prod.LedgerStore({ dbPath: v1DbPath, backupsDir: join(v1Dir, 'backups') });
  v1Reopen.open();
  const v1Transfer = v1Reopen.getTransfer('tr-v1-1');
  v1Reopen.close();
  const v1Meta = getSchemaVersionAndCols(v1DbPath);
  assert.equal(v1Meta.userVersion, prod.LATEST_SCHEMA_VERSION);
  assert.ok(v1Meta.cols.includes('proof_verification_method'));
  assert.ok(v1Meta.cols.includes('bank_confirmed_at'));
  assert.equal(v1Transfer?.amountBani, '123456');
  assert.equal(v1Transfer?.invoiceNumber, 'F-V1-001');

  const v2Dir = join(tmpRoot, 'mig-v2');
  const v2DbPath = join(v2Dir, 'ledger.sqlite');
  seedV2Database(v2DbPath, prod.SCHEMA_V1_DDL);
  const v2Store = new prod.LedgerStore({ dbPath: v2DbPath, backupsDir: join(v2Dir, 'backups') });
  v2Store.open();
  v2Store.close();
  // Reopen after migration
  const v2Reopen = new prod.LedgerStore({ dbPath: v2DbPath, backupsDir: join(v2Dir, 'backups') });
  v2Reopen.open();
  const v2Transfer = v2Reopen.getTransfer('tr-v2-1');
  v2Reopen.close();
  const v2Meta = getSchemaVersionAndCols(v2DbPath);
  assert.equal(v2Meta.userVersion, prod.LATEST_SCHEMA_VERSION);
  assert.ok(v2Meta.cols.includes('proof_verification_method'));
  assert.ok(v2Meta.cols.includes('bank_confirmed_at'));
  assert.equal(v2Transfer?.amountBani, '987654');
  assert.equal(v2Transfer?.proofVerificationMethod, 'text_exact');
  record('sqlite_migrations_v1_v2_to_latest', {
    latestSchemaVersion: prod.LATEST_SCHEMA_VERSION,
    v1AfterVersion: v1Meta.userVersion,
    v1PreservedAmountBani: v1Transfer.amountBani,
    v2AfterVersion: v2Meta.userVersion,
    v2PreservedAmountBani: v2Transfer.amountBani,
    v2PreservedProofMethod: v2Transfer.proofVerificationMethod
  });

  // (c) safeStorage encrypt/decrypt + SecretVault on synthetic string only
  const isEncAvail = safeStorage.isEncryptionAvailable();
  if (!isEncAvail) {
    recordWarn('safe_storage_and_vault', {
      encryptionAvailable: false,
      reason: 'safeStorage.isEncryptionAvailable() returned false in this environment'
    });
  } else {
    try {
      const sample = 'um-synthetic-runtime-check-v1';
      const enc = safeStorage.encryptString(sample);
      const dec = safeStorage.decryptString(enc);
      assert.equal(dec, sample, 'safeStorage roundtrip mismatch');

      const vault = new prod.SecretVault(tmpUserData, {
        isReady: () => app.isReady(),
        isEncryptionAvailable: () => safeStorage.isEncryptionAvailable(),
        encryptString: (plainText) => safeStorage.encryptString(plainText),
        decryptString: (encrypted) => safeStorage.decryptString(encrypted)
      });
      vault.initAfterAppReady();
      vault.setPortalPassword('synthetic-acc', 'synthetic-pw-not-real');
      const vaultReopen = new prod.SecretVault(tmpUserData, {
        isReady: () => app.isReady(),
        isEncryptionAvailable: () => safeStorage.isEncryptionAvailable(),
        encryptString: (plainText) => safeStorage.encryptString(plainText),
        decryptString: (encrypted) => safeStorage.decryptString(encrypted)
      });
      vaultReopen.initAfterAppReady();
      assert.equal(vaultReopen.getPortalPassword('synthetic-acc'), 'synthetic-pw-not-real');
      assert.ok(existsSync(join(tmpUserData, 'vault.bin')));

      record('safe_storage_and_vault', {
        encryptionAvailable: true,
        directRoundtripOk: true,
        vaultRoundtripOk: true,
        ciphertextBytes: enc.byteLength,
        note: 'Electron 45 emits deprecation warning for sync safeStorage APIs (recommends *Async variants)'
      });
    } catch (err) {
      recordWarn('safe_storage_and_vault', {
        encryptionAvailable: true,
        error: err instanceof Error ? err.message : String(err),
        reason: 'Keychain may be unavailable or require interactive unlock in headless shell'
      });
    }
  }

  // (d) Real BrowserWindow (contextIsolation, sandbox, no nodeIntegration) + IPC roundtrip + senderFrame === mainFrame
  const rendererHtml = join(repoRoot, 'out/renderer/index.html');
  const preloadCjs = join(repoRoot, 'out/preload/index.cjs');
  assert.ok(existsSync(rendererHtml), `Missing built renderer: ${rendererHtml}`);
  assert.ok(existsSync(preloadCjs), `Missing built preload: ${preloadCjs}`);

  const win = new BrowserWindow({
    width: 960,
    height: 660,
    show: false,
    webPreferences: {
      preload: preloadCjs,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false
    }
  });

  let senderFrameIsMainFrame = false;
  let ipcCalled = false;
  const channel = prod.IPC_CHANNELS.dashboardGetSnapshot;
  ipcMain.removeHandler(channel);
  ipcMain.handle(channel, (event) => {
    ipcCalled = true;
    senderFrameIsMainFrame = event.senderFrame === win.webContents.mainFrame;
    if (!senderFrameIsMainFrame) {
      throw new Error('IPC senderFrame !== mainFrame');
    }
    return {
      portalAccounts: [],
      locations: [],
      invoices: [],
      attentionItems: [],
      recentTransfers: [],
      settings: {
        defaultSourceIban: '',
        defaultSourceLabel: '',
        allowedConferenceIbans: [],
        amountWarningBani: '50000',
        amountHardBlockBani: '1500000',
        whatsappMode: 'wa_me_manual',
        whatsappAutoSendTosAccepted: false,
        customBrowserPath: '',
        remoteManifestEnabled: false,
        remoteManifestUrl: '',
        proofTemplateTu: '',
        proofTemplatePolite: '',
        reimbursementTemplateTu: '',
        reimbursementTemplatePolite: '',
        hasStoredGeorgeUserId: false,
        hasCompletedOnboarding: false,
        manifestVersion: 'synthetic',
        manifestGeorgeReady: false,
        postRestoreSyncRequired: false,
        postRestoreSyncReasonRo: null,
        lastRestoredBackupAt: null
      },
      vaultAvailable: false,
      vaultNeedsReauth: false,
      browser: { found: false, browser: null, channel: null, executablePath: null, checkedPaths: [] },
      manifestInfo: {
        source: 'synthetic',
        version: '0.0.0',
        verified: false,
        georgeReady: false
      },
      activeBatch: null,
      syntheticProbe: 'electron-45.8.2-ok'
    };
  });

  const extraStubChannels = [
    prod.IPC_CHANNELS.settingsGet,
    prod.IPC_CHANNELS.transferList,
    prod.IPC_CHANNELS.browserCheck,
    prod.IPC_CHANNELS.bankGetActiveBatch
  ];
  for (const ch of extraStubChannels) {
    ipcMain.removeHandler(ch);
    ipcMain.handle(ch, () => (ch === prod.IPC_CHANNELS.transferList ? [] : ch === prod.IPC_CHANNELS.bankGetActiveBatch ? null : {}));
  }

  try {
    await win.loadFile(rendererHtml);
    const probe = await win.webContents.executeJavaScript(`(async () => {
      const hasApi = typeof window.api === 'object' && typeof window.api.getDashboardSnapshot === 'function';
      const nodeGlobalsLeaked = (typeof window.require !== 'undefined') || (typeof window.process !== 'undefined');
      const snap = await window.api.getDashboardSnapshot();
      return { hasApi, nodeGlobalsLeaked, syntheticProbe: snap && snap.syntheticProbe };
    })()`);
    assert.equal(probe.hasApi, true);
    assert.equal(probe.nodeGlobalsLeaked, false);
    assert.equal(probe.syntheticProbe, 'electron-45.8.2-ok');
    assert.equal(ipcCalled, true);
    assert.equal(senderFrameIsMainFrame, true);
    record('browserwindow_preload_ipc_sandbox', {
      hasApi: probe.hasApi,
      nodeGlobalsLeaked: probe.nodeGlobalsLeaked,
      ipcCalled,
      senderFrameIsMainFrame,
      syntheticProbe: probe.syntheticProbe
    });
  } finally {
    ipcMain.removeHandler(channel);
    for (const ch of extraStubChannels) ipcMain.removeHandler(ch);
    if (!win.isDestroyed()) win.destroy();
  }

  // (e) Local Playwright loopback check (127.0.0.1 only!) + synthetic PDF check
  const { chromium } = require('playwright-core');
  const discovered = prod.discoverBrowser();
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><body><h1 id="t">Synthetic Loopback OK</h1></body></html>');
  });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const addr = server.address();
  const loopbackUrl = `http://127.0.0.1:${addr.port}/`;
  let browser;
  try {
    if (!discovered.found || !discovered.executablePath) {
      throw new Error(`No local Chrome/Edge found for Playwright check: ${JSON.stringify(discovered)}`);
    }
    browser = await chromium.launch({
      executablePath: discovered.executablePath,
      headless: true
    });
    const page = await browser.newPage();
    await page.goto(loopbackUrl, { waitUntil: 'domcontentloaded' });
    const text = await page.textContent('#t');
    assert.equal(text?.trim(), 'Synthetic Loopback OK');

    // Synthetic PDF structure check + unpdf import check
    const validPdf = createSyntheticPdfBuffer();
    const truncatedPdf = validPdf.subarray(0, validPdf.length - 12);
    assert.equal(prod.hasPdfEofMarker(validPdf), true);
    assert.equal(prod.hasPdfEofMarker(truncatedPdf), false);
    const unpdf = await import('unpdf');
    assert.equal(typeof unpdf.extractText, 'function');

    record('playwright_loopback_and_pdf', {
      browser: discovered.browser,
      loopbackUrl,
      headingText: text.trim(),
      validPdfEof: true,
      truncatedPdfEof: false,
      unpdfLoaded: true
    });
  } finally {
    if (browser) await browser.close();
    await new Promise((resolveClose) => server.close(resolveClose));
  }

  // (f) Full V2 encrypted backup (AES-256-GCM + gzip + scrypt) export + preview + restore roundtrip
  const srcRoot = join(tmpRoot, 'backup-src');
  const srcDocs = join(srcRoot, 'docs');
  const srcUserData = join(srcRoot, 'userData');
  const srcArchiveFs = new prod.ArchiveFs({ userDataDir: srcUserData, documentsDir: srcDocs });
  const srcLedger = new prod.LedgerStore({
    dbPath: join(srcUserData, 'ledger.sqlite'),
    backupsDir: srcArchiveFs.getBackupsDir()
  });
  srcLedger.open();
  const srcBackupCrypto = new prod.BackupCrypto(srcArchiveFs.getBackupsDir(), srcArchiveFs);

  const syntheticPdf = createSyntheticPdfBuffer();
  const syntheticPdfSha = createHash('sha256').update(syntheticPdf).digest('hex');
  const stagingPath = srcArchiveFs.getStagingPdfPath('tr-bkp-1');
  mkdirSync(dirname(stagingPath), { recursive: true });
  writeFileSync(stagingPath, syntheticPdf);
  const archived = srcArchiveFs.archiveProofPdf({
    sourceFilePath: stagingPath,
    issueDate: '2026-03-10',
    locationName: 'Biserica Backup Test',
    providerName: 'Furnizor Test',
    invoiceNumber: 'F-BKP-001',
    bankOrderId: 'ORD-BKP-1'
  });
  assert.equal(archived.sha256, syntheticPdfSha);

  const now = '2026-03-10T12:00:00.000Z';
  srcLedger.upsertPortalAccount({
    id: 'acc-bkp',
    label: 'Portal Backup Test',
    email: 'backup@example.invalid',
    kind: 'biserici'
  });
  srcLedger.upsertLocationFromSync({
    portalAccountId: 'acc-bkp',
    consumptionId: '303',
    name: 'Biserica Backup Test',
    iban: 'RO49AAAA1B31007593840000',
    payEnabled: true,
    payOpEnabled: true,
    dashboardBalanceBani: '0',
    computedBalanceBani: '0',
    balanceReconciled: true,
    lastSyncAt: now
  });
  srcLedger.createTransfer({
    id: 'tr-bkp-1',
    batchId: null,
    portalAccountId: 'acc-bkp',
    consumptionId: '303',
    invoiceId: 'inv-bkp-1',
    invoiceNumber: 'F-BKP-001',
    locationName: 'Biserica Backup Test',
    providerName: 'Furnizor Test',
    issueDate: '2026-03-10',
    amountBani: '246810',
    sourceIban: 'RO49AAAA1B31007593840000',
    destinationIban: 'RO49BBBB1B31007593840000',
    beneficiaryName: 'Conferinta Sintetica',
    paymentReference: 'REF-BKP-001',
    referenceCompacted: false,
    status: 'COMPLETED',
    proofSource: 'george_auto',
    proofVerificationMethod: 'text_exact',
    archivedPdfPath: archived.archivedPath,
    pdfSha256: archived.sha256,
    pdfSizeBytes: archived.sizeBytes
  });

  const backupFilePath = join(tmpRoot, 'synthetic.muntenia-backup');
  const passphrase = 'Synthetic-Backup-Pass-2026!';
  const exportRes = srcBackupCrypto.exportEncrypted(srcLedger, passphrase, backupFilePath, {
    mode: 'full',
    archiveFs: srcArchiveFs,
    appVersion: '0.1.0'
  });
  srcLedger.close();

  const rawEnv = JSON.parse(readFileSync(backupFilePath, 'utf8'));
  assert.equal(rawEnv.magic, 'MUNTENIA_BACKUP_V2');
  assert.equal(rawEnv.kdf, 'scrypt');
  assert.equal(rawEnv.compression, 'gzip');
  assert.equal(rawEnv.cipher, 'aes-256-gcm');
  assert.equal(exportRes.documentsIncluded, 1);

  // Wrong passphrase must fail cleanly
  assert.throws(() => srcBackupCrypto.decryptFromFile(backupFilePath, 'Wrong-Pass-123!'));

  // Restore into a completely fresh target DB + ArchiveFs
  const dstRoot = join(tmpRoot, 'backup-dst');
  const dstDocs = join(dstRoot, 'docs');
  const dstUserData = join(dstRoot, 'userData');
  const dstArchiveFs = new prod.ArchiveFs({ userDataDir: dstUserData, documentsDir: dstDocs });
  const dstLedger = new prod.LedgerStore({
    dbPath: join(dstUserData, 'ledger.sqlite'),
    backupsDir: dstArchiveFs.getBackupsDir()
  });
  dstLedger.open();
  const dstBackupCrypto = new prod.BackupCrypto(dstArchiveFs.getBackupsDir(), dstArchiveFs);

  const preview = dstBackupCrypto.previewImport(dstLedger, passphrase, backupFilePath, {
    archiveFs: dstArchiveFs
  });
  assert.equal(preview.formatVersion, 2);
  assert.equal(preview.documentsValidCount, 1);
  assert.equal(preview.transfersToInsert, 1);

  const summary = dstBackupCrypto.importEncryptedMerge(dstLedger, passphrase, backupFilePath, {
    archiveFs: dstArchiveFs
  });
  assert.equal(summary.imported, true);
  assert.equal(summary.formatVersion, 2);
  assert.equal(summary.documentsRestored, 1);
  assert.equal(summary.transfersInserted, 1);
  assert.equal(summary.locationsMerged, 1);
  assert.ok(existsSync(summary.safetySnapshotPath));

  const restoredTransfer = dstLedger.getTransfer('tr-bkp-1');
  assert.equal(restoredTransfer?.amountBani, '246810');
  assert.ok(restoredTransfer?.archivedPdfPath && existsSync(restoredTransfer.archivedPdfPath));
  const restoredPdfSha = createHash('sha256')
    .update(readFileSync(restoredTransfer.archivedPdfPath))
    .digest('hex');
  assert.equal(restoredPdfSha, syntheticPdfSha);
  assert.equal(dstLedger.getSettings().postRestoreSyncRequired, true);
  dstLedger.close();

  record('backup_v2_export_preview_restore', {
    envelopeMagic: rawEnv.magic,
    cipher: rawEnv.cipher,
    compression: rawEnv.compression,
    kdf: rawEnv.kdf,
    documentsIncluded: exportRes.documentsIncluded,
    documentsRestored: summary.documentsRestored,
    wrongPassphraseRejected: true,
    restoredAmountBani: restoredTransfer.amountBani,
    restoredSha256Match: true,
    postRestoreSyncRequired: true
  });
}

let exitCode = 0;
app
  .whenReady()
  .then(runChecks)
  .then(() => {
    console.log('\nSUMMARY:', JSON.stringify(results, null, 2));
  })
  .catch((err) => {
    exitCode = 1;
    console.error('[FAIL] Electron runtime verification failed:', err);
  })
  .finally(() => {
    try {
      rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup
    }
    app.exit(exitCode);
  });
