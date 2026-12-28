/**
 * Pure HTML, JSON, cookie, month, CSRF, and verification parsers extracted from
 * `muntenia-eutilitati.ts` (Phase 2 gradual modularization — zero behavioral changes).
 */

import { isValidIban, normalizeIban } from '../../../shared/iban';
import {
  baniToString,
  extractDashboardRowAmounts,
  parseDashboardAmountToBani
} from '../../../shared/money';
import type { InvoiceLineItem, InvoiceRecord } from '../../../shared/types';
import { classifyAndReconcileInvoices } from '../../core/invoice-sync';

export const MUNTENIA_PORTAL_BASE_URL = 'https://muntenia.e-utilitati.ro';
export const MUNTENIA_ALLOWED_COOKIE_HOSTS = new Set([
  'muntenia.e-utilitati.ro',
  '.muntenia.e-utilitati.ro'
]);
export const MAX_PORTAL_UPLOAD_BYTES = 4_194_304; // 4 MB
export const DEFAULT_TURNSTILE_TIMEOUT_MS = 120_000;
export const DEFAULT_CLEAN_LOGIN_SILENT_WAIT_MS = 2_000;
export const DEFAULT_CLEAN_LOGIN_POLL_INTERVAL_MS = 500;
export const DEFAULT_CLEAN_LOGIN_TIMEOUT_MS = 180_000;
export const DEFAULT_HTTP_TIMEOUT_MS = 30_000;
export const DEFAULT_TABLE_LOAD_TIMEOUT_MS = 20_000;
export const DEFAULT_UPLOAD_SUBMIT_TIMEOUT_MS = 30_000;
export const DEFAULT_POST_UPLOAD_VERIFY_TIMEOUT_MS = 15_000;
export const DEFAULT_POST_UPLOAD_VERIFY_POLL_MS = 1_000;
export const DEFAULT_AUTH_RECONNECT_TIMEOUT_MS = 15_000;

// Optional external solver integration (2Captcha-compatible API).
// When TURNSTILE_SOLVER_API_KEY is set, verification tokens are obtained
// automatically; otherwise the user completes the check interactively.
export const TURNSTILE_SOLVER_API_KEY = process.env.TURNSTILE_SOLVER_API_KEY ?? '';
export const TURNSTILE_SOLVER_ENDPOINT =
  process.env.TURNSTILE_SOLVER_ENDPOINT ?? 'https://2captcha.com';
export const TURNSTILE_SOLVER_POLL_INTERVAL_MS = 5_000;
export const TURNSTILE_SOLVER_MAX_WAIT_MS = 120_000;
export const CHROME_LIKE_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36';

export interface PortalCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
}

export interface PortalCookieStore {
  load(accountId: string): PortalCookie[] | null;
  save(accountId: string, cookies: PortalCookie[]): void;
  clear(accountId: string): void;
}

export class PortalAuthError extends Error {
  readonly code: 'AUTH_FAILED' | 'TURNSTILE_TIMEOUT' | 'TWO_FACTOR_REQUIRED' | 'SESSION_EXPIRED';
  readonly messageRo: string;

  constructor(
    code: 'AUTH_FAILED' | 'TURNSTILE_TIMEOUT' | 'TWO_FACTOR_REQUIRED' | 'SESSION_EXPIRED',
    messageRo: string
  ) {
    super(messageRo);
    this.name = 'PortalAuthError';
    this.code = code;
    this.messageRo = messageRo;
  }
}

export class PortalUploadError extends Error {
  readonly code:
    | 'FILE_TOO_LARGE'
    | 'INVALID_ISSUE_DATE'
    | 'ROW_NOT_FOUND'
    | 'AMBIGUOUS_ROW'
    | 'PAY_TRIGGER_MISSING'
    | 'CONTEXT_MISMATCH'
    | 'HIDDEN_FIELD_MISMATCH'
    | 'CSRF_TOKEN_MISSING'
    | 'FILE_ATTACH_FAILED'
    | 'UPLOAD_SUBMIT_FAILED'
    | 'POST_UPLOAD_VERIFY_FAILED';
  readonly messageRo: string;
  readonly technical?: string;

  constructor(
    code: PortalUploadError['code'],
    messageRo: string,
    technical?: string
  ) {
    super(messageRo);
    this.name = 'PortalUploadError';
    this.code = code;
    this.messageRo = messageRo;
    this.technical = technical;
  }
}

