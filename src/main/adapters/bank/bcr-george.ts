/**
 * BCR George Web adapter (`https://george.bcr.ro`).
 *
 * Upgraded with Phase 0 live-captured `data-cy` selectors and official BCR server PDF capture:
 * - Launches 100% unmodified stock Chrome/Edge via `launchCleanStockBrowser('bcr-george')`.
 * - Login on `login.bcr.ro` (`#usernameInput` + `button.username__button`), detaches CDP
 *   immediately for George ID biometric phone approval, polls pure HTTP `/json/list`
 *   until `george.bcr.ro/#/overview` (or any post-login `#/` route) loads.
 * - `discoverSourceAccounts`: reads all `#/currentAccount/<id>` cards (RON/EUR filtered,
 *   ignoring credit cards & insurance).
 * - `executeSingleTransfer`:
 *   - Enforces `source_iban` RON-only lock (auto-selects sole RON account when unconfigured).
 *   - Enforces `beneficiaryMaxLen` (35 chars) and `referenceMaxLen` (140 chars).
 *   - Snapshots `preSubmitOrderIds` (`tr[data-cy^="transaction-list-item-DR"]` + `#/orders`).
 *   - Runs mandatory DOM read-back check (IBAN, amount, reference) BEFORE clicking submit.
 *   - HARD BAN on `button[data-cy="redo-button"]` and `Reinitiaza`/`Reinițiază`/`Redo`.
 *   - Tracks `submitAttempted`: pre-submit error → `aborted`; post-submit error/close/timeout
 *     → `unknown_pending_reconcile` (NEVER blind-retries!).
 *   - PRIMARY PROOF: `Contul meu → Istoric tranzactii` → new `DR...` row (NOT in
 *     `failed-orders-list`) → `button[data-cy="print-button"]` → strict modal DOM verification
 *     (`Partener` IBAN, `Titular` IBAN, amount, reference, „Tranzactia a fost inregistrata”)
 *     → `button[data-cy="download-button"]` (`Descarca PDF`, `%PDF-` magic header, `<= 4 MB`).
 *   - SECONDARY FALLBACK: `#/orders/print/<orderId>` raw CDP `Page.printToPDF` with `orderId`
 *     in `footerTemplate` (retry once with `printBackground: false, scale: 0.9` if > 4 MB).
 * - Guaranteed `button[data-cy="nav-logout"]` + Chrome terminate in `try/finally`.
 */

import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Browser, BrowserContext, CDPSession, Page } from 'playwright-core';
import { isValidIban, normalizeIban } from '../../../shared/iban';
import {
  baniToDecimalComma,
  baniToString,
  parseDashboardAmountToBani
} from '../../../shared/money';
import {
  formatAnonymousStageLog,
  measureStageMetric,
  startMonotonicTimer,
  type BankStageName,
  type StageOutcomeCode,
  type StageTimingMetric
} from '../../core/stage-telemetry';
import {
  classifyBankStatusText,
  classifyDetailedBankStatus,
  extractCurrencyAmounts,
  hasExactBoundedReference,
  hasExactDebitRonAmount,
  hasExactRonAmount,
  matchesTimeWindow,
  matchDebitTransactionRow,
  matchFailedOrderRow,
  matchFailedOrderRows,
  matchFailedOrderText,
  matchLegacyOrderRow,
  stripDiacritics,
  verifyExpandedDrRowForImageReceiptModal,
  verifyOfficialModalDom,
  type BankStatusKind,
  type DetailedBankStatusKind,
  type OfficialModalSnapshot
} from '../../core/transaction-matcher';
import {
  assertNotBannedAction,
  assertNotBannedSelector,
  BannedBankActionError,
  buildPrintFooterTemplate,
  buildPrintPdfParams,
  classifyContinueTransferModal,
  evaluateSigningScreenState,
  extractCurrentAccountIdFromHref,
  extractDrIdFromDataCy,
  extractTransferAccountIdFromHref,
  GEORGE_BASE_URL,
  GEORGE_DEFAULT_BANNED_ACTIONS,
  GEORGE_DEFAULT_BENEFICIARY_MAX_LEN,
  GEORGE_MAX_PDF_BYTES,
  GEORGE_PRINT_PDF_BASE_OPTIONS,
  GEORGE_PRINT_PDF_RETRY_OPTIONS,
  isFatalBrowserClosedError,
  isGeorgePostLoginUrl,
  isValidPdfBuffer,
  Phase0SelectorsPendingError,
  sanitizeGeorgeUserId,
  writeAtomic
} from './bcr-george-helpers';
import type {
  DuplicateTransferModalKind,
  ExtendedBankTransferExecutionOutcome,
  GeorgeProofCaptureMethod,
  Phase0DomInspection
} from './bcr-george-helpers';
import type { SourceAccountInfo } from '../../../shared/types';

export {
  assertNotBannedAction,
  assertNotBannedSelector,
  BannedBankActionError,
  buildPrintFooterTemplate,
  buildPrintPdfParams,
  classifyBankStatusText,
  classifyContinueTransferModal,
  evaluateSigningScreenState,
  extractCurrencyAmounts,
  extractDrIdFromDataCy,
  extractTransferAccountIdFromHref,
  GEORGE_BASE_URL,
  GEORGE_DEFAULT_BANNED_ACTIONS,
  GEORGE_DEFAULT_BENEFICIARY_MAX_LEN,
  GEORGE_MAX_PDF_BYTES,
  GEORGE_PRINT_PDF_BASE_OPTIONS,
  GEORGE_PRINT_PDF_RETRY_OPTIONS,
  hasExactBoundedReference,
  hasExactDebitRonAmount,
  hasExactRonAmount,
  isGeorgePostLoginUrl,
  isValidPdfBuffer,
  matchesTimeWindow,
  matchDebitTransactionRow,
  matchFailedOrderRow,
  matchFailedOrderRows,
  matchFailedOrderText,
  matchLegacyOrderRow,
  Phase0SelectorsPendingError,
  sanitizeGeorgeUserId,
  verifyOfficialModalDom
};
export type {
  DuplicateTransferModalKind,
  ExtendedBankTransferExecutionOutcome,
  GeorgeProofCaptureMethod,
  Phase0DomInspection
};
import type {
  BrowserSessionSupervisor,
  CleanStockBrowserHandle,
  CleanStockBrowserOptions
} from '../../browser/session-supervisor';
import type {
  BankReconcileResult,
  BankTransferExecutionInput,
  IBcrGeorgeAdapter,
  IBrowserSessionSupervisor,
  ISelectorManifestService,
  ManagedBrowserSession
} from '../../interfaces';
import type { BankStatusEvidence } from '../../../shared/types';

type TransactionsReadyReason = 'dom_ready' | 'fallback_visible' | 'timeout' | 'spinner_still_visible';

interface TransactionsReadyResult {
  ready: boolean;
  reason: TransactionsReadyReason;
}

const RO_TIMESTAMP_MONTH_MAP: Readonly<Record<string, number>> = {
  ian: 1,
  ianuarie: 1,
  feb: 2,
  februarie: 2,
  mar: 3,
  martie: 3,
  apr: 4,
  aprilie: 4,
  mai: 5,
  iun: 6,
  iunie: 6,
  iul: 7,
  iulie: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  septembrie: 9,
  oct: 10,
  octombrie: 10,
  noi: 11,
  nov: 11,
  noiembrie: 11,
  dec: 12,
  decembrie: 12
};

function bucharestLocalToUtcMs(
  year: number,
  month1Based: number,
  day: number,
  hour: number,
  minute: number,
  second: number
): number | null {
  if (
    year < 2000 ||
    year > 2100 ||
    month1Based < 1 ||
    month1Based > 12 ||
    day < 1 ||
    day > 31 ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    return null;
  }
  const checkDate = new Date(Date.UTC(year, month1Based - 1, day, hour, minute, second));
  if (
    checkDate.getUTCFullYear() !== year ||
    checkDate.getUTCMonth() !== month1Based - 1 ||
    checkDate.getUTCDate() !== day
  ) {
    return null;
  }
  const roughUtc = checkDate.getTime();
  try {
    const fmt = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/Bucharest',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false
    });
    const parts = fmt.formatToParts(new Date(roughUtc));
    const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? 0);
    const rawHour = get('hour');
    const hourVal = rawHour === 24 ? 0 : rawHour;
    const asIfUtc = Date.UTC(get('year'), get('month') - 1, get('day'), hourVal, get('minute'), get('second'));
    const offsetMs = asIfUtc - roughUtc;
    return roughUtc - offsetMs;
  } catch {
    return null;
  }
}

function extractExplicitRowTimestampsMs(rowText: string, defaultYear: number): number[] {
  const norm = stripDiacritics(rowText).replace(/\u00a0/g, ' ');
  const results: number[] = [];

  // 1. Full ISO timestamp WITH explicit timezone (`Z` or `±HH:MM`)
  const isoTzRe =
    /(?:^|[^\d])(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))(?=$|[^\d])/gi;
  let m: RegExpExecArray | null;
  while ((m = isoTzRe.exec(norm)) !== null) {
    const candidate = (m[1] ?? '').replace(' ', 'T');
    const parsed = Date.parse(candidate);
    if (Number.isFinite(parsed)) results.push(parsed);
  }

  // 2. ISO local date + time (no explicit timezone) -> Europe/Bucharest
  const isoLocalRe =
    /(?:^|[^\d])(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})(?::(\d{2}))?(?![\dZ+-]|\.\d*(?:Z|[+-]))/g;
  while ((m = isoLocalRe.exec(norm)) !== null) {
    const ms = bucharestLocalToUtcMs(
      Number(m[1]),
      Number(m[2]),
      Number(m[3]),
      Number(m[4]),
      Number(m[5]),
      m[6] ? Number(m[6]) : 0
    );
    if (ms !== null) results.push(ms);
  }

  // 3. DD.MM.YYYY / DD/MM/YYYY / DD-MM-YYYY + HH:mm(:ss)? -> Europe/Bucharest
  const dmyTimeRe =
    /(?:^|[^\d])(\d{1,2})[./-](\d{1,2})[./-](\d{4})[\s,;-]+(?:la\s+)?(\d{1,2}):(\d{2})(?::(\d{2}))?(?=$|[^\d])/gi;
  while ((m = dmyTimeRe.exec(norm)) !== null) {
    const ms = bucharestLocalToUtcMs(
      Number(m[3]),
      Number(m[2]),
      Number(m[1]),
      Number(m[4]),
      Number(m[5]),
      m[6] ? Number(m[6]) : 0
    );
    if (ms !== null) results.push(ms);
  }

  // 4. Romanian month name date + HH:mm(:ss)? -> Europe/Bucharest
  const monthPattern = Object.keys(RO_TIMESTAMP_MONTH_MAP).join('|');
  const roTimeRe = new RegExp(
    `(?:^|[^\\d])(\\d{1,2})\\.?\\s+(${monthPattern})\\.?(?:\\s+(\\d{4}))?[\\s,;-]+(?:la\\s+)?(\\d{1,2}):(\\d{2})(?::(\\d{2}))?(?=$|[^\\d])`,
    'gi'
  );
  while ((m = roTimeRe.exec(norm)) !== null) {
    const monthNum = RO_TIMESTAMP_MONTH_MAP[(m[2] ?? '').toLowerCase()];
    if (!monthNum) continue;
    const ms = bucharestLocalToUtcMs(
      m[3] ? Number(m[3]) : defaultYear,
      monthNum,
      Number(m[1]),
      Number(m[4]),
      Number(m[5]),
      m[6] ? Number(m[6]) : 0
    );
    if (ms !== null) results.push(ms);
  }

  return results;
}

function isFailedRowUniquelyLinkedToAttempt(
  rowText: string,
  submittedAt: string | null | undefined
): boolean {
  if (!submittedAt) return false;
  const submittedMs = Date.parse(submittedAt);
  if (!Number.isFinite(submittedMs)) return false;
  const defaultYear = new Date(submittedMs).getUTCFullYear();
  const timestamps = extractExplicitRowTimestampsMs(rowText, defaultYear);
  if (timestamps.length === 0) return false;
  return timestamps.some((ts) => ts >= submittedMs);
}

function hasExplicitUnavailableStatusText(text: string): boolean {
  const norm = stripDiacritics(text).replace(/\u00a0/g, ' ');
  return norm
    .split(/[\r\n.!?;]+/)
    .map((line) => line.replace(/\s+/g, ' ').trim().toLowerCase())
    .filter(Boolean)
    .some(
      (clause) =>
        /(?:status|stare|rezultat)\s*(?:[:=-]|este)?\s*(?:indisponibil[aă]?|necunoscut[aă]?|nedeterminat[aă]?)\b/i.test(
          clause
        ) || /^(?:indisponibil[aă]?|necunoscut[aă]?|nedeterminat[aă]?)$/i.test(clause)
    );
}

function hasContradictingDrId(text: string, expectedDrId: string): boolean {
  const expNorm = expectedDrId.replace(/[\s\u00a0-]+/g, '').toUpperCase();
  if (!expNorm.startsWith('DR')) return false;
  const matches = text.match(/(?<![A-Za-z0-9])DR(?=[A-Za-z0-9-]*\d)[A-Za-z0-9-]{6,}(?![A-Za-z0-9])/gi);
  if (!matches || matches.length === 0) return false;
  return !matches.some((m) => m.replace(/[\s\u00a0-]+/g, '').toUpperCase() === expNorm);
}

async function findFirstVisible(page: Page, selectors: readonly string[] | undefined) {
  if (!selectors) return null;
  for (const selector of selectors) {
    const loc = page.locator(selector).first();
    const visible = await loc.isVisible().catch(() => false);
    if (visible) return loc;
  }
  return null;
}

interface DiscoveredGeorgeAccount extends SourceAccountInfo {
  accountId: string;
}

export interface BcrGeorgeAdapterOptions {
  supervisor: IBrowserSessionSupervisor;
  manifestService: ISelectorManifestService;
  baseUrl?: string;
  customBrowserPath?: string;
  officialPdfPollMs?: number;
  txHistoryTimeoutMs?: number;
  settleDelayMs?: number;
  maxProcessingRechecks?: number;
  modalWaitTimeoutMs?: number;
  cleanBrowserLauncher?: (
    profile: 'bcr-george',
    options?: CleanStockBrowserOptions
  ) => Promise<CleanStockBrowserHandle>;
  onStageMetric?: (metric: StageTimingMetric) => void;
  onLog?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

interface ActiveBankConnection {
  kind: 'stock' | 'legacy';
  handle?: CleanStockBrowserHandle;
  browser?: Browser;
  context: BrowserContext;
  page: Page;
  legacySession?: ManagedBrowserSession;
}

export class BcrGeorgeAdapter implements IBcrGeorgeAdapter {
  private readonly supervisor: IBrowserSessionSupervisor;
  private readonly manifestService: ISelectorManifestService;
  private readonly baseUrl: string;
  private readonly customBrowserPath?: string;
  private readonly officialPdfPollMs: number;
  private readonly txHistoryTimeoutMs: number;
  private readonly settleDelayMs: number;
  private readonly maxProcessingRechecks: number;
  private readonly modalWaitTimeoutMs: number;
  private readonly cleanBrowserLauncher?: (
    profile: 'bcr-george',
    options?: CleanStockBrowserOptions
  ) => Promise<CleanStockBrowserHandle>;
  private readonly onStageMetric?: (metric: StageTimingMetric) => void;
  private readonly onLog?: (level: 'info' | 'warn' | 'error', message: string) => void;

  private activeConn: ActiveBankConnection | null = null;
  private printSuppressed = false;
  private accountIdByIban = new Map<string, string>();
  private lastVisitedTxAccountId: string | null = null;

  constructor(options: BcrGeorgeAdapterOptions) {
    this.supervisor = options.supervisor;
    this.manifestService = options.manifestService;
    this.baseUrl = (options.baseUrl ?? GEORGE_BASE_URL).replace(/\/+$/, '');
    this.customBrowserPath = options.customBrowserPath;
    this.officialPdfPollMs = options.officialPdfPollMs ?? 120_000;
    this.txHistoryTimeoutMs = Math.max(100, options.txHistoryTimeoutMs ?? 35_000);
    this.settleDelayMs = options.settleDelayMs ?? 1200;
    this.maxProcessingRechecks = Math.max(0, options.maxProcessingRechecks ?? 4);
    this.modalWaitTimeoutMs = Math.max(500, options.modalWaitTimeoutMs ?? 12_000);
    this.cleanBrowserLauncher = options.cleanBrowserLauncher;
    this.onStageMetric = options.onStageMetric;
    this.onLog = options.onLog;
  }

  private emitStageMetric(
    stage: BankStageName,
    startMs: number,
    outcome: StageOutcomeCode,
    code: string,
    attempt?: number
  ): void {
    const metric = measureStageMetric(stage, startMs, outcome, code, attempt);
    this.onStageMetric?.(metric);
    this.onLog?.(outcome === 'fail' || outcome === 'timeout' ? 'warn' : 'info', formatAnonymousStageLog(metric));
  }

  private assertSelectorsReady(): void {
    if (this.manifestService.getManifest().george.phase0Pending) {
      throw new Phase0SelectorsPendingError();
    }
  }

  async openBankSession(georgeUserId: string): Promise<void> {
    this.assertSelectorsReady();
    const conn = await this.ensureConnection();
    await this.installPrintSuppression(conn.context, conn.page);
    await this.ensureLoggedIn(conn, georgeUserId);
  }

  async closeBankSession(): Promise<void> {
    const conn = this.activeConn;
    this.activeConn = null;
    this.printSuppressed = false;
    this.lastVisitedTxAccountId = null;
    if (!conn) return;

    try {
      await this.tryLogout(conn.page);
    } finally {
      if (conn.kind === 'stock') {
        await conn.browser?.close().catch(() => undefined);
        await conn.handle?.terminate().catch(() => undefined);
      } else {
        await conn.legacySession?.close().catch(() => undefined);
      }
    }
  }

  async discoverSourceAccounts(georgeUserId: string): Promise<SourceAccountInfo[]> {
    this.assertSelectorsReady();
    const ownsSession = !this.activeConn;
    const conn = await this.ensureConnection();
    try {
      await this.installPrintSuppression(conn.context, conn.page);
      await this.ensureLoggedIn(conn, georgeUserId);
      const discovered = await this.collectOverviewAccounts(conn.page);
      return discovered.map(({ accountId: _id, ...info }) => info);
    } finally {
      if (ownsSession) {
        await this.closeBankSession();
      }
    }
  }

