/**
 * Calm, zero-jargon Romanian display formatters for the desktop GUI.
 * Never expose technical acronyms (SQLite, CDP, SHA-256, CSRF, Turnstile, DOM, E.164)
 * in primary user copy.
 */

import {
  formatRoDateBucharest,
  formatRoDateTimeBucharest,
  getRelativeDueDateBadge,
  type RelativeDueDateBadge
} from '@shared/date-ro';
import type {
  InvoiceClassification,
  LocationRule,
  ProofSource,
  TransferStatus
} from '@shared/types';

export { getRelativeDueDateBadge, type RelativeDueDateBadge };

export type BadgeTone = 'neutral' | 'blue' | 'green' | 'amber' | 'red';

const RO_MONTHS_FULL = [
  'Ianuarie',
  'Februarie',
  'Martie',
  'Aprilie',
  'Mai',
  'Iunie',
  'Iulie',
  'August',
  'Septembrie',
  'Octombrie',
  'Noiembrie',
  'Decembrie'
] as const;

export function formatRoDate(isoDate: string | null | undefined): string {
  if (!isoDate || !isoDate.trim()) return '—';
  return formatRoDateBucharest(isoDate) || '—';
}

export function formatRoDateTime(iso: string | null | undefined): string {
  if (!iso || !iso.trim()) return 'Niciodată';
  return formatRoDateTimeBucharest(iso) || 'Niciodată';
}

export function formatMonthLabel(yyyyMm: string): string {
  if (!yyyyMm || yyyyMm === '0000-00') return 'Fără dată';
  const match = /^(\d{4})-(\d{2})$/.exec(yyyyMm);
  if (!match) return yyyyMm;
  const monthIdx = Number.parseInt(match[2]!, 10) - 1;
  const monthName = RO_MONTHS_FULL[monthIdx];
  return monthName ? `${monthName} ${match[1]}` : yyyyMm;
}

export function extractInvoiceYear(issueDate: string | null | undefined): string {
  if (!issueDate) return 'Fără dată';
  const match = /^(\d{4})/.exec(issueDate.trim());
  return match ? match[1]! : 'Fără dată';
}

export function extractInvoiceMonthKey(issueDate: string | null | undefined): string {
  if (!issueDate) return '0000-00';
  const match = /^(\d{4}-\d{2})/.exec(issueDate.trim());
  return match ? match[1]! : '0000-00';
}

