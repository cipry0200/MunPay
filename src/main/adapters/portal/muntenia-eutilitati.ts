/**
 * Muntenia Conference portal adapter (`https://muntenia.e-utilitati.ro`).
 *
 * Hybrid architecture built around a standard, interactive browser window:
 * 1. **Fast Path (0.5s, zero browser):** Reuses encrypted session cookies (`XSRF-TOKEN` +
 *    `stejarultech_session`) from `cookieStore` over pure Node `fetch`.
 * 2. **Interactive Login Path:** Opens a standard Chrome/Edge window with default launch
 *    configuration, prefills email/password, and observes a short readiness window. If
 *    manual confirmation is required, the debugging session is released and navigation
 *    state is observed via lightweight HTTP health checks until the user reaches `/panel/`.
 * 3. **Exact Bani & Safety Guards:** Parses raw JSON text via `extractDashboardRowAmounts`
 *    (zero float coercion!), verifies `recordsTotal === rows.length`, strictly routes
 *    uploads to `?month=<issue_date.slice(0,7)>`, enforces strictly unique row matching
 *    (never `.first()`), asserts `[data-payment-context]` + 4 hidden fields, confirms
 *    `(paid == 1 || payment_status == 1) && documentsBlob_id != null` + `/panel/file<N>`,
 *    and re-checks sibling locations for shared `invoice_id`/`invoice_number`.
 */

import { createHash } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Locator, Page } from 'playwright-core';
import { baniToString } from '../../../shared/money';
import type {
  InvoiceLineItem,
  InvoiceRecord,
  PortalAccount,
  SyncProgressEvent
} from '../../../shared/types';
import {
  annotateSharedSiblings,
  buildCookieHeader,
  CHROME_LIKE_USER_AGENT,
  DEFAULT_AUTH_RECONNECT_TIMEOUT_MS,
  DEFAULT_CLEAN_LOGIN_POLL_INTERVAL_MS,
  DEFAULT_CLEAN_LOGIN_SILENT_WAIT_MS,
  DEFAULT_CLEAN_LOGIN_TIMEOUT_MS,
  DEFAULT_HTTP_TIMEOUT_MS,
  DEFAULT_POST_UPLOAD_VERIFY_POLL_MS,
  DEFAULT_POST_UPLOAD_VERIFY_TIMEOUT_MS,
  DEFAULT_TABLE_LOAD_TIMEOUT_MS,
  DEFAULT_TURNSTILE_TIMEOUT_MS,
  DEFAULT_UPLOAD_SUBMIT_TIMEOUT_MS,
  deriveUploadMonth,
  extractVerificationFromInfoJson,
  filterMunteniaCookies,
  hasSessionCookie,
  isAllowedMunteniaCookieDomain,
  isAuthenticatedHtml,
  isAuthExpiredResponse,
  isPortalPanelUrl,
  isTransientNavigationError,
  MAX_PORTAL_UPLOAD_BYTES,
  mergeSetCookieHeaders,
  MUNTENIA_ALLOWED_COOKIE_HOSTS,
  MUNTENIA_PORTAL_BASE_URL,
  parseConsumptionPageHtml,
  parseDashboardHtml,
  parseDashboardInfoRawJson,
  parseInvoiceLinesResponse,
  PortalAuthError,
  PortalUploadError
} from './muntenia-portal-parsers';
import type {
  ParsedConsumptionMeta,
  ParsedDashboardData,
  ParsedDashboardInfoResult,
  PortalCookie,
  PortalCookieStore,
  PortalHttpClient,
  PortalHttpResponse,
  RawPortalInvoiceRow
} from './muntenia-portal-parsers';
import {
  type BrowserSessionSupervisor,
  type CleanStockBrowserHandle,
  type CleanStockBrowserOptions,
  resolvePortalProfileName
} from '../../browser/session-supervisor';
import type { BrowserProfileName } from '../../interfaces';
import type {
  IBrowserSessionSupervisor,
  IPortalAdapter,
  ISelectorManifestService,
  ManagedBrowserSession,
  PortalUploadInput,
  PortalUploadResult,
  RawPortalSyncResult
} from '../../interfaces';

export {
  annotateSharedSiblings,
  buildCookieHeader,
  CHROME_LIKE_USER_AGENT,
  DEFAULT_AUTH_RECONNECT_TIMEOUT_MS,
  DEFAULT_CLEAN_LOGIN_POLL_INTERVAL_MS,
  DEFAULT_CLEAN_LOGIN_SILENT_WAIT_MS,
  DEFAULT_CLEAN_LOGIN_TIMEOUT_MS,
  DEFAULT_HTTP_TIMEOUT_MS,
  DEFAULT_POST_UPLOAD_VERIFY_POLL_MS,
  DEFAULT_POST_UPLOAD_VERIFY_TIMEOUT_MS,
  DEFAULT_TABLE_LOAD_TIMEOUT_MS,
  DEFAULT_TURNSTILE_TIMEOUT_MS,
  DEFAULT_UPLOAD_SUBMIT_TIMEOUT_MS,
  deriveUploadMonth,
  extractVerificationFromInfoJson,
  filterMunteniaCookies,
  isAllowedMunteniaCookieDomain,
  MAX_PORTAL_UPLOAD_BYTES,
  mergeSetCookieHeaders,
  MUNTENIA_ALLOWED_COOKIE_HOSTS,
  MUNTENIA_PORTAL_BASE_URL,
  parseConsumptionPageHtml,
  parseDashboardHtml,
  parseDashboardInfoRawJson,
  parseInvoiceLinesResponse,
  PortalAuthError,
  PortalUploadError
};
export type {
  ParsedConsumptionMeta,
  ParsedDashboardData,
  ParsedDashboardInfoResult,
  PortalCookie,
  PortalCookieStore,
  PortalHttpClient,
  PortalHttpResponse,
  RawPortalInvoiceRow
};

/**
 * Pure Node `fetch` HTTP client for `muntenia.e-utilitati.ro` using saved session cookies.
 * Refreshes `XSRF-TOKEN` / `stejarultech_session` in place from response `Set-Cookie` headers.
 */
export interface PortalBinaryResponse {
  status: number;
  url: string;
  contentType: string;
  bytes: Buffer;
}

const MAX_PORTAL_PROOF_DOWNLOAD_BYTES = 10_485_760;

function detectProofMagic(bytes: Buffer): { mime: string; ext: string } | null {
  if (
    bytes.byteLength >= 5 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d
  ) {
    return { mime: 'application/pdf', ext: '.pdf' };
  }
  if (
    bytes.byteLength >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return { mime: 'image/jpeg', ext: '.jpg' };
  }
  if (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return { mime: 'image/png', ext: '.png' };
  }
  return null;
}

function isHtmlBytes(bytes: Buffer, contentType: string): boolean {
  if (contentType.toLowerCase().includes('text/html')) return true;
  const head = bytes.subarray(0, 64).toString('utf8').trimStart().toLowerCase();
  return head.startsWith('<!doctype') || head.startsWith('<html') || head.startsWith('<');
}

function isAuthExpiredBinaryResponse(resp: PortalBinaryResponse): boolean {
  if (resp.status === 401 || resp.status === 419) return true;
  const lowerUrl = (resp.url || '').toLowerCase();
  if (lowerUrl.includes('/login') || lowerUrl.includes('/signin')) return true;
  if (isHtmlBytes(resp.bytes, resp.contentType)) return true;
  return false;
}

const MAX_PORTAL_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const DEFAULT_CLEAN_LOGIN_READY_TIMEOUT_MS = 10_000;
const DEFAULT_TURNSTILE_SETTLE_WAIT_MS = 800;

function isRecoverableNavigationError(err: unknown): boolean {
  if (isTransientNavigationError(err)) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /(page is navigating|interrupted by another navigation|err_aborted)/i.test(msg);
}

function isNetworkFailureError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const name = err.name ?? '';
  const msg = err.message ?? '';
  const causeCode = (err as { cause?: { code?: string } }).cause?.code ?? '';
  return (
    name === 'AbortError' ||
    name === 'TimeoutError' ||
    /(fetch failed|network|econnrefused|econnreset|enotfound|etimedout|ehostunreach|und_err_connect|socket hang up)/i.test(
      `${msg} ${causeCode}`
    )
  );
}

/**
 * Injects a purely visual, resolution-independent floating MunPay guidance banner
 * directly onto `document.body` (outside `<form>`, never querying or anchoring to
 * external page elements). Users can dismiss it with `×`.
 */
export async function injectPortalLoginBanner(
  page: Pick<Page, 'evaluate'>
): Promise<void> {
  await page
    .evaluate(() => {
      if (document.getElementById('munpay-login-guide')) return;

      const banner = document.createElement('div');
      banner.id = 'munpay-login-guide';
      banner.setAttribute('role', 'status');
      banner.style.cssText = [
        'position:fixed',
        'top:14px',
        'left:50%',
        'transform:translateX(-50%)',
        'z-index:2147483647',
        'max-width:720px',
        'width:calc(100% - 28px)',
        'background:rgba(16,24,41,0.95)',
        'backdrop-filter:blur(10px)',
        'color:#f4f7ff',
        'border:1px solid rgba(59,130,246,0.45)',
        'border-radius:14px',
        'box-shadow:0 12px 32px rgba(0,0,0,0.28)',
        'padding:10px 14px',
        'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif',
        'font-size:12.5px',
        'line-height:1.45',
        'display:flex',
        'align-items:center',
        'gap:11px',
        'pointer-events:none',
        'box-sizing:border-box'
      ].join(';');

      const badge = document.createElement('span');
      badge.textContent = 'MunPay';
      badge.style.cssText = [
        'background:linear-gradient(135deg,#0a84ff,#2563eb)',
        'color:#ffffff',
        'font-weight:700',
        'font-size:11px',
        'padding:3.5px 9px',
        'border-radius:999px',
        'flex-shrink:0',
        'letter-spacing:0.01em'
      ].join(';');

      const bannerText = document.createElement('div');
      bannerText.style.cssText = 'flex:1;min-width:0;';
      bannerText.innerHTML =
        '<strong>1.</strong> Așteaptă bifa verde (verificarea de securitate) &nbsp;·&nbsp; ' +
        '<strong>2.</strong> Lasă bifat <strong>„Păstrează-mă conectat”</strong> (bifat automat) &nbsp;·&nbsp; ' +
        '<strong>3.</strong> Apasă <strong>„Intră în cont”</strong>';

      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.setAttribute('aria-label', 'Ascunde ghidul');
      closeBtn.textContent = '×';
      closeBtn.style.cssText = [
        'width:22px',
        'height:22px',
        'border-radius:999px',
        'border:1px solid rgba(255,255,255,0.2)',
        'background:rgba(255,255,255,0.08)',
        'color:#e2e8f0',
        'font-size:15px',
        'line-height:1',
        'cursor:pointer',
        'display:inline-flex',
        'align-items:center',
        'justify-content:center',
        'flex-shrink:0',
        'pointer-events:auto',
        'padding:0'
      ].join(';');
      closeBtn.addEventListener('click', () => banner.remove());

      banner.appendChild(badge);
      banner.appendChild(bannerText);
      banner.appendChild(closeBtn);
      document.body.appendChild(banner);
    })
    .catch(() => undefined);
}

