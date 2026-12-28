import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  injectPortalLoginBanner,
  MunteniaEUtilitatiAdapter,
  parseDashboardInfoRawJson,
  PortalAuthError,
  PortalUploadError,
  type PortalCookie,
  type PortalCookieStore
} from '../src/main/adapters/portal/muntenia-eutilitati';
import { classifyAndReconcileInvoices } from '../src/main/core/invoice-sync';
import { SelectorManifestService } from '../src/main/browser/selector-manifest';
import type { CleanStockBrowserHandle } from '../src/main/browser/session-supervisor';
import type { IBrowserSessionSupervisor } from '../src/main/interfaces';
import type { PortalAccount, SyncProgressEvent } from '../src/shared/types';

const SAMPLE_PORTAL_ACCOUNT: PortalAccount = {
  id: 'acct-nord',
  label: 'Districtul Nord',
  email: 'district@example.invalid',
  kind: 'biserici',
  hasPassword: true,
  lastSyncAt: null,
  lastAnafSyncAt: null
};

const VALID_COOKIES: PortalCookie[] = [
  {
    name: 'stejarultech_session',
    value: 'sess_valid_123',
    domain: 'muntenia.e-utilitati.ro',
    path: '/'
  },
  {
    name: 'XSRF-TOKEN',
    value: 'xsrf_valid_456',
    domain: 'muntenia.e-utilitati.ro',
    path: '/'
  }
];

const tempDirs: string[] = [];

