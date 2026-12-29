/**
 * SQLite schema definition, forward-only migrations, default settings, and pure row mappers
 * for `LedgerStore`. Kept separate so storage invariants stay easy to inspect and test.
 */

import type { DatabaseSync } from 'node:sqlite';
import { NON_LOCKING_STATUSES, STATUS_PROTECTION_RANK } from '../../shared/fsm';
import { DEFAULT_ALLOWED_CONFERENCE_IBANS } from '../../shared/iban';
import { DEFAULT_TEMPLATES } from '../../shared/templates';
import type {
  AdvanceAllocation,
  AdvanceAllocationStatus,
  AdvanceCutoffMode,
  AdvancePortalUploadState,
  AdvanceReconciliation,
  AdvanceReconciliationKind,
  AdvanceReconciliationStatus,
  AdvanceSource,
  AdvanceSourceKind,
  AdvanceSourceStatus,
  AppSettings,
  CashierPaymentMethod,
  CashierRequest,
  CashierRequestMode,
  CashierRequestStatus,
  CashierSettlement,
  CashierSettlementAllocation,
  CashierSettlementKind,
  ChurchLocation,
  ImportedStatementEntry,
  InvoiceRecord,
  LocationRule,
  PaymentTransfer,
  PortalAccount,
  StatementMatchConfidence,
  TransferStatus
} from '../../shared/types';

export { STATUS_PROTECTION_RANK };

export const LATEST_SCHEMA_VERSION = 13;

export const NON_LOCKING_SQL_LIST = NON_LOCKING_STATUSES.map((s) => `'${s}'`).join(', ');

export const DEFAULT_SETTINGS: AppSettings = {
  defaultSourceIban: '',
  defaultSourceLabel: '',
  allowedConferenceIbans: [...DEFAULT_ALLOWED_CONFERENCE_IBANS],
  amountWarningBani: '50000', // 500,00 RON
  amountHardBlockBani: '1500000', // 15.000,00 RON
  whatsappMode: 'wa_me_manual',
  whatsappAutoSendTosAccepted: false,
  customBrowserPath: '',
  remoteManifestEnabled: false,
  remoteManifestUrl: '',
  proofTemplateTu: DEFAULT_TEMPLATES.proof.tu,
  proofTemplatePolite: DEFAULT_TEMPLATES.proof.dumneavoastra,
  reimbursementTemplateTu: DEFAULT_TEMPLATES.reimbursement.tu,
  reimbursementTemplatePolite: DEFAULT_TEMPLATES.reimbursement.dumneavoastra,
  advanceRequestTemplateTu: DEFAULT_TEMPLATES.advanceRequest.tu,
  advanceRequestTemplatePolite: DEFAULT_TEMPLATES.advanceRequest.dumneavoastra,
  hasStoredGeorgeUserId: false,
  hasCompletedOnboarding: false,
  manifestVersion: '1.0.0',
  manifestGeorgeReady: false,
  postRestoreSyncRequired: false,
  postRestoreSyncReasonRo: null,
  lastRestoredBackupAt: null,
  localProofRetentionDays: 30,
  activePortalAccountId: null,
  sourceIbanByAccountId: {},
  invoicesGroupBy: 'churches',
  locationOrderByAccount: {}
};

export type SqlRow = Record<string, unknown>;

export function asString(value: unknown, fallback = ''): string {
  if (value === null || value === undefined) return fallback;
  return String(value);
}

export function asNullableString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return String(value);
}

export function asNumber(value: unknown, fallback = 0): number {
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && value.trim() !== '') return Number(value);
  return fallback;
}

export function asNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  return asNumber(value);
}

export function asBool(value: unknown): boolean {
  return asNumber(value, 0) !== 0;
}