export function formatFileSize(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || Number.isNaN(bytes)) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2).replace('.', ',')} MB`;
}

export function formatCountdown(seconds: number): string {
  const clamped = Math.max(0, Math.floor(seconds));
  const m = Math.floor(clamped / 60);
  const s = clamped % 60;
  if (m === 0) return `${s} sec`;
  return `${m} min ${String(s).padStart(2, '0')} sec`;
}

export function getLocationRuleMeta(rule: LocationRule): {
  label: string;
  shortLabel: string;
  description: string;
  tone: BadgeTone;
} {
  switch (rule) {
    case 'BANK_TRANSFER':
      return {
        label: 'Plătesc și anunț casierul',
        shortLabel: 'Biserică (cu casier)',
        description:
          'Plată prin BCR George și dovadă pe WhatsApp. La fiecare plată poți alege să omiți mesajul.',
        tone: 'neutral'
      };
    case 'SKIP_EXTERNAL_FUND':
      return {
        label: 'Plătit din alt fond (nu intră la mine)',
        shortLabel: 'Alt fond',
        description:
          'Facturile acestei locații rămân vizibile pentru informare, dar nu intră în suma „De plată” și nu se achită din contul tău.',
        tone: 'amber'
      };
    case 'TRACK_ADVANCE':
      return {
        label: 'Plătesc și anunț casierul',
        shortLabel: 'Biserică (cu casier)',
        description:
          'Plată prin BCR George și dovadă pe WhatsApp. Plățile din avans se gestionează acum direct în ecranul Facturi.',
        tone: 'neutral'
      };
    case 'PERSONAL_NO_CASHIER':
      return {
        label: 'Uz personal (fără casier)',
        shortLabel: 'Personal',
        description:
          'Potrivit pentru casa parohială sau locuința personală. Achiți normal prin BCR George, iar dovada se încarcă pe portal fără mesaj către casier.',
        tone: 'blue'
      };
  }
}

export function getInvoiceClassificationMeta(classification: InvoiceClassification): {
  label: string;
  tone: BadgeTone;
} {
  switch (classification) {
    case 'PAYABLE':
      return { label: 'Neachitată', tone: 'blue' };
    case 'PAID':
      return { label: 'Achitată', tone: 'green' };
    case 'CREDIT_OR_ZERO':
      return { label: 'Storno / 0 RON', tone: 'neutral' };
    case 'OFFSETTING_PAIR':
      return { label: 'Necesită verificare (±)', tone: 'amber' };
    case 'UNPAID_WITH_PROOF':
      return { label: 'Dovadă deja încărcată', tone: 'amber' };
    case 'PARTIAL_PAID':
      return { label: 'Plătită parțial', tone: 'amber' };
    case 'BLOCKED_DUMMY_REF':
      return { label: 'Fără referință conferință', tone: 'amber' };
    case 'BLOCKED_RULE':
      return { label: 'Exclusă prin regulă', tone: 'neutral' };
    case 'UNKNOWN_CURRENCY':
      return { label: 'Monedă neprecizată', tone: 'amber' };
  }
}

export function getTransferStatusMeta(status: TransferStatus): {
  label: string;
  tone: BadgeTone;
  isPostCommit: boolean;
} {
  switch (status) {
    case 'COMPLETED':
      return { label: 'Finalizată', tone: 'green', isPostCommit: true };
    case 'CASHIER_NOTIFIED':
      return { label: 'Trimisă casierului', tone: 'green', isPostCommit: true };
    case 'PORTAL_UPLOADED':
      return { label: 'Încărcată pe portal', tone: 'blue', isPostCommit: true };
    case 'PDF_VERIFIED':
      return { label: 'Dovadă salvată', tone: 'blue', isPostCommit: true };
    case 'GEORGE_CONFIRMED':
      return { label: 'Confirmată în bancă', tone: 'blue', isPostCommit: true };
    case 'INITIATING':
    case 'USER_CONFIRMED':
    case 'AWAITING_BIOMETRIC_PAY':
      return { label: 'În curs de aprobare', tone: 'blue', isPostCommit: false };
    case 'UNKNOWN_PENDING_RECONCILE':
      return { label: 'În verificare bancă', tone: 'amber', isPostCommit: false };
    case 'PARTIAL_FAILED_PDF':
      return { label: 'Lipsește salvarea dovezii', tone: 'amber', isPostCommit: true };
    case 'PARTIAL_FAILED_PORTAL':
      return { label: 'De încărcat pe portal', tone: 'amber', isPostCommit: true };
    case 'PARTIAL_FAILED_WHATSAPP':
      return { label: 'De trimis la casier', tone: 'amber', isPostCommit: true };
    case 'ABORTED':
      return { label: 'Oprită înainte de plată', tone: 'neutral', isPostCommit: false };
    case 'REJECTED_PRE_SUBMIT':
      return { label: 'Respinsă înainte de plată', tone: 'red', isPostCommit: false };
    case 'EXPIRED_NOT_EXECUTED':
      return { label: 'Expirată (neexecutată)', tone: 'neutral', isPostCommit: false };
    case 'DISCOVERED':
    default:
      return { label: 'Pregătită', tone: 'neutral', isPostCommit: false };
  }
}

export function getProofSourceLabel(source: ProofSource | null): string {
  switch (source) {
    case 'george_cdp':
      return 'BCR George';
    case 'manual_attach':
      return 'Dovadă atașată manual';
    case 'portal_existing':
      return 'Dovadă existentă pe portal';
    default:
      return '—';
  }
}

/**
 * Splits any thrown error into a calm, zero-jargon Romanian sentence and an
 * optional technical text strictly reserved for the collapsed disclosure drawer.
 */
export function splitFriendlyError(err: unknown, fallbackRo: string): {
  messageRo: string;
  technical: string;
} {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  const technical = raw || fallbackRo;

  if (!raw) {
    return { messageRo: fallbackRo, technical };
  }

  // Strip Electron IPC prefix if present
  const cleaned = raw.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/i, '').trim();

  // Detect technical jargon patterns so we never leak raw internals into main UI
  const jargonRe =
    /(SQLITE|CDP|SHA-?256|CSRF|Turnstile|DOM|E\.164|ENOENT|EACCES|TypeError|ReferenceError|SyntaxError|ZodError|net::ERR_|playwright|chromium|at\s+\w+\s+\()/i;

  if (jargonRe.test(cleaned)) {
    if (/EACCES|RemoteDebuggingAllowed|browser/i.test(cleaned)) {
      return {
        messageRo:
          'Browserul nu a putut fi pornit automat din cauza setărilor de securitate ale calculatorului. Poți folosi opțiunea „Am plătit deja — atașează dovada”.',
        technical: cleaned
      };
    }
    if (/419|CSRF|session/i.test(cleaned)) {
      return {
        messageRo:
          'Sesiunea pe portalul e-utilitati a expirat. Apasă din nou pentru a te reconecta în siguranță.',
        technical: cleaned
      };
    }
    if (/Turnstile|cloudflare/i.test(cleaned)) {
      return {
        messageRo:
          'Portalul e-utilitati cere o verificare de securitate în fereastra deschisă. Bifează căsuța din fereastră și continuă.',
        technical: cleaned
      };
    }
    if (/phase0|selector/i.test(cleaned)) {
      return {
        messageRo:
          'Plata automată în BCR George așteaptă calibrarea inițială a ecranului bancar. Până atunci poți plăti pe telefon și atașa dovada aici.',
        technical: cleaned
      };
    }
    return { messageRo: fallbackRo, technical: cleaned };
  }

  return { messageRo: cleaned || fallbackRo, technical: cleaned || fallbackRo };
}

export function detectPlatform(): 'mac' | 'windows' | 'other' {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent.toLowerCase() : '';
  if (ua.includes('mac')) return 'mac';
  if (ua.includes('win')) return 'windows';
  return 'other';
}