function makeTempProofPdf(): string {
  const dir = mkdtempSync(join(tmpdir(), 'portal-adapter-test-'));
  tempDirs.push(dir);
  const filePath = join(dir, 'proof.pdf');
  writeFileSync(filePath, Buffer.from('%PDF-1.6\n1 0 obj<<>>endobj\n%%EOF\n'));
  return filePath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function createManifestService(): SelectorManifestService {
  return new SelectorManifestService({
    bundledManifestPath: resolve(process.cwd(), 'selectors/muntenia-v1.json')
  });
}

function createMemoryCookieStore(initial: PortalCookie[] = VALID_COOKIES): PortalCookieStore {
  const map = new Map<string, PortalCookie[]>();
  map.set(SAMPLE_PORTAL_ACCOUNT.id, [...initial]);
  return {
    load: (id) => map.get(id) ?? null,
    save: (id, cookies) => map.set(id, cookies),
    clear: (id) => map.delete(id)
  };
}

function createDummySupervisor(): IBrowserSessionSupervisor {
  return {
    discoverBrowser: () => ({
      found: true,
      browser: 'chrome',
      executablePath: '/chrome',
      channel: 'chrome',
      checkedPaths: []
    }),
    launchProfile: vi.fn(),
    closeProfile: async () => undefined,
    closeAll: async () => undefined,
    isProfileActive: () => false
  };
}

function makeFakeResponse(opts: {
  url: string;
  method: string;
  status?: number;
  postData?: string;
  text?: string;
}) {
  return {
    url: () => opts.url,
    status: () => opts.status ?? 200,
    request: () => ({
      method: () => opts.method,
      postData: () => opts.postData ?? null
    }),
    text: async () => opts.text ?? ''
  };
}

describe('MunteniaEUtilitatiAdapter — event-driven Step 3 upload & reconnect hardening', () => {
  it('idempotently returns verified without launching Chrome when invoice is already paid with blob', async () => {
    const proofPath = makeTempProofPdf();
    const cleanBrowserLauncher = vi.fn();
    const events: SyncProgressEvent[] = [];

    const fetchImpl = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith('/panel/dashboard')) {
        return new Response('<html><a href="/logout">Ieși</a></html>', { status: 200 });
      }
      if (url.includes('/panel/dashboard/consumption235')) {
        return new Response(
          '<section data-consumption-invoices data-id="235" data-pay="1" data-iban="RO98RNCB0074029236240001"><input data-csrf value="csrf_tok_1"></section>',
          { status: 200 }
        );
      }
      if (url.endsWith('/panel/dashboard/info')) {
        return new Response(
          JSON.stringify({
            recordsTotal: 1,
            data: [
              {
                invoice_id: '9290',
                invoice_number: '99001122',
                paid: 1,
                payment_status: 0,
                documentsBlob_id: 4242
              }
            ]
          }),
          { status: 200 }
        );
      }
      return new Response('', { status: 404 });
    }) as unknown as typeof fetch;

    const adapter = new MunteniaEUtilitatiAdapter({
      supervisor: createDummySupervisor(),
      manifestService: createManifestService(),
      cookieStore: createMemoryCookieStore(),
      fetchImpl,
      cleanBrowserLauncher
    });

    const result = await adapter.uploadPaymentProof({
      portalAccount: SAMPLE_PORTAL_ACCOUNT,
      password: 'secret',
      consumptionId: '235',
      invoiceId: '9290',
      invoiceNumber: '99001122',
      issueDate: '2026-11-30',
      proofFilePath: proofPath,
      onProgress: (ev) => events.push(ev)
    });

    expect(result.verified).toBe(true);
    expect(result.portalBlobId).toBe('4242');
    expect(cleanBrowserLauncher).not.toHaveBeenCalled();
    expect(events.some((e) => e.stage === 'verifying_upload')).toBe(true);
  });

  it('waits for async POST /panel/dashboard/info table render (0 rows at domcontentloaded), uses single goto, waits for real upload POST, and polls verification', async () => {
    const proofPath = makeTempProofPdf();
    const events: SyncProgressEvent[] = [];
    const emitter = new EventEmitter();
    const gotoCalls: string[] = [];
    let tableRowsCount = 0;
    let visitCount = 0;
    let verifyPollCount = 0;
    let uploadCompleted = false;
    let dialogOpen = false;
    const waitForLoadStateCalls: string[] = [];

    const mainFrameObj = { id: 'main' };
    const fetchImpl = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith('/panel/dashboard')) {
        return new Response('<html><a href="/logout">Ieși</a></html>', { status: 200 });
      }
      if (url.includes('/panel/dashboard/consumption235')) {
        return new Response(
          '<section data-consumption-invoices data-id="235" data-pay="1" data-iban="RO98RNCB0074029236240001"><input data-csrf value="csrf_tok_1"></section>',
          { status: 200 }
        );
      }
      if (url.endsWith('/panel/dashboard/info')) {
        if (!uploadCompleted) {
          return new Response(
            JSON.stringify({
              recordsTotal: 1,
              data: [{ invoice_id: '9290', invoice_number: '99001122', paid: 0, payment_status: 0, documentsBlob_id: null }]
            }),
            { status: 200 }
          );
        }
        verifyPollCount++;
        const ready = verifyPollCount >= 2;
        return new Response(
          JSON.stringify({
            recordsTotal: 1,
            data: [
              {
                invoice_id: '9290',
                invoice_number: '99001122',
                paid: ready ? 1 : 0,
                payment_status: 0,
                documentsBlob_id: ready ? 999 : null
              }
            ]
          }),
          { status: 200 }
        );
      }
      return new Response('', { status: 404 });
    }) as unknown as typeof fetch;

    const matchedRow = {
      getAttribute: async () => '9290',
      locator: (sel: string) => {
        if (sel === '[data-key="invoice_number"] > div') {
          return {
            count: async () => 1,
            first: () => ({ innerText: async () => ' 99001122 ' })
          };
        }
        if (sel.includes('data-payment')) {
          return {
            count: async () => 1,
            first: () => ({
              waitFor: async () => undefined,
              isEnabled: async () => true,
              click: async () => {
                dialogOpen = true;
              }
            })
          };
        }
        return { count: async () => 0, first: () => ({ getAttribute: async () => null }) };
      }
    };

    const dialogLocator = {
      waitFor: async ({ state }: { state: string }) => {
        if (state === 'visible' && !dialogOpen) throw new Error('dialog not visible');
        if (state === 'hidden' && dialogOpen) {
          await new Promise<void>((r) => setTimeout(r, 80));
          if (dialogOpen) throw new Error('still open');
        }
      },
      locator: (sel: string) => {
        if (sel === '[data-payment-context]') {
          return {
            waitFor: async () => undefined,
            innerText: async () => 'Factura 99001122 — Nord'
          };
        }
        if (sel === 'input[name="method_id"]') return { inputValue: async () => '1' };
        if (sel === 'input[name="consumption_id"]') return { inputValue: async () => '235' };
        if (sel === 'input[name="invoice_id"]') return { inputValue: async () => '9290' };
        if (sel === 'input[name="month"]') return { inputValue: async () => '2026-11' };
        if (sel === 'input[name="_token"]') return { count: async () => 1, inputValue: async () => 'csrf_tok_1' };
        if (sel === 'input[type="file"][name="attachment"]') {
          let attached = false;
          return {
            waitFor: async () => undefined,
            setInputFiles: async () => {
              attached = true;
            },
            evaluate: async () => ({
              count: attached ? 1 : 0,
              name: attached ? 'proof.pdf' : '',
              size: attached ? 1024 : 0
            })
          };
        }
        return { count: async () => 0, inputValue: async () => '' };
      },
      getByRole: () => ({
        waitFor: async () => undefined,
        isEnabled: async () => true,
        click: async () => {
          // Simulate a 40ms async multipart upload POST; adapter MUST wait for this!
          setTimeout(() => {
            uploadCompleted = true;
            dialogOpen = false;
            emitter.emit(
              'response',
              makeFakeResponse({
                url: 'https://muntenia.e-utilitati.ro/panel/dashboard/pay',
                method: 'POST',
                status: 200,
                text: JSON.stringify({ success: true })
              })
            );
          }, 40);
        }
      })
    };

    const fakePage = {
      url: () => 'https://muntenia.e-utilitati.ro/panel/dashboard/consumption235?month=2026-11',
      isClosed: () => false,
      mainFrame: () => mainFrameObj,
      on: (ev: string, fn: (...args: unknown[]) => void) => emitter.on(ev, fn),
      off: (ev: string, fn: (...args: unknown[]) => void) => emitter.off(ev, fn),
      waitForLoadState: async (state: string) => {
        waitForLoadStateCalls.push(state);
      },
      goto: async (url: string) => {
        gotoCalls.push(url);
        visitCount++;
        tableRowsCount = 0; // Empty at domcontentloaded!
        const currentVisit = visitCount;
        // Simulate asynchronous AJAX table fetch populating DOM 35ms AFTER domcontentloaded
        setTimeout(() => {
          tableRowsCount = 1;
          emitter.emit(
            'response',
            makeFakeResponse({
              url: 'https://muntenia.e-utilitati.ro/panel/dashboard/info',
              method: 'POST',
              postData: 'id=235&month=2026-11',
              status: 200,
              text: JSON.stringify({
                recordsTotal: 1,
                data: [
                  {
                    invoice_id: '9290',
                    invoice_number: '99001122',
                    paid: currentVisit >= 2 ? 1 : 0,
                    documentsBlob_id: currentVisit >= 2 ? 999 : null
                  }
                ]
              })
            })
          );
        }, 35);
      },
      content: async () =>
        uploadCompleted
          ? '<html><a href="/logout">Ieși</a><a href="/panel/file999">Dovadă</a></html>'
          : '<html><a href="/logout">Ieși</a></html>',
      locator: (sel: string) => {
        if (sel === 'input[name="email"]') return { isVisible: async () => false };
        if (sel.includes('logout')) return { count: async () => 1 };
        if (sel === 'table.invoice-book__table tbody tr') {
          return {
            count: async () => tableRowsCount,
            nth: () => matchedRow
          };
        }
        if (sel === 'dialog[data-payment][open]') return dialogLocator;
        return { count: async () => 0, nth: () => ({ isVisible: async () => false, innerText: async () => '' }) };
      }
    };

    const addCookies = vi.fn(async () => undefined);
    const terminate = vi.fn(async () => undefined);
    const handle: CleanStockBrowserHandle = {
      profile: 'muntenia-portal',
      profileDir: '/tmp/prof',
      port: 54321,
      pid: 99999,
      connectCdp: async () => ({
        browser: { close: async () => undefined } as never,
        context: { addCookies } as never,
        page: fakePage as never
      }),
      listTabs: async () => [],
      isAlive: () => true,
      terminate
    };

    const adapter = new MunteniaEUtilitatiAdapter({
      supervisor: createDummySupervisor(),
      manifestService: createManifestService(),
      cookieStore: createMemoryCookieStore(),
      fetchImpl,
      cleanBrowserLauncher: async () => handle,
      tableLoadTimeoutMs: 2_000,
      uploadSubmitTimeoutMs: 2_000,
      postUploadVerifyTimeoutMs: 2_000,
      postUploadVerifyPollMs: 30
    });

    const result = await adapter.uploadPaymentProof({
      portalAccount: SAMPLE_PORTAL_ACCOUNT,
      password: 'secret',
      consumptionId: '235',
      invoiceId: '9290',
      invoiceNumber: '99001122',
      issueDate: '2026-11-30',
      proofFilePath: proofPath,
      onProgress: (ev) => events.push(ev)
    });

    // Must be called EXACTLY twice total: 1 initial load (no redundant double goto!) + 1 reload after submit
    expect(gotoCalls).toEqual([
      'https://muntenia.e-utilitati.ro/panel/dashboard/consumption235?month=2026-11',
      'https://muntenia.e-utilitati.ro/panel/dashboard/consumption235?month=2026-11'
    ]);
    expect(uploadCompleted).toBe(true);
    expect(verifyPollCount).toBeGreaterThanOrEqual(2);
    expect(waitForLoadStateCalls).toEqual([]); // Never used instant waitForLoadState('domcontentloaded')!
    expect(addCookies).toHaveBeenCalledTimes(1);
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(result.verified).toBe(true);
    expect(result.portalBlobId).toBe('999');
    expect(result.dashboardDeltaMatched).toBe(true);
    expect(events.map((e) => e.stage)).toEqual(
      expect.arrayContaining(['verifying_upload', 'loading_table', 'uploading_proof'])
    );
  });

  it('rejects with UPLOAD_SUBMIT_FAILED when submit POST returns HTTP 500 or error JSON and does not reload', async () => {
    const proofPath = makeTempProofPdf();
    const emitter = new EventEmitter();
    let gotoCount = 0;

    const fetchImpl = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith('/panel/dashboard')) return new Response('<html><a href="/logout">Ieși</a></html>', { status: 200 });
      if (url.includes('/panel/dashboard/consumption235')) {
        return new Response('<section data-consumption-invoices><input data-csrf value="csrf_1"></section>', { status: 200 });
      }
      if (url.endsWith('/panel/dashboard/info')) {
        return new Response(
          JSON.stringify({
            recordsTotal: 1,
            data: [{ invoice_id: '9290', invoice_number: '99001122', paid: 0, documentsBlob_id: null }]
          }),
          { status: 200 }
        );
      }
      return new Response('', { status: 404 });
    }) as unknown as typeof fetch;

    const matchedRow = {
      getAttribute: async () => '9290',
      locator: (sel: string) => {
        if (sel === '[data-key="invoice_number"] > div') {
          return { count: async () => 1, first: () => ({ innerText: async () => '99001122' }) };
        }
        return {
          count: async () => 1,
          first: () => ({ waitFor: async () => undefined, isEnabled: async () => true, click: async () => undefined })
        };
      }
    };

    const fakePage = {
      url: () => 'https://muntenia.e-utilitati.ro/panel/dashboard/consumption235?month=2026-11',
      isClosed: () => false,
      mainFrame: () => ({ id: 'main' }),
      on: (ev: string, fn: (...args: unknown[]) => void) => emitter.on(ev, fn),
      off: (ev: string, fn: (...args: unknown[]) => void) => emitter.off(ev, fn),
      goto: async () => {
        gotoCount++;
      },
      content: async () => '<html><a href="/logout">Ieși</a></html>',
      locator: (sel: string) => {
        if (sel === 'input[name="email"]') return { isVisible: async () => false };
        if (sel.includes('logout')) return { count: async () => 1 };
        if (sel === 'table.invoice-book__table tbody tr') return { count: async () => 1, nth: () => matchedRow };
        if (sel === 'dialog[data-payment][open]') {
          return {
            waitFor: async ({ state }: { state: string }) => {
              if (state === 'visible') return;
              return new Promise<void>(() => undefined);
            },
            locator: (s: string) => {
              if (s === '[data-payment-context]') return { waitFor: async () => undefined, innerText: async () => 'Factura 99001122' };
              if (s === 'input[name="method_id"]') return { inputValue: async () => '1' };
              if (s === 'input[name="consumption_id"]') return { inputValue: async () => '235' };
              if (s === 'input[name="invoice_id"]') return { inputValue: async () => '9290' };
              if (s === 'input[name="month"]') return { inputValue: async () => '2026-11' };
              if (s === 'input[name="_token"]') return { count: async () => 1, inputValue: async () => 'csrf_1' };
              if (s === 'input[type="file"][name="attachment"]') {
                return {
                  waitFor: async () => undefined,
                  setInputFiles: async () => undefined,
                  evaluate: async () => ({ count: 1, name: 'proof.pdf', size: 128 })
                };
              }
              return { count: async () => 0, inputValue: async () => '' };
            },
            getByRole: () => ({
              waitFor: async () => undefined,
              isEnabled: async () => true,
              click: async () => {
                setTimeout(() => {
                  emitter.emit(
                    'response',
                    makeFakeResponse({
                      url: 'https://muntenia.e-utilitati.ro/panel/dashboard/pay',
                      method: 'POST',
                      status: 500,
                      text: 'Server Error'
                    })
                  );
                }, 10);
              }
            })
          };
        }
        return { count: async () => 0, nth: () => ({ isVisible: async () => false, innerText: async () => '' }) };
      }
    };

    const adapter = new MunteniaEUtilitatiAdapter({
      supervisor: createDummySupervisor(),
      manifestService: createManifestService(),
      cookieStore: createMemoryCookieStore(),
      fetchImpl,
      cleanBrowserLauncher: async () => ({
        profile: 'muntenia-portal',
        profileDir: '/tmp/prof',
        port: 54321,
        pid: 1,
        connectCdp: async () => ({
          browser: { close: async () => undefined } as never,
          context: { addCookies: async () => undefined } as never,
          page: fakePage as never
        }),
        listTabs: async () => [],
        isAlive: () => true,
        terminate: async () => undefined
      }),
      uploadSubmitTimeoutMs: 1_000
    });

    await expect(
      adapter.uploadPaymentProof({
        portalAccount: SAMPLE_PORTAL_ACCOUNT,
        password: 'secret',
        consumptionId: '235',
        invoiceId: '9290',
        invoiceNumber: '99001122',
        issueDate: '2026-11-30',
        proofFilePath: proofPath
      })
    ).rejects.toMatchObject({ code: 'UPLOAD_SUBMIT_FAILED' });

    expect(gotoCount).toBe(1); // Did NOT blindly reload after failed POST
  });

  it('rejects empty CSRF _token and missing attached file inside payment dialog', async () => {
    const proofPath = makeTempProofPdf();
    const makeAdapterForDialog = (tokenValue: string, attachedCount: number) => {
      const fetchImpl = vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.endsWith('/panel/dashboard')) return new Response('<html><a href="/logout">Ieși</a></html>', { status: 200 });
        if (url.includes('/panel/dashboard/consumption235')) {
          return new Response('<section data-consumption-invoices><input data-csrf value="csrf_1"></section>', { status: 200 });
        }
        return new Response(
          JSON.stringify({ recordsTotal: 1, data: [{ invoice_id: '9290', invoice_number: '99001122', paid: 0 }] }),
          { status: 200 }
        );
      }) as unknown as typeof fetch;

      const matchedRow = {
        getAttribute: async () => '9290',
        locator: (sel: string) =>
          sel === '[data-key="invoice_number"] > div'
            ? { count: async () => 1, first: () => ({ innerText: async () => '99001122' }) }
            : { count: async () => 1, first: () => ({ waitFor: async () => undefined, isEnabled: async () => true, click: async () => undefined }) }
      };

      const fakePage = {
        url: () => 'https://muntenia.e-utilitati.ro/panel/dashboard/consumption235?month=2026-11',
        isClosed: () => false,
        goto: async () => undefined,
        content: async () => '<html><a href="/logout">Ieși</a></html>',
        locator: (sel: string) => {
          if (sel === 'input[name="email"]') return { isVisible: async () => false };
          if (sel.includes('logout')) return { count: async () => 1 };
          if (sel === 'table.invoice-book__table tbody tr') return { count: async () => 1, nth: () => matchedRow };
          if (sel === 'dialog[data-payment][open]') {
            return {
              waitFor: async () => undefined,
              locator: (s: string) => {
                if (s === '[data-payment-context]') return { waitFor: async () => undefined, innerText: async () => 'Factura 99001122' };
                if (s === 'input[name="method_id"]') return { inputValue: async () => '1' };
                if (s === 'input[name="consumption_id"]') return { inputValue: async () => '235' };
                if (s === 'input[name="invoice_id"]') return { inputValue: async () => '9290' };
                if (s === 'input[name="month"]') return { inputValue: async () => '2026-11' };
                if (s === 'input[name="_token"]') return { count: async () => 1, inputValue: async () => tokenValue };
                if (s === 'input[type="file"][name="attachment"]') {
                  return {
                    waitFor: async () => undefined,
                    setInputFiles: async () => undefined,
                    evaluate: async () => ({ count: attachedCount, name: attachedCount ? 'proof.pdf' : '', size: attachedCount ? 100 : 0 })
                  };
                }
                return { count: async () => 0, inputValue: async () => '' };
              }
            };
          }
          return { count: async () => 0 };
        }
      };

      return new MunteniaEUtilitatiAdapter({
        supervisor: createDummySupervisor(),
        manifestService: createManifestService(),
        cookieStore: createMemoryCookieStore(),
        fetchImpl,
        cleanBrowserLauncher: async () => ({
          profile: 'muntenia-portal',
          profileDir: '/tmp/prof',
          port: 54321,
          pid: 1,
          connectCdp: async () => ({
            browser: { close: async () => undefined } as never,
            context: { addCookies: async () => undefined } as never,
            page: fakePage as never
          }),
          listTabs: async () => [],
          isAlive: () => true,
          terminate: async () => undefined
        })
      });
    };

    await expect(
      makeAdapterForDialog('', 1).uploadPaymentProof({
        portalAccount: SAMPLE_PORTAL_ACCOUNT,
        password: 'secret',
        consumptionId: '235',
        invoiceId: '9290',
        invoiceNumber: '99001122',
        issueDate: '2026-11-30',
        proofFilePath: proofPath
      })
    ).rejects.toMatchObject({ code: 'CSRF_TOKEN_MISSING' });

    await expect(
      makeAdapterForDialog('csrf_ok', 0).uploadPaymentProof({
        portalAccount: SAMPLE_PORTAL_ACCOUNT,
        password: 'secret',
        consumptionId: '235',
        invoiceId: '9290',
        invoiceNumber: '99001122',
        issueDate: '2026-11-30',
        proofFilePath: proofPath
      })
    ).rejects.toMatchObject({ code: 'FILE_ATTACH_FAILED' });
  });

  it('hardens clean-login reconnect: requires authenticated /panel/ DOM AND stejarultech_session cookie', async () => {
    const emptyCookieStore: PortalCookieStore = {
      load: () => null,
      save: vi.fn(),
      clear: vi.fn()
    };

    const runReconnect = async (opts: { authedOnReconnect: boolean; cookies: PortalCookie[] }) => {
      let connectCount = 0;
      const terminate = vi.fn(async () => undefined);
      const handle: CleanStockBrowserHandle = {
        profile: 'muntenia-portal',
        profileDir: '/tmp/prof',
        port: 54321,
        pid: 1,
        connectCdp: async () => {
          connectCount++;
          const isReconnect = connectCount >= 2;
          const authed = isReconnect && opts.authedOnReconnect;
          return {
            browser: { close: async () => undefined } as never,
            context: {
              cookies: async () =>
                opts.cookies.map((c) => ({
                  ...c,
                  expires: -1,
                  httpOnly: true,
                  secure: true,
                  sameSite: 'Lax' as const
                }))
            } as never,
            page: {
              url: () =>
                authed
                  ? 'https://muntenia.e-utilitati.ro/panel/dashboard'
                  : 'https://muntenia.e-utilitati.ro/',
              isClosed: () => false,
              waitForLoadState: async () => undefined,
              bringToFront: async () => undefined,
              goto: async () => undefined,
              content: async () => (authed ? '<a href="/logout">Ieși</a>' : '<input name="password" />'),
              locator: (sel: string) => {
                if (sel === 'input[name="email"]') return { isVisible: async () => !authed, fill: async () => undefined };
                if (sel === 'input[name="password"]') return { fill: async () => undefined };
                if (sel === 'input[name="code"]') return { count: async () => 0, fill: async () => undefined };
                if (sel === 'input[name="remember"]') return { count: async () => 0 };
                if (sel === '.cf-turnstile') return { count: async () => 1 };
                if (sel === 'input[name="cf-turnstile-response"]') return { first: () => ({ inputValue: async () => '' }) };
                if (sel.includes('logout')) return { count: async () => (authed ? 1 : 0) };
                return { count: async () => 0, nth: () => ({ isVisible: async () => false, innerText: async () => '' }) };
              }
            } as never
          };
        },
        listTabs: async () => [
          {
            id: 't1',
            type: 'page',
            title: 'Portal',
            url: 'https://muntenia.e-utilitati.ro/panel/dashboard'
          }
        ],
        isAlive: () => true,
        terminate
      };

      const adapter = new MunteniaEUtilitatiAdapter({
        supervisor: createDummySupervisor(),
        manifestService: createManifestService(),
        cookieStore: emptyCookieStore,
        cleanBrowserLauncher: async () => handle,
        cleanLoginSilentWaitMs: 50,
        cleanLoginPollIntervalMs: 20,
        cleanLoginTimeoutMs: 500,
        authReconnectTimeoutMs: 120
      });

      const err = await adapter.syncAll(SAMPLE_PORTAL_ACCOUNT, 'secret').catch((e) => e);
      expect(terminate).toHaveBeenCalledTimes(1);
      return err;
    };

    const unauthedErr = await runReconnect({ authedOnReconnect: false, cookies: VALID_COOKIES });
    expect(unauthedErr).toBeInstanceOf(PortalAuthError);
    expect((unauthedErr as PortalAuthError).code).toBe('AUTH_FAILED');

    const missingSessionErr = await runReconnect({
      authedOnReconnect: true,
      cookies: [{ name: 'XSRF-TOKEN', value: 'only_xsrf', domain: 'muntenia.e-utilitati.ro', path: '/' }]
    });
    expect(missingSessionErr).toBeInstanceOf(PortalAuthError);
    expect((missingSessionErr as PortalAuthError).code).toBe('AUTH_FAILED');
  });

  it('waits for in-flight upload POST even when <dialog> hides optimistically before response arrives', async () => {
    const proofPath = makeTempProofPdf();
    const emitter = new EventEmitter();
    let uploadFinished = false;
    let gotoCount = 0;
    let reloadHappenedBeforePostFinished = false;

    const fetchImpl = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith('/panel/dashboard')) return new Response('<html><a href="/logout">Ieși</a></html>', { status: 200 });
      if (url.includes('/panel/dashboard/consumption235')) {
        return new Response('<section data-consumption-invoices><input data-csrf value="csrf_1"></section>', { status: 200 });
      }
      return new Response(
        JSON.stringify({
          recordsTotal: 1,
          data: [
            {
              invoice_id: '9290',
              invoice_number: '99001122',
              paid: uploadFinished ? 1 : 0,
              documentsBlob_id: uploadFinished ? 555 : null
            }
          ]
        }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;

    let dialogOpen = true;
    const reqObj = {
      method: () => 'POST',
      url: () => 'https://muntenia.e-utilitati.ro/panel/dashboard/pay'
    };

    const matchedRow = {
      getAttribute: async () => '9290',
      locator: (sel: string) =>
        sel === '[data-key="invoice_number"] > div'
          ? { count: async () => 1, first: () => ({ innerText: async () => '99001122' }) }
          : { count: async () => 1, first: () => ({ waitFor: async () => undefined, isEnabled: async () => true, click: async () => undefined }) }
    };

    const fakePage = {
      url: () => 'https://muntenia.e-utilitati.ro/panel/dashboard/consumption235?month=2026-11',
      isClosed: () => false,
      mainFrame: () => ({ id: 'main' }),
      on: (ev: string, fn: (...args: unknown[]) => void) => emitter.on(ev, fn),
      off: (ev: string, fn: (...args: unknown[]) => void) => emitter.off(ev, fn),
      goto: async () => {
        gotoCount++;
        if (gotoCount >= 2 && !uploadFinished) {
          reloadHappenedBeforePostFinished = true;
        }
      },
      content: async () =>
        uploadFinished
          ? '<html><a href="/logout">Ieși</a><a href="/panel/file555">Dovadă</a></html>'
          : '<html><a href="/logout">Ieși</a></html>',
      locator: (sel: string) => {
        if (sel === 'input[name="email"]') return { isVisible: async () => false };
        if (sel.includes('logout')) return { count: async () => 1 };
        if (sel === 'table.invoice-book__table tbody tr') return { count: async () => 1, nth: () => matchedRow };
        if (sel === 'dialog[data-payment][open]') {
          return {
            waitFor: async ({ state }: { state: string }) => {
              if (state === 'visible') return;
              // Dialog closes optimistically at ~15ms while upload POST is STILL in flight until ~110ms!
              const deadline = Date.now() + 500;
              while (dialogOpen && Date.now() < deadline) {
                await new Promise((r) => setTimeout(r, 10));
              }
            },
            locator: (s: string) => {
              if (s === '[data-payment-context]') return { waitFor: async () => undefined, innerText: async () => 'Factura 99001122' };
              if (s === 'input[name="method_id"]') return { inputValue: async () => '1' };
              if (s === 'input[name="consumption_id"]') return { inputValue: async () => '235' };
              if (s === 'input[name="invoice_id"]') return { inputValue: async () => '9290' };
              if (s === 'input[name="month"]') return { inputValue: async () => '2026-11' };
              if (s === 'input[name="_token"]') return { count: async () => 1, inputValue: async () => 'csrf_1' };
              if (s === 'input[type="file"][name="attachment"]') {
                return {
                  waitFor: async () => undefined,
                  setInputFiles: async () => undefined,
                  evaluate: async () => ({ count: 1, name: 'proof.pdf', size: 128 })
                };
              }
              return { count: async () => 0, inputValue: async () => '' };
            },
            getByRole: () => ({
              waitFor: async () => undefined,
              isEnabled: async () => true,
              click: async () => {
                // Dispatch in-flight POST immediately, close dialog at 15ms, resolve POST at 110ms
                emitter.emit('request', reqObj);
                setTimeout(() => {
                  dialogOpen = false;
                }, 15);
                setTimeout(() => {
                  uploadFinished = true;
                  emitter.emit('response', {
                    url: () => reqObj.url(),
                    status: () => 200,
                    request: () => reqObj,
                    text: async () => JSON.stringify({ success: true })
                  });
                }, 110);
              }
            })
          };
        }
        return { count: async () => 0, nth: () => ({ isVisible: async () => false, innerText: async () => '' }) };
      }
    };

    const adapter = new MunteniaEUtilitatiAdapter({
      supervisor: createDummySupervisor(),
      manifestService: createManifestService(),
      cookieStore: createMemoryCookieStore(),
      fetchImpl,
      cleanBrowserLauncher: async () => ({
        profile: 'muntenia-portal',
        profileDir: '/tmp/prof',
        port: 54321,
        pid: 1,
        connectCdp: async () => ({
          browser: { close: async () => undefined } as never,
          context: { addCookies: async () => undefined } as never,
          page: fakePage as never
        }),
        listTabs: async () => [],
        isAlive: () => true,
        terminate: async () => undefined
      }),
      uploadSubmitTimeoutMs: 2_000,
      postUploadVerifyTimeoutMs: 1_000,
      postUploadVerifyPollMs: 20
    });

    const result = await adapter.uploadPaymentProof({
      portalAccount: SAMPLE_PORTAL_ACCOUNT,
      password: 'secret',
      consumptionId: '235',
      invoiceId: '9290',
      invoiceNumber: '99001122',
      issueDate: '2026-11-30',
      proofFilePath: proofPath
    });

    expect(reloadHappenedBeforePostFinished).toBe(false);
    expect(uploadFinished).toBe(true);
    expect(result.verified).toBe(true);
    expect(result.portalBlobId).toBe('555');
  });

  it('fails fast with UPLOAD_SUBMIT_FAILED on requestfailed without stalling until submit timeout', async () => {
    const proofPath = makeTempProofPdf();
    const emitter = new EventEmitter();
    let gotoCount = 0;

    const fetchImpl = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith('/panel/dashboard')) return new Response('<html><a href="/logout">Ieși</a></html>', { status: 200 });
      if (url.includes('/panel/dashboard/consumption235')) {
        return new Response('<section data-consumption-invoices><input data-csrf value="csrf_1"></section>', { status: 200 });
      }
      return new Response(
        JSON.stringify({ recordsTotal: 1, data: [{ invoice_id: '9290', invoice_number: '99001122', paid: 0 }] }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;

    const reqObj = {
      method: () => 'POST',
      url: () => 'https://muntenia.e-utilitati.ro/panel/dashboard/pay',
      failure: () => ({ errorText: 'net::ERR_CONNECTION_RESET' })
    };

    const matchedRow = {
      getAttribute: async () => '9290',
      locator: (sel: string) =>
        sel === '[data-key="invoice_number"] > div'
          ? { count: async () => 1, first: () => ({ innerText: async () => '99001122' }) }
          : { count: async () => 1, first: () => ({ waitFor: async () => undefined, isEnabled: async () => true, click: async () => undefined }) }
    };

    const fakePage = {
      url: () => 'https://muntenia.e-utilitati.ro/panel/dashboard/consumption235?month=2026-11',
      isClosed: () => false,
      mainFrame: () => ({ id: 'main' }),
      on: (ev: string, fn: (...args: unknown[]) => void) => emitter.on(ev, fn),
      off: (ev: string, fn: (...args: unknown[]) => void) => emitter.off(ev, fn),
      goto: async () => {
        gotoCount++;
      },
      content: async () => '<html><a href="/logout">Ieși</a></html>',
      locator: (sel: string) => {
        if (sel === 'input[name="email"]') return { isVisible: async () => false };
        if (sel.includes('logout')) return { count: async () => 1 };
        if (sel === 'table.invoice-book__table tbody tr') return { count: async () => 1, nth: () => matchedRow };
        if (sel === 'dialog[data-payment][open]') {
          return {
            waitFor: async ({ state }: { state: string }) => {
              if (state === 'visible') return;
              return new Promise<void>(() => undefined);
            },
            locator: (s: string) => {
              if (s === '[data-payment-context]') return { waitFor: async () => undefined, innerText: async () => 'Factura 99001122' };
              if (s === 'input[name="method_id"]') return { inputValue: async () => '1' };
              if (s === 'input[name="consumption_id"]') return { inputValue: async () => '235' };
              if (s === 'input[name="invoice_id"]') return { inputValue: async () => '9290' };
              if (s === 'input[name="month"]') return { inputValue: async () => '2026-11' };
              if (s === 'input[name="_token"]') return { count: async () => 1, inputValue: async () => 'csrf_1' };
              if (s === 'input[type="file"][name="attachment"]') {
                return {
                  waitFor: async () => undefined,
                  setInputFiles: async () => undefined,
                  evaluate: async () => ({ count: 1, name: 'proof.pdf', size: 128 })
                };
              }
              return { count: async () => 0, inputValue: async () => '' };
            },
            getByRole: () => ({
              waitFor: async () => undefined,
              isEnabled: async () => true,
              click: async () => {
                emitter.emit('request', reqObj);
                setTimeout(() => {
                  emitter.emit('requestfailed', reqObj);
                }, 15);
              }
            })
          };
        }
        return { count: async () => 0, nth: () => ({ isVisible: async () => false, innerText: async () => '' }) };
      }
    };

    const adapter = new MunteniaEUtilitatiAdapter({
      supervisor: createDummySupervisor(),
      manifestService: createManifestService(),
      cookieStore: createMemoryCookieStore(),
      fetchImpl,
      cleanBrowserLauncher: async () => ({
        profile: 'muntenia-portal',
        profileDir: '/tmp/prof',
        port: 54321,
        pid: 1,
        connectCdp: async () => ({
          browser: { close: async () => undefined } as never,
          context: { addCookies: async () => undefined } as never,
          page: fakePage as never
        }),
        listTabs: async () => [],
        isAlive: () => true,
        terminate: async () => undefined
      }),
      uploadSubmitTimeoutMs: 5_000
    });

    const start = Date.now();
    await expect(
      adapter.uploadPaymentProof({
        portalAccount: SAMPLE_PORTAL_ACCOUNT,
        password: 'secret',
        consumptionId: '235',
        invoiceId: '9290',
        invoiceNumber: '99001122',
        issueDate: '2026-11-30',
        proofFilePath: proofPath
      })
    ).rejects.toMatchObject({ code: 'UPLOAD_SUBMIT_FAILED' });

    expect(Date.now() - start).toBeLessThan(1_000);
    expect(gotoCount).toBe(1);
  });

  it('matches live "Adaugă dovada plății" button immediately without 30s stall when [data-invoice-id] is absent', async () => {
    const proofPath = makeTempProofPdf();
    const emitter = new EventEmitter();
    let clickedSelector = '';
    let uploadCompleted = false;
    let dialogOpen = false;
    let childGetAttrCalled = false;

    const fetchImpl = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith('/panel/dashboard')) return new Response('<html><a href="/logout">Ieși</a></html>', { status: 200 });
      if (url.includes('/panel/dashboard/consumption235')) {
        return new Response('<section data-consumption-invoices><input data-csrf value="csrf_1"></section>', { status: 200 });
      }
      return new Response(
        JSON.stringify({
          recordsTotal: 1,
          data: [
            {
              invoice_id: '9290',
              invoice_number: '99001122',
              paid: uploadCompleted ? 1 : 0,
              documentsBlob_id: uploadCompleted ? 888 : null
            }
          ]
        }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;

    const matchedRow = {
      getAttribute: async () => null, // No data-invoice-id on <tr> (matches live Muntenia DOM!)
      locator: (sel: string) => {
        if (sel === '[data-key="invoice_number"] > div') {
          return { count: async () => 1, first: () => ({ innerText: async () => '99001122' }) };
        }
        if (sel === '[data-invoice-id]') {
          return {
            count: async () => 0, // Absent inside row!
            first: () => ({
              getAttribute: async () => {
                childGetAttrCalled = true;
                // Simulate Playwright's 30s auto-wait stall if adapter forgets count() guard!
                await new Promise((r) => setTimeout(r, 30_000));
                return null;
              }
            })
          };
        }
        if (sel.includes('Adaugă dovada plății')) {
          return {
            count: async () => 1,
            first: () => ({
              waitFor: async () => undefined,
              isEnabled: async () => true,
              click: async () => {
                clickedSelector = sel;
                dialogOpen = true;
              }
            })
          };
        }
        return { count: async () => 0 };
      }
    };

    const reqObj = {
      method: () => 'POST',
      url: () => 'https://muntenia.e-utilitati.ro/panel/dashboard/pay'
    };

    const fakePage = {
      url: () => 'https://muntenia.e-utilitati.ro/panel/dashboard/consumption235?month=2026-11',
      isClosed: () => false,
      mainFrame: () => ({ id: 'main' }),
      on: (ev: string, fn: (...args: unknown[]) => void) => emitter.on(ev, fn),
      off: (ev: string, fn: (...args: unknown[]) => void) => emitter.off(ev, fn),
      goto: async () => undefined,
      content: async () =>
        uploadCompleted
          ? '<html><a href="/logout">Ieși</a><a href="/panel/file888">Dovadă</a></html>'
          : '<html><a href="/logout">Ieși</a></html>',
      locator: (sel: string) => {
        if (sel === 'input[name="email"]') return { isVisible: async () => false };
        if (sel.includes('logout')) return { count: async () => 1 };
        if (sel === 'table.invoice-book__table tbody tr') return { count: async () => 1, nth: () => matchedRow };
        if (sel === 'dialog[data-payment][open]') {
          return {
            waitFor: async ({ state }: { state: string }) => {
              if (state === 'visible' && !dialogOpen) throw new Error('dialog not visible');
            },
            locator: (s: string) => {
              if (s === '[data-payment-context]') return { waitFor: async () => undefined, innerText: async () => 'Factura 99001122' };
              if (s === 'input[name="method_id"]') return { inputValue: async () => '1' };
              if (s === 'input[name="consumption_id"]') return { inputValue: async () => '235' };
              if (s === 'input[name="invoice_id"]') return { inputValue: async () => '9290' };
              if (s === 'input[name="month"]') return { inputValue: async () => '2026-11' };
              if (s === 'input[name="_token"]') return { count: async () => 1, inputValue: async () => 'csrf_1' };
              if (s === 'input[type="file"][name="attachment"]') {
                return {
                  waitFor: async () => undefined,
                  setInputFiles: async () => undefined,
                  evaluate: async () => ({ count: 1, name: 'proof.pdf', size: 256 })
                };
              }
              return { count: async () => 0, inputValue: async () => '' };
            },
            getByRole: () => ({
              waitFor: async () => undefined,
              isEnabled: async () => true,
              click: async () => {
                emitter.emit('request', reqObj);
                setTimeout(() => {
                  uploadCompleted = true;
                  dialogOpen = false;
                  emitter.emit('response', {
                    url: () => reqObj.url(),
                    status: () => 200,
                    request: () => reqObj,
                    text: async () => JSON.stringify({ success: true })
                  });
                }, 15);
              }
            })
          };
        }
        return { count: async () => 0, nth: () => ({ isVisible: async () => false, innerText: async () => '' }) };
      }
    };

    const adapter = new MunteniaEUtilitatiAdapter({
      supervisor: createDummySupervisor(),
      manifestService: createManifestService(),
      cookieStore: createMemoryCookieStore(),
      fetchImpl,
      cleanBrowserLauncher: async () => ({
        profile: 'muntenia-portal',
        profileDir: '/tmp/prof',
        port: 54321,
        pid: 1,
        connectCdp: async () => ({
          browser: { close: async () => undefined } as never,
          context: { addCookies: async () => undefined } as never,
          page: fakePage as never
        }),
        listTabs: async () => [],
        isAlive: () => true,
        terminate: async () => undefined
      }),
      tableLoadTimeoutMs: 2_000,
      uploadSubmitTimeoutMs: 2_000,
      postUploadVerifyTimeoutMs: 1_000,
      postUploadVerifyPollMs: 20
    });

    const start = Date.now();
    const result = await adapter.uploadPaymentProof({
      portalAccount: SAMPLE_PORTAL_ACCOUNT,
      password: 'secret',
      consumptionId: '235',
      invoiceId: '9290',
      invoiceNumber: '99001122',
      issueDate: '2026-11-30',
      proofFilePath: proofPath
    });

    expect(Date.now() - start).toBeLessThan(1_000);
    expect(childGetAttrCalled).toBe(false);
    expect(clickedSelector).toContain('Adaugă dovada plății');
    expect(result.verified).toBe(true);
    expect(result.portalBlobId).toBe('888');
  });

  it('includes matched row actual buttons/attributes in PAY_TRIGGER_MISSING technical diagnostics', async () => {
    const proofPath = makeTempProofPdf();
    const fetchImpl = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith('/panel/dashboard')) return new Response('<html><a href="/logout">Ieși</a></html>', { status: 200 });
      if (url.includes('/panel/dashboard/consumption235')) {
        return new Response('<section data-consumption-invoices><input data-csrf value="csrf_1"></section>', { status: 200 });
      }
      return new Response(
        JSON.stringify({ recordsTotal: 1, data: [{ invoice_id: '9290', invoice_number: '99001122', paid: 0 }] }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;

    const matchedRow = {
      getAttribute: async () => null,
      locator: (sel: string) => {
        if (sel === '[data-key="invoice_number"] > div') {
          return { count: async () => 1, first: () => ({ innerText: async () => '99001122' }) };
        }
        if (sel === '[data-invoice-id]') {
          return { count: async () => 0 };
        }
        if (sel === 'button, a') {
          return {
            count: async () => 1,
            nth: () => ({
              evaluate: async () => '<button data-custom-action="foo">Vezi liniile</>'
            })
          };
        }
        return { count: async () => 0 };
      }
    };

    const fakePage = {
      url: () => 'https://muntenia.e-utilitati.ro/panel/dashboard/consumption235?month=2026-11',
      isClosed: () => false,
      goto: async () => undefined,
      content: async () => '<html><a href="/logout">Ieși</a></html>',
      locator: (sel: string) => {
        if (sel === 'input[name="email"]') return { isVisible: async () => false };
        if (sel.includes('logout')) return { count: async () => 1 };
        if (sel === 'table.invoice-book__table tbody tr') return { count: async () => 1, nth: () => matchedRow };
        return { count: async () => 0 };
      }
    };

    const adapter = new MunteniaEUtilitatiAdapter({
      supervisor: createDummySupervisor(),
      manifestService: createManifestService(),
      cookieStore: createMemoryCookieStore(),
      fetchImpl,
      cleanBrowserLauncher: async () => ({
        profile: 'muntenia-portal',
        profileDir: '/tmp/prof',
        port: 54321,
        pid: 1,
        connectCdp: async () => ({
          browser: { close: async () => undefined } as never,
          context: { addCookies: async () => undefined } as never,
          page: fakePage as never
        }),
        listTabs: async () => [],
        isAlive: () => true,
        terminate: async () => undefined
      })
    });

    const err = await adapter
      .uploadPaymentProof({
        portalAccount: SAMPLE_PORTAL_ACCOUNT,
        password: 'secret',
        consumptionId: '235',
        invoiceId: '9290',
        invoiceNumber: '99001122',
        issueDate: '2026-11-30',
        proofFilePath: proofPath
      })
      .catch((e) => e);

    expect(err).toBeInstanceOf(PortalUploadError);
    expect((err as PortalUploadError).code).toBe('PAY_TRIGGER_MISSING');
    expect((err as PortalUploadError).technical).toContain('Vezi liniile');
    expect((err as PortalUploadError).technical).toContain('data-custom-action="foo"');
  });

  it('syncAll with allowInteractiveLogin=false uses cached cookies silently and never launches Chrome on missing or expired session', async () => {
    const cleanBrowserLauncher = vi.fn();

    // 1. Valid cached cookies -> succeeds without launching Chrome
    const fetchOk = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith('/panel/dashboard')) {
        return new Response(
          '<html><a href="/logout">Ieși</a><span class="dashboard__total-value">0,00 lei</span></html>',
          { status: 200 }
        );
      }
      return new Response('', { status: 404 });
    }) as unknown as typeof fetch;

    const adapterOk = new MunteniaEUtilitatiAdapter({
      supervisor: createDummySupervisor(),
      manifestService: createManifestService(),
      cookieStore: createMemoryCookieStore(),
      fetchImpl: fetchOk,
      cleanBrowserLauncher
    });

    const synced = await adapterOk.syncAll(SAMPLE_PORTAL_ACCOUNT, 'secret', undefined, {
      allowInteractiveLogin: false
    });
    expect(synced.portalAccountId).toBe(SAMPLE_PORTAL_ACCOUNT.id);
    expect(cleanBrowserLauncher).not.toHaveBeenCalled();

    // 2. Missing cookies -> throws SESSION_EXPIRED without launching Chrome
    const adapterMissing = new MunteniaEUtilitatiAdapter({
      supervisor: createDummySupervisor(),
      manifestService: createManifestService(),
      cookieStore: createMemoryCookieStore([]),
      fetchImpl: fetchOk,
      cleanBrowserLauncher
    });

    await expect(
      adapterMissing.syncAll(SAMPLE_PORTAL_ACCOUNT, 'secret', undefined, {
        allowInteractiveLogin: false
      })
    ).rejects.toMatchObject({ code: 'SESSION_EXPIRED' });
    expect(cleanBrowserLauncher).not.toHaveBeenCalled();

    // 3. Rejected cookies (login HTML returned) -> throws SESSION_EXPIRED without launching Chrome
    const fetchRejected = vi.fn(async () => {
      return new Response('<html><form action="/login"><input name="email"></form></html>', {
        status: 200
      });
    }) as unknown as typeof fetch;

    const adapterExpired = new MunteniaEUtilitatiAdapter({
      supervisor: createDummySupervisor(),
      manifestService: createManifestService(),
      cookieStore: createMemoryCookieStore(),
      fetchImpl: fetchRejected,
      cleanBrowserLauncher
    });

    await expect(
      adapterExpired.syncAll(SAMPLE_PORTAL_ACCOUNT, 'secret', undefined, {
        allowInteractiveLogin: false
      })
    ).rejects.toMatchObject({ code: 'SESSION_EXPIRED' });
    expect(cleanBrowserLauncher).not.toHaveBeenCalled();
  });

  it('delegates parseDashboardInfoRawJson to classifyAndReconcileInvoices identically (6.7) and returns exact remainingBani in verifyInvoicePaidWithProof (6.1)', async () => {
    const rawJson = JSON.stringify({
      recordsTotal: 3,
      data: [
        { invoice_id: '1', invoice_number: 'F1', provider_name: 'ENGIE', referinta_conferinta: '0236', issue_date: '2026-12-01', suma: 100.25, paid_amount: 0, currencyID: 'EUR', paid: 0, payment_status: 0 },
        { invoice_id: '2', invoice_number: 'F2', provider_name: 'APA', referinta_conferinta: 'n/a', issue_date: '2026-12-01', suma: 50, paid_amount: 0, currencyID: 'RON', paid: 0, payment_status: 0 },
        { invoice_id: '3', invoice_number: 'F3', provider_name: 'PPC', referinta_conferinta: '0236', issue_date: '2026-12-01', suma: 75.5, paid_amount: 0, currencyID: 'RON', paid: 0, payment_status: 0 }
      ]
    });

    const parsed = parseDashboardInfoRawJson(rawJson, {
      portalAccountId: 'acct-nord',
      consumptionId: '235',
      locationName: 'Nord',
      locationIban: 'RO98RNCB0074029236240001',
      payEnabled: true,
      dashboardBalanceBani: -22575n,
      nowIso: '2026-12-25T10:00:00Z'
    });
    const direct = classifyAndReconcileInvoices(
      'acct-nord',
      [
        {
          consumptionId: '235',
          locationName: 'Nord',
          destinationIban: 'RO98RNCB0074029236240001',
          payEnabled: true,
          rule: 'BANK_TRANSFER',
          dashboardBalanceTextOrBani: '-22575',
          isAlreadyBani: true,
          recordsTotal: 3,
          rows: JSON.parse(rawJson).data
        }
      ],
      '2026-12-25T10:00:00Z'
    );

    expect(parsed.rows.map((r) => r.classification)).toEqual(
      direct.invoices.map((r) => r.classification)
    );
    expect(parsed.rows[0]!.classification).toBe('UNKNOWN_CURRENCY');
    expect(parsed.rows[1]!.classification).toBe('BLOCKED_DUMMY_REF');
    expect(parsed.rows[2]!.classification).toBe('PAYABLE');

    const fetchImpl = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith('/panel/dashboard')) {
        return new Response('<html><a href="/logout">Ieși</a></html>', { status: 200 });
      }
      if (url.includes('/panel/dashboard/consumption235')) {
        return new Response(
          '<section data-consumption-invoices data-id="235" data-pay="1" data-iban="RO98RNCB0074029236240001"><input data-csrf value="tok"></section>',
          { status: 200 }
        );
      }
      return new Response(rawJson, { status: 200 });
    }) as unknown as typeof fetch;

    const adapter = new MunteniaEUtilitatiAdapter({
      supervisor: createDummySupervisor(),
      manifestService: createManifestService(),
      cookieStore: createMemoryCookieStore(),
      fetchImpl
    });

    const live = await adapter.verifyInvoicePaidWithProof(
      SAMPLE_PORTAL_ACCOUNT,
      'secret',
      '235',
      '3',
      '2026-12-01'
    );
    expect(live.found).toBe(true);
    expect(live.isPaid).toBe(false);
    expect(live.remainingBani).toBe('7550');
    expect(live.currencyId).toBe('RON');
    expect(live.destinationIban).toBe('RO98RNCB0074029236240001');
  });
});