export function asStringArray(value: unknown): string[] {
  if (typeof value !== 'string' || value.trim() === '') return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

export const SCHEMA_V1_DDL = `
  CREATE TABLE IF NOT EXISTS portal_accounts (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    email TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('biserici', 'personal')),
    last_sync_at TEXT,
    last_anaf_sync_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS church_locations (
    portal_account_id TEXT NOT NULL,
    consumption_id TEXT NOT NULL,
    name TEXT NOT NULL,
    iban TEXT NOT NULL DEFAULT '',
    pay_enabled INTEGER NOT NULL DEFAULT 1,
    pay_op_enabled INTEGER NOT NULL DEFAULT 0,
    rule TEXT NOT NULL DEFAULT 'BANK_TRANSFER'
      CHECK(rule IN ('BANK_TRANSFER', 'SKIP_EXTERNAL_FUND', 'TRACK_ADVANCE', 'PERSONAL_NO_CASHIER')),
    cashier_name TEXT NOT NULL DEFAULT '',
    cashier_phone_e164 TEXT NOT NULL DEFAULT '',
    formality TEXT NOT NULL DEFAULT 'dumneavoastra' CHECK(formality IN ('tu', 'dumneavoastra')),
    send_reimbursement_template INTEGER NOT NULL DEFAULT 0,
    dashboard_balance_bani INTEGER NOT NULL DEFAULT 0,
    computed_balance_bani INTEGER NOT NULL DEFAULT 0,
    balance_reconciled INTEGER NOT NULL DEFAULT 1,
    last_sync_at TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (portal_account_id, consumption_id),
    FOREIGN KEY (portal_account_id) REFERENCES portal_accounts(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS invoices_cache (
    id TEXT PRIMARY KEY,
    portal_account_id TEXT NOT NULL,
    consumption_id TEXT NOT NULL,
    invoice_id TEXT NOT NULL,
    location_name TEXT NOT NULL,
    provider_name TEXT NOT NULL,
    cif TEXT NOT NULL DEFAULT '',
    invoice_number TEXT NOT NULL,
    referinta_conferinta TEXT NOT NULL DEFAULT '',
    issue_date TEXT NOT NULL,
    due_date TEXT,
    suma_bani INTEGER NOT NULL,
    paid_amount_bani INTEGER NOT NULL DEFAULT 0,
    remaining_bani INTEGER NOT NULL,
    currency_id TEXT NOT NULL DEFAULT '',
    paid_flag INTEGER NOT NULL DEFAULT 0,
    payment_status INTEGER NOT NULL DEFAULT 0,
    is_paid INTEGER NOT NULL DEFAULT 0,
    documents_blob_id TEXT,
    has_attachment INTEGER NOT NULL DEFAULT 0,
    op_number TEXT,
    op_date TEXT,
    classification TEXT NOT NULL,
    blocking_reason TEXT,
    shared_sibling_locations_json TEXT NOT NULL DEFAULT '[]',
    offsetting_pair_invoice_ids_json TEXT NOT NULL DEFAULT '[]',
    destination_iban TEXT NOT NULL DEFAULT '',
    pay_enabled INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL,
    UNIQUE (portal_account_id, consumption_id, invoice_id),
    FOREIGN KEY (portal_account_id) REFERENCES portal_accounts(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS payment_transfers (
    id TEXT PRIMARY KEY,
    batch_id TEXT,
    portal_account_id TEXT NOT NULL,
    consumption_id TEXT NOT NULL,
    invoice_id TEXT NOT NULL,
    invoice_number TEXT NOT NULL,
    location_name TEXT NOT NULL,
    provider_name TEXT NOT NULL,
    issue_date TEXT NOT NULL,
    amount_bani INTEGER NOT NULL,
    currency TEXT NOT NULL DEFAULT 'RON',
    source_iban TEXT NOT NULL,
    destination_iban TEXT NOT NULL,
    beneficiary_name TEXT NOT NULL,
    payment_reference TEXT NOT NULL,
    reference_compacted INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL,
    bank_order_id TEXT,
    bank_printed_reference TEXT,
    balance_before_bani INTEGER,
    balance_after_bani INTEGER,
    pre_submit_order_ids_json TEXT NOT NULL DEFAULT '[]',
    proof_source TEXT,
    proof_verification_method TEXT,
    staging_pdf_path TEXT,
    archived_pdf_path TEXT,
    pdf_sha256 TEXT,
    pdf_size_bytes INTEGER,
    portal_blob_id TEXT,
    portal_verified_at TEXT,
    whatsapp_mode TEXT,
    whatsapp_ack_at TEXT,
    whatsapp_template_mode TEXT,
    skip_whatsapp INTEGER NOT NULL DEFAULT 0,
    bank_confirmed_at TEXT,
    bank_verified_at TEXT,
    bank_status_evidence TEXT,
    submitted_at TEXT,
    push_expires_at TEXT,
    last_error_code TEXT,
    last_error_message_ro TEXT,
    last_error_technical TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE UNIQUE INDEX IF NOT EXISTS ux_active_transfer_invoice
    ON payment_transfers (portal_account_id, consumption_id, invoice_id)
    WHERE status NOT IN (${NON_LOCKING_SQL_LIST});

  CREATE UNIQUE INDEX IF NOT EXISTS ux_transfer_bank_order_id
    ON payment_transfers (bank_order_id)
    WHERE bank_order_id IS NOT NULL;

  CREATE INDEX IF NOT EXISTS ix_transfers_status
    ON payment_transfers (status);

  CREATE INDEX IF NOT EXISTS ix_transfers_issue_date
    ON payment_transfers (issue_date);

  CREATE TABLE IF NOT EXISTS audit_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    scope TEXT NOT NULL,
    level TEXT NOT NULL,
    entity_id TEXT,
    message TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
`;

export const SCHEMA_V4_TABLES_DDL = `
  CREATE TABLE IF NOT EXISTS invoice_cashier_requests (
    id TEXT PRIMARY KEY,
    portal_account_id TEXT NOT NULL,
    consumption_id TEXT NOT NULL,
    invoice_record_id TEXT NOT NULL,
    invoice_id TEXT NOT NULL,
    invoice_number TEXT NOT NULL,
    mode TEXT NOT NULL CHECK(mode IN ('advance_request', 'reimbursement_request')),
    status TEXT NOT NULL CHECK(status IN ('drafted', 'opened_whatsapp', 'confirmed_sent', 'cancelled')),
    requested_bani INTEGER NOT NULL,
    message_text TEXT NOT NULL,
    requested_at TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS ix_cashier_requests_invoice
    ON invoice_cashier_requests (invoice_record_id);

  CREATE INDEX IF NOT EXISTS ix_cashier_requests_location
    ON invoice_cashier_requests (portal_account_id, consumption_id);

  CREATE TABLE IF NOT EXISTS cashier_settlements (
    id TEXT PRIMARY KEY,
    portal_account_id TEXT NOT NULL,
    consumption_id TEXT NOT NULL,
    location_name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('advance_from_cashier', 'reimbursement_from_cashier', 'reversal')),
    reverses_settlement_id TEXT,
    method TEXT NOT NULL CHECK(method IN ('cash', 'bank_transfer')),
    total_amount_bani INTEGER NOT NULL,
    settled_at TEXT NOT NULL,
    reference TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS ix_cashier_settlements_location
    ON cashier_settlements (portal_account_id, consumption_id);

  CREATE INDEX IF NOT EXISTS ix_cashier_settlements_settled_at
    ON cashier_settlements (settled_at);

  CREATE INDEX IF NOT EXISTS ix_cashier_settlements_reverses
    ON cashier_settlements (reverses_settlement_id)
    WHERE reverses_settlement_id IS NOT NULL;

  CREATE TABLE IF NOT EXISTS cashier_settlement_allocations (
    id TEXT PRIMARY KEY,
    settlement_id TEXT NOT NULL,
    invoice_record_id TEXT NOT NULL,
    invoice_id TEXT NOT NULL,
    invoice_number TEXT NOT NULL,
    amount_bani INTEGER NOT NULL,
    FOREIGN KEY (settlement_id) REFERENCES cashier_settlements(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS ix_cashier_allocations_settlement
    ON cashier_settlement_allocations (settlement_id);

  CREATE INDEX IF NOT EXISTS ix_cashier_allocations_invoice
    ON cashier_settlement_allocations (invoice_record_id);

  CREATE TABLE IF NOT EXISTS imported_statement_entries (
    id TEXT PRIMARY KEY,
    fingerprint TEXT NOT NULL UNIQUE,
    source_file_name TEXT NOT NULL,
    booking_date TEXT NOT NULL,
    amount_bani INTEGER NOT NULL,
    currency TEXT NOT NULL DEFAULT 'RON',
    direction TEXT NOT NULL CHECK(direction IN ('debit', 'credit')),
    counterparty_name TEXT NOT NULL DEFAULT '',
    counterparty_iban TEXT NOT NULL DEFAULT '',
    payment_reference TEXT NOT NULL DEFAULT '',
    bank_order_id TEXT,
    matched_transfer_id TEXT,
    matched_invoice_record_id TEXT,
    match_confidence TEXT NOT NULL CHECK(match_confidence IN ('exact', 'manual_confirmed', 'ambiguous', 'unmatched', 'duplicate')),
    imported_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS ix_imported_stmt_booking_date
    ON imported_statement_entries (booking_date);

  CREATE INDEX IF NOT EXISTS ix_imported_stmt_matched_transfer
    ON imported_statement_entries (matched_transfer_id)
    WHERE matched_transfer_id IS NOT NULL;
`;

export const SCHEMA_V5_TABLES_DDL = `
  CREATE TABLE IF NOT EXISTS hidden_invoices (
    portal_account_id TEXT NOT NULL,
    consumption_id TEXT NOT NULL,
    invoice_id TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    hidden_at TEXT NOT NULL,
    PRIMARY KEY (portal_account_id, consumption_id, invoice_id)
  );
`;

export const SCHEMA_V11_ADVANCE_DDL = `
  CREATE TABLE IF NOT EXISTS advance_sources (
    id TEXT PRIMARY KEY,
    portal_account_id TEXT NOT NULL,
    consumption_id TEXT NOT NULL,
    location_name TEXT NOT NULL,
    provider_name TEXT NOT NULL DEFAULT '',
    source_kind TEXT NOT NULL CHECK(source_kind IN ('invoice_paid', 'manual_credit')),
    source_invoice_record_id TEXT,
    source_invoice_number TEXT NOT NULL DEFAULT '',
    source_transfer_id TEXT,
    initial_amount_bani INTEGER NOT NULL CHECK(initial_amount_bani > 0),
    note TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'archived')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE UNIQUE INDEX IF NOT EXISTS ux_advance_source_invoice_active
    ON advance_sources (source_invoice_record_id)
    WHERE source_invoice_record_id IS NOT NULL AND status = 'active';

  CREATE INDEX IF NOT EXISTS ix_advance_sources_location
    ON advance_sources (portal_account_id, consumption_id, status);

  CREATE TABLE IF NOT EXISTS advance_allocations (
    id TEXT PRIMARY KEY,
    advance_source_id TEXT NOT NULL,
    target_invoice_record_id TEXT NOT NULL,
    portal_account_id TEXT NOT NULL,
    consumption_id TEXT NOT NULL,
    target_invoice_id TEXT NOT NULL,
    target_invoice_number TEXT NOT NULL,
    target_provider_name TEXT NOT NULL,
    target_issue_date TEXT NOT NULL,
    allocated_bani INTEGER NOT NULL CHECK(allocated_bani > 0),
    status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'reversed')),
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    reversed_at TEXT,
    FOREIGN KEY (advance_source_id) REFERENCES advance_sources(id) ON DELETE RESTRICT
  );

  CREATE UNIQUE INDEX IF NOT EXISTS ux_advance_alloc_pair_active
    ON advance_allocations (advance_source_id, target_invoice_record_id)
    WHERE status = 'active';

  CREATE INDEX IF NOT EXISTS ix_advance_alloc_source
    ON advance_allocations (advance_source_id, status);

  CREATE INDEX IF NOT EXISTS ix_advance_alloc_target
    ON advance_allocations (target_invoice_record_id, status);
`;

export const SCHEMA_V12_ADVANCE_RECON_DDL = `
  CREATE TABLE IF NOT EXISTS advance_reconciliations (
    id TEXT PRIMARY KEY,
    advance_source_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('checkpoint', 'adjustment')),
    cutoff_mode TEXT CHECK(cutoff_mode IS NULL OR cutoff_mode IN ('cutoff_date', 'as_of_now')),
    effective_date TEXT NOT NULL,
    confirmed_balance_bani INTEGER CHECK(confirmed_balance_bani IS NULL OR confirmed_balance_bani >= 0),
    delta_bani INTEGER NOT NULL,
    linked_invoice_record_id TEXT,
    document_rel_path TEXT,
    document_file_name TEXT NOT NULL DEFAULT '',
    document_sha256 TEXT,
    document_size_bytes INTEGER,
    note TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'reversed')),
    created_at TEXT NOT NULL,
    reversed_at TEXT,
    FOREIGN KEY (advance_source_id) REFERENCES advance_sources(id) ON DELETE RESTRICT
  );

  CREATE INDEX IF NOT EXISTS ix_advance_reconciliations_source_active
    ON advance_reconciliations (advance_source_id, status, effective_date DESC, created_at DESC, id DESC);

  CREATE UNIQUE INDEX IF NOT EXISTS ux_advance_recon_linked_invoice_active
    ON advance_reconciliations (advance_source_id, linked_invoice_record_id)
    WHERE linked_invoice_record_id IS NOT NULL AND status = 'active';
`;

export function applyLedgerMigrations(db: DatabaseSync, fromVersion: number): void {
  if (fromVersion < 1) {
    db.exec(SCHEMA_V1_DDL);
    db.exec(SCHEMA_V4_TABLES_DDL);
    db.exec(SCHEMA_V5_TABLES_DDL);
    db.exec(SCHEMA_V11_ADVANCE_DDL);
    db.exec(SCHEMA_V12_ADVANCE_RECON_DDL);
    db.exec('PRAGMA user_version = 1;');
  }

  if (fromVersion < 2) {
    const cols = db.prepare('PRAGMA table_info(payment_transfers)').all() as SqlRow[];
    const hasCol = cols.some((c) => asString(c.name) === 'proof_verification_method');
    if (!hasCol) {
      db.exec('ALTER TABLE payment_transfers ADD COLUMN proof_verification_method TEXT;');
    }
    db.exec('PRAGMA user_version = 2;');
  }

  if (fromVersion < 3) {
    const cols = db.prepare('PRAGMA table_info(payment_transfers)').all() as SqlRow[];
    const hasCol = cols.some((c) => asString(c.name) === 'bank_confirmed_at');
    if (!hasCol) {
      db.exec('ALTER TABLE payment_transfers ADD COLUMN bank_confirmed_at TEXT;');
    }
    db.exec('PRAGMA user_version = 3;');
  }

  if (fromVersion < 4) {
    db.exec(SCHEMA_V4_TABLES_DDL);
    db.exec('PRAGMA user_version = 4;');
  }

  if (fromVersion < 5) {
    db.exec(SCHEMA_V5_TABLES_DDL);
    db.exec('PRAGMA user_version = 5;');
  }

  if (fromVersion < 6) {
    const cols = db.prepare('PRAGMA table_info(payment_transfers)').all() as SqlRow[];
    const hasCol = cols.some((c) => asString(c.name) === 'skip_whatsapp');
    if (!hasCol) {
      db.exec('ALTER TABLE payment_transfers ADD COLUMN skip_whatsapp INTEGER NOT NULL DEFAULT 0;');
    }
    db.exec("UPDATE payment_transfers SET skip_whatsapp = 1 WHERE whatsapp_mode = 'skipped_user';");
    db.exec('PRAGMA user_version = 6;');
  }

  if (fromVersion < 7) {
    const cols = db.prepare('PRAGMA table_info(payment_transfers)').all() as SqlRow[];
    const hasCol = cols.some((c) => asString(c.name) === 'whatsapp_template_mode');
    if (!hasCol) {
      db.exec('ALTER TABLE payment_transfers ADD COLUMN whatsapp_template_mode TEXT;');
    }
    db.exec('PRAGMA user_version = 7;');
  }

  if (fromVersion < 8) {
    const cols = db.prepare('PRAGMA table_info(payment_transfers)').all() as SqlRow[];
    if (!cols.some((c) => asString(c.name) === 'bank_verified_at')) {
      db.exec('ALTER TABLE payment_transfers ADD COLUMN bank_verified_at TEXT;');
    }
    if (!cols.some((c) => asString(c.name) === 'bank_status_evidence')) {
      db.exec('ALTER TABLE payment_transfers ADD COLUMN bank_status_evidence TEXT;');
    }
    db.exec('PRAGMA user_version = 8;');
  }

  if (fromVersion < 9) {
    const cols = db.prepare('PRAGMA table_info(payment_transfers)').all() as SqlRow[];
    if (!cols.some((c) => asString(c.name) === 'bank_printed_reference')) {
      db.exec('ALTER TABLE payment_transfers ADD COLUMN bank_printed_reference TEXT;');
    }
    db.exec('PRAGMA user_version = 9;');
  }

  if (fromVersion < 10) {
    // TRACK_ADVANCE was removed from location rules in favor of invoice-level advance handling.
    db.exec("UPDATE church_locations SET rule = 'BANK_TRANSFER' WHERE rule = 'TRACK_ADVANCE';");
    db.exec('PRAGMA user_version = 10;');
  }

  if (fromVersion < 11) {
    db.exec(SCHEMA_V11_ADVANCE_DDL);
    db.exec('PRAGMA user_version = 11;');
  }

  if (fromVersion < 12) {
    db.exec(SCHEMA_V12_ADVANCE_RECON_DDL);
    const allocCols = db.prepare('PRAGMA table_info(advance_allocations)').all() as SqlRow[];
    if (!allocCols.some((c) => asString(c.name) === 'portal_blob_id')) {
      db.exec('ALTER TABLE advance_allocations ADD COLUMN portal_blob_id TEXT;');
    }
    if (!allocCols.some((c) => asString(c.name) === 'portal_verified_at')) {
      db.exec('ALTER TABLE advance_allocations ADD COLUMN portal_verified_at TEXT;');
    }
    if (!allocCols.some((c) => asString(c.name) === 'portal_proof_rel_path')) {
      db.exec('ALTER TABLE advance_allocations ADD COLUMN portal_proof_rel_path TEXT;');
    }
    db.exec('PRAGMA user_version = 12;');
  }

  if (fromVersion < 13) {
    const srcCols = db.prepare('PRAGMA table_info(advance_sources)').all() as SqlRow[];
    if (!srcCols.some((c) => asString(c.name) === 'provider_cif')) {
      db.exec('ALTER TABLE advance_sources ADD COLUMN provider_cif TEXT;');
    }
    const allocCols = db.prepare('PRAGMA table_info(advance_allocations)').all() as SqlRow[];
    if (!allocCols.some((c) => asString(c.name) === 'portal_upload_state')) {
      db.exec('ALTER TABLE advance_allocations ADD COLUMN portal_upload_state TEXT;');
    }
    db.exec(`
      UPDATE advance_allocations
      SET portal_upload_state = 'confirmed'
      WHERE portal_upload_state IS NULL
        AND (
          (portal_verified_at IS NOT NULL AND TRIM(portal_verified_at) != '')
          OR (portal_blob_id IS NOT NULL AND TRIM(portal_blob_id) != '')
        );
    `);
    db.exec(`
      UPDATE advance_sources
      SET provider_cif = (
        SELECT NULLIF(TRIM(i.cif), '')
        FROM invoices_cache i
        WHERE i.id = advance_sources.source_invoice_record_id
      )
      WHERE provider_cif IS NULL
        AND source_invoice_record_id IS NOT NULL
        AND TRIM(provider_name) != '';
    `);
    db.exec('PRAGMA user_version = 13;');
  }
}

export function mapPortalAccountRow(row: SqlRow): PortalAccount {
  return {
    id: asString(row.id),
    label: asString(row.label),
    email: asString(row.email),
    kind: asString(row.kind) as PortalAccount['kind'],
    hasStoredPassword: false, // hydrated by IPC layer from SecretVault
    lastSyncAt: asNullableString(row.last_sync_at),
    lastAnafSyncAt: asNullableString(row.last_anaf_sync_at),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at)
  };
}