export interface PortalHttpResponse {
  status: number;
  url: string;
  text: string;
}

export interface PortalHttpClient {
  get(url: string): Promise<PortalHttpResponse>;
  postForm(url: string, fields: Record<string, string>, headers?: Record<string, string>): Promise<PortalHttpResponse>;
}

export interface ParsedDashboardData {
  accountName: string;
  anafSyncAt: string;
  dashboardTotalBani: string;
  locations: Array<{
    consumptionId: string;
    name: string;
    dashboardBalanceBani: string;
  }>;
}

export interface ParsedConsumptionMeta {
  consumptionId: string;
  csrfToken: string;
  name: string;
  iban: string;
  payEnabled: boolean;
  payOpEnabled: boolean;
}

export interface RawPortalInvoiceRow {
  provider_name?: string | null;
  cif?: string | null;
  invoice_number?: string | null;
  invoice_id?: string | number | null;
  referinta_conferinta?: string | null;
  issue_date?: string | null;
  due_date?: string | null;
  currencyID?: string | null;
  paid?: number | string | boolean | null;
  payment_status?: number | string | null;
  op_number?: string | null;
  op_date?: string | null;
  documentsBlob_id?: string | number | null;
  has_attachment?: number | string | boolean | null;
}

export interface ParsedDashboardInfoResult {
  rows: InvoiceRecord[];
  recordsTotal: number;
  fetchedCount: number;
  truncated: boolean;
  computedBalanceBani: bigint;
  balanceReconciled: boolean;
}

export function isAllowedMunteniaCookieDomain(domain: string): boolean {
  const normalized = domain.trim().toLowerCase();
  return MUNTENIA_ALLOWED_COOKIE_HOSTS.has(normalized);
}

export function filterMunteniaCookies(cookies: readonly PortalCookie[]): PortalCookie[] {
  return cookies.filter((c) => Boolean(c.name) && isAllowedMunteniaCookieDomain(c.domain));
}

export function buildCookieHeader(cookies: readonly PortalCookie[], nowMs = Date.now()): string {
  const nowSec = nowMs / 1000;
  return filterMunteniaCookies(cookies)
    .filter((c) => c.expires === undefined || c.expires <= 0 || c.expires > nowSec)
    .map((c) => `${c.name}=${c.value}`)
    .join('; ');
}

function parseSingleSetCookie(headerLine: string, fallbackDomain: string): PortalCookie | null {
  const parts = headerLine.split(';').map((p) => p.trim());
  const first = parts[0];
  if (!first) return null;
  const eqIdx = first.indexOf('=');
  if (eqIdx <= 0) return null;

  const name = first.slice(0, eqIdx).trim();
  const value = first.slice(eqIdx + 1).trim();
  if (!name) return null;

  const cookie: PortalCookie = {
    name,
    value,
    domain: fallbackDomain,
    path: '/'
  };

  for (let i = 1; i < parts.length; i++) {
    const attr = parts[i]!;
    const idx = attr.indexOf('=');
    const k = (idx === -1 ? attr : attr.slice(0, idx)).trim().toLowerCase();
    const v = idx === -1 ? '' : attr.slice(idx + 1).trim();

    if (k === 'domain' && v) {
      cookie.domain = v.toLowerCase();
    } else if (k === 'path' && v) {
      cookie.path = v;
    } else if (k === 'max-age' && v) {
      const secs = Number.parseInt(v, 10);
      if (Number.isFinite(secs)) {
        cookie.expires = secs <= 0 ? 1 : Math.floor(Date.now() / 1000) + secs;
      }
    } else if (k === 'expires' && v) {
      const parsed = Date.parse(v);
      if (Number.isFinite(parsed)) {
        cookie.expires = Math.floor(parsed / 1000);
      }
    } else if (k === 'httponly') {
      cookie.httpOnly = true;
    } else if (k === 'secure') {
      cookie.secure = true;
    } else if (k === 'samesite' && v) {
      const s = v.toLowerCase();
      if (s === 'strict') cookie.sameSite = 'Strict';
      else if (s === 'lax') cookie.sameSite = 'Lax';
      else if (s === 'none') cookie.sameSite = 'None';
    }
  }

  return cookie;
}