describe('parseInvoiceLinesResponse — classic, UBL e-Factura & Romanian aliases', () => {
  it('parses classic, UBL camelCase, nested { value, unitCode }, Romanian keys, computed total, and description-only lines', async () => {
    const { parseInvoiceLinesResponse, inspectInvoiceLinesKeyNames } = await import(
      '../src/main/adapters/portal/muntenia-portal-parsers'
    );

    const classic = parseInvoiceLinesResponse(
      JSON.stringify({
        data: [
          { description: 'Energie electrică', quantity: '120', unit_price: '0.85', total: '102.00', vat: '19%' }
        ]
      })
    );
    expect(classic).toEqual([
      {
        description: 'Energie electrică',
        quantity: '120',
        unitPrice: '0.85',
        total: '102.00',
        vat: '19%',
        totalEstimated: false,
        vatIncluded: 'unknown'
      }
    ]);

    const ubl = parseInvoiceLinesResponse(
      JSON.stringify({
        items: [
          {
            name: 'Furnizare gaze naturale',
            description: 'Consum energie termică',
            invoicedQuantity: { value: '420', unitCode: 'KWH' },
            priceAmount: { amount: '0.28' },
            lineExtensionAmount: '117.60',
            taxPercent: 19,
            startDate: '2026-11-01',
            endDate: '2026-11-30'
          }
        ]
      })
    );
    expect(ubl[0]).toEqual({
      description: 'Furnizare gaze naturale',
      details: 'Consum energie termică',
      quantity: '420',
      unit: 'kWh',
      unitPrice: '0.28',
      total: '117.60',
      vat: '19%',
      period: '2026-11-01 – 2026-11-30',
      totalEstimated: false,
      vatIncluded: 'excluded'
    });

    const roComputed = parseInvoiceLinesResponse(
      JSON.stringify([
        {
          denumire: 'Apă rece',
          cantitate: '10,5',
          um: 'MC',
          pretUnitar: '8,20',
          cotaTva: '9'
        }
      ])
    );
    expect(roComputed[0]).toMatchObject({
      description: 'Apă rece',
      quantity: '10,5',
      unit: 'm³',
      unitPrice: '8,20',
      total: '86.10',
      vat: '9%',
      totalEstimated: true,
      vatIncluded: 'unknown'
    });

    const descOnlyRaw = JSON.stringify({ data: [{ description: 'Acciză' }] });
    const descOnly = parseInvoiceLinesResponse(descOnlyRaw);
    expect(descOnly).toEqual([
      {
        description: 'Acciză',
        quantity: '',
        unitPrice: '',
        total: '',
        vat: '',
        totalEstimated: false,
        vatIncluded: 'unknown'
      }
    ]);
    expect(inspectInvoiceLinesKeyNames(descOnlyRaw)).toEqual(['description']);
  });

  it('sets vatIncluded accurately for included, excluded, and unknown total keys', async () => {
    const { parseInvoiceLinesResponse } = await import(
      '../src/main/adapters/portal/muntenia-portal-parsers'
    );
    const rows = parseInvoiceLinesResponse(
      JSON.stringify({
        data: [
          { description: 'Cu TVA', quantity: '1', unit_price: '119.00', totalCuTva: '119.00' },
          { description: 'Fara TVA', quantity: '1', unit_price: '100.00', valoareFaraTva: '100.00' },
          { description: 'Net', quantity: '2', unit_price: '50.00', netAmount: '100.00' },
          { description: 'Necunoscut', quantity: '2', unit_price: '25.00', valoare: '50.00' },
          { description: 'Estimat', quantity: '3', unit_price: '10.00' }
        ]
      })
    );
    expect(rows[0]).toMatchObject({ totalEstimated: false, vatIncluded: 'included' });
    expect(rows[1]).toMatchObject({ totalEstimated: false, vatIncluded: 'excluded' });
    expect(rows[2]).toMatchObject({ totalEstimated: false, vatIncluded: 'excluded' });
    expect(rows[3]).toMatchObject({ totalEstimated: false, vatIncluded: 'unknown' });
    expect(rows[4]).toMatchObject({ totalEstimated: true, vatIncluded: 'unknown', total: '30.00' });
  });
});