export function createNodeFetchHttpClient(
  initialCookies: PortalCookie[],
  fetchImpl: typeof fetch = fetch,
  fallbackDomain = 'muntenia.e-utilitati.ro',
  timeoutMs = DEFAULT_HTTP_TIMEOUT_MS
): PortalHttpClient & {
  getCookies(): PortalCookie[];
  getBinary(url: string): Promise<PortalBinaryResponse>;
} {
  let jar = filterMunteniaCookies(initialCookies);

  const captureSetCookies = (resp: Response): void => {
    const hdrs = resp.headers as Headers & { getSetCookie?: () => string[] };
    const setCookies = typeof hdrs.getSetCookie === 'function' ? hdrs.getSetCookie() : [];
    if (setCookies.length > 0) {
      jar = mergeSetCookieHeaders(jar, setCookies, fallbackDomain);
    } else {
      const single = resp.headers.get('set-cookie');
      if (single) {
        jar = mergeSetCookieHeaders(jar, [single], fallbackDomain);
      }
    }
  };

  const isAllowedUrlHost = (rawUrl: string): boolean => {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
      return isAllowedMunteniaCookieDomain(parsed.hostname);
    } catch {
      return false;
    }
  };

  const fetchWithCookieRedirects = async (
    initialUrl: string,
    init: {
      method: 'GET' | 'POST';
      headers: Record<string, string>;
      body?: string;
    }
  ): Promise<{ resp: Response; finalUrl: string }> => {
    let currentUrl = initialUrl;
    let method: 'GET' | 'POST' = init.method;
    let body: string | undefined = init.body;
    const headers: Record<string, string> = { ...init.headers };

    for (let hop = 0; hop <= MAX_PORTAL_REDIRECTS; hop++) {
      const reqHeaders: Record<string, string> = { ...headers };
      if (isAllowedUrlHost(currentUrl)) {
        const cookieHeader = buildCookieHeader(jar);
        if (cookieHeader) {
          reqHeaders.Cookie = cookieHeader;
        }
      }

      const resp = await fetchImpl(currentUrl, {
        method,
        redirect: 'manual',
        ...(body !== undefined ? { body } : {}),
        signal: AbortSignal.timeout(timeoutMs),
        headers: reqHeaders
      });
      captureSetCookies(resp);

      const finalUrl = resp.url || currentUrl;
      const location = resp.headers.get('location');
      if (!REDIRECT_STATUSES.has(resp.status) || !location || hop === MAX_PORTAL_REDIRECTS) {
        return { resp, finalUrl };
      }

      let nextUrl: URL;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch {
        return { resp, finalUrl };
      }

      // Never follow redirects off-domain or leak Muntenia cookies to external hosts
      if (!isAllowedUrlHost(nextUrl.href)) {
        return { resp, finalUrl };
      }

      currentUrl = nextUrl.href;
      if (resp.status === 301 || resp.status === 302 || resp.status === 303) {
        method = 'GET';
        body = undefined;
        for (const k of Object.keys(headers)) {
          if (k.toLowerCase() === 'content-type' || k.toLowerCase() === 'content-length') {
            delete headers[k];
          }
        }
      }
    }

    throw new Error('Prea multe redirecționări de la muntenia.e-utilitati.ro.');
  };

  return {
    getCookies: () => jar.map((c) => ({ ...c })),
    async get(url) {
      const { resp, finalUrl } = await fetchWithCookieRedirects(url, {
        method: 'GET',
        headers: {
          'User-Agent': CHROME_LIKE_USER_AGENT,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
        }
      });
      return {
        status: resp.status,
        url: finalUrl,
        text: await resp.text()
      };
    },
    async postForm(url, fields, headers) {
      const body = new URLSearchParams(fields).toString();
      const { resp, finalUrl } = await fetchWithCookieRedirects(url, {
        method: 'POST',
        body,
        headers: {
          'User-Agent': CHROME_LIKE_USER_AGENT,
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          Accept: 'application/json',
          ...(headers ?? {})
        }
      });
      return {
        status: resp.status,
        url: finalUrl,
        text: await resp.text()
      };
    },
    async getBinary(url) {
      const { resp, finalUrl } = await fetchWithCookieRedirects(url, {
        method: 'GET',
        headers: {
          'User-Agent': CHROME_LIKE_USER_AGENT,
          Accept: 'application/pdf,image/jpeg,image/png,*/*;q=0.8'
        }
      });
      const arr = await resp.arrayBuffer();
      return {
        status: resp.status,
        url: finalUrl,
        contentType: resp.headers.get('content-type') ?? '',
        bytes: Buffer.from(arr)
      };
    }
  };
}

function createPlaywrightHttpClient(session: ManagedBrowserSession): PortalHttpClient {
  return {
    async get(url) {
      const resp = await session.context.request.get(url, {
        failOnStatusCode: false,
        maxRedirects: 5
      });
      return {
        status: resp.status(),
        url: resp.url(),
        text: await resp.text()
      };
    },
    async postForm(url, fields, headers) {
      const resp = await session.context.request.post(url, {
        form: fields,
        headers: {
          Accept: 'application/json',
          ...(headers ?? {})
        },
        failOnStatusCode: false,
        maxRedirects: 5
      });
      return {
        status: resp.status(),
        url: resp.url(),
        text: await resp.text()
      };
    }
  };
}

interface CapturedInfoResponse {
  status: number;
  url: string;
  postData: string;
  text: string;
  parsedDataLength: number | null;
  recordsTotal: number | null;
  containsInvoice: boolean;
}

interface InfoResponseTracker {
  responses: CapturedInfoResponse[];
  waitForAny(timeoutMs: number): Promise<CapturedInfoResponse | null>;
  dispose(): void;
}

interface MinimalPlaywrightResponse {
  url(): string;
  status(): number;
  request(): { method(): string; postData(): string | null };
  text(): Promise<string>;
}

function attachInfoResponseTracker(
  page: Page,
  targetInvoiceId: string,
  targetInvoiceNumber: string
): InfoResponseTracker {
  const responses: CapturedInfoResponse[] = [];
  const pendingListeners: Array<(entry: CapturedInfoResponse) => void> = [];
  const canListen = typeof page.on === 'function' && typeof page.off === 'function';

  const onResponse = (resp: MinimalPlaywrightResponse): void => {
    try {
      const req = resp.request();
      if (req.method().toUpperCase() !== 'POST') return;
      const url = resp.url();
      if (!url.includes('/panel/dashboard/info') || url.includes('/infodetails')) return;

      const postData = req.postData() ?? '';
      const status = resp.status();
      void resp
        .text()
        .catch(() => '')
        .then((text) => {
          let parsedDataLength: number | null = null;
          let recordsTotal: number | null = null;
          let containsInvoice = false;
          if (status >= 200 && status < 300 && text.trim().startsWith('{')) {
            try {
              const json = JSON.parse(text) as {
                recordsTotal?: number | string;
                data?: RawPortalInvoiceRow[];
              };
              const dataArr = Array.isArray(json.data) ? json.data : [];
              parsedDataLength = dataArr.length;
              recordsTotal =
                json.recordsTotal !== undefined && json.recordsTotal !== null
                  ? Number.parseInt(String(json.recordsTotal), 10)
                  : dataArr.length;
              containsInvoice = dataArr.some(
                (r) =>
                  String(r.invoice_id ?? '').trim() === targetInvoiceId.trim() ||
                  String(r.invoice_number ?? '').trim() === targetInvoiceNumber.trim()
              );
            } catch {
              // Non-JSON or malformed response; handled by caller
            }
          }
          const entry: CapturedInfoResponse = {
            status,
            url,
            postData,
            text,
            parsedDataLength,
            recordsTotal,
            containsInvoice
          };
          responses.push(entry);
          const waiting = pendingListeners.splice(0, pendingListeners.length);
          for (const resolve of waiting) resolve(entry);
        });
    } catch {
      // Ignore listener inspection errors
    }
  };

  if (canListen) {
    page.on('response', onResponse as unknown as (data: unknown) => void);
  }

  return {
    responses,
    waitForAny(timeoutMs: number): Promise<CapturedInfoResponse | null> {
      if (responses.length > 0) {
        return Promise.resolve(responses[responses.length - 1]!);
      }
      if (!canListen) {
        return Promise.resolve(null);
      }
      return new Promise<CapturedInfoResponse | null>((resolve) => {
        const timer = setTimeout(() => {
          const idx = pendingListeners.indexOf(onHit);
          if (idx !== -1) pendingListeners.splice(idx, 1);
          resolve(null);
        }, timeoutMs);
        const onHit = (entry: CapturedInfoResponse): void => {
          clearTimeout(timer);
          resolve(entry);
        };
        pendingListeners.push(onHit);
      });
    },
    dispose(): void {
      if (canListen) {
        page.off('response', onResponse as unknown as (data: unknown) => void);
      }
      pendingListeners.length = 0;
    }
  };
}

export interface MunteniaEUtilitatiAdapterOptions {
  supervisor: IBrowserSessionSupervisor;
  manifestService: ISelectorManifestService;
  baseUrl?: string;
  turnstileTimeoutMs?: number;
  turnstileSettleWaitMs?: number;
  cleanLoginSilentWaitMs?: number;
  cleanLoginReadyTimeoutMs?: number;
  cleanLoginPollIntervalMs?: number;
  cleanLoginTimeoutMs?: number;
  httpTimeoutMs?: number;
  tableLoadTimeoutMs?: number;
  uploadSubmitTimeoutMs?: number;
  postUploadVerifyTimeoutMs?: number;
  postUploadVerifyPollMs?: number;
  authReconnectTimeoutMs?: number;
  customBrowserPath?: string;
  cookieStore?: PortalCookieStore;
  fetchImpl?: typeof fetch;
  cleanBrowserLauncher?: (
    profile: BrowserProfileName,
    options?: CleanStockBrowserOptions
  ) => Promise<CleanStockBrowserHandle>;
  prompt2fa?: (account: PortalAccount) => Promise<string | null>;
  createHttpClient?: (session: ManagedBrowserSession) => PortalHttpClient;
}

export class MunteniaEUtilitatiAdapter implements IPortalAdapter {
  private readonly supervisor: IBrowserSessionSupervisor;
  private readonly manifestService: ISelectorManifestService;
  private readonly baseUrl: string;
  private readonly baseHostname: string;
  private readonly turnstileTimeoutMs: number;
  private readonly turnstileSettleWaitMs: number;
  private readonly cleanLoginSilentWaitMs: number;
  private readonly cleanLoginReadyTimeoutMs: number;
  private readonly cleanLoginPollIntervalMs: number;
  private readonly cleanLoginTimeoutMs: number;
  private readonly httpTimeoutMs: number;
  private readonly tableLoadTimeoutMs: number;
  private readonly uploadSubmitTimeoutMs: number;
  private readonly postUploadVerifyTimeoutMs: number;
  private readonly postUploadVerifyPollMs: number;
  private readonly authReconnectTimeoutMs: number;
  private readonly customBrowserPath?: string;
  private readonly cookieStore?: PortalCookieStore;
  private readonly fetchImpl: typeof fetch;
  private readonly cleanBrowserLauncher?: (
    profile: BrowserProfileName,
    options?: CleanStockBrowserOptions
  ) => Promise<CleanStockBrowserHandle>;
  private readonly prompt2fa?: (account: PortalAccount) => Promise<string | null>;
  private readonly legacyCreateHttpClient?: (session: ManagedBrowserSession) => PortalHttpClient;
  private readonly memoryCookies = new Map<string, PortalCookie[]>();

  constructor(options: MunteniaEUtilitatiAdapterOptions) {
    this.supervisor = options.supervisor;
    this.manifestService = options.manifestService;
    this.baseUrl = (options.baseUrl ?? MUNTENIA_PORTAL_BASE_URL).replace(/\/+$/, '');
    this.baseHostname = new URL(this.baseUrl).hostname.toLowerCase();
    this.turnstileTimeoutMs = options.turnstileTimeoutMs ?? DEFAULT_TURNSTILE_TIMEOUT_MS;
    this.cleanLoginSilentWaitMs = options.cleanLoginSilentWaitMs ?? DEFAULT_CLEAN_LOGIN_SILENT_WAIT_MS;
    this.turnstileSettleWaitMs =
      options.turnstileSettleWaitMs ?? Math.min(DEFAULT_TURNSTILE_SETTLE_WAIT_MS, this.cleanLoginSilentWaitMs);
    this.cleanLoginReadyTimeoutMs =
      options.cleanLoginReadyTimeoutMs ?? DEFAULT_CLEAN_LOGIN_READY_TIMEOUT_MS;
    this.cleanLoginPollIntervalMs = options.cleanLoginPollIntervalMs ?? DEFAULT_CLEAN_LOGIN_POLL_INTERVAL_MS;
    this.cleanLoginTimeoutMs = options.cleanLoginTimeoutMs ?? DEFAULT_CLEAN_LOGIN_TIMEOUT_MS;
    this.httpTimeoutMs = options.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
    this.tableLoadTimeoutMs = options.tableLoadTimeoutMs ?? DEFAULT_TABLE_LOAD_TIMEOUT_MS;
    this.uploadSubmitTimeoutMs = options.uploadSubmitTimeoutMs ?? DEFAULT_UPLOAD_SUBMIT_TIMEOUT_MS;
    this.postUploadVerifyTimeoutMs =
      options.postUploadVerifyTimeoutMs ?? DEFAULT_POST_UPLOAD_VERIFY_TIMEOUT_MS;
    this.postUploadVerifyPollMs =
      options.postUploadVerifyPollMs ?? DEFAULT_POST_UPLOAD_VERIFY_POLL_MS;
    this.authReconnectTimeoutMs =
      options.authReconnectTimeoutMs ?? DEFAULT_AUTH_RECONNECT_TIMEOUT_MS;
    this.customBrowserPath = options.customBrowserPath;
    this.cookieStore = options.cookieStore;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.cleanBrowserLauncher = options.cleanBrowserLauncher;
    this.prompt2fa = options.prompt2fa;
    this.legacyCreateHttpClient = options.createHttpClient;
  }