export function mergeSetCookieHeaders(
  existing: PortalCookie[],
  setCookieHeaders: readonly string[],
  fallbackDomain = 'muntenia.e-utilitati.ro'
): PortalCookie[] {
  const map = new Map<string, PortalCookie>();
  for (const c of filterMunteniaCookies(existing)) {
    map.set(c.name, { ...c });
  }

  const nowSec = Date.now() / 1000;
  for (const raw of setCookieHeaders) {
    const parsed = parseSingleSetCookie(raw, fallbackDomain);
    if (!parsed || !isAllowedMunteniaCookieDomain(parsed.domain)) continue;
    if (parsed.expires !== undefined && parsed.expires > 0 && parsed.expires <= nowSec) {
      map.delete(parsed.name);
    } else {
      map.set(parsed.name, parsed);
    }
  }

  return Array.from(map.values());
}

/**
 * Strictly derives the `?month=YYYY-MM` route from `issue_date` (NEVER current month or `due_date`).
 */
export function deriveUploadMonth(issueDate: string): string {
  const trimmed = issueDate.trim();
  const match = /^(\d{4}-\d{2})-\d{2}$/.exec(trimmed);
  if (!match || !match[1]) {
    throw new PortalUploadError(
      'INVALID_ISSUE_DATE',
      `Data emiterii facturii („${issueDate}”) nu are format valid AAAA-LL-ZZ.`,
      `Invalid issue_date: ${issueDate}`
    );
  }
  return match[1];
}

/**
 * Pure parser for `POST /panel/dashboard/info` RAW JSON response text.
 * Uses `extractDashboardRowAmounts` so `suma` and `paid_amount` NEVER pass through IEEE-754 float coercion.
 */
export function parseDashboardInfoRawJson(
  rawJson: string,
  context: {
    portalAccountId: string;
    consumptionId: string;
    locationName: string;
    locationIban: string;
    payEnabled: boolean;
    dashboardBalanceBani: bigint;
    nowIso?: string;
  }
): ParsedDashboardInfoResult {
  const nowIso = context.nowIso ?? new Date().toISOString();
  const parsed = JSON.parse(rawJson) as {
    recordsTotal?: number | string;
    data?: RawPortalInvoiceRow[];
  };

  const dataArray = Array.isArray(parsed.data) ? parsed.data : [];
  const exactAmounts = extractDashboardRowAmounts(rawJson);
  if (exactAmounts.length !== dataArray.length) {
    throw new Error(
      `Nepotrivire lungime la parsarea exactă JSON (${exactAmounts.length} vs ${dataArray.length}).`
    );
  }

  const rawRecordsTotal = parsed.recordsTotal;
  const recordsTotal =
    rawRecordsTotal !== undefined && rawRecordsTotal !== null && rawRecordsTotal !== ''
      ? Number.parseInt(String(rawRecordsTotal), 10)
      : dataArray.length;
  const fetchedCount = dataArray.length;
  const destinationIban = normalizeIban(context.locationIban);

  // Single source of truth: delegate ALL classification, offsetting-pair, dummy-ref,
  // and currency rules directly to `classifyAndReconcileInvoices`!
  const classified = classifyAndReconcileInvoices(
    context.portalAccountId,
    [
      {
        consumptionId: context.consumptionId,
        locationName: context.locationName,
        destinationIban,
        payEnabled: context.payEnabled,
        rule: 'BANK_TRANSFER',
        dashboardBalanceTextOrBani: baniToString(context.dashboardBalanceBani),
        isAlreadyBani: true,
        recordsTotal: Number.isFinite(recordsTotal) ? recordsTotal : dataArray.length,
        rows: dataArray,
        rawAmounts: exactAmounts
      }
    ],
    nowIso
  );

  const summary = classified.locationSummaries[0]!;
  const truncated = summary.truncated;
  const computedUnpaidSum = BigInt(summary.computedBalanceBani);
  const balanceReconciled =
    computedUnpaidSum === context.dashboardBalanceBani ||
    -computedUnpaidSum === context.dashboardBalanceBani;

  return {
    rows: classified.invoices,
    recordsTotal,
    fetchedCount,
    truncated,
    computedBalanceBani: computedUnpaidSum,
    balanceReconciled
  };
}

/**
 * Annotates cross-location shared `invoice_id` OR `invoice_number` siblings (empirical anomaly #3).
 */
