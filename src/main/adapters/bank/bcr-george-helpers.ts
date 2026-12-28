/**
 * Pure, side-effect-free helpers, constants, errors, and classifiers extracted
 * from `bcr-george.ts` (Phase 2 gradual modularization — zero behavioral changes).
 */

import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { stripDiacritics } from '../../core/transaction-matcher';
import type { BankTransferExecutionOutcome } from '../../interfaces';

export const GEORGE_BASE_URL = 'https://george.bcr.ro';
export const GEORGE_MAX_PDF_BYTES = 4_194_304; // 4 MB
export const GEORGE_DEFAULT_BENEFICIARY_MAX_LEN = 35;
export const GEORGE_DEFAULT_BANNED_ACTIONS: readonly string[] = [
  'Reinitiaza',
  'Reinițiază',
  'Redo'
];

export const GEORGE_PRINT_PDF_BASE_OPTIONS = {
  printBackground: true,
  preferCSSPageSize: false,
  paperWidth: 8.27,
  paperHeight: 11.69,
  marginTop: 0.4,
  marginBottom: 0.6,
  marginLeft: 0.4,
  marginRight: 0.4,
  displayHeaderFooter: true,
  headerTemplate: '<span></span>'
} as const;

export const GEORGE_PRINT_PDF_RETRY_OPTIONS = {
  ...GEORGE_PRINT_PDF_BASE_OPTIONS,
  printBackground: false,
  scale: 0.9
} as const;

export type GeorgeProofCaptureMethod = 'official_bcr_server_pdf' | 'cdp_print_fallback';

export type ExtendedBankTransferExecutionOutcome =
  | (Extract<BankTransferExecutionOutcome, { kind: 'confirmed' }> & {
      proofCaptureMethod?: GeorgeProofCaptureMethod;
      modalDomVerified?: boolean;
    })
  | Exclude<BankTransferExecutionOutcome, { kind: 'confirmed' }>;

export class Phase0SelectorsPendingError extends Error {
  readonly code = 'PHASE0_SELECTORS_PENDING';
  readonly messageRo =
    'Plata automată prin BCR George necesită o scurtă calibrare inițială (5 minute) înainte de prima utilizare. Între timp, poți continua fără probleme folosind „Am plătit deja — atașează dovada”.';

  constructor() {
    super(
      'Plata automată prin BCR George necesită calibrarea inițială a selectorilor. Folosește „Am plătit deja — atașează dovada”.'
    );
    this.name = 'Phase0SelectorsPendingError';
  }
}

export class BannedBankActionError extends Error {
  readonly actionText: string;

  constructor(actionText: string) {
    super(`Acțiune bancară interzisă blocată de siguranță: "${actionText}"`);
    this.name = 'BannedBankActionError';
    this.actionText = actionText;
  }
}

/**
 * HARD BAN guard preventing the adapter from ever clicking `Reinitiaza` / `Reinițiază` / `Redo`.
 */
export function assertNotBannedAction(
  actionLabel: string,
  bannedActionTexts: readonly string[] = GEORGE_DEFAULT_BANNED_ACTIONS
): void {
  const normalizedLabel = stripDiacritics(actionLabel).trim().toLowerCase();
  for (const banned of [...GEORGE_DEFAULT_BANNED_ACTIONS, ...bannedActionTexts]) {
    const normalizedBanned = stripDiacritics(banned).trim().toLowerCase();
    if (normalizedBanned && normalizedLabel.includes(normalizedBanned)) {
      throw new BannedBankActionError(actionLabel);
    }
  }
}

/**
 * Strips all whitespace and invisible Unicode chars (NBSP, ZWSP, BOM) from George User ID.
 * Even a single stray space silently breaks BCR George ID push notifications!
 */
export function sanitizeGeorgeUserId(raw: string): string {
  return raw.replace(/[\s\u00A0\u200B-\u200D\uFEFF]+/g, '');
}

/**
 * Pure deterministic classifier for the post-submit BCR George signing screen.
 * CRITICAL: Leaving `#/payment-form/...` (e.g. entering `#/signing/...`) or seeing
 * `1 transfer in asteptare` / `Salvat` MUST NEVER be treated as `'completed'`!
 */