export function mapLocationRow(row: SqlRow): ChurchLocation {
  return {
    portalAccountId: asString(row.portal_account_id),
    consumptionId: asString(row.consumption_id),
    name: asString(row.name),
    iban: asString(row.iban),
    payEnabled: asBool(row.pay_enabled),
    payOpEnabled: asBool(row.pay_op_enabled),
    rule: asString(row.rule) as LocationRule,
    cashierName: asString(row.cashier_name),
    cashierPhoneE164: asString(row.cashier_phone_e164),
    formality: asString(row.formality, 'dumneavoastra') as ChurchLocation['formality'],
    sendReimbursementTemplate: asBool(row.send_reimbursement_template),
    dashboardBalanceBani: asString(row.dashboard_balance_bani, '0'),
    computedBalanceBani: asString(row.computed_balance_bani, '0'),
    balanceReconciled: asBool(row.balance_reconciled),
    lastSyncAt: asNullableString(row.last_sync_at),
    updatedAt: asString(row.updated_at)
  };
}

export function mapInvoiceRow(row: SqlRow): InvoiceRecord {
  const isPaid = asBool(row.is_paid);
  const activeTransferId = asNullableString(row.active_transfer_id);
  const remainingStr = asString(row.remaining_bani, '0');
  const advanceCoveredStr = asString(row.advance_covered_bani, '0');
  const advanceCovered = BigInt(advanceCoveredStr || '0');
  const remaining = BigInt(remainingStr || '0');
  const advancePortalBlobId = asNullableString(row.advance_portal_blob_id);
  const advancePortalVerifiedAt = asNullableString(row.advance_portal_verified_at);
  const rawAdvUploadState = asNullableString(row.advance_portal_upload_state);
  const advancePortalUploadState: AdvancePortalUploadState | null =
    rawAdvUploadState === 'confirmed' || rawAdvUploadState === 'pending_uncertain'
      ? rawAdvUploadState
      : advancePortalVerifiedAt || advancePortalBlobId
        ? 'confirmed'
        : null;
  const advanceLinkedAdj = BigInt(asString(row.advance_linked_adj_bani, '0'));
  const suma = BigInt(asString(row.suma_bani, '0'));
  const hasDoubleCountingConflict =
    asBool(row.advance_double_counting_conflict) ||
    (suma > 0n && advanceCovered + advanceLinkedAdj > suma);
  const allPreAnchor = asBool(row.advance_all_pre_anchor);
  const advanceFields: Partial<InvoiceRecord> = {};
  if (advanceCovered > 0n) {
    const netToPay = isPaid ? 0n : remaining > advanceCovered ? remaining - advanceCovered : 0n;
    advanceFields.advanceCoveredBani = advanceCovered.toString(10);
    advanceFields.netToPayBani = netToPay.toString(10);
    if (advancePortalBlobId) advanceFields.advancePortalBlobId = advancePortalBlobId;
    if (advancePortalVerifiedAt) advanceFields.advancePortalVerifiedAt = advancePortalVerifiedAt;
    if (advancePortalUploadState) {
      advanceFields.advancePortalUploadState = advancePortalUploadState;
    }
    if (!isPaid && remaining < advanceCovered) {
      advanceFields.advanceOverAllocated = true;
    }
    if (isPaid && !activeTransferId && !advancePortalVerifiedAt && !allPreAnchor) {
      advanceFields.advancePortalPaidConflict = true;
    }
  }
  if (hasDoubleCountingConflict) {
    advanceFields.advanceDoubleCountingConflict = true;
  }

  return {
    id: asString(row.id),
    portalAccountId: asString(row.portal_account_id),
    consumptionId: asString(row.consumption_id),
    invoiceId: asString(row.invoice_id),
    locationName: asString(row.location_name),
    providerName: asString(row.provider_name),
    cif: asString(row.cif),
    invoiceNumber: asString(row.invoice_number),
    referintaConferinta: asString(row.referinta_conferinta),
    issueDate: asString(row.issue_date),
    dueDate: asNullableString(row.due_date),
    sumaBani: asString(row.suma_bani, '0'),
    paidAmountBani: asString(row.paid_amount_bani, '0'),
    remainingBani: remainingStr,
    currencyId: asString(row.currency_id),
    paidFlag: asBool(row.paid_flag),
    paymentStatus: asNumber(row.payment_status, 0),
    isPaid,
    documentsBlobId: asNullableString(row.documents_blob_id),
    hasAttachment: asBool(row.has_attachment),
    opNumber: asNullableString(row.op_number),
    opDate: asNullableString(row.op_date),
    classification: asString(row.classification) as InvoiceRecord['classification'],
    blockingReason: asNullableString(row.blocking_reason),
    sharedSiblingLocations: asStringArray(row.shared_sibling_locations_json),
    offsettingPairInvoiceIds: asStringArray(row.offsetting_pair_invoice_ids_json),
    destinationIban: asString(row.destination_iban),
    payEnabled: asBool(row.pay_enabled),
    activeTransferId,
    activeTransferStatus: asNullableString(row.active_transfer_status) as TransferStatus | null,
    isHidden: asBool(row.is_hidden),
    hiddenReason: asNullableString(row.hidden_reason),
    hiddenAt: asNullableString(row.hidden_at),
    ...advanceFields,
    updatedAt: asString(row.updated_at)
  };
}

