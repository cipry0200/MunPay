/**
 * Anonymous monotonic stage-timing telemetry for bank verification and recovery.
 *
 * Strictly forbids recording raw DOM text, DR/order IDs, IBANs, amounts, references,
 * URLs, account identifiers, or personal data. Only stage names, outcome categories,
 * normalized diagnostic codes, monotonic durations (`ms`), and retry attempt numbers
 * are permitted.
 */

import { performance } from 'node:perf_hooks';

export type BankStageName =
  | 'bank_login'
  | 'bank_overview_accounts'
  | 'bank_tx_history_load'
  | 'bank_tx_history_recheck'
  | 'bank_form_ready'
  | 'bank_signing_wait'
  | 'bank_dr_expand'
  | 'bank_modal_wait'
  | 'bank_modal_verify'
  | 'bank_pdf_download'
  | 'bank_logout'
  | 'reconcile_total'
  | 'portal_upload';

export type StageOutcomeCode = 'ok' | 'retry' | 'fail' | 'timeout' | 'cancelled';

export const STAGE_DIAGNOSTIC_CODES = {
  TX_HISTORY_LOAD_TIMEOUT: 'TX_HISTORY_LOAD_TIMEOUT',
  MODAL_ANCHORED_BY_DOWNLOAD_BTN: 'MODAL_ANCHORED_BY_DOWNLOAD_BTN',
  MODAL_IMAGE_RECEIPT_VERIFIED: 'MODAL_IMAGE_RECEIPT_VERIFIED',
  MODAL_DATE_MISSING: 'MODAL_DATE_MISSING',
  PDF_DOWNLOADED_EVENT: 'PDF_DOWNLOADED_EVENT',
  PDF_DOWNLOADED_RESPONSE: 'PDF_DOWNLOADED_RESPONSE',
  PDF_FALLBACK_MODAL_CDP: 'PDF_FALLBACK_MODAL_CDP'
} as const;

export type StageDiagnosticCode =
  (typeof STAGE_DIAGNOSTIC_CODES)[keyof typeof STAGE_DIAGNOSTIC_CODES];

export interface StageTimingMetric {
  stage: BankStageName;
  outcome: StageOutcomeCode;
  code: string;
  durationMs: number;
  attempt?: number;
}

const SAFE_CODE_RE = /^[A-Z0-9_]{1,48}$/;

export function sanitizeStageCode(raw: string | null | undefined, fallback = 'UNKNOWN'): string {
  if (!raw) return fallback;
  const upper = raw
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  return SAFE_CODE_RE.test(upper) ? upper : fallback;
}

export function startMonotonicTimer(): number {
  return performance.now();
}

export function measureStageMetric(
  stage: BankStageName,
  startMs: number,
  outcome: StageOutcomeCode,
  code: string,
  attempt?: number
): StageTimingMetric {
  const metric: StageTimingMetric = {
    stage,
    outcome,
    code: sanitizeStageCode(code),
    durationMs: Math.max(0, Math.round(performance.now() - startMs))
  };
  if (typeof attempt === 'number' && Number.isInteger(attempt) && attempt >= 1) {
    metric.attempt = attempt;
  }
  return metric;
}

/**
 * Formats an anonymous stage timing metric for structured diagnostic logs.
 * Contains zero bank identifiers, amounts, IBANs, raw DOM text, or personal data.
 */
export function formatAnonymousStageLog(metric: StageTimingMetric): string {
  const code = sanitizeStageCode(metric.code);
  const dur = Math.max(0, Math.round(metric.durationMs));
  const attemptPart =
    typeof metric.attempt === 'number' && Number.isInteger(metric.attempt) && metric.attempt >= 1
      ? ` attempt=${metric.attempt}`
      : '';
  return `[stage=${metric.stage} outcome=${metric.outcome} code=${code} durationMs=${dur}${attemptPart}]`;
}