  async executeSingleTransfer(
    input: BankTransferExecutionInput
  ): Promise<ExtendedBankTransferExecutionOutcome> {
    this.assertSelectorsReady();

    const george = this.manifestService.getManifest().george;
    const maxBeneficiary = george.beneficiaryMaxLen ?? GEORGE_DEFAULT_BENEFICIARY_MAX_LEN;
    if (input.beneficiaryName.trim().length > maxBeneficiary) {
      return {
        kind: 'rejected_pre_submit',
        errorCode: 'BENEFICIARY_TOO_LONG',
        messageRo: `Numele beneficiarului depășește limita de ${maxBeneficiary} de caractere acceptată de BCR George.`
      };
    }

    if (input.paymentReference.length > george.referenceMaxLen) {
      return {
        kind: 'rejected_pre_submit',
        errorCode: 'REFERENCE_TOO_LONG',
        messageRo: `Referința de plată depășește limita de ${george.referenceMaxLen} de caractere acceptată de bancă.`
      };
    }

    const ownsSession = !this.activeConn;
    const conn = await this.ensureConnection();

    let submitAttempted = false;
    let submittedAt = '';
    let pushExpiresAt = '';
    let preSubmitOrderIds: string[] = [];
    let balanceBeforeBani: string | null = null;

    try {
      await this.installPrintSuppression(conn.context, conn.page);
      const page = conn.page;

      input.onStatus?.('login', 'Deschid sesiunea BCR George...');
      await this.ensureLoggedIn(conn, input.georgeUserId);

      // Discover current accounts and resolve source RON account strictly
      const accounts = await this.collectOverviewAccounts(page);
      const ronAccounts = accounts.filter((a) => a.currency.toUpperCase() === 'RON');

      const requestedSource = input.sourceIban.trim() ? normalizeIban(input.sourceIban) : '';
      let matchedSource: DiscoveredGeorgeAccount | undefined;

      if (requestedSource) {
        if (!isValidIban(requestedSource)) {
          return {
            kind: 'rejected_pre_submit',
            errorCode: 'INVALID_SOURCE_IBAN',
            messageRo: 'Contul sursă selectat nu are un IBAN valid.'
          };
        }
        matchedSource = accounts.find((a) => normalizeIban(a.iban) === requestedSource);
        if (!matchedSource) {
          return {
            kind: 'rejected_pre_submit',
            errorCode: 'SOURCE_ACCOUNT_NOT_FOUND',
            messageRo: 'Contul sursă configurat nu a fost găsit în BCR George. Plata a fost oprită preventiv.'
          };
        }
        if (matchedSource.currency.toUpperCase() !== 'RON') {
          return {
            kind: 'rejected_pre_submit',
            errorCode: 'SOURCE_ACCOUNT_NOT_RON',
            messageRo: 'Contul sursă trebuie să fie în RON. Plata a fost oprită preventiv.'
          };
        }
      } else if (ronAccounts.length === 1) {
        matchedSource = ronAccounts[0];
      } else {
        return {
          kind: 'rejected_pre_submit',
          errorCode: 'SOURCE_ACCOUNT_AMBIGUOUS',
          messageRo: 'Ai mai multe conturi RON în George. Alege contul sursă implicit din Setări înainte de plată.'
        };
      }

      if (!matchedSource) {
        return {
          kind: 'rejected_pre_submit',
          errorCode: 'SOURCE_ACCOUNT_NOT_FOUND',
          messageRo: 'Nu a fost găsit niciun cont BCR în RON.'
        };
      }

      let sourceIban = normalizeIban(matchedSource.iban);
      const accountId = matchedSource.accountId;

      // Visit account transactions page ONLY if not already on this exact account's /transactions route
      const txUrl = `${this.baseUrl}/#/currentAccount/${encodeURIComponent(accountId)}/transactions`;
      const liveIbanSel = george.accountIban?.[0] ?? '[data-cy="layout-product-info-product-identifier"]';
      const txListSel = george.transactionList ?? 'div[data-cy="transaction-list"]';
      const txWaitStart = startMonotonicTimer();
      const alreadyOnTargetTx =
        this.lastVisitedTxAccountId === accountId &&
        new RegExp(`/currentAccount/${accountId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/transactions`, 'i').test(
          page.url()
        );
      let txHistoryReady: TransactionsReadyResult;
      if (!alreadyOnTargetTx) {
        const preTxResponsePromise = this.startTransactionsResponseWait(page, this.txHistoryTimeoutMs);
        await page.goto(txUrl, { waitUntil: 'domcontentloaded' });
        txHistoryReady = await this.waitForAccountTransactionsReady(
          page,
          liveIbanSel,
          txListSel,
          preTxResponsePromise,
          this.txHistoryTimeoutMs
        );
      } else {
        txHistoryReady = await this.waitForAccountTransactionsReady(
          page,
          liveIbanSel,
          txListSel,
          null,
          this.txHistoryTimeoutMs
        );
      }
      this.emitStageMetric(
        'bank_tx_history_load',
        txWaitStart,
        txHistoryReady.ready ? 'ok' : 'timeout',
        txHistoryReady.ready ? (alreadyOnTargetTx ? 'REUSED_TX_ROUTE' : 'LOADED') : 'TX_HISTORY_LOAD_TIMEOUT'
      );

      const liveIbanText = await page.locator(liveIbanSel).first().innerText().catch(() => '');
      const liveIbanMatch = /RO\d{2}\s*[A-Z]{4}(?:\s*[A-Z0-9]{4}){4}/i.exec(liveIbanText);
      if (liveIbanMatch?.[0]) {
        const liveIban = normalizeIban(liveIbanMatch[0]);
        if (!requestedSource) {
          // Auto-selected sole transfer-capable RON account: trust live IBAN for Titular modal verification
          sourceIban = liveIban;
        } else if (liveIban !== sourceIban) {
          return {
            kind: 'rejected_pre_submit',
            errorCode: 'SOURCE_IBAN_MISMATCH',
            messageRo: 'IBAN-ul contului deschis în George nu corespunde contului sursă selectat. Plata a fost oprită.'
          };
        }
      }

      balanceBeforeBani =
        (await this.readCurrentAccountBalance(page).catch(() => null)) ??
        matchedSource.availableBalanceBani;
      const preSubmitTxIds = await this.readDebitTransactionIds(page);
      preSubmitOrderIds = [...preSubmitTxIds];

      // Navigate to new transfer form & wait event-driven for ALL required form fields to mount
      const transferUrl = `${this.baseUrl}/#/payment-form/currentAccount/${encodeURIComponent(accountId)}/new-transfer`;
      await page.goto(transferUrl, { waitUntil: 'domcontentloaded' });

      // Check for duplicate-draft modal on mount (e.g. "Continua transferul")
      const mountModal = await this.handleDuplicateTransferModalIfPresent(page, george.bannedActionTexts);
      if (mountModal.action === 'abort_duplicate') {
        return {
          kind: 'rejected_pre_submit',
          errorCode: 'DUPLICATE_EXECUTED_TRANSFER',
          messageRo:
            'BCR George a semnalat un transfer similar deja semnat sau executat. Plata a fost oprită preventiv pentru a evita dublarea.'
        };
      }

      const beneficiarySelectors = george.receiverNameInput ? [george.receiverNameInput] : george.transferBeneficiaryInput;
      const ibanSelectors = george.ibanInput ? [george.ibanInput] : george.transferIbanInput;
      const amountSelectors = george.amountInput ? [george.amountInput] : george.transferAmountInput;
      const refSelectors = george.referenceInput ? [george.referenceInput] : george.transferReferenceInput;
      const submitSelectors = george.submitTransferButton ? [george.submitTransferButton] : george.transferSubmitButton;

      await this.waitForTransferFormReady(
        page,
        [
          beneficiarySelectors?.[0],
          ibanSelectors?.[0],
          amountSelectors?.[0],
          refSelectors?.[0],
          submitSelectors?.[0]
        ].filter((s): s is string => Boolean(s)),
        15_000
      );

      let beneficiaryLoc = await findFirstVisible(page, beneficiarySelectors);
      let ibanLoc = await findFirstVisible(page, ibanSelectors);
      let amountLoc = await findFirstVisible(page, amountSelectors);
      let refLoc = await findFirstVisible(page, refSelectors);
      let submitLoc = await findFirstVisible(page, submitSelectors);

      if (!beneficiaryLoc || !ibanLoc || !amountLoc || !refLoc || !submitLoc) {
        return {
          kind: 'rejected_pre_submit',
          errorCode: 'TRANSFER_FORM_MISSING',
          messageRo: 'Formularul de transfer BCR George nu a putut fi recunoscut complet. Nimic nu a fost trimis.'
        };
      }

      await page.bringToFront?.().catch(() => undefined);

      // Check currency selector is RON when visible
      if (george.currencySelect) {
        const curBtn = page.locator(george.currencySelect).first();
        if (await curBtn.isVisible().catch(() => false)) {
          const curText = (await curBtn.innerText().catch(() => '')).trim().toUpperCase();
          if (curText && !curText.includes('RON')) {
            return {
              kind: 'rejected_pre_submit',
              errorCode: 'CURRENCY_NOT_RON',
              messageRo: `Moneda transferului nu este RON (${curText}). Plata a fost oprită preventiv.`
            };
          }
        }
      }

      const submitText = ((await submitLoc.innerText().catch(() => '')) || (await submitLoc.getAttribute('aria-label')) || '').trim();
      assertNotBannedAction(submitText, george.bannedActionTexts);

      const expectedDestIban = normalizeIban(input.destinationIban);
      const expectedAmountBani = BigInt(input.amountBani);
      const expectedRef = input.paymentReference.trim();

      await beneficiaryLoc.fill(input.beneficiaryName.trim());
      await ibanLoc.fill(expectedDestIban);
      await amountLoc.fill(baniToDecimalComma(expectedAmountBani));
      await refLoc.fill(expectedRef);

      // George can open "Continua transferul" right after beneficiary/amount blur!
      const postFillModal = await this.handleDuplicateTransferModalIfPresent(page, george.bannedActionTexts);
      if (postFillModal.action === 'abort_duplicate') {
        return {
          kind: 'rejected_pre_submit',
          errorCode: 'DUPLICATE_EXECUTED_TRANSFER',
          messageRo:
            'BCR George a semnalat un transfer similar deja semnat sau executat. Plata a fost oprită preventiv pentru a evita dublarea.'
        };
      }
      if (postFillModal.action === 'clicked_new_transfer') {
        beneficiaryLoc = (await findFirstVisible(page, beneficiarySelectors)) ?? beneficiaryLoc;
        ibanLoc = (await findFirstVisible(page, ibanSelectors)) ?? ibanLoc;
        amountLoc = (await findFirstVisible(page, amountSelectors)) ?? amountLoc;
        refLoc = (await findFirstVisible(page, refSelectors)) ?? refLoc;
        submitLoc = (await findFirstVisible(page, submitSelectors)) ?? submitLoc;
      }

      // Mandatory DOM read-back assertion BEFORE clicking submit
      const readBackIban = normalizeIban(await ibanLoc.inputValue());
      const readBackAmountRaw = await amountLoc.inputValue();
      const readBackRef = (await refLoc.inputValue()).trim();

      let readBackAmountBani: bigint | null = null;
      try {
        readBackAmountBani = parseDashboardAmountToBani(readBackAmountRaw);
      } catch {
        readBackAmountBani = null;
      }

      if (
        readBackIban !== expectedDestIban ||
        readBackAmountBani !== expectedAmountBani ||
        readBackRef !== expectedRef
      ) {
        return {
          kind: 'rejected_pre_submit',
          errorCode: 'FORM_READBACK_MISMATCH',
          messageRo:
            'Câmpurile completate în BCR George nu corespund exact facturii selectate (IBAN, sumă sau referință). Plata a fost oprită înainte de trimitere.',
          technical: `ibanMatch=${readBackIban === expectedDestIban} amountMatch=${readBackAmountBani === expectedAmountBani} refMatch=${readBackRef === expectedRef} refLen=${readBackRef.length}/${expectedRef.length}`
        };
      }

      submittedAt = new Date().toISOString();
      pushExpiresAt = new Date(Date.now() + george.pushReconcileTtlSeconds * 1000).toISOString();

      // Persist durable pre-submit intent BEFORE clicking submit — if saving fails, abort safely!
      if (input.onBeforeSubmit) {
        try {
          await input.onBeforeSubmit({
            sourceIban,
            preSubmitOrderIds,
            balanceBeforeBani,
            submittedAt,
            pushExpiresAt
          });
        } catch (persistErr) {
          const technical =
            persistErr instanceof Error ? `${persistErr.name}: ${persistErr.message}` : String(persistErr);
          return {
            kind: 'aborted',
            errorCode: 'INTENT_PERSIST_FAILED',
            messageRo:
              'Nu am putut salva local intenția de plată înainte de trimitere. Plata a fost oprită preventiv în siguranță.',
            technical
          };
        }
      }

      input.onStatus?.('awaiting_biometric', 'Aprobă plata în aplicația George ID de pe telefon...');
      submitAttempted = true;
      await submitLoc.click();

      // Stay on live signing screen until George ID completes, rejects, or times out.
      // CRITICAL: Never auto-resubmit after submitAttempted = true!
      const waitOutcome = await this.waitForSigningScreenResolution(
        page,
        preSubmitTxIds,
        george.ordersHashRoute,
        george.pushTimeoutSeconds * 1000
      );

      if (waitOutcome === 'duplicate_ambiguous') {
        return {
          kind: 'unknown_pending_reconcile',
          submittedAt,
          pushExpiresAt,
          preSubmitOrderIds,
          balanceBeforeBani,
          errorCode: 'POST_SUBMIT_DUPLICATE_AMBIGUOUS',
          messageRo:
            'BCR George a afișat un mesaj privind un transfer similar după trimitere. Plata nu a fost retrimisă automat — verificați starea reală în George înainte de orice încercare nouă.'
        };
      }

      if (waitOutcome === 'rejected') {
        return {
          kind: 'unknown_pending_reconcile',
          submittedAt,
          pushExpiresAt,
          preSubmitOrderIds,
          balanceBeforeBani,
          errorCode: 'BANK_PUSH_REJECTED',
          messageRo:
            'BCR George a raportat respingerea sau anularea aprobării după trimitere. Plata nu este retrimisă automat — verifică starea reală din „Verifică starea” înainte de orice încercare nouă.'
        };
      }

      if (waitOutcome === 'timeout') {
        return {
          kind: 'unknown_pending_reconcile',
          submittedAt,
          pushExpiresAt,
          preSubmitOrderIds,
          balanceBeforeBani,
          errorCode: 'CONFIRMATION_TIMEOUT',
          messageRo:
            'Nu am primit confirmarea aprobării din George ID la timp. Nu retrimite plata — verifică mai întâi din butonul „Verifică starea”.'
        };
      }

      // PRIMARY PROOF CAPTURE: Official BCR Server PDF from Istoric tranzactii
      input.onStatus?.('capturing_pdf', 'Descarc dovada oficială PDF din BCR George...');
      const official = await this.tryCaptureOfficialServerPdf(conn, {
        accountId,
        sourceIban,
        destinationIban: expectedDestIban,
        beneficiaryName: input.beneficiaryName.trim(),
        amountBani: input.amountBani,
        paymentReference: expectedRef,
        submittedAt,
        preSubmitTxIds,
        stagingPdfPath: input.stagingPdfPath
      });

      if (official?.kind === 'ambiguous_or_unverified') {
        return {
          kind: 'unknown_pending_reconcile',
          submittedAt,
          pushExpiresAt,
          preSubmitOrderIds,
          balanceBeforeBani,
          errorCode: official.errorCode,
          messageRo: official.messageRo
        };
      }

      if (official?.kind === 'confirmed') {
        const balanceAfterBani = await this.readCurrentAccountBalance(page, true).catch(() => null);
        return {
          kind: 'confirmed',
          bankOrderId: official.drId,
          balanceBeforeBani,
          balanceAfterBani,
          preSubmitOrderIds,
          pdfCapturedPath: official.pdfPath,
          ...(official.pdfErrorMessageRo ? { pdfErrorMessageRo: official.pdfErrorMessageRo } : {}),
          ...(official.pdfPath
            ? { proofCaptureMethod: official.proofCaptureMethod ?? ('official_bcr_server_pdf' as const) }
            : {}),
          modalDomVerified: official.modalDomVerified,
          bankConfirmedAt: official.bankTransactionDate ?? null,
          bankTransactionDate: official.bankTransactionDate,
          bankVerifiedAt: official.bankVerifiedAt,
          bankStatusEvidence: official.bankStatusEvidence,
          bankPrintedReference: official.bankPrintedReference ?? null,
          sourceHolderName: official.sourceHolderName ?? null,
          submittedAt,
          pushExpiresAt
        };
      }

      // SECONDARY FALLBACK: #/orders + #/orders/print/<orderId> raw CDP Page.printToPDF
      // NEVER confirm blindly because "newIds.length === 1" — require strict positive status,
      // exact BigInt debit RON amount, bounded reference, beneficiary/IBAN match, source IBAN check,
      // time window, and unique match!
      const fallbackMatch = await this.findMatchingLegacyOrder(page, preSubmitOrderIds, {
        paymentReference: expectedRef,
        amountBani: input.amountBani,
        beneficiaryName: input.beneficiaryName.trim(),
        destinationIban: expectedDestIban,
        sourceIban,
        submittedAt
      }).catch(() => ({ kind: 'none' as const }));

      if (fallbackMatch.kind !== 'unique') {
        return {
          kind: 'unknown_pending_reconcile',
          submittedAt,
          pushExpiresAt,
          preSubmitOrderIds,
          balanceBeforeBani,
          errorCode: fallbackMatch.kind === 'ambiguous' ? 'ORDER_ID_AMBIGUOUS' : 'ORDER_ID_NOT_UNIQUE',
          messageRo:
            'Nu am putut identifica unic tranzacția nouă în istoricul BCR George. Nu retrimite plata — verifică mai întâi din butonul „Verifică starea”.'
        };
      }
      const fallbackOrderId = fallbackMatch.orderId;

      let pdfCapturedPath: string | null = null;
      let pdfErrorMessageRo: string | undefined;
      try {
        const pdfRes = await this.captureFallbackCdpPdf(conn, fallbackOrderId, input.stagingPdfPath);
        pdfCapturedPath = pdfRes.pdfPath;
      } catch (err) {
        pdfErrorMessageRo =
          'Plata a fost confirmată, însă salvarea PDF-ului a eșuat. Poți relua doar descărcarea dovezii.';
        this.onLog?.('warn', `Fallback PDF capture failed for ${fallbackOrderId}: ${String(err)}`);
      }

      const balanceAfterBani = await this.readCurrentAccountBalance(page, true).catch(() => null);
      return {
        kind: 'confirmed',
        bankOrderId: fallbackOrderId,
        balanceBeforeBani,
        balanceAfterBani,
        preSubmitOrderIds,
        pdfCapturedPath,
        pdfErrorMessageRo,
        proofCaptureMethod: 'cdp_print_fallback',
        modalDomVerified: false,
        bankConfirmedAt: null,
        submittedAt,
        pushExpiresAt
      };
    } catch (err) {
      const technical = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      if (submitAttempted) {
        return {
          kind: 'unknown_pending_reconcile',
          submittedAt: submittedAt || new Date().toISOString(),
          pushExpiresAt:
            pushExpiresAt || new Date(Date.now() + george.pushReconcileTtlSeconds * 1000).toISOString(),
          preSubmitOrderIds,
          balanceBeforeBani,
          errorCode: 'POST_SUBMIT_EXCEPTION',
          messageRo:
            'Sesiunea BCR George a fost întreruptă după apăsarea butonului de trimitere. Nu retrimite plata — verifică mai întâi din butonul „Verifică starea”.',
          technical
        };
      }
      return {
        kind: 'aborted',
        errorCode: 'PRE_SUBMIT_EXCEPTION',
        messageRo: 'Operațiunea bancară a fost întreruptă înainte de trimitere. Nicio plată nu a fost inițiată.',
        technical
      };
    } finally {
      if (ownsSession) {
        input.onStatus?.('logging_out', 'Deconectez sesiunea BCR George...');
        await this.closeBankSession();
      }
    }
  }

  async captureOrderPdf(input: {
    georgeUserId: string;
    bankOrderId: string;
    stagingPdfPath: string;
    expectedModal?: {
      sourceIban: string;
      destinationIban: string;
      amountBani: string;
      paymentReference: string;
    };
  }): Promise<{
    pdfPath: string;
    sizeBytes: number;
    proofCaptureMethod?: GeorgeProofCaptureMethod;
    modalDomVerified?: boolean;
    bankTransactionDate?: string | null;
    bankVerifiedAt?: string | null;
    bankStatusEvidence?: BankStatusEvidence | null;
    bankPrintedReference?: string | null;
    sourceHolderName?: string | null;
  }> {
    this.assertSelectorsReady();
    const ownsSession = !this.activeConn;
    const conn = await this.ensureConnection();
    try {
      await this.installPrintSuppression(conn.context, conn.page);
      await this.ensureLoggedIn(conn, input.georgeUserId);

      // Prefer official BCR server PDF when orderId is a DR... transaction ID
      if (/^DR[A-Z0-9_-]+$/i.test(input.bankOrderId.trim())) {
        const accounts = await this.collectOverviewAccounts(conn.page);
        const targetSource = input.expectedModal?.sourceIban?.trim()
          ? normalizeIban(input.expectedModal.sourceIban)
          : '';
        const candidateAccounts = targetSource
          ? accounts.filter((a) => normalizeIban(a.iban) === targetSource)
          : accounts;

        if (targetSource && candidateAccounts.length === 0) {
          throw new Error(
            'Contul sursă original nu mai este disponibil în BCR George. Descărcarea dovezii a fost oprită preventiv.'
          );
        }

        for (const acc of candidateAccounts) {
          const downloaded = await this.downloadOfficialPdfForKnownDrId(
            conn,
            acc.accountId,
            input.bankOrderId.trim(),
            input.stagingPdfPath,
            input.expectedModal ?? null
          );
          if (downloaded) {
            return {
              pdfPath: downloaded.pdfPath,
              sizeBytes: downloaded.sizeBytes,
              proofCaptureMethod: downloaded.proofCaptureMethod,
              modalDomVerified: downloaded.modalDomVerified,
              bankTransactionDate: downloaded.bankTransactionDate,
              bankVerifiedAt: downloaded.bankVerifiedAt,
              bankStatusEvidence: downloaded.bankStatusEvidence,
              bankPrintedReference: downloaded.bankPrintedReference ?? null,
              sourceHolderName: downloaded.sourceHolderName ?? null
            };
          }
        }

        if (targetSource) {
          throw new Error(
            `Tranzacția ${input.bankOrderId.trim()} nu a putut fi verificată în contul sursă original.`
          );
        }
      }

      const fallback = await this.captureFallbackCdpPdf(conn, input.bankOrderId, input.stagingPdfPath);
      return {
        pdfPath: fallback.pdfPath,
        sizeBytes: fallback.sizeBytes,
        proofCaptureMethod: 'cdp_print_fallback',
        modalDomVerified: false
      };
    } finally {
      if (ownsSession) {
        await this.closeBankSession();
      }
    }
  }