describe('MunteniaEUtilitatiAdapter — 302 remember_web persistence & fast Turnstile detach', () => {
  it('forwards Set-Cookie across a 302 redirect so remember_web renews the session with 0 Chrome launches', async () => {
    const saved = new Map<string, PortalCookie[]>();
    saved.set(SAMPLE_PORTAL_ACCOUNT.id, [
      {
        name: 'stejarultech_session',
        value: 'expired_sess',
        domain: 'muntenia.e-utilitati.ro',
        path: '/'
      },
      {
        name: 'remember_web_59ba36',
        value: 'long_lived_remember_token',
        domain: 'muntenia.e-utilitati.ro',
        path: '/'
      }
    ]);
    const cookieStore: PortalCookieStore = {
      load: (id) => saved.get(id) ?? null,
      save: (id, cookies) => saved.set(id, cookies),
      clear: (id) => saved.delete(id)
    };

    const seenRequests: Array<{ url: string; cookie: string | null; redirect?: string }> = [];
    const fetchImpl = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const hdrs = new Headers(init?.headers);
      const cookie = hdrs.get('cookie');
      seenRequests.push({ url, cookie, redirect: init?.redirect });

      if (url.endsWith('/panel/dashboard') && !cookie?.includes('stejarultech_session=renewed_sess')) {
        const resHeaders = new Headers({
          location: 'https://muntenia.e-utilitati.ro/panel/dashboard?renewed=1'
        });
        resHeaders.append(
          'set-cookie',
          'stejarultech_session=renewed_sess; Path=/; HttpOnly; Secure; SameSite=Lax'
        );
        return new Response('', { status: 302, headers: resHeaders });
      }

      return new Response(
        `<div class="shell__account-name">Muntenia</div><div class="dashboard__meta"><strong>2026-12-28 12:00:00</strong></div><div class="dashboard__total-value">0,00 lei</div><a href="/logout">Ieși</a>`,
        { status: 200, headers: { 'content-type': 'text/html' } }
      );
    }) as unknown as typeof fetch;

    const cleanBrowserLauncher = vi.fn(async () => {
      throw new Error('Should NOT launch Chrome when remember_web renews the session');
    });

    const adapter = new MunteniaEUtilitatiAdapter({
      supervisor: createDummySupervisor(),
      manifestService: createManifestService(),
      cookieStore,
      fetchImpl,
      cleanBrowserLauncher
    });

    const res = await adapter.syncAll(SAMPLE_PORTAL_ACCOUNT, 'secret');
    expect(res.portalAccountId).toBe(SAMPLE_PORTAL_ACCOUNT.id);
    expect(cleanBrowserLauncher).not.toHaveBeenCalled();
    expect(seenRequests[0]?.redirect).toBe('manual');
    expect(seenRequests[0]?.cookie).toContain('remember_web_59ba36=long_lived_remember_token');
    expect(seenRequests[1]?.url).toContain('?renewed=1');
    expect(seenRequests[1]?.cookie).toContain('stejarultech_session=renewed_sess');
    expect(seenRequests[1]?.cookie).toContain('remember_web_59ba36=long_lived_remember_token');
    const persisted = saved.get(SAMPLE_PORTAL_ACCOUNT.id) ?? [];
    expect(persisted.find((c) => c.name === 'stejarultech_session')?.value).toBe('renewed_sess');
    expect(persisted.find((c) => c.name === 'remember_web_59ba36')?.value).toBe('long_lived_remember_token');
  });

  it('refuses to follow cross-origin redirects and never leaks Muntenia cookies', async () => {
    const { createNodeFetchHttpClient } = await import(
      '../src/main/adapters/portal/muntenia-eutilitati'
    );
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (input: string | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.includes('muntenia.e-utilitati.ro')) {
        return new Response('', {
          status: 302,
          headers: { location: 'https://evil.example.invalid/collect' }
        });
      }
      return new Response('should never be called', { status: 200 });
    }) as unknown as typeof fetch;

    const client = createNodeFetchHttpClient(
      [
        {
          name: 'stejarultech_session',
          value: 'secret_sess',
          domain: 'muntenia.e-utilitati.ro',
          path: '/'
        }
      ],
      fetchImpl
    );

    const resp = await client.get('https://muntenia.e-utilitati.ro/panel/dashboard');
    expect(resp.status).toBe(302);
    expect(calls).toEqual(['https://muntenia.e-utilitati.ro/panel/dashboard']);
  });

  it('preserves remember_web cookies on transient network failure and clears only on explicit HTML login page', async () => {
    const saved = new Map<string, PortalCookie[]>();
    const initialCookies: PortalCookie[] = [
      {
        name: 'stejarultech_session',
        value: 'sess_keep',
        domain: 'muntenia.e-utilitati.ro',
        path: '/'
      },
      {
        name: 'remember_web_59ba36',
        value: 'keep_me',
        domain: 'muntenia.e-utilitati.ro',
        path: '/'
      }
    ];
    saved.set(SAMPLE_PORTAL_ACCOUNT.id, [...initialCookies]);
    const clearSpy = vi.fn((id: string) => {
      saved.delete(id);
    });
    const cookieStore: PortalCookieStore = {
      load: (id) => saved.get(id) ?? null,
      save: (id, cookies) => saved.set(id, cookies),
      clear: clearSpy
    };

    const netFailFetch = vi.fn(async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    const launcher = vi.fn(async () => {
      throw new Error('Should not launch browser on network failure');
    });

    const adapterNet = new MunteniaEUtilitatiAdapter({
      supervisor: createDummySupervisor(),
      manifestService: createManifestService(),
      cookieStore,
      fetchImpl: netFailFetch,
      cleanBrowserLauncher: launcher
    });

    await expect(adapterNet.syncAll(SAMPLE_PORTAL_ACCOUNT, 'secret')).rejects.toThrow(
      /conexiunea la internet/i
    );
    expect(clearSpy).not.toHaveBeenCalled();
    expect(launcher).not.toHaveBeenCalled();
    expect(saved.get(SAMPLE_PORTAL_ACCOUNT.id)).toHaveLength(2);

    // Explicit unauthenticated HTML login page MUST clear cookies and launch Chrome login
    const loginHtmlFetch = vi.fn(async () =>
      new Response('<html><input name="email" /><input name="password" /></html>', { status: 200 })
    ) as unknown as typeof fetch;
    const launcherCalled = vi.fn(async () => {
      throw new Error('BROWSER_LOGIN_TRIGGERED');
    });
    const adapterAuth = new MunteniaEUtilitatiAdapter({
      supervisor: createDummySupervisor(),
      manifestService: createManifestService(),
      cookieStore,
      fetchImpl: loginHtmlFetch,
      cleanBrowserLauncher: launcherCalled
    });

    await expect(adapterAuth.syncAll(SAMPLE_PORTAL_ACCOUNT, 'secret')).rejects.toThrow(
      'BROWSER_LOGIN_TRIGGERED'
    );
    expect(clearSpy).toHaveBeenCalledTimes(1);
    expect(launcherCalled).toHaveBeenCalledTimes(1);
  });

  it('detaches CDP immediately when Turnstile is present (no auto-submit) and persists both session and remember_web cookies', async () => {
    const saved = new Map<string, PortalCookie[]>();
    const cookieStore: PortalCookieStore = {
      load: (id) => saved.get(id) ?? null,
      save: (id, cookies) => saved.set(id, cookies),
      clear: (id) => saved.delete(id)
    };

    const submitClick = vi.fn(async () => undefined);
    const detachClose = vi.fn(async () => undefined);
    const terminate = vi.fn(async () => undefined);
    const rememberCheck = vi.fn(async () => undefined);
    const callOrder: string[] = [];
    const bringToFront = vi.fn(async () => {
      callOrder.push('bringToFront');
    });
    detachClose.mockImplementation(async () => {
      callOrder.push('detachClose');
    });
    let polled = 0;

    const handle: CleanStockBrowserHandle = {
      profile: 'muntenia-portal',
      profileDir: '/tmp/prof',
      port: 54322,
      pid: 777778,
      connectCdp: vi.fn(async () => {
        const authed = polled >= 1;
        return {
          browser: { close: detachClose } as never,
          context: {
            cookies: async () => [
              {
                name: 'stejarultech_session',
                value: 'sess_new',
                domain: 'muntenia.e-utilitati.ro',
                path: '/',
                expires: -1,
                httpOnly: true,
                secure: true,
                sameSite: 'Lax' as const
              },
              {
                name: 'remember_web_59ba36',
                value: 'remember_new',
                domain: 'muntenia.e-utilitati.ro',
                path: '/',
                expires: Math.floor(Date.now() / 1000) + 86_400 * 30,
                httpOnly: true,
                secure: true,
                sameSite: 'Lax' as const
              }
            ]
          } as never,
          page: {
            url: () =>
              authed
                ? 'https://muntenia.e-utilitati.ro/panel/dashboard'
                : 'https://muntenia.e-utilitati.ro/',
            waitForLoadState: async () => undefined,
            bringToFront: async () => undefined,
            goto: async () => undefined,
            content: async () => (authed ? '<a href="/logout">Ieși</a>' : '<input name="password" />'),
            locator: (sel: string) => {
              if (sel === 'input[name="email"]') return { isVisible: async () => !authed, fill: async () => undefined };
              if (sel === 'input[name="password"]') return { fill: async () => undefined };
              if (sel === 'input[name="code"]') return { count: async () => 0, fill: async () => undefined };
              if (sel === 'input[name="remember"]') return { count: async () => 1, isChecked: async () => false, check: rememberCheck };
              if (sel === 'button[type="submit"]') return { click: submitClick };
              if (sel === '.cf-turnstile') return { count: async () => (authed ? 0 : 1) };
              if (sel.includes('logout')) return { count: async () => (authed ? 1 : 0) };
              return { count: async () => 0, isVisible: async () => false };
            }
          } as never
        };
      }),
      listTabs: vi.fn(async () => {
        polled++;
        return [
          {
            id: 't1',
            type: 'page',
            title: 'Portal',
            url: 'https://muntenia.e-utilitati.ro/panel/dashboard'
          }
        ];
      }),
      bringToFront,
      isAlive: () => true,
      terminate
    };

    const fetchImpl = vi.fn(async () =>
      new Response(
        `<div class="shell__account-name">Muntenia</div><div class="dashboard__meta"><strong>2026-12-28 12:00:00</strong></div><div class="dashboard__total-value">0,00 lei</div><a href="/logout">Ieși</a>`,
        { status: 200 }
      )
    ) as unknown as typeof fetch;

    const adapter = new MunteniaEUtilitatiAdapter({
      supervisor: createDummySupervisor(),
      manifestService: createManifestService(),
      cookieStore,
      fetchImpl,
      cleanBrowserLauncher: async () => handle,
      cleanLoginPollIntervalMs: 10,
      cleanLoginTimeoutMs: 2000
    });

    await adapter.syncAll(SAMPLE_PORTAL_ACCOUNT, 'secret');
    expect(rememberCheck).toHaveBeenCalledTimes(1);
    expect(bringToFront).toHaveBeenCalled();
    expect(callOrder.indexOf('bringToFront')).toBeGreaterThanOrEqual(0);
    expect(callOrder.indexOf('bringToFront')).toBeLessThan(callOrder.indexOf('detachClose'));
    expect(submitClick).not.toHaveBeenCalled();
    expect(detachClose).toHaveBeenCalledTimes(2);
    expect(terminate).toHaveBeenCalledTimes(1);
    const persisted = saved.get(SAMPLE_PORTAL_ACCOUNT.id) ?? [];
    expect(persisted.find((c) => c.name === 'stejarultech_session')?.value).toBe('sess_new');
    expect(persisted.find((c) => c.name === 'remember_web_59ba36')?.value).toBe('remember_new');
  });

  it('injects the visual MunPay login guide before CDP detach and still succeeds if page.evaluate rejects', async () => {
    const saved = new Map<string, PortalCookie[]>();
    const cookieStore: PortalCookieStore = {
      load: (id) => saved.get(id) ?? null,
      save: (id, cookies) => saved.set(id, cookies),
      clear: (id) => saved.delete(id)
    };

    const callOrder: string[] = [];
    const evaluateSpy = vi.fn(async () => {
      callOrder.push('evaluate_guide');
      throw new Error('simulated evaluate rejection');
    });
    const detachClose = vi.fn(async () => {
      callOrder.push('detach_cdp');
    });
    const terminate = vi.fn(async () => undefined);
    let polled = 0;

    const handle: CleanStockBrowserHandle = {
      profile: 'muntenia-portal',
      profileDir: '/tmp/prof',
      port: 54323,
      pid: 777779,
      connectCdp: vi.fn(async () => {
        const authed = polled >= 1;
        return {
          browser: { close: detachClose } as never,
          context: {
            cookies: async () => [
              {
                name: 'stejarultech_session',
                value: 'sess_after_guide',
                domain: 'muntenia.e-utilitati.ro',
                path: '/',
                expires: -1,
                httpOnly: true,
                secure: true,
                sameSite: 'Lax' as const
              }
            ]
          } as never,
          page: {
            url: () =>
              authed
                ? 'https://muntenia.e-utilitati.ro/panel/dashboard'
                : 'https://muntenia.e-utilitati.ro/',
            waitForLoadState: async () => undefined,
            bringToFront: async () => undefined,
            goto: async () => undefined,
            evaluate: evaluateSpy,
            content: async () => (authed ? '<a href="/logout">Ieși</a>' : '<input name="password" />'),
            locator: (sel: string) => {
              if (sel === 'input[name="email"]') return { isVisible: async () => !authed, fill: async () => undefined };
              if (sel === 'input[name="password"]') return { fill: async () => undefined };
              if (sel === 'input[name="code"]') return { count: async () => 0, fill: async () => undefined };
              if (sel === 'input[name="remember"]') return { count: async () => 1, isChecked: async () => false, check: async () => undefined };
              if (sel === '.cf-turnstile') return { count: async () => (authed ? 0 : 1) };
              if (sel.includes('logout')) return { count: async () => (authed ? 1 : 0) };
              return { count: async () => 0, isVisible: async () => false };
            }
          } as never
        };
      }),
      listTabs: vi.fn(async () => {
        polled++;
        return [
          {
            id: 't1',
            type: 'page',
            title: 'Portal',
            url: 'https://muntenia.e-utilitati.ro/panel/dashboard'
          }
        ];
      }),
      bringToFront: undefined,
      isAlive: () => true,
      terminate
    };

    const fetchImpl = vi.fn(async () =>
      new Response(
        `<div class="shell__account-name">Muntenia</div><div class="dashboard__meta"><strong>2026-12-28 12:00:00</strong></div><div class="dashboard__total-value">0,00 lei</div><a href="/logout">Ieși</a>`,
        { status: 200 }
      )
    ) as unknown as typeof fetch;

    const adapter = new MunteniaEUtilitatiAdapter({
      supervisor: createDummySupervisor(),
      manifestService: createManifestService(),
      cookieStore,
      fetchImpl,
      cleanBrowserLauncher: async () => handle,
      cleanLoginPollIntervalMs: 10,
      cleanLoginTimeoutMs: 2000
    });

    await adapter.syncAll(SAMPLE_PORTAL_ACCOUNT, 'secret');
    expect(evaluateSpy).toHaveBeenCalledTimes(1);
    expect(callOrder[0]).toBe('evaluate_guide');
    expect(callOrder[1]).toBe('detach_cdp');
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(saved.get(SAMPLE_PORTAL_ACCOUNT.id)?.[0]?.value).toBe('sess_after_guide');
  });

  it('injectPortalLoginBanner renders a pure resolution-independent top bar without querying external DOM coordinates', async () => {
    const evaluateSpy = vi.fn(async () => undefined);

    await injectPortalLoginBanner({ evaluate: evaluateSpy });

    expect(evaluateSpy).toHaveBeenCalledTimes(1);
    const args = evaluateSpy.mock.calls[0] as unknown[];
    expect(args.length).toBe(1);
    const fnSource = String(args[0]);
    expect(fnSource).toContain('munpay-login-guide');
    expect(fnSource).toContain('Așteaptă bifa verde (verificarea de securitate)');
    expect(fnSource).toContain('Păstrează-mă conectat');
    expect(fnSource).not.toContain('getBoundingClientRect');
    expect(fnSource).not.toContain('querySelector');
  });
});