export function mapAdvanceSourceRow(row: SqlRow): AdvanceSource {
  const initial = BigInt(asString(row.initial_amount_bani, '0'));
  const consumed = BigInt(asString(row.consumed_bani, '0'));
  const remaining = initial > consumed ? initial - consumed : 0n;
  return {
    id: asString(row.id),
    portalAccountId: asString(row.portal_account_id),
    consumptionId: asString(row.consumption_id),
    locationName: asString(row.location_name),
    providerName: asString(row.provider_name),
    providerCif: asNullableString(row.provider_cif),
    sourceKind: asString(row.source_kind) as AdvanceSourceKind,
    sourceInvoiceRecordId: asNullableString(row.source_invoice_record_id),
    sourceInvoiceNumber: asString(row.source_invoice_number),
    sourceTransferId: asNullableString(row.source_transfer_id),
    initialAmountBani: initial.toString(10),
    consumedBani: consumed.toString(10),
    remainingBani: remaining.toString(10),
    note: asString(row.note),
    status: asString(row.status, 'active') as AdvanceSourceStatus,
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at)
  };
}

export function mapAdvanceAllocationRow(row: SqlRow): AdvanceAllocation {
  const portalBlobId = asNullableString(row.portal_blob_id);
  const portalVerifiedAt = asNullableString(row.portal_verified_at);
  const rawUploadState = asNullableString(row.portal_upload_state);
  const portalUploadState: AdvancePortalUploadState | null =
    rawUploadState === 'confirmed' || rawUploadState === 'pending_uncertain'
      ? rawUploadState
      : portalVerifiedAt || portalBlobId
        ? 'confirmed'
        : null;
  return {
    id: asString(row.id),
    advanceSourceId: asString(row.advance_source_id),
    targetInvoiceRecordId: asString(row.target_invoice_record_id),
    portalAccountId: asString(row.portal_account_id),
    consumptionId: asString(row.consumption_id),
    targetInvoiceId: asString(row.target_invoice_id),
    targetInvoiceNumber: asString(row.target_invoice_number),
    targetProviderName: asString(row.target_provider_name),
    targetIssueDate: asString(row.target_issue_date),
    allocatedBani: asString(row.allocated_bani, '0'),
    status: asString(row.status, 'active') as AdvanceAllocationStatus,
    note: asString(row.note),
    createdAt: asString(row.created_at),
    reversedAt: asNullableString(row.reversed_at),
    portalBlobId,
    portalVerifiedAt,
    portalProofRelPath: asNullableString(row.portal_proof_rel_path),
    portalUploadState
  };
}