export function annotateSharedSiblings(invoices: InvoiceRecord[]): void {
  const byInvoiceId = new Map<string, Set<string>>();
  const byInvoiceNumber = new Map<string, Set<string>>();

  for (const inv of invoices) {
    if (inv.invoiceId) {
      const set = byInvoiceId.get(inv.invoiceId) ?? new Set<string>();
      set.add(inv.consumptionId);
      byInvoiceId.set(inv.invoiceId, set);
    }
    const cleanNumber = inv.invoiceNumber.trim().toLowerCase();
    if (cleanNumber) {
      const set = byInvoiceNumber.get(cleanNumber) ?? new Set<string>();
      set.add(inv.consumptionId);
      byInvoiceNumber.set(cleanNumber, set);
    }
  }

  for (const inv of invoices) {
    const siblings = new Set<string>();
    const byId = byInvoiceId.get(inv.invoiceId);
    if (byId && byId.size > 1) {
      for (const id of byId) {
        if (id !== inv.consumptionId) siblings.add(id);
      }
    }
    const cleanNumber = inv.invoiceNumber.trim().toLowerCase();
    const byNum = cleanNumber ? byInvoiceNumber.get(cleanNumber) : undefined;
    if (byNum && byNum.size > 1) {
      for (const id of byNum) {
        if (id !== inv.consumptionId) siblings.add(id);
      }
    }
    inv.sharedSiblingLocations = Array.from(siblings).sort();
  }
}

export function isAuthExpiredResponse(resp: PortalHttpResponse): boolean {
  if (resp.status === 419 || resp.status === 401) return true;
  if (resp.status >= 300 && resp.status < 400) return true;
  if (/\/login\/?$/i.test(resp.url) || /^https?:\/\/[^/]+\/?$/i.test(resp.url)) {
    return true;
  }
  if (resp.text.includes('name="password"') && !resp.text.includes('logout')) {
    return true;
  }
  return false;
}

export function isAuthenticatedHtml(url: string, html: string): boolean {
  return url.includes('/panel/') && html.includes('logout') && !html.includes('name="password"');
}

export function isPortalPanelUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (
      isAllowedMunteniaCookieDomain(parsed.hostname) &&
      parsed.pathname.includes('/panel/')
    );
  } catch {
    return false;
  }
}

export function hasSessionCookie(cookies: readonly PortalCookie[]): boolean {
  return filterMunteniaCookies(cookies).some(
    (c) => c.name === 'stejarultech_session' && c.value.trim().length > 0
  );
}

export function isTransientNavigationError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /(execution context was destroyed|cannot find context|frame was detached|target closed|navigation)/i.test(
    msg
  );
}

function stripTags(html: string): string {
  return html.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/\s+/g, ' ').trim();
}

function extractLeiAmountToken(rawText: string): string | null {
  const compact = rawText
    .replace(/\u00a0/g, '')
    .replace(/\u202f/g, '')
    .replace(/[−–—]/g, '-')
    .replace(/\s+/g, '');
  const withCurrency = /([+-]?[\d.]+,\d{2})(?:lei|ron)/i.exec(compact);
  if (withCurrency?.[1]) {
    return `${withCurrency[1]} lei`;
  }
  const plain = /([+-]?[\d.]+,\d{2})/.exec(compact);
  return plain?.[1] ? `${plain[1]} lei` : null;
}

function classTokenPattern(className: string): string {
  return `class="(?:[^"]*\\s)?${className}(?:\\s[^"]*)?"`;
}

/**
 * Finds starting indices of elements carrying an exact CSS class token
 * (handles nested `<span>`/`<strong>` tags and excludes sub-classes like `dashboard__item-header`).
 */
function findClassBlockPositions(html: string, className: string): number[] {
  const re = new RegExp(`<([a-z0-9]+)\\b[^>]*${classTokenPattern(className)}`, 'gi');
  const positions: number[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    positions.push(m.index);
  }
  return positions;
}

