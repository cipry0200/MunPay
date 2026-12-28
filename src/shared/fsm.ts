/**
 * Transfer lifecycle finite-state machine (FSM) and idempotency lock classification.
 */

export const TRANSFER_STATUSES = [
  'DISCOVERED',
  'USER_CONFIRMED',
  'INITIATING',
  'AWAITING_BIOMETRIC_PAY',
  'GEORGE_CONFIRMED',
  'PDF_VERIFIED',
  'PORTAL_UPLOADED',
  'CASHIER_NOTIFIED',
  'COMPLETED',
  'ABORTED',
  'REJECTED_PRE_SUBMIT',
  'UNKNOWN_PENDING_RECONCILE',
  'EXPIRED_NOT_EXECUTED',
  'PARTIAL_FAILED_PDF',
  'PARTIAL_FAILED_PORTAL',
  'PARTIAL_FAILED_WHATSAPP'
] as const;

export type TransferStatus = (typeof TRANSFER_STATUSES)[number];

/**
 * Statuses excluded from the SQLite partial UNIQUE index, allowing a safe retry
 * of the same `(portal_account_id, consumption_id, invoice_id)`.
 */
export const NON_LOCKING_STATUSES = [
  'ABORTED',
  'REJECTED_PRE_SUBMIT',
  'EXPIRED_NOT_EXECUTED'
] as const satisfies readonly TransferStatus[];

export type NonLockingStatus = (typeof NON_LOCKING_STATUSES)[number];

export function isNonLockingStatus(status: TransferStatus): status is NonLockingStatus {
  return (NON_LOCKING_STATUSES as readonly string[]).includes(status);
}

/**
 * Statuses representing a post-debit/in-flight operation that requires attention
 * or read-only recovery (never re-initiating the bank transfer).
 */
export const ATTENTION_STATUSES: readonly TransferStatus[] = [
  'GEORGE_CONFIRMED',
  'PDF_VERIFIED',
  'UNKNOWN_PENDING_RECONCILE',
  'PARTIAL_FAILED_PDF',
  'PARTIAL_FAILED_PORTAL',
  'PARTIAL_FAILED_WHATSAPP'
];

export const PARTIAL_FAILED_STATUSES: readonly TransferStatus[] = [
  'PARTIAL_FAILED_PDF',
  'PARTIAL_FAILED_PORTAL',
  'PARTIAL_FAILED_WHATSAPP'
];

/**
 * Statuses where a bank transfer has definitely been confirmed (or proof attached manually).
 * Never allow overwriting back to an earlier/non-locking state during backup merge or recovery.
 */
export const POST_COMMIT_STATUSES: readonly TransferStatus[] = [
  'GEORGE_CONFIRMED',
  'PDF_VERIFIED',
  'PORTAL_UPLOADED',
  'CASHIER_NOTIFIED',
  'COMPLETED',
  'PARTIAL_FAILED_PDF',
  'PARTIAL_FAILED_PORTAL',
  'PARTIAL_FAILED_WHATSAPP'
];

export const LEGAL_TRANSITIONS: Readonly<Record<TransferStatus, readonly TransferStatus[]>> = {
  DISCOVERED: [
    'USER_CONFIRMED',
    'PDF_VERIFIED', // Manual attach ("Am plătit deja")
    'PORTAL_UPLOADED', // "Deja încărcată pe portal — trimite doar casierului"
    'ABORTED'
  ],
  USER_CONFIRMED: ['INITIATING', 'ABORTED'],
  INITIATING: [
    'AWAITING_BIOMETRIC_PAY',
    'REJECTED_PRE_SUBMIT',
    'ABORTED',
    'UNKNOWN_PENDING_RECONCILE'
  ],
  AWAITING_BIOMETRIC_PAY: [
    'GEORGE_CONFIRMED',
    'REJECTED_PRE_SUBMIT',
    'UNKNOWN_PENDING_RECONCILE'
  ],
  GEORGE_CONFIRMED: ['PDF_VERIFIED', 'PARTIAL_FAILED_PDF'],
  PDF_VERIFIED: ['PORTAL_UPLOADED', 'PARTIAL_FAILED_PORTAL'],
  PORTAL_UPLOADED: ['CASHIER_NOTIFIED', 'PARTIAL_FAILED_WHATSAPP', 'COMPLETED'],
  CASHIER_NOTIFIED: ['COMPLETED'],
  COMPLETED: [],
  ABORTED: [],
  REJECTED_PRE_SUBMIT: [],
  UNKNOWN_PENDING_RECONCILE: [
    'GEORGE_CONFIRMED',
    'PDF_VERIFIED', // Guarded manual resolution: "S-a executat — atașează dovada PDF"
    'EXPIRED_NOT_EXECUTED'
  ],
  EXPIRED_NOT_EXECUTED: [],
  PARTIAL_FAILED_PDF: ['PDF_VERIFIED'],
  PARTIAL_FAILED_PORTAL: ['PORTAL_UPLOADED'],
  PARTIAL_FAILED_WHATSAPP: ['CASHIER_NOTIFIED', 'COMPLETED']
};

export function canTransition(from: TransferStatus, to: TransferStatus): boolean {
  return LEGAL_TRANSITIONS[from].includes(to);
}

export function assertLegalTransition(from: TransferStatus, to: TransferStatus): void {
  if (!canTransition(from, to)) {
    throw new Error(`Tranziție de stare ilegală: ${from} -> ${to}`);
  }
}

/**
 * Deterministic status rank used during non-destructive backup merge so a newer
 * `COMPLETED` or `UNKNOWN_PENDING_RECONCILE` record is never regressed by an older backup.
 */
export const STATUS_PROTECTION_RANK: Readonly<Record<TransferStatus, number>> = {
  ABORTED: 0,
  REJECTED_PRE_SUBMIT: 0,
  EXPIRED_NOT_EXECUTED: 0,
  DISCOVERED: 10,
  USER_CONFIRMED: 20,
  INITIATING: 30,
  AWAITING_BIOMETRIC_PAY: 40,
  UNKNOWN_PENDING_RECONCILE: 95,
  GEORGE_CONFIRMED: 50,
  PARTIAL_FAILED_PDF: 55,
  PDF_VERIFIED: 60,
  PARTIAL_FAILED_PORTAL: 65,
  PORTAL_UPLOADED: 70,
  PARTIAL_FAILED_WHATSAPP: 75,
  CASHIER_NOTIFIED: 80,
  COMPLETED: 100
};