export function mapAdvanceReconciliationRow(row: SqlRow): AdvanceReconciliation {
  return {
    id: asString(row.id),
    advanceSourceId: asString(row.advance_source_id),
    kind: asString(row.kind) as AdvanceReconciliationKind,
    cutoffMode: asNullableString(row.cutoff_mode) as AdvanceCutoffMode | null,
    effectiveDate: asString(row.effective_date),
    confirmedBalanceBani: asNullableString(row.confirmed_balance_bani),
    deltaBani: asString(row.delta_bani, '0'),
    linkedInvoiceRecordId: asNullableString(row.linked_invoice_record_id),
    documentRelPath: asNullableString(row.document_rel_path),
    documentFileName: asString(row.document_file_name),
    documentSha256: asNullableString(row.document_sha256),
    documentSizeBytes: asNullableNumber(row.document_size_bytes),
    note: asString(row.note),
    status: asString(row.status, 'active') as AdvanceReconciliationStatus,
    createdAt: asString(row.created_at),
    reversedAt: asNullableString(row.reversed_at)
  };
}

export function mapTransferRow(row: SqlRow): PaymentTransfer {
  return {
    id: asString(row.id),
    batchId: asNullableString(row.batch_id),
    portalAccountId: asString(row.portal_account_id),
    consumptionId: asString(row.consumption_id),
    invoiceId: asString(row.invoice_id),
    invoiceNumber: asString(row.invoice_number),
    locationName: asString(row.location_name),
    providerName: asString(row.provider_name),
    issueDate: asString(row.issue_date),
    amountBani: asString(row.amount_bani, '0'),
    currency: 'RON',
    sourceIban: asString(row.source_iban),
    destinationIban: asString(row.destination_iban),
    beneficiaryName: asString(row.beneficiary_name),
    paymentReference: asString(row.payment_reference),
    referenceCompacted: asBool(row.reference_compacted),
    status: asString(row.status) as TransferStatus,
    bankOrderId: asNullableString(row.bank_order_id),
    bankPrintedReference: asNullableString(row.bank_printed_reference),
    balanceBeforeBani: asNullableString(row.balance_before_bani),
    balanceAfterBani: asNullableString(row.balance_after_bani),
    preSubmitOrderIds: asStringArray(row.pre_submit_order_ids_json),
    proofSource: asNullableString(row.proof_source) as PaymentTransfer['proofSource'],
    proofVerificationMethod: asNullableString(
      row.proof_verification_method
    ) as PaymentTransfer['proofVerificationMethod'],
    stagingPdfPath: asNullableString(row.staging_pdf_path),
    archivedPdfPath: asNullableString(row.archived_pdf_path),
    pdfSha256: asNullableString(row.pdf_sha256),
    pdfSizeBytes: asNullableNumber(row.pdf_size_bytes),
    portalBlobId: asNullableString(row.portal_blob_id),
    portalVerifiedAt: asNullableString(row.portal_verified_at),
    whatsappMode: asNullableString(row.whatsapp_mode) as PaymentTransfer['whatsappMode'],
    whatsappAckAt: asNullableString(row.whatsapp_ack_at),
    whatsappTemplateMode: asNullableString(
      row.whatsapp_template_mode
    ) as PaymentTransfer['whatsappTemplateMode'],
    skipWhatsApp: asBool(row.skip_whatsapp),
    bankConfirmedAt: asNullableString(row.bank_confirmed_at),
    bankVerifiedAt: asNullableString(row.bank_verified_at),
    bankStatusEvidence: asNullableString(
      row.bank_status_evidence
    ) as PaymentTransfer['bankStatusEvidence'],
    submittedAt: asNullableString(row.submitted_at),
    pushExpiresAt: asNullableString(row.push_expires_at),
    lastErrorCode: asNullableString(row.last_error_code),
    lastErrorMessageRo: asNullableString(row.last_error_message_ro),
    lastErrorTechnical: asNullableString(row.last_error_technical),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at)
  };
}