  async reconcileOrder(input: {
    georgeUserId: string;
    sourceIban: string;
    destinationIban: string;
    beneficiaryName?: string;
    amountBani: string;
    paymentReference: string;
    submittedAt?: string | null;
    preSubmitOrderIds: string[];
    balanceBeforeBani: string | null;
    pushExpiresAt: string | null;
    stagingPdfPath?: string;
    signal?: AbortSignal;
  }): Promise<BankReconcileResult> {
    this.assertSelectorsReady();
    const reconcileStart = startMonotonicTimer();
    const ownsSession = !this.activeConn;
    const conn = await this.ensureConnection();
    try {
      await this.installPrintSuppression(conn.context, conn.page);
      const loginStart = startMonotonicTimer();
      await this.ensureLoggedIn(conn, input.georgeUserId);
      this.emitStageMetric('bank_login', loginStart, 'ok', 'SESSION_READY');

      // A14: Strictly require the exact original source account — NEVER substitute another RON account!
      const ovStart = startMonotonicTimer();
      const accounts = await this.collectOverviewAccounts(conn.page);
      this.emitStageMetric('bank_overview_accounts', ovStart, 'ok', 'ACCOUNTS_LOADED');
      const targetSource = input.sourceIban.trim() ? normalizeIban(input.sourceIban) : '';
      let targetAccount: DiscoveredGeorgeAccount | undefined;
      if (targetSource) {
        targetAccount = accounts.find((a) => normalizeIban(a.iban) === targetSource);
        if (!targetAccount) {
          this.emitStageMetric('reconcile_total', reconcileStart, 'fail', 'SOURCE_ACCOUNT_NOT_FOUND');
          return {
            outcome: 'still_unknown',
            diagnosticCode: 'SOURCE_ACCOUNT_NOT_FOUND',
            messageRo:
              'Contul sursă original nu mai este disponibil în BCR George. Starea rămâne neverificată până la verificarea manuală a extrasului.'
          };
        }
      } else {
        const ronAccounts = accounts.filter((a) => a.currency.toUpperCase() === 'RON');
        if (ronAccounts.length !== 1) {
          this.emitStageMetric('reconcile_total', reconcileStart, 'fail', 'SOURCE_ACCOUNT_AMBIGUOUS');
          return {
            outcome: 'still_unknown',
            diagnosticCode: 'SOURCE_ACCOUNT_AMBIGUOUS',
            messageRo:
              'Nu pot identifica unic contul sursă RON în BCR George. Verifică extrasul manual înainte de a relua plata.'
          };
        }
        targetAccount = ronAccounts[0];
      }

      const effectiveSourceIban = normalizeIban(targetAccount!.iban);
      const george = this.manifestService.getManifest().george;
      const txUrl = `${this.baseUrl}/#/currentAccount/${encodeURIComponent(targetAccount!.accountId)}/transactions`;
      const liveIbanSel = george.accountIban?.[0] ?? '[data-cy="layout-product-info-product-identifier"]';
      const txListSel = george.transactionList ?? 'div[data-cy="transaction-list"]';

      const maxAttempts = this.maxProcessingRechecks + 1;
      let drAmbiguousOrUnverified = false;
      let drCandidateSeen = false;
      let modalEmptyRetries = 0;
      let lastHistoryReady: TransactionsReadyResult = { ready: false, reason: 'timeout' };
      let lastLoadCompleted = true;
      let lastDrDiagnosticCode: string | null = null;
      let lastDrMessageRo: string | null = null;
      let lastDrMatchKind: 'unique' | 'none' | 'ambiguous' = 'none';

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (input.signal?.aborted) {
          this.emitStageMetric('reconcile_total', reconcileStart, 'cancelled', 'ABORTED_BY_SIGNAL', attempt);
          return {
            outcome: 'still_unknown',
            diagnosticCode: 'RECONCILE_CANCELLED',
            messageRo: 'Verificarea stării a fost oprită. Tranzacția rămâne blocată în siguranță.'
          };
        }

        const txStart = startMonotonicTimer();
        const onTargetTxUrl = new RegExp(
          `/currentAccount/${targetAccount!.accountId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/transactions`,
          'i'
        ).test(conn.page.url());
        const spinnerActive =
          attempt > 1 && onTargetTxUrl
            ? await this.isTransactionListSpinnerActive(conn.page, txListSel)
            : false;
        const canReuseCurrentTx =
          (attempt === 1 && this.lastVisitedTxAccountId === targetAccount!.accountId && onTargetTxUrl) ||
          (attempt > 1 && (!lastLoadCompleted || spinnerActive) && onTargetTxUrl);

        let historyReady: TransactionsReadyResult;
        if (!canReuseCurrentTx) {
          const txRespPromise = this.startTransactionsResponseWait(conn.page, this.txHistoryTimeoutMs);
          if (attempt > 1 && typeof conn.page.reload === 'function') {
            await conn.page.reload({ waitUntil: 'domcontentloaded' }).catch(async () => {
              await conn.page.goto(txUrl, { waitUntil: 'domcontentloaded' });
            });
          } else {
            await conn.page.goto(txUrl, { waitUntil: 'domcontentloaded' });
          }
          historyReady = await this.waitForAccountTransactionsReady(
            conn.page,
            liveIbanSel,
            txListSel,
            txRespPromise,
            this.txHistoryTimeoutMs
          );
        } else {
          historyReady = await this.waitForAccountTransactionsReady(
            conn.page,
            liveIbanSel,
            txListSel,
            null,
            this.txHistoryTimeoutMs
          );
        }
        lastHistoryReady = historyReady;
        lastLoadCompleted = historyReady.ready;

        if (!historyReady.ready) {
          this.emitStageMetric(
            attempt === 1 ? 'bank_tx_history_load' : 'bank_tx_history_recheck',
            txStart,
            'timeout',
            'TX_HISTORY_LOAD_TIMEOUT',
            attempt
          );
          if (attempt < maxAttempts) {
            await new Promise((r) => setTimeout(r, Math.min(Math.max(this.settleDelayMs, 40), 1_500)));
            continue;
          }
          this.emitStageMetric('reconcile_total', reconcileStart, 'timeout', 'TX_HISTORY_NOT_READY', attempt);
          return {
            outcome: 'still_unknown',
            diagnosticCode: 'TX_HISTORY_NOT_READY',
            messageRo:
              'Istoricul tranzacțiilor BCR George nu s-a încărcat complet în timpul de siguranță. Nu retrimite plata — încearcă «Verifică starea» din nou.'
          };
        }

        this.emitStageMetric(
          attempt === 1 ? 'bank_tx_history_load' : 'bank_tx_history_recheck',
          txStart,
          'ok',
          canReuseCurrentTx ? 'REUSED_TX_ROUTE' : 'TX_HISTORY_READY',
          attempt
        );

        // 1. Check Istoric tranzactii (DR... rows) on the exact original source account
        const drMatch = await this.findMatchingNewDebitTransaction(
          conn.page,
          input.preSubmitOrderIds,
          {
            paymentReference: input.paymentReference,
            amountBani: input.amountBani,
            destinationIban: input.destinationIban,
            beneficiaryName: input.beneficiaryName,
            submittedAt: input.submittedAt ?? null
          },
          { allowUnlabeledCollapsedRow: true }
        );
        lastDrMatchKind = drMatch.kind;

        if (drMatch.kind === 'unique') {
          drCandidateSeen = true;
          // P0.2: NEVER confirm while the live transaction-list row itself displays 'În curs de procesare'!
          if (drMatch.rowStatus === 'pending_unsigned') {
            drAmbiguousOrUnverified = true;
            if (attempt < maxAttempts) {
              lastDrDiagnosticCode = 'MODAL_STATUS_PROCESSING';
              lastDrMessageRo =
                'Plata este încă în curs de procesare în BCR George. O verific din nou automat, doar în citire.';
              this.emitStageMetric(
                'bank_tx_history_recheck',
                txStart,
                'retry',
                'MODAL_STATUS_PROCESSING',
                attempt
              );
              await new Promise((r) => setTimeout(r, Math.min(Math.max(this.settleDelayMs, 40), 1_500)));
              continue;
            }
            lastDrDiagnosticCode = 'BANK_STILL_PROCESSING_TIMEOUT';
            lastDrMessageRo = this.describeModalFailureRo('BANK_STILL_PROCESSING_TIMEOUT');
            this.emitStageMetric('reconcile_total', reconcileStart, 'fail', lastDrDiagnosticCode, attempt);
            return {
              outcome: 'still_unknown',
              diagnosticCode: lastDrDiagnosticCode,
              messageRo: lastDrMessageRo
            };
          }

          const modalRes = await this.inspectOfficialDrModal(conn, {
            drId: drMatch.drId,
            expectedModal: {
              sourceIban: effectiveSourceIban,
              destinationIban: input.destinationIban,
              amountBani: input.amountBani,
              paymentReference: input.paymentReference,
              submittedAt: input.submittedAt ?? null
            },
            stagingPdfPath: input.stagingPdfPath ?? null,
            downloadPdf: Boolean(input.stagingPdfPath),
            signal: input.signal
          });

          if (modalRes.kind === 'verified') {
            this.emitStageMetric('reconcile_total', reconcileStart, 'ok', modalRes.diagnosticCode, attempt);
            return {
              outcome: 'found_transmis',
              bankOrderId: drMatch.drId,
              bankConfirmedAt: modalRes.bankTransactionDate ?? null,
              bankTransactionDate: modalRes.bankTransactionDate,
              bankVerifiedAt: modalRes.bankVerifiedAt,
              bankStatusEvidence: modalRes.bankStatusEvidence,
              bankPrintedReference: modalRes.bankPrintedReference ?? null,
              sourceHolderName: modalRes.sourceHolderName ?? null,
              balanceAfterBani: await this.readCurrentAccountBalance(conn.page, true).catch(() => null),
              ...(input.stagingPdfPath
                ? {
                    pdfCapturedPath: modalRes.pdfPath,
                    ...(modalRes.pdfPath
                      ? { proofCaptureMethod: modalRes.proofCaptureMethod ?? ('official_bcr_server_pdf' as const) }
                      : {}),
                    modalDomVerified: modalRes.modalDomVerified,
                    ...(modalRes.pdfErrorMessageRo ? { pdfErrorMessageRo: modalRes.pdfErrorMessageRo } : {}),
                    diagnosticCode: modalRes.diagnosticCode
                  }
                : { diagnosticCode: modalRes.diagnosticCode }),
              messageRo: modalRes.pdfPath
                ? 'Plata este confirmată în BCR George și dovada PDF a fost descărcată.'
                : 'Plata este confirmată în BCR George. Salvarea dovezii PDF necesită reluare separată.'
            };
          }

          const isProcessingCandidate = modalRes.diagnosticCode === 'MODAL_STATUS_PROCESSING';

          // Bounded read-only re-check ONLY when the transaction matches strictly but is still processing
          if (isProcessingCandidate && attempt < maxAttempts) {
            drAmbiguousOrUnverified = true;
            lastDrDiagnosticCode = 'MODAL_STATUS_PROCESSING';
            lastDrMessageRo =
              'Plata este încă în curs de procesare în BCR George. O verific din nou automat, doar în citire.';
            this.emitStageMetric(
              'bank_tx_history_recheck',
              txStart,
              'retry',
              'MODAL_STATUS_PROCESSING',
              attempt
            );
            await new Promise((r) => setTimeout(r, Math.min(Math.max(this.settleDelayMs, 40), 1_500)));
            continue;
          }

          // Allow 1 bounded read-only retry on transient MODAL_EMPTY or MODAL_INCOMPLETE
          if (
            (modalRes.diagnosticCode === 'MODAL_EMPTY' ||
              modalRes.diagnosticCode === 'MODAL_INCOMPLETE') &&
            modalEmptyRetries < 1 &&
            attempt < maxAttempts
          ) {
            modalEmptyRetries++;
            drAmbiguousOrUnverified = true;
            lastDrDiagnosticCode = modalRes.diagnosticCode;
            lastDrMessageRo = this.describeModalFailureRo(modalRes.diagnosticCode);
            this.emitStageMetric(
              'bank_tx_history_recheck',
              txStart,
              'retry',
              modalRes.diagnosticCode,
              attempt
            );
            await new Promise((r) => setTimeout(r, Math.min(Math.max(this.settleDelayMs, 80), 1_500)));
            continue;
          }

          // Processing exhausted retries OR any other modal verification failure -> FAIL CLOSED!
          // NEVER fall back to #/orders and NEVER return confirmed_not_executed!
          drAmbiguousOrUnverified = true;
          if (isProcessingCandidate) {
            lastDrDiagnosticCode = 'BANK_STILL_PROCESSING_TIMEOUT';
            lastDrMessageRo =
              'Plata apare încă în curs de procesare în BCR George după verificările repetate. Nu retrimite plata — încearcă «Verifică starea» mai târziu.';
          } else {
            lastDrDiagnosticCode = modalRes.diagnosticCode;
            lastDrMessageRo = this.describeModalFailureRo(modalRes.diagnosticCode);
          }
          this.emitStageMetric('reconcile_total', reconcileStart, 'fail', lastDrDiagnosticCode, attempt);
          return {
            outcome: 'still_unknown',
            diagnosticCode: lastDrDiagnosticCode,
            messageRo: lastDrMessageRo
          };
        }

        if (drMatch.kind === 'ambiguous') {
          drCandidateSeen = true;
          drAmbiguousOrUnverified = true;
          lastDrDiagnosticCode = 'DR_MATCH_AMBIGUOUS';
          lastDrMessageRo =
            'Există mai multe tranzacții candidate în istoricul BCR George. Verifică extrasul manual înainte de a relua plata.';
          break;
        }

        // No DR match on this attempt — exit re-check loop and check failed orders / legacy #/orders
        break;
      }

      // 2. Check individually isolated failed-order rows on the exact source account
      const failedRows = await this.readFailedOrderRows(conn.page);
      const failedMatch = matchFailedOrderRows(failedRows, {
        paymentReference: input.paymentReference,
        amountBani: input.amountBani,
        submittedAt: input.submittedAt ?? null,
        strictOnOrAfterSubmittedDay: true
      });

      // 3. Also check legacy #/orders read-only ONLY when NO DR candidate/ambiguity exists
      const legacyMatch =
        drCandidateSeen || drAmbiguousOrUnverified
          ? ({ kind: 'none' as const })
          : await this.findMatchingLegacyOrder(conn.page, input.preSubmitOrderIds, {
              paymentReference: input.paymentReference,
              amountBani: input.amountBani,
              destinationIban: input.destinationIban,
              beneficiaryName: input.beneficiaryName,
              sourceIban: effectiveSourceIban,
              submittedAt: input.submittedAt ?? null
            }).catch(() => ({ kind: 'none' as const }));

      if (legacyMatch.kind === 'unique' && !drCandidateSeen && !drAmbiguousOrUnverified) {
        this.emitStageMetric('reconcile_total', reconcileStart, 'ok', 'LEGACY_ORDER_CONFIRMED');
        return {
          outcome: 'found_transmis',
          bankOrderId: legacyMatch.orderId,
          bankConfirmedAt: null,
          bankTransactionDate: null,
          bankVerifiedAt: new Date().toISOString(),
          bankStatusEvidence: null,
          balanceAfterBani: null,
          diagnosticCode: 'LEGACY_ORDER_CONFIRMED',
          messageRo: 'Am găsit ordinul transmis în istoricul BCR George.'
        };
      }

      // HARD RULE: NEVER return confirmed_not_executed unless history is ready,
      // NO DR candidate/ambiguity/legacy match exists, failedMatch is unique with
      // explicit date >= submittedDay in Europe/Bucharest, AND failed row is uniquely
      // linked to THIS attempt (explicit timestamp >= submittedAt)!
      if (
        lastHistoryReady.ready &&
        !drCandidateSeen &&
        lastDrMatchKind === 'none' &&
        !drAmbiguousOrUnverified &&
        legacyMatch.kind === 'none' &&
        failedMatch.kind === 'unique'
      ) {
        if (isFailedRowUniquelyLinkedToAttempt(failedMatch.matchedRow, input.submittedAt ?? null)) {
          this.emitStageMetric('reconcile_total', reconcileStart, 'ok', 'FAILED_ORDER_LISTED');
          return {
            outcome: 'confirmed_not_executed',
            diagnosticCode: 'FAILED_ORDER_LISTED',
            messageRo: 'Transferul apare în lista de ordine respinse din BCR George și nu a fost executat.'
          };
        }
        this.emitStageMetric('reconcile_total', reconcileStart, 'fail', 'FAILED_ORDER_NOT_UNIQUELY_LINKED');
        return {
          outcome: 'still_unknown',
          diagnosticCode: 'FAILED_ORDER_NOT_UNIQUELY_LINKED',
          messageRo:
            'Am găsit un ordin respins cu aceeași referință și sumă, dar fără timestamp exact care să îl lege unic de încercarea curentă. Verifică manual în BCR George înainte de a relua plata.'
        };
      }

      if (failedMatch.kind === 'ambiguous') {
        this.emitStageMetric('reconcile_total', reconcileStart, 'fail', 'FAILED_ORDER_AMBIGUOUS');
        return {
          outcome: 'still_unknown',
          diagnosticCode: 'FAILED_ORDER_AMBIGUOUS',
          messageRo:
            'Există mai multe ordine respinse candidate în BCR George. Verifică manual în bancă înainte de a relua plata.'
        };
      }

      if (drCandidateSeen || drAmbiguousOrUnverified || legacyMatch.kind === 'ambiguous') {
        const code = lastDrDiagnosticCode ?? 'ORDER_ID_AMBIGUOUS';
        this.emitStageMetric('reconcile_total', reconcileStart, 'fail', code);
        return {
          outcome: 'still_unknown',
          diagnosticCode: code,
          messageRo:
            lastDrMessageRo ??
            'Există rezultate ambigue sau neverificabile în istoricul BCR George. Verifică extrasul manual înainte de a relua plata.'
        };
      }

      const expired = input.pushExpiresAt ? Date.now() > Date.parse(input.pushExpiresAt) : false;
      this.emitStageMetric(
        'reconcile_total',
        reconcileStart,
        expired ? 'timeout' : 'fail',
        expired ? 'RECONCILE_WINDOW_EXPIRED' : 'RECONCILE_STILL_UNKNOWN'
      );
      if (expired) {
        return {
          outcome: 'still_unknown',
          diagnosticCode: 'RECONCILE_WINDOW_EXPIRED',
          messageRo:
            'Nu apare o tranzacție nouă în BCR George după expirarea ferestrei de aprobare. Verifică extrasul înainte de a relua plata.'
        };
      }

      return {
        outcome: 'still_unknown',
        diagnosticCode: 'RECONCILE_STILL_UNKNOWN',
        messageRo: 'Starea plății este încă neclară în BCR George. Reîncearcă «Verifică starea» peste câteva momente.'
      };
    } finally {
      if (ownsSession) {
        await this.closeBankSession();
      }
    }
  }

  /**
   * Read-only structural DOM inspector (never reads passwords/balances/input values).
   */
  async phase0InspectDom(targetUrl?: string): Promise<Phase0DomInspection> {
    const conn = await this.ensureConnection();
    await this.installPrintSuppression(conn.context, conn.page);
    const page = conn.page;
    await page.goto(targetUrl ?? this.baseUrl, { waitUntil: 'domcontentloaded' });

    const snapshot = await page.evaluate(() => {
      const inputs = Array.from(document.querySelectorAll('input, textarea, select')).map((el) => {
        const htmlEl = el as HTMLInputElement;
        return {
          tag: htmlEl.tagName.toLowerCase(),
          type: htmlEl.getAttribute('type') ?? '',
          name: htmlEl.getAttribute('name') ?? '',
          id: htmlEl.id ?? '',
          ariaLabel: htmlEl.getAttribute('aria-label') ?? '',
          placeholder: htmlEl.getAttribute('placeholder') ?? '',
          maxLength: htmlEl.maxLength > 0 ? htmlEl.maxLength : null
        };
      });

      const buttons = Array.from(document.querySelectorAll('button, [role="button"]')).map((el) => {
        const htmlEl = el as HTMLButtonElement;
        return {
          text: (htmlEl.innerText ?? '').replace(/\s+/g, ' ').trim().slice(0, 80),
          ariaLabel: htmlEl.getAttribute('aria-label') ?? '',
          type: htmlEl.getAttribute('type') ?? '',
          disabled: Boolean(htmlEl.disabled)
        };
      });

      const links = Array.from(document.querySelectorAll('a[href^="#/"]')).map((el) => ({
        text: (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 80),
        hrefHash: el.getAttribute('href') ?? ''
      }));

      return { currentUrl: location.href, inputs, buttons, links };
    });

    return {
      capturedAt: new Date().toISOString(),
      ...snapshot
    };
  }

  // ---------------------------------------------------------------------------
  // Internal Clean Stock-Chrome Connection & Login
  // ---------------------------------------------------------------------------

  private async ensureConnection(): Promise<ActiveBankConnection> {
    if (this.activeConn) {
      return this.activeConn;
    }

    const sup = this.supervisor as Partial<BrowserSessionSupervisor>;
    if (this.cleanBrowserLauncher) {
      const handle = await this.cleanBrowserLauncher('bcr-george', {
        initialUrl: `${this.baseUrl}/`,
        customBrowserPath: this.customBrowserPath
      });
      const { browser, context, page } = await handle.connectCdp();
      this.activeConn = { kind: 'stock', handle, browser, context, page };
      this.printSuppressed = false;
      return this.activeConn;
    }

    if (typeof sup.launchCleanStockBrowser === 'function') {
      const handle = await sup.launchCleanStockBrowser('bcr-george', {
        initialUrl: `${this.baseUrl}/`,
        customBrowserPath: this.customBrowserPath
      });
      const { browser, context, page } = await handle.connectCdp();
      this.activeConn = { kind: 'stock', handle, browser, context, page };
      this.printSuppressed = false;
      return this.activeConn;
    }

    // Fallback for mocked IBrowserSessionSupervisor in unit tests
    const legacySession = await this.supervisor.launchProfile('bcr-george', {
      customBrowserPath: this.customBrowserPath
    });
    this.activeConn = {
      kind: 'legacy',
      context: legacySession.context,
      page: legacySession.page,
      legacySession
    };
    this.printSuppressed = false;
    return this.activeConn;
  }

  private async installPrintSuppression(context: BrowserContext, page?: Page): Promise<void> {
    if (!this.printSuppressed) {
      await context.addInitScript(() => {
        window.print = () => {};
      });
      this.printSuppressed = true;
    }
    if (page && typeof page.evaluate === 'function') {
      await page
        .evaluate(() => {
          window.print = () => {};
        })
        .catch(() => undefined);
    }
  }