export function parseDashboardHtml(html: string): ParsedDashboardData {
  const accountNameMatch = new RegExp(
    `${classTokenPattern('shell__account-name')}[^>]*>([\\s\\S]*?)<\\/[^>]+>`,
    'i'
  ).exec(html);
  const metaMatch = new RegExp(
    `${classTokenPattern('dashboard__meta')}[^>]*>[\\s\\S]*?<strong[^>]*>([\\s\\S]*?)<\\/strong>`,
    'i'
  ).exec(html);

  const accountName = accountNameMatch?.[1] ? stripTags(accountNameMatch[1]) : '';
  const anafSyncAt = metaMatch?.[1] ? stripTags(metaMatch[1]) : '';

  const itemPositions = findClassBlockPositions(html, 'dashboard__item');
  const headerSliceEnd = itemPositions[0] ?? html.length;
  const headerHtml = html.slice(0, headerSliceEnd);

  let totalRawText = '0,00 lei';
  const totalPositions = findClassBlockPositions(headerHtml, 'dashboard__total-value');
  if (totalPositions[0] !== undefined) {
    const totalSegment = headerHtml.slice(totalPositions[0]);
    const strippedTotal = stripTags(totalSegment);
    totalRawText = extractLeiAmountToken(strippedTotal) ?? '0,00 lei';
  }
  const dashboardTotalBani = baniToString(parseDashboardAmountToBani(totalRawText));

  const locations: ParsedDashboardData['locations'] = [];
  const seenIds = new Set<string>();

  for (let i = 0; i < itemPositions.length; i++) {
    const start = itemPositions[i]!;
    const end = itemPositions[i + 1] ?? html.length;
    const block = html.slice(start, end);

    const placeLinkMatch =
      new RegExp(
        `<a[^>]*${classTokenPattern('dashboard__place-link')}[^>]*href="[^"]*consumption(\\d+)[^"]*"[^>]*>([\\s\\S]*?)<\\/a>`,
        'i'
      ).exec(block) ??
      new RegExp(
        `<a[^>]*href="[^"]*consumption(\\d+)[^"]*"[^>]*${classTokenPattern('dashboard__place-link')}[^>]*>([\\s\\S]*?)<\\/a>`,
        'i'
      ).exec(block) ??
      /<a[^>]*href="[^"]*consumption(\d+)[^"]*"[^>]*>([\s\S]*?)<\/a>/i.exec(block);

    const consumptionId = placeLinkMatch?.[1];
    if (!consumptionId || seenIds.has(consumptionId)) continue;
    seenIds.add(consumptionId);

    const name = placeLinkMatch?.[2] ? stripTags(placeLinkMatch[2]) : `Locație ${consumptionId}`;

    let amountToken = '0,00 lei';
    const amountPositions = findClassBlockPositions(block, 'dashboard__amount');
    if (amountPositions[0] !== undefined) {
      const amountSegment = stripTags(block.slice(amountPositions[0]));
      amountToken = extractLeiAmountToken(amountSegment) ?? '0,00 lei';
    } else {
      amountToken = extractLeiAmountToken(stripTags(block)) ?? '0,00 lei';
    }

    const dashboardBalanceBani = baniToString(parseDashboardAmountToBani(amountToken));
    locations.push({ consumptionId, name, dashboardBalanceBani });
  }

  return { accountName, anafSyncAt, dashboardTotalBani, locations };
}

function extractFirstValidRoIban(fragment: string): string {
  const plain = stripTags(fragment).replace(/\u00a0/g, ' ');
  const re = /\bRO\d{2}(?:[\s-]?[A-Z0-9]){20}\b/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(plain)) !== null) {
    const candidate = normalizeIban(match[0]);
    if (isValidIban(candidate)) {
      return candidate;
    }
  }
  return '';
}