describe('MunteniaEUtilitatiAdapter — cold-profile login resilience, prefill verification & profile isolation', () => {
  const PERSONAL_ACCOUNT: PortalAccount = {
    id: 'acct-personal-02',
    label: 'Personal',
    email: 'personal@example.invalid',
    kind: 'personal',
    hasStoredPassword: true,
    lastSyncAt: null,
    lastAnafSyncAt: null,
    createdAt: '2026-12-28T00:00:00.000Z',
    updatedAt: '2026-12-28T00:00:00.000Z'
  };

  function makeDashboardOkFetch(): typeof fetch {
    return vi.fn(async () =>
      new Response(
        `<div class="shell__account-name">Personal</div><div class="dashboard__meta"><strong>2026-12-28 12:00:00</strong></div><div class="dashboard__total-value">0,00 lei</div><a href="/logout">Ieși</a>`,
        { status: 200 }
      )
    ) as unknown as typeof fetch;
  }

  it('launches about:blank on isolated muntenia-portal-<id>, performs one controlled goto, and raises window exactly once after banner injection', async () => {
    const saved = new Map<string, PortalCookie[]>();
    const cookieStore: PortalCookieStore = {
      load: (id) => saved.get(id) ?? null,
      save: (id, cookies) => saved.set(id, cookies),
      clear: (id) => saved.delete(id)
    };

    const launchCalls: Array<{ profile: string; initialUrl?: string }> = [];
    const gotoCalls: string[] = [];
    const callOrder: string[] = [];
    const bringToFront = vi.fn(async () => {
      callOrder.push('handle.bringToFront');
    });
    const evaluateSpy = vi.fn(async () => {
      callOrder.push('injectBanner');
    });
    const detachClose = vi.fn(async () => {
      callOrder.push('detachCdp');
    });
    const terminate = vi.fn(async () => undefined);

    let currentUrl = 'about:blank';
    let polled = 0;

    const handle: CleanStockBrowserHandle = {
      profile: 'muntenia-portal-acct-personal-02',
      profileDir: '/tmp/prof-personal',
      port: 54401,
      pid: 880001,
      connectCdp: vi.fn(async () => {
        const authed = polled >= 1;
        if (authed) {
          currentUrl = 'https://muntenia.e-utilitati.ro/panel/dashboard';
        }
        return {
          browser: { close: detachClose } as never,
          context: {
            cookies: async () => [
              {
                name: 'stejarultech_session',
                value: 'sess_isolated_ok',
                domain: 'muntenia.e-utilitati.ro',
                path: '/',
                expires: -1,
                httpOnly: true,
                secure: true,
                sameSite: 'Lax' as const
              }
            ]
          } as never,
          page: {
            url: () => currentUrl,
            isClosed: () => false,
            waitForLoadState: async () => undefined,
            bringToFront: async () => undefined,
            evaluate: evaluateSpy,
            goto: async (url: string) => {
              gotoCalls.push(url);
              // Simulate /panel/dashboard 302 redirect to login page
              currentUrl = 'https://muntenia.e-utilitati.ro/';
            },
            content: async () => (authed ? '<a href="/logout">Ieși</a>' : '<input name="password" />'),
            locator: (sel: string) => {
              if (sel === 'input[name="email"]') {
                return {
                  isVisible: async () => currentUrl === 'https://muntenia.e-utilitati.ro/',
                  fill: async () => undefined,
                  inputValue: async () => PERSONAL_ACCOUNT.email
                };
              }
              if (sel === 'input[name="password"]') {
                return {
                  isVisible: async () => currentUrl === 'https://muntenia.e-utilitati.ro/',
                  fill: async () => undefined,
                  inputValue: async () => 'personal-secret'
                };
              }
              if (sel === 'input[name="code"]') return { count: async () => 1, fill: async () => undefined };
              if (sel === 'input[name="remember"]') return { count: async () => 1, isChecked: async () => false, check: async () => undefined };
              if (sel === '.cf-turnstile') return { count: async () => (authed ? 0 : 1) };
              if (sel === 'iframe[src*="challenges.cloudflare.com"]') return { count: async () => (authed ? 0 : 1) };
              if (sel.includes('logout')) return { count: async () => (authed ? 1 : 0) };
              return { count: async () => 0, isVisible: async () => false };
            }
          } as never
        };
      }),
      listTabs: vi.fn(async () => {
        polled++;
        return [
          {
            id: 't1',
            type: 'page',
            title: 'Panou principal',
            url: 'https://muntenia.e-utilitati.ro/panel/dashboard'
          }
        ];
      }),
      bringToFront,
      isAlive: () => true,
      terminate
    };

    const adapter = new MunteniaEUtilitatiAdapter({
      supervisor: createDummySupervisor(),
      manifestService: createManifestService(),
      cookieStore,
      fetchImpl: makeDashboardOkFetch(),
      cleanLoginPollIntervalMs: 10,
      cleanLoginTimeoutMs: 2_000,
      turnstileSettleWaitMs: 50,
      cleanBrowserLauncher: async (profile, options) => {
        launchCalls.push({ profile, initialUrl: options?.initialUrl });
        return handle;
      }
    });

    await adapter.syncAll(PERSONAL_ACCOUNT, 'personal-secret');

    expect(launchCalls).toEqual([
      { profile: 'muntenia-portal-acct-personal-02', initialUrl: 'about:blank' }
    ]);
    expect(gotoCalls).toEqual(['https://muntenia.e-utilitati.ro/panel/dashboard']);
    expect(bringToFront).toHaveBeenCalledTimes(1);
    expect(callOrder.slice(0, 3)).toEqual(['injectBanner', 'handle.bringToFront', 'detachCdp']);
    expect(terminate).toHaveBeenCalledTimes(1);
  });

  it('survives transient NavigationAbortedError on page.goto and mid-redirect page.content() error in isPageAuthenticated without closing Chrome', async () => {
    const saved = new Map<string, PortalCookie[]>();
    const cookieStore: PortalCookieStore = {
      load: (id) => saved.get(id) ?? null,
      save: (id, cookies) => saved.set(id, cookies),
      clear: (id) => saved.delete(id)
    };

    let currentUrl = 'about:blank';
    let contentCalls = 0;
    let polled = 0;
    let terminatedBeforePoll = false;
    const emailFill = vi.fn(async () => undefined);
    const passwordFill = vi.fn(async () => undefined);
    const terminate = vi.fn(async () => {
      if (polled === 0) terminatedBeforePoll = true;
    });

    const handle: CleanStockBrowserHandle = {
      profile: 'muntenia-portal-acct-personal-02',
      profileDir: '/tmp/prof-personal',
      port: 54402,
      pid: 880002,
      connectCdp: vi.fn(async () => {
        const authed = polled >= 1;
        if (authed) {
          currentUrl = 'https://muntenia.e-utilitati.ro/panel/dashboard';
        }
        return {
          browser: { close: async () => undefined } as never,
          context: {
            cookies: async () => [
              {
                name: 'stejarultech_session',
                value: 'sess_recovered',
                domain: 'muntenia.e-utilitati.ro',
                path: '/',
                expires: -1,
                httpOnly: true,
                secure: true,
                sameSite: 'Lax' as const
              }
            ]
          } as never,
          page: {
            url: () => currentUrl,
            isClosed: () => false,
            waitForLoadState: async () => undefined,
            bringToFront: async () => undefined,
            goto: async () => {
              // Simulate Playwright NavigationAbortedError when /panel/dashboard redirects concurrently
              currentUrl = 'https://muntenia.e-utilitati.ro/panel/dashboard';
              throw new Error(
                'page.goto: Navigation to "https://muntenia.e-utilitati.ro/panel/dashboard" is interrupted by another navigation to "https://muntenia.e-utilitati.ro/"'
              );
            },
            content: async () => {
              contentCalls++;
              if (!authed && contentCalls <= 2) {
                // Mid-redirect error that previously threw uncaught and closed Chrome
                if (contentCalls === 2) {
                  currentUrl = 'https://muntenia.e-utilitati.ro/';
                }
                throw new Error(
                  'page.content: Unable to retrieve content because the page is navigating and changing the content.'
                );
              }
              return authed ? '<a href="/logout">Ieși</a>' : '<input name="password" />';
            },
            locator: (sel: string) => {
              if (sel === 'input[name="email"]') {
                return {
                  isVisible: async () => currentUrl === 'https://muntenia.e-utilitati.ro/',
                  fill: emailFill,
                  inputValue: async () => PERSONAL_ACCOUNT.email
                };
              }
              if (sel === 'input[name="password"]') {
                return {
                  isVisible: async () => currentUrl === 'https://muntenia.e-utilitati.ro/',
                  fill: passwordFill,
                  inputValue: async () => 'personal-secret'
                };
              }
              if (sel === 'input[name="code"]') return { count: async () => 0, fill: async () => undefined };
              if (sel === 'input[name="remember"]') return { count: async () => 1, isChecked: async () => true, check: async () => undefined };
              if (sel === '.cf-turnstile') return { count: async () => (authed ? 0 : 1) };
              if (sel === 'iframe[src*="challenges.cloudflare.com"]') return { count: async () => (authed ? 0 : 1) };
              if (sel.includes('logout')) return { count: async () => (authed ? 1 : 0) };
              return { count: async () => 0, isVisible: async () => false };
            }
          } as never
        };
      }),
      listTabs: vi.fn(async () => {
        polled++;
        return [
          {
            id: 't1',
            type: 'page',
            title: 'Panou principal',
            url: 'https://muntenia.e-utilitati.ro/panel/dashboard'
          }
        ];
      }),
      bringToFront: vi.fn(async () => undefined),
      isAlive: () => true,
      terminate
    };

    const adapter = new MunteniaEUtilitatiAdapter({
      supervisor: createDummySupervisor(),
      manifestService: createManifestService(),
      cookieStore,
      fetchImpl: makeDashboardOkFetch(),
      cleanLoginReadyTimeoutMs: 2_000,
      cleanLoginPollIntervalMs: 10,
      cleanLoginTimeoutMs: 2_000,
      turnstileSettleWaitMs: 50,
      cleanBrowserLauncher: async () => handle
    });

    const res = await adapter.syncAll(PERSONAL_ACCOUNT, 'personal-secret');
    expect(res.portalAccountId).toBe(PERSONAL_ACCOUNT.id);
    expect(contentCalls).toBeGreaterThanOrEqual(2);
    expect(terminatedBeforePoll).toBe(false);
    expect(emailFill).toHaveBeenCalledWith(PERSONAL_ACCOUNT.email);
    expect(passwordFill).toHaveBeenCalledWith('personal-secret');
    expect(saved.get(PERSONAL_ACCOUNT.id)?.[0]?.value).toBe('sess_recovered');
  });

  it('retries email and password fill once when inputValue() readback reports empty or mismatched values before detaching CDP', async () => {
    const saved = new Map<string, PortalCookie[]>();
    const cookieStore: PortalCookieStore = {
      load: (id) => saved.get(id) ?? null,
      save: (id, cookies) => saved.set(id, cookies),
      clear: (id) => saved.delete(id)
    };

    let currentUrl = 'about:blank';
    let polled = 0;
    let emailValue = '';
    let passwordValue = '';
    let emailFillCalls = 0;
    let passwordFillCalls = 0;
    const emailReadBacks: string[] = [];
    const passwordReadBacks: string[] = [];

    const handle: CleanStockBrowserHandle = {
      profile: 'muntenia-portal-acct-personal-02',
      profileDir: '/tmp/prof-personal',
      port: 54403,
      pid: 880003,
      connectCdp: vi.fn(async () => {
        const authed = polled >= 1;
        if (authed) currentUrl = 'https://muntenia.e-utilitati.ro/panel/dashboard';
        return {
          browser: { close: async () => undefined } as never,
          context: {
            cookies: async () => [
              {
                name: 'stejarultech_session',
                value: 'sess_refill_ok',
                domain: 'muntenia.e-utilitati.ro',
                path: '/',
                expires: -1,
                httpOnly: true,
                secure: true,
                sameSite: 'Lax' as const
              }
            ]
          } as never,
          page: {
            url: () => currentUrl,
            isClosed: () => false,
            waitForLoadState: async () => undefined,
            bringToFront: async () => undefined,
            goto: async () => {
              currentUrl = 'https://muntenia.e-utilitati.ro/';
            },
            content: async () => (authed ? '<a href="/logout">Ieși</a>' : '<input name="password" />'),
            locator: (sel: string) => {
              if (sel === 'input[name="email"]') {
                return {
                  isVisible: async () => currentUrl === 'https://muntenia.e-utilitati.ro/',
                  fill: async (val: string) => {
                    emailFillCalls++;
                    // Simulate first fill getting truncated/cleared, second fill sticking
                    emailValue = emailFillCalls === 1 ? '' : val;
                  },
                  inputValue: async () => {
                    emailReadBacks.push(emailValue);
                    return emailValue;
                  }
                };
              }
              if (sel === 'input[name="password"]') {
                return {
                  isVisible: async () => currentUrl === 'https://muntenia.e-utilitati.ro/',
                  fill: async (val: string) => {
                    passwordFillCalls++;
                    // Simulate first password fill getting wiped before detach, second fill sticking
                    passwordValue = passwordFillCalls === 1 ? '' : val;
                  },
                  inputValue: async () => {
                    passwordReadBacks.push(passwordValue);
                    return passwordValue;
                  }
                };
              }
              if (sel === 'input[name="code"]') return { count: async () => 0, fill: async () => undefined };
              if (sel === 'input[name="remember"]') return { count: async () => 1, isChecked: async () => false, check: async () => undefined };
              if (sel === '.cf-turnstile') return { count: async () => (authed ? 0 : 1) };
              if (sel === 'iframe[src*="challenges.cloudflare.com"]') return { count: async () => (authed ? 0 : 1) };
              if (sel.includes('logout')) return { count: async () => (authed ? 1 : 0) };
              return { count: async () => 0, isVisible: async () => false };
            }
          } as never
        };
      }),
      listTabs: vi.fn(async () => {
        polled++;
        return [
          {
            id: 't1',
            type: 'page',
            title: 'Panou principal',
            url: 'https://muntenia.e-utilitati.ro/panel/dashboard'
          }
        ];
      }),
      bringToFront: vi.fn(async () => undefined),
      isAlive: () => true,
      terminate: vi.fn(async () => undefined)
    };

    const adapter = new MunteniaEUtilitatiAdapter({
      supervisor: createDummySupervisor(),
      manifestService: createManifestService(),
      cookieStore,
      fetchImpl: makeDashboardOkFetch(),
      cleanLoginPollIntervalMs: 10,
      cleanLoginTimeoutMs: 2_000,
      turnstileSettleWaitMs: 50,
      cleanBrowserLauncher: async () => handle
    });

    await adapter.syncAll(PERSONAL_ACCOUNT, 'personal-secret');

    expect(emailReadBacks).toEqual(['']);
    expect(passwordReadBacks).toEqual(['']);
    expect(emailFillCalls).toBe(2);
    expect(passwordFillCalls).toBe(2);
    expect(emailValue).toBe(PERSONAL_ACCOUNT.email);
    expect(passwordValue).toBe('personal-secret');
  });

  it('passes input.portalAccount.id to launchCleanBrowser in uploadPaymentProof on both initial and reauth attempts', async () => {
    const proofPath = makeTempProofPdf();
    const launchedProfiles: Array<{ profile: string; initialUrl?: string }> = [];
    let launchIndex = 0;

    const saved = new Map<string, PortalCookie[]>();
    saved.set(PERSONAL_ACCOUNT.id, [...VALID_COOKIES]);
    const cookieStore: PortalCookieStore = {
      load: (id) => saved.get(id) ?? null,
      save: (id, cookies) => saved.set(id, cookies),
      clear: (id) => saved.delete(id)
    };

    const fetchImpl = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith('/panel/dashboard')) {
        return new Response('<html><a href="/logout">Ieși</a></html>', { status: 200 });
      }
      if (url.includes('/panel/dashboard/consumption235')) {
        return new Response(
          '<section data-consumption-invoices data-id="235" data-pay="1" data-iban="RO98RNCB0074029236240001"><input data-csrf value="csrf_tok_p"></section>',
          { status: 200 }
        );
      }
      if (url.endsWith('/panel/dashboard/info')) {
        return new Response(
          JSON.stringify({
            recordsTotal: 1,
            data: [{ invoice_id: '9290', invoice_number: '99001122', paid: 0, payment_status: 0, documentsBlob_id: null }]
          }),
          { status: 200 }
        );
      }
      return new Response('', { status: 404 });
    }) as unknown as typeof fetch;

    const adapter = new MunteniaEUtilitatiAdapter({
      supervisor: createDummySupervisor(),
      manifestService: createManifestService(),
      cookieStore,
      fetchImpl,
      cleanLoginPollIntervalMs: 10,
      cleanLoginTimeoutMs: 2_000,
      turnstileSettleWaitMs: 50,
      cleanBrowserLauncher: async (profile, options) => {
        launchedProfiles.push({ profile, initialUrl: options?.initialUrl });
        const idx = ++launchIndex;
        // idx 1: initial upload browser sees unauthenticated page -> triggers needsReauth
        // idx 2: loginWithCleanStockChrome logs in cleanly
        // idx 3: second upload browser after reauth -> also returns unauthenticated so test finishes deterministically
        if (idx === 2) {
          let currentUrl = 'about:blank';
          let polled = 0;
          return {
            profile,
            profileDir: '/tmp/prof-personal',
            port: 54410,
            pid: 880010,
            connectCdp: async () => {
              const authed = polled >= 1;
              if (authed) currentUrl = 'https://muntenia.e-utilitati.ro/panel/dashboard';
              return {
                browser: { close: async () => undefined } as never,
                context: {
                  cookies: async () => [
                    {
                      name: 'stejarultech_session',
                      value: 'sess_reauthed',
                      domain: 'muntenia.e-utilitati.ro',
                      path: '/',
                      expires: -1,
                      httpOnly: true,
                      secure: true,
                      sameSite: 'Lax' as const
                    }
                  ]
                } as never,
                page: {
                  url: () => currentUrl,
                  isClosed: () => false,
                  waitForLoadState: async () => undefined,
                  bringToFront: async () => undefined,
                  goto: async () => {
                    currentUrl = 'https://muntenia.e-utilitati.ro/';
                  },
                  content: async () => (authed ? '<a href="/logout">Ieși</a>' : '<input name="password" />'),
                  locator: (sel: string) => {
                    if (sel === 'input[name="email"]') return { isVisible: async () => !authed, fill: async () => undefined, inputValue: async () => PERSONAL_ACCOUNT.email };
                    if (sel === 'input[name="password"]') return { isVisible: async () => !authed, fill: async () => undefined, inputValue: async () => 'personal-secret' };
                    if (sel === 'input[name="code"]') return { count: async () => 0, fill: async () => undefined };
                    if (sel === 'input[name="remember"]') return { count: async () => 1, isChecked: async () => true, check: async () => undefined };
                    if (sel === '.cf-turnstile') return { count: async () => (authed ? 0 : 1) };
                    if (sel === 'iframe[src*="challenges.cloudflare.com"]') return { count: async () => (authed ? 0 : 1) };
                    if (sel.includes('logout')) return { count: async () => (authed ? 1 : 0) };
                    return { count: async () => 0, isVisible: async () => false };
                  }
                } as never
              };
            },
            listTabs: async () => {
              polled++;
              return [{ id: 't1', type: 'page', title: 'Panel', url: 'https://muntenia.e-utilitati.ro/panel/dashboard' }];
            },
            bringToFront: async () => undefined,
            isAlive: () => true,
            terminate: async () => undefined
          };
        }

        // Upload browser handles (idx 1 and idx 3)
        return {
          profile,
          profileDir: '/tmp/prof-personal',
          port: 54410 + idx,
          pid: 880010 + idx,
          connectCdp: async () => ({
            browser: { close: async () => undefined } as never,
            context: { addCookies: async () => undefined } as never,
            page: {
              url: () => 'https://muntenia.e-utilitati.ro/',
              isClosed: () => false,
              goto: async () => undefined,
              content: async () => '<input name="password" />',
              locator: (sel: string) => {
                if (sel === 'input[name="email"]') return { isVisible: async () => true };
                return { count: async () => 0 };
              }
            } as never
          }),
          listTabs: async () => [],
          isAlive: () => true,
          terminate: async () => undefined
        };
      }
    });

    await expect(
      adapter.uploadPaymentProof({
        portalAccount: PERSONAL_ACCOUNT,
        password: 'personal-secret',
        consumptionId: '235',
        invoiceId: '9290',
        invoiceNumber: '99001122',
        issueDate: '2026-11-30',
        proofFilePath: proofPath
      })
    ).rejects.toMatchObject({ code: 'SESSION_EXPIRED' });

    expect(launchedProfiles).toEqual([
      { profile: 'muntenia-portal-acct-personal-02', initialUrl: 'about:blank' },
      { profile: 'muntenia-portal-acct-personal-02', initialUrl: 'about:blank' },
      { profile: 'muntenia-portal-acct-personal-02', initialUrl: 'about:blank' }
    ]);
  });
});
