import { generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrowserContext, Page } from 'playwright-core';
import {
  BrowserProfileLockedError,
  BrowserSessionSupervisor,
  ManifestVerificationError,
  SelectorManifestService,
  buildCleanStockChromeArgs,
  classifyBrowserLaunchError,
  discoverBrowser,
  reconcileProfileLock,
  type CleanStockBrowserHandle
} from '../src/main/browser';
import {
  BannedBankActionError,
  BcrGeorgeAdapter,
  ManualAttachAdapter,
  ManualProofValidationError,
  MunteniaEUtilitatiAdapter,
  Phase0SelectorsPendingError,
  PortalUploadError,
  WhatsAppMessenger,
  annotateSharedSiblings,
  assertNotBannedAction,
  assertNotBannedSelector,
  buildCookieHeader,
  buildPrintFooterTemplate,
  buildPrintPdfParams,
  deriveUploadMonth,
  detectDuplicateInBubbles,
  evaluateSigningScreenState,
  extractDrIdFromDataCy,
  extractTransferAccountIdFromHref,
  headerMatchesPhoneDigits,
  isGeorgePostLoginUrl,
  isValidPdfBuffer,
  sanitizeGeorgeUserId,
  matchesInvalidNumberText,
  mergeSetCookieHeaders,
  parseConsumptionPageHtml,
  parseDashboardHtml,
  parseDashboardInfoRawJson,
  verifyOfficialModalDom,
  type PortalCookie,
  type PortalCookieStore
} from '../src/main/adapters';
import type {
  IArchiveFs,
  IBrowserSessionSupervisor,
  IPdfVerifier,
  IPortalAdapter,
  ISelectorManifestService,
  ManagedBrowserSession
} from '../src/main/interfaces';
import type { InvoiceRecord, ManualPdfInspection, PortalAccount } from '../src/shared/types';
import type { SelectorManifest } from '../src/shared/selector-schema';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `um-test-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

const SAMPLE_PORTAL_ACCOUNT: PortalAccount = {
  id: 'acc-1',
  label: 'Biserici Muntenia',
  email: 'pastor@example.ro',
  kind: 'biserici',
  hasStoredPassword: true,
  lastSyncAt: null,
  lastAnafSyncAt: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z'
};

const SAMPLE_INVOICE: InvoiceRecord = {
  id: 'acc-1:101:555',
  portalAccountId: 'acc-1',
  consumptionId: '101',
  invoiceId: '555',
  locationName: 'Biserica Speranța',
  providerName: 'ENGIE ROMANIA S.A.',
  cif: 'RO13093222',
  invoiceNumber: 'ENG-2026-001',
  referintaConferinta: '1234',
  issueDate: '2026-10-15',
  dueDate: '2026-11-30',
  sumaBani: '3820',
  paidAmountBani: '0',
  remainingBani: '3820',
  currencyId: 'RON',
  paidFlag: false,
  paymentStatus: 0,
  isPaid: false,
  documentsBlobId: null,
  hasAttachment: true,
  opNumber: null,
  opDate: null,
  classification: 'PAYABLE',
  blockingReason: null,
  sharedSiblingLocations: [],
  offsettingPairInvoiceIds: [],
  destinationIban: 'RO98RNCB0074029236240001',
  payEnabled: true,
  activeTransferId: null,
  activeTransferStatus: null,
  updatedAt: '2026-12-01T00:00:00.000Z'
};

describe('SelectorManifestService (Ed25519 + strict passive-only schema)', () => {
  it('accepts bundled selectors/muntenia-v1.json v1.1.0 with valid Ed25519 signature and live George data-cy selectors', () => {
    const svc = new SelectorManifestService({
      bundledManifestPath: resolve(process.cwd(), 'selectors/muntenia-v1.json')
    });
    const manifest = svc.getManifest();
    expect(manifest.manifestVersion).toBe('1.1.0');
    expect(manifest.george.phase0Pending).toBe(false);
    expect(manifest.george.beneficiaryMaxLen).toBe(35);
    expect(manifest.george.referenceMaxLen).toBe(140);
    expect(manifest.george.modalDownloadPdfButton).toBe('button[data-cy="download-button"]');
    expect(manifest.george.transactionRedoButtonBanned).toBe('button[data-cy="redo-button"]');
    expect(svc.getSourceInfo()).toEqual({ version: '1.1.0', source: 'bundled' });
  });

  it('rejects tampered signature and tampered manifest JSON', () => {
    const svc = new SelectorManifestService({
      bundledManifestPath: resolve(process.cwd(), 'selectors/muntenia-v1.json')
    });
    const raw = readFileSync(resolve(process.cwd(), 'selectors/muntenia-v1.json'), 'utf8');
    const sig = readFileSync(resolve(process.cwd(), 'selectors/muntenia-v1.json.sig'), 'utf8').trim();

    // Tampered manifest content
    const tamperedJson = raw.replace('1.1.0', '9.9.9');
    expect(() => svc.verifyRawManifest(tamperedJson, sig)).toThrow(ManifestVerificationError);

    // Tampered signature byte
    const sigBuf = Buffer.from(sig, 'base64');
    sigBuf[0] = (sigBuf[0] ?? 0) ^ 0xff;
    expect(() => svc.verifyRawManifest(raw, sigBuf.toString('base64'))).toThrow(ManifestVerificationError);
  });

  it('rejects JS/URL injection or unknown keys even with a valid Ed25519 signature', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const pubPem = publicKey.export({ format: 'pem', type: 'spki' }).toString();
    const privPem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();

    const baseManifest = JSON.parse(
      readFileSync(resolve(process.cwd(), 'selectors/muntenia-v1.json'), 'utf8')
    ) as Record<string, unknown>;

    const dir = makeTempDir('manifest');
    const validRaw = JSON.stringify(baseManifest);
    const validSig = sign(null, Buffer.from(validRaw, 'utf8'), privPem).toString('base64');
    const mPath = join(dir, 'm.json');
    const sPath = join(dir, 'm.json.sig');
    writeFileSync(mPath, validRaw);
    writeFileSync(sPath, validSig);

    const svc = new SelectorManifestService({
      bundledManifestPath: mPath,
      bundledSignaturePath: sPath,
      publicKeyPem: pubPem
    });

    // Inject javascript: selector and sign it with valid key
    const badJs = structuredClone(baseManifest) as SelectorManifest;
    badJs.portal.loginEmailInput = 'javascript:alert(1)';
    const badJsRaw = JSON.stringify(badJs);
    const badJsSig = sign(null, Buffer.from(badJsRaw, 'utf8'), privPem).toString('base64');
    expect(() => svc.verifyRawManifest(badJsRaw, badJsSig)).toThrow(ManifestVerificationError);

    // Inject URL inside selector string
    const badUrl = structuredClone(baseManifest) as SelectorManifest;
    badUrl.portal.loginSubmitButton = 'https://evil.example/steal';
    const badUrlRaw = JSON.stringify(badUrl);
    const badUrlSig = sign(null, Buffer.from(badUrlRaw, 'utf8'), privPem).toString('base64');
    expect(() => svc.verifyRawManifest(badUrlRaw, badUrlSig)).toThrow(ManifestVerificationError);

    // Inject unknown IBAN override field
    const badKey = structuredClone(baseManifest) as Record<string, unknown>;
    badKey.overrideIban = 'RO00EVIL0000000000000000';
    const badKeyRaw = JSON.stringify(badKey);
    const badKeySig = sign(null, Buffer.from(badKeyRaw, 'utf8'), privPem).toString('base64');
    expect(() => svc.verifyRawManifest(badKeyRaw, badKeySig)).toThrow(ManifestVerificationError);
  });
});

describe('Browser discovery, policy classification, and PID lock cleanup', () => {
  it('prefers msedge on Windows and chrome on macOS, honoring customPath override', () => {
    const winRes = discoverBrowser({
      platform: 'win32',
      homeDir: 'C:\\Users\\Pastor',
      env: {
        'ProgramFiles(x86)': 'C:\\Program Files (x86)',
        ProgramFiles: 'C:\\Program Files',
        LOCALAPPDATA: 'C:\\Users\\Pastor\\AppData\\Local'
      },
      fileExists: (p) => p.includes('msedge.exe') || p.includes('chrome.exe')
    });
    expect(winRes.found).toBe(true);
    expect(winRes.browser).toBe('msedge');

    const macRes = discoverBrowser({
      platform: 'darwin',
      homeDir: '/Users/pastor',
      fileExists: (p) => p.includes('Google Chrome') || p.includes('Microsoft Edge')
    });
    expect(macRes.found).toBe(true);
    expect(macRes.browser).toBe('chrome');

    const customRes = discoverBrowser({
      platform: 'darwin',
      customPath: '/opt/custom/chrome',
      fileExists: (p) => p === '/opt/custom/chrome'
    });
    expect(customRes.found).toBe(true);
    expect(customRes.browser).toBe('custom');
    expect(customRes.executablePath).toBe('/opt/custom/chrome');
  });

  it('classifies RemoteDebuggingAllowed=0 / EACCES errors as policy blocks suggesting manual attach', () => {
    const cls1 = classifyBrowserLaunchError(new Error('RemoteDebuggingAllowed policy is set to 0'));
    expect(cls1.code).toBe('POLICY_OR_AV_BLOCKED');
    expect(cls1.isPolicyBlocked).toBe(true);
    expect(cls1.suggestManualAttach).toBe(true);

    const cls2 = classifyBrowserLaunchError(new Error('spawn EACCES'));
    expect(cls2.code).toBe('POLICY_OR_AV_BLOCKED');
    expect(cls2.suggestManualAttach).toBe(true);
  });

  it('cleans stale SingletonLock/SingletonSocket ONLY when recorded PID is dead', () => {
    const dir = makeTempDir('lock-dead');
    writeFileSync(join(dir, 'SingletonLock'), 'stale');
    writeFileSync(join(dir, 'SingletonSocket'), 'stale');
    writeFileSync(
      join(dir, '.app-lock.json'),
      JSON.stringify({ pid: 999999, profile: 'muntenia-portal', browserKind: 'chrome', startedAt: '2026-01-01T00:00:00Z' })
    );

    const deadRes = reconcileProfileLock(dir, () => false);
    expect(deadRes.cleanedStaleLocks).toBe(true);
    expect(deadRes.stalePid).toBe(999999);
    expect(existsSync(join(dir, 'SingletonLock'))).toBe(false);
    expect(existsSync(join(dir, 'SingletonSocket'))).toBe(false);
    expect(existsSync(join(dir, '.app-lock.json'))).toBe(false);

    // Live PID must NOT be deleted and must throw BrowserProfileLockedError
    const liveDir = makeTempDir('lock-live');
    writeFileSync(join(liveDir, 'SingletonLock'), 'active');
    writeFileSync(
      join(liveDir, '.app-lock.json'),
      JSON.stringify({ pid: process.pid, profile: 'muntenia-portal', browserKind: 'chrome', startedAt: '2026-01-01T00:00:00Z' })
    );
    expect(() => reconcileProfileLock(liveDir, () => true)).toThrow(BrowserProfileLockedError);
    expect(existsSync(join(liveDir, 'SingletonLock'))).toBe(true);

    // Missing .app-lock.json must NEVER touch SingletonLock
    const foreignDir = makeTempDir('lock-foreign');
    writeFileSync(join(foreignDir, 'SingletonLock'), 'personal-browser');
    const foreignRes = reconcileProfileLock(foreignDir, () => false);
    expect(foreignRes.cleanedStaleLocks).toBe(false);
    expect(existsSync(join(foreignDir, 'SingletonLock'))).toBe(true);
  });

  it('launches persistent context with ignoreDefaultArgs [--enable-automation] and no TCP debugging port', async () => {
    const userDataDir = makeTempDir('supervisor');
    let capturedOptions: Record<string, unknown> | undefined;

    const fakePage = {
      isClosed: () => false
    } as unknown as Page;

    const fakeContext = {
      pages: () => [fakePage],
      newPage: async () => fakePage,
      browser: () => null,
      once: () => undefined,
      close: async () => undefined
    } as unknown as BrowserContext;

    const supervisor = new BrowserSessionSupervisor({
      userDataDir,
      discoverOptions: {
        platform: 'darwin',
        fileExists: (p) => p.includes('Google Chrome')
      },
      launcher: async (_dir, options) => {
        capturedOptions = options as Record<string, unknown>;
        return fakeContext;
      }
    });

    await supervisor.launchProfile('muntenia-portal');
    expect(capturedOptions).toBeDefined();
    expect(capturedOptions?.ignoreDefaultArgs).toEqual(['--enable-automation']);
    expect(capturedOptions?.headless).toBe(false);
    const args = (capturedOptions?.args ?? []) as string[];
    expect(args.some((a) => a.includes('remote-debugging-port'))).toBe(false);
    await supervisor.closeAll();
  });

  it('spawns clean stock Chrome with ONLY the 6 clean args (no --no-sandbox, --disable-features, --enable-automation)', async () => {
    const userDataDir = makeTempDir('stock-chrome');
    let spawnedArgs: string[] = [];

    const directArgs = buildCleanStockChromeArgs(45678, '/tmp/prof', 'https://muntenia.e-utilitati.ro/panel/dashboard');
    expect(directArgs).toEqual([
      '--remote-debugging-port=45678',
      '--remote-debugging-address=127.0.0.1',
      '--user-data-dir=/tmp/prof',
      '--no-first-run',
      '--no-default-browser-check',
      'https://muntenia.e-utilitati.ro/panel/dashboard'
    ]);

    const supervisor = new BrowserSessionSupervisor({
      userDataDir,
      terminateGraceMs: 50,
      discoverOptions: {
        platform: 'darwin',
        fileExists: (p) => p.includes('Google Chrome')
      },
      reservePort: async () => 51234,
      spawnStockProcess: (_execPath, args) => {
        spawnedArgs = args;
        return { pid: 444444 };
      },
      isProcessAlive: () => true,
      killProcessTree: vi.fn(),
      fetchImpl: (async (url: string | URL) => {
        const s = String(url);
        if (s.endsWith('/json/version')) {
          return new Response(JSON.stringify({ Browser: 'Chrome/138' }), { status: 200 });
        }
        return new Response(JSON.stringify([{ id: '1', type: 'page', url: 'https://muntenia.e-utilitati.ro/panel/dashboard', title: 'Panel' }]), { status: 200 });
      }) as typeof fetch
    });

    const handle = await supervisor.launchCleanStockBrowser('muntenia-portal', {
      initialUrl: 'https://muntenia.e-utilitati.ro/panel/dashboard'
    });
    expect(spawnedArgs).toHaveLength(6);
    expect(spawnedArgs).toContain('--remote-debugging-port=51234');
    expect(spawnedArgs).toContain('--remote-debugging-address=127.0.0.1');
    expect(spawnedArgs.some((a) => /no-sandbox|disable-features|enable-automation|use-mock-keychain/i.test(a))).toBe(false);

    const tabs = await handle.listTabs();
    expect(tabs[0]?.url).toBe('https://muntenia.e-utilitati.ro/panel/dashboard');
    await handle.terminate();
  });

  it('activates the spawned browser OS window via handle.bringToFront() while alive and skips after terminate()', async () => {
    const userDataDir = makeTempDir('activate-window');
    const activatedPids: number[] = [];
    const supervisor = new BrowserSessionSupervisor({
      userDataDir,
      terminateGraceMs: 50,
      discoverOptions: {
        platform: 'darwin',
        fileExists: (p) => p.includes('Google Chrome')
      },
      reservePort: async () => 53456,
      spawnStockProcess: () => ({ pid: 666666 }),
      isProcessAlive: (pid) => pid === 666666,
      killProcessTree: vi.fn(),
      activateProcessWindow: async (pid) => {
        activatedPids.push(pid);
        return true;
      },
      fetchImpl: (async () =>
        new Response(JSON.stringify({ Browser: 'Chrome/138' }), { status: 200 })) as typeof fetch
    });

    const handle = await supervisor.launchCleanStockBrowser('muntenia-portal', {
      initialUrl: 'https://muntenia.e-utilitati.ro/'
    });
    await handle.bringToFront?.();
    expect(activatedPids).toEqual([666666]);

    await handle.terminate();
    await handle.bringToFront?.();
    expect(activatedPids).toEqual([666666]);
  });

  it('calls beforeActivateProcessWindow before spawning non-headless Chrome and before activating in bringToFront()', async () => {
    const userDataDir = makeTempDir('release-secure-input');
    const events: string[] = [];
    const supervisor = new BrowserSessionSupervisor({
      userDataDir,
      terminateGraceMs: 50,
      discoverOptions: {
        platform: 'darwin',
        fileExists: (p) => p.includes('Google Chrome')
      },
      reservePort: async () => 53457,
      beforeActivateProcessWindow: async () => {
        events.push('beforeActivate');
      },
      spawnStockProcess: () => {
        events.push('spawn');
        return { pid: 777777 };
      },
      isProcessAlive: (pid) => pid === 777777,
      killProcessTree: vi.fn(),
      activateProcessWindow: async (pid) => {
        events.push(`activate:${pid}`);
        return true;
      },
      fetchImpl: (async () =>
        new Response(JSON.stringify({ Browser: 'Chrome/138' }), { status: 200 })) as typeof fetch
    });

    const handle = await supervisor.launchCleanStockBrowser('muntenia-portal', {
      initialUrl: 'https://muntenia.e-utilitati.ro/',
      headless: false
    });
    expect(events).toEqual(['beforeActivate', 'spawn']);

    await handle.bringToFront?.();
    expect(events).toEqual(['beforeActivate', 'spawn', 'beforeActivate', 'activate:777777']);

    await handle.terminate();
  });

  it.skipIf(process.platform === 'win32')('reclaims orphan isolated Chrome referenced by SingletonLock symlink before launching clean stock Chrome', async () => {
    const userDataDir = makeTempDir('orphan-george');
    const profileDir = join(userDataDir, 'browser-profiles', 'george-bcr');
    mkdirSync(profileDir, { recursive: true });
    symlinkSync('macbook.local-47923', join(profileDir, 'SingletonLock'));
    writeFileSync(join(profileDir, 'SingletonSocket'), 'orphan-socket');

    let orphanAlive = true;
    const killedPids: number[] = [];
    const supervisor = new BrowserSessionSupervisor({
      userDataDir,
      terminateGraceMs: 50,
      discoverOptions: {
        platform: 'darwin',
        fileExists: (p) => p.includes('Google Chrome')
      },
      reservePort: async () => 52345,
      spawnStockProcess: () => ({ pid: 555555 }),
      isProcessAlive: (pid) => (pid === 47923 ? orphanAlive : pid === 555555),
      killProcessTree: (pid) => {
        killedPids.push(pid);
        if (pid === 47923) orphanAlive = false;
      },
      fetchImpl: (async () =>
        new Response(JSON.stringify({ Browser: 'Chrome/138' }), { status: 200 })) as typeof fetch
    });

    const handle = await supervisor.launchCleanStockBrowser('bcr-george', {
      initialUrl: 'https://george.bcr.ro/'
    });
    expect(killedPids).toContain(47923);
    expect(existsSync(join(profileDir, 'SingletonLock'))).toBe(false);
    expect(existsSync(join(profileDir, 'SingletonSocket'))).toBe(false);
    await handle.terminate();
  });
});

describe('MunteniaEUtilitatiAdapter', () => {
  it('parses dashboard HTML and raw JSON exact decimal bani without float coercion', () => {
    const dashboardHtml = `
      <div class="shell__account-name">Conferința Muntenia</div>
      <div class="dashboard__meta">Ultima sincronizare ANAF: <strong>2026-12-20 14:35:10</strong></div>
      <div class="dashboard__total-value">-1 439,86 lei</div>
      <div class="dashboard__item">
        <a class="dashboard__place-link" href="/panel/dashboard/consumption101">Biserica Speranța</a>
        <span class="dashboard__amount">-38,20 lei</span>
      </div>
    `;
    const dash = parseDashboardHtml(dashboardHtml);
    expect(dash.accountName).toBe('Conferința Muntenia');
    expect(dash.anafSyncAt).toBe('2026-12-20 14:35:10');
    expect(dash.dashboardTotalBani).toBe('-143986');
    expect(dash.locations[0]).toEqual({
      consumptionId: '101',
      name: 'Biserica Speranța',
      dashboardBalanceBani: '-3820'
    });

    const meta = parseConsumptionPageHtml(
      `<section class="invoice-book" data-consumption-invoices data-id="101" data-pay="1" data-pay-op="0" data-name="Biserica Speranța" data-iban="RO98 RNCB 0074 0292 3624 0001"></section>
       <input type="hidden" data-csrf value="csrf_abc_123" />`,
      '101'
    );
    expect(meta.csrfToken).toBe('csrf_abc_123');
    expect(meta.payEnabled).toBe(true);
    expect(meta.payOpEnabled).toBe(false);
    expect(meta.iban).toBe('RO98RNCB0074029236240001');

    // Extracts valid RO IBAN from .invoice-book__bank when data-iban is absent on <section>
    const bankFallbackMeta = parseConsumptionPageHtml(
      `<section class="invoice-book" data-consumption-invoices data-id="235" data-pay="1" data-pay-op="0" data-name="Titu">
         <div class="invoice-book__bank">Cont BCR: <strong>RO98&nbsp;RNCB 0074 0292 3624 0001</strong></div>
       </section>
       <input type="hidden" data-csrf value="csrf_bank_1" />`,
      '235'
    );
    expect(bankFallbackMeta.iban).toBe('RO98RNCB0074029236240001');

    // Returns empty string when NO valid IBAN exists anywhere on the page (never hardcodes!)
    const noIbanMeta = parseConsumptionPageHtml(
      `<section class="invoice-book" data-consumption-invoices data-id="236" data-pay="1" data-pay-op="0" data-name="Fără IBAN">
         <div class="invoice-book__bank">Fără cont afișat</div>
       </section>
       <input type="hidden" data-csrf value="csrf_bank_2" />`,
      '236'
    );
    expect(noIbanMeta.iban).toBe('');

    // Empirical Muntenia JSON: 38.2 (1 decimal), 125 (0 decimals), paid=1 with payment_status=0,
    // unpaid with documentsBlob_id!=null, partial payment_status=2, offsetting +X/-X pair
    const rawJson = `{
      "recordsTotal": 6,
      "data": [
        { "invoice_id": "1", "invoice_number": "F1", "provider_name": "ENGIE", "suma": 38.2, "paid_amount": 0, "currencyID": "RON", "paid": 0, "payment_status": 0, "referinta_conferinta": "1234", "issue_date": "2026-10-01", "documentsBlob_id": null },
        { "invoice_id": "2", "invoice_number": "F2", "provider_name": "HIDRO", "suma": 125, "paid_amount": 125, "currencyID": "RON", "paid": 1, "payment_status": 0, "referinta_conferinta": "1234", "issue_date": "2026-09-01", "documentsBlob_id": 77 },
        { "invoice_id": "3", "invoice_number": "F3", "provider_name": "APA", "suma": 50.00, "paid_amount": 0, "currencyID": "RON", "paid": 0, "payment_status": 0, "referinta_conferinta": "1234", "issue_date": "2026-10-05", "documentsBlob_id": 88 },
        { "invoice_id": "4", "invoice_number": "F4", "provider_name": "PPC", "suma": 100.00, "paid_amount": 40.00, "currencyID": "RON", "paid": 0, "payment_status": 2, "referinta_conferinta": "1234", "issue_date": "2026-10-10", "documentsBlob_id": null },
        { "invoice_id": "5", "invoice_number": "F5", "provider_name": "GAZ", "suma": 200.00, "paid_amount": 0, "currencyID": "RON", "paid": 0, "payment_status": 0, "referinta_conferinta": "1234", "issue_date": "2026-10-11", "documentsBlob_id": null },
        { "invoice_id": "6", "invoice_number": "F6", "provider_name": "GAZ", "suma": -200.00, "paid_amount": 0, "currencyID": "RON", "paid": 0, "payment_status": 0, "referinta_conferinta": "1234", "issue_date": "2026-10-12", "documentsBlob_id": null }
      ]
    }`;

    // Unpaid remaining: 3820 + 5000 + 6000 + 20000 - 20000 = 14820 -> dashboard shows -14820
    const parsed = parseDashboardInfoRawJson(rawJson, {
      portalAccountId: 'acc-1',
      consumptionId: '101',
      locationName: 'Biserica Speranța',
      locationIban: 'RO98RNCB0074029236240001',
      payEnabled: true,
      dashboardBalanceBani: -14820n
    });
    expect(parsed.truncated).toBe(false);
    expect(parsed.balanceReconciled).toBe(true);
    expect(parsed.rows[0]?.sumaBani).toBe('3820');
    expect(parsed.rows[1]?.isPaid).toBe(true); // paid=1 && payment_status=0
    expect(parsed.rows[2]?.classification).toBe('UNPAID_WITH_PROOF');
    expect(parsed.rows[3]?.classification).toBe('PARTIAL_PAID');
    expect(parsed.rows[4]?.classification).toBe('OFFSETTING_PAIR');
    expect(parsed.rows[5]?.offsettingPairInvoiceIds).toEqual(['5']);

    // Shared sibling detection (both by invoiceId AND by invoiceNumber with different invoiceIds)
    const sibA = { ...SAMPLE_INVOICE, id: 'acc-1:101:900', consumptionId: '101', invoiceId: '900', invoiceNumber: 'SHARED-1', sharedSiblingLocations: [] as string[] };
    const sibB = { ...SAMPLE_INVOICE, id: 'acc-1:102:900', consumptionId: '102', invoiceId: '900', invoiceNumber: 'SHARED-1', sharedSiblingLocations: [] as string[] };
    const sibC = { ...SAMPLE_INVOICE, id: 'acc-1:103:901', consumptionId: '103', invoiceId: '901', invoiceNumber: 'SHARED-1', sharedSiblingLocations: [] as string[] };
    annotateSharedSiblings([sibA, sibB, sibC]);
    expect(sibA.sharedSiblingLocations).toEqual(['102', '103']);
    expect(sibB.sharedSiblingLocations).toEqual(['101', '103']);
    expect(sibC.sharedSiblingLocations).toEqual(['101', '102']);

    // Missing data-iban MUST stay empty (NEVER silently fall back to MUNTENIA_CONFERENCE_IBAN!)
    const missingIbanRes = parseDashboardInfoRawJson(
      `{"recordsTotal": 1, "data": [{"invoice_id": "1", "invoice_number": "F1", "provider_name": "ENGIE", "suma": 10, "paid_amount": 0, "currencyID": "RON", "paid": 0, "payment_status": 0, "referinta_conferinta": "1234", "issue_date": "2026-10-01"}]}`,
      {
        portalAccountId: 'acc-1',
        consumptionId: '101',
        locationName: 'Biserica Fără IBAN',
        locationIban: '',
        payEnabled: true,
        dashboardBalanceBani: -1000n
      }
    );
    expect(missingIbanRes.rows[0]?.destinationIban).toBe('');
  });

  it('derives upload month strictly from issue_date and rejects duplicate table rows', async () => {
    expect(deriveUploadMonth('2026-08-29')).toBe('2026-08');
    expect(() => deriveUploadMonth('29-08-2026')).toThrow(PortalUploadError);

    const dir = makeTempDir('upload');
    const proofPath = join(dir, 'dovada.pdf');
    writeFileSync(proofPath, Buffer.alloc(1024, 0x25));

    // Mock a page that returns 2 rows matching the same invoice_number (must throw AMBIGUOUS_ROW!)
    const mockRow = {
      locator: () => ({
        count: async () => 1,
        first: () => ({
          innerText: async () => 'ENG-2026-001',
          getAttribute: async () => null
        })
      }),
      getAttribute: async () => '555'
    };
    const mockPage = {
      url: () => 'https://muntenia.e-utilitati.ro/panel/dashboard',
      goto: vi.fn(async () => undefined),
      content: async () => '<html><a href="/logout">Ieși</a></html>',
      locator: (sel: string) => {
        if (sel.includes('loginEmail') || sel.includes('input[name="email"]')) {
          return { isVisible: async () => false };
        }
        if (sel.includes('logout')) {
          return { count: async () => 1 };
        }
        // tableRow selector
        return {
          count: async () => 2,
          nth: () => mockRow
        };
      }
    } as unknown as Page;

    const session: ManagedBrowserSession = {
      profile: 'muntenia-portal',
      context: {} as BrowserContext,
      page: mockPage,
      browserKind: 'chrome',
      close: async () => undefined
    };

    const supervisor: IBrowserSessionSupervisor = {
      discoverBrowser: () => ({ found: true, browser: 'chrome', executablePath: '/chrome', channel: 'chrome', checkedPaths: [] }),
      launchProfile: async () => session,
      closeProfile: async () => undefined,
      closeAll: async () => undefined,
      isProfileActive: () => true
    };
    const manifestService = new SelectorManifestService({
      bundledManifestPath: resolve(process.cwd(), 'selectors/muntenia-v1.json')
    });

    const adapter = new MunteniaEUtilitatiAdapter({
      supervisor,
      manifestService,
      createHttpClient: () => ({
        get: async () => ({ status: 200, url: '', text: '' }),
        postForm: async () => ({ status: 200, url: '', text: '{"data":[]}' })
      })
    });

    await expect(
      adapter.uploadPaymentProof({
        portalAccount: SAMPLE_PORTAL_ACCOUNT,
        password: 'secret',
        consumptionId: '101',
        invoiceId: '555',
        invoiceNumber: 'ENG-2026-001',
        issueDate: '2026-08-15',
        proofFilePath: proofPath
      })
    ).rejects.toMatchObject({ code: 'AMBIGUOUS_ROW' });

    // Confirm navigation used issue_date month (2026-08), NOT current month
    expect(mockPage.goto).toHaveBeenCalledWith(
      'https://muntenia.e-utilitati.ro/panel/dashboard/consumption101?month=2026-08',
      { waitUntil: 'domcontentloaded' }
    );
  });

  it('ignores optional visible input[name="code"] on login, waits for /panel/ navigation, and closes browser after syncAll', async () => {
    let currentUrl = 'https://muntenia.e-utilitati.ro/';
    const closeProfile = vi.fn(async () => undefined);
    const bringToFront = vi.fn(async () => undefined);
    const codeFill = vi.fn(async () => undefined);
    const waitForURL = vi.fn(async (predicate: (url: URL) => boolean) => {
      // Simulate Laravel completing redirect after submit click
      currentUrl = 'https://muntenia.e-utilitati.ro/panel/dashboard';
      expect(predicate(new URL(currentUrl))).toBe(true);
    });

    const mockPage = {
      url: () => currentUrl,
      bringToFront,
      goto: vi.fn(async (url: string) => {
        if (url.endsWith('/panel/dashboard')) {
          currentUrl = 'https://muntenia.e-utilitati.ro/';
        } else {
          currentUrl = url;
        }
      }),
      waitForURL,
      content: async () =>
        currentUrl.includes('/panel/')
          ? '<html><a href="/logout">Ieși</a></html>'
          : '<html><input name="password" /></html>',
      locator: (sel: string) => {
        if (sel === 'input[name="code"]') {
          return {
            count: async () => 1,
            isVisible: async () => true, // Always visible optional field on Muntenia!
            fill: codeFill
          };
        }
        if (sel === 'input[name="email"]') {
          return {
            isVisible: async () => !currentUrl.includes('/panel/'),
            fill: vi.fn(async () => undefined)
          };
        }
        if (sel === 'input[name="password"]') {
          return { fill: vi.fn(async () => undefined) };
        }
        if (sel === 'input[name="remember"]') {
          return {
            count: async () => 1,
            isChecked: async () => false,
            check: vi.fn(async () => undefined)
          };
        }
        if (sel === 'button[type="submit"]') {
          return { click: vi.fn(async () => undefined) };
        }
        if (sel.includes('logout')) {
          return { count: async () => (currentUrl.includes('/panel/') ? 1 : 0) };
        }
        // Turnstile / alert selectors absent
        return {
          count: async () => 0,
          nth: () => ({ isVisible: async () => false, innerText: async () => '' }),
          first: () => ({ inputValue: async () => '' })
        };
      }
    } as unknown as Page;

    const supervisor: IBrowserSessionSupervisor = {
      discoverBrowser: () => ({ found: true, browser: 'chrome', executablePath: '/chrome', channel: 'chrome', checkedPaths: [] }),
      launchProfile: async () => ({
        profile: 'muntenia-portal',
        context: {} as BrowserContext,
        page: mockPage,
        browserKind: 'chrome',
        close: closeProfile
      }),
      closeProfile,
      closeAll: async () => undefined,
      isProfileActive: () => true
    };
    const manifestService = new SelectorManifestService({
      bundledManifestPath: resolve(process.cwd(), 'selectors/muntenia-v1.json')
    });

    const adapter = new MunteniaEUtilitatiAdapter({
      supervisor,
      manifestService,
      createHttpClient: () => ({
        get: async (url) => {
          if (url.endsWith('/panel/dashboard')) {
            return {
              status: 200,
              url,
              text: `<div class="shell__account-name">Muntenia</div><div class="dashboard__meta"><strong>2026-12-24 10:00:00</strong></div><div class="dashboard__total-value">0,00 lei</div>`
            };
          }
          return { status: 200, url, text: '' };
        },
        postForm: async () => ({ status: 200, url: '', text: '{"recordsTotal":0,"data":[]}' })
      })
    });

    const result = await adapter.syncAll(SAMPLE_PORTAL_ACCOUNT, 'secret');
    expect(bringToFront).toHaveBeenCalledTimes(1);
    expect(codeFill).toHaveBeenCalledWith('');
    expect(waitForURL).toHaveBeenCalledTimes(1);
    expect(result.portalAccountId).toBe('acc-1');
    expect(closeProfile).toHaveBeenCalledWith('muntenia-portal-acc-1');
  });

  it('parses nested dashboard HTML (.dashboard__item-header, .dashboard__amount labels + strong values) accurately', () => {
    const nestedHtml = `
      <div class="shell__account-name">Conferința Muntenia</div>
      <div class="dashboard__meta">Ultima sincronizare: <strong>2026-12-24 22:40:00</strong></div>
      <div class="dashboard__total-value">
        <span class="dashboard__total-label">Sold total</span>
        <strong>-1&nbsp;191,36 lei</strong>
      </div>
      <div class="dashboard__item">
        <div class="dashboard__item-header">
          <a class="dashboard__place-link" href="/panel/dashboard/consumption235"><span>Titu</span></a>
        </div>
        <div class="dashboard__amount">
          <span class="dashboard__amount-label">Sold total</span>
          <strong>-1 439,86 lei</strong>
        </div>
      </div>
      <div class="dashboard__item">
        <div class="dashboard__item-header">
          <a class="dashboard__place-link" href="/panel/dashboard/consumption301">Sălcuța</a>
        </div>
        <div class="dashboard__amount">
          <span>Sold curent</span>
          <strong>248,50 lei</strong>
        </div>
      </div>
      <div class="dashboard__item">
        <div class="dashboard__item-header">
          <a class="dashboard__place-link" href="/panel/dashboard/consumption402">Ploiești</a>
        </div>
        <div class="dashboard__amount">
          <span>Sold total</span>
          <strong>0,00 lei</strong>
        </div>
      </div>
    `;
    const parsed = parseDashboardHtml(nestedHtml);
    expect(parsed.accountName).toBe('Conferința Muntenia');
    expect(parsed.anafSyncAt).toBe('2026-12-24 22:40:00');
    expect(parsed.dashboardTotalBani).toBe('-119136');
    expect(parsed.locations).toEqual([
      { consumptionId: '235', name: 'Titu', dashboardBalanceBani: '-143986' },
      { consumptionId: '301', name: 'Sălcuța', dashboardBalanceBani: '24850' },
      { consumptionId: '402', name: 'Ploiești', dashboardBalanceBani: '0' }
    ]);
  });

  it('uses fast-path Node fetch with cached cookies without launching Chrome, and filters cookie domains strictly', async () => {
    const saved = new Map<string, PortalCookie[]>();
    saved.set('acc-1', [
      { name: 'stejarultech_session', value: 'sess_old', domain: 'muntenia.e-utilitati.ro', path: '/' },
      { name: 'evil', value: 'bad', domain: 'evil.example', path: '/' }
    ]);

    expect(buildCookieHeader(saved.get('acc-1')!)).toBe('stejarultech_session=sess_old');
    const merged = mergeSetCookieHeaders(saved.get('acc-1')!, [
      'XSRF-TOKEN=xsrf_new; Path=/; Secure; SameSite=Lax',
      'evil2=nope; Domain=evil.example; Path=/'
    ]);
    expect(merged.map((c) => c.name).sort()).toEqual(['XSRF-TOKEN', 'stejarultech_session']);

    const cookieStore: PortalCookieStore = {
      load: (id) => saved.get(id) ?? null,
      save: (id, cookies) => saved.set(id, cookies),
      clear: (id) => saved.delete(id)
    };

    const cleanBrowserLauncher = vi.fn();
    const manifestService = new SelectorManifestService({
      bundledManifestPath: resolve(process.cwd(), 'selectors/muntenia-v1.json')
    });
    const supervisor: IBrowserSessionSupervisor = {
      discoverBrowser: () => ({ found: true, browser: 'chrome', executablePath: '/chrome', channel: 'chrome', checkedPaths: [] }),
      launchProfile: vi.fn(),
      closeProfile: async () => undefined,
      closeAll: async () => undefined,
      isProfileActive: () => false
    };

    const fetchImpl = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith('/panel/dashboard')) {
        const headers = new Headers();
        headers.append('set-cookie', 'stejarultech_session=sess_refreshed; Path=/; Secure');
        return new Response(
          `<div class="shell__account-name">Muntenia</div><div class="dashboard__meta"><strong>2026-12-24 12:00:00</strong></div><div class="dashboard__total-value">0,00 lei</div><a href="/logout">Ieși</a>`,
          { status: 200, headers }
        );
      }
      return new Response('', { status: 404 });
    }) as unknown as typeof fetch;

    const adapter = new MunteniaEUtilitatiAdapter({
      supervisor,
      manifestService,
      cookieStore,
      fetchImpl,
      cleanBrowserLauncher
    });

    const result = await adapter.syncAll(SAMPLE_PORTAL_ACCOUNT, 'secret');
    expect(result.portalAccountId).toBe('acc-1');
    expect(cleanBrowserLauncher).not.toHaveBeenCalled();
    expect(saved.get('acc-1')?.find((c) => c.name === 'stejarultech_session')?.value).toBe('sess_refreshed');
  });

  it('detaches CDP during user Turnstile check, polls /json/list until /panel/, captures cookies, and terminates Chrome', async () => {
    const saved = new Map<string, PortalCookie[]>();
    const cookieStore: PortalCookieStore = {
      load: (id) => saved.get(id) ?? null,
      save: (id, cookies) => saved.set(id, cookies),
      clear: (id) => saved.delete(id)
    };

    const detachClose = vi.fn(async () => undefined);
    const terminate = vi.fn(async () => undefined);
    let pollCount = 0;

    const makeFakePage = (authenticated: boolean) => ({
      url: () =>
        authenticated
          ? 'https://muntenia.e-utilitati.ro/panel/dashboard'
          : 'https://muntenia.e-utilitati.ro/',
      waitForLoadState: async () => undefined,
      bringToFront: async () => undefined,
      goto: async () => undefined,
      content: async () =>
        authenticated ? '<html><a href="/logout">Ieși</a></html>' : '<input name="password" />',
      locator: (sel: string) => {
        if (sel === 'input[name="email"]') {
          return { isVisible: async () => !authenticated, fill: vi.fn(async () => undefined) };
        }
        if (sel === 'input[name="password"]') return { fill: vi.fn(async () => undefined) };
        if (sel === 'input[name="code"]') return { count: async () => 1, fill: vi.fn(async () => undefined) };
        if (sel === 'input[name="remember"]') return { count: async () => 1, isChecked: async () => false, check: vi.fn(async () => undefined) };
        if (sel.includes('logout')) return { count: async () => (authenticated ? 1 : 0) };
        if (sel === '.cf-turnstile') return { count: async () => (authenticated ? 0 : 1) };
        if (sel === 'input[name="cf-turnstile-response"]') return { first: () => ({ inputValue: async () => '' }) };
        return { count: async () => 0, isVisible: async () => false, first: () => ({ inputValue: async () => '' }) };
      }
    });

    const handle: CleanStockBrowserHandle = {
      profile: 'muntenia-portal',
      profileDir: '/tmp/prof',
      port: 54321,
      pid: 777777,
      connectCdp: vi.fn(async () => ({
        browser: { close: detachClose } as never,
        context: {
          cookies: async () => [
            {
              name: 'stejarultech_session',
              value: 'sess_after_human',
              domain: 'muntenia.e-utilitati.ro',
              path: '/',
              expires: -1,
              httpOnly: true,
              secure: true,
              sameSite: 'Lax' as const
            }
          ]
        } as never,
        page: makeFakePage(pollCount >= 2) as never
      })),
      listTabs: vi.fn(async () => {
        pollCount++;
        return [
          {
            id: 'tab-1',
            type: 'page',
            title: 'Portal',
            url:
              pollCount >= 2
                ? 'https://muntenia.e-utilitati.ro/panel/dashboard'
                : 'https://muntenia.e-utilitati.ro/'
          }
        ];
      }),
      isAlive: () => true,
      terminate
    };

    const manifestService = new SelectorManifestService({
      bundledManifestPath: resolve(process.cwd(), 'selectors/muntenia-v1.json')
    });
    const supervisor: IBrowserSessionSupervisor = {
      discoverBrowser: () => ({ found: true, browser: 'chrome', executablePath: '/chrome', channel: 'chrome', checkedPaths: [] }),
      launchProfile: vi.fn(),
      closeProfile: async () => undefined,
      closeAll: async () => undefined,
      isProfileActive: () => false
    };

    const fetchImpl = vi.fn(async () =>
      new Response(
        `<div class="shell__account-name">Muntenia</div><div class="dashboard__meta"><strong>2026-12-24 12:00:00</strong></div><div class="dashboard__total-value">0,00 lei</div><a href="/logout">Ieși</a>`,
        { status: 200 }
      )
    ) as unknown as typeof fetch;

    const progressStages: string[] = [];
    const adapter = new MunteniaEUtilitatiAdapter({
      supervisor,
      manifestService,
      cookieStore,
      fetchImpl,
      cleanLoginSilentWaitMs: 50,
      cleanLoginPollIntervalMs: 10,
      cleanLoginTimeoutMs: 5000,
      cleanBrowserLauncher: async () => handle
    });

    const res = await adapter.syncAll(SAMPLE_PORTAL_ACCOUNT, 'secret', (e) => progressStages.push(e.stage));
    expect(res.portalAccountId).toBe('acc-1');
    expect(progressStages).toContain('turnstile_wait');
    expect(detachClose).toHaveBeenCalledTimes(2); // detached before poll + detached after reading cookies
    expect(handle.listTabs).toHaveBeenCalledTimes(2);
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(saved.get('acc-1')?.[0]?.value).toBe('sess_after_human');
  });
});

describe('BcrGeorgeAdapter', () => {
  it('blocks bank execution cleanly when manifest.george.phase0Pending is true', async () => {
    const pendingManifest = JSON.parse(
      readFileSync(resolve(process.cwd(), 'selectors/muntenia-v1.json'), 'utf8')
    ) as SelectorManifest;
    pendingManifest.george.phase0Pending = true;

    const manifestService: ISelectorManifestService = {
      getManifest: () => pendingManifest,
      getSourceInfo: () => ({ version: '1.1.0', source: 'bundled' }),
      refreshFromRemote: async () => ({ updated: false, version: '1.1.0' }),
      verifyRawManifest: () => pendingManifest
    };
    const supervisor: IBrowserSessionSupervisor = {
      discoverBrowser: () => ({ found: true, browser: 'chrome', executablePath: '/chrome', channel: 'chrome', checkedPaths: [] }),
      launchProfile: vi.fn(async () => {
        throw new Error('Should not launch browser while phase0Pending is true');
      }),
      closeProfile: async () => undefined,
      closeAll: async () => undefined,
      isProfileActive: () => false
    };

    const adapter = new BcrGeorgeAdapter({ supervisor, manifestService });
    await expect(adapter.discoverSourceAccounts('user123')).rejects.toThrow(Phase0SelectorsPendingError);
    await expect(
      adapter.executeSingleTransfer({
        transferId: 't1',
        georgeUserId: 'user123',
        sourceIban: 'RO49AAAA1B31007593840000',
        destinationIban: 'RO98RNCB0074029236240001',
        beneficiaryName: 'BISERICA ADVENTISTA ZIUA SAPTEA CM',
        amountBani: '1000',
        paymentReference: 'ENGIE/1234/F1',
        stagingPdfPath: '/tmp/out.pdf'
      })
    ).rejects.toThrow(Phase0SelectorsPendingError);
    expect(supervisor.launchProfile).not.toHaveBeenCalled();
  });

  it('enforces HARD BAN on Reinitiaza / Reinițiază / Redo / redo-button and embeds orderId in printToPDF footerTemplate', () => {
    expect(() => assertNotBannedAction('Reinitiaza')).toThrow(BannedBankActionError);
    expect(() => assertNotBannedAction('  Reinițiază ordin  ')).toThrow(BannedBankActionError);
    expect(() => assertNotBannedAction('Redo payment')).toThrow(BannedBankActionError);
    expect(() => assertNotBannedAction('Printeaza')).not.toThrow();
    expect(() => assertNotBannedSelector('button[data-cy="redo-button"]')).toThrow(BannedBankActionError);
    expect(() => assertNotBannedSelector('button[data-cy="download-button"]')).not.toThrow();

    expect(extractDrIdFromDataCy('transaction-list-item-DR20261224ABC')).toBe('DR20261224ABC');
    expect(
      extractTransferAccountIdFromHref('#/payment-form/currentAccount/ACC-MAIN/new-transfer')
    ).toBe('ACC-MAIN');
    expect(
      extractTransferAccountIdFromHref('#/payment-form/currentAccount/ACC-JUNIOR/junior-top-up')
    ).toBeNull();
    expect(
      extractTransferAccountIdFromHref('#/currentAccount/ACC-JUNIOR/transactions')
    ).toBeNull();

    // Signing screen safety: NEVER treat #/signing or "1 transfer in asteptare / Salvat" as completed!
    expect(
      evaluateSigningScreenState({
        currentUrl: 'https://george.bcr.ro/#/signing/123',
        bodyText: 'Aprobă în George ID',
        ordersHashRoute: '#/orders',
        hasNewDebitRow: false
      })
    ).toBe('waiting');
    expect(
      evaluateSigningScreenState({
        currentUrl: 'https://george.bcr.ro/#/currentAccount/ACC123/transactions',
        bodyText: '1 transfer in asteptare · Salvat · Semneaza toate transferurile',
        ordersHashRoute: '#/orders',
        hasNewDebitRow: false
      })
    ).toBe('waiting');
    expect(
      evaluateSigningScreenState({
        currentUrl: 'https://george.bcr.ro/#/confirmation/123',
        bodyText: 'Transferul a fost transmis',
        ordersHashRoute: '#/orders',
        hasNewDebitRow: false
      })
    ).toBe('completed');
    expect(
      evaluateSigningScreenState({
        currentUrl: 'https://george.bcr.ro/#/currentAccount/ACC123/transactions',
        bodyText: 'Istoric tranzacții',
        ordersHashRoute: '#/orders',
        hasNewDebitRow: true
      })
    ).toBe('completed');
    expect(
      evaluateSigningScreenState({
        currentUrl: 'https://george.bcr.ro/#/signing/123',
        bodyText: 'Plata respinsa — fonduri insuficiente',
        ordersHashRoute: '#/orders',
        hasNewDebitRow: false
      })
    ).toBe('rejected');
    expect(isValidPdfBuffer(Buffer.from('%PDF-1.6 mock\n%%EOF\n'))).toBe(true);
    expect(isValidPdfBuffer(Buffer.from('%PDF-1.6 truncated'))).toBe(false);
    expect(isValidPdfBuffer(Buffer.from('<html>not pdf</html>'))).toBe(false);
    expect(isGeorgePostLoginUrl('https://george.bcr.ro/#/overview')).toBe(true);
    expect(isGeorgePostLoginUrl('https://login.bcr.ro/users/login')).toBe(false);
    expect(isGeorgePostLoginUrl('https://george.bcr.ro/')).toBe(false);

    const footer = buildPrintFooterTemplate({
      orderId: 'ORD-987654',
      url: 'https://george.bcr.ro/#/orders/print/ORD-987654?returnUrl=%2Forders',
      timestampIso: '2026-12-24T12:00:00Z'
    });
    expect(footer).toContain('ORD-987654');
    expect(footer).toContain('2026-12-24T12:00:00Z');

    const base = buildPrintPdfParams({ orderId: 'ORD-1', url: 'https://george.bcr.ro/#/orders/print/ORD-1', timestampIso: '2026-12-24T12:00:00Z' });
    expect(base.printBackground).toBe(true);
    expect(base.marginBottom).toBe(0.6);

    const compact = buildPrintPdfParams({ orderId: 'ORD-1', url: 'https://george.bcr.ro/#/orders/print/ORD-1', timestampIso: '2026-12-24T12:00:00Z', retryCompact: true });
    expect(compact.printBackground).toBe(false);
    expect(compact.scale).toBe(0.9);
  });

  it('verifies Descarca si printeaza modal DOM strictly before downloading official BCR server PDF', () => {
    const validModal = `
      Descarca si printeaza
      Tranzactia a fost inregistrata
      Titular: RO49 AAAA 1B31 0075 9384 0000
      Partener: RO98 RNCB 0074 0292 3624 0001
      Suma: 70,14 RON
      Referinta plata: ENGIE/1234/F1
    `;
    expect(
      verifyOfficialModalDom(validModal, {
        sourceIban: 'RO49AAAA1B31007593840000',
        destinationIban: 'RO98RNCB0074029236240001',
        amountBani: '7014',
        paymentReference: 'ENGIE/1234/F1'
      })
    ).toMatchObject({ ok: true, mismatches: [], detailedStatus: 'registered' });

    const wrongAmountModal = validModal.replace('70,14 RON', '99,99 RON');
    expect(
      verifyOfficialModalDom(wrongAmountModal, {
        sourceIban: 'RO49AAAA1B31007593840000',
        destinationIban: 'RO98RNCB0074029236240001',
        amountBani: '7014',
        paymentReference: 'ENGIE/1234/F1'
      })
    ).toMatchObject({ ok: false, mismatches: ['amount'], diagnosticCode: 'MODAL_FIELD_MISMATCH' });
  });

  it('rejects beneficiary > 35 chars pre-submit and downloads official BCR server PDF via Descarca PDF button', async () => {
    const dir = makeTempDir('george-official');
    const tempDownloaded = join(dir, 'server.pdf');
    const stagingPdf = join(dir, 'staging.pdf');
    writeFileSync(tempDownloaded, Buffer.from('%PDF-1.6 official bcr server pdf payload\n%%EOF\n'));

    const manifest = JSON.parse(
      readFileSync(resolve(process.cwd(), 'selectors/muntenia-v1.json'), 'utf8')
    ) as SelectorManifest;
    const manifestService: ISelectorManifestService = {
      getManifest: () => manifest,
      getSourceInfo: () => ({ version: '1.1.0', source: 'bundled' }),
      refreshFromRemote: async () => ({ updated: false, version: '1.1.0' }),
      verifyRawManifest: () => manifest
    };

    const logoutClick = vi.fn(async () => undefined);
    const closeSession = vi.fn(async () => undefined);
    const submitClick = vi.fn(async () => undefined);
    const downloadClick = vi.fn(async () => undefined);
    let currentUrl = 'https://george.bcr.ro/#/overview';
    let submitted = false;

    const waitForURL = vi.fn(async () => undefined);
    const formWaitCalls: string[] = [];
    const fakePage = {
      url: () => currentUrl,
      goto: vi.fn(async (url: string) => {
        currentUrl = url;
      }),
      bringToFront: vi.fn(async () => undefined),
      waitForURL,
      waitForEvent: vi.fn(async (ev: string) => {
        if (ev === 'download') {
          return { path: async () => tempDownloaded, saveAs: async () => undefined };
        }
        throw new Error(`unexpected event ${ev}`);
      }),
      locator: (sel: string) => {
        if (sel.includes('overview-card-main-action')) {
          return {
            count: async () => 2,
            nth: (i: number) => ({
              getAttribute: async () =>
                i === 0
                  ? '#/payment-form/currentAccount/ACC123/new-transfer'
                  : '#/payment-form/currentAccount/ACCJUNIOR/junior-top-up'
            })
          };
        }
        if (sel.includes('g-card-overview-action-default')) {
          return {
            count: async () => 1,
            nth: () => ({ getAttribute: async () => '#/currentAccount/ACC123/transactions' })
          };
        }
        if (sel.includes('transaction-list-item-DR"')) {
          return {
            count: async () => (submitted ? 1 : 0),
            nth: () => ({
              getAttribute: async () => 'transaction-list-item-DR20261224XYZ',
              innerText: async () => 'ENGIE/1234/F1  70,14 RON'
            })
          };
        }
        if (sel.includes('transaction-list-item-DR20261224XYZ')) {
          return { first: () => ({ click: vi.fn(async () => undefined), isVisible: async () => true }) };
        }
        if (sel.includes('failed-orders-list')) {
          return { first: () => ({ isVisible: async () => false, innerText: async () => '' }) };
        }
        if (sel.includes('layout-product-info-product-identifier')) {
          return { first: () => ({ innerText: async () => 'RO49 AAAA 1B31 0075 9384 0000' }) };
        }
        if (sel.includes('layout-product-info-alias')) {
          return { first: () => ({ innerText: async () => 'Cont curent' }) };
        }
        if (sel.includes('layout-product-info-main-amount')) {
          return { first: () => ({ innerText: async () => '5.000,00 RON' }) };
        }
        if (sel.includes('currency-select')) {
          return { first: () => ({ isVisible: async () => true, innerText: async () => 'RON' }) };
        }
        if (sel.includes('[role="dialog"]')) {
          return {
            first: () => ({
              innerText: async () =>
                `Descarca si printeaza\nTranzactia a fost inregistrata\nData: ${new Date().toISOString().slice(0, 10)}\nRO49 AAAA 1B31 0075 9384 0000\nRO98 RNCB 0074 0292 3624 0001\n70,14 RON\nENGIE/1234/F1`
            })
          };
        }
        if (sel === 'body') {
          return { innerText: async () => (submitted ? 'Tranzactia a fost inregistrata' : '') };
        }
        return {
          count: async () => 0,
          first: () => ({
            isVisible: async () => true,
            waitFor: async () => {
              formWaitCalls.push(sel);
            },
            fill: vi.fn(async () => undefined),
            click: async () => {
              if (sel.includes('nav-logout')) await logoutClick();
              else if (sel.includes('submit-button')) {
                submitted = true;
                currentUrl = 'https://george.bcr.ro/#/currentAccount/ACC123/transactions';
                await submitClick();
              } else if (sel.includes('download-button')) {
                await downloadClick();
              }
            },
            innerText: async () => (sel.includes('nav-logout') ? 'Deconectare' : sel.includes('submit-button') ? 'Trimite' : 'Printeaza'),
            getAttribute: async () => null,
            inputValue: async () => {
              if (sel.includes('base-account-input')) return 'RO98 RNCB 0074 0292 3624 0001';
              if (sel.includes('amount-input')) return '70,14';
              if (sel.includes('payment-reference-input')) return 'ENGIE/1234/F1';
              return '';
            }
          })
        };
      }
    } as unknown as Page;

    const supervisor: IBrowserSessionSupervisor = {
      discoverBrowser: () => ({ found: true, browser: 'chrome', executablePath: '/chrome', channel: 'chrome', checkedPaths: [] }),
      launchProfile: async () => ({
        profile: 'bcr-george',
        context: { addInitScript: vi.fn(async () => undefined) } as unknown as BrowserContext,
        page: fakePage,
        browserKind: 'chrome',
        close: closeSession
      }),
      closeProfile: closeSession,
      closeAll: async () => undefined,
      isProfileActive: () => true
    };

    const adapter = new BcrGeorgeAdapter({
      supervisor,
      manifestService,
      officialPdfPollMs: 5000,
      settleDelayMs: 5
    });

    // >35 char beneficiary rejected pre-submit
    const tooLong = await adapter.executeSingleTransfer({
      transferId: 't-long',
      georgeUserId: 'user1',
      sourceIban: 'RO49AAAA1B31007593840000',
      destinationIban: 'RO98RNCB0074029236240001',
      beneficiaryName: 'A'.repeat(36),
      amountBani: '7014',
      paymentReference: 'ENGIE/1234/F1',
      stagingPdfPath: stagingPdf
    });
    expect(tooLong.kind).toBe('rejected_pre_submit');

    // Happy path: official BCR server PDF captured with modalDomVerified: true
    const ok = await adapter.executeSingleTransfer({
      transferId: 't-ok',
      georgeUserId: 'user1',
      sourceIban: 'RO49AAAA1B31007593840000',
      destinationIban: 'RO98RNCB0074029236240001',
      beneficiaryName: 'BISERICA ADVENTISTA ZIUA SAPTEA CM',
      amountBani: '7014',
      paymentReference: 'ENGIE/1234/F1',
      stagingPdfPath: stagingPdf
    });
    expect(ok.kind).toBe('confirmed');
    if (ok.kind === 'confirmed') {
      expect(ok.bankOrderId).toBe('DR20261224XYZ');
      expect(ok.proofCaptureMethod).toBe('official_bcr_server_pdf');
      expect(ok.modalDomVerified).toBe(true);
      expect(ok.pdfCapturedPath).toBe(stagingPdf);
      expect(isValidPdfBuffer(readFileSync(stagingPdf))).toBe(true);
    }
    expect(downloadClick).toHaveBeenCalledTimes(1);
    expect(logoutClick).toHaveBeenCalledTimes(1);
    expect(waitForURL).toHaveBeenCalledTimes(1);
    expect(formWaitCalls.some((s) => s.includes('receiver-name-input'))).toBe(true);
    expect(formWaitCalls.some((s) => s.includes('submit-button'))).toBe(true);
    expect(closeSession).toHaveBeenCalledTimes(1);

    // Retry path (`captureOrderPdf` with expectedModal) returns real modalDomVerified: true
    // and creates nested parent directory before saving PDF
    const retryStagingPdf = join(dir, 'nested', 'retry', 'proof.pdf');
    const retryRes = await adapter.captureOrderPdf({
      georgeUserId: 'user1',
      bankOrderId: 'DR20261224XYZ',
      stagingPdfPath: retryStagingPdf,
      expectedModal: {
        sourceIban: 'RO49AAAA1B31007593840000',
        destinationIban: 'RO98RNCB0074029236240001',
        amountBani: '7014',
        paymentReference: 'ENGIE/1234/F1'
      }
    });
    expect(retryRes.proofCaptureMethod).toBe('official_bcr_server_pdf');
    expect(retryRes.modalDomVerified).toBe(true);
    expect(isValidPdfBuffer(readFileSync(retryStagingPdf))).toBe(true);
  });

  it('waits for Angular Continue button to become enabled after filling George User ID and brings window to front', async () => {
    const manifest = JSON.parse(
      readFileSync(resolve(process.cwd(), 'selectors/muntenia-v1.json'), 'utf8')
    ) as SelectorManifest;
    const manifestService: ISelectorManifestService = {
      getManifest: () => manifest,
      getSourceInfo: () => ({ version: '1.1.0', source: 'bundled' }),
      refreshFromRemote: async () => ({ updated: false, version: '1.1.0' }),
      verifyRawManifest: () => manifest
    };

    let filledValue = '';
    const callOrder: string[] = [];
    const waitForLoadState = vi.fn(async (state?: string) => {
      callOrder.push(`loadState:${state ?? ''}`);
    });
    const waitForFunction = vi.fn(async (_fn: unknown, arg?: unknown) => {
      if (String(arg ?? '').includes('usernameInput')) {
        callOrder.push('waitForFunction:ready');
      } else if (String(arg ?? '').includes('username__button')) {
        callOrder.push('waitForFunction:btnEnabled');
      }
      return true;
    });
    const waitForResponse = vi.fn(async () => {
      callOrder.push('waitForResponse:POST');
      return { url: () => 'https://login.bcr.ro/users/login', request: () => ({ method: () => 'POST' }) };
    });
    const pressSequentially = vi.fn(async (val: string) => {
      callOrder.push('pressSequentially');
      filledValue = val;
    });
    const bringToFront = vi.fn(async () => {
      callOrder.push('bringToFront');
    });
    const continueClick = vi.fn(async () => {
      callOrder.push('continueClick');
    });
    const detachClose = vi.fn(async () => undefined);
    const terminate = vi.fn(async () => undefined);
    let currentUrl = 'https://login.bcr.ro/users/login';

    const makePage = () => ({
      url: () => currentUrl,
      goto: vi.fn(async (u: string) => {
        currentUrl = u;
      }),
      waitForLoadState,
      waitForFunction,
      waitForResponse,
      bringToFront,
      locator: (sel: string) => {
        if (sel.includes('usernameInput')) {
          return {
            first: () => ({
              isVisible: async () => true,
              click: vi.fn(async () => undefined),
              fill: vi.fn(async (val: string) => {
                filledValue = val;
              }),
              pressSequentially,
              inputValue: async () => filledValue,
              dispatchEvent: vi.fn(async () => undefined),
              waitFor: async () => new Promise(() => undefined)
            })
          };
        }
        if (sel.includes('username__button')) {
          return {
            first: () => ({
              isVisible: async () => true,
              innerText: async () => 'Continuă',
              isDisabled: async () => false,
              click: continueClick
            })
          };
        }
        return {
          count: async () => 0,
          first: () => ({ isVisible: async () => false, innerText: async () => '', click: vi.fn(async () => undefined) })
        };
      }
    });

    const handle: CleanStockBrowserHandle = {
      profile: 'bcr-george',
      profileDir: '/tmp/george',
      port: 54000,
      pid: 666666,
      connectCdp: vi.fn(async () => ({
        browser: { close: detachClose } as never,
        context: { addInitScript: vi.fn(async () => undefined) } as never,
        page: makePage() as never
      })),
      listTabs: vi.fn(async () => {
        currentUrl = 'https://george.bcr.ro/#/overview';
        return [{ id: '1', type: 'page', title: 'George', url: currentUrl }];
      }),
      isAlive: () => true,
      terminate
    };

    const supervisor: IBrowserSessionSupervisor = {
      discoverBrowser: () => ({ found: true, browser: 'chrome', executablePath: '/chrome', channel: 'chrome', checkedPaths: [] }),
      launchProfile: vi.fn(),
      closeProfile: async () => undefined,
      closeAll: async () => undefined,
      isProfileActive: () => false
    };

    const adapter = new BcrGeorgeAdapter({
      supervisor,
      manifestService,
      settleDelayMs: 0,
      cleanBrowserLauncher: async () => handle
    });

    expect(sanitizeGeorgeUserId(' 1234\u00A05678\u200B\uFEFF ')).toBe('12345678');

    const accounts = await adapter.discoverSourceAccounts(' 1234\u00A05678\u200B ');
    expect(accounts).toEqual([]);
    expect(filledValue).toBe('12345678');
    expect(pressSequentially).toHaveBeenCalledWith('12345678', { delay: 30 });
    expect(callOrder).toEqual([
      'loadState:load',
      'loadState:networkidle',
      'waitForFunction:ready',
      'pressSequentially',
      'waitForFunction:btnEnabled',
      'bringToFront',
      'waitForResponse:POST',
      'continueClick'
    ]);
    expect(waitForFunction.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(waitForResponse).toHaveBeenCalledTimes(1);
    expect(bringToFront).toHaveBeenCalledTimes(1);
    expect(continueClick).toHaveBeenCalledTimes(1);
    expect(terminate).toHaveBeenCalledTimes(1);
  });

  it('calls Deconectare and closes session in try/finally when selectors are active and execution throws', async () => {
    const logoutClick = vi.fn(async () => undefined);
    const closeSession = vi.fn(async () => undefined);

    const fakePage = {
      url: () => 'https://george.bcr.ro/#/overview',
      goto: vi.fn(async () => undefined),
      locator: (sel: string) => ({
        count: async () => 0,
        first: () => ({
          isVisible: async () => sel.includes('logout'),
          innerText: async () => (sel.includes('logout') ? 'Deconectare' : ''),
          click: logoutClick
        })
      })
    } as unknown as Page;

    const fakeContext = {
      addInitScript: vi.fn(async () => undefined)
    } as unknown as BrowserContext;

    const manifest = JSON.parse(
      readFileSync(resolve(process.cwd(), 'selectors/muntenia-v1.json'), 'utf8')
    ) as SelectorManifest;
    manifest.george.phase0Pending = false;
    manifest.george.logoutButton = ['button[data-testid="logout"]'];

    const manifestService: ISelectorManifestService = {
      getManifest: () => manifest,
      getSourceInfo: () => ({ version: '1.1.0', source: 'bundled' }),
      refreshFromRemote: async () => ({ updated: false, version: '1.1.0' }),
      verifyRawManifest: () => manifest
    };

    const supervisor: IBrowserSessionSupervisor = {
      discoverBrowser: () => ({ found: true, browser: 'chrome', executablePath: '/chrome', channel: 'chrome', checkedPaths: [] }),
      launchProfile: async () => ({
        profile: 'bcr-george',
        context: fakeContext,
        page: fakePage,
        browserKind: 'chrome',
        close: closeSession
      }),
      closeProfile: closeSession,
      closeAll: async () => undefined,
      isProfileActive: () => true
    };

    const adapter = new BcrGeorgeAdapter({ supervisor, manifestService });
    const res = await adapter.executeSingleTransfer({
      transferId: 't-fail',
      georgeUserId: 'user1',
      sourceIban: 'RO49AAAA1B31007593840000',
      destinationIban: 'RO98RNCB0074029236240001',
      beneficiaryName: 'BISERICA ADVENTISTA ZIUA SAPTEA CM',
      amountBani: '1000',
      paymentReference: 'ENGIE/1234/F1',
      stagingPdfPath: '/tmp/out.pdf'
    });
    expect(res.kind).toBe('rejected_pre_submit');
    expect(fakeContext.addInitScript).toHaveBeenCalledTimes(1);
    expect(logoutClick).toHaveBeenCalledTimes(1);
    expect(closeSession).toHaveBeenCalledTimes(1);
  });

  it('rejects pre-submit on DOM read-back mismatch and returns unknown_pending_reconcile on post-submit crash without premature #/orders navigation', async () => {
    const manifest = JSON.parse(
      readFileSync(resolve(process.cwd(), 'selectors/muntenia-v1.json'), 'utf8')
    ) as SelectorManifest;
    manifest.george.phase0Pending = false;
    manifest.george.ordersRow = ['[data-order-row]'];

    const manifestService: ISelectorManifestService = {
      getManifest: () => manifest,
      getSourceInfo: () => ({ version: '1.1.0', source: 'bundled' }),
      refreshFromRemote: async () => ({ updated: false, version: '1.1.0' }),
      verifyRawManifest: () => manifest
    };

    const makeHarness = (opts: { refReadBack: string; throwOnWaitBody?: boolean }) => {
      const submitClick = vi.fn(async () => undefined);
      const gotoCalls: string[] = [];
      let currentUrl = 'https://george.bcr.ro/#/overview';

      const fakePage = {
        url: () => currentUrl,
        goto: vi.fn(async (url: string) => {
          gotoCalls.push(url);
          currentUrl = url;
        }),
        locator: (sel: string) => {
          if (sel.includes('overview-card-main-action')) {
            return {
              count: async () => 1,
              nth: () => ({
                getAttribute: async () => '#/payment-form/currentAccount/ACC123/new-transfer'
              })
            };
          }
          if (sel.includes('g-card-overview-action-default')) {
            return {
              count: async () => 1,
              nth: () => ({ getAttribute: async () => '#/currentAccount/ACC123/transactions' })
            };
          }
          if (sel.includes('transaction-list-item-DR"')) {
            return { count: async () => 0 };
          }
          if (sel === '[data-order-row]') {
            return {
              count: async () => 1,
              nth: () => ({
                getAttribute: async () => 'ORD-PRE-1'
              })
            };
          }
          if (sel.includes('layout-product-info-product-identifier')) {
            return { first: () => ({ innerText: async () => 'RO49 AAAA 1B31 0075 9384 0000' }) };
          }
          if (sel.includes('layout-product-info-alias')) {
            return { first: () => ({ innerText: async () => 'Cont curent' }) };
          }
          if (sel.includes('layout-product-info-main-amount')) {
            return { first: () => ({ innerText: async () => '5.000,00 RON' }) };
          }
          if (sel.includes('currency-select')) {
            return { first: () => ({ isVisible: async () => true, innerText: async () => 'RON' }) };
          }
          if (sel === 'body') {
            return {
              innerText: async () => {
                if (opts.throwOnWaitBody) {
                  throw new Error('TargetClosedError: browser closed by user');
                }
                return 'Aprobă plata în aplicația George ID';
              }
            };
          }
          return {
            first: () => ({
              isVisible: async () => true,
              fill: vi.fn(async () => undefined),
              click: sel.includes('submit-button') ? submitClick : vi.fn(async () => undefined),
              innerText: async () => (sel.includes('submit-button') ? 'Trimite plata' : ''),
              getAttribute: async () => null,
              inputValue: async () => {
                if (sel.includes('base-account-input')) return 'RO98 RNCB 0074 0292 3624 0001';
                if (sel.includes('amount-input')) return '10,00';
                if (sel.includes('payment-reference-input')) return opts.refReadBack;
                return '';
              }
            })
          };
        }
      } as unknown as Page;

      const supervisor: IBrowserSessionSupervisor = {
        discoverBrowser: () => ({ found: true, browser: 'chrome', executablePath: '/chrome', channel: 'chrome', checkedPaths: [] }),
        launchProfile: async () => ({
          profile: 'bcr-george',
          context: { addInitScript: vi.fn(async () => undefined) } as unknown as BrowserContext,
          page: fakePage,
          browserKind: 'chrome',
          close: vi.fn(async () => undefined)
        }),
        closeProfile: async () => undefined,
        closeAll: async () => undefined,
        isProfileActive: () => true
      };

      return {
        adapter: new BcrGeorgeAdapter({ supervisor, manifestService, settleDelayMs: 5 }),
        submitClick,
        gotoCalls
      };
    };

    const h1 = makeHarness({ refReadBack: 'ENGIE/1234' });
    const res1 = await h1.adapter.executeSingleTransfer({
      transferId: 't-mismatch',
      georgeUserId: 'user1',
      sourceIban: 'RO49AAAA1B31007593840000',
      destinationIban: 'RO98RNCB0074029236240001',
      beneficiaryName: 'BISERICA ADVENTISTA ZIUA SAPTEA CM',
      amountBani: '1000',
      paymentReference: 'ENGIE/1234/F1',
      stagingPdfPath: '/tmp/out.pdf'
    });
    expect(res1.kind).toBe('rejected_pre_submit');
    if (res1.kind === 'rejected_pre_submit') {
      expect(res1.errorCode).toBe('FORM_READBACK_MISMATCH');
    }
    expect(h1.submitClick).not.toHaveBeenCalled();

    const h2 = makeHarness({ refReadBack: 'ENGIE/1234/F1', throwOnWaitBody: true });
    const res2 = await h2.adapter.executeSingleTransfer({
      transferId: 't-crash',
      georgeUserId: 'user1',
      sourceIban: 'RO49AAAA1B31007593840000',
      destinationIban: 'RO98RNCB0074029236240001',
      beneficiaryName: 'BISERICA ADVENTISTA ZIUA SAPTEA CM',
      amountBani: '1000',
      paymentReference: 'ENGIE/1234/F1',
      stagingPdfPath: '/tmp/out.pdf'
    });
    expect(res2.kind).toBe('unknown_pending_reconcile');
    if (res2.kind === 'unknown_pending_reconcile') {
      expect(res2.preSubmitOrderIds).toEqual([]);
      expect(res2.balanceBeforeBani).toBe('500000');
      expect(res2.errorCode).toBe('POST_SUBMIT_EXCEPTION');
    }
    expect(h2.gotoCalls.filter((u) => u.includes('#/orders')).length).toBe(0);
  });
});

describe('ManualAttachAdapter', () => {
  it('surfaces contradiction warnings and flags raster-only PDFs for visual confirmation', async () => {
    const dir = makeTempDir('manual');
    const pdfPath = join(dir, 'wrong-proof.pdf');
    writeFileSync(pdfPath, Buffer.from('%PDF-1.4 mock'));

    const archiveFs: IArchiveFs = {
      getStagingPdfPath: (id) => join(dir, `${id}.pdf`),
      ensureStagingDir: () => dir,
      archiveProofPdf: () => ({ archivedPath: join(dir, 'archived.pdf'), sha256: 'abc', sizeBytes: 13 }),
      cleanupExpiredStaging: () => 0,
      getBackupsDir: () => dir,
      computeFileSha256: () => ({ sha256: 'abc', sizeBytes: 13 })
    };

    const contradictionVerifier: IPdfVerifier = {
      verifyBankProof: async () => {
        throw new Error('unused');
      },
      inspectManualProof: async (): Promise<ManualPdfInspection> => ({
        sourcePath: pdfPath,
        sizeBytes: 13,
        mimeType: 'application/pdf',
        isImage: false,
        wasDownscaled: false,
        downscaledPath: null,
        hasTextLayer: true,
        extractedTextSample: 'Suma: 99,00 RON',
        matchesAmount: false,
        matchesInvoiceNumber: false,
        matchesIban: true,
        detectedAmountHint: '99,00 RON',
        contradictions: ['Suma din PDF (99,00 RON) nu corespunde facturii selectate (38,20 RON).'],
        previewDataUrl: null,
        requiresVisualConfirmation: false
      })
    };

    const adapter = new ManualAttachAdapter({ archiveFs, pdfVerifier: contradictionVerifier });
    const insp = await adapter.inspectPdfOrImage(SAMPLE_INVOICE, pdfPath);
    expect(insp.contradictions.length).toBeGreaterThan(0);
    expect(insp.requiresVisualConfirmation).toBe(true);

    // Raster-only PDF (e.g. Tranzactie_DR*.pdf) must require visual confirmation
    const rasterVerifier: IPdfVerifier = {
      verifyBankProof: async () => {
        throw new Error('unused');
      },
      inspectManualProof: async (): Promise<ManualPdfInspection> => ({
        sourcePath: pdfPath,
        sizeBytes: 13,
        mimeType: 'application/pdf',
        isImage: false,
        wasDownscaled: false,
        downscaledPath: null,
        hasTextLayer: false,
        extractedTextSample: '',
        matchesAmount: null,
        matchesInvoiceNumber: null,
        matchesIban: null,
        detectedAmountHint: null,
        contradictions: [],
        previewDataUrl: 'data:image/png;base64,AAA',
        requiresVisualConfirmation: true
      })
    };

    const rasterAdapter = new ManualAttachAdapter({ archiveFs, pdfVerifier: rasterVerifier });
    const rasterInsp = await rasterAdapter.inspectPdfOrImage(SAMPLE_INVOICE, pdfPath);
    expect(rasterInsp.hasTextLayer).toBe(false);
    expect(rasterInsp.requiresVisualConfirmation).toBe(true);
  });

  it('verifies portal proof before allowing cashier-only dispatch', async () => {
    const dir = makeTempDir('manual-portal');
    const portalAdapter: IPortalAdapter = {
      syncAll: async () => {
        throw new Error('unused');
      },
      getInvoiceLines: async () => [],
      uploadPaymentProof: async () => {
        throw new Error('unused');
      },
      verifyInvoicePaidWithProof: async () => ({ isPaid: false, documentsBlobId: null })
    };
    const adapter = new ManualAttachAdapter({
      archiveFs: {
        getStagingPdfPath: () => '',
        ensureStagingDir: () => dir,
        archiveProofPdf: () => ({ archivedPath: '', sha256: '', sizeBytes: 0 }),
        cleanupExpiredStaging: () => 0,
        getBackupsDir: () => dir,
        computeFileSha256: () => ({ sha256: '', sizeBytes: 0 })
      },
      pdfVerifier: {
        verifyBankProof: async () => {
          throw new Error('unused');
        },
        inspectManualProof: async () => {
          throw new Error('unused');
        }
      },
      portalAdapter
    });

    await expect(
      adapter.verifyAlreadyUploadedOnPortal({
        portalAccount: SAMPLE_PORTAL_ACCOUNT,
        password: 'pw',
        invoice: SAMPLE_INVOICE
      })
    ).rejects.toThrow(ManualProofValidationError);
  });
});

describe('WhatsAppMessenger', () => {
  it('Mode A generates strict https://wa.me URL (never whatsapp://), copies clipboard, and reveals file', async () => {
    const clipboardWrite = vi.fn();
    const openExternal = vi.fn(async () => undefined);
    const showItemInFolder = vi.fn();

    const manifestService = new SelectorManifestService({
      bundledManifestPath: resolve(process.cwd(), 'selectors/muntenia-v1.json')
    });
    const supervisor: IBrowserSessionSupervisor = {
      discoverBrowser: () => ({ found: true, browser: 'chrome', executablePath: '/chrome', channel: 'chrome', checkedPaths: [] }),
      launchProfile: vi.fn(),
      closeProfile: async () => undefined,
      closeAll: async () => undefined,
      isProfileActive: () => false
    };

    const wa = new WhatsAppMessenger({
      supervisor,
      manifestService,
      clipboardWrite,
      openExternal,
      showItemInFolder
    });

    const outcome = await wa.sendProof({
      mode: 'wa_me_manual',
      cashierPhoneE164: '+40740123456',
      messageText: 'Bună ziua! Atașez dovada.',
      archivedPdfPath: '/docs/Dovezi/2026/Speranta/dovada.pdf',
      invoiceNumber: 'ENG-2026-001',
      bankOrderId: 'ORD-1'
    });

    expect(outcome.kind).toBe('wa_me_opened');
    if (outcome.kind === 'wa_me_opened') {
      expect(outcome.waMeUrl.startsWith('https://wa.me/40740123456?text=')).toBe(true);
      expect(outcome.waMeUrl).not.toContain('whatsapp://');
    }
    expect(clipboardWrite).toHaveBeenCalledWith('Bună ziua! Atașez dovada.');
    expect(openExternal).toHaveBeenCalledTimes(1);
    expect(showItemInFolder).toHaveBeenCalledWith('/docs/Dovezi/2026/Speranta/dovada.pdf');
    expect(supervisor.launchProfile).not.toHaveBeenCalled();

    // When archivedPdfPath is empty (portal_existing cashier-only), skip showItemInFolder cleanly
    showItemInFolder.mockClear();
    const noPdfOutcome = await wa.sendProof({
      mode: 'wa_me_manual',
      cashierPhoneE164: '+40740123456',
      messageText: 'Deja încărcată pe portal.',
      archivedPdfPath: '',
      invoiceNumber: 'ENG-2026-002',
      bankOrderId: null
    });
    expect(noPdfOutcome.kind).toBe('wa_me_opened');
    expect(showItemInFolder).not.toHaveBeenCalled();
  });

  it('Mode B helpers detect RO/EN invalid-number modals, match header digits, and strictly dedup invoice/orderId', () => {
    const manifestService = new SelectorManifestService({
      bundledManifestPath: resolve(process.cwd(), 'selectors/muntenia-v1.json')
    });
    const patterns = manifestService.getManifest().whatsapp.invalidNumberTextPatterns;

    expect(matchesInvalidNumberText('Phone number shared via url is invalid.', patterns)).toBe(true);
    expect(matchesInvalidNumberText('Numărul de telefon nu este pe WhatsApp', patterns)).toBe(true);
    expect(matchesInvalidNumberText('Mesaj normal despre factură', patterns)).toBe(false);

    expect(headerMatchesPhoneDigits('+40 740 123 456', '40740123456')).toBe(true);
    expect(headerMatchesPhoneDigits('0740 123 456', '40740123456')).toBe(true);
    expect(headerMatchesPhoneDigits('+40 722 999 888', '40740123456')).toBe(false);
    // Strict safety wall (Astra D08 / 7.5): unverified saved contact names with <7 digits MUST be rejected in Mode B auto-send
    expect(headerMatchesPhoneDigits('Casier Ion Popescu', '40740123456')).toBe(false);

    // Amount-only overlap must NOT trigger dedup!
    const bubbles = ['Am trimis 38,20 RON acum o lună', 'Salutare!'];
    expect(detectDuplicateInBubbles(bubbles, 'ENG-2026-001', 'ORD-999')).toEqual({
      duplicate: false,
      matchedBy: null
    });

    // Exact invoice_number match triggers dedup
    expect(
      detectDuplicateInBubbles(['Dovada pentru ENG-2026-001 atașată'], 'ENG-2026-001', 'ORD-999')
    ).toEqual({
      duplicate: true,
      matchedBy: 'invoice_number'
    });

    // Exact orderId match triggers dedup
    expect(
      detectDuplicateInBubbles(['Ordin ORD-999 transmis'], 'OTHER-INV', 'ORD-999')
    ).toEqual({
      duplicate: true,
      matchedBy: 'order_id'
    });
  });
});