export function mapCashierRequestRow(row: SqlRow): CashierRequest {
  return {
    id: asString(row.id),
    portalAccountId: asString(row.portal_account_id),
    consumptionId: asString(row.consumption_id),
    invoiceRecordId: asString(row.invoice_record_id),
    invoiceId: asString(row.invoice_id),
    invoiceNumber: asString(row.invoice_number),
    mode: asString(row.mode) as CashierRequestMode,
    status: asString(row.status) as CashierRequestStatus,
    requestedBani: asString(row.requested_bani, '0'),
    messageText: asString(row.message_text),
    requestedAt: asString(row.requested_at),
    note: asString(row.note),
    updatedAt: asString(row.updated_at)
  };
}

export function mapCashierSettlementAllocationRow(row: SqlRow): CashierSettlementAllocation {
  return {
    id: asString(row.id),
    settlementId: asString(row.settlement_id),
    invoiceRecordId: asString(row.invoice_record_id),
    invoiceId: asString(row.invoice_id),
    invoiceNumber: asString(row.invoice_number),
    amountBani: asString(row.amount_bani, '0')
  };
}

export function mapCashierSettlementRow(
  row: SqlRow,
  allocations: CashierSettlementAllocation[] = []
): CashierSettlement {
  return {
    id: asString(row.id),
    portalAccountId: asString(row.portal_account_id),
    consumptionId: asString(row.consumption_id),
    locationName: asString(row.location_name),
    kind: asString(row.kind) as CashierSettlementKind,
    reversesSettlementId: asNullableString(row.reverses_settlement_id),
    method: asString(row.method) as CashierPaymentMethod,
    totalAmountBani: asString(row.total_amount_bani, '0'),
    settledAt: asString(row.settled_at),
    reference: asString(row.reference),
    note: asString(row.note),
    allocations,
    createdAt: asString(row.created_at)
  };
}

export function mapImportedStatementEntryRow(row: SqlRow): ImportedStatementEntry {
  return {
    id: asString(row.id),
    fingerprint: asString(row.fingerprint),
    sourceFileName: asString(row.source_file_name),
    bookingDate: asString(row.booking_date),
    amountBani: asString(row.amount_bani, '0'),
    currency: asString(row.currency, 'RON'),
    direction: asString(row.direction) as ImportedStatementEntry['direction'],
    counterpartyName: asString(row.counterparty_name),
    counterpartyIban: asString(row.counterparty_iban),
    paymentReference: asString(row.payment_reference),
    bankOrderId: asNullableString(row.bank_order_id),
    matchedTransferId: asNullableString(row.matched_transfer_id),
    matchedInvoiceRecordId: asNullableString(row.matched_invoice_record_id),
    matchConfidence: asString(row.match_confidence) as StatementMatchConfidence,
    importedAt: asString(row.imported_at)
  };
}