  private async ensureLoggedIn(conn: ActiveBankConnection, georgeUserId: string): Promise<void> {
    const george = this.manifestService.getManifest().george;
    const page = conn.page;

    if (isGeorgePostLoginUrl(page.url())) {
      return;
    }

    const cleanUserId = sanitizeGeorgeUserId(georgeUserId);
    if (!cleanUserId) {
      throw new Error('Codul de utilizator BCR George lipsește sau este invalid.');
    }

    if (conn.kind === 'legacy') {
      await page.goto(this.baseUrl, { waitUntil: 'domcontentloaded' });
      const userIdInput = await findFirstVisible(page, george.loginUserIdInput);
      if (!userIdInput) return;
      await userIdInput.fill(cleanUserId);
      const submitBtn = await findFirstVisible(page, george.loginSubmitButton);
      if (submitBtn) {
        const label = (await submitBtn.innerText().catch(() => '')).trim();
        assertNotBannedAction(label, george.bannedActionTexts);
        await submitBtn.click();
      }
      return;
    }

    // Clean stock Chrome SSO login on login.bcr.ro/users/login
    const loginInputSel = george.loginUsernameInput ?? george.loginUserIdInput?.[0] ?? 'input#usernameInput[name="username"]';
    const loginBtnSel = george.loginContinueButton ?? george.loginSubmitButton?.[0] ?? 'button.username__button';

    // Event-driven wait for either post-login George SPA redirect OR login username input visible.
    // Fast-path: if the input is already visible, do NOT block on waitFor().
    const loginInput = page.locator(loginInputSel).first();
    if (!(await loginInput.isVisible().catch(() => false))) {
      if (typeof loginInput.waitFor === 'function' || typeof page.waitForURL === 'function') {
        const readinessPromises: Array<Promise<unknown>> = [];
        if (typeof loginInput.waitFor === 'function') {
          readinessPromises.push(
            loginInput.waitFor({ state: 'visible', timeout: 20_000 }).catch(() => undefined)
          );
        }
        if (typeof page.waitForURL === 'function') {
          readinessPromises.push(
            page
              .waitForURL((u) => isGeorgePostLoginUrl(u.href), { timeout: 20_000 })
              .catch(() => undefined)
          );
        }
        await Promise.race(readinessPromises);
      } else {
        const readyDeadline = Date.now() + 20_000;
        while (Date.now() < readyDeadline) {
          if (isGeorgePostLoginUrl(page.url())) return;
          const visible = await loginInput.isVisible().catch(() => false);
          if (visible) break;
          await new Promise((r) => setTimeout(r, 200));
        }
      }
    }

    if (isGeorgePostLoginUrl(page.url())) return;

    const userInput = page.locator(loginInputSel).first();
    if (await userInput.isVisible().catch(() => false)) {
      // 1. Event-driven page + async script readiness (zero fixed sleep!)
      await page.waitForLoadState?.('load', { timeout: 15_000 }).catch(() => undefined);
      await page.waitForLoadState?.('networkidle', { timeout: 12_000 }).catch(() => undefined);
      if (typeof page.waitForFunction === 'function') {
        await page
          .waitForFunction(
            (inputSel: string) => {
              const input = document.querySelector(inputSel) as HTMLInputElement | null;
              if (!input || input.disabled || input.readOnly) return false;
              if (document.readyState !== 'complete') return false;
              const scripts = Array.from(document.querySelectorAll('script[src]')) as HTMLScriptElement[];
              return scripts.every((s) => performance.getEntriesByName(s.src).length > 0);
            },
            loginInputSel,
            { timeout: 15_000 }
          )
          .catch(() => undefined);
      }

      // 2. Type sanitized George User ID cleanly (NEVER log cleanUserId!)
      await userInput.click().catch(() => undefined);
      await userInput.fill('').catch(() => undefined);
      if (typeof userInput.pressSequentially === 'function') {
        await userInput.pressSequentially(cleanUserId, { delay: 30 });
      } else {
        await userInput.fill(cleanUserId);
      }

      const continueBtn = page.locator(loginBtnSel).first();
      if (await continueBtn.isVisible().catch(() => false)) {
        const label = (await continueBtn.innerText().catch(() => '')).trim();
        assertNotBannedAction(label, george.bannedActionTexts);

        const actualVal = await userInput.inputValue?.().catch(() => cleanUserId);
        if (actualVal !== cleanUserId) {
          await userInput.fill(cleanUserId).catch(() => undefined);
        }

        // 3. Event-driven Continue button enabled check (zero blind sleep!)
        if (typeof page.waitForFunction === 'function') {
          const enabled = await page
            .waitForFunction(
              (btnSel: string) => {
                const b = document.querySelector(btnSel) as HTMLButtonElement | null;
                if (!b) return false;
                return (
                  !b.disabled &&
                  b.getAttribute('aria-disabled') !== 'true' &&
                  getComputedStyle(b).pointerEvents !== 'none'
                );
              },
              loginBtnSel,
              { timeout: 10_000 }
            )
            .then(() => true)
            .catch(() => false);
          if (!enabled) {
            await userInput.dispatchEvent?.('input').catch(() => undefined);
          }
        } else {
          const enableDeadline = Date.now() + 6_000;
          let nudged = false;
          while (Date.now() < enableDeadline) {
            const disabled = await continueBtn.isDisabled().catch(() => false);
            if (!disabled) break;
            if (!nudged) {
              nudged = true;
              await userInput.dispatchEvent?.('input').catch(() => undefined);
            }
            await new Promise((r) => setTimeout(r, 80));
          }
        }

        // 4. Bring to front, click Continue, and await REAL submit completion event BEFORE detaching CDP!
        await page.bringToFront().catch(() => undefined);
        await conn.handle?.bringToFront?.().catch(() => undefined);

        const submitEvents: Array<Promise<unknown>> = [];
        if (typeof page.waitForResponse === 'function') {
          submitEvents.push(
            page
              .waitForResponse(
                (res) =>
                  /login\.bcr\.ro/i.test(res.url()) && res.request().method() === 'POST',
                { timeout: 12_000 }
              )
              .catch(() => undefined)
          );
        }
        if (typeof userInput.waitFor === 'function') {
          submitEvents.push(
            userInput.waitFor({ state: 'hidden', timeout: 12_000 }).catch(() => undefined)
          );
        }
        if (typeof page.waitForURL === 'function') {
          submitEvents.push(
            page
              .waitForURL((u) => !u.pathname.endsWith('/users/login'), { timeout: 12_000 })
              .catch(() => undefined)
          );
        }

        await continueBtn.click();
        if (submitEvents.length > 0) {
          await Promise.race(submitEvents);
        }
      }
    }

    // Detach CDP so George ID phone biometric approval runs in 100% untouched stock Chrome
    if (conn.handle && conn.browser) {
      await conn.browser.close().catch(() => undefined);
      conn.browser = undefined;

      const pushDeadline = Date.now() + george.pushTimeoutSeconds * 1000;
      let arrived = false;
      while (Date.now() < pushDeadline) {
        if (!conn.handle.isAlive()) {
          throw new Error('Fereastra BCR George a fost închisă înainte de autentificare.');
        }
        const tabs = await conn.handle.listTabs().catch(() => []);
        if (tabs.some((t) => isGeorgePostLoginUrl(t.url))) {
          arrived = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 1200));
      }

      if (!arrived) {
        throw new Error('Aprobarea autentificării în George ID a expirat. Încearcă din nou.');
      }

      const reconnected = await conn.handle.connectCdp();
      conn.browser = reconnected.browser;
      conn.context = reconnected.context;
      conn.page = reconnected.page;
      this.printSuppressed = false;
      await this.installPrintSuppression(conn.context, conn.page);
    }
  }

  // ---------------------------------------------------------------------------
  // Event-Driven Readiness & Safe Modal Helpers
  // ---------------------------------------------------------------------------

  private startTransactionsResponseWait(page: Page, timeoutMs: number): Promise<unknown> | null {
    if (typeof page.waitForResponse !== 'function') return null;
    return page
      .waitForResponse(
        (res) =>
          /transactions|account|statement|movements|orders/i.test(res.url()) &&
          res.request().method() !== 'OPTIONS' &&
          res.status() >= 200 &&
          res.status() < 400,
        { timeout: timeoutMs }
      )
      .catch(() => undefined);
  }

  private async isTransactionListSpinnerActive(page: Page, txListSel: string): Promise<boolean> {
    if (typeof page.evaluate !== 'function') return false;
    return page
      .evaluate((sel: string) => {
        const isVis = (el: Element): boolean => {
          const st = getComputedStyle(el);
          if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) <= 0.05) {
            return false;
          }
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        const spinnerSel =
          '[aria-busy="true"], .spinner, .detail-spinner, .loading, .loading-indicator, [data-cy*="loading"], [data-cy*="spinner"]';
        const scope = document.querySelector(sel) ?? document;
        const spinners = scope.querySelectorAll(spinnerSel);
        for (const sp of Array.from(spinners)) {
          if (isVis(sp)) return true;
        }
        if (scope !== document) {
          const listText = ((scope as HTMLElement).innerText ?? '').toLowerCase();
          if (/se\s+incarca|se\s+încarcă|loading\.\.\./i.test(listText)) {
            return true;
          }
        }
        return false;
      }, txListSel)
      .catch(() => false);
  }

  private async waitForSpinnerHidden(page: Page, timeoutMs: number): Promise<boolean> {
    if (typeof page.waitForFunction !== 'function') return true;
    return page
      .waitForFunction(
        () => {
          const spinners = document.querySelectorAll(
            '[aria-busy="true"], .spinner, .detail-spinner, .loading, .loading-indicator, [data-cy*="loading"], [data-cy*="spinner"]'
          );
          for (const el of Array.from(spinners)) {
            const style = getComputedStyle(el);
            if (
              style.display !== 'none' &&
              style.visibility !== 'hidden' &&
              Number(style.opacity) > 0.05
            ) {
              return false;
            }
          }
          return true;
        },
        undefined,
        { timeout: timeoutMs }
      )
      .then(() => true)
      .catch(() => false);
  }

  private async waitForOverviewReady(page: Page, timeoutMs = 15_000): Promise<void> {
    const george = this.manifestService.getManifest().george;
    const transferActionSel =
      george.overviewNewTransferAction ?? 'a[data-cy="overview-card-main-action"][href*="new-transfer"]';
    const linkSel = george.overviewAccountLinks ?? 'a.g-card-overview-action-default[href^="#/currentAccount/"]';

    if (typeof page.waitForFunction === 'function') {
      await page
        .waitForFunction(
          (args: { primary: string; fallback: string }) => {
            const primaryCount = document.querySelectorAll(args.primary).length;
            const fallbackCount = document.querySelectorAll(args.fallback).length;
            return primaryCount > 0 || fallbackCount > 0;
          },
          { primary: transferActionSel, fallback: linkSel },
          { timeout: timeoutMs }
        )
        .catch(() => undefined);
      await this.waitForSpinnerHidden(page, 5_000);
      return;
    }

    const firstTransferLoc = page.locator(transferActionSel);
    const firstTransfer = typeof firstTransferLoc.first === 'function' ? firstTransferLoc.first() : null;
    if (typeof firstTransfer?.waitFor === 'function') {
      await firstTransfer.waitFor({ state: 'visible', timeout: timeoutMs }).catch(() => undefined);
    }
  }

  private async waitForAccountTransactionsReady(
    page: Page,
    ibanSel: string,
    txListSel: string,
    txResponsePromise: Promise<unknown> | null,
    timeoutMs = 15_000
  ): Promise<TransactionsReadyResult> {
    const domReadyPromise =
      typeof page.waitForFunction === 'function'
        ? page
            .waitForFunction(
              (args: { ibanSel: string; txListSel: string }) => {
                const ibanEl = document.querySelector(args.ibanSel);
                const hasIban = Boolean(ibanEl && /RO\d{2}\s*[A-Z]{4}/i.test(ibanEl.textContent ?? ''));
                const listEl = document.querySelector(args.txListSel);
                if (!hasIban || !listEl) return false;

                const spinners = listEl.querySelectorAll(
                  '[aria-busy="true"], .spinner, .detail-spinner, .loading, .loading-indicator, [data-cy*="loading"], [data-cy*="spinner"]'
                );
                for (const el of Array.from(spinners)) {
                  const style = getComputedStyle(el);
                  if (
                    style.display !== 'none' &&
                    style.visibility !== 'hidden' &&
                    Number(style.opacity) > 0.05
                  ) {
                    return false;
                  }
                }
                const listText = (listEl.textContent ?? '').toLowerCase();
                if (/se\s+incarca|se\s+încarcă|loading\.\.\./i.test(listText)) {
                  return false;
                }
                const hasDrRows = listEl.querySelectorAll('tr[data-cy^="transaction-list-item-DR"]').length > 0;
                const hasEmptyNotice =
                  /nu\s+exist[aă]\s+tranzac|nicio\s+tranzac|f[aă]r[aă]\s+tranzac|no\s+transactions/i.test(
                    listText
                  );
                return hasDrRows || hasEmptyNotice;
              },
              { ibanSel, txListSel },
              { timeout: timeoutMs }
            )
            .then(() => true)
            .catch(() => false)
        : null;

    if (domReadyPromise) {
      // Event-driven: wait for EITHER DOM readiness OR transactions HTTP response, then strictly
      // require domReadyPromise === true (NEVER swallow timeouts!).
      if (txResponsePromise) {
        await Promise.race([domReadyPromise, txResponsePromise]);
      }
      const domReady = await domReadyPromise;
      if (!domReady) {
        return { ready: false, reason: 'timeout' };
      }
      const spinnerGone = await this.waitForSpinnerHidden(page, Math.min(timeoutMs, 10_000));
      if (!spinnerGone) {
        return { ready: false, reason: 'spinner_still_visible' };
      }
      return { ready: true, reason: 'dom_ready' };
    }

    // Fallback for lightweight mock Page stubs without `waitForFunction`
    let fallbackTimedOut = false;
    const waits: Array<Promise<unknown>> = [];
    const ibanContainer = page.locator(ibanSel);
    const ibanLoc = typeof ibanContainer.first === 'function' ? ibanContainer.first() : null;
    if (typeof ibanLoc?.waitFor === 'function') {
      waits.push(
        ibanLoc.waitFor({ state: 'visible', timeout: timeoutMs }).catch(() => {
          fallbackTimedOut = true;
        })
      );
    }
    const txListContainer = page.locator(txListSel);
    const txListLoc = typeof txListContainer.first === 'function' ? txListContainer.first() : null;
    if (typeof txListLoc?.waitFor === 'function') {
      waits.push(
        txListLoc.waitFor({ state: 'visible', timeout: timeoutMs }).catch(() => {
          fallbackTimedOut = true;
        })
      );
    }
    if (txResponsePromise) {
      waits.push(txResponsePromise);
    }
    if (waits.length > 0) {
      await Promise.all(waits);
    }
    if (fallbackTimedOut) {
      return { ready: false, reason: 'timeout' };
    }
    return { ready: true, reason: 'fallback_visible' };
  }

  private async waitForTransferFormReady(
    page: Page,
    selectors: readonly string[],
    timeoutMs = 15_000
  ): Promise<void> {
    if (selectors.length === 0) return;

    const waits = selectors.map((sel) => {
      const container = page.locator(sel);
      const loc = typeof container.first === 'function' ? container.first() : null;
      if (typeof loc?.waitFor === 'function') {
        return loc.waitFor({ state: 'visible', timeout: timeoutMs }).catch(() => undefined);
      }
      return Promise.resolve();
    });
    await Promise.all(waits);

    if (typeof page.waitForFunction === 'function') {
      await page
        .waitForFunction(
          (sels: string[]) =>
            sels.every((sel) => {
              const el = document.querySelector(sel) as HTMLInputElement | HTMLButtonElement | null;
              if (!el) return false;
              const style = getComputedStyle(el);
              if (style.display === 'none' || style.visibility === 'hidden') return false;
              if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
                return !(el as HTMLInputElement).disabled && !(el as HTMLInputElement).readOnly;
              }
              return true;
            }),
          [...selectors],
          { timeout: Math.min(timeoutMs, 10_000) }
        )
        .catch(() => undefined);
    }
    await this.waitForSpinnerHidden(page, 5_000);
  }

  private async handleDuplicateTransferModalIfPresent(
    page: Page,
    bannedActionTexts: readonly string[],
    options?: { allowClickNewTransfer?: boolean }
  ): Promise<{ action: 'none' | 'clicked_new_transfer' | 'abort_duplicate'; modalText?: string }> {
    const allowClickNewTransfer = options?.allowClickNewTransfer !== false;
    const dialogLocs = page.locator('[role="dialog"], .modal, [class*="modal"]');
    const count = (await dialogLocs.count?.().catch(() => 0)) ?? 0;

    for (let i = 0; i < count; i++) {
      const dialog = dialogLocs.nth(i);
      if (!(await dialog.isVisible?.().catch(() => false))) continue;
      const modalText = (await dialog.innerText?.().catch(() => '')) ?? '';
      const kind = classifyContinueTransferModal(modalText);
      if (kind === 'none') continue;

      if (kind === 'executed_duplicate' || !allowClickNewTransfer) {
        this.onLog?.('warn', 'BCR George duplicate/continue warning detected — stopping safely without clicking.');
        return { action: 'abort_duplicate', modalText };
      }

      // kind === 'unsigned_open_draft': click ONLY "Transfer nou" (NEVER "Modifica transfer"!)
      const buttons = dialog.locator('button, [role="button"]');
      const btnCount = (await buttons.count?.().catch(() => 0)) ?? 0;
      for (let j = 0; j < btnCount; j++) {
        const btn = buttons.nth(j);
        if (!(await btn.isVisible?.().catch(() => false))) continue;
        const label = ((await btn.innerText?.().catch(() => '')) ?? '').replace(/\s+/g, ' ').trim();
        if (/^transfer\s+nou$/i.test(stripDiacritics(label))) {
          assertNotBannedAction(label, bannedActionTexts);
          await btn.click();
          if (typeof dialog.waitFor === 'function') {
            await dialog.waitFor({ state: 'hidden', timeout: 10_000 }).catch(() => undefined);
          }
          this.onLog?.('info', 'Handled unsigned open draft modal ("Continua transferul") by selecting "Transfer nou".');
          return { action: 'clicked_new_transfer', modalText };
        }
      }

      // Could not find safe "Transfer nou" button -> fail safe!
      return { action: 'abort_duplicate', modalText };
    }

    return { action: 'none' };
  }

  private async tryClickViewTransactionsButton(
    page: Page,
    bannedActionTexts: readonly string[]
  ): Promise<boolean> {
    const candidates = page.locator('button, a[role="button"], a[href*="/transactions"]');
    const count = (await candidates.count?.().catch(() => 0)) ?? 0;
    for (let i = 0; i < count; i++) {
      const el = candidates.nth(i);
      if (!(await el.isVisible?.().catch(() => false))) continue;
      const lbl = stripDiacritics(((await el.innerText?.().catch(() => '')) ?? '').replace(/\s+/g, ' ').trim());
      if (/^vezi\s+lista\s+(?:de\s+)?tranzactii$/i.test(lbl)) {
        assertNotBannedAction(lbl, bannedActionTexts);
        const navWait =
          typeof page.waitForURL === 'function'
            ? page
                .waitForURL(
                  (u) =>
                    /\/currentAccount\/[^/]+\/transactions/i.test(u.href) ||
                    (u.href.includes('#/orders') && !/\/orders\/(sign|print)\//i.test(u.href)),
                  { timeout: 5_000 }
                )
                .catch(() => undefined)
            : Promise.resolve();
        await el.click();
        await navWait;
        return true;
      }
    }
    return false;
  }

  // ---------------------------------------------------------------------------
  // Account Discovery & Transaction Reading
  // ---------------------------------------------------------------------------

  private async collectOverviewAccounts(page: Page): Promise<DiscoveredGeorgeAccount[]> {
    const george = this.manifestService.getManifest().george;
    await page.goto(`${this.baseUrl}/#/overview`, { waitUntil: 'domcontentloaded' });
    await this.waitForOverviewReady(page, 15_000);

    // 1. Prefer ONLY transfer-capable accounts carrying the `Transfer nou` action link
    // (automatically excludes junior-top-up, credit cards, insurance, loans, deposits).
    const transferActionSel =
      george.overviewNewTransferAction ?? 'a[data-cy="overview-card-main-action"][href*="new-transfer"]';
    const transferLinks = page.locator(transferActionSel);
    const transferCount = await transferLinks.count().catch(() => 0);

    const accountIds: string[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < transferCount; i++) {
      const href = await transferLinks.nth(i).getAttribute('href').catch(() => null);
      const id = extractTransferAccountIdFromHref(href);
      if (id && !seen.has(id)) {
        seen.add(id);
        accountIds.push(id);
      }
    }

    // 2. Fallback to overview currentAccount links ONLY if no `new-transfer` link exists
    if (accountIds.length === 0) {
      const linkSel = george.overviewAccountLinks ?? 'a.g-card-overview-action-default[href^="#/currentAccount/"]';
      const links = page.locator(linkSel);
      const count = await links.count().catch(() => 0);
      for (let i = 0; i < count; i++) {
        const href = await links.nth(i).getAttribute('href').catch(() => null);
        const id = extractCurrentAccountIdFromHref(href);
        if (id && !seen.has(id)) {
          seen.add(id);
          accountIds.push(id);
        }
      }
    }

    const aliasSel = george.accountAlias ?? '[data-cy="layout-product-info-alias"]';
    const ibanSel = george.accountIban?.[0] ?? '[data-cy="layout-product-info-product-identifier"]';
    const amountSel = george.accountMainAmount ?? george.accountBalance?.[0] ?? '[data-cy="layout-product-info-main-amount"]';
    const txListSel = george.transactionList ?? 'div[data-cy="transaction-list"]';

    const results: DiscoveredGeorgeAccount[] = [];
    for (const accountId of accountIds) {
      const txRespPromise = this.startTransactionsResponseWait(page, this.txHistoryTimeoutMs);
      await page.goto(`${this.baseUrl}/#/currentAccount/${encodeURIComponent(accountId)}/transactions`, {
        waitUntil: 'domcontentloaded'
      });
      await this.waitForAccountTransactionsReady(page, ibanSel, txListSel, txRespPromise, this.txHistoryTimeoutMs);

      const ibanText = await page.locator(ibanSel).first().innerText().catch(() => '');
      const ibanMatch = /RO\d{2}\s*[A-Z]{4}(?:\s*[A-Z0-9]{4}){4}/i.exec(ibanText);
      if (!ibanMatch?.[0]) continue;
      const iban = normalizeIban(ibanMatch[0]);

      const aliasText = (await page.locator(aliasSel).first().innerText().catch(() => '')).trim();
      const amountText = (await page.locator(amountSel).first().innerText().catch(() => '')).trim();
      const currencyMatch = /\b(RON|EUR|USD|GBP|CHF)\b/i.exec(amountText);
      const currency = currencyMatch?.[1]?.toUpperCase() ?? 'RON';

      let availableBalanceBani: string | null = null;
      if (amountText) {
        try {
          availableBalanceBani = baniToString(parseDashboardAmountToBani(amountText));
        } catch {
          availableBalanceBani = null;
        }
      }

      this.lastVisitedTxAccountId = accountId;
      this.accountIdByIban.set(iban, accountId);
      results.push({
        accountId,
        iban,
        label: aliasText || 'Cont curent BCR',
        currency,
        availableBalanceBani,
        isDefault: false
      });
    }

    return results;
  }

  private async readCurrentAccountBalance(page: Page, waitVisible = false): Promise<string | null> {
    const george = this.manifestService.getManifest().george;
    const sel = george.accountMainAmount ?? george.accountBalance?.[0] ?? '[data-cy="layout-product-info-main-amount"]';
    const loc = page.locator(sel).first();
    if (waitVisible && typeof loc?.waitFor === 'function') {
      await loc.waitFor({ state: 'visible', timeout: 5_000 }).catch(() => undefined);
    }
    const text = (await loc.innerText().catch(() => '')).trim();
    if (!text) return null;
    try {
      return baniToString(parseDashboardAmountToBani(text));
    } catch {
      return null;
    }
  }

  private async readDebitTransactionIds(page: Page): Promise<string[]> {
    const george = this.manifestService.getManifest().george;
    const rowSel = george.debitTransactionRow ?? 'tr[data-cy^="transaction-list-item-DR"]';
    const rows = page.locator(rowSel);
    const count = await rows.count().catch(() => 0);
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      const dataCy = await rows.nth(i).getAttribute('data-cy').catch(() => null);
      const id = extractDrIdFromDataCy(dataCy);
      if (id) ids.push(id);
    }
    return ids;
  }

  private async readFailedOrderRows(page: Page): Promise<string[]> {
    const sel = this.manifestService.getManifest().george.failedOrdersList ?? '[data-cy="failed-orders-list"]';
    const container = page.locator(sel).first();
    if (!(await container.isVisible().catch(() => false))) return [];

    // Isolate individual row elements so row 1's reference never crosses into row 2's amount.
    if (typeof container.locator === 'function') {
      const rowLoc = container.locator('tr, li, [role="listitem"], [data-cy*="order"], [data-cy*="transaction"]');
      const count = await rowLoc.count().catch(() => 0);
      if (count > 0) {
        const rows: string[] = [];
        for (let i = 0; i < count; i++) {
          const text = (await rowLoc.nth(i).innerText().catch(() => '')).trim();
          if (text) rows.push(text);
        }
        return rows;
      }
    }

    // Fail closed if container cannot expose isolated rows — never return a multi-row blob!
    return [];
  }

  private async findMatchingNewDebitTransaction(
    page: Page,
    preSubmitIds: readonly string[],
    expected: {
      paymentReference: string;
      amountBani: string;
      destinationIban?: string;
      beneficiaryName?: string;
      submittedAt?: string | null;
    },
    opts?: { allowUnlabeledCollapsedRow?: boolean }
  ): Promise<
    | { kind: 'unique'; drId: string; rowText: string; rowStatus: BankStatusKind }
    | { kind: 'none' }
    | { kind: 'ambiguous'; count: number }
  > {
    const george = this.manifestService.getManifest().george;
    const rowSel = george.debitTransactionRow ?? 'tr[data-cy^="transaction-list-item-DR"]';
    const rows = page.locator(rowSel);
    const count = await rows.count().catch(() => 0);
    const matches: Array<{ drId: string; rowText: string; rowStatus: BankStatusKind }> = [];

    for (let i = 0; i < count; i++) {
      const row = rows.nth(i);
      const dataCy = await row.getAttribute('data-cy').catch(() => null);
      const drId = extractDrIdFromDataCy(dataCy);
      if (!drId || preSubmitIds.includes(drId)) continue;

      const text = await row.innerText().catch(() => '');
      const rowStatus = classifyBankStatusText(text);
      const matched = matchDebitTransactionRow(
        text,
        {
          paymentReference: expected.paymentReference,
          amountBani: expected.amountBani,
          // Collapsed DR rows in George omit destination IBAN / beneficiary; pass them ONLY when
          // strict row verification is required (when allowUnlabeledCollapsedRow is not set).
          ...(opts?.allowUnlabeledCollapsedRow
            ? {}
            : {
                destinationIban: expected.destinationIban,
                beneficiaryName: expected.beneficiaryName
              }),
          submittedAt: expected.submittedAt ?? null
        },
        opts
      );

      // P0.2: NEVER silently drop a DR row whose status is 'În curs de procesare' (pending_unsigned)!
      // Detect processing candidates directly by exact ref + debit amount + time window
      // (excluding negative_rejected) so failedMatch is blocked and modal/recheck runs safely.
      const isProcessingCandidate =
        !matched &&
        Boolean(opts?.allowUnlabeledCollapsedRow) &&
        rowStatus === 'pending_unsigned' &&
        hasExactBoundedReference(text, expected.paymentReference) &&
        hasExactDebitRonAmount(text, expected.amountBani) &&
        (!expected.submittedAt || matchesTimeWindow(text, { submittedAt: expected.submittedAt }));

      if (matched || isProcessingCandidate) {
        matches.push({ drId, rowText: text, rowStatus });
      }
    }

    if (matches.length === 1 && matches[0]) {
      return {
        kind: 'unique',
        drId: matches[0].drId,
        rowText: matches[0].rowText,
        rowStatus: matches[0].rowStatus
      };
    }
    if (matches.length > 1) {
      this.onLog?.(
        'warn',
        `Ambiguous debit transaction match (${matches.length} candidates) — refusing automatic confirmation.`
      );
      return { kind: 'ambiguous', count: matches.length };
    }
    return { kind: 'none' };
  }

  private describeModalFailureRo(diagnosticCode: string): string {
    switch (diagnosticCode) {
      case 'MODAL_STATUS_PROCESSING':
      case 'BANK_STILL_PROCESSING_TIMEOUT':
        return 'Plata apare încă în curs de procesare în BCR George. Nu retrimite plata — încearcă «Verifică starea» mai târziu.';
      case 'MODAL_STATUS_REJECTED':
        return 'Fereastra oficială BCR indică o respingere sau anulare a tranzacției. Nu retrimite plata automat — verifică din «Verifică starea».';
      case 'MODAL_STATUS_CONTRADICTORY':
        return 'Fereastra oficială BCR afișează stări contradictorii. Tranzacția rămâne blocată pentru verificare manuală.';
      case 'MODAL_NOT_UNIQUE':
        return 'Au apărut mai multe ferestre de detalii simultan în BCR George, așa că nu pot confirma tranzacția automat.';
      case 'MODAL_INCOMPLETE':
        return 'Fereastra de detalii BCR George nu s-a încărcat complet în timpul de siguranță. Nu retrimite plata — încearcă «Verifică starea».';
      case 'MODAL_EMPTY':
        return 'Fereastra de detalii BCR George nu a afișat conținut verificabil. Tranzacția rămâne blocată în siguranță.';
      case 'ROW_PRINT_BUTTON_AMBIGUOUS':
        return 'Nu am putut izola butonul de printare strict pentru tranzacția găsită. Verifică manual în BCR George.';
      case 'MODAL_STATUS_UNKNOWN':
        return 'Starea afișată în fereastra oficială BCR nu a putut fi clasificată cu certitudine. Verifică manual înainte de a relua.';
      case 'MODAL_DATE_MISSING':
        return 'Fereastra oficială BCR nu afișează data tranzacției, așa că nu pot confirma plata automat. Verifică manual în BCR George.';
      default:
        return 'Am găsit o tranzacție candidată, însă verificarea datelor din fereastra oficială BCR a eșuat. Nu retrimite plata — verifică mai întâi din butonul «Verifică starea».';
    }
  }

  private async tryCaptureOfficialServerPdf(
    conn: ActiveBankConnection,
    input: {
      accountId: string;
      sourceIban: string;
      destinationIban: string;
      beneficiaryName?: string;
      amountBani: string;
      paymentReference: string;
      submittedAt?: string | null;
      preSubmitTxIds: readonly string[];
      stagingPdfPath: string;
    }
  ): Promise<
    | {
        kind: 'confirmed';
        drId: string;
        pdfPath: string | null;
        sizeBytes: number;
        modalDomVerified: boolean;
        proofCaptureMethod?: GeorgeProofCaptureMethod;
        bankTransactionDate: string | null;
        bankVerifiedAt: string;
        bankStatusEvidence: BankStatusEvidence | null;
        bankPrintedReference?: string | null;
        sourceHolderName?: string | null;
        pdfErrorMessageRo?: string;
      }
    | {
        kind: 'ambiguous_or_unverified';
        drId?: string;
        errorCode: string;
        messageRo: string;
      }
    | null
  > {
    const george = this.manifestService.getManifest().george;
    const page = conn.page;
    const txUrl = `${this.baseUrl}/#/currentAccount/${encodeURIComponent(input.accountId)}/transactions`;
    const liveIbanSel = george.accountIban?.[0] ?? '[data-cy="layout-product-info-product-identifier"]';
    const txListSel = george.transactionList ?? 'div[data-cy="transaction-list"]';
    const deadline = Date.now() + this.officialPdfPollMs;
    let firstAttempt = true;
    let needRefresh = false;
    let processingChecks = 0;
    let modalEmptyRetries = 0;

    while (Date.now() < deadline) {
      const remainingBeforeLoadMs = Math.max(0, deadline - Date.now());
      const waitBudgetMs = Math.max(100, Math.min(this.txHistoryTimeoutMs, remainingBeforeLoadMs));
      const alreadyOnTxPage = new RegExp(
        `/currentAccount/${input.accountId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/transactions`,
        'i'
      ).test(page.url());

      const txLoadStart = startMonotonicTimer();
      let historyReady: TransactionsReadyResult;
      if (needRefresh && alreadyOnTxPage && (await this.isTransactionListSpinnerActive(page, txListSel))) {
        needRefresh = false;
      }
      if (needRefresh || !alreadyOnTxPage) {
        const txRespPromise = this.startTransactionsResponseWait(page, waitBudgetMs);
        if (needRefresh && typeof page.reload === 'function') {
          await page.reload({ waitUntil: 'domcontentloaded' }).catch(async () => {
            await page.goto(txUrl, { waitUntil: 'domcontentloaded' });
          });
          needRefresh = false;
        } else {
          await page.goto(txUrl, { waitUntil: 'domcontentloaded' });
          needRefresh = false;
        }
        historyReady = await this.waitForAccountTransactionsReady(
          page,
          liveIbanSel,
          txListSel,
          txRespPromise,
          waitBudgetMs
        );
      } else {
        // Already on /transactions (including after a timeout while still spinning):
        // keep waiting on the SAME page instead of aborting the in-flight load with reload().
        historyReady = await this.waitForAccountTransactionsReady(
          page,
          liveIbanSel,
          txListSel,
          null,
          waitBudgetMs
        );
      }
      this.emitStageMetric(
        firstAttempt ? 'bank_tx_history_load' : 'bank_tx_history_recheck',
        txLoadStart,
        historyReady.ready ? 'ok' : 'timeout',
        historyReady.ready ? 'TX_HISTORY_READY' : 'TX_HISTORY_LOAD_TIMEOUT'
      );
      firstAttempt = false;

      if (!historyReady.ready) {
        // Never trigger reload while the page spinner is still active!
        needRefresh = false;
        const remainingMs = Math.max(0, deadline - Date.now());
        if (remainingMs <= 0) break;
        await new Promise((r) => setTimeout(r, Math.min(remainingMs, Math.max(this.settleDelayMs, 100))));
        continue;
      }

      const failedRows = await this.readFailedOrderRows(page);
      const failedMatch = matchFailedOrderRows(failedRows, {
        paymentReference: input.paymentReference,
        amountBani: input.amountBani,
        submittedAt: input.submittedAt ?? null,
        strictOnOrAfterSubmittedDay: true
      });
      if (
        failedMatch.kind === 'unique' &&
        isFailedRowUniquelyLinkedToAttempt(failedMatch.matchedRow, input.submittedAt ?? null)
      ) {
        return {
          kind: 'ambiguous_or_unverified',
          errorCode: 'FAILED_ORDER_LISTED',
          messageRo:
            'Transferul apare în lista de ordine respinse din BCR George. Nu retrimite plata automat — verifică din «Verifică starea».'
        };
      }

      const drMatch = await this.findMatchingNewDebitTransaction(
        page,
        input.preSubmitTxIds,
        {
          paymentReference: input.paymentReference,
          amountBani: input.amountBani,
          destinationIban: input.destinationIban,
          beneficiaryName: input.beneficiaryName,
          submittedAt: input.submittedAt ?? null
        },
        { allowUnlabeledCollapsedRow: true }
      );

      if (drMatch.kind === 'ambiguous') {
        return {
          kind: 'ambiguous_or_unverified',
          errorCode: 'DR_MATCH_AMBIGUOUS',
          messageRo:
            'Am găsit mai multe tranzacții candidate în istoricul BCR George. Nu retrimite plata — verifică mai întâi din butonul «Verifică starea».'
        };
      }

      if (drMatch.kind === 'unique') {
        const drId = drMatch.drId;
        // P0.2: NEVER confirm while the live transaction-list row itself displays 'În curs de procesare'!
        if (drMatch.rowStatus === 'pending_unsigned') {
          processingChecks++;
          if (processingChecks <= this.maxProcessingRechecks && Date.now() < deadline) {
            needRefresh = true;
            await new Promise((r) => setTimeout(r, Math.min(Math.max(this.settleDelayMs, 50), 1_500)));
            continue;
          }
          return {
            kind: 'ambiguous_or_unverified',
            drId,
            errorCode: 'BANK_STILL_PROCESSING_TIMEOUT',
            messageRo: this.describeModalFailureRo('BANK_STILL_PROCESSING_TIMEOUT')
          };
        }

        const expectedModal = {
          sourceIban: input.sourceIban,
          destinationIban: input.destinationIban,
          amountBani: input.amountBani,
          paymentReference: input.paymentReference,
          submittedAt: input.submittedAt ?? null
        };
        let lastErr: unknown = null;
        let retryProcessingOuter = false;
        for (let attempt = 1; attempt <= 2; attempt++) {
          try {
            const downloaded = await this.inspectOfficialDrModal(conn, {
              drId,
              expectedModal,
              stagingPdfPath: input.stagingPdfPath,
              downloadPdf: true
            });
            if (downloaded.kind === 'modal_unverified') {
              const isProcessingCandidate = downloaded.diagnosticCode === 'MODAL_STATUS_PROCESSING';
              // Bounded read-only re-check ONLY when the transaction matches strictly but is still processing
              if (isProcessingCandidate) {
                processingChecks++;
                if (processingChecks <= this.maxProcessingRechecks && Date.now() < deadline) {
                  await new Promise((r) => setTimeout(r, Math.min(Math.max(this.settleDelayMs, 50), 1_500)));
                  retryProcessingOuter = true;
                  break; // break inner attempt loop to reload /transactions read-only in outer loop
                }
                return {
                  kind: 'ambiguous_or_unverified',
                  drId,
                  errorCode: 'BANK_STILL_PROCESSING_TIMEOUT',
                  messageRo: this.describeModalFailureRo('BANK_STILL_PROCESSING_TIMEOUT')
                };
              }

              // Allow 1 clean read-only retry on MODAL_EMPTY or MODAL_INCOMPLETE right after George ID approval
              if (
                (downloaded.diagnosticCode === 'MODAL_EMPTY' ||
                  downloaded.diagnosticCode === 'MODAL_INCOMPLETE') &&
                modalEmptyRetries < 1 &&
                Date.now() < deadline
              ) {
                modalEmptyRetries++;
                if (typeof page.keyboard?.press === 'function') {
                  await page.keyboard.press('Escape').catch(() => undefined);
                }
                await new Promise((r) => setTimeout(r, Math.min(Math.max(this.settleDelayMs, 80), 1_500)));
                retryProcessingOuter = true;
                break;
              }

              // Any other verification failure -> NEVER confirm and NEVER fall back to #/orders!
              return {
                kind: 'ambiguous_or_unverified',
                drId,
                errorCode: downloaded.diagnosticCode || 'MODAL_VERIFICATION_FAILED',
                messageRo: this.describeModalFailureRo(downloaded.diagnosticCode)
              };
            }
            return {
              kind: 'confirmed',
              drId,
              pdfPath: downloaded.pdfPath,
              sizeBytes: downloaded.sizeBytes,
              modalDomVerified: downloaded.modalDomVerified,
              proofCaptureMethod: downloaded.proofCaptureMethod,
              bankTransactionDate: downloaded.bankTransactionDate,
              bankVerifiedAt: downloaded.bankVerifiedAt,
              bankStatusEvidence: downloaded.bankStatusEvidence,
              bankPrintedReference: downloaded.bankPrintedReference ?? null,
              sourceHolderName: downloaded.sourceHolderName ?? null,
              ...(downloaded.pdfErrorMessageRo ? { pdfErrorMessageRo: downloaded.pdfErrorMessageRo } : {})
            };
          } catch (err) {
            lastErr = err;
            this.onLog?.(
              'warn',
              `Official modal inspection attempt ${attempt}/2 failed for ${drId}`
            );
            if (attempt < 2 && Date.now() < deadline) {
              if (typeof page.keyboard?.press === 'function') {
                await page.keyboard.press('Escape').catch(() => undefined);
              }
              continue;
            }
          }
        }

        // If we broke out of the inner loop specifically to re-check a processing transaction, continue outer loop!
        if (retryProcessingOuter && lastErr === null) {
          needRefresh = true;
          continue;
        }

        // Modal verification did NOT complete cleanly — refuse confirmation and block #/orders fallback!
        this.onLog?.('error', 'Official modal verification exhausted retries for candidate.');
        return {
          kind: 'ambiguous_or_unverified',
          drId,
          errorCode: 'MODAL_VERIFICATION_FAILED',
          messageRo: this.describeModalFailureRo('MODAL_VERIFICATION_FAILED')
        };
      }

      // Event-driven wait for a new DR row to appear before triggering another reload
      const rowSel = george.debitTransactionRow ?? 'tr[data-cy^="transaction-list-item-DR"]';
      const remainingMs = Math.max(0, deadline - Date.now());
      if (remainingMs <= 0) break;
      const waitSliceMs = Math.min(remainingMs, 5_000);
      if (typeof page.waitForFunction === 'function') {
        const appearedWithoutReload = await page
          .waitForFunction(
            (args: { rowSel: string; preIds: string[] }) => {
              const rows = Array.from(document.querySelectorAll(args.rowSel));
              return rows.some((r) => {
                const cy = r.getAttribute('data-cy') ?? '';
                const m = /transaction-list-item-(DR[A-Z0-9_-]+)/i.exec(cy);
                return Boolean(m?.[1] && !args.preIds.includes(m[1]));
              });
            },
            { rowSel, preIds: [...input.preSubmitTxIds] },
            { timeout: waitSliceMs }
          )
          .then(() => true)
          .catch(() => false);
        needRefresh = !appearedWithoutReload;
      } else {
        await new Promise((r) => setTimeout(r, Math.min(waitSliceMs, this.settleDelayMs || 250)));
        needRefresh = true;
      }
    }

    return null;
  }

  private async downloadOfficialPdfForKnownDrId(
    conn: ActiveBankConnection,
    accountId: string,
    drId: string,
    stagingPdfPath: string,
    expectedModal: {
      sourceIban: string;
      destinationIban: string;
      amountBani: string;
      paymentReference: string;
      submittedAt?: string | null;
    } | null
  ): Promise<{
    pdfPath: string;
    sizeBytes: number;
    modalDomVerified: boolean;
    proofCaptureMethod?: GeorgeProofCaptureMethod;
    bankTransactionDate: string | null;
    bankVerifiedAt: string;
    bankStatusEvidence: BankStatusEvidence | null;
    bankPrintedReference?: string | null;
    sourceHolderName?: string | null;
  } | null> {
    const george = this.manifestService.getManifest().george;
    const txUrl = `${this.baseUrl}/#/currentAccount/${encodeURIComponent(accountId)}/transactions`;
    const liveIbanSel = george.accountIban?.[0] ?? '[data-cy="layout-product-info-product-identifier"]';
    const txListSel = george.transactionList ?? 'div[data-cy="transaction-list"]';
    const txRespPromise = this.startTransactionsResponseWait(conn.page, this.txHistoryTimeoutMs);
    await conn.page.goto(txUrl, { waitUntil: 'domcontentloaded' });
    const historyReady = await this.waitForAccountTransactionsReady(
      conn.page,
      liveIbanSel,
      txListSel,
      txRespPromise,
      this.txHistoryTimeoutMs
    );
    if (!historyReady.ready) {
      throw new Error('Istoricul tranzacțiilor BCR George nu s-a încărcat complet în timpul de siguranță.');
    }

    const row = conn.page.locator(`tr[data-cy="transaction-list-item-${drId}"]`).first();
    if (typeof row.waitFor === 'function') {
      await row.waitFor({ state: 'visible', timeout: 10_000 }).catch(() => undefined);
    }
    if (!(await row.isVisible().catch(() => false))) return null;

    const downloaded = await this.inspectOfficialDrModal(conn, {
      drId,
      expectedModal,
      stagingPdfPath,
      downloadPdf: true
    });
    if (downloaded.kind === 'modal_unverified') {
      throw new Error(`Verificarea ferestrei oficiale BCR a eșuat (${downloaded.diagnosticCode}: ${downloaded.reason}).`);
    }
    if (!downloaded.pdfPath) {
      throw downloaded.rawError instanceof Error
        ? downloaded.rawError
        : new Error(downloaded.pdfErrorMessageRo ?? `Descărcarea PDF-ului oficial BCR a eșuat pentru ${drId}.`);
    }
    return {
      pdfPath: downloaded.pdfPath,
      sizeBytes: downloaded.sizeBytes,
      modalDomVerified: downloaded.modalDomVerified,
      proofCaptureMethod: downloaded.proofCaptureMethod,
      bankTransactionDate: downloaded.bankTransactionDate,
      bankVerifiedAt: downloaded.bankVerifiedAt,
      bankStatusEvidence: downloaded.bankStatusEvidence,
      bankPrintedReference: downloaded.bankPrintedReference ?? null,
      sourceHolderName: downloaded.sourceHolderName ?? null
    };
  }

  /**
   * Locates the Print button strictly scoped to the target DR transaction row:
   * 1. Inside `tr[data-cy="transaction-list-item-<drId>"]` itself
   * 2. Inside its immediate expanded non-DR detail sibling `<tr>`
   * 3. Inside an enclosing single-DR wrapper (no other DR row inside)
   * 4. Mock-page fallback ONLY when global visible count === 1 (never blind `.first()`!)
   */
  private async locatePrintButtonForDrRow(
    page: Page,
    drId: string,
    printBtnSel: string
  ): Promise<{ ok: true; button: ReturnType<Page['locator']> } | { ok: false; code: string }> {
    assertNotBannedSelector(printBtnSel, this.manifestService.getManifest().george.transactionRedoButtonBanned);

    const hasEvaluate = typeof page.evaluate === 'function';
    if (hasEvaluate) {
      // Tag the exact row-scoped button in DOM via a unique temporary data attribute so Playwright
      // clicks ONLY the button owned by `drId`, even when other DR rows are expanded first!
      const scopedAttr = 'data-um-target-print';
      const deadline = Date.now() + this.modalWaitTimeoutMs;
      while (Date.now() < deadline) {
        const probe = await page
          .evaluate(
            (args: { drId: string; printBtnSel: string; scopedAttr: string }) => {
              document.querySelectorAll(`[${args.scopedAttr}]`).forEach((el) => el.removeAttribute(args.scopedAttr));
              const isVisible = (el: Element): boolean => {
                const st = getComputedStyle(el);
                if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) <= 0.05) return false;
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              };
              const isBtnReady = (el: Element): boolean => {
                if (!isVisible(el)) return false;
                const b = el as HTMLButtonElement;
                return !b.disabled && b.getAttribute('aria-disabled') !== 'true';
              };
              const detailSpinnerSel =
                '[aria-busy="true"], .spinner, .detail-spinner, .loading, .loading-indicator, [data-cy*="loading"], [data-cy*="spinner"]';
              const hasVisibleSpinner = (container: Element): boolean => {
                const spinners = container.querySelectorAll(detailSpinnerSel);
                for (const sp of Array.from(spinners)) {
                  if (isVisible(sp)) return true;
                }
                return false;
              };

              const isRowBoundary = (el: Element): boolean => {
                const cy = el.getAttribute('data-cy') ?? '';
                if (/^transaction-list-item-/i.test(cy)) return true;
                if (el.querySelector('th')) return true;
                const cls = (typeof el.className === 'string' ? el.className : '').toLowerCase();
                if (/(?:date-group|group-header|section-header|separator|divider|day-header)/i.test(cls)) {
                  return true;
                }
                if (el.getAttribute('role') === 'separator') return true;
                if (el.hasAttribute('data-group') || el.hasAttribute('data-date-group')) return true;
                return false;
              };

              const rows = document.querySelectorAll(`tr[data-cy="transaction-list-item-${args.drId}"]`);
              if (rows.length !== 1) return { status: rows.length === 0 ? 'missing_row' : 'ambiguous_row' };
              const row = rows[0]!;

              // Wait while target row or any expanded detail sibling still displays a spinner
              if (hasVisibleSpinner(row)) return { status: 'loading' };
              let checkSib = row.nextElementSibling;
              while (checkSib) {
                if (isRowBoundary(checkSib)) break;
                if (hasVisibleSpinner(checkSib)) return { status: 'loading' };
                if (checkSib.tagName !== 'TR') break;
                checkSib = checkSib.nextElementSibling;
              }

              const collectScoped = (): Element[] => {
                // 1. Direct descendant of DR row
                const inside = Array.from(row.querySelectorAll(args.printBtnSel)).filter(isVisible);
                if (inside.length > 0) return inside;

                // 2. Immediate non-boundary detail sibling row(s)
                const siblingButtons: Element[] = [];
                let sib = row.nextElementSibling;
                while (sib) {
                  if (isRowBoundary(sib)) break;
                  const found = Array.from(sib.querySelectorAll(args.printBtnSel)).filter(isVisible);
                  siblingButtons.push(...found);
                  if (sib.tagName !== 'TR') break;
                  sib = sib.nextElementSibling;
                }
                if (siblingButtons.length > 0) return siblingButtons;

                // 3. Enclosing wrapper containing strictly this single transaction item row
                let p: HTMLElement | null = row.parentElement;
                while (p && p !== document.body && p.tagName !== 'TBODY' && p.tagName !== 'TABLE') {
                  if (p.querySelectorAll('tr[data-cy^="transaction-list-item-"]').length === 1) {
                    if (hasVisibleSpinner(p)) return [];
                    const wrapped = Array.from(p.querySelectorAll(args.printBtnSel)).filter(isVisible);
                    if (wrapped.length > 0) return wrapped;
                  }
                  p = p.parentElement;
                }
                return [];
              };

              const scoped = collectScoped();
              if (scoped.length > 1) return { status: 'ambiguous_btn' };
              if (scoped.length === 1) {
                const btn = scoped[0]!;
                if (!isBtnReady(btn)) return { status: 'loading' };
                btn.setAttribute(args.scopedAttr, args.drId);
                return { status: 'found' };
              }
              return { status: 'loading' };
            },
            { drId, printBtnSel, scopedAttr }
          )
          .catch(() => ({ status: 'error' }));

        if (probe.status === 'found') {
          return { ok: true, button: page.locator(`[${scopedAttr}="${drId}"]`).first() };
        }
        if (probe.status === 'ambiguous_btn' || probe.status === 'ambiguous_row') {
          return { ok: false, code: 'ROW_PRINT_BUTTON_AMBIGUOUS' };
        }
        if (probe.status === 'error') {
          break;
        }
        if (typeof page.waitForFunction === 'function') {
          await page
            .waitForFunction(
              (args: { drId: string; printBtnSel: string }) => {
                const isVis = (el: Element): boolean => {
                  const st = getComputedStyle(el);
                  if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) <= 0.05) return false;
                  const r = el.getBoundingClientRect();
                  return r.width > 0 && r.height > 0;
                };
                const isRowBoundary = (el: Element): boolean => {
                  const cy = el.getAttribute('data-cy') ?? '';
                  if (/^transaction-list-item-/i.test(cy)) return true;
                  if (el.querySelector('th')) return true;
                  const cls = (typeof el.className === 'string' ? el.className : '').toLowerCase();
                  if (/(?:date-group|group-header|section-header|separator|divider|day-header)/i.test(cls)) {
                    return true;
                  }
                  if (el.getAttribute('role') === 'separator') return true;
                  if (el.hasAttribute('data-group') || el.hasAttribute('data-date-group')) return true;
                  return false;
                };
                const spinnerSel =
                  '[aria-busy="true"], .spinner, .detail-spinner, .loading, .loading-indicator, [data-cy*="loading"], [data-cy*="spinner"]';
                const row = document.querySelector(`tr[data-cy="transaction-list-item-${args.drId}"]`);
                if (!row) return false;
                if (Array.from(row.querySelectorAll(spinnerSel)).some(isVis)) return false;
                let sib = row.nextElementSibling;
                while (sib) {
                  if (isRowBoundary(sib)) break;
                  if (Array.from(sib.querySelectorAll(spinnerSel)).some(isVis)) return false;
                  const b = sib.querySelector(args.printBtnSel) as HTMLButtonElement | null;
                  if (b && isVis(b) && !b.disabled && b.getAttribute('aria-disabled') !== 'true') return true;
                  if (sib.tagName !== 'TR') break;
                  sib = sib.nextElementSibling;
                }
                const insideBtn = row.querySelector(args.printBtnSel) as HTMLButtonElement | null;
                return Boolean(
                  insideBtn && isVis(insideBtn) && !insideBtn.disabled && insideBtn.getAttribute('aria-disabled') !== 'true'
                );
              },
              { drId, printBtnSel },
              { timeout: Math.min(250, Math.max(50, deadline - Date.now())) }
            )
            .catch(() => undefined);
        } else {
          await new Promise((r) => setTimeout(r, 40));
        }
      }
      return { ok: false, code: 'ROW_PRINT_BUTTON_TIMEOUT' };
    }

    // Mock-page fallback (no `page.evaluate`): NEVER blind-click when count > 1
    const allPrint = page.locator(printBtnSel);
    const totalCount = await allPrint.count?.().catch(() => 0);
    if (typeof totalCount === 'number' && totalCount > 1) {
      let visibleCount = 0;
      let soleIdx = -1;
      for (let i = 0; i < totalCount; i++) {
        if (await allPrint.nth(i).isVisible?.().catch(() => false)) {
          visibleCount++;
          soleIdx = i;
        }
      }
      if (visibleCount > 1) {
        return { ok: false, code: 'ROW_PRINT_BUTTON_AMBIGUOUS' };
      }
      if (visibleCount === 1 && soleIdx >= 0) {
        return { ok: true, button: allPrint.nth(soleIdx) };
      }
    }
    const sole = allPrint.first();
    await sole.waitFor({ state: 'visible', timeout: 10_000 });
    return { ok: true, button: sole };
  }

  /**
   * Waits event-driven for the UNIQUE visible official confirmation dialog,
   * strictly excluding `body.modal-open`, hidden decoys, spinners, and background lists.
   * Supports Path 1a (standard dialog selectors) AND Path 1b (Plasa 1b: anchored by sole
   * visible `downloadBtnSel` container with IBAN + money).
   * Returns structured `OfficialModalSnapshot` tagged with `data-um-active-modal="1"`.
   */
  private async waitForUniqueVisibleOfficialModal(
    page: Page,
    downloadBtnSel: string,
    signal?: AbortSignal,
    expectedModal?: {
      sourceIban: string;
      destinationIban: string;
      amountBani: string;
      paymentReference: string;
      submittedAt?: string | null;
    } | null,
    waitStartedAtMs?: number
  ): Promise<
    | {
        ok: true;
        modalMode: 'html_text' | 'image_receipt';
        snapshot: OfficialModalSnapshot;
        taggedModalSel: string | null;
        anchoredByDownloadBtn: boolean;
      }
    | { ok: false; code: string; reason: string }
  > {
    const taggedAttr = 'data-um-active-modal';
    const hasEvaluate = typeof page.evaluate === 'function';

    if (hasEvaluate) {
      const deadline = Date.now() + this.modalWaitTimeoutMs;
      let lastStableKey = '';
      let stableStreak = 0;
      let sawMultiple = false;
      let sawLoading = false;
      let sawAny = false;
      let lastCandidate: {
        snapshot: OfficialModalSnapshot;
        taggedModalSel: string;
        anchoredByDownloadBtn: boolean;
        conclusive: boolean;
      } | null = null;

      while (Date.now() < deadline) {
        if (signal?.aborted) {
          return { ok: false, code: 'MODAL_WAIT_CANCELLED', reason: 'cancelled' };
        }

        const state = await page
          .evaluate(
            (args: { downloadBtnSel: string; taggedAttr: string }) => {
              document.querySelectorAll(`[${args.taggedAttr}]`).forEach((el) => el.removeAttribute(args.taggedAttr));

              const isVisible = (el: Element): boolean => {
                if (el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true') return false;
                let cur: Element | null = el;
                while (cur && cur !== document.documentElement) {
                  if (cur.hasAttribute('hidden') || cur.getAttribute('aria-hidden') === 'true') return false;
                  const st = getComputedStyle(cur);
                  if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) <= 0.05) {
                    return false;
                  }
                  cur = cur.parentElement;
                }
                const rect = el.getBoundingClientRect();
                return rect.width > 0 && rect.height > 0;
              };

              // Strictly visible text extraction: compute hidden nodes from the LIVE DOM
              // before cloning, strip them from clone, and preserve block newlines!
              const extractVisibleText = (root: Element): string => {
                const marked: Element[] = [];
                try {
                  for (const node of Array.from(root.querySelectorAll('*'))) {
                    if (node.hasAttribute('hidden') || node.getAttribute('aria-hidden') === 'true') {
                      node.setAttribute('data-um-tmp-hidden', '1');
                      marked.push(node);
                      continue;
                    }
                    const st = getComputedStyle(node);
                    if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) <= 0.05) {
                      node.setAttribute('data-um-tmp-hidden', '1');
                      marked.push(node);
                    }
                  }
                  const clone = root.cloneNode(true) as HTMLElement;
                  clone
                    .querySelectorAll(
                      '[data-um-tmp-hidden="1"], button, [role="button"], script, style, [hidden], [aria-hidden="true"]'
                    )
                    .forEach((n) => n.remove());
                  // Insert line separators around block/break elements inside detached clone
                  clone.querySelectorAll('br').forEach((br) => {
                    br.replaceWith(document.createTextNode('\n'));
                  });
                  clone
                    .querySelectorAll('div, p, li, tr, h1, h2, h3, h4, header, footer, section, dt, dd')
                    .forEach((blk) => {
                      blk.insertBefore(document.createTextNode('\n'), blk.firstChild);
                      blk.appendChild(document.createTextNode('\n'));
                    });
                  return (clone.textContent || '')
                    .replace(/\u00a0/g, ' ')
                    .split(/\r?\n/)
                    .map((l) => l.replace(/[ \t]+/g, ' ').trim())
                    .filter(Boolean)
                    .join('\n');
                } finally {
                  for (const el of marked) {
                    el.removeAttribute('data-um-tmp-hidden');
                  }
                }
              };

              const findRenderedReceiptImg = (root: Element): HTMLImageElement | undefined => {
                const imgs = Array.from(root.querySelectorAll('img')).filter(isVisible) as HTMLImageElement[];
                return imgs.find((img) => {
                  if (!img.complete || img.naturalWidth <= 0 || img.naturalHeight <= 0) return false;
                  const r = img.getBoundingClientRect();
                  return (
                    (img.naturalWidth >= 200 && img.naturalHeight >= 200) ||
                    (r.width >= 200 && r.height >= 200)
                  );
                });
              };

              // Path 1a: explicit dialog roots ONLY (never loose [data-cy*="modal"] matching inner header/body/close-btn!)
              const candidates = Array.from(
                document.querySelectorAll(
                  '[data-cy="single-printing-modal"], [role="dialog"], dialog[open], .modal.show, .modal-dialog, .g-modal-dialog, [data-cy*="print-dialog"]'
                )
              ).filter((el) => {
                if (el === document.body || el === document.documentElement || el.id === 'root' || el.id === 'app') {
                  return false;
                }
                if (
                  el.matches(
                    'button, [data-cy*="close"], [data-cy*="header"], [data-cy*="body"], [data-cy*="footer"], [data-cy*="title"]'
                  )
                ) {
                  return false;
                }
                if (el.querySelector('div[data-cy="transaction-list"], [data-cy="failed-orders-list"]')) {
                  return false;
                }
                return isVisible(el);
              });

              const leaves = candidates.filter((el) => !candidates.some((other) => other !== el && el.contains(other)));

              let dialog: Element | null = null;
              let anchoredByDownloadBtn = false;

              if (leaves.length > 1) {
                return { state: 'multiple' as const, count: leaves.length };
              }
              if (leaves.length === 1) {
                dialog = leaves[0]!;
              } else {
                // Path 1b (Plasa 1b): anchor uniquely on visible download button when explicit dialog roots miss
                // Supports BOTH Mode A (HTML IBAN + money) AND Mode B (image_receipt rendered >=200x200 <img>)
                const visibleDlBtns = Array.from(document.querySelectorAll(args.downloadBtnSel)).filter(isVisible);
                if (visibleDlBtns.length === 0) {
                  return { state: 'none' as const };
                }
                if (visibleDlBtns.length > 1) {
                  return { state: 'multiple' as const, count: visibleDlBtns.length };
                }
                let ancestor: Element | null = visibleDlBtns[0]!.parentElement;
                while (
                  ancestor &&
                  ancestor !== document.body &&
                  ancestor !== document.documentElement &&
                  ancestor.id !== 'root' &&
                  ancestor.id !== 'app'
                ) {
                  if (ancestor.querySelector('div[data-cy="transaction-list"], [data-cy="failed-orders-list"]')) {
                    break;
                  }
                  if (isVisible(ancestor)) {
                    const txt = extractVisibleText(ancestor);
                    const hasHtmlFields = /RO\d{2}\s*[A-Z]{4}/i.test(txt) && /\d+[.,]\d{2}/.test(txt);
                    const hasImgReceipt = Boolean(findRenderedReceiptImg(ancestor));
                    if (hasHtmlFields || hasImgReceipt) {
                      dialog = ancestor;
                      anchoredByDownloadBtn = true;
                      break;
                    }
                  }
                  ancestor = ancestor.parentElement;
                }
                if (!dialog) {
                  return { state: 'loading' as const };
                }
              }

              // Check for active spinners or loading labels strictly inside the dialog
              const spinners = dialog.querySelectorAll(
                '[aria-busy="true"], .spinner, .detail-spinner, .loading, .loading-indicator, [data-cy*="loading"], [data-cy*="spinner"]'
              );
              for (const sp of Array.from(spinners)) {
                if (isVisible(sp)) {
                  return { state: 'loading' as const };
                }
              }

              const cleanText = extractVisibleText(dialog);
              if (/se\s+incarca|se\s+încarcă|loading\.\.\./i.test(cleanText)) {
                return { state: 'loading' as const };
              }

              const hasIban = /RO\d{2}\s*[A-Z]{4}/i.test(cleanText);
              const hasMoney = /\d+[.,]\d{2}/.test(cleanText);
              const dlBtnEl = dialog.querySelector(args.downloadBtnSel) as HTMLButtonElement | null;
              const hasDlBtn = Boolean(
                dlBtnEl && isVisible(dlBtnEl) && !dlBtnEl.disabled && dlBtnEl.getAttribute('aria-disabled') !== 'true'
              );
              const isSinglePrintModal = dialog.getAttribute('data-cy') === 'single-printing-modal';
              const isExplicitDialogRoot = !anchoredByDownloadBtn;

              const statusTexts = Array.from(
                dialog.querySelectorAll('[data-cy*="status"], .status-line, [class*="tx-status"]')
              )
                .filter(isVisible)
                .map((n) => extractVisibleText(n))
                .filter(Boolean);

              const advisoryTexts = Array.from(
                dialog.querySelectorAll('.advisory, [data-cy*="advisory"], [data-cy*="disclaimer"], small')
              )
                .filter(isVisible)
                .map((n) => extractVisibleText(n).replace(/\s+/g, ' ').trim())
                .filter(Boolean);

              if (!hasIban || !hasMoney) {
                // Mode B (image_receipt): explicit dialog root / `single-printing-modal` (or Path 1b anchored
                // by sole visible download-button) with rendered >=200x200 `<img>` + active `download-button`.
                if (isSinglePrintModal || isExplicitDialogRoot || anchoredByDownloadBtn) {
                  const imgs = Array.from(dialog.querySelectorAll('img')).filter(isVisible) as HTMLImageElement[];
                  const renderedReceiptImg = findRenderedReceiptImg(dialog);
                  if (renderedReceiptImg && hasDlBtn) {
                    const imgRect = renderedReceiptImg.getBoundingClientRect();
                    dialog.setAttribute(args.taggedAttr, '1');
                    return {
                      state: 'ready_image' as const,
                      modalText: cleanText,
                      statusTexts,
                      advisoryTexts,
                      anchoredByDownloadBtn,
                      imgKey: `${renderedReceiptImg.naturalWidth}x${renderedReceiptImg.naturalHeight}:${Math.round(imgRect.width)}x${Math.round(imgRect.height)}`
                    };
                  }
                  if (imgs.some((img) => !img.complete)) {
                    return { state: 'loading' as const };
                  }
                }
                return { state: 'incomplete' as const, hasDlBtn };
              }

              dialog.setAttribute(args.taggedAttr, '1');
              return {
                state: 'ready' as const,
                modalText: cleanText,
                statusTexts,
                advisoryTexts,
                anchoredByDownloadBtn
              };
            },
            { downloadBtnSel, taggedAttr }
          )
          .catch(() => ({ state: 'none' as const }));

        if (state.state === 'multiple') {
          sawMultiple = true;
          stableStreak = 0;
          sawLoading = false;
        } else if (state.state === 'loading' || state.state === 'incomplete') {
          sawAny = true;
          sawLoading = true;
          stableStreak = 0;
        } else if (state.state === 'ready_image') {
          sawAny = true;
          sawLoading = false;
          const snapshot: OfficialModalSnapshot = {
            modalText: state.modalText,
            statusTexts: state.statusTexts,
            advisoryTexts: state.advisoryTexts,
            sourceIsolated: true,
            isLoading: false
          };
          const taggedModalSel = `[${taggedAttr}="1"]`;
          const key = `IMG:${state.imgKey}|${state.modalText}`;
          if (key === lastStableKey) {
            stableStreak++;
          } else {
            lastStableKey = key;
            stableStreak = 1;
          }
          if (stableStreak >= 2) {
            if (state.anchoredByDownloadBtn) {
              this.emitStageMetric(
                'bank_modal_wait',
                waitStartedAtMs ?? startMonotonicTimer(),
                'ok',
                'MODAL_ANCHORED_BY_DOWNLOAD_BTN'
              );
            }
            return {
              ok: true,
              modalMode: 'image_receipt',
              taggedModalSel,
              anchoredByDownloadBtn: state.anchoredByDownloadBtn,
              snapshot
            };
          }
        } else if (state.state === 'ready') {
          sawAny = true;
          sawLoading = false;
          const snapshot: OfficialModalSnapshot = {
            modalText: state.modalText,
            statusTexts: state.statusTexts,
            advisoryTexts: state.advisoryTexts,
            sourceIsolated: true,
            isLoading: false
          };
          const taggedModalSel = `[${taggedAttr}="1"]`;

          // Determine whether snapshot is conclusive (avoid premature exit on partial modal without spinner!)
          let isConclusive = false;
          const explicitUnavailable = hasExplicitUnavailableStatusText(snapshot.modalText);
          if (expectedModal) {
            const check = verifyOfficialModalDom(snapshot, expectedModal);
            const normNoDiac = stripDiacritics(snapshot.modalText);
            const hasRefPresent =
              (expectedModal.paymentReference.trim()
                ? hasExactBoundedReference(snapshot.modalText, expectedModal.paymentReference)
                : false) ||
              /(?:referint[aă]|detalii(?:\s+plat[aă])?|descriere|explicati[ie])\s*[:=-]?\s*\S{3,}/i.test(
                normNoDiac
              );
            const hasDatePresent =
              /(?:\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}[./-]\d{1,2}[./-]\d{4}\b|\b\d{1,2}\.?\s+(?:ian|feb|mar|apr|mai|iun|iul|aug|sep|sept|oct|noi|nov|dec))/i.test(
                normNoDiac
              );
            const checkUnavailable =
              explicitUnavailable ||
              Boolean((check as { hasExplicitUnavailableStatus?: boolean }).hasExplicitUnavailableStatus);
            isConclusive =
              check.ok === true ||
              check.detailedStatus === 'rejected' ||
              check.detailedStatus === 'processing' ||
              check.mismatches.includes('status_contradictory') ||
              checkUnavailable ||
              (hasRefPresent && hasDatePresent && check.mismatches.length > 0);
          } else {
            const cls = classifyDetailedBankStatus({
              text: snapshot.modalText,
              statusTexts: snapshot.statusTexts
            });
            isConclusive =
              cls.detailedStatus !== 'unknown' ||
              cls.contradictory ||
              explicitUnavailable ||
              state.statusTexts.length > 0;
          }

          lastCandidate = {
            snapshot,
            taggedModalSel,
            anchoredByDownloadBtn: state.anchoredByDownloadBtn,
            conclusive: isConclusive
          };

          if (!isConclusive) {
            // Partial modal without spinner — do NOT settle after 2 identical 40ms reads!
            stableStreak = 0;
          } else {
            const key = `${state.modalText}|${state.statusTexts.join(';')}`;
            if (key === lastStableKey) {
              stableStreak++;
            } else {
              lastStableKey = key;
              stableStreak = 1;
            }
            if (stableStreak >= 2) {
              if (state.anchoredByDownloadBtn) {
                this.emitStageMetric(
                  'bank_modal_wait',
                  waitStartedAtMs ?? startMonotonicTimer(),
                  'ok',
                  'MODAL_ANCHORED_BY_DOWNLOAD_BTN'
                );
              }
              return {
                ok: true,
                modalMode: 'html_text',
                taggedModalSel,
                anchoredByDownloadBtn: state.anchoredByDownloadBtn,
                snapshot
              };
            }
          }
        }

        await new Promise((r) => setTimeout(r, 40));
      }

      if (sawMultiple) {
        return { ok: false, code: 'MODAL_NOT_UNIQUE', reason: 'multiple_visible_modals' };
      }
      if (sawLoading) {
        return { ok: false, code: 'MODAL_INCOMPLETE', reason: 'modal_loading_timeout' };
      }
      if (lastCandidate && lastCandidate.conclusive) {
        if (lastCandidate.anchoredByDownloadBtn) {
          this.emitStageMetric(
            'bank_modal_wait',
            waitStartedAtMs ?? startMonotonicTimer(),
            'ok',
            'MODAL_ANCHORED_BY_DOWNLOAD_BTN'
          );
        }
        return {
          ok: true,
          modalMode: 'html_text',
          taggedModalSel: lastCandidate.taggedModalSel,
          anchoredByDownloadBtn: lastCandidate.anchoredByDownloadBtn,
          snapshot: lastCandidate.snapshot
        };
      }
      if (lastCandidate || sawAny) {
        return { ok: false, code: 'MODAL_INCOMPLETE', reason: 'modal_incomplete_timeout' };
      }
      return { ok: false, code: 'MODAL_EMPTY', reason: 'modal_not_found' };
    }

    // Fallback for lightweight unit-test Page stubs (no `page.evaluate`)
    const dialogCollection = page.locator('[role="dialog"], .modal, [class*="modal"]');
    const count = await dialogCollection.count?.().catch(() => 0);
    if (typeof count === 'number' && count > 1) {
      let visibleCount = 0;
      for (let i = 0; i < count; i++) {
        if (await dialogCollection.nth(i).isVisible?.().catch(() => false)) {
          visibleCount++;
        }
      }
      if (visibleCount > 1) {
        return { ok: false, code: 'MODAL_NOT_UNIQUE', reason: 'multiple_visible_modals' };
      }
    }
    const dialogLoc = dialogCollection.first();
    if (typeof dialogLoc.waitFor === 'function') {
      await dialogLoc.waitFor({ state: 'visible', timeout: this.modalWaitTimeoutMs });
    }
    const modalText = (await dialogLoc.innerText().catch(() => '')).trim();
    if (!modalText) {
      return { ok: false, code: 'MODAL_EMPTY', reason: 'modal_empty' };
    }
    return {
      ok: true,
      modalMode: 'html_text',
      taggedModalSel: null,
      anchoredByDownloadBtn: false,
      snapshot: {
        modalText,
        sourceIsolated: true,
        isLoading: false
      }
    };
  }

  /**
   * Reads isolated account header context around the visible source IBAN element,
   * excluding `<button>` descendants (such as `"Copiaza IBAN"`) and walking up to the
   * enclosing product-info card (bounded to `< 500` chars) so the real payer holder name
   * right above `"Contul meu"` and the source IBAN are cleanly captured.
   * Falls back to `page.locator(liveIbanSel).first().innerText()` for mocked pages without `evaluate`.
   */
  private async readAccountHeaderContext(page: Page, liveIbanSel: string): Promise<string> {
    if (typeof page.evaluate === 'function') {
      const evaluated = await page
        .evaluate((ibanSelector: string) => {
          const isVis = (el: Element): boolean => {
            const st = getComputedStyle(el);
            if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) <= 0.05) {
              return false;
            }
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          };
          const collectVisibleNonButtonLines = (root: Element): string[] => {
            const tokens: string[] = [];
            const pushBreak = (): void => {
              if (tokens.length > 0 && tokens[tokens.length - 1] !== '\n') {
                tokens.push('\n');
              }
            };
            const walk = (node: Node): void => {
              if (node.nodeType === Node.TEXT_NODE) {
                const txt = (node.textContent ?? '').replace(/\s+/g, ' ').trim();
                if (txt) tokens.push(txt);
                return;
              }
              if (node.nodeType !== Node.ELEMENT_NODE) return;
              const el = node as Element;
              const tag = el.tagName.toLowerCase();
              if (tag === 'button' || el.getAttribute('role') === 'button') return;
              if (tag === 'svg' || tag === 'script' || tag === 'style') return;
              if (tag === 'br') {
                pushBreak();
                return;
              }
              if (!isVis(el)) return;
              const isBlock = /^(?:div|p|section|article|header|li|tr|td|th|h[1-6]|dd|dt|label)$/i.test(
                tag
              );
              if (isBlock) pushBreak();
              for (let i = 0; i < el.childNodes.length; i++) {
                walk(el.childNodes[i]!);
              }
              if (isBlock) pushBreak();
            };
            walk(root);
            return tokens
              .join(' ')
              .split('\n')
              .map((l) => l.replace(/\s+/g, ' ').trim())
              .filter(Boolean);
          };

          const candidates = Array.from(document.querySelectorAll(ibanSelector));
          const ibanEl = candidates.find((el) => isVis(el)) ?? candidates[0] ?? null;
          if (!ibanEl) return '';

          const ibanLines = collectVisibleNonButtonLines(ibanEl);
          const card = ibanEl.closest(
            '[data-cy="layout-product-info"], [data-cy*="product-info"], [class*="product-info"], aside'
          );
          if (card) {
            const cardLines = collectVisibleNonButtonLines(card);
            const cardJoined = cardLines.join('\n');
            if (cardJoined && cardJoined.length < 500) {
              const seen = new Set(cardLines);
              const merged = [...cardLines];
              for (const ln of ibanLines) {
                if (!seen.has(ln)) merged.push(ln);
              }
              return merged.join('\n');
            }
          }
          return ibanLines.join('\n');
        }, liveIbanSel)
        .catch(() => null);
      if (typeof evaluated === 'string' && evaluated.trim()) {
        return evaluated;
      }
    }
    return (await page.locator(liveIbanSel).first().innerText?.().catch(() => '')) ?? '';
  }

  /**
   * Single unified inspection & optional 3-layer PDF capture path for an official BCR DR modal.
   * Shared by live payment capture, `downloadOfficialPdfForKnownDrId`, and read-only `reconcileOrder`.
   *
   * 3-Layer Post-Payment PDF Fail-Safe (STRICTLY when `modalDomVerified === true`!):
   * - Layer 2.1: Chrome `download` event (+ 1 clean retry while modal remains visible)
   * - Layer 2.2: Concurrent HTTP `application/pdf` response / new PDF tab capture
   * - Layer 2.3: CDP `Page.printToPDF` isolating verified modal (`proofCaptureMethod: 'cdp_print_fallback'`)
   */
  private async inspectOfficialDrModal(
    conn: ActiveBankConnection,
    options: {
      drId: string;
      expectedModal: {
        sourceIban: string;
        destinationIban: string;
        amountBani: string;
        paymentReference: string;
        submittedAt?: string | null;
      } | null;
      stagingPdfPath: string | null;
      downloadPdf: boolean;
      signal?: AbortSignal;
    }
  ): Promise<
    | {
        kind: 'verified';
        pdfPath: string | null;
        sizeBytes: number;
        modalDomVerified: boolean;
        proofCaptureMethod?: GeorgeProofCaptureMethod;
        bankTransactionDate: string | null;
        bankVerifiedAt: string;
        bankStatusEvidence: BankStatusEvidence | null;
        bankPrintedReference?: string | null;
        sourceHolderName?: string | null;
        detailedStatus: DetailedBankStatusKind;
        diagnosticCode: string;
        pdfErrorMessageRo?: string;
        rawError?: unknown;
      }
    | {
        kind: 'modal_unverified';
        reason: string;
        diagnosticCode: string;
        detailedStatus: DetailedBankStatusKind;
      }
  > {
    const george = this.manifestService.getManifest().george;
    const page = conn.page;
    const { drId, expectedModal, stagingPdfPath, downloadPdf, signal } = options;
    const printBtnSel = george.transactionPrintButton ?? 'button[data-cy="print-button"]';
    const downloadBtnSel = george.modalDownloadPdfButton ?? 'button[data-cy="download-button"]';
    assertNotBannedSelector(printBtnSel, george.transactionRedoButtonBanned);
    assertNotBannedSelector(downloadBtnSel, george.transactionRedoButtonBanned);

    const expandStart = startMonotonicTimer();
    const row = page.locator(`tr[data-cy="transaction-list-item-${drId}"]`).first();
    if (typeof row.waitFor === 'function') {
      await row.waitFor({ state: 'visible', timeout: 10_000 });
    }

    // Read isolated account header + collapsed target DR row BEFORE expanding (used by Mode B image_receipt)
    const liveIbanSel = george.accountIban?.[0] ?? '[data-cy="layout-product-info-product-identifier"]';
    const accountHeaderText = await this.readAccountHeaderContext(page, liveIbanSel);
    const collapsedRowText = (await row.innerText?.().catch(() => '')) ?? '';

    // Finding #3: Only click the DR row if its scoped Print button / detail panel is NOT already expanded!
    // Clicking an already-expanded row toggles it closed and causes ROW_PRINT_BUTTON_TIMEOUT on retries.
    let shouldClickRow = true;
    if (typeof page.evaluate === 'function') {
      const alreadyExpanded = await page
        .evaluate(
          (args: { drId: string; printBtnSel: string }) => {
            const isVis = (el: Element): boolean => {
              const st = getComputedStyle(el);
              if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) <= 0.05) return false;
              const r = el.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            };
            const isRowBoundary = (el: Element): boolean => {
              const cy = el.getAttribute('data-cy') ?? '';
              if (/^transaction-list-item-/i.test(cy)) return true;
              if (el.querySelector('th')) return true;
              const cls = (typeof el.className === 'string' ? el.className : '').toLowerCase();
              if (/(?:date-group|group-header|section-header|separator|divider|day-header)/i.test(cls)) {
                return true;
              }
              if (el.getAttribute('role') === 'separator') return true;
              if (el.hasAttribute('data-group') || el.hasAttribute('data-date-group')) return true;
              return false;
            };
            const spinnerSel =
              '[aria-busy="true"], .spinner, .detail-spinner, .loading, .loading-indicator, [data-cy*="loading"], [data-cy*="spinner"]';
            const targetRow = document.querySelector(`tr[data-cy="transaction-list-item-${args.drId}"]`);
            if (!targetRow) return false;
            if (Array.from(targetRow.querySelectorAll(args.printBtnSel)).some(isVis)) return true;
            let sib = targetRow.nextElementSibling;
            while (sib) {
              if (isRowBoundary(sib)) break;
              if (Array.from(sib.querySelectorAll(args.printBtnSel)).some(isVis)) return true;
              if (Array.from(sib.querySelectorAll(spinnerSel)).some(isVis)) return true;
              if (sib.tagName !== 'TR') break;
              sib = sib.nextElementSibling;
            }
            let p: HTMLElement | null = targetRow.parentElement;
            while (p && p !== document.body && p.tagName !== 'TBODY' && p.tagName !== 'TABLE') {
              if (p.querySelectorAll('tr[data-cy^="transaction-list-item-"]').length === 1) {
                if (Array.from(p.querySelectorAll(args.printBtnSel)).some(isVis)) return true;
              }
              p = p.parentElement;
            }
            return false;
          },
          { drId, printBtnSel }
        )
        .catch(() => false);
      shouldClickRow = !alreadyExpanded;
    }

    if (shouldClickRow) {
      await row.click();
    }

    const scopedPrint = await this.locatePrintButtonForDrRow(page, drId, printBtnSel);
    if (!scopedPrint.ok) {
      this.emitStageMetric('bank_dr_expand', expandStart, 'fail', scopedPrint.code);
      return {
        kind: 'modal_unverified',
        reason: scopedPrint.code,
        diagnosticCode: scopedPrint.code,
        detailedStatus: 'unknown'
      };
    }

    // Read strictly isolated expanded target DR row + immediate non-boundary detail sibling(s)
    // (excluding hidden nodes and buttons, stopping on ANY transaction-list-item-*, th, or date-group row).
    // If expandedRowText === collapsedRowText right after Printeaza appears, poll briefly (up to 1.5s, 40ms step)
    // for async detail fields to hydrate before opening the print modal.
    let expandedRowText = '';
    if (typeof page.evaluate === 'function') {
      const readIsolatedRowPair = async (): Promise<{ collapsed: string; expanded: string }> =>
        page
          .evaluate((targetDrId: string) => {
            const isRowBoundary = (el: Element): boolean => {
              const cy = el.getAttribute('data-cy') ?? '';
              if (/^transaction-list-item-/i.test(cy)) return true;
              if (el.querySelector('th')) return true;
              const cls = (typeof el.className === 'string' ? el.className : '').toLowerCase();
              if (/(?:date-group|group-header|section-header|separator|divider|day-header)/i.test(cls)) {
                return true;
              }
              if (el.getAttribute('role') === 'separator') return true;
              if (el.hasAttribute('data-group') || el.hasAttribute('data-date-group')) return true;
              return false;
            };
            const extractVisibleNonButtonText = (root: Element): string => {
              const marked: Element[] = [];
              try {
                for (const node of Array.from(root.querySelectorAll('*'))) {
                  if (node.hasAttribute('hidden') || node.getAttribute('aria-hidden') === 'true') {
                    node.setAttribute('data-um-tmp-hidden', '1');
                    marked.push(node);
                    continue;
                  }
                  const st = getComputedStyle(node);
                  if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) <= 0.05) {
                    node.setAttribute('data-um-tmp-hidden', '1');
                    marked.push(node);
                  }
                }
                const clone = root.cloneNode(true) as HTMLElement;
                clone
                  .querySelectorAll(
                    '[data-um-tmp-hidden="1"], button, [role="button"], script, style, [hidden], [aria-hidden="true"]'
                  )
                  .forEach((n) => n.remove());
                clone.querySelectorAll('br').forEach((br) => {
                  br.replaceWith(document.createTextNode('\n'));
                });
                clone
                  .querySelectorAll('div, p, li, tr, h1, h2, h3, h4, header, footer, section, dt, dd')
                  .forEach((blk) => {
                    blk.insertBefore(document.createTextNode('\n'), blk.firstChild);
                    blk.appendChild(document.createTextNode('\n'));
                  });
                return (clone.textContent || '')
                  .replace(/\u00a0/g, ' ')
                  .split(/\r?\n/)
                  .map((l) => l.replace(/[ \t]+/g, ' ').trim())
                  .filter(Boolean)
                  .join('\n');
              } finally {
                for (const el of marked) {
                  el.removeAttribute('data-um-tmp-hidden');
                }
              }
            };

            const targetRow = document.querySelector(`tr[data-cy="transaction-list-item-${targetDrId}"]`);
            if (!targetRow) return { collapsed: '', expanded: '' };

            const collapsed = extractVisibleNonButtonText(targetRow);
            const parts: string[] = [collapsed];
            let sib = targetRow.nextElementSibling;
            let foundSiblingText = false;
            while (sib) {
              if (isRowBoundary(sib)) break;
              const sibText = extractVisibleNonButtonText(sib);
              if (sibText) {
                parts.push(sibText);
                foundSiblingText = true;
              }
              if (sib.tagName !== 'TR') break;
              sib = sib.nextElementSibling;
            }

            // Same single-transaction wrapper fallback as locatePrintButtonForDrRow
            if (!foundSiblingText) {
              let p: HTMLElement | null = targetRow.parentElement;
              while (p && p !== document.body && p.tagName !== 'TBODY' && p.tagName !== 'TABLE') {
                if (p.querySelectorAll('tr[data-cy^="transaction-list-item-"]').length === 1) {
                  const wrappedText = extractVisibleNonButtonText(p);
                  if (wrappedText && wrappedText !== collapsed) {
                    return { collapsed, expanded: wrappedText };
                  }
                }
                p = p.parentElement;
              }
            }

            return {
              collapsed,
              expanded: parts.filter(Boolean).join('\n').trim()
            };
          }, drId)
          .catch(() => ({ collapsed: '', expanded: '' }));

      const hydrateDeadline = Date.now() + 1_500;
      let pair = await readIsolatedRowPair();
      expandedRowText = pair.expanded;
      while (pair.collapsed && pair.expanded === pair.collapsed && Date.now() < hydrateDeadline) {
        await new Promise((r) => setTimeout(r, 40));
        pair = await readIsolatedRowPair();
        expandedRowText = pair.expanded;
      }
    }

    const printLabel = ((await scopedPrint.button.innerText().catch(() => '')) || '').trim();
    assertNotBannedAction(printLabel, george.bannedActionTexts);
    await scopedPrint.button.click();
    this.emitStageMetric('bank_dr_expand', expandStart, 'ok', 'PRINT_OPENED');

    let modalDomVerified = false;
    let detailedStatus: DetailedBankStatusKind = 'unknown';
    let diagnosticCode = 'MODAL_VERIFIED';
    let taggedModalSel: string | null = null;
    let bankTransactionDate: string | null = null;
    let bankStatusEvidence: BankStatusEvidence | null = null;
    let bankPrintedReference: string | null = null;
    let sourceHolderName: string | null = null;
    const bankVerifiedAt = new Date().toISOString();

    const modalWaitStart = startMonotonicTimer();
    const modalReady = await this.waitForUniqueVisibleOfficialModal(
      page,
      downloadBtnSel,
      signal,
      expectedModal,
      modalWaitStart
    );
    if (!modalReady.ok) {
      this.emitStageMetric(
        'bank_modal_wait',
        modalWaitStart,
        modalReady.code === 'MODAL_INCOMPLETE' ? 'timeout' : 'fail',
        modalReady.code
      );
      if (typeof page.keyboard?.press === 'function') {
        await page.keyboard.press('Escape').catch(() => undefined);
      }
      return {
        kind: 'modal_unverified',
        reason: modalReady.reason,
        diagnosticCode: modalReady.code,
        detailedStatus: 'unknown'
      };
    }
    this.emitStageMetric('bank_modal_wait', modalWaitStart, 'ok', 'MODAL_READY');
    taggedModalSel = modalReady.taggedModalSel;

    if (expectedModal) {
      const verifyStart = startMonotonicTimer();
      const check =
        modalReady.modalMode === 'image_receipt'
          ? verifyExpandedDrRowForImageReceiptModal(
              {
                accountHeaderText,
                collapsedRowText,
                expandedRowText,
                modalShellText: modalReady.snapshot.modalText
              },
              expectedModal
            )
          : verifyOfficialModalDom(modalReady.snapshot, expectedModal);
      detailedStatus = check.detailedStatus;
      diagnosticCode = check.diagnosticCode;
      bankTransactionDate = check.extractedBankDateIso ?? null;
      bankStatusEvidence = check.bankStatusEvidence ?? null;
      bankPrintedReference = check.bankPrintedReference ?? null;
      sourceHolderName = check.sourceHolderName ?? null;
      if (!check.ok) {
        this.emitStageMetric('bank_modal_verify', verifyStart, 'fail', check.diagnosticCode);
        this.onLog?.(
          'warn',
          `Modal DOM verification failed: mode=${modalReady.modalMode} code=${check.diagnosticCode} mismatches=${check.mismatches.join(',')}`
        );
        if (typeof page.keyboard?.press === 'function') {
          await page.keyboard.press('Escape').catch(() => undefined);
        }
        return {
          kind: 'modal_unverified',
          reason: check.mismatches.join(','),
          diagnosticCode: check.diagnosticCode,
          detailedStatus: check.detailedStatus
        };
      }
      this.emitStageMetric('bank_modal_verify', verifyStart, 'ok', check.diagnosticCode);
      modalDomVerified = true;
    } else {
      const cls = classifyDetailedBankStatus(modalReady.snapshot.modalText);
      detailedStatus = cls.detailedStatus;
      diagnosticCode = cls.diagnosticCode;
      bankStatusEvidence = cls.bankStatusEvidence ?? null;
    }

    if (!downloadPdf || !stagingPdfPath) {
      if (typeof page.keyboard?.press === 'function') {
        await page.keyboard.press('Escape').catch(() => undefined);
      }
      return {
        kind: 'verified',
        pdfPath: null,
        sizeBytes: 0,
        modalDomVerified,
        bankTransactionDate,
        bankVerifiedAt,
        bankStatusEvidence,
        bankPrintedReference,
        sourceHolderName,
        detailedStatus,
        diagnosticCode
      };
    }

    // Scoped Download PDF click inside the exact unique verified modal (3-layer fail-safe!)
    const dlStart = startMonotonicTimer();
    const downloadBtn = taggedModalSel
      ? page.locator(`${taggedModalSel} ${downloadBtnSel}`).first()
      : page.locator(downloadBtnSel).first();

    const saveVerifiedBuffer = (buf: Buffer): number => {
      if (!isValidPdfBuffer(buf) || buf.length > GEORGE_MAX_PDF_BYTES) {
        throw new Error(`PDF oficial BCR invalid (lipsește %PDF-/%%EOF) sau prea mare (${buf.length} bytes).`);
      }
      writeAtomic(stagingPdfPath, buf);
      const finalBuf = readFileSync(stagingPdfPath);
      if (!isValidPdfBuffer(finalBuf) || finalBuf.length > GEORGE_MAX_PDF_BYTES) {
        throw new Error(`PDF oficial BCR nu a trecut verificarea %PDF-/%%EOF / <= 4 MB (${finalBuf.length} bytes).`);
      }
      return finalBuf.length;
    };

    // Layer 2.2 listener state (concurrent HTTP PDF response / new PDF tab response & download capture)
    let clickStarted = false;
    let capturedResponsePdf: Buffer | null = null;
    let resolveResponsePdf: ((buf: Buffer) => void) | null = null;
    const responsePdfPromise = new Promise<Buffer>((resolve) => {
      resolveResponsePdf = resolve;
    });
    let resolvePopupDownload:
      | ((dl: {
          failure(): Promise<string | null>;
          path(): Promise<string | null>;
          saveAs(p: string): Promise<void>;
          suggestedFilename?(): string;
        }) => void)
      | null = null;
    let capturedPopupDownload: {
      failure(): Promise<string | null>;
      path(): Promise<string | null>;
      saveAs(p: string): Promise<void>;
      suggestedFilename?(): string;
    } | null = null;
    const popupCleanups: Array<() => void> = [];

    const handlePdfResponse = async (res: {
      url?(): string;
      status(): number;
      headers(): Record<string, string>;
      body(): Promise<Buffer>;
    }): Promise<void> => {
      if (!clickStarted || capturedResponsePdf) return;
      try {
        const status = res.status();
        if (status < 200 || status >= 300) return;
        const headers = res.headers();
        const getHeader = (name: string): string => {
          const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
          return (key ? headers[key] : '') ?? '';
        };
        const contentType = getHeader('content-type');
        const contentDisposition = getHeader('content-disposition');
        const resUrl = typeof res.url === 'function' ? res.url() : '';
        if (hasContradictingDrId(`${resUrl} ${contentDisposition}`, drId)) {
          return;
        }
        const isPdfType = /application\/pdf/i.test(contentType);
        const isOctetPdf =
          /(?:application|binary)\/octet-stream/i.test(contentType) &&
          (/\.pdf/i.test(contentDisposition) || /pdf|print|receipt|document/i.test(resUrl));
        if (!isPdfType && !isOctetPdf) return;
        const body = await res.body();
        if (body.length <= GEORGE_MAX_PDF_BYTES && isValidPdfBuffer(body)) {
          capturedResponsePdf = body;
          resolveResponsePdf?.(body);
        }
      } catch {
        // Ignore aborted/unavailable response bodies
      }
    };

    const handleNewPopup = (popup: Page): void => {
      if (!clickStarted || typeof popup.on !== 'function') return;
      const popupRespHandler = (res: Parameters<typeof handlePdfResponse>[0]) => {
        void handlePdfResponse(res);
      };
      const popupDownloadHandler = (dl: {
        failure(): Promise<string | null>;
        path(): Promise<string | null>;
        saveAs(p: string): Promise<void>;
        suggestedFilename?(): string;
      }) => {
        if (!clickStarted || capturedPopupDownload) return;
        capturedPopupDownload = dl;
        resolvePopupDownload?.(dl);
      };
      popup.on('response', popupRespHandler as never);
      popup.on('download', popupDownloadHandler as never);
      popupCleanups.push(() => {
        try {
          popup.off?.('response', popupRespHandler as never);
        } catch {
          // Ignore cleanup errors
        }
        try {
          popup.off?.('download', popupDownloadHandler as never);
        } catch {
          // Ignore cleanup errors
        }
      });
    };

    const hasPageOn = typeof page.on === 'function';
    const hasContextOn = typeof conn.context?.on === 'function';
    if (hasPageOn) {
      page.on('response', handlePdfResponse as never);
    }
    if (hasContextOn) {
      conn.context.on('page', handleNewPopup as never);
    }

    let lastDlErr: unknown = null;
    try {
      await downloadBtn.waitFor({ state: 'visible', timeout: 10_000 });
      // Ensure download button is enabled before clicking
      if (typeof page.waitForFunction === 'function' && taggedModalSel) {
        const fullDlSel = `${taggedModalSel} ${downloadBtnSel}`;
        const enabled = await page
          .waitForFunction(
            (sel: string) => {
              const btn = document.querySelector(sel) as HTMLButtonElement | null;
              if (!btn) return false;
              const st = getComputedStyle(btn);
              if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) <= 0.05) return false;
              return !btn.disabled && btn.getAttribute('aria-disabled') !== 'true';
            },
            fullDlSel,
            { timeout: 10_000 }
          )
          .then(() => true)
          .catch(() => false);
        if (!enabled) {
          throw new Error('Butonul Descarca PDF nu este activ.');
        }
      } else if (typeof downloadBtn.isDisabled === 'function') {
        const disabled = await downloadBtn.isDisabled().catch(() => false);
        if (disabled) {
          throw new Error('Butonul Descarca PDF nu este activ.');
        }
      }

      const dlLabel = ((await downloadBtn.innerText?.().catch(() => '')) || '').trim();
      assertNotBannedAction(dlLabel, george.bannedActionTexts);

      // Layers 2.1 (Chrome download event + 1 clean retry) & 2.2 (concurrent HTTP application/pdf capture)
      const maxDlAttempts = modalDomVerified ? 2 : 1;
      for (let dlAttempt = 1; dlAttempt <= maxDlAttempts; dlAttempt++) {
        if (dlAttempt === 2) {
          const stillVisible = await downloadBtn.isVisible?.().catch(() => false);
          if (!stillVisible) break;
        }

        try {
          capturedPopupDownload = null;
          const popupDownloadPromise = new Promise<{
            failure(): Promise<string | null>;
            path(): Promise<string | null>;
            saveAs(p: string): Promise<void>;
            suggestedFilename?(): string;
          }>((resolve) => {
            resolvePopupDownload = resolve;
          });
          const rawPageDownloadPromise = page.waitForEvent('download', { timeout: 25_000 });
          rawPageDownloadPromise.catch(() => undefined);
          const downloadPromise = hasContextOn
            ? Promise.race([rawPageDownloadPromise, popupDownloadPromise])
            : rawPageDownloadPromise;
          clickStarted = true;
          await downloadBtn.click();

          // Prefer Layer 2.1 download event; if Layer 2.2 captures a valid PDF response first,
          // give Layer 2.1 a 1.5s grace window before settling on Layer 2.2.
          const raceResult = hasPageOn
            ? await Promise.race([
                downloadPromise
                  .then((dl) => ({ source: 'download' as const, dl }))
                  .catch((err: unknown) => ({ source: 'download_err' as const, err })),
                responsePdfPromise.then(
                  (buf) =>
                    new Promise<{ source: 'response'; buf: Buffer } | { source: 'download'; dl: Awaited<typeof downloadPromise> }>(
                      (resolve) => {
                        const timer = setTimeout(() => resolve({ source: 'response', buf }), 1_500);
                        downloadPromise
                          .then((dl) => {
                            clearTimeout(timer);
                            resolve({ source: 'download', dl });
                          })
                          .catch(() => {
                            clearTimeout(timer);
                            resolve({ source: 'response', buf });
                          });
                      }
                    )
                )
              ])
            : { source: 'download' as const, dl: await downloadPromise };

          if (raceResult.source === 'response') {
            const finalSize = saveVerifiedBuffer(raceResult.buf);
            this.emitStageMetric('bank_pdf_download', dlStart, 'ok', 'PDF_DOWNLOADED_RESPONSE', dlAttempt);
            return {
              kind: 'verified',
              pdfPath: stagingPdfPath,
              sizeBytes: finalSize,
              modalDomVerified,
              proofCaptureMethod: 'official_bcr_server_pdf',
              bankTransactionDate,
              bankVerifiedAt,
              bankStatusEvidence,
              bankPrintedReference,
              sourceHolderName,
              detailedStatus,
              diagnosticCode
            };
          }

          if (raceResult.source === 'download_err') {
            throw raceResult.err;
          }

          const download = raceResult.dl;
          if (
            typeof download.suggestedFilename === 'function' &&
            hasContradictingDrId(download.suggestedFilename(), drId)
          ) {
            throw new Error(
              `Fișierul PDF descărcat aparține unui alt ordin decât ${drId}.`
            );
          }
          if (typeof download.failure === 'function') {
            const failureReason = await download.failure();
            if (failureReason) {
              throw new Error(`Descărcarea PDF oficial BCR a eșuat: ${failureReason}`);
            }
          }

          const tempSavedPath = await download.path().catch(() => null);
          mkdirSync(dirname(stagingPdfPath), { recursive: true, mode: 0o700 });
          let finalSize: number;
          if (!tempSavedPath) {
            const dlTmpPath = `${stagingPdfPath}.${process.pid}.${Date.now()}.dl.tmp`;
            try {
              await download.saveAs(dlTmpPath);
              const buf = readFileSync(dlTmpPath);
              finalSize = saveVerifiedBuffer(buf);
            } finally {
              try {
                rmSync(dlTmpPath, { force: true });
              } catch {
                // Ignore temp cleanup error
              }
            }
          } else {
            const buf = readFileSync(tempSavedPath);
            finalSize = saveVerifiedBuffer(buf);
          }

          this.emitStageMetric('bank_pdf_download', dlStart, 'ok', 'PDF_DOWNLOADED_EVENT', dlAttempt);

          return {
            kind: 'verified',
            pdfPath: stagingPdfPath,
            sizeBytes: finalSize,
            modalDomVerified,
            proofCaptureMethod: 'official_bcr_server_pdf',
            bankTransactionDate,
            bankVerifiedAt,
            bankStatusEvidence,
            bankPrintedReference,
            sourceHolderName,
            detailedStatus,
            diagnosticCode
          };
        } catch (attemptErr) {
          lastDlErr = attemptErr;
          // If Layer 2.2 already caught a valid PDF response during the failed download attempt, use it right away!
          if (capturedResponsePdf) {
            const finalSize = saveVerifiedBuffer(capturedResponsePdf);
            this.emitStageMetric('bank_pdf_download', dlStart, 'ok', 'PDF_DOWNLOADED_RESPONSE', dlAttempt);
            return {
              kind: 'verified',
              pdfPath: stagingPdfPath,
              sizeBytes: finalSize,
              modalDomVerified,
              proofCaptureMethod: 'official_bcr_server_pdf',
              bankTransactionDate,
              bankVerifiedAt,
              bankStatusEvidence,
              bankPrintedReference,
              sourceHolderName,
              detailedStatus,
              diagnosticCode
            };
          }
        }
      }

      // Layer 2.3 (CDP Page.printToPDF of verified modal) — STRICTLY ONLY when modalDomVerified === true,
      // modalMode is html_text (has verifiable HTML text layer for unpdf!), AND Layers 2.1 + 2.2 both failed!
      if (
        modalDomVerified &&
        modalReady.modalMode !== 'image_receipt' &&
        taggedModalSel &&
        typeof conn.context?.newCDPSession === 'function' &&
        typeof page.evaluate === 'function'
      ) {
        let cdp: CDPSession | null = null;
        try {
          await page.evaluate((sel: string) => {
            document.getElementById('um-modal-print-isolate')?.remove();
            const style = document.createElement('style');
            style.id = 'um-modal-print-isolate';
            style.textContent = `
              @media print {
                body * {
                  visibility: hidden !important;
                }
                ${sel}, ${sel} * {
                  visibility: visible !important;
                }
                ${sel} {
                  position: fixed !important;
                  left: 0 !important;
                  top: 0 !important;
                  width: 100% !important;
                  max-width: 100% !important;
                  margin: 0 !important;
                  padding: 16px !important;
                  box-shadow: none !important;
                  background: #ffffff !important;
                  color: #000000 !important;
                  overflow: visible !important;
                  max-height: none !important;
                  height: auto !important;
                }
              }
            `;
            document.head.appendChild(style);
          }, taggedModalSel);

          cdp = await conn.context.newCDPSession(page);
          const timestampIso = new Date().toISOString();
          const firstResult = (await cdp.send(
            'Page.printToPDF',
            buildPrintPdfParams({ orderId: drId, url: page.url(), timestampIso, retryCompact: false }) as never
          )) as { data: string };
          let pdfBuffer = Buffer.from(firstResult.data, 'base64');

          if (pdfBuffer.length > GEORGE_MAX_PDF_BYTES) {
            const retryResult = (await cdp.send(
              'Page.printToPDF',
              buildPrintPdfParams({ orderId: drId, url: page.url(), timestampIso, retryCompact: true }) as never
            )) as { data: string };
            pdfBuffer = Buffer.from(retryResult.data, 'base64');
          }

          const finalSize = saveVerifiedBuffer(pdfBuffer);
          this.emitStageMetric('bank_pdf_download', dlStart, 'ok', 'PDF_FALLBACK_MODAL_CDP');
          return {
            kind: 'verified',
            pdfPath: stagingPdfPath,
            sizeBytes: finalSize,
            modalDomVerified: true,
            proofCaptureMethod: 'cdp_print_fallback',
            bankTransactionDate,
            bankVerifiedAt,
            bankStatusEvidence,
            bankPrintedReference,
            sourceHolderName,
            detailedStatus,
            diagnosticCode
          };
        } catch (cdpErr) {
          lastDlErr = cdpErr;
        } finally {
          await page
            .evaluate(() => {
              document.getElementById('um-modal-print-isolate')?.remove();
            })
            .catch(() => undefined);
          await cdp?.detach().catch(() => undefined);
        }
      }

      throw lastDlErr ?? new Error('Descărcarea PDF-ului oficial BCR a eșuat.');
    } catch (dlErr) {
      this.emitStageMetric('bank_pdf_download', dlStart, 'fail', 'MODAL_PDF_DOWNLOAD_FAILED');
      if (modalDomVerified) {
        return {
          kind: 'verified',
          pdfPath: null,
          sizeBytes: 0,
          modalDomVerified: true,
          bankTransactionDate,
          bankVerifiedAt,
          bankStatusEvidence,
          bankPrintedReference,
          sourceHolderName,
          detailedStatus,
          diagnosticCode: 'MODAL_PDF_DOWNLOAD_FAILED',
          pdfErrorMessageRo:
            'Plata a fost confirmată și verificată, însă descărcarea PDF-ului oficial BCR a eșuat. Poți relua doar descărcarea dovezii.',
          rawError: dlErr
        };
      }
      throw dlErr;
    } finally {
      if (hasPageOn) {
        try {
          page.off?.('response', handlePdfResponse as never);
        } catch {
          // Ignore cleanup errors
        }
      }
      if (hasContextOn) {
        try {
          conn.context.off?.('page', handleNewPopup as never);
        } catch {
          // Ignore cleanup errors
        }
      }
      for (const cleanup of popupCleanups) {
        cleanup();
      }
      if (typeof page.keyboard?.press === 'function') {
        await page.keyboard.press('Escape').catch(() => undefined);
      }
      if (typeof downloadBtn.waitFor === 'function') {
        await downloadBtn.waitFor({ state: 'hidden', timeout: 3_000 }).catch(() => undefined);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Secondary Fallback: #/orders + #/orders/print/<orderId> raw CDP printToPDF
  // ---------------------------------------------------------------------------

  private async findMatchingLegacyOrder(
    page: Page,
    preSubmitIds: readonly string[],
    expected: {
      paymentReference: string;
      amountBani: string;
      beneficiaryName?: string;
      destinationIban?: string;
      sourceIban?: string;
      submittedAt?: string | null;
    }
  ): Promise<
    | { kind: 'unique'; orderId: string }
    | { kind: 'none' }
    | { kind: 'ambiguous'; count: number }
  > {
    const george = this.manifestService.getManifest().george;
    await page.goto(`${this.baseUrl}/${george.ordersHashRoute}`, { waitUntil: 'domcontentloaded' });
    if (!george.ordersRow?.length) return { kind: 'none' };

    const rows = page.locator(george.ordersRow.join(', '));
    const count = await rows.count().catch(() => 0);
    const matches: string[] = [];

    for (let i = 0; i < count; i++) {
      const row = rows.nth(i);
      const attrId = (await row.getAttribute('data-order-id').catch(() => null))?.trim() ?? '';
      let orderId = attrId;
      if (!orderId) {
        const printHref = await row
          .locator('a[href*="/orders/print/"]')
          .first()
          .getAttribute('href')
          .catch(() => null);
        const match = printHref ? /\/orders\/print\/([^/?#]+)/.exec(printHref) : null;
        orderId = match?.[1] ?? '';
      }
      if (!orderId || preSubmitIds.includes(orderId)) continue;

      const rowText = await row.innerText().catch(() => '');
      if (matchLegacyOrderRow(rowText, expected)) {
        matches.push(orderId);
      }
    }

    if (matches.length === 1 && matches[0]) {
      return { kind: 'unique', orderId: matches[0] };
    }
    if (matches.length > 1) {
      this.onLog?.(
        'warn',
        `Ambiguous legacy order match (${matches.length} candidates) — refusing automatic confirmation.`
      );
      return { kind: 'ambiguous', count: matches.length };
    }
    return { kind: 'none' };
  }

  private async captureFallbackCdpPdf(
    conn: ActiveBankConnection,
    bankOrderId: string,
    stagingPdfPath: string
  ): Promise<{ pdfPath: string; sizeBytes: number }> {
    const george = this.manifestService.getManifest().george;
    const printUrl = `${this.baseUrl}/${george.printHashRoutePrefix}${encodeURIComponent(bankOrderId)}?returnUrl=%2Forders`;

    await conn.page.goto(printUrl, { waitUntil: 'networkidle' });
    if (typeof conn.page.waitForFunction === 'function') {
      await conn.page
        .waitForFunction(
          (id: string) => {
            const text = (document.body?.innerText ?? '').trim();
            return text.length > 30 && (text.includes(id) || /ordin|transfer|tranzact|iban/i.test(text));
          },
          bankOrderId,
          { timeout: 15_000 }
        )
        .catch(() => undefined);
    }
    await this.waitForSpinnerHidden(conn.page, 5_000);

    const cdp: CDPSession = await conn.context.newCDPSession(conn.page);
    try {
      const timestampIso = new Date().toISOString();
      const firstResult = (await cdp.send(
        'Page.printToPDF',
        buildPrintPdfParams({ orderId: bankOrderId, url: printUrl, timestampIso, retryCompact: false }) as never
      )) as { data: string };

      let pdfBuffer = Buffer.from(firstResult.data, 'base64');

      if (pdfBuffer.length > GEORGE_MAX_PDF_BYTES) {
        const retryResult = (await cdp.send(
          'Page.printToPDF',
          buildPrintPdfParams({ orderId: bankOrderId, url: printUrl, timestampIso, retryCompact: true }) as never
        )) as { data: string };
        pdfBuffer = Buffer.from(retryResult.data, 'base64');
      }

      if (!isValidPdfBuffer(pdfBuffer) || pdfBuffer.length > GEORGE_MAX_PDF_BYTES) {
        throw new Error(`PDF fallback CDP invalid (lipsește %PDF-/%%EOF) sau prea mare (${pdfBuffer.length} bytes).`);
      }

      writeAtomic(stagingPdfPath, pdfBuffer);
      return { pdfPath: stagingPdfPath, sizeBytes: pdfBuffer.length };
    } finally {
      await cdp.detach().catch(() => undefined);
    }
  }

  /**
   * Waits on the active George ID signing screen WITHOUT navigating away prematurely.
   * Never treats leaving `payment-form` (e.g. `#/orders/sign/...`) or pending/unsigned
   * states (`1 transfer in asteptare` / `Salvat`) as completed!
   */
  private async waitForSigningScreenResolution(
    page: Page,
    preSubmitTxIds: readonly string[],
    ordersHashRoute: string,
    timeoutMs: number
  ): Promise<'completed' | 'rejected' | 'duplicate_ambiguous' | 'timeout'> {
    const deadline = Date.now() + timeoutMs;
    const intermediateSignBtnRe =
      /^(semneaz[aă](?:\s+acum|\s+plata|\s+cu\s+george\s*id|\s+transferul)?|confirm[aă]\s+(?:transferul|plata)|trimite\s+plata|trimite\s+notificare)$/i;
    const george = this.manifestService.getManifest().george;
    let signedButtonClicked = false;
    let firstIteration = true;

    await page.bringToFront?.().catch(() => undefined);

    while (Date.now() < deadline) {
      // Evaluate current DOM/modal state FIRST before sleeping/waiting for a delta!
      if (!firstIteration) {
        const remainingMs = Math.max(0, deadline - Date.now());
        if (remainingMs <= 0) break;
        const sliceMs = Math.min(remainingMs, Math.min(Math.max(this.settleDelayMs, 5), 2_000));

        if (typeof page.waitForFunction === 'function') {
          const lastSnapshot = await page.locator('body').innerText().catch(() => '');
          const lastUrl = page.url();
          await page
            .waitForFunction(
              (prev: { url: string; len: number }) =>
                location.href !== prev.url || (document.body?.innerText ?? '').length !== prev.len,
              { url: lastUrl, len: lastSnapshot.length },
              { timeout: sliceMs }
            )
            .catch(() => undefined);
        } else {
          await new Promise((resolve) => setTimeout(resolve, sliceMs));
        }
      }
      firstIteration = false;

      const currentUrl = page.url();
      let bodyTextRaw: string;
      try {
        bodyTextRaw = await page.locator('body').innerText();
      } catch (err) {
        if (isFatalBrowserClosedError(err)) {
          throw err;
        }
        // Transient navigation/context swap mid-poll: retry on next iteration
        continue;
      }

      // CRITICAL: After submitAttempted = true, ANY duplicate-transfer modal is ambiguous.
      // NEVER click "Transfer nou" and auto-resubmit post-submit — lock for reconciliation!
      const dupModal = await this.handleDuplicateTransferModalIfPresent(page, george.bannedActionTexts, {
        allowClickNewTransfer: false
      });
      if (dupModal.action !== 'none') {
        this.onLog?.(
          'warn',
          `Post-submit duplicate/continue modal detected (${dupModal.action}) — stopping safely without resubmitting.`
        );
        return 'duplicate_ambiguous';
      }

      let hasNewDebitRow = false;
      if (/\/currentAccount\/[^/]+\/transactions/i.test(currentUrl)) {
        const currentDrIds = await this.readDebitTransactionIds(page).catch(() => []);
        hasNewDebitRow = currentDrIds.some((id) => !preSubmitTxIds.includes(id));
      }

      let confirmedOrdersCount = 0;
      if (currentUrl.includes(ordersHashRoute) && !/\/orders\/(print|sign)\//i.test(currentUrl)) {
        const orderRowSel = george.ordersRow;
        if (orderRowSel?.length) {
          confirmedOrdersCount = await page.locator(orderRowSel.join(', ')).count?.().catch(() => 0);
        }
      }

      const state = evaluateSigningScreenState({
        currentUrl,
        bodyText: bodyTextRaw,
        ordersHashRoute,
        hasNewDebitRow,
        confirmedOrdersCount
      });

      if (state === 'rejected') return 'rejected';
      if (state === 'completed') {
        // Only click "Vezi lista tranzactii" when still on a confirmation/signing screen
        // (if George already redirected to #/orders or /transactions, proceed immediately with 0ms delay).
        const alreadyOnOrders =
          currentUrl.includes(ordersHashRoute) && !/\/orders\/(print|sign)\//i.test(currentUrl);
        const alreadyOnTx = /\/currentAccount\/[^/]+\/transactions/i.test(currentUrl);
        if (!alreadyOnTx && !alreadyOnOrders) {
          await this.tryClickViewTransactionsButton(page, george.bannedActionTexts).catch(() => false);
        }
        return 'completed';
      }

      // Click a single review/signing confirmation button at most once if George shows an intermediate step
      if (!signedButtonClicked) {
        const buttons = page.locator('button');
        const btnCount = await buttons.count?.().catch(() => 0);
        const matches: Array<{ loc: ReturnType<Page['locator']>; label: string }> = [];
        for (let i = 0; i < btnCount; i++) {
          const b = buttons.nth(i);
          if (!(await b.isVisible().catch(() => false))) continue;
          if (await b.isDisabled().catch(() => true)) continue;
          const lbl = ((await b.innerText().catch(() => '')) || '').replace(/\s+/g, ' ').trim();
          if (!lbl) continue;
          // Explicitly exclude Finalizeaza, Salveaza, and batch "Semneaza toate" buttons
          if (/finalizeaz[aă]|salveaz[aă]|semneaz[aă]\s+toate/i.test(lbl)) continue;
          if (intermediateSignBtnRe.test(lbl)) {
            assertNotBannedAction(lbl, george.bannedActionTexts);
            matches.push({ loc: b, label: lbl });
          }
        }
        if (matches.length === 1 && matches[0]) {
          signedButtonClicked = true;
          await matches[0].loc.click();
        }
      }
    }

    return 'timeout';
  }

  private async tryLogout(page: Page): Promise<void> {
    const george = this.manifestService.getManifest().george;
    try {
      const logoutSelectors = george.logoutButton ?? ['button[data-cy="nav-logout"]'];
      const logoutBtn = await findFirstVisible(page, logoutSelectors);
      if (logoutBtn) {
        const label = (await logoutBtn.innerText().catch(() => '')).trim();
        assertNotBannedAction(label, george.bannedActionTexts);

        const logoutRespPromise =
          typeof page.waitForResponse === 'function'
            ? page
                .waitForResponse(
                  (res) => /logout|sign-?out|endsession|revoke|session/i.test(res.url()),
                  { timeout: 10_000 }
                )
                .catch(() => undefined)
            : null;
        const leftSpaPromise =
          typeof page.waitForURL === 'function'
            ? page
                .waitForURL((u) => !isGeorgePostLoginUrl(u.href), { timeout: 10_000 })
                .then(() => true)
                .catch(() => false)
            : null;

        await logoutBtn.click();
        const confirmBtn = await findFirstVisible(page, george.logoutConfirmButton);
        if (confirmBtn) {
          await confirmBtn.click();
        }

        // Wait for BCR server to invalidate session and leave post-login SPA
        if (leftSpaPromise) {
          const left = await leftSpaPromise;
          if (!left) {
            this.onLog?.('warn', 'Deconectarea din BCR George nu a părăsit sesiunea autentificată în 10s.');
          } else if (logoutRespPromise) {
            await Promise.race([
              logoutRespPromise,
              new Promise<void>((resolve) => setTimeout(resolve, 300))
            ]);
          }
        } else if (logoutRespPromise) {
          await logoutRespPromise;
        }
      }
    } catch (err) {
      this.onLog?.('warn', `Deconectarea din BCR George a întâmpinat o eroare: ${String(err)}`);
    }
  }
}