export function evaluateSigningScreenState(input: {
  currentUrl: string;
  bodyText: string;
  ordersHashRoute: string;
  hasNewDebitRow: boolean;
  confirmedOrdersCount?: number;
}): 'completed' | 'rejected' | 'waiting' {
  const bodyNorm = stripDiacritics(input.bodyText).replace(/\s+/g, ' ').toLowerCase();

  const rejectionRe =
    /(plata respinsa|tranzactie respinsa|aprobare(?:a)? a fost respinsa|fonduri insuficiente|limita depasita|transfer anulat|plata anulata|semnare respinsa)/i;
  if (rejectionRe.test(bodyNorm)) {
    return 'rejected';
  }

  const pendingOrUnsignedRe =
    /(transfer(?:uri)? in asteptare|semneaza toate transferurile|aproba in george\s*id|asteptam aprobarea|verifica telefonul|semneaza cu george\s*id|nesemnat|\bsalvat\b)/i;
  const isPending = pendingOrUnsignedRe.test(bodyNorm);

  // 1. On /orders/sign/...: ALWAYS signing-in-progress unless explicitly signed or rejected
  if (/\/orders\/sign\//i.test(input.currentUrl)) {
    const signedSuccessRe =
      /(solicitarea a fost semnata cu succes|poti verifica statusul in lista de tranzactii|ordin(?:ul)? a fost semnat cu succes|transfer(?:ul)? a fost semnat cu succes|semnare reusita)/i;
    if (!isPending && signedSuccessRe.test(bodyNorm)) {
      return 'completed';
    }
    return 'waiting';
  }

  // 2. On /currentAccount/.../transactions: complete ONLY when a strictly new DR... row is visible
  if (/\/currentAccount\/[^/]+\/transactions/i.test(input.currentUrl)) {
    return input.hasNewDebitRow ? 'completed' : 'waiting';
  }

  // 3. On #/orders: complete ONLY when confirmed row(s) exist, excluding /print/ and /sign/ routes
  if (
    input.currentUrl.includes(input.ordersHashRoute) &&
    !/\/orders\/(print|sign)\//i.test(input.currentUrl)
  ) {
    if (!isPending && (input.confirmedOrdersCount ?? 0) > 0) {
      return 'completed';
    }
    return 'waiting';
  }

  // 4. Explicit confirmation text (ONLY when NOT still showing pending/unsigned prompts!)
  const confirmationRe =
    /(confirmare plata|solicitarea a fost semnata cu succes|poti verifica statusul in lista de tranzactii|transfer(?:ul)? a fost transmis|transfer(?:ul)? a fost semnat|ordin(?:ul)? (?:a fost )?(?:transmis|inregistrat|efectuat|semnat)|tranzactia a fost inregistrata|tranzactie reusita|plata a fost (?:transmisa|efectuata|inregistrata)|semnare reusita)/i;
  if (!isPending && confirmationRe.test(bodyNorm)) {
    return 'completed';
  }

  return 'waiting';
}

export type DuplicateTransferModalKind = 'none' | 'unsigned_open_draft' | 'executed_duplicate';

/**
 * Classifies BCR George's duplicate-transfer modal (`Continua transferul`).
 * Policy:
 * - `'unsigned_open_draft'`: modal explicitly says an earlier similar transfer is NOT signed yet
 *   (e.g. `Continua transferul` + `nu l-ai semnat` / `ordin deschis`). Safe to click `Transfer nou`.
 * - `'executed_duplicate'`: modal warns about an already signed/executed/sent transfer.
 *   MUST abort safely pre-submit to prevent double payment!
 * - `'none'`: not a duplicate-transfer modal.
 */
export function classifyContinueTransferModal(modalText: string): DuplicateTransferModalKind {
  const norm = stripDiacritics(modalText).replace(/\s+/g, ' ').toLowerCase();
  if (!norm.trim()) return 'none';

  const hasDuplicateTopic =
    /(continua transferul|transfer similar|plata similara|ordin similar|transfer duplicat|plata duplicat)/i.test(
      norm
    );
  if (!hasDuplicateTopic) return 'none';

  const isUnsignedOpenDraft =
    /(nu l-?ai semnat|inca nu (?:l-?ai|este) semnat|nesemnat|ordin deschis)/i.test(norm) &&
    !/\b(deja\s+(?:executat|efectuat|transmis|procesat|inregistrat)|a fost deja\s+(?:executat|efectuat|transmis|procesat|inregistrat|semnat)|transfer executat|ordin executat)\b/i.test(
      norm
    );
  if (isUnsignedOpenDraft) {
    return 'unsigned_open_draft';
  }

  const isExecutedOrSigned =
    /(deja\s+(?:executat|efectuat|transmis|procesat|inregistrat|semnat)|a fost deja\s+(?:executat|efectuat|transmis|procesat|inregistrat|semnat)|transfer(?:ul)?\s+(?:a fost\s+)?(?:executat|efectuat|transmis|procesat|inregistrat|semnat)|duplicat)/i.test(
      norm
    );
  if (isExecutedOrSigned) {
    return 'executed_duplicate';
  }

  // Ambiguous duplicate warning (doesn't explicitly confirm unsigned open draft) -> fail safe!
  return 'executed_duplicate';
}

/**
 * HARD BAN guard blocking forbidden selectors such as `button[data-cy="redo-button"]`.
 */