export function parseConsumptionPageHtml(html: string, fallbackConsumptionId: string): ParsedConsumptionMeta {
  const sectionMatch = /<section[^>]*data-consumption-invoices[^>]*>/i.exec(html);
  const tag = sectionMatch?.[0] ?? '';

  const readAttr = (attr: string, source = tag): string => {
    const m = new RegExp(`${attr}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(source);
    return (m?.[1] ?? m?.[2] ?? '').trim();
  };

  const csrfMatch =
    /<input[^>]*data-csrf[^>]*value="([^"]+)"/i.exec(html) ??
    /<input[^>]*value="([^"]+)"[^>]*data-csrf/i.exec(html) ??
    /<input[^>]*name="_token"[^>]*value="([^"]+)"/i.exec(html);

  const csrfToken = csrfMatch?.[1]?.trim() ?? '';
  if (!csrfToken) {
    throw new PortalAuthError('SESSION_EXPIRED', 'Sesiunea portalului a expirat. Se reautentifică...');
  }

  // Extract live IBAN strictly from portal HTML (NEVER hardcode a fallback IBAN!):
  // 1. data-iban on <section data-consumption-invoices>
  let iban = normalizeIban(readAttr('data-iban', tag));

  // 2. data-iban on any element in the page
  if (!iban) {
    const anyDataIban = readAttr('data-iban', html);
    if (anyDataIban) {
      iban = normalizeIban(anyDataIban);
    }
  }

  // 3. Valid Romanian IBAN inside .invoice-book__bank / .invoice-book__header / section body
  if (!iban) {
    const candidateFragments: string[] = [];
    for (const cls of ['invoice-book__bank', 'invoice-book__header']) {
      const positions = findClassBlockPositions(html, cls);
      for (const pos of positions) {
        candidateFragments.push(html.slice(pos, pos + 2000));
      }
    }
    if (sectionMatch?.index !== undefined) {
      const secStart = sectionMatch.index;
      const secClose = html.toLowerCase().indexOf('</section>', secStart);
      candidateFragments.push(
        html.slice(secStart, secClose !== -1 ? secClose : secStart + 8000)
      );
    }
    for (const fragment of candidateFragments) {
      const found = extractFirstValidRoIban(fragment);
      if (found) {
        iban = found;
        break;
      }
    }
  }

  return {
    consumptionId: readAttr('data-id') || fallbackConsumptionId,
    csrfToken,
    name: readAttr('data-name'),
    iban,
    payEnabled: readAttr('data-pay') === '1',
    payOpEnabled: readAttr('data-pay-op') === '1'
  };
}

export function extractVerificationFromInfoJson(
  infoJson: string,
  invoiceId: string,
  destinationIban = ''
): {
  isPaid: boolean;
  documentsBlobId: string | null;
  found: boolean;
  remainingBani?: string;
  destinationIban?: string;
  currencyId?: string;
  paymentStatus?: number;
} {
  const parsed = JSON.parse(infoJson) as { data?: RawPortalInvoiceRow[] };
  const data = Array.isArray(parsed.data) ? parsed.data : [];
  const idx = data.findIndex((r) => String(r.invoice_id ?? '').trim() === invoiceId.trim());
  if (idx === -1) {
    return { isPaid: false, documentsBlobId: null, found: false };
  }
  const row = data[idx]!;
  let remainingBani: string | undefined;
  try {
    const exactAmounts = extractDashboardRowAmounts(infoJson);
    if (exactAmounts[idx]) {
      remainingBani = baniToString(exactAmounts[idx]!.sumaBani - exactAmounts[idx]!.paidAmountBani);
    }
  } catch {
    // Leave undefined if raw amount array couldn't align
  }

  const paidFlag = Number(row.paid ?? 0) === 1 || row.paid === true;
  const paymentStatus = Number.parseInt(String(row.payment_status ?? 0), 10) || 0;
  const isPaid = paidFlag || paymentStatus === 1;
  const blobRaw = row.documentsBlob_id;
  const documentsBlobId =
    blobRaw !== null && blobRaw !== undefined && String(blobRaw).trim() !== '' && String(blobRaw) !== '0'
      ? String(blobRaw).trim()
      : null;
  const currencyId = String(row.currencyID ?? '').trim().toUpperCase();

  return {
    isPaid,
    documentsBlobId,
    found: true,
    ...(remainingBani !== undefined ? { remainingBani } : {}),
    ...(destinationIban ? { destinationIban } : {}),
    currencyId,
    paymentStatus
  };
}

const UBL_UNIT_LABELS: Record<string, string> = {
  KWH: 'kWh',
  MWH: 'MWh',
  GWH: 'GWh',
  MTQ: 'm³',
  MC: 'm³',
  M3: 'm³',
  H87: 'buc',
  C62: 'buc',
  EA: 'buc',
  PCE: 'buc',
  BUC: 'buc',
  DAY: 'zile',
  MON: 'luni',
  KGM: 'kg',
  LTR: 'l',
  WTT: 'W',
  KWT: 'kW'
};

function normalizeLineKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function formatUnitLabel(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  return UBL_UNIT_LABELS[trimmed.toUpperCase()] ?? trimmed;
}

function unwrapLineScalar(value: unknown): { text: string; unitCode?: string } {
  if (value === null || value === undefined) return { text: '' };
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return { text: String(value).trim() };
  }
  if (typeof value === 'object' && !Array.isArray(value)) {
    const rec = value as Record<string, unknown>;
    let unitCode: string | undefined;
    for (const [k, v] of Object.entries(rec)) {
      const nk = normalizeLineKey(k);
      if ((nk === 'unitcode' || nk === 'unit' || nk === 'um') && (typeof v === 'string' || typeof v === 'number')) {
        unitCode = String(v).trim();
      }
    }
    for (const k of ['value', 'amount', 'content', 'text', '#text', 'val', 'name']) {
      if (k in rec) {
        const inner = unwrapLineScalar(rec[k]);
        return { text: inner.text, unitCode: unitCode ?? inner.unitCode };
      }
    }
  }
  return { text: '' };
}

function buildNormalizedFieldMap(item: Record<string, unknown>): Map<string, { text: string; unitCode?: string }> {
  const map = new Map<string, { text: string; unitCode?: string }>();
  for (const [rawKey, rawVal] of Object.entries(item)) {
    const nk = normalizeLineKey(rawKey);
    if (!nk) continue;
    const scalar = unwrapLineScalar(rawVal);
    if (scalar.text !== '' || scalar.unitCode) {
      map.set(nk, scalar);
    }
  }
  return map;
}

function pickLineField(
  map: Map<string, { text: string; unitCode?: string }>,
  aliases: readonly string[]
): { key: string; text: string; unitCode?: string } | null {
  for (const alias of aliases) {
    const hit = map.get(alias);
    if (hit && hit.text !== '') {
      return { key: alias, text: hit.text, unitCode: hit.unitCode };
    }
  }
  return null;
}

function parseLocaleDecimal(raw: string): number | null {
  let cleaned = raw.trim().replace(/[^\d.,-]/g, '');
  if (!cleaned) return null;
  const lastComma = cleaned.lastIndexOf(',');
  const lastDot = cleaned.lastIndexOf('.');
  if (lastComma > lastDot) {
    cleaned = cleaned.replace(/\./g, '').replace(',', '.');
  } else if (lastDot > lastComma && lastComma !== -1) {
    cleaned = cleaned.replace(/,/g, '');
  } else if (lastComma !== -1 && lastDot === -1) {
    cleaned = cleaned.replace(',', '.');
  }
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function extractInvoiceLineItemsArray(rawText: string): Array<Record<string, unknown>> {
  const parsed: unknown = JSON.parse(rawText);
  if (Array.isArray(parsed)) {
    return parsed.filter((x): x is Record<string, unknown> => Boolean(x) && typeof x === 'object' && !Array.isArray(x));
  }
  if (!parsed || typeof parsed !== 'object') return [];
  const obj = parsed as Record<string, unknown>;
  for (const key of ['data', 'lines', 'items', 'details', 'invoiceLines']) {
    const candidate = obj[key];
    if (Array.isArray(candidate)) {
      return candidate.filter(
        (x): x is Record<string, unknown> => Boolean(x) && typeof x === 'object' && !Array.isArray(x)
      );
    }
  }
  return [];
}

/**
 * Extracts ONLY the key names of the first invoice line item (zero values, zero PII)
 * for safe diagnostic logging when a portal payload contains descriptions without amounts.
 */
export function inspectInvoiceLinesKeyNames(rawText: string): string[] {
  try {
    const items = extractInvoiceLineItemsArray(rawText);
    const first = items[0];
    return first ? Object.keys(first) : [];
  } catch {
    return [];
  }
}

/**
 * Parses the portal JSON `infodetails` response for invoice line items.
 * Note: UBL-named keys (e.g. `lineextensionamount`, `invoicedquantity`, `priceamount`)
 * originate from portal JSON payloads, NOT from raw XML e-Factura files.
 */
export function parseInvoiceLinesResponse(rawText: string): InvoiceLineItem[] {
  const items = extractInvoiceLineItemsArray(rawText);

  const TITLE_ALIASES = [
    'name',
    'itemname',
    'productname',
    'product',
    'denumire',
    'articol',
    'serviciu',
    'title',
    'description',
    'descriere'
  ] as const;

  const DETAILS_ALIASES = [
    'description',
    'descriere',
    'note',
    'observatii',
    'details',
    'detalii',
    'comment',
    'codarticol',
    'selleritemid'
  ] as const;

  const QTY_ALIASES = [
    'quantity',
    'qty',
    'invoicedquantity',
    'cantitate',
    'cant',
    'consum',
    'consumption',
    'billedquantity',
    'volum',
    'volume'
  ] as const;

  const UNIT_ALIASES = [
    'unitcode',
    'unit',
    'um',
    'unitate',
    'unitatemasura',
    'measureunit',
    'uom',
    'quantityunit'
  ] as const;

  const PRICE_ALIASES = [
    'unitprice',
    'priceamount',
    'price',
    'pret',
    'pretunitar',
    'unitcost',
    'tarif',
    'pricenet',
    'netprice',
    'valoareunitara'
  ] as const;

  const TOTAL_ALIASES = [
    'totalcutva',
    'grossamount',
    'valoaretotala',
    'linetotal',
    'totalamount',
    'total',
    'lineextensionamount',
    'extensionamount',
    'netamount',
    'valoarefaratva',
    'valoare',
    'value',
    'suma',
    'amount',
    'subtotal',
    'taxableamount',
    'baseamount'
  ] as const;

  const VAT_RATE_ALIASES = [
    'taxpercent',
    'vatpercent',
    'tvapercent',
    'cotatva',
    'vatrate',
    'taxrate',
    'procenttva'
  ] as const;

  const VAT_ANY_ALIASES = [
    ...VAT_RATE_ALIASES,
    'vat',
    'tva',
    'tax',
    'valoaretva',
    'vatamount',
    'taxamount'
  ] as const;

  const PERIOD_ALIASES = ['period', 'perioada', 'billingperiod'] as const;
  const PERIOD_START_ALIASES = ['startdate', 'datastart', 'datainceput'] as const;
  const PERIOD_END_ALIASES = ['enddate', 'dataend', 'datasfarsit'] as const;

  const vatRateSet = new Set<string>(VAT_RATE_ALIASES);
  const vatIncludedKeys = new Set<string>(['totalcutva', 'grossamount', 'valoaretotala']);
  const vatExcludedKeys = new Set<string>([
    'valoarefaratva',
    'netamount',
    'lineextensionamount',
    'extensionamount',
    'taxableamount',
    'baseamount'
  ]);

  return items.map((item) => {
    const map = buildNormalizedFieldMap(item);

    const titleHit = pickLineField(map, TITLE_ALIASES);
    const detailsHit = pickLineField(map, DETAILS_ALIASES);
    const qtyHit = pickLineField(map, QTY_ALIASES);
    const unitHit = pickLineField(map, UNIT_ALIASES);
    const priceHit = pickLineField(map, PRICE_ALIASES);
    const totalHit = pickLineField(map, TOTAL_ALIASES);
    const vatHit = pickLineField(map, VAT_ANY_ALIASES);

    const description = titleHit?.text ?? '';
    const details =
      detailsHit && detailsHit.text.toLowerCase() !== description.toLowerCase()
        ? detailsHit.text
        : undefined;

    const quantity = qtyHit?.text ?? '';
    const rawUnit = unitHit?.text ?? qtyHit?.unitCode ?? '';
    const unit = rawUnit ? formatUnitLabel(rawUnit) : undefined;
    const unitPrice = priceHit?.text ?? '';

    let total = totalHit?.text ?? '';
    let totalEstimated = false;
    let vatIncluded: 'included' | 'excluded' | 'unknown' = 'unknown';

    if (totalHit) {
      if (vatIncludedKeys.has(totalHit.key)) {
        vatIncluded = 'included';
      } else if (vatExcludedKeys.has(totalHit.key)) {
        vatIncluded = 'excluded';
      }
    } else if (quantity && unitPrice) {
      const qNum = parseLocaleDecimal(quantity);
      const pNum = parseLocaleDecimal(unitPrice);
      if (qNum !== null && pNum !== null) {
        total = (qNum * pNum).toFixed(2);
        totalEstimated = true;
        vatIncluded = 'unknown';
      }
    }

    let vat = '';
    if (vatHit) {
      vat = vatHit.text;
      if (vatRateSet.has(vatHit.key) && !vat.includes('%') && /^-?\d+(?:[.,]\d+)?$/.test(vat)) {
        vat = `${vat}%`;
      }
    }

    const periodHit = pickLineField(map, PERIOD_ALIASES);
    let period: string | undefined;
    if (periodHit) {
      period = periodHit.text;
    } else {
      const startHit = pickLineField(map, PERIOD_START_ALIASES);
      const endHit = pickLineField(map, PERIOD_END_ALIASES);
      if (startHit && endHit) period = `${startHit.text} – ${endHit.text}`;
      else if (startHit || endHit) period = (startHit ?? endHit)!.text;
    }

    return {
      description,
      ...(details ? { details } : {}),
      quantity,
      ...(unit ? { unit } : {}),
      unitPrice,
      total,
      totalEstimated,
      vatIncluded,
      vat,
      ...(period ? { period } : {})
    };
  });
}