  async syncAll(
    portalAccount: PortalAccount,
    password: string,
    onProgress?: (event: SyncProgressEvent) => void,
    options?: { allowInteractiveLogin?: boolean }
  ): Promise<RawPortalSyncResult> {
    if (this.legacyCreateHttpClient) {
      return this.syncAllWithLegacySession(portalAccount, password, onProgress);
    }

    const allowInteractiveLogin = options?.allowInteractiveLogin !== false;
    let http = await this.getAuthenticatedNodeClient(
      portalAccount,
      password,
      onProgress,
      allowInteractiveLogin
    );

    onProgress?.({
      portalAccountId: portalAccount.id,
      stage: 'dashboard',
      messageRo: 'Citesc lista locațiilor și soldurile de pe portal...'
    });

    const dashRes = await this.withNodeReauthRetry(
      http,
      portalAccount,
      password,
      onProgress,
      (c) => c.get(`${this.baseUrl}/panel/dashboard`),
      undefined,
      allowInteractiveLogin
    );
    http = dashRes.client;
    const dashboard = parseDashboardHtml(dashRes.response.text);

    if (dashboard.locations.length === 0) {
      this.persistCookies(portalAccount.id, http.getCookies());
      return {
        portalAccountId: portalAccount.id,
        anafSyncAt: dashboard.anafSyncAt || new Date().toISOString(),
        dashboardTotalBani: dashboard.dashboardTotalBani,
        locations: [],
        invoices: []
      };
    }

    // CSRF token is NOT on /panel/dashboard; fetch from first consumption<ID> page
    const firstLoc = dashboard.locations[0]!;
    const firstRes = await this.withNodeReauthRetry(
      http,
      portalAccount,
      password,
      onProgress,
      (c) => c.get(`${this.baseUrl}/panel/dashboard/consumption${firstLoc.consumptionId}`),
      undefined,
      allowInteractiveLogin
    );
    http = firstRes.client;
    let currentCsrf = parseConsumptionPageHtml(firstRes.response.text, firstLoc.consumptionId).csrfToken;

    const syncedLocations: RawPortalSyncResult['locations'] = [];
    const allInvoices: InvoiceRecord[] = [];

    for (let i = 0; i < dashboard.locations.length; i++) {
      const loc = dashboard.locations[i]!;
      onProgress?.({
        portalAccountId: portalAccount.id,
        stage: 'locations',
        messageRo: `Verific locația ${loc.name} (${i + 1}/${dashboard.locations.length})...`,
        current: i + 1,
        total: dashboard.locations.length
      });

      let locPageText = firstRes.response.text;
      if (i > 0) {
        const locRes = await this.withNodeReauthRetry(
          http,
          portalAccount,
          password,
          onProgress,
          (c) => c.get(`${this.baseUrl}/panel/dashboard/consumption${loc.consumptionId}`),
          undefined,
          allowInteractiveLogin
        );
        http = locRes.client;
        locPageText = locRes.response.text;
      }

      const meta = parseConsumptionPageHtml(locPageText, loc.consumptionId);
      currentCsrf = meta.csrfToken || currentCsrf;

      const infoRes = await this.withNodeReauthRetry(
        http,
        portalAccount,
        password,
        onProgress,
        (c) =>
          c.postForm(`${this.baseUrl}/panel/dashboard/info`, {
            _token: currentCsrf,
            id: loc.consumptionId,
            month: '',
            search: ''
          }),
        async (c) => {
          const refreshed = await c.get(`${this.baseUrl}/panel/dashboard/consumption${loc.consumptionId}`);
          currentCsrf = parseConsumptionPageHtml(refreshed.text, loc.consumptionId).csrfToken;
        },
        allowInteractiveLogin
      );
      http = infoRes.client;

      const parsedInfo = parseDashboardInfoRawJson(infoRes.response.text, {
        portalAccountId: portalAccount.id,
        consumptionId: loc.consumptionId,
        locationName: meta.name || loc.name,
        locationIban: meta.iban,
        payEnabled: meta.payEnabled,
        dashboardBalanceBani: BigInt(loc.dashboardBalanceBani)
      });

      syncedLocations.push({
        consumptionId: loc.consumptionId,
        name: meta.name || loc.name,
        iban: meta.iban,
        payEnabled: meta.payEnabled,
        payOpEnabled: meta.payOpEnabled,
        dashboardBalanceBani: loc.dashboardBalanceBani,
        computedBalanceBani: baniToString(parsedInfo.computedBalanceBani),
        balanceReconciled: parsedInfo.balanceReconciled,
        recordsTotal: parsedInfo.recordsTotal,
        fetchedCount: parsedInfo.fetchedCount,
        truncated: parsedInfo.truncated
      });

      allInvoices.push(...parsedInfo.rows);
    }

    annotateSharedSiblings(allInvoices);
    this.persistCookies(portalAccount.id, http.getCookies());

    onProgress?.({
      portalAccountId: portalAccount.id,
      stage: 'done',
      messageRo: `Sincronizare finalizată: ${allInvoices.length} facturi din ${syncedLocations.length} locații.`
    });

    return {
      portalAccountId: portalAccount.id,
      anafSyncAt: dashboard.anafSyncAt || new Date().toISOString(),
      dashboardTotalBani: dashboard.dashboardTotalBani,
      locations: syncedLocations,
      invoices: allInvoices
    };
  }

  async getInvoiceLines(
    portalAccount: PortalAccount,
    password: string,
    consumptionId: string,
    month: string,
    invoiceNumber: string
  ): Promise<InvoiceLineItem[]> {
    if (this.legacyCreateHttpClient) {
      const session = await this.supervisor.launchProfile(
        resolvePortalProfileName(portalAccount.id),
        { customBrowserPath: this.customBrowserPath }
      );
      const http = this.legacyCreateHttpClient(session);
      await this.ensureAuthenticated(session, portalAccount, password);
      const locPage = await this.withSingleReauthRetry(session, portalAccount, password, undefined, () =>
        http.get(`${this.baseUrl}/panel/dashboard/consumption${consumptionId}`)
      );
      let csrfToken = parseConsumptionPageHtml(locPage.text, consumptionId).csrfToken;
      const resp = await this.withSingleReauthRetry(
        session,
        portalAccount,
        password,
        undefined,
        () =>
          http.postForm(`${this.baseUrl}/panel/dashboard/infodetails`, {
            _token: csrfToken,
            id: consumptionId,
            month,
            invoice_number: invoiceNumber
          }),
        async () => {
          const refreshed = await http.get(`${this.baseUrl}/panel/dashboard/consumption${consumptionId}`);
          csrfToken = parseConsumptionPageHtml(refreshed.text, consumptionId).csrfToken;
        }
      );
      return parseInvoiceLinesResponse(resp.text);
    }

    let http = await this.getAuthenticatedNodeClient(portalAccount, password);
    const locRes = await this.withNodeReauthRetry(http, portalAccount, password, undefined, (c) =>
      c.get(`${this.baseUrl}/panel/dashboard/consumption${consumptionId}`)
    );
    http = locRes.client;
    let csrfToken = parseConsumptionPageHtml(locRes.response.text, consumptionId).csrfToken;

    const linesRes = await this.withNodeReauthRetry(
      http,
      portalAccount,
      password,
      undefined,
      (c) =>
        c.postForm(`${this.baseUrl}/panel/dashboard/infodetails`, {
          _token: csrfToken,
          id: consumptionId,
          month,
          invoice_number: invoiceNumber
        }),
      async (c) => {
        const refreshed = await c.get(`${this.baseUrl}/panel/dashboard/consumption${consumptionId}`);
        csrfToken = parseConsumptionPageHtml(refreshed.text, consumptionId).csrfToken;
      }
    );
    this.persistCookies(portalAccount.id, linesRes.client.getCookies());
    return parseInvoiceLinesResponse(linesRes.response.text);
  }