export function assertNotBannedSelector(selector: string, bannedSelector?: string): void {
  const lower = selector.toLowerCase();
  if (lower.includes('redo-button') || (bannedSelector && lower.includes(bannedSelector.toLowerCase()))) {
    throw new BannedBankActionError(selector);
  }
}

/**
 * Extracts a `DR...` transaction ID from a `data-cy="transaction-list-item-DR..."` attribute.
 */
export function extractDrIdFromDataCy(dataCy: string | null | undefined): string | null {
  if (!dataCy) return null;
  const match = /transaction-list-item-(DR[A-Z0-9_-]+)/i.exec(dataCy.trim());
  return match?.[1] ?? null;
}

/**
 * Checks raw bytes start with `%PDF-` magic header AND contain `%%EOF` trailer
 * near the end (within the last 1024 bytes per PDF spec), rejecting truncated downloads.
 */
export function isValidPdfBuffer(buf: Buffer): boolean {
  if (buf.length < 10) return false;
  if (buf.subarray(0, 5).toString('ascii') !== '%PDF-') return false;
  const tailStart = Math.max(0, buf.length - 1024);
  return buf.subarray(tailStart).toString('ascii').includes('%%EOF');
}

/**
 * Checks whether a URL belongs to the authenticated post-login George SPA (`george.bcr.ro/#/...`).
 */
export function isGeorgePostLoginUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (!u.hostname.toLowerCase().endsWith('george.bcr.ro')) return false;
    if (!u.hash.startsWith('#/') || u.hash.length <= 2) return false;
    return !/(login|auth|oauth|sso)/i.test(`${u.hostname}${u.pathname}${u.hash}`);
  } catch {
    return false;
  }
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Builds the mandatory CDP `footerTemplate` embedding `orderId`, route URL, and timestamp
 * for the secondary `#/orders/print/<orderId>` fallback route.
 */
export function buildPrintFooterTemplate(input: {
  orderId: string;
  url: string;
  timestampIso: string;
}): string {
  const safeOrderId = escapeHtml(input.orderId.trim());
  const safeUrl = escapeHtml(input.url.trim());
  const safeTime = escapeHtml(input.timestampIso.trim());

  return (
    `<div style="width:100%;font-size:8px;color:#4a4a4a;padding:0 16px;display:flex;justify-content:space-between;font-family:Arial,sans-serif;">` +
    `<span>Order ID: ${safeOrderId}</span>` +
    `<span>${safeUrl}</span>` +
    `<span>${safeTime}</span>` +
    `</div>`
  );
}

export function buildPrintPdfParams(input: {
  orderId: string;
  url: string;
  timestampIso: string;
  retryCompact?: boolean;
}): Record<string, unknown> {
  const base = input.retryCompact ? GEORGE_PRINT_PDF_RETRY_OPTIONS : GEORGE_PRINT_PDF_BASE_OPTIONS;
  return {
    ...base,
    footerTemplate: buildPrintFooterTemplate(input)
  };
}

export function writeAtomic(filePath: string, data: Buffer): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  let fd: number | null = null;
  try {
    fd = openSync(tmpPath, 'w', 0o600);
    writeFileSync(fd, data);
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(tmpPath, filePath);
    try {
      const dirFd = openSync(dir, 'r');
      try {
        fsyncSync(dirFd);
      } finally {
        closeSync(dirFd);
      }
    } catch {
      // Some filesystems/platforms disallow fsync on directory descriptors
    }
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error during rollback
      }
    }
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup error
    }
    throw err;
  }
}

export function isFatalBrowserClosedError(err: unknown): boolean {
  const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return /(TargetClosedError|Target page, context or browser has been closed|Browser has been closed|Session closed|Connection closed|Page closed)/i.test(
    msg
  );
}

export function extractTransferAccountIdFromHref(href: string | null | undefined): string | null {
  if (!href) return null;
  if (/(junior-top-up|creditcard|insurance|loan|deposit)/i.test(href)) return null;
  const match = /#\/?payment-form\/currentAccount\/([^/?#]+)\/new-transfer/i.exec(href);
  return match?.[1] ?? null;
}

export function extractCurrentAccountIdFromHref(href: string | null | undefined): string | null {
  if (!href) return null;
  if (/(junior-top-up|creditcard|insurance|loan|deposit)/i.test(href)) return null;
  const match = /#\/currentAccount\/([^/?#]+)/i.exec(href);
  return match?.[1] ?? null;
}

export interface Phase0DomInspection {
  capturedAt: string;
  currentUrl: string;
  inputs: Array<{
    tag: string;
    type: string;
    name: string;
    id: string;
    ariaLabel: string;
    placeholder: string;
    maxLength: number | null;
  }>;
  buttons: Array<{
    text: string;
    ariaLabel: string;
    type: string;
    disabled: boolean;
  }>;
  links: Array<{
    text: string;
    hrefHash: string;
  }>;
}