  async uploadPaymentProof(input: PortalUploadInput): Promise<PortalUploadResult> {
    const stats = statSync(input.proofFilePath);
    if (stats.size > MAX_PORTAL_UPLOAD_BYTES) {
      throw new PortalUploadError(
        'FILE_TOO_LARGE',
        'Fișierul dovezii depășește limita de 4 MB acceptată de portalul Muntenia.',
        `Size ${stats.size} > ${MAX_PORTAL_UPLOAD_BYTES}`
      );
    }

    // CRITICAL: Always route upload to `?month=<issue_date.slice(0,7)>`, NEVER current month or due_date!
    const uploadMonth = deriveUploadMonth(input.issueDate);
    const portalSelectors = this.manifestService.getManifest().portal;

    if (this.legacyCreateHttpClient) {
      const session = await this.supervisor.launchProfile(
        resolvePortalProfileName(input.portalAccount.id),
        { customBrowserPath: this.customBrowserPath }
      );
      const http = this.legacyCreateHttpClient(session);
      await this.ensureAuthenticated(session, input.portalAccount, input.password, input.onProgress);
      return this.executeUploadOnPage(session.page, input, uploadMonth, portalSelectors, async (cId, invId) =>
        this.verifyWithHttp(http, session, input.portalAccount, input.password, cId, invId, uploadMonth)
      );
    }

    // Ensure fresh valid cookies first via fast path or clean stock Chrome login
    let nodeClient = await this.getAuthenticatedNodeClient(
      input.portalAccount,
      input.password,
      input.onProgress
    );

    // Idempotent resume check ("Reia încărcarea"): if a previous attempt already uploaded
    // and confirmed the proof on the server, skip launching Chrome and return verified immediately.
    input.onProgress?.({
      portalAccountId: input.portalAccount.id,
      stage: 'verifying_upload',
      messageRo: 'Verific dacă dovada există deja pe portal înainte de încărcare...'
    });
    const preCheck = await this.verifyWithNodeClient(
      nodeClient,
      input.portalAccount,
      input.password,
      input.consumptionId,
      input.invoiceId,
      uploadMonth
    );
    nodeClient = preCheck.client;
    this.persistCookies(input.portalAccount.id, nodeClient.getCookies());

    if (preCheck.result.isPaid && preCheck.result.documentsBlobId) {
      const siblingUpdatedIds: string[] = [];
      for (const siblingId of input.siblingConsumptionIds ?? []) {
        if (siblingId === input.consumptionId) continue;
        try {
          const siblingRes = await this.verifyWithNodeClient(
            nodeClient,
            input.portalAccount,
            input.password,
            siblingId,
            input.invoiceId,
            uploadMonth
          );
          nodeClient = siblingRes.client;
          if (siblingRes.result.isPaid && siblingRes.result.documentsBlobId) {
            siblingUpdatedIds.push(siblingId);
          }
        } catch {
          // Non-fatal: primary location is already verified
        }
      }
      return {
        verified: true,
        portalBlobId: preCheck.result.documentsBlobId,
        verifiedAt: new Date().toISOString(),
        siblingUpdatedIds,
        dashboardDeltaMatched: true
      };
    }

    const targetUrl = `${this.baseUrl}/panel/dashboard/consumption${input.consumptionId}?month=${uploadMonth}`;
    const runWithBrowser = async (
      browserHandle: CleanStockBrowserHandle,
      activeClient: ReturnType<typeof createNodeFetchHttpClient>
    ): Promise<{ needsReauth: boolean; result?: PortalUploadResult }> => {
      const { browser, context, page } = await browserHandle.connectCdp();
      try {
        const cached = activeClient.getCookies();
        if (cached.length > 0) {
          await context.addCookies(cached.map((c) => this.toPlaywrightCookie(c)));
        }

        input.onProgress?.({
          portalAccountId: input.portalAccount.id,
          stage: 'loading_table',
          messageRo: 'Deschid pagina facturii și aștept încărcarea tabelului pe portal...'
        });

        // Attach POST /panel/dashboard/info response tracker BEFORE navigating so fast responses are never missed
        const infoTracker = attachInfoResponseTracker(page, input.invoiceId, input.invoiceNumber);
        try {
          await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });

          const isAuthed = await this.isPageAuthenticated(page).catch(async (err) => {
            if (!isTransientNavigationError(err)) throw err;
            await page.waitForLoadState?.('domcontentloaded', { timeout: 5_000 }).catch(() => undefined);
            return this.isPageAuthenticated(page).catch(() => false);
          });
          if (!isAuthed) {
            return { needsReauth: true };
          }

          const result = await this.executeUploadOnPage(
            page,
            input,
            uploadMonth,
            portalSelectors,
            async (cId, invId) => {
              const res = await this.verifyWithNodeClient(
                nodeClient,
                input.portalAccount,
                input.password,
                cId,
                invId,
                uploadMonth
              );
              nodeClient = res.client;
              return res.result;
            },
            {
              alreadyAtTargetUrl: true,
              initialInfoTracker: infoTracker
            }
          );
          return { needsReauth: false, result };
        } finally {
          infoTracker.dispose();
        }
      } finally {
        await browser.close().catch(() => undefined);
      }
    };

    const handle = await this.launchCleanBrowser('about:blank', input.portalAccount.id);
    try {
      const firstAttempt = await runWithBrowser(handle, nodeClient);
      if (!firstAttempt.needsReauth && firstAttempt.result) {
        return firstAttempt.result;
      }
    } finally {
      await handle.terminate().catch(() => undefined);
    }

    // Cached browser cookies were rejected by the portal — reauthenticate cleanly once, then upload
    this.clearCookies(input.portalAccount.id);
    nodeClient = await this.loginWithCleanStockChrome(input.portalAccount, input.password, input.onProgress);

    const reHandle = await this.launchCleanBrowser('about:blank', input.portalAccount.id);
    try {
      const secondAttempt = await runWithBrowser(reHandle, nodeClient);
      if (secondAttempt.needsReauth || !secondAttempt.result) {
        throw new PortalAuthError(
          'SESSION_EXPIRED',
          'Sesiunea portalului Muntenia a expirat din nou după reautentificare. Încearcă din nou.'
        );
      }
      return secondAttempt.result;
    } finally {
      await reHandle.terminate().catch(() => undefined);
    }
  }

  async verifyInvoicePaidWithProof(
    portalAccount: PortalAccount,
    password: string,
    consumptionId: string,
    invoiceId: string,
    issueDate: string
  ): Promise<{
    isPaid: boolean;
    documentsBlobId: string | null;
    found?: boolean;
    remainingBani?: string;
    destinationIban?: string;
    currencyId?: string;
    paymentStatus?: number;
  }> {
    const month = issueDate ? deriveUploadMonth(issueDate) : '';
    if (this.legacyCreateHttpClient) {
      const session = await this.supervisor.launchProfile(
        resolvePortalProfileName(portalAccount.id),
        { customBrowserPath: this.customBrowserPath }
      );
      const http = this.legacyCreateHttpClient(session);
      await this.ensureAuthenticated(session, portalAccount, password);
      return this.verifyWithHttp(http, session, portalAccount, password, consumptionId, invoiceId, month);
    }

    const client = await this.getAuthenticatedNodeClient(portalAccount, password);
    const verified = await this.verifyWithNodeClient(client, portalAccount, password, consumptionId, invoiceId, month);
    this.persistCookies(portalAccount.id, verified.client.getCookies());
    return verified.result;
  }

  async downloadProofBlob(
    portalAccount: PortalAccount,
    password: string,
    blobId: string,
    destFilePath: string
  ): Promise<{ filePath: string; sizeBytes: number; contentType: string; sha256: string }> {
    const trimmedBlobId = String(blobId ?? '').trim();
    if (!/^\d+$/.test(trimmedBlobId)) {
      throw new Error(`Identificator de dovadă portal invalid: "${blobId}".`);
    }

    const url = `${this.baseUrl}/panel/file${trimmedBlobId}`;
    let client = await this.getAuthenticatedNodeClient(portalAccount, password);
    let resp = await client.getBinary(url);

    if (isAuthExpiredBinaryResponse(resp)) {
      this.clearCookies(portalAccount.id);
      client = await this.loginWithCleanStockChrome(portalAccount, password);
      resp = await client.getBinary(url);
    }

    this.persistCookies(portalAccount.id, client.getCookies());

    if (resp.status < 200 || resp.status >= 300) {
      throw new Error(
        `Descărcarea dovezii din portal a eșuat (HTTP ${resp.status}) pentru fișierul ${trimmedBlobId}.`
      );
    }
    if (isHtmlBytes(resp.bytes, resp.contentType)) {
      throw new Error(
        'Portalul a returnat o pagină HTML în locul dovezii solicitate (sesiune expirată sau fișier indisponibil).'
      );
    }
    if (resp.bytes.byteLength <= 0 || resp.bytes.byteLength > MAX_PORTAL_PROOF_DOWNLOAD_BYTES) {
      throw new Error(
        `Dimensiunea fișierului descărcat din portal este invalidă (${resp.bytes.byteLength} octeți; limita este 10 MB).`
      );
    }

    const detected = detectProofMagic(resp.bytes);
    if (!detected) {
      throw new Error(
        'Fișierul descărcat din portal nu are format valid PDF, JPEG sau PNG.'
      );
    }

    const sha256 = createHash('sha256').update(resp.bytes).digest('hex');
    const rawCt = resp.contentType.split(';')[0]?.trim().toLowerCase() ?? '';
    const contentType =
      rawCt === 'application/pdf' || rawCt === 'image/jpeg' || rawCt === 'image/png'
        ? rawCt
        : detected.mime;

    mkdirSync(dirname(destFilePath), { recursive: true, mode: 0o700 });
    const tmpPath = `${destFilePath}.tmp-${process.pid}-${Date.now()}`;
    try {
      writeFileSync(tmpPath, resp.bytes, { mode: 0o600 });
      renameSync(tmpPath, destFilePath);
    } catch (err) {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // Best-effort cleanup of temp file
      }
      throw err;
    }

    return {
      filePath: destFilePath,
      sizeBytes: resp.bytes.byteLength,
      contentType,
      sha256
    };
  }

  // ---------------------------------------------------------------------------
  // Pure Node fetch + Clean Stock Chrome login path
  // ---------------------------------------------------------------------------

  private loadCookies(accountId: string): PortalCookie[] {
    const mem = this.memoryCookies.get(accountId);
    if (mem && mem.length > 0) return filterMunteniaCookies(mem);
    const stored = this.cookieStore?.load(accountId);
    if (stored && stored.length > 0) {
      const filtered = filterMunteniaCookies(stored);
      this.memoryCookies.set(accountId, filtered);
      return filtered;
    }
    return [];
  }

  private persistCookies(accountId: string, cookies: PortalCookie[]): void {
    const filtered = filterMunteniaCookies(cookies);
    this.memoryCookies.set(accountId, filtered);
    if (filtered.length > 0) {
      this.cookieStore?.save(accountId, filtered);
    }
  }

  private clearCookies(accountId: string): void {
    this.memoryCookies.delete(accountId);
    this.cookieStore?.clear(accountId);
  }

  private async getAuthenticatedNodeClient(
    portalAccount: PortalAccount,
    password: string,
    onProgress?: (event: SyncProgressEvent) => void,
    allowInteractiveLogin = true
  ): Promise<ReturnType<typeof createNodeFetchHttpClient>> {
    const existing = this.loadCookies(portalAccount.id);
    if (existing.length > 0) {
      const client = createNodeFetchHttpClient(
        existing,
        this.fetchImpl,
        this.baseHostname,
        this.httpTimeoutMs
      );
      try {
        const probe = await client.get(`${this.baseUrl}/panel/dashboard`);
        if (isAuthenticatedHtml(probe.url, probe.text)) {
          this.persistCookies(portalAccount.id, client.getCookies());
          return client;
        }
        // Unauthenticated HTML means cookies are definitely expired/rejected
        this.clearCookies(portalAccount.id);
      } catch (err) {
        if (!allowInteractiveLogin) {
          throw new PortalAuthError(
            'SESSION_EXPIRED',
            'Sesiunea portalului necesită reautentificare manuală.'
          );
        }
        // Preserve saved cookies (including remember_web_*) across transient network drops
        if (isNetworkFailureError(err)) {
          throw new Error(
            'Nu am putut contacta muntenia.e-utilitati.ro. Verifică conexiunea la internet și încearcă din nou.'
          );
        }
        throw err;
      }
    }

    if (!allowInteractiveLogin) {
      throw new PortalAuthError(
        'SESSION_EXPIRED',
        'Sesiunea portalului necesită reautentificare manuală.'
      );
    }

    return this.loginWithCleanStockChrome(portalAccount, password, onProgress);
  }

  private async withNodeReauthRetry(
    client: ReturnType<typeof createNodeFetchHttpClient>,
    portalAccount: PortalAccount,
    password: string,
    onProgress: ((event: SyncProgressEvent) => void) | undefined,
    action: (c: ReturnType<typeof createNodeFetchHttpClient>) => Promise<PortalHttpResponse>,
    onAfterReauth?: (c: ReturnType<typeof createNodeFetchHttpClient>) => Promise<void>,
    allowInteractiveLogin = true
  ): Promise<{ client: ReturnType<typeof createNodeFetchHttpClient>; response: PortalHttpResponse }> {
    const first = await action(client);
    if (!isAuthExpiredResponse(first)) {
      this.persistCookies(portalAccount.id, client.getCookies());
      return { client, response: first };
    }

    if (!allowInteractiveLogin) {
      throw new PortalAuthError(
        'SESSION_EXPIRED',
        'Sesiunea portalului necesită reautentificare manuală.'
      );
    }

    this.clearCookies(portalAccount.id);
    const freshClient = await this.loginWithCleanStockChrome(portalAccount, password, onProgress);
    if (onAfterReauth) {
      await onAfterReauth(freshClient);
    }

    const second = await action(freshClient);
    if (isAuthExpiredResponse(second)) {
      throw new PortalAuthError(
        'SESSION_EXPIRED',
        'Sesiunea portalului Muntenia a expirat din nou după reautentificare. Încearcă mai târziu.'
      );
    }
    this.persistCookies(portalAccount.id, freshClient.getCookies());
    return { client: freshClient, response: second };
  }

  private async launchCleanBrowser(
    initialUrl: string,
    portalAccountId?: string | null,
    options?: { headless?: boolean }
  ): Promise<CleanStockBrowserHandle> {
    const profile = resolvePortalProfileName(portalAccountId);
    if (this.cleanBrowserLauncher) {
      return this.cleanBrowserLauncher(profile, {
        initialUrl,
        customBrowserPath: this.customBrowserPath,
        headless: options?.headless
      });
    }
    const sup = this.supervisor as Partial<BrowserSessionSupervisor>;
    if (typeof sup.launchCleanStockBrowser === 'function') {
      return sup.launchCleanStockBrowser(profile, {
        initialUrl,
        customBrowserPath: this.customBrowserPath,
        headless: options?.headless
      });
    }
    throw new PortalAuthError(
      'AUTH_FAILED',
      'Supervizorul browserului nu suportă lansarea Chrome curat pentru autentificare.'
    );
  }

  private async loginWithCleanStockChrome(
    portalAccount: PortalAccount,
    password: string,
    onProgress?: (event: SyncProgressEvent) => void
  ): Promise<ReturnType<typeof createNodeFetchHttpClient>> {
    const portal = this.manifestService.getManifest().portal;

    onProgress?.({
      portalAccountId: portalAccount.id,
      stage: 'auth',
      messageRo: 'Deschid Chrome curat pentru autentificare în portalul Muntenia...'
    });

    // Launch Chrome on about:blank so cold-profile initialization never races a
    // CLI-arg navigation against CDP page.goto(), then perform one controlled navigation.
    const handle = await this.launchCleanBrowser(
      'about:blank',
      portalAccount.id,
      { headless: false }
    );
    try {
      let cdp = await handle.connectCdp();
      try {
        const page = cdp.page;

        const isBlankUrl = (rawUrl: string): boolean => {
          const trimmed = (rawUrl ?? '').trim().toLowerCase();
          return trimmed === '' || trimmed === 'about:blank';
        };

        const isOnLoginUrl = (rawUrl: string): boolean => {
          try {
            const parsed = new URL(rawUrl);
            return (
              parsed.hostname.toLowerCase() === this.baseHostname &&
              (parsed.pathname === '/' || /^\/login\/?$/i.test(parsed.pathname))
            );
          } catch {
            return false;
          }
        };

        const navigateSafely = async (targetUrl: string): Promise<void> => {
          if (typeof page.goto !== 'function') return;
          try {
            await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 25_000 });
          } catch (err) {
            const pageClosed = (typeof page.isClosed === 'function' && page.isClosed()) || !handle.isAlive();
            if (pageClosed || !isRecoverableNavigationError(err)) {
              throw err;
            }
            await page.waitForLoadState?.('domcontentloaded', { timeout: 5_000 }).catch(() => undefined);
          }
        };

        const isLoginFormVisible = async (): Promise<boolean> => {
          const emailOk = await page.locator(portal.loginEmailInput).isVisible().catch(() => false);
          if (!emailOk) return false;
          const passwordLoc = page.locator(portal.loginPasswordInput);
          if (typeof passwordLoc.isVisible === 'function') {
            return passwordLoc.isVisible().catch(() => false);
          }
          return true;
        };

        const tryCaptureAuthenticatedClient = async (): Promise<ReturnType<typeof createNodeFetchHttpClient> | null> => {
          const authed = await this.isPageAuthenticated(page).catch((err) => {
            if (isRecoverableNavigationError(err)) return false;
            throw err;
          });
          if (!authed) return null;
          const cookies = await this.extractPortalCookies(cdp.context);
          if (!hasSessionCookie(cookies)) return null;
          await cdp.browser.close().catch(() => undefined);
          this.persistCookies(portalAccount.id, cookies);
          return createNodeFetchHttpClient(
            cookies,
            this.fetchImpl,
            this.baseHostname,
            this.httpTimeoutMs
          );
        };

        const waitForReadyFormOrAuth = async (
          timeoutMs: number
        ): Promise<{ client?: ReturnType<typeof createNodeFetchHttpClient>; formVisible: boolean }> => {
          const deadline = Date.now() + timeoutMs;
          while (Date.now() < deadline) {
            if ((typeof page.isClosed === 'function' && page.isClosed()) || !handle.isAlive()) {
              throw new PortalAuthError(
                'AUTH_FAILED',
                'Fereastra de autentificare a fost închisă înainte de finalizare.'
              );
            }
            if (!isBlankUrl(page.url())) {
              const authedClient = await tryCaptureAuthenticatedClient();
              if (authedClient) return { client: authedClient, formVisible: false };
              if (await isLoginFormVisible()) return { formVisible: true };
            }
            await new Promise((r) => setTimeout(r, 100));
          }
          if (!isBlankUrl(page.url())) {
            const authedClient = await tryCaptureAuthenticatedClient();
            if (authedClient) return { client: authedClient, formVisible: false };
            if (await isLoginFormVisible()) return { formVisible: true };
          }
          return { formVisible: false };
        };

        await navigateSafely(`${this.baseUrl}/panel/dashboard`);

        // Wait up to 10s (cold-profile safe) for /panel/ OR settled login form inputs.
        let ready = await waitForReadyFormOrAuth(this.cleanLoginReadyTimeoutMs);
        if (ready.client) {
          return ready.client;
        }

        // Only navigate to login fallback if settled URL is neither /panel/ nor the login page.
        if (!ready.formVisible) {
          const settledUrl = page.url();
          if (!isPortalPanelUrl(settledUrl) && !isOnLoginUrl(settledUrl)) {
            await navigateSafely(`${this.baseUrl}/`);
          }
          ready = await waitForReadyFormOrAuth(Math.min(this.cleanLoginReadyTimeoutMs, 5_000));
          if (ready.client) {
            return ready.client;
          }
        }

        const emailLocator = page.locator(portal.loginEmailInput);
        const passwordLocator = page.locator(portal.loginPasswordInput);

        await emailLocator.fill(portalAccount.email);
        await passwordLocator.fill(password);

        const codeInput = page.locator(portal.login2faInput);
        if ((await codeInput.count().catch(() => 0)) > 0) {
          await codeInput.fill('').catch(() => undefined);
        }

        const remember = page.locator(portal.loginRememberCheckbox);
        if ((await remember.count()) > 0 && !(await remember.isChecked().catch(() => false))) {
          await remember.check().catch(() => undefined);
        }

        const hasTurnstileContainer =
          (await page.locator(portal.turnstileContainer).count().catch(() => 0)) > 0;
        let hasTurnstileIframe =
          (await page.locator(portal.turnstileIframe).count().catch(() => 0)) > 0;
        const hasTurnstile = hasTurnstileContainer || hasTurnstileIframe;

        // Give the Turnstile widget a brief, bounded, non-blocking settle moment so the
        // verification box renders promptly before handing the window to the user.
        if (hasTurnstile && !hasTurnstileIframe && this.turnstileSettleWaitMs > 0) {
          const settleDeadline = Date.now() + this.turnstileSettleWaitMs;
          while (Date.now() < settleDeadline) {
            await new Promise((r) => setTimeout(r, 100));
            hasTurnstileIframe =
              (await page.locator(portal.turnstileIframe).count().catch(() => 0)) > 0;
            if (hasTurnstileIframe) {
              break;
            }
          }
        }

        // Verify email & password stuck in the DOM (retry once if empty or mismatched before detaching CDP).
        if (typeof emailLocator.inputValue === 'function') {
          const currentEmail = await emailLocator.inputValue().catch(() => '');
          if (currentEmail !== portalAccount.email) {
            await emailLocator.fill(portalAccount.email);
          }
        }
        if (typeof passwordLocator.inputValue === 'function') {
          const currentPassword = await passwordLocator.inputValue().catch(() => '');
          if (currentPassword !== password) {
            await passwordLocator.fill(password);
          }
        }

        // When Turnstile IS present, render a resolution-independent floating top banner
        // (100% outside <form>, zero DOM queries or coordinates against external HTML) and
        // detach CDP immediately so verification runs cleanly in unmodified stock Chrome.
        if (hasTurnstile && typeof (page as { evaluate?: unknown }).evaluate === 'function') {
          await injectPortalLoginBanner(page);
        }

        await page.bringToFront().catch(() => undefined);
        await handle.bringToFront?.().catch(() => undefined);

        if (!hasTurnstile) {
          await Promise.all([
            page
              .waitForURL((u) => u.pathname.includes('/panel/'), { timeout: 20_000 })
              .catch(() => undefined),
            page.locator(portal.loginSubmitButton).click()
          ]);
          const ok = await this.waitForAuthenticatedOrError(page, 6_000);
          if (ok) {
            const cookies = await this.extractPortalCookies(cdp.context);
            if (hasSessionCookie(cookies)) {
              await cdp.browser.close().catch(() => undefined);
              this.persistCookies(portalAccount.id, cookies);
              return createNodeFetchHttpClient(
                cookies,
                this.fetchImpl,
                this.baseHostname,
                this.httpTimeoutMs
              );
            }
          }
        }
      } finally {
        // Detach debugging session; the native window stays open for the user.
        await cdp.browser.close().catch(() => undefined);
      }

      // Observe navigation state via lightweight health checks; no active instrumentation.
      onProgress?.({
        portalAccountId: portalAccount.id,
        stage: 'turnstile_wait',
        messageRo:
          'Fereastra Chrome este deschisă cu datele precompletate. Bifează verificarea de securitate și apasă „Intră în cont” în Chrome.'
      });

      const pollDeadline = Date.now() + this.cleanLoginTimeoutMs;
      let loggedIn = false;

      while (Date.now() < pollDeadline) {
        if (!handle.isAlive()) {
          throw new PortalAuthError(
            'AUTH_FAILED',
            'Fereastra de autentificare a fost închisă înainte de finalizare.'
          );
        }

        const tabs = await handle.listTabs().catch(() => []);
        if (tabs.some((t) => isPortalPanelUrl(t.url))) {
          loggedIn = true;
          break;
        }

        await new Promise((resolve) => setTimeout(resolve, this.cleanLoginPollIntervalMs));
      }

      if (!loggedIn) {
        throw new PortalAuthError(
          'TURNSTILE_TIMEOUT',
          'Autentificarea nu a fost finalizată în 3 minute. Încearcă din nou.'
        );
      }

      // Reconnect briefly to confirm navigation state and capture the session cookie.
      cdp = await handle.connectCdp();
      try {
        await cdp.page.waitForLoadState('domcontentloaded', { timeout: this.authReconnectTimeoutMs }).catch(() => undefined);
        const authed = await this.waitForAuthenticatedOrError(cdp.page, this.authReconnectTimeoutMs);
        if (!authed) {
          throw new PortalAuthError(
            'AUTH_FAILED',
            'Autentificarea în portal nu a putut fi confirmată după redirecționare. Încearcă din nou.'
          );
        }

        let cookies = await this.extractPortalCookies(cdp.context);
        const cookieDeadline = Date.now() + Math.min(this.authReconnectTimeoutMs, 5_000);
        while (!hasSessionCookie(cookies) && Date.now() < cookieDeadline) {
          await new Promise((resolve) => setTimeout(resolve, 250));
          cookies = await this.extractPortalCookies(cdp.context);
        }

        if (cookies.length === 0 || !hasSessionCookie(cookies)) {
          throw new PortalAuthError(
            'AUTH_FAILED',
            'Nu am putut citi cookie-ul de sesiune (stejarultech_session) din Chrome după autentificare. Încearcă din nou.'
          );
        }
        this.persistCookies(portalAccount.id, cookies);
        return createNodeFetchHttpClient(cookies, this.fetchImpl, this.baseHostname, this.httpTimeoutMs);
      } finally {
        await cdp.browser.close().catch(() => undefined);
      }
    } finally {
      await handle.terminate().catch(() => undefined);
    }
  }

  private async extractPortalCookies(context: { cookies: (urls?: string | string[]) => Promise<Array<{
    name: string;
    value: string;
    domain: string;
    path: string;
    expires: number;
    httpOnly: boolean;
    secure: boolean;
    sameSite: 'Strict' | 'Lax' | 'None';
  }>> }): Promise<PortalCookie[]> {
    const raw = await context.cookies(this.baseUrl);
    return filterMunteniaCookies(
      raw.map((c) => ({
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: c.path,
        expires: c.expires,
        httpOnly: c.httpOnly,
        secure: c.secure,
        sameSite: c.sameSite
      }))
    );
  }

  private toPlaywrightCookie(c: PortalCookie) {
    return {
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path || '/',
      ...(c.expires !== undefined && c.expires > 0 ? { expires: c.expires } : {}),
      ...(c.httpOnly !== undefined ? { httpOnly: c.httpOnly } : {}),
      ...(c.secure !== undefined ? { secure: c.secure } : {}),
      ...(c.sameSite !== undefined ? { sameSite: c.sameSite } : {})
    };
  }

  private async verifyWithNodeClient(
    client: ReturnType<typeof createNodeFetchHttpClient>,
    portalAccount: PortalAccount,
    password: string,
    consumptionId: string,
    invoiceId: string,
    month: string
  ): Promise<{
    client: ReturnType<typeof createNodeFetchHttpClient>;
    result: {
      isPaid: boolean;
      documentsBlobId: string | null;
      found: boolean;
      remainingBani?: string;
      destinationIban?: string;
      currencyId?: string;
      paymentStatus?: number;
    };
  }> {
    const locRes = await this.withNodeReauthRetry(client, portalAccount, password, undefined, (c) =>
      c.get(`${this.baseUrl}/panel/dashboard/consumption${consumptionId}${month ? `?month=${month}` : ''}`)
    );
    let current = locRes.client;
    const locMeta = parseConsumptionPageHtml(locRes.response.text, consumptionId);
    let csrfToken = locMeta.csrfToken;

    const infoRes = await this.withNodeReauthRetry(
      current,
      portalAccount,
      password,
      undefined,
      (c) =>
        c.postForm(`${this.baseUrl}/panel/dashboard/info`, {
          _token: csrfToken,
          id: consumptionId,
          month: '',
          search: ''
        }),
      async (c) => {
        const refreshed = await c.get(`${this.baseUrl}/panel/dashboard/consumption${consumptionId}`);
        csrfToken = parseConsumptionPageHtml(refreshed.text, consumptionId).csrfToken;
      }
    );
    current = infoRes.client;
    return {
      client: current,
      result: extractVerificationFromInfoJson(infoRes.response.text, invoiceId, locMeta.iban)
    };
  }

  private async executeUploadOnPage(
    page: Page,
    input: PortalUploadInput,
    uploadMonth: string,
    portalSelectors: ReturnType<ISelectorManifestService['getManifest']>['portal'],
    verifyFn: (consumptionId: string, invoiceId: string) => Promise<{ isPaid: boolean; documentsBlobId: string | null }>,
    options?: {
      alreadyAtTargetUrl?: boolean;
      initialInfoTracker?: InfoResponseTracker;
    }
  ): Promise<PortalUploadResult> {
    const targetUrl = `${this.baseUrl}/panel/dashboard/consumption${input.consumptionId}?month=${uploadMonth}`;
    let infoTracker = options?.initialInfoTracker;
    let ownsTracker = false;

    if (!options?.alreadyAtTargetUrl) {
      infoTracker = attachInfoResponseTracker(page, input.invoiceId, input.invoiceNumber);
      ownsTracker = true;
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });
    }

    try {
      await this.waitForDashboardTableReady(
        page,
        portalSelectors.tableRow,
        input.invoiceId,
        input.invoiceNumber,
        uploadMonth,
        infoTracker,
        this.tableLoadTimeoutMs
      );
    } finally {
      if (ownsTracker && infoTracker) {
        infoTracker.dispose();
      }
    }

    const matchedRow = await this.findUniqueInvoiceRow(
      page,
      portalSelectors.tableRow,
      input.invoiceId,
      input.invoiceNumber,
      uploadMonth,
      infoTracker?.responses
    );

    const payTriggerSelector = [
      'button[data-payment]',
      'a[data-payment]',
      'button[data-pay]',
      'a[data-pay]',
      'button[data-open-payment]',
      'a[data-open-payment]',
      'button:has-text("Adaugă dovada plății")',
      'button:has-text("Adauga dovada platii")',
      'a:has-text("Adaugă dovada plății")',
      'a:has-text("Adauga dovada platii")',
      'button:has-text("Adaugă dovada")',
      'button:has-text("Adauga dovada")',
      'button:has-text("Plătește")',
      'button:has-text("Adaugă plată")',
      'button:has-text("Achită")'
    ].join(', ');
    const payTriggers = matchedRow.locator(payTriggerSelector);
    const triggerCount = await payTriggers.count();
    if (triggerCount === 0) {
      let actionsDiag = '';
      try {
        const actionEls = matchedRow.locator('button, a');
        const actionCount = await actionEls.count().catch(() => 0);
        const parts: string[] = [];
        for (let i = 0; i < Math.min(actionCount, 10); i++) {
          const el = actionEls.nth(i);
          const desc =
            typeof el.evaluate === 'function'
              ? await el
                  .evaluate((node: unknown) => {
                    const domEl = node as {
                      tagName?: string;
                      textContent?: string;
                      attributes?: ArrayLike<{ name: string; value: string }>;
                    };
                    const attrs: string[] = [];
                    if (domEl.attributes) {
                      for (let j = 0; j < domEl.attributes.length; j++) {
                        const a = domEl.attributes[j]!;
                        if (a.name.startsWith('data-') || a.name === 'type' || a.name === 'href') {
                          attrs.push(`${a.name}="${a.value.slice(0, 40)}"`);
                        }
                      }
                    }
                    const text = (domEl.textContent ?? '').replace(/\s+/g, ' ').trim();
                    return `<${(domEl.tagName ?? '?').toLowerCase()}${attrs.length ? ' ' + attrs.join(' ') : ''}>${text}</>`;
                  })
                  .catch(() => '')
              : (await el.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
          if (desc) parts.push(desc);
        }
        actionsDiag = parts.join(' | ');
      } catch {
        // Ignore diagnostics failures
      }
      throw new PortalUploadError(
        'PAY_TRIGGER_MISSING',
        `Butonul de încărcare a dovezii nu este disponibil pe rândul facturii ${input.invoiceNumber}.`,
        `No pay trigger inside matched row for invoice_id=${input.invoiceId} invoice_number=${input.invoiceNumber}${actionsDiag ? ` actions=[${actionsDiag}]` : ''}`
      );
    }

    const payTrigger = payTriggers.first();
    if (typeof payTrigger.waitFor === 'function') {
      await payTrigger.waitFor({ state: 'visible', timeout: 10_000 });
    }
    if (typeof payTrigger.isEnabled === 'function' && !(await payTrigger.isEnabled())) {
      throw new PortalUploadError(
        'PAY_TRIGGER_MISSING',
        `Butonul de încărcare a dovezii este dezactivat pentru factura ${input.invoiceNumber}.`,
        `Pay trigger disabled for invoice_id=${input.invoiceId}`
      );
    }

    await payTrigger.click();

    const dialog = page.locator(portalSelectors.paymentDialogOpen);
    await dialog.waitFor({ state: 'visible', timeout: 15_000 });

    const contextLocator = dialog.locator(portalSelectors.paymentContext);
    if (typeof contextLocator.waitFor === 'function') {
      await contextLocator.waitFor({ state: 'visible', timeout: 10_000 });
    }
    const contextText = await this.waitForNonEmptyText(contextLocator, 5_000);
    if (!contextText.toLowerCase().includes(input.invoiceNumber.trim().toLowerCase())) {
      throw new PortalUploadError(
        'CONTEXT_MISMATCH',
        `Fereastra de încărcare nu corespunde facturii selectate (${input.invoiceNumber}). Operațiunea a fost oprită preventiv.`,
        `paymentContext="${contextText}" expected invoiceNumber="${input.invoiceNumber}"`
      );
    }

    const methodVal = (await dialog.locator(portalSelectors.paymentMethodInput).inputValue({ timeout: 5_000 })).trim();
    const consumptionVal = (await dialog.locator(portalSelectors.paymentConsumptionInput).inputValue({ timeout: 5_000 })).trim();
    const invoiceVal = (await dialog.locator(portalSelectors.paymentInvoiceInput).inputValue({ timeout: 5_000 })).trim();
    const monthVal = (await dialog.locator(portalSelectors.paymentMonthInput).inputValue({ timeout: 5_000 })).trim();

    if (
      methodVal !== '1' ||
      consumptionVal !== input.consumptionId ||
      invoiceVal !== input.invoiceId ||
      monthVal !== uploadMonth
    ) {
      throw new PortalUploadError(
        'HIDDEN_FIELD_MISMATCH',
        'Datele interne ale formularului de încărcare nu corespund facturii selectate. Operațiunea a fost oprită.',
        `expected={method:1,c:${input.consumptionId},i:${input.invoiceId},m:${uploadMonth}} got={method:${methodVal},c:${consumptionVal},i:${invoiceVal},m:${monthVal}}`
      );
    }

    const tokenLocator = dialog.locator(portalSelectors.paymentTokenInput);
    if ((await tokenLocator.count().catch(() => 0)) > 0) {
      const tokenVal = (await tokenLocator.inputValue()).trim();
      if (!tokenVal) {
        throw new PortalUploadError(
          'CSRF_TOKEN_MISSING',
          'Tokenul de securitate (_token) lipsește din formularul de încărcare al portalului.',
          'Empty input[name="_token"] inside payment dialog'
        );
      }
    }

    const fileInput = dialog.locator(portalSelectors.paymentFileInput);
    if (typeof fileInput.waitFor === 'function') {
      await fileInput.waitFor({ state: 'attached', timeout: 10_000 });
    }
    await fileInput.setInputFiles(input.proofFilePath);

    if (typeof fileInput.evaluate === 'function') {
      const attached = await fileInput.evaluate((el: unknown) => {
        const inputEl = el as { files?: { length: number; [index: number]: { name?: string; size?: number } } };
        const file = inputEl.files?.[0];
        return {
          count: inputEl.files?.length ?? 0,
          name: file?.name ?? '',
          size: file?.size ?? 0
        };
      });
      if (attached.count !== 1 || attached.size <= 0) {
        throw new PortalUploadError(
          'FILE_ATTACH_FAILED',
          'Fișierul dovezii PDF nu a putut fi atașat în formularul portalului.',
          `attached=${JSON.stringify(attached)}`
        );
      }
    }

    const submitButton = dialog.getByRole('button', { name: portalSelectors.paymentSubmitText });
    if (typeof submitButton.waitFor === 'function') {
      await submitButton.waitFor({ state: 'visible', timeout: 10_000 });
    }
    if (typeof submitButton.isEnabled === 'function' && !(await submitButton.isEnabled())) {
      throw new PortalUploadError(
        'UPLOAD_SUBMIT_FAILED',
        'Butonul „Salvează plata” este dezactivat după atașarea dovezii.',
        'Submit button disabled after setInputFiles'
      );
    }

    input.onProgress?.({
      portalAccountId: input.portalAccount.id,
      stage: 'uploading_proof',
      messageRo: 'Trimit dovada de plată către portalul Muntenia și aștept confirmarea serverului...'
    });

    await this.submitUploadAndWaitForCompletion(
      page,
      dialog,
      submitButton,
      portalSelectors.actionStatus
    );

    // Reload with a fresh /panel/dashboard/info tracker so we wait for real server data & DOM render
    input.onProgress?.({
      portalAccountId: input.portalAccount.id,
      stage: 'verifying_upload',
      messageRo: 'Verific confirmarea plății și atașamentului pe portal...'
    });

    const reloadTracker = attachInfoResponseTracker(page, input.invoiceId, input.invoiceNumber);
    let pageHtml = '';
    try {
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });
      await this.waitForDashboardTableReady(
        page,
        portalSelectors.tableRow,
        input.invoiceId,
        input.invoiceNumber,
        uploadMonth,
        reloadTracker,
        this.tableLoadTimeoutMs
      ).catch(() => undefined);
      pageHtml = await page.content().catch(() => '');
    } finally {
      reloadTracker.dispose();
    }

    // Bounded poll on authoritative /panel/dashboard/info verification in case server commits asynchronously
    const verifyDeadline = Date.now() + this.postUploadVerifyTimeoutMs;
    let verification = await verifyFn(input.consumptionId, input.invoiceId);
    let attempts = 1;
    while ((!verification.isPaid || !verification.documentsBlobId) && Date.now() < verifyDeadline) {
      await new Promise((resolve) => setTimeout(resolve, this.postUploadVerifyPollMs));
      verification = await verifyFn(input.consumptionId, input.invoiceId);
      attempts++;
    }

    const fileLinkPresent = verification.documentsBlobId
      ? pageHtml.includes(`/panel/file${verification.documentsBlobId}`)
      : /\/panel\/file\d+/.test(pageHtml);

    if (!verification.isPaid || !verification.documentsBlobId) {
      throw new PortalUploadError(
        'POST_UPLOAD_VERIFY_FAILED',
        'Încărcarea nu a putut fi confirmată automat pe portal (factura nu apare încă drept achitată cu dovadă atașată).',
        `isPaid=${verification.isPaid} blobId=${verification.documentsBlobId} fileLinkPresent=${fileLinkPresent} attempts=${attempts}`
      );
    }

    const siblingUpdatedIds: string[] = [];
    for (const siblingId of input.siblingConsumptionIds ?? []) {
      if (siblingId === input.consumptionId) continue;
      try {
        const siblingCheck = await verifyFn(siblingId, input.invoiceId);
        if (siblingCheck.isPaid && siblingCheck.documentsBlobId) {
          siblingUpdatedIds.push(siblingId);
        }
      } catch {
        // Non-fatal: primary location is already verified
      }
    }

    return {
      verified: true,
      portalBlobId: verification.documentsBlobId,
      verifiedAt: new Date().toISOString(),
      siblingUpdatedIds,
      dashboardDeltaMatched: fileLinkPresent
    };
  }

  private async waitForNonEmptyText(locator: Locator, timeoutMs: number): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const text = (await locator.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
      if (text) return text;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    return (await locator.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
  }

  /**
   * Waits until the Muntenia invoice table finishes its asynchronous `POST /panel/dashboard/info`
   * fetch and renders invoice rows in the DOM (never calling `rows.count()` immediately at `domcontentloaded`).
   */
  private async waitForDashboardTableReady(
    page: Page,
    tableRowSelector: string,
    invoiceId: string,
    invoiceNumber: string,
    uploadMonth: string,
    infoTracker: InfoResponseTracker | undefined,
    timeoutMs: number
  ): Promise<void> {
    const expectedNumber = invoiceNumber.trim();
    const deadline = Date.now() + timeoutMs;
    const canListen = typeof page.on === 'function' && typeof page.off === 'function';

    const checkRowsState = async (): Promise<{
      total: number;
      populated: number;
      hasTarget: boolean;
    }> => {
      const rows = page.locator(tableRowSelector);
      const total = await rows.count().catch(() => 0);
      let populated = 0;
      let hasTarget = false;
      for (let i = 0; i < total; i++) {
        const row = rows.nth(i);
        const numCell = row.locator('[data-key="invoice_number"] > div');
        const numCount = await numCell.count().catch(() => 0);
        if (numCount === 0) continue;
        populated++;
        const cellText = (await numCell.first().innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
        if (cellText === expectedNumber) {
          hasTarget = true;
        }
      }
      return { total, populated, hasTarget };
    };

    // Fast path for SSR or test mocks where rows are already rendered and no response listener exists
    if (!canListen) {
      const state = await checkRowsState();
      if (state.populated > 0) return;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        const next = await checkRowsState();
        if (next.populated > 0) return;
      }
      return;
    }

    while (Date.now() < deadline) {
      const state = await checkRowsState();
      if (state.hasTarget) {
        return;
      }

      const infoResponses = infoTracker?.responses ?? [];
      if (infoResponses.length > 0) {
        const latest = infoResponses[infoResponses.length - 1]!;
        if (latest.status === 401 || latest.status === 419 || (latest.status >= 300 && latest.status < 400)) {
          throw new PortalAuthError(
            'SESSION_EXPIRED',
            'Sesiunea portalului a expirat în timp ce se încărca tabelul facturilor.'
          );
        }
        if (latest.status >= 400) {
          throw new PortalUploadError(
            'ROW_NOT_FOUND',
            `Portalul a returnat o eroare la încărcarea facturilor (HTTP ${latest.status}).`,
            `POST /panel/dashboard/info status=${latest.status} month=${uploadMonth}`
          );
        }

        // Wait until the DOM reflects the fetched JSON before declaring missing
        const expectedCount = latest.parsedDataLength;
        const postDataMatchesMonth =
          !latest.postData ||
          latest.postData.includes(`month=${encodeURIComponent(uploadMonth)}`) ||
          latest.postData.includes(`month=${uploadMonth}`);

        if (expectedCount === 0 && postDataMatchesMonth) {
          // Server explicitly returned 0 invoices for this month — give JS a brief tick in case a second call is in flight
          await new Promise((resolve) => setTimeout(resolve, 250));
          if ((infoTracker?.responses.length ?? 0) === infoResponses.length) {
            return;
          }
          continue;
        }

        if (expectedCount !== null && state.populated >= expectedCount && !latest.containsInvoice && postDataMatchesMonth) {
          // Table finished rendering all rows returned for this month and target is genuinely absent
          return;
        }

        if (expectedCount !== null && state.populated >= expectedCount && latest.containsInvoice && !state.hasTarget) {
          // Rows count matches JSON, let loop re-check shortly (in case text/DOM updates asynchronously)
          await new Promise((resolve) => setTimeout(resolve, 150));
          continue;
        }
      }

      // Wait briefly for either the next `/panel/dashboard/info` response or a short DOM render tick
      const remaining = Math.max(100, deadline - Date.now());
      if (infoTracker && infoResponses.length === 0) {
        await infoTracker.waitForAny(Math.min(remaining, 1_000));
      } else {
        await new Promise((resolve) => setTimeout(resolve, Math.min(remaining, 200)));
      }
    }

    // Timeout reached without seeing the target row; let findUniqueInvoiceRow produce the exact error
    void invoiceId;
  }

  /**
   * Clicks the payment dialog submit button and waits for the REAL upload POST response
   * (or main-frame navigation / dialog close) instead of calling `waitForLoadState('domcontentloaded')`
   * on an already-loaded page.
   */
  private async submitUploadAndWaitForCompletion(
    page: Page,
    dialog: Locator,
    submitButton: Locator,
    actionStatusSelector: string
  ): Promise<void> {
    const canListen = typeof page.on === 'function' && typeof page.off === 'function';

    let uploadRespResult: {
      status: number;
      url: string;
      text: string;
    } | null = null;
    let uploadReqFailure: { url: string; errorText: string } | null = null;
    let mainFrameNavigated = false;
    const inFlightRequests = new Set<unknown>();
    let resolveEvent: (() => void) | null = null;
    const eventFired = new Promise<void>((resolve) => {
      resolveEvent = resolve;
    });

    interface MinimalPlaywrightRequest {
      method(): string;
      url(): string;
      failure?(): { errorText?: string } | null;
    }

    const isUploadPostRequest = (req: MinimalPlaywrightRequest): boolean => {
      if (req.method().toUpperCase() !== 'POST') return false;
      const url = req.url();
      if (!url.includes(this.baseHostname)) return false;
      // Ignore background table/detail fetches — capture the actual payment proof upload POST
      if (url.includes('/panel/dashboard/info')) return false;
      return true;
    };

    const onRequest = (req: MinimalPlaywrightRequest): void => {
      try {
        if (!isUploadPostRequest(req)) return;
        inFlightRequests.add(req);
      } catch {
        // Ignore listener errors
      }
    };

    const onRequestFailed = (req: MinimalPlaywrightRequest): void => {
      try {
        if (!isUploadPostRequest(req)) return;
        inFlightRequests.delete(req);
        const errorText = req.failure?.()?.errorText || 'network error';
        uploadReqFailure = { url: req.url(), errorText };
        resolveEvent?.();
      } catch {
        // Ignore listener errors
      }
    };

    const onResponse = (resp: MinimalPlaywrightResponse): void => {
      try {
        const req = resp.request();
        const url = resp.url();
        const method = req.method().toUpperCase();
        if (method !== 'POST' || !url.includes(this.baseHostname) || url.includes('/panel/dashboard/info')) {
          return;
        }
        inFlightRequests.delete(req);
        const status = resp.status();
        void resp
          .text()
          .catch(() => '')
          .then((text) => {
            uploadRespResult = { status, url, text };
            resolveEvent?.();
          });
      } catch {
        // Ignore listener errors
      }
    };

    const onFrameNavigated = (frame: unknown): void => {
      try {
        if (typeof page.mainFrame === 'function' && frame === page.mainFrame()) {
          mainFrameNavigated = true;
          resolveEvent?.();
        }
      } catch {
        // Ignore
      }
    };

    if (canListen) {
      page.on('request', onRequest as unknown as (data: unknown) => void);
      page.on('requestfailed', onRequestFailed as unknown as (data: unknown) => void);
      page.on('response', onResponse as unknown as (data: unknown) => void);
      page.on('framenavigated', onFrameNavigated as unknown as (data: unknown) => void);
    }

    try {
      const submitDeadline = Date.now() + this.uploadSubmitTimeoutMs;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
      let inFlightTimer: ReturnType<typeof setTimeout> | undefined;
      let settled = false;
      let dialogHidden = false;

      const raceCandidates: Array<Promise<'event' | 'hidden' | 'timeout'>> = [
        eventFired.then(() => 'event' as const)
      ];
      if (typeof dialog.waitFor === 'function') {
        const hiddenWait = dialog
          .waitFor({ state: 'hidden', timeout: this.uploadSubmitTimeoutMs })
          .then(() => {
            dialogHidden = true;
            return 'hidden' as const;
          });
        raceCandidates.push(
          hiddenWait.catch(
            () =>
              new Promise<'timeout'>((resolve) => {
                if (settled) return;
                // Let the primary timeoutPromise govern if dialog failed to hide and no POST/nav event fired
                const remaining = Math.max(10, submitDeadline - Date.now());
                fallbackTimer = setTimeout(() => resolve('timeout'), remaining);
                fallbackTimer.unref?.();
              })
          )
        );
      }
      const timeoutPromise = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), this.uploadSubmitTimeoutMs);
      });
      raceCandidates.push(timeoutPromise);

      await submitButton.click();

      try {
        const outcome = await Promise.race(raceCandidates);

        // Critical guard: if <dialog> closed optimistically while the multipart POST is still in flight,
        // wait for the actual response / requestfailed / main-frame navigation before reloading!
        if (
          outcome === 'hidden' &&
          !uploadRespResult &&
          !uploadReqFailure &&
          !mainFrameNavigated &&
          inFlightRequests.size > 0
        ) {
          const remaining = Math.max(10, submitDeadline - Date.now());
          const postOutcome = await Promise.race([
            eventFired.then(() => 'event' as const),
            new Promise<'timeout'>((resolve) => {
              inFlightTimer = setTimeout(() => resolve('timeout'), remaining);
            })
          ]);
          if (postOutcome === 'timeout' && !uploadRespResult && !uploadReqFailure && !mainFrameNavigated) {
            throw new PortalUploadError(
              'UPLOAD_SUBMIT_FAILED',
              'Portalul nu a confirmat primirea dovezii de plată în timpul alocat după închiderea ferestrei.',
              `In-flight upload POST timed out after ${this.uploadSubmitTimeoutMs}ms`
            );
          }
        }

        if (
          outcome === 'timeout' &&
          !uploadRespResult &&
          !uploadReqFailure &&
          !mainFrameNavigated &&
          !dialogHidden
        ) {
          throw new PortalUploadError(
            'UPLOAD_SUBMIT_FAILED',
            'Portalul nu a confirmat primirea dovezii de plată în timpul alocat.',
            `Upload submit timed out after ${this.uploadSubmitTimeoutMs}ms`
          );
        }
      } finally {
        settled = true;
        if (timer) clearTimeout(timer);
        if (fallbackTimer) clearTimeout(fallbackTimer);
        if (inFlightTimer) clearTimeout(inFlightTimer);
      }

      if (uploadReqFailure && !uploadRespResult) {
        const fail = uploadReqFailure as { url: string; errorText: string };
        throw new PortalUploadError(
          'UPLOAD_SUBMIT_FAILED',
          'Trimiterea dovezii de plată către portal a eșuat la nivel de rețea.',
          `POST ${fail.url} failed: ${fail.errorText}`
        );
      }

      // If we got an explicit POST response, wait for it to finish and validate status/body
      if (uploadRespResult) {
        const resp = uploadRespResult as { status: number; url: string; text: string };
        if (resp.status === 401 || resp.status === 419) {
          throw new PortalAuthError(
            'SESSION_EXPIRED',
            'Sesiunea portalului a expirat la trimiterea dovezii de plată.'
          );
        }
        if (resp.status >= 400) {
          throw new PortalUploadError(
            'UPLOAD_SUBMIT_FAILED',
            `Portalul a respins încărcarea dovezii (HTTP ${resp.status}).`,
            `POST ${resp.url} status=${resp.status} body=${resp.text.slice(0, 300)}`
          );
        }
        if (resp.text.trim().startsWith('{')) {
          try {
            const json = JSON.parse(resp.text) as {
              success?: boolean;
              ok?: boolean;
              error?: string;
              message?: string;
            };
            if (json.success === false || json.ok === false || (json.error && String(json.error).trim())) {
              throw new PortalUploadError(
                'UPLOAD_SUBMIT_FAILED',
                json.message || json.error || 'Portalul a raportat o eroare la salvarea plății.',
                `POST ${resp.url} json=${resp.text.slice(0, 300)}`
              );
            }
          } catch (err) {
            if (err instanceof PortalUploadError) throw err;
          }
        }
      }

      // Wait briefly for navigation (if any) or dialog close / status update after AJAX response
      if (mainFrameNavigated && typeof page.waitForLoadState === 'function') {
        await page.waitForLoadState('domcontentloaded', { timeout: 15_000 }).catch(() => undefined);
      } else if (!dialogHidden && typeof dialog.waitFor === 'function') {
        await dialog.waitFor({ state: 'hidden', timeout: 5_000 }).catch(() => undefined);
      }

      // Inspect any visible error status emitted by the portal before reloading
      const statusLocator = page.locator(`${actionStatusSelector}, .alert-danger, [role="alert"]`);
      const statusCount = await statusLocator.count().catch(() => 0);
      for (let i = 0; i < statusCount; i++) {
        const el = statusLocator.nth(i);
        const visible = await el.isVisible().catch(() => false);
        if (!visible) continue;
        const text = (await el.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
        if (
          text &&
          /(eroare|error|invalid|eșuat|nu a putut|respins|failed|prea mare|exceed)/i.test(text)
        ) {
          throw new PortalUploadError(
            'UPLOAD_SUBMIT_FAILED',
            `Portalul a raportat o eroare la încărcare: ${text}`,
            `status_text="${text}"`
          );
        }
      }
    } finally {
      if (canListen) {
        page.off('request', onRequest as unknown as (data: unknown) => void);
        page.off('requestfailed', onRequestFailed as unknown as (data: unknown) => void);
        page.off('response', onResponse as unknown as (data: unknown) => void);
        page.off('framenavigated', onFrameNavigated as unknown as (data: unknown) => void);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Legacy session-based path (preserved for unit-test createHttpClient injection)
  // ---------------------------------------------------------------------------

  private async syncAllWithLegacySession(
    portalAccount: PortalAccount,
    password: string,
    onProgress?: (event: SyncProgressEvent) => void
  ): Promise<RawPortalSyncResult> {
    const profile = resolvePortalProfileName(portalAccount.id);
    const session = await this.supervisor.launchProfile(profile, {
      customBrowserPath: this.customBrowserPath
    });
    const http = (this.legacyCreateHttpClient ?? createPlaywrightHttpClient)(session);

    try {
      await this.ensureAuthenticated(session, portalAccount, password, onProgress);

      onProgress?.({
        portalAccountId: portalAccount.id,
        stage: 'dashboard',
        messageRo: 'Citesc lista locațiilor și soldurile de pe portal...'
      });

      const dashboardResp = await this.withSingleReauthRetry(
        session,
        portalAccount,
        password,
        onProgress,
        () => http.get(`${this.baseUrl}/panel/dashboard`)
      );
      const dashboard = parseDashboardHtml(dashboardResp.text);

      if (dashboard.locations.length === 0) {
        return {
          portalAccountId: portalAccount.id,
          anafSyncAt: dashboard.anafSyncAt || new Date().toISOString(),
          dashboardTotalBani: dashboard.dashboardTotalBani,
          locations: [],
          invoices: []
        };
      }

      const firstLoc = dashboard.locations[0]!;
      const firstPageResp = await this.withSingleReauthRetry(
        session,
        portalAccount,
        password,
        onProgress,
        () => http.get(`${this.baseUrl}/panel/dashboard/consumption${firstLoc.consumptionId}`)
      );
      let currentCsrf = parseConsumptionPageHtml(firstPageResp.text, firstLoc.consumptionId).csrfToken;

      const syncedLocations: RawPortalSyncResult['locations'] = [];
      const allInvoices: InvoiceRecord[] = [];

      for (let i = 0; i < dashboard.locations.length; i++) {
        const loc = dashboard.locations[i]!;
        onProgress?.({
          portalAccountId: portalAccount.id,
          stage: 'locations',
          messageRo: `Verific locația ${loc.name} (${i + 1}/${dashboard.locations.length})...`,
          current: i + 1,
          total: dashboard.locations.length
        });

        const locPageResp =
          i === 0
            ? firstPageResp
            : await this.withSingleReauthRetry(session, portalAccount, password, onProgress, () =>
                http.get(`${this.baseUrl}/panel/dashboard/consumption${loc.consumptionId}`)
              );
        const meta = parseConsumptionPageHtml(locPageResp.text, loc.consumptionId);
        currentCsrf = meta.csrfToken || currentCsrf;

        const infoResp = await this.withSingleReauthRetry(
          session,
          portalAccount,
          password,
          onProgress,
          async () =>
            http.postForm(`${this.baseUrl}/panel/dashboard/info`, {
              _token: currentCsrf,
              id: loc.consumptionId,
              month: '',
              search: ''
            }),
          async () => {
            const refreshed = await http.get(`${this.baseUrl}/panel/dashboard/consumption${loc.consumptionId}`);
            currentCsrf = parseConsumptionPageHtml(refreshed.text, loc.consumptionId).csrfToken;
          }
        );

        const parsedInfo = parseDashboardInfoRawJson(infoResp.text, {
          portalAccountId: portalAccount.id,
          consumptionId: loc.consumptionId,
          locationName: meta.name || loc.name,
          locationIban: meta.iban,
          payEnabled: meta.payEnabled,
          dashboardBalanceBani: BigInt(loc.dashboardBalanceBani)
        });

        syncedLocations.push({
          consumptionId: loc.consumptionId,
          name: meta.name || loc.name,
          iban: meta.iban,
          payEnabled: meta.payEnabled,
          payOpEnabled: meta.payOpEnabled,
          dashboardBalanceBani: loc.dashboardBalanceBani,
          computedBalanceBani: baniToString(parsedInfo.computedBalanceBani),
          balanceReconciled: parsedInfo.balanceReconciled,
          recordsTotal: parsedInfo.recordsTotal,
          fetchedCount: parsedInfo.fetchedCount,
          truncated: parsedInfo.truncated
        });

        allInvoices.push(...parsedInfo.rows);
      }

      annotateSharedSiblings(allInvoices);

      onProgress?.({
        portalAccountId: portalAccount.id,
        stage: 'done',
        messageRo: `Sincronizare finalizată: ${allInvoices.length} facturi din ${syncedLocations.length} locații.`
      });

      return {
        portalAccountId: portalAccount.id,
        anafSyncAt: dashboard.anafSyncAt || new Date().toISOString(),
        dashboardTotalBani: dashboard.dashboardTotalBani,
        locations: syncedLocations,
        invoices: allInvoices
      };
    } finally {
      await this.supervisor.closeProfile(profile).catch(() => undefined);
    }
  }

  /**
   * Matches strictly 1 table row by `invoice_id` AND `[data-key="invoice_number"] > div`.
   * Throws hard error on 0 or >1 matches — NEVER uses `.first()`.
   */
  private async findUniqueInvoiceRow(
    page: Page,
    tableRowSelector: string,
    invoiceId: string,
    invoiceNumber: string,
    uploadMonth?: string,
    infoResponses?: CapturedInfoResponse[]
  ): Promise<Locator> {
    const rows = page.locator(tableRowSelector);
    const total = await rows.count();
    const matches: Locator[] = [];
    const expectedNumber = invoiceNumber.trim();

    for (let i = 0; i < total; i++) {
      const row = rows.nth(i);
      const numCell = row.locator('[data-key="invoice_number"] > div');
      const numCount = await numCell.count();
      if (numCount === 0) continue;

      const cellText = (await numCell.first().innerText()).replace(/\s+/g, ' ').trim();
      if (cellText !== expectedNumber) continue;

      let rowInvoiceId = await row.getAttribute('data-invoice-id').catch(() => null);
      if (!rowInvoiceId) {
        const childIdLocator = row.locator('[data-invoice-id]');
        if ((await childIdLocator.count().catch(() => 0)) > 0) {
          rowInvoiceId = await childIdLocator.first().getAttribute('data-invoice-id', { timeout: 2_000 }).catch(() => null);
        }
      }

      if (rowInvoiceId && rowInvoiceId.trim() !== invoiceId.trim()) {
        continue;
      }

      matches.push(row);
    }

    if (matches.length === 0) {
      const lastInfo = infoResponses && infoResponses.length > 0 ? infoResponses[infoResponses.length - 1] : undefined;
      const technical = `month=${uploadMonth ?? '?'} domRowCount=${total} infoCount=${infoResponses?.length ?? 0} recordsTotal=${lastInfo?.recordsTotal ?? '?'} fetched=${lastInfo?.parsedDataLength ?? '?'} containsInvoice=${lastInfo?.containsInvoice ?? '?'} postData=${(lastInfo?.postData ?? '').slice(0, 120)}`;
      throw new PortalUploadError(
        'ROW_NOT_FOUND',
        `Factura ${invoiceNumber} nu a fost găsită pe pagina lunii de emitere din portal.`,
        technical
      );
    }

    if (matches.length > 1) {
      throw new PortalUploadError(
        'AMBIGUOUS_ROW',
        `Au fost găsite ${matches.length} rânduri identice pentru factura ${invoiceNumber}. Încărcarea a fost oprită pentru siguranță.`,
        `matches=${matches.length} month=${uploadMonth ?? '?'} invoice_id=${invoiceId}`
      );
    }

    return matches[0]!;
  }

  private async verifyWithHttp(
    http: PortalHttpClient,
    session: ManagedBrowserSession,
    portalAccount: PortalAccount,
    password: string,
    consumptionId: string,
    invoiceId: string,
    month: string
  ): Promise<{
    isPaid: boolean;
    documentsBlobId: string | null;
    found: boolean;
    remainingBani?: string;
    destinationIban?: string;
    currencyId?: string;
    paymentStatus?: number;
  }> {
    const locResp = await this.withSingleReauthRetry(session, portalAccount, password, undefined, () =>
      http.get(`${this.baseUrl}/panel/dashboard/consumption${consumptionId}${month ? `?month=${month}` : ''}`)
    );
    const locMeta = parseConsumptionPageHtml(locResp.text, consumptionId);
    let csrfToken = locMeta.csrfToken;

    const infoResp = await this.withSingleReauthRetry(
      session,
      portalAccount,
      password,
      undefined,
      () =>
        http.postForm(`${this.baseUrl}/panel/dashboard/info`, {
          _token: csrfToken,
          id: consumptionId,
          month: '',
          search: ''
        }),
      async () => {
        const refreshed = await http.get(`${this.baseUrl}/panel/dashboard/consumption${consumptionId}`);
        csrfToken = parseConsumptionPageHtml(refreshed.text, consumptionId).csrfToken;
      }
    );

    return extractVerificationFromInfoJson(infoResp.text, invoiceId, locMeta.iban);
  }

  private async withSingleReauthRetry(
    session: ManagedBrowserSession,
    portalAccount: PortalAccount,
    password: string,
    onProgress: ((event: SyncProgressEvent) => void) | undefined,
    action: () => Promise<PortalHttpResponse>,
    onAfterReauth?: () => Promise<void>
  ): Promise<PortalHttpResponse> {
    const first = await action();
    if (!isAuthExpiredResponse(first)) {
      return first;
    }

    await this.performLogin(session, portalAccount, password, onProgress);
    if (onAfterReauth) {
      await onAfterReauth();
    }

    const second = await action();
    if (isAuthExpiredResponse(second)) {
      throw new PortalAuthError(
        'SESSION_EXPIRED',
        'Sesiunea portalului Muntenia a expirat din nou după reautentificare. Încearcă mai târziu.'
      );
    }
    return second;
  }

  private async ensureAuthenticated(
    session: ManagedBrowserSession,
    portalAccount: PortalAccount,
    password: string,
    onProgress?: (event: SyncProgressEvent) => void
  ): Promise<void> {
    const page = session.page;
    await page.goto(`${this.baseUrl}/panel/dashboard`, { waitUntil: 'domcontentloaded' });
    if (await this.isPageAuthenticated(page)) {
      return;
    }
    await this.performLogin(session, portalAccount, password, onProgress);
  }

  private async isPageAuthenticated(page: Page): Promise<boolean> {
    const portal = this.manifestService.getManifest().portal;
    if (typeof page.isClosed === 'function' && page.isClosed()) return false;
    const url = page.url();
    if (!url.includes('/panel/')) return false;

    const emailVisible = await page.locator(portal.loginEmailInput).isVisible().catch(() => false);
    if (emailVisible) return false;

    const logoutCount = await page.locator(portal.logoutIndicator).count().catch(() => 0);
    if (logoutCount > 0) return true;

    try {
      const html = await page.content();
      return html.includes('logout') && !html.includes('name="password"');
    } catch (err) {
      if (isRecoverableNavigationError(err)) {
        return false;
      }
      throw err;
    }
  }

  private async performLogin(
    session: ManagedBrowserSession,
    portalAccount: PortalAccount,
    password: string,
    onProgress?: (event: SyncProgressEvent) => void
  ): Promise<void> {
    const portal = this.manifestService.getManifest().portal;
    const page = session.page;

    onProgress?.({
      portalAccountId: portalAccount.id,
      stage: 'auth',
      messageRo: 'Mă autentific în portalul Muntenia...'
    });

    await page.bringToFront().catch(() => undefined);
    await page.goto(`${this.baseUrl}/`, { waitUntil: 'domcontentloaded' });
    await page.locator(portal.loginEmailInput).fill(portalAccount.email);
    await page.locator(portal.loginPasswordInput).fill(password);

    const codeInput = page.locator(portal.login2faInput);
    if ((await codeInput.count().catch(() => 0)) > 0) {
      await codeInput.fill('').catch(() => undefined);
    }

    const remember = page.locator(portal.loginRememberCheckbox);
    if ((await remember.count()) > 0 && !(await remember.isChecked().catch(() => false))) {
      await remember.check().catch(() => undefined);
    }

    const hasTurnstile =
      (await page.locator(portal.turnstileContainer).count().catch(() => 0)) > 0 ||
      (await page.locator(portal.turnstileIframe).count().catch(() => 0)) > 0;

    if (hasTurnstile) {
      await this.waitForTurnstile(page, portalAccount.id, onProgress);
    }

    if (await this.isPageAuthenticated(page)) {
      return;
    }

    await Promise.all([
      page
        .waitForURL((u) => u.pathname.includes('/panel/'), { timeout: 30_000 })
        .catch(() => undefined),
      page.locator(portal.loginSubmitButton).click()
    ]);

    let ok = await this.waitForAuthenticatedOrError(page, 10_000);
    if (ok) {
      return;
    }

    const alertText = await this.readLoginErrorText(page);
    const explicitlyNeeds2fa = /(2fa|two[\s-]?factor|cod(?:ul)?\s+de\s+verificare|cod(?:ul)?\s+din\s+aplica|autentificare\s+în\s+2|authenticator|otp)/i.test(
      alertText
    );

    if (explicitlyNeeds2fa && (await codeInput.isVisible().catch(() => false))) {
      onProgress?.({
        portalAccountId: portalAccount.id,
        stage: 'two_factor_wait',
        messageRo: 'Portalul solicită codul de verificare în 2 pași.'
      });
      if (!this.prompt2fa) {
        throw new PortalAuthError(
          'TWO_FACTOR_REQUIRED',
          'Portalul solicită un cod de autentificare în 2 pași. Introdu-l direct în fereastra deschisă.'
        );
      }
      const code = await this.prompt2fa(portalAccount);
      if (!code || !code.trim()) {
        throw new PortalAuthError('TWO_FACTOR_REQUIRED', 'Codul de autentificare în 2 pași nu a fost introdus.');
      }
      await codeInput.fill(code.trim());
      if (hasTurnstile) {
        await this.waitForTurnstile(page, portalAccount.id, onProgress);
      }
      await Promise.all([
        page
          .waitForURL((u) => u.pathname.includes('/panel/'), { timeout: 30_000 })
          .catch(() => undefined),
        page.locator(portal.loginSubmitButton).click()
      ]);
      ok = await this.waitForAuthenticatedOrError(page, 10_000);
    }

    if (!ok) {
      throw new PortalAuthError(
        'AUTH_FAILED',
        'Autentificarea pe portalul Muntenia a eșuat. Verifică adresa de email și parola.'
      );
    }
  }

  private async readLoginErrorText(page: Page): Promise<string> {
    const alertLoc = page.locator('.alert-danger, .invalid-feedback, [role="alert"]');
    const count = await alertLoc.count().catch(() => 0);
    const parts: string[] = [];
    for (let i = 0; i < count; i++) {
      const el = alertLoc.nth(i);
      const visible = await el.isVisible().catch(() => false);
      if (!visible) continue;
      const text = (await el.innerText().catch(() => '')).trim();
      if (text) parts.push(text);
    }
    return parts.join(' ');
  }

  private async waitForAuthenticatedOrError(page: Page, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        if (await this.isPageAuthenticated(page)) {
          return true;
        }
        const errText = await this.readLoginErrorText(page);
        if (errText) {
          return false;
        }
      } catch (err) {
        if (!isTransientNavigationError(err)) {
          return false;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    return this.isPageAuthenticated(page).catch(() => false);
  }

  private async waitForTurnstile(
    page: Page,
    portalAccountId: string,
    onProgress?: (event: SyncProgressEvent) => void
  ): Promise<void> {
    const portal = this.manifestService.getManifest().portal;
    const deadline = Date.now() + this.turnstileTimeoutMs;
    let notified = false;

    while (Date.now() < deadline) {
      if (page.url().includes('/panel/')) return;
      const tokenInput = page.locator(portal.turnstileTokenInput);
      const hasTokenInput =
        typeof tokenInput.count === 'function'
          ? (await tokenInput.count().catch(() => 0)) > 0
          : true;
      const token = hasTokenInput
        ? await tokenInput.first().inputValue({ timeout: 1_000 }).catch(() => '')
        : '';
      if (token.trim().length > 20) {
        return;
      }
      if (!notified) {
        notified = true;
        onProgress?.({
          portalAccountId,
          stage: 'turnstile_wait',
          messageRo: 'Confirmă verificarea de securitate afișată în fereastra browserului...'
        });
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }

    throw new PortalAuthError(
      'TURNSTILE_TIMEOUT',
      'Verificarea de securitate nu a fost finalizată în 2 minute. Încearcă din nou.'
    );
  }
}
