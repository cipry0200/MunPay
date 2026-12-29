/**
 * Deterministic SQLite ledger backed by built-in `node:sqlite` (`DatabaseSync`).
 *
 * Key invariants:
 * - `readBigInts: true` so integer columns (including bani) never suffer IEEE-754 rounding.
 * - `PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;`
 * - Forward-only `PRAGMA user_version` migrations inside `BEGIN IMMEDIATE`,
 *   preceded by a WAL-safe `VACUUM INTO` snapshot whenever upgrading an existing DB.
 * - Partial UNIQUE index prevents double-payment of the same `(portal_account_id, consumption_id, invoice_id)`
 *   except when prior attempts ended in `ABORTED`, `REJECTED_PRE_SUBMIT`, or `EXPIRED_NOT_EXECUTED`.
 * - `UNIQUE(bank_order_id) WHERE bank_order_id IS NOT NULL` prevents linking one bank order to two invoices.
 * - Non-destructive backup merge respects `STATUS_PROTECTION_RANK` so newer `COMPLETED` or
 *   `UNKNOWN_PENDING_RECONCILE` rows are never regressed by older backups.
 */

import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  computeAdvanceSourceBalance,
  computeInvoiceAdvanceUsage,
  doesAdvanceSourceMatchProvider,
  getAllocationUndoLockReason,
  isAllocationIncludedInAnchor,
  normalizeAdvanceProviderKey,
  normalizeCif,
  pickActiveAdvanceCheckpoint
} from '../../shared/advance';
import {
  assertLegalTransition,
  ATTENTION_STATUSES,
  NON_LOCKING_STATUSES,
  STATUS_PROTECTION_RANK
} from '../../shared/fsm';
import { formatRon } from '../../shared/money';
import type {
  AdvanceAllocation,
  AdvanceCutoffMode,
  AdvanceReconciliation,
  AdvanceSource,
  AdvanceSourceKind,
  AppSettings,
  BackupImportSummary,
  BackupMode,
  BackupRestoreConflict,
  CashierRequest,
  CashierSettlement,
  CashierSettlementAllocation,
  ChurchLocation,
  HiddenInvoiceRecord,
  ImportedStatementEntry,
  InvoiceRecord,
  LocationRule,
  PaymentTransfer,
  PortalAccount,
  ReconciliationItem,
  TransferStatus,
  UpdateSettingsInput
} from '../../shared/types';
import type {
  BackupMergePreviewStats,
  BackupPayload,
  CreateTransferData,
  ILedgerStore,
  TransferFilter,
  TransitionTransferPatch,
  UpsertLocationData,
  UpsertPortalAccountData
} from '../interfaces';
import {
  computeSha256Hex,
  detectSourcePlatform,
  sanitizeBackupSettings,
  sanitizeBackupTransferForExport
} from './backup-format';
import {
  applyLedgerMigrations,
  asNullableString,
  asNumber,
  asString,
  DEFAULT_SETTINGS,
  LATEST_SCHEMA_VERSION,
  mapAdvanceAllocationRow,
  mapAdvanceReconciliationRow,
  mapAdvanceSourceRow,
  mapCashierRequestRow,
  mapCashierSettlementAllocationRow,
  mapCashierSettlementRow,
  mapImportedStatementEntryRow,
  mapInvoiceRow,
  mapLocationRow,
  mapPortalAccountRow,
  mapTransferRow,
  NON_LOCKING_SQL_LIST,
  type SqlRow
} from './ledger-schema';

export interface LedgerStoreOptions {
  dbPath: string;
  backupsDir?: string;
}

export class LedgerStore implements ILedgerStore {
  private readonly dbPath: string;
  private readonly backupsDir: string;
  private db: DatabaseSync | null = null;

  constructor(options: LedgerStoreOptions | string) {
    if (typeof options === 'string') {
      this.dbPath = options;
      this.backupsDir = join(dirname(options), 'backups');
    } else {
      this.dbPath = options.dbPath;
      this.backupsDir = options.backupsDir ?? join(dirname(options.dbPath), 'backups');
    }
  }

  open(): void {
    if (this.db) return;
    mkdirSync(dirname(this.dbPath), { recursive: true });
    mkdirSync(this.backupsDir, { recursive: true });

    const existed = existsSync(this.dbPath);
    const db = new DatabaseSync(this.dbPath, { readBigInts: true });
    this.db = db;

    db.exec('PRAGMA journal_mode=WAL;');
    db.exec('PRAGMA foreign_keys=ON;');
    db.exec('PRAGMA busy_timeout=5000;');

    const versionRow = db.prepare('PRAGMA user_version').get() as SqlRow | undefined;
    const currentVersion = asNumber(versionRow?.user_version, 0);

    if (currentVersion < LATEST_SCHEMA_VERSION) {
      if (existed && currentVersion > 0) {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const snapPath = join(this.backupsDir, `pre-migration-v${currentVersion}-${stamp}.sqlite`);
        this.createWalSnapshot(snapPath);
      }
      this.runMigrations(currentVersion);
    }

    this.reconcileVerifiedTransfersIntoCache();
    this.pruneSupersededFailedAttempts();
  }

  close(): void {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }

  private requireDb(): DatabaseSync {
    if (!this.db) {
      throw new Error('Baza de date nu este deschisă.');
    }
    return this.db;
  }

  private inTransaction<T>(fn: (db: DatabaseSync) => T): T {
    const db = this.requireDb();
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn(db);
      db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure when transaction is already aborted
      }
      throw err;
    }
  }

  createWalSnapshot(destinationPath: string): string {
    const db = this.requireDb();
    mkdirSync(dirname(destinationPath), { recursive: true });
    const escaped = destinationPath.replace(/'/g, "''");
    db.exec(`VACUUM INTO '${escaped}'`);
    return destinationPath;
  }

  /**
   * Alias matching the specification naming.
   */
  createWalSafeSnapshot(destinationPath: string): string {
    return this.createWalSnapshot(destinationPath);
  }

  private runMigrations(fromVersion: number): void {
    this.inTransaction((db) => {
      applyLedgerMigrations(db, fromVersion);
    });
  }

  // -------------------------------------------------------------------------
  // Audit events
  // -------------------------------------------------------------------------

  appendAuditEvent(
    scope: string,
    level: 'info' | 'warn' | 'error',
    message: string,
    entityId?: string | null
  ): void {
    const db = this.requireDb();
    db.prepare(
      'INSERT INTO audit_events (at, scope, level, entity_id, message) VALUES (?, ?, ?, ?, ?)'
    ).run(new Date().toISOString(), scope, level, entityId ?? null, message);
  }

  // -------------------------------------------------------------------------
  // Portal accounts
  // -------------------------------------------------------------------------

  listPortalAccounts(): PortalAccount[] {
    const rows = this.requireDb()
      .prepare('SELECT * FROM portal_accounts ORDER BY created_at ASC')
      .all() as SqlRow[];
    return rows.map((r) => this.mapPortalAccount(r));
  }

  getPortalAccount(id: string): PortalAccount | null {
    const row = this.requireDb()
      .prepare('SELECT * FROM portal_accounts WHERE id = ?')
      .get(id) as SqlRow | undefined;
    return row ? this.mapPortalAccount(row) : null;
  }

  upsertPortalAccount(data: UpsertPortalAccountData): PortalAccount {
    const now = new Date().toISOString();
    const existing = this.getPortalAccount(data.id);
    this.requireDb()
      .prepare(
        `INSERT INTO portal_accounts (id, label, email, kind, last_sync_at, last_anaf_sync_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           label = excluded.label,
           email = excluded.email,
           kind = excluded.kind,
           last_sync_at = COALESCE(excluded.last_sync_at, portal_accounts.last_sync_at),
           last_anaf_sync_at = COALESCE(excluded.last_anaf_sync_at, portal_accounts.last_anaf_sync_at),
           updated_at = excluded.updated_at`
      )
      .run(
        data.id,
        data.label,
        data.email,
        data.kind,
        data.lastSyncAt ?? existing?.lastSyncAt ?? null,
        data.lastAnafSyncAt ?? existing?.lastAnafSyncAt ?? null,
        existing?.createdAt ?? now,
        now
      );
    return this.getPortalAccount(data.id)!;
  }

  deletePortalAccount(id: string): void {
    this.requireDb().prepare('DELETE FROM portal_accounts WHERE id = ?').run(id);
  }

  reconnectImportedPortalAccount(input: {
    portalAccountId: string;
    label: string;
    email: string;
  }): PortalAccount {
    const label = input.label.trim();
    const email = input.email.trim();
    if (!label || !email) {
      throw new Error('Eticheta și adresa de email sunt obligatorii pentru reconectarea contului.');
    }

    const existing = this.getPortalAccount(input.portalAccountId);
    if (!existing) {
      throw new Error(`Contul portalului ${input.portalAccountId} nu există.`);
    }
    if (existing.email !== 'importat@local.invalid') {
      throw new Error(
        'Doar conturile importate provizoriu (importat@local.invalid) pot fi reconectate.'
      );
    }

    const now = new Date().toISOString();
    this.requireDb()
      .prepare(
        `UPDATE portal_accounts
         SET label = ?, email = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(label, email, now, input.portalAccountId);

    return this.getPortalAccount(input.portalAccountId)!;
  }

  private mapPortalAccount(row: SqlRow): PortalAccount {
    return mapPortalAccountRow(row);
  }

  // -------------------------------------------------------------------------
  // Locations
  // -------------------------------------------------------------------------

  listLocations(portalAccountId?: string): ChurchLocation[] {
    const db = this.requireDb();
    const rows = portalAccountId
      ? (db
          .prepare(
            'SELECT * FROM church_locations WHERE portal_account_id = ? ORDER BY name ASC'
          )
          .all(portalAccountId) as SqlRow[])
      : (db.prepare('SELECT * FROM church_locations ORDER BY name ASC').all() as SqlRow[]);
    return rows.map((r) => this.mapLocation(r));
  }

  getLocation(portalAccountId: string, consumptionId: string): ChurchLocation | null {
    const row = this.requireDb()
      .prepare(
        'SELECT * FROM church_locations WHERE portal_account_id = ? AND consumption_id = ?'
      )
      .get(portalAccountId, consumptionId) as SqlRow | undefined;
    return row ? this.mapLocation(row) : null;
  }

  upsertLocationFromSync(data: UpsertLocationData): ChurchLocation {
    const now = new Date().toISOString();
    const existing = this.getLocation(data.portalAccountId, data.consumptionId);
    const defaultRule: LocationRule =
      data.rule ??
      existing?.rule ??
      (this.getPortalAccount(data.portalAccountId)?.kind === 'personal'
        ? 'PERSONAL_NO_CASHIER'
        : 'BANK_TRANSFER');

    this.requireDb()
      .prepare(
        `INSERT INTO church_locations (
           portal_account_id, consumption_id, name, iban, pay_enabled, pay_op_enabled,
           rule, cashier_name, cashier_phone_e164, formality, send_reimbursement_template,
           dashboard_balance_bani, computed_balance_bani, balance_reconciled, last_sync_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(portal_account_id, consumption_id) DO UPDATE SET
           name = excluded.name,
           iban = excluded.iban,
           pay_enabled = excluded.pay_enabled,
           pay_op_enabled = excluded.pay_op_enabled,
           dashboard_balance_bani = excluded.dashboard_balance_bani,
           computed_balance_bani = excluded.computed_balance_bani,
           balance_reconciled = excluded.balance_reconciled,
           last_sync_at = excluded.last_sync_at,
           updated_at = excluded.updated_at`
      )
      .run(
        data.portalAccountId,
        data.consumptionId,
        data.name,
        data.iban,
        data.payEnabled ? 1 : 0,
        data.payOpEnabled ? 1 : 0,
        defaultRule,
        existing?.cashierName ?? '',
        existing?.cashierPhoneE164 ?? '',
        existing?.formality ?? 'dumneavoastra',
        existing?.sendReimbursementTemplate ? 1 : 0,
        BigInt(data.dashboardBalanceBani),
        BigInt(data.computedBalanceBani),
        data.balanceReconciled ? 1 : 0,
        data.lastSyncAt,
        now
      );

    return this.getLocation(data.portalAccountId, data.consumptionId)!;
  }

  updateLocationConfig(
    portalAccountId: string,
    consumptionId: string,
    patch: Pick<
      ChurchLocation,
      'rule' | 'cashierName' | 'cashierPhoneE164' | 'formality' | 'sendReimbursementTemplate'
    >
  ): ChurchLocation {
    const now = new Date().toISOString();
    const res = this.requireDb()
      .prepare(
        `UPDATE church_locations
         SET rule = ?, cashier_name = ?, cashier_phone_e164 = ?, formality = ?,
             send_reimbursement_template = ?, updated_at = ?
         WHERE portal_account_id = ? AND consumption_id = ?`
      )
      .run(
        patch.rule,
        patch.cashierName,
        patch.cashierPhoneE164,
        patch.formality,
        patch.sendReimbursementTemplate ? 1 : 0,
        now,
        portalAccountId,
        consumptionId
      );
    if (asNumber(res.changes, 0) === 0) {
      throw new Error('Locația solicitată nu a fost găsită.');
    }
    return this.getLocation(portalAccountId, consumptionId)!;
  }

  private mapLocation(row: SqlRow): ChurchLocation {
    return mapLocationRow(row);
  }

  // -------------------------------------------------------------------------
  // Invoices
  // -------------------------------------------------------------------------

  replaceInvoicesForAccount(portalAccountId: string, invoices: InvoiceRecord[]): void {
    this.inTransaction((db) => {
      db.prepare('DELETE FROM invoices_cache WHERE portal_account_id = ?').run(portalAccountId);
      const stmt = db.prepare(
        `INSERT INTO invoices_cache (
           id, portal_account_id, consumption_id, invoice_id, location_name, provider_name,
           cif, invoice_number, referinta_conferinta, issue_date, due_date,
           suma_bani, paid_amount_bani, remaining_bani, currency_id, paid_flag,
           payment_status, is_paid, documents_blob_id, has_attachment, op_number, op_date,
           classification, blocking_reason, shared_sibling_locations_json,
           offsetting_pair_invoice_ids_json, destination_iban, pay_enabled, updated_at
         ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      );
      for (const inv of invoices) {
        stmt.run(
          inv.id,
          inv.portalAccountId,
          inv.consumptionId,
          inv.invoiceId,
          inv.locationName,
          inv.providerName,
          inv.cif,
          inv.invoiceNumber,
          inv.referintaConferinta,
          inv.issueDate,
          inv.dueDate,
          BigInt(inv.sumaBani),
          BigInt(inv.paidAmountBani),
          BigInt(inv.remainingBani),
          inv.currencyId,
          inv.paidFlag ? 1 : 0,
          inv.paymentStatus,
          inv.isPaid ? 1 : 0,
          inv.documentsBlobId,
          inv.hasAttachment ? 1 : 0,
          inv.opNumber,
          inv.opDate,
          inv.classification,
          inv.blockingReason,
          JSON.stringify(inv.sharedSiblingLocations),
          JSON.stringify(inv.offsettingPairInvoiceIds),
          inv.destinationIban,
          inv.payEnabled ? 1 : 0,
          inv.updatedAt
        );
      }

      // Auto-reconcile any interrupted ('pending_uncertain') advance proof upload whose target
      // invoice is now confirmed paid WITH a portal proof document ID during sync.
      const pendingToConfirm = db
        .prepare(
          `SELECT DISTINCT a.target_invoice_record_id AS invoice_record_id,
                  TRIM(i.documents_blob_id) AS portal_blob_id
           FROM advance_allocations a
           INNER JOIN invoices_cache i ON i.id = a.target_invoice_record_id
           WHERE a.status = 'active'
             AND a.portal_upload_state = 'pending_uncertain'
             AND i.portal_account_id = ?
             AND i.is_paid = 1
             AND i.documents_blob_id IS NOT NULL
             AND TRIM(i.documents_blob_id) != ''`
        )
        .all(portalAccountId) as SqlRow[];
      if (pendingToConfirm.length > 0) {
        const reconciledAt = new Date().toISOString();
        const confirmAllocStmt = db.prepare(
          `UPDATE advance_allocations
           SET portal_upload_state = 'confirmed',
               portal_blob_id = COALESCE(?, portal_blob_id),
               portal_verified_at = COALESCE(portal_verified_at, ?)
           WHERE target_invoice_record_id = ?
             AND status = 'active'
             AND portal_upload_state = 'pending_uncertain'`
        );
        const auditStmt = db.prepare(
          `INSERT INTO audit_events (at, scope, level, entity_id, message)
           VALUES (?, 'advance', 'info', ?, ?)`
        );
        for (const row of pendingToConfirm) {
          const invRecId = asString(row.invoice_record_id);
          const blobId = asString(row.portal_blob_id) || null;
          confirmAllocStmt.run(blobId, reconciledAt, invRecId);
          auditStmt.run(
            reconciledAt,
            invRecId,
            `Încărcarea dovezii de avans pe portal a fost confirmată automat la sincronizare (blob=${blobId ?? 'n/a'}).`
          );
        }
      }
    });
  }

  listInvoices(portalAccountId?: string): InvoiceRecord[] {
    const db = this.requireDb();
    const sql = portalAccountId
      ? `SELECT i.*, t.id AS active_transfer_id, t.status AS active_transfer_status,
                CASE WHEN h.invoice_id IS NOT NULL THEN 1 ELSE 0 END AS is_hidden,
                h.reason AS hidden_reason,
                h.hidden_at AS hidden_at,
                COALESCE(adv.advance_covered_bani, 0) AS advance_covered_bani,
                adv.advance_portal_blob_id AS advance_portal_blob_id,
                adv.advance_portal_verified_at AS advance_portal_verified_at,
                adv.advance_portal_upload_state AS advance_portal_upload_state,
                COALESCE(adj.advance_linked_adj_bani, 0) AS advance_linked_adj_bani
         FROM invoices_cache i
         LEFT JOIN payment_transfers t
           ON t.portal_account_id = i.portal_account_id
          AND t.consumption_id = i.consumption_id
          AND t.invoice_id = i.invoice_id
          AND t.status NOT IN (${NON_LOCKING_SQL_LIST})
         LEFT JOIN hidden_invoices h
           ON h.portal_account_id = i.portal_account_id
          AND h.consumption_id = i.consumption_id
          AND h.invoice_id = i.invoice_id
         LEFT JOIN (
           SELECT target_invoice_record_id,
                  SUM(allocated_bani) AS advance_covered_bani,
                  MAX(portal_blob_id) AS advance_portal_blob_id,
                  MAX(portal_verified_at) AS advance_portal_verified_at,
                  CASE
                    WHEN MAX(CASE WHEN portal_upload_state = 'confirmed' OR (portal_verified_at IS NOT NULL AND TRIM(portal_verified_at) != '') OR (portal_blob_id IS NOT NULL AND TRIM(portal_blob_id) != '') THEN 1 ELSE 0 END) = 1 THEN 'confirmed'
                    WHEN MAX(CASE WHEN portal_upload_state = 'pending_uncertain' THEN 1 ELSE 0 END) = 1 THEN 'pending_uncertain'
                    ELSE NULL
                  END AS advance_portal_upload_state
           FROM advance_allocations
           WHERE status = 'active'
           GROUP BY target_invoice_record_id
         ) adv
           ON adv.target_invoice_record_id = i.id
         LEFT JOIN (
           SELECT linked_invoice_record_id,
                  SUM(CASE WHEN delta_bani < 0 THEN -delta_bani ELSE 0 END) AS advance_linked_adj_bani
           FROM advance_reconciliations
           WHERE status = 'active' AND kind = 'adjustment' AND linked_invoice_record_id IS NOT NULL
           GROUP BY linked_invoice_record_id
         ) adj
           ON adj.linked_invoice_record_id = i.id
         WHERE i.portal_account_id = ?
         ORDER BY i.is_paid ASC, i.issue_date DESC, i.location_name ASC`
      : `SELECT i.*, t.id AS active_transfer_id, t.status AS active_transfer_status,
                CASE WHEN h.invoice_id IS NOT NULL THEN 1 ELSE 0 END AS is_hidden,
                h.reason AS hidden_reason,
                h.hidden_at AS hidden_at,
                COALESCE(adv.advance_covered_bani, 0) AS advance_covered_bani,
                adv.advance_portal_blob_id AS advance_portal_blob_id,
                adv.advance_portal_verified_at AS advance_portal_verified_at,
                adv.advance_portal_upload_state AS advance_portal_upload_state,
                COALESCE(adj.advance_linked_adj_bani, 0) AS advance_linked_adj_bani
         FROM invoices_cache i
         LEFT JOIN payment_transfers t
           ON t.portal_account_id = i.portal_account_id
          AND t.consumption_id = i.consumption_id
          AND t.invoice_id = i.invoice_id
          AND t.status NOT IN (${NON_LOCKING_SQL_LIST})
         LEFT JOIN hidden_invoices h
           ON h.portal_account_id = i.portal_account_id
          AND h.consumption_id = i.consumption_id
          AND h.invoice_id = i.invoice_id
         LEFT JOIN (
           SELECT target_invoice_record_id,
                  SUM(allocated_bani) AS advance_covered_bani,
                  MAX(portal_blob_id) AS advance_portal_blob_id,
                  MAX(portal_verified_at) AS advance_portal_verified_at,
                  CASE
                    WHEN MAX(CASE WHEN portal_upload_state = 'confirmed' OR (portal_verified_at IS NOT NULL AND TRIM(portal_verified_at) != '') OR (portal_blob_id IS NOT NULL AND TRIM(portal_blob_id) != '') THEN 1 ELSE 0 END) = 1 THEN 'confirmed'
                    WHEN MAX(CASE WHEN portal_upload_state = 'pending_uncertain' THEN 1 ELSE 0 END) = 1 THEN 'pending_uncertain'
                    ELSE NULL
                  END AS advance_portal_upload_state
           FROM advance_allocations
           WHERE status = 'active'
           GROUP BY target_invoice_record_id
         ) adv
           ON adv.target_invoice_record_id = i.id
         LEFT JOIN (
           SELECT linked_invoice_record_id,
                  SUM(CASE WHEN delta_bani < 0 THEN -delta_bani ELSE 0 END) AS advance_linked_adj_bani
           FROM advance_reconciliations
           WHERE status = 'active' AND kind = 'adjustment' AND linked_invoice_record_id IS NOT NULL
           GROUP BY linked_invoice_record_id
         ) adj
           ON adj.linked_invoice_record_id = i.id
         ORDER BY i.is_paid ASC, i.issue_date DESC, i.location_name ASC`;

    const rows = portalAccountId
      ? (db.prepare(sql).all(portalAccountId) as SqlRow[])
      : (db.prepare(sql).all() as SqlRow[]);
    return this.enrichInvoicesAdvanceConflicts(db, rows);
  }

  getInvoiceByRecordId(invoiceRecordId: string): InvoiceRecord | null {
    const db = this.requireDb();
    const row = db
      .prepare(
        `SELECT i.*, t.id AS active_transfer_id, t.status AS active_transfer_status,
                CASE WHEN h.invoice_id IS NOT NULL THEN 1 ELSE 0 END AS is_hidden,
                h.reason AS hidden_reason,
                h.hidden_at AS hidden_at,
                COALESCE(adv.advance_covered_bani, 0) AS advance_covered_bani,
                adv.advance_portal_blob_id AS advance_portal_blob_id,
                adv.advance_portal_verified_at AS advance_portal_verified_at,
                adv.advance_portal_upload_state AS advance_portal_upload_state,
                COALESCE(adj.advance_linked_adj_bani, 0) AS advance_linked_adj_bani
         FROM invoices_cache i
         LEFT JOIN payment_transfers t
           ON t.portal_account_id = i.portal_account_id
          AND t.consumption_id = i.consumption_id
          AND t.invoice_id = i.invoice_id
          AND t.status NOT IN (${NON_LOCKING_SQL_LIST})
         LEFT JOIN hidden_invoices h
           ON h.portal_account_id = i.portal_account_id
          AND h.consumption_id = i.consumption_id
          AND h.invoice_id = i.invoice_id
         LEFT JOIN (
           SELECT target_invoice_record_id,
                  SUM(allocated_bani) AS advance_covered_bani,
                  MAX(portal_blob_id) AS advance_portal_blob_id,
                  MAX(portal_verified_at) AS advance_portal_verified_at,
                  CASE
                    WHEN MAX(CASE WHEN portal_upload_state = 'confirmed' OR (portal_verified_at IS NOT NULL AND TRIM(portal_verified_at) != '') OR (portal_blob_id IS NOT NULL AND TRIM(portal_blob_id) != '') THEN 1 ELSE 0 END) = 1 THEN 'confirmed'
                    WHEN MAX(CASE WHEN portal_upload_state = 'pending_uncertain' THEN 1 ELSE 0 END) = 1 THEN 'pending_uncertain'
                    ELSE NULL
                  END AS advance_portal_upload_state
           FROM advance_allocations
           WHERE status = 'active'
           GROUP BY target_invoice_record_id
         ) adv
           ON adv.target_invoice_record_id = i.id
         LEFT JOIN (
           SELECT linked_invoice_record_id,
                  SUM(CASE WHEN delta_bani < 0 THEN -delta_bani ELSE 0 END) AS advance_linked_adj_bani
           FROM advance_reconciliations
           WHERE status = 'active' AND kind = 'adjustment' AND linked_invoice_record_id IS NOT NULL
           GROUP BY linked_invoice_record_id
         ) adj
           ON adj.linked_invoice_record_id = i.id
         WHERE i.id = ?`
      )
      .get(invoiceRecordId) as SqlRow | undefined;
    if (!row) return null;
    return this.enrichInvoicesAdvanceConflicts(db, [row])[0] ?? null;
  }

  private enrichInvoicesAdvanceConflicts(db: DatabaseSync, rows: SqlRow[]): InvoiceRecord[] {
    const needsCheckIds: string[] = [];
    const overlapCheckIds: string[] = [];
    for (const r of rows) {
      const covered = BigInt(asString(r.advance_covered_bani, '0'));
      const linkedAdj = BigInt(asString(r.advance_linked_adj_bani, '0'));
      const isPaid = asNumber(r.is_paid, 0) !== 0;
      const activeTransfer = asNullableString(r.active_transfer_id);
      const portalVerified = asNullableString(r.advance_portal_verified_at);
      if (isPaid && !activeTransfer && !portalVerified && covered > 0n) {
        needsCheckIds.push(asString(r.id));
      }
      if (covered > 0n && linkedAdj > 0n) {
        overlapCheckIds.push(asString(r.id));
      }
    }
    const allPreAnchorSet = new Set<string>();
    if (needsCheckIds.length > 0) {
      const placeholders = needsCheckIds.map(() => '?').join(',');
      const allocRows = db
        .prepare(
          `SELECT * FROM advance_allocations
           WHERE status = 'active' AND target_invoice_record_id IN (${placeholders})`
        )
        .all(...needsCheckIds) as SqlRow[];
      const allocsByInv = new Map<string, AdvanceAllocation[]>();
      const sourceIds = new Set<string>();
      for (const ar of allocRows) {
        const a = mapAdvanceAllocationRow(ar);
        sourceIds.add(a.advanceSourceId);
        const list = allocsByInv.get(a.targetInvoiceRecordId);
        if (list) list.push(a);
        else allocsByInv.set(a.targetInvoiceRecordId, [a]);
      }
      const anchorBySource = new Map<string, AdvanceReconciliation | null>();
      if (sourceIds.size > 0) {
        const srcArr = Array.from(sourceIds);
        const sp = srcArr.map(() => '?').join(',');
        const reconRows = db
          .prepare(
            `SELECT * FROM advance_reconciliations
             WHERE status = 'active' AND kind = 'checkpoint' AND advance_source_id IN (${sp})`
          )
          .all(...srcArr) as SqlRow[];
        const reconsBySource = new Map<string, AdvanceReconciliation[]>();
        for (const rr of reconRows) {
          const rec = mapAdvanceReconciliationRow(rr);
          const list = reconsBySource.get(rec.advanceSourceId);
          if (list) list.push(rec);
          else reconsBySource.set(rec.advanceSourceId, [rec]);
        }
        for (const sid of srcArr) {
          anchorBySource.set(sid, pickActiveAdvanceCheckpoint(reconsBySource.get(sid) ?? []));
        }
      }
      for (const invId of needsCheckIds) {
        const invAllocs = allocsByInv.get(invId) ?? [];
        if (
          invAllocs.length > 0 &&
          invAllocs.every((a) =>
            isAllocationIncludedInAnchor(a, anchorBySource.get(a.advanceSourceId) ?? null)
          )
        ) {
          allPreAnchorSet.add(invId);
        }
      }
    }
    const sameSourceOverlapSet = new Set<string>();
    if (overlapCheckIds.length > 0) {
      const placeholders = overlapCheckIds.map(() => '?').join(',');
      const overlapRows = db
        .prepare(
          `SELECT DISTINCT a.target_invoice_record_id AS inv_id
           FROM advance_allocations a
           INNER JOIN advance_reconciliations r
             ON r.advance_source_id = a.advance_source_id
            AND r.linked_invoice_record_id = a.target_invoice_record_id
           WHERE a.status = 'active'
             AND r.status = 'active'
             AND r.kind = 'adjustment'
             AND r.delta_bani < 0
             AND a.target_invoice_record_id IN (${placeholders})`
        )
        .all(...overlapCheckIds) as SqlRow[];
      for (const orow of overlapRows) {
        sameSourceOverlapSet.add(asString(orow.inv_id));
      }
    }
    return rows.map((r) => {
      const invId = asString(r.id);
      const isPreAnchor = allPreAnchorSet.has(invId);
      const hasOverlap = sameSourceOverlapSet.has(invId);
      if (!isPreAnchor && !hasOverlap) return this.mapInvoice(r);
      return this.mapInvoice({
        ...r,
        ...(isPreAnchor ? { advance_all_pre_anchor: 1 } : {}),
        ...(hasOverlap ? { advance_double_counting_conflict: 1 } : {})
      });
    });
  }

  listHiddenInvoices(): HiddenInvoiceRecord[] {
    const rows = this.requireDb()
      .prepare('SELECT * FROM hidden_invoices ORDER BY hidden_at DESC')
      .all() as SqlRow[];
    return rows.map((r) => ({
      portalAccountId: asString(r.portal_account_id),
      consumptionId: asString(r.consumption_id),
      invoiceId: asString(r.invoice_id),
      reason: asString(r.reason),
      hiddenAt: asString(r.hidden_at)
    }));
  }

  setInvoiceHidden(input: {
    portalAccountId: string;
    consumptionId: string;
    invoiceId: string;
    hidden: boolean;
    reason?: string;
    hiddenAt?: string;
  }): void {
    const db = this.requireDb();
    if (input.hidden) {
      const hiddenAt = input.hiddenAt ?? new Date().toISOString();
      const reason = (input.reason ?? '').trim().slice(0, 120);
      db.prepare(
        `INSERT INTO hidden_invoices (portal_account_id, consumption_id, invoice_id, reason, hidden_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(portal_account_id, consumption_id, invoice_id) DO UPDATE SET
           reason = excluded.reason,
           hidden_at = excluded.hidden_at`
      ).run(input.portalAccountId, input.consumptionId, input.invoiceId, reason, hiddenAt);
    } else {
      db.prepare(
        `DELETE FROM hidden_invoices
         WHERE portal_account_id = ? AND consumption_id = ? AND invoice_id = ?`
      ).run(input.portalAccountId, input.consumptionId, input.invoiceId);
    }
  }

  markInvoicePaidFromPortalProof(input: {
    portalAccountId: string;
    consumptionId: string;
    invoiceId: string;
    documentsBlobId: string | null;
    verifiedAt: string;
    onlyIfUnpaid?: boolean;
  }): void {
    this.inTransaction((db) => {
      const blob = input.documentsBlobId?.trim() || null;
      const unpaidClause = input.onlyIfUnpaid ? ' AND is_paid = 0' : '';
      db.prepare(
        `UPDATE invoices_cache
         SET is_paid = 1,
             paid_flag = 1,
             remaining_bani = 0,
             paid_amount_bani = suma_bani,
             documents_blob_id = COALESCE(?, documents_blob_id),
             has_attachment = CASE WHEN ? IS NOT NULL AND ? != '' THEN 1 ELSE has_attachment END,
             classification = 'PAID',
             blocking_reason = NULL,
             updated_at = ?
         WHERE portal_account_id = ?
           AND consumption_id = ?
           AND invoice_id = ?${unpaidClause}`
      ).run(
        blob,
        blob,
        blob,
        input.verifiedAt,
        input.portalAccountId,
        input.consumptionId,
        input.invoiceId
      );

      const balRow = db
        .prepare(
          `SELECT COALESCE(SUM(remaining_bani), 0) AS bal
           FROM invoices_cache
           WHERE portal_account_id = ?
             AND consumption_id = ?
             AND is_paid = 0`
        )
        .get(input.portalAccountId, input.consumptionId) as SqlRow | undefined;
      const computedBal = typeof balRow?.bal === 'bigint' ? balRow.bal : BigInt(asString(balRow?.bal, '0'));
      db.prepare(
        `UPDATE church_locations
         SET computed_balance_bani = ?,
             updated_at = ?
         WHERE portal_account_id = ?
           AND consumption_id = ?`
      ).run(computedBal, input.verifiedAt, input.portalAccountId, input.consumptionId);
    });
  }

  private reconcileVerifiedTransfersIntoCache(): void {
    this.inTransaction((db) => {
      const affected = db
        .prepare(
          `SELECT DISTINCT i.portal_account_id, i.consumption_id
           FROM invoices_cache i
           INNER JOIN payment_transfers t
             ON t.portal_account_id = i.portal_account_id
            AND t.consumption_id = i.consumption_id
            AND t.invoice_id = i.invoice_id
           WHERE i.is_paid = 0
             AND t.status IN ('PORTAL_UPLOADED', 'CASHIER_NOTIFIED', 'COMPLETED')
             AND t.portal_verified_at IS NOT NULL`
        )
        .all() as SqlRow[];

      if (affected.length === 0) return;

      const updateRes = db
        .prepare(
          `UPDATE invoices_cache
           SET is_paid = 1,
               paid_flag = 1,
               remaining_bani = 0,
               paid_amount_bani = suma_bani,
               documents_blob_id = COALESCE(
                 (SELECT t.portal_blob_id
                  FROM payment_transfers t
                  WHERE t.portal_account_id = invoices_cache.portal_account_id
                    AND t.consumption_id = invoices_cache.consumption_id
                    AND t.invoice_id = invoices_cache.invoice_id
                    AND t.status IN ('PORTAL_UPLOADED', 'CASHIER_NOTIFIED', 'COMPLETED')
                    AND t.portal_verified_at IS NOT NULL
                  ORDER BY t.updated_at DESC
                  LIMIT 1),
                 documents_blob_id
               ),
               has_attachment = 1,
               classification = 'PAID',
               blocking_reason = NULL,
               updated_at = COALESCE(
                 (SELECT t.portal_verified_at
                  FROM payment_transfers t
                  WHERE t.portal_account_id = invoices_cache.portal_account_id
                    AND t.consumption_id = invoices_cache.consumption_id
                    AND t.invoice_id = invoices_cache.invoice_id
                    AND t.status IN ('PORTAL_UPLOADED', 'CASHIER_NOTIFIED', 'COMPLETED')
                    AND t.portal_verified_at IS NOT NULL
                  ORDER BY t.updated_at DESC
                  LIMIT 1),
                 updated_at
               )
           WHERE is_paid = 0
             AND EXISTS (
               SELECT 1
               FROM payment_transfers t
               WHERE t.portal_account_id = invoices_cache.portal_account_id
                 AND t.consumption_id = invoices_cache.consumption_id
                 AND t.invoice_id = invoices_cache.invoice_id
                 AND t.status IN ('PORTAL_UPLOADED', 'CASHIER_NOTIFIED', 'COMPLETED')
                 AND t.portal_verified_at IS NOT NULL
             )`
        )
        .run();

      if (Number(updateRes.changes) === 0) return;

      const now = new Date().toISOString();
      const balStmt = db.prepare(
        `SELECT COALESCE(SUM(remaining_bani), 0) AS bal
         FROM invoices_cache
         WHERE portal_account_id = ?
           AND consumption_id = ?
           AND is_paid = 0`
      );
      const locStmt = db.prepare(
        `UPDATE church_locations
         SET computed_balance_bani = ?,
             updated_at = ?
         WHERE portal_account_id = ?
           AND consumption_id = ?`
      );

      for (const row of affected) {
        const portalAccountId = asString(row.portal_account_id);
        const consumptionId = asString(row.consumption_id);
        const balRow = balStmt.get(portalAccountId, consumptionId) as SqlRow | undefined;
        const computedBal =
          typeof balRow?.bal === 'bigint' ? balRow.bal : BigInt(asString(balRow?.bal, '0'));
        locStmt.run(computedBal, now, portalAccountId, consumptionId);
      }
    });
  }

  private mapInvoice(row: SqlRow): InvoiceRecord {
    return mapInvoiceRow(row);
  }

  // -------------------------------------------------------------------------
  // Transfers (FSM + partial UNIQUE index)
  // -------------------------------------------------------------------------

  createTransfer(data: CreateTransferData): PaymentTransfer {
    const now = new Date().toISOString();
    this.requireDb()
      .prepare(
        `INSERT INTO payment_transfers (
           id, batch_id, portal_account_id, consumption_id, invoice_id, invoice_number,
           location_name, provider_name, issue_date, amount_bani, currency,
           source_iban, destination_iban, beneficiary_name, payment_reference, reference_compacted,
           status, proof_source, proof_verification_method, staging_pdf_path, archived_pdf_path, pdf_sha256, pdf_size_bytes,
           portal_blob_id, portal_verified_at, whatsapp_template_mode, skip_whatsapp, bank_confirmed_at,
           bank_verified_at, bank_status_evidence, bank_printed_reference, created_at, updated_at
         ) VALUES (?,?,?,?,?,?,?,?,?,?,'RON',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        data.id,
        data.batchId,
        data.portalAccountId,
        data.consumptionId,
        data.invoiceId,
        data.invoiceNumber,
        data.locationName,
        data.providerName,
        data.issueDate,
        BigInt(data.amountBani),
        data.sourceIban,
        data.destinationIban,
        data.beneficiaryName,
        data.paymentReference,
        data.referenceCompacted ? 1 : 0,
        data.status,
        data.proofSource ?? null,
        data.proofVerificationMethod ?? null,
        data.stagingPdfPath ?? null,
        data.archivedPdfPath ?? null,
        data.pdfSha256 ?? null,
        data.pdfSizeBytes ?? null,
        data.portalBlobId ?? null,
        data.portalVerifiedAt ?? null,
        data.whatsappTemplateMode ?? null,
        data.skipWhatsApp ? 1 : 0,
        data.bankConfirmedAt ?? null,
        data.bankVerifiedAt ?? null,
        data.bankStatusEvidence ?? null,
        data.bankPrintedReference ?? null,
        now,
        now
      );

    return this.getTransfer(data.id)!;
  }

  getTransfer(transferId: string): PaymentTransfer | null {
    const row = this.requireDb()
      .prepare('SELECT * FROM payment_transfers WHERE id = ?')
      .get(transferId) as SqlRow | undefined;
    return row ? this.mapTransfer(row) : null;
  }

  getActiveTransferForInvoice(
    portalAccountId: string,
    consumptionId: string,
    invoiceId: string
  ): PaymentTransfer | null {
    const row = this.requireDb()
      .prepare(
        `SELECT * FROM payment_transfers
         WHERE portal_account_id = ? AND consumption_id = ? AND invoice_id = ?
           AND status NOT IN (${NON_LOCKING_SQL_LIST})
         LIMIT 1`
      )
      .get(portalAccountId, consumptionId, invoiceId) as SqlRow | undefined;
    return row ? this.mapTransfer(row) : null;
  }

  listTransfers(filter: TransferFilter = {}): PaymentTransfer[] {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];

    if (filter.portalAccountId) {
      clauses.push('portal_account_id = ?');
      params.push(filter.portalAccountId);
    }
    if (filter.consumptionId) {
      clauses.push('consumption_id = ?');
      params.push(filter.consumptionId);
    }
    if (filter.month) {
      clauses.push('substr(issue_date, 1, 7) = ?');
      params.push(filter.month);
    }
    if (filter.status) {
      clauses.push('status = ?');
      params.push(filter.status);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.requireDb()
      .prepare(`SELECT * FROM payment_transfers ${where} ORDER BY created_at DESC`)
      .all(...params) as SqlRow[];
    return rows.map((r) => this.mapTransfer(r));
  }

  listAttentionItems(nowIso: string = new Date().toISOString()): ReconciliationItem[] {
    const placeholders = ATTENTION_STATUSES.map(() => '?').join(', ');
    const rows = this.requireDb()
      .prepare(
        `SELECT * FROM payment_transfers
         WHERE status IN (${placeholders})
         ORDER BY updated_at DESC`
      )
      .all(...ATTENTION_STATUSES) as SqlRow[];

    const nowMs = Date.parse(nowIso);
    return rows.map((row) => {
      const t = this.mapTransfer(row);
      const expiresMs = t.pushExpiresAt ? Date.parse(t.pushExpiresAt) : NaN;
      const secondsRemaining =
        t.status === 'UNKNOWN_PENDING_RECONCILE' && Number.isFinite(expiresMs)
          ? Math.max(0, Math.ceil((expiresMs - nowMs) / 1000))
          : 0;
      const canManualResolve =
        t.status === 'UNKNOWN_PENDING_RECONCILE' &&
        (Number.isFinite(expiresMs) ? nowMs >= expiresMs : true);

      return {
        transferId: t.id,
        portalAccountId: t.portalAccountId,
        consumptionId: t.consumptionId,
        invoiceId: t.invoiceId,
        invoiceNumber: t.invoiceNumber,
        locationName: t.locationName,
        providerName: t.providerName,
        amountBani: t.amountBani,
        status: t.status,
        submittedAt: t.submittedAt,
        pushExpiresAt: t.pushExpiresAt,
        secondsRemaining,
        canManualResolve,
        bankOrderId: t.bankOrderId,
        archivedPdfPath: t.archivedPdfPath,
        lastErrorMessageRo: t.lastErrorMessageRo
      };
    });
  }

  transitionTransfer(transferId: string, patch: TransitionTransferPatch): PaymentTransfer {
    return this.inTransaction((db) => {
      const existingRow = db
        .prepare('SELECT * FROM payment_transfers WHERE id = ?')
        .get(transferId) as SqlRow | undefined;
      if (!existingRow) {
        throw new Error(`Transferul ${transferId} nu există.`);
      }
      const existing = this.mapTransfer(existingRow);

      if (patch.status !== existing.status) {
        assertLegalTransition(existing.status, patch.status);
      }

      const now = new Date().toISOString();
      const setParts: string[] = ['status = ?', 'updated_at = ?'];
      const values: SQLInputValue[] = [patch.status, now];

      const maybeSet = (col: string, val: SQLInputValue | undefined): void => {
        if (val !== undefined) {
          setParts.push(`${col} = ?`);
          values.push(val);
        }
      };

      maybeSet('source_iban', patch.sourceIban);
      maybeSet('bank_order_id', patch.bankOrderId);
      maybeSet('bank_printed_reference', patch.bankPrintedReference);
      maybeSet(
        'balance_before_bani',
        patch.balanceBeforeBani !== undefined
          ? patch.balanceBeforeBani === null
            ? null
            : BigInt(patch.balanceBeforeBani)
          : undefined
      );
      maybeSet(
        'balance_after_bani',
        patch.balanceAfterBani !== undefined
          ? patch.balanceAfterBani === null
            ? null
            : BigInt(patch.balanceAfterBani)
          : undefined
      );
      maybeSet(
        'pre_submit_order_ids_json',
        patch.preSubmitOrderIds !== undefined ? JSON.stringify(patch.preSubmitOrderIds) : undefined
      );
      maybeSet('proof_source', patch.proofSource);
      maybeSet('proof_verification_method', patch.proofVerificationMethod);
      maybeSet('staging_pdf_path', patch.stagingPdfPath);
      maybeSet('archived_pdf_path', patch.archivedPdfPath);
      maybeSet('pdf_sha256', patch.pdfSha256);
      maybeSet('pdf_size_bytes', patch.pdfSizeBytes);
      maybeSet('portal_blob_id', patch.portalBlobId);
      maybeSet('portal_verified_at', patch.portalVerifiedAt);
      maybeSet('whatsapp_mode', patch.whatsappMode);
      maybeSet('whatsapp_ack_at', patch.whatsappAckAt);
      maybeSet('whatsapp_template_mode', patch.whatsappTemplateMode);
      maybeSet(
        'skip_whatsapp',
        patch.skipWhatsApp !== undefined ? (patch.skipWhatsApp ? 1 : 0) : undefined
      );
      maybeSet('bank_confirmed_at', patch.bankConfirmedAt);
      maybeSet('bank_verified_at', patch.bankVerifiedAt);
      maybeSet('bank_status_evidence', patch.bankStatusEvidence);
      maybeSet('submitted_at', patch.submittedAt);
      maybeSet('push_expires_at', patch.pushExpiresAt);
      maybeSet('last_error_code', patch.lastErrorCode);
      maybeSet('last_error_message_ro', patch.lastErrorMessageRo);
      maybeSet('last_error_technical', patch.lastErrorTechnical);

      values.push(transferId);
      db.prepare(`UPDATE payment_transfers SET ${setParts.join(', ')} WHERE id = ?`).run(...values);

      const updatedRow = db
        .prepare('SELECT * FROM payment_transfers WHERE id = ?')
        .get(transferId) as SqlRow;
      return this.mapTransfer(updatedRow);
    });
  }

  /**
   * Deletes a single transfer ONLY if it is strictly non-executed:
   * `status IN ('ABORTED', 'REJECTED_PRE_SUBMIT', 'EXPIRED_NOT_EXECUTED')`
   * AND `bank_order_id IS NULL` AND `portal_verified_at IS NULL`.
   * Real/in-flight/completed/uploaded/reconcile rows can NEVER be deleted.
   */
  deleteFailedTransfer(transferId: string): boolean {
    return this.inTransaction((db) => {
      const existingRow = db
        .prepare('SELECT status, bank_order_id, portal_verified_at FROM payment_transfers WHERE id = ?')
        .get(transferId) as SqlRow | undefined;
      if (!existingRow) {
        return false;
      }

      const status = asString(existingRow.status) as TransferStatus;
      const bankOrderId = asNullableString(existingRow.bank_order_id);
      const portalVerifiedAt = asNullableString(existingRow.portal_verified_at);
      const isNonLocking = (NON_LOCKING_STATUSES as readonly string[]).includes(status);

      if (!isNonLocking || bankOrderId !== null || portalVerifiedAt !== null) {
        throw new Error('Doar încercările neexecutate pot fi șterse din istoric.');
      }

      const res = db
        .prepare(
          `DELETE FROM payment_transfers
           WHERE id = ?
             AND status IN (${NON_LOCKING_SQL_LIST})
             AND bank_order_id IS NULL
             AND portal_verified_at IS NULL`
        )
        .run(transferId);

      return asNumber(res.changes, 0) > 0;
    });
  }

  /**
   * Deletes all strictly non-executed failed attempts across history.
   * Returns the number of deleted rows.
   */
  deleteAllNonExecutedTransfers(): number {
    return this.inTransaction((db) => {
      const res = db
        .prepare(
          `DELETE FROM payment_transfers
           WHERE status IN (${NON_LOCKING_SQL_LIST})
             AND bank_order_id IS NULL
             AND portal_verified_at IS NULL`
        )
        .run();
      return asNumber(res.changes, 0);
    });
  }

  /**
   * Removes non-executed failed attempts that have been superseded by a real
   * succeeded transfer (`GEORGE_CONFIRMED`, `PDF_VERIFIED`, `PORTAL_UPLOADED`,
   * `CASHIER_NOTIFIED`, or `COMPLETED`) for the same `(portal_account_id, consumption_id, invoice_id)`.
   */
  pruneSupersededFailedAttempts(target?: {
    portalAccountId: string;
    consumptionId: string;
    invoiceId: string;
  }): number {
    const succeededList = `'GEORGE_CONFIRMED', 'PDF_VERIFIED', 'PORTAL_UPLOADED', 'CASHIER_NOTIFIED', 'COMPLETED'`;
    return this.inTransaction((db) => {
      if (target) {
        const hasSucceeded = db
          .prepare(
            `SELECT 1 FROM payment_transfers
             WHERE portal_account_id = ? AND consumption_id = ? AND invoice_id = ?
               AND status IN (${succeededList})
             LIMIT 1`
          )
          .get(target.portalAccountId, target.consumptionId, target.invoiceId);
        if (!hasSucceeded) return 0;

        const res = db
          .prepare(
            `DELETE FROM payment_transfers
             WHERE portal_account_id = ? AND consumption_id = ? AND invoice_id = ?
               AND status IN (${NON_LOCKING_SQL_LIST})
               AND bank_order_id IS NULL
               AND portal_verified_at IS NULL`
          )
          .run(target.portalAccountId, target.consumptionId, target.invoiceId);
        return asNumber(res.changes, 0);
      }

      const res = db
        .prepare(
          `DELETE FROM payment_transfers AS f
           WHERE f.status IN (${NON_LOCKING_SQL_LIST})
             AND f.bank_order_id IS NULL
             AND f.portal_verified_at IS NULL
             AND EXISTS (
               SELECT 1 FROM payment_transfers AS s
               WHERE s.portal_account_id = f.portal_account_id
                 AND s.consumption_id = f.consumption_id
                 AND s.invoice_id = f.invoice_id
                 AND s.status IN (${succeededList})
             )`
        )
        .run();
      return asNumber(res.changes, 0);
    });
  }

  private mapTransfer(row: SqlRow): PaymentTransfer {
    return mapTransferRow(row);
  }

  // -------------------------------------------------------------------------
  // Phase 3: Pastoral Cashier Ledger & Imported Statements
  // -------------------------------------------------------------------------

  upsertCashierRequest(req: CashierRequest): CashierRequest {
    this.requireDb()
      .prepare(
        `INSERT INTO invoice_cashier_requests (
           id, portal_account_id, consumption_id, invoice_record_id, invoice_id, invoice_number,
           mode, status, requested_bani, message_text, requested_at, note, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           portal_account_id = excluded.portal_account_id,
           consumption_id = excluded.consumption_id,
           invoice_record_id = excluded.invoice_record_id,
           invoice_id = excluded.invoice_id,
           invoice_number = excluded.invoice_number,
           mode = excluded.mode,
           status = excluded.status,
           requested_bani = excluded.requested_bani,
           message_text = excluded.message_text,
           requested_at = excluded.requested_at,
           note = excluded.note,
           updated_at = excluded.updated_at`
      )
      .run(
        req.id,
        req.portalAccountId,
        req.consumptionId,
        req.invoiceRecordId,
        req.invoiceId,
        req.invoiceNumber,
        req.mode,
        req.status,
        BigInt(req.requestedBani),
        req.messageText,
        req.requestedAt,
        req.note,
        req.updatedAt
      );

    const row = this.requireDb()
      .prepare('SELECT * FROM invoice_cashier_requests WHERE id = ?')
      .get(req.id) as SqlRow;
    return mapCashierRequestRow(row);
  }

  listCashierRequests(
    filter: {
      portalAccountId?: string;
      consumptionId?: string;
      invoiceRecordId?: string;
    } = {}
  ): CashierRequest[] {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];

    if (filter.portalAccountId) {
      clauses.push('portal_account_id = ?');
      params.push(filter.portalAccountId);
    }
    if (filter.consumptionId) {
      clauses.push('consumption_id = ?');
      params.push(filter.consumptionId);
    }
    if (filter.invoiceRecordId) {
      clauses.push('invoice_record_id = ?');
      params.push(filter.invoiceRecordId);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.requireDb()
      .prepare(
        `SELECT * FROM invoice_cashier_requests ${where} ORDER BY requested_at DESC, updated_at DESC, id ASC`
      )
      .all(...params) as SqlRow[];
    return rows.map((r) => mapCashierRequestRow(r));
  }

  createCashierSettlement(settlement: CashierSettlement): CashierSettlement {
    this.inTransaction((db) => {
      db.prepare(
        `INSERT INTO cashier_settlements (
           id, portal_account_id, consumption_id, location_name, kind,
           reverses_settlement_id, method, total_amount_bani, settled_at,
           reference, note, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        settlement.id,
        settlement.portalAccountId,
        settlement.consumptionId,
        settlement.locationName,
        settlement.kind,
        settlement.reversesSettlementId,
        settlement.method,
        BigInt(settlement.totalAmountBani),
        settlement.settledAt,
        settlement.reference,
        settlement.note,
        settlement.createdAt
      );

      const allocStmt = db.prepare(
        `INSERT INTO cashier_settlement_allocations (
           id, settlement_id, invoice_record_id, invoice_id, invoice_number, amount_bani
         ) VALUES (?, ?, ?, ?, ?, ?)`
      );
      for (const alloc of settlement.allocations) {
        allocStmt.run(
          alloc.id,
          settlement.id,
          alloc.invoiceRecordId,
          alloc.invoiceId,
          alloc.invoiceNumber,
          BigInt(alloc.amountBani)
        );
      }
    });

    return this.getCashierSettlement(settlement.id)!;
  }

  getCashierSettlement(settlementId: string): CashierSettlement | null {
    const db = this.requireDb();
    const row = db
      .prepare('SELECT * FROM cashier_settlements WHERE id = ?')
      .get(settlementId) as SqlRow | undefined;
    if (!row) return null;

    const allocRows = db
      .prepare('SELECT * FROM cashier_settlement_allocations WHERE settlement_id = ? ORDER BY id ASC')
      .all(settlementId) as SqlRow[];
    return mapCashierSettlementRow(row, allocRows.map(mapCashierSettlementAllocationRow));
  }

  listCashierSettlements(
    filter: {
      portalAccountId?: string;
      consumptionId?: string;
    } = {}
  ): CashierSettlement[] {
    const db = this.requireDb();
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];

    if (filter.portalAccountId) {
      clauses.push('portal_account_id = ?');
      params.push(filter.portalAccountId);
    }
    if (filter.consumptionId) {
      clauses.push('consumption_id = ?');
      params.push(filter.consumptionId);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = db
      .prepare(
        `SELECT * FROM cashier_settlements ${where} ORDER BY settled_at DESC, created_at DESC, id ASC`
      )
      .all(...params) as SqlRow[];
    if (rows.length === 0) return [];

    const ids = rows.map((r) => asString(r.id));
    const placeholders = ids.map(() => '?').join(', ');
    const allocRows = db
      .prepare(
        `SELECT * FROM cashier_settlement_allocations
         WHERE settlement_id IN (${placeholders})
         ORDER BY id ASC`
      )
      .all(...ids) as SqlRow[];

    const allocsBySettlement = new Map<string, CashierSettlementAllocation[]>();
    for (const ar of allocRows) {
      const alloc = mapCashierSettlementAllocationRow(ar);
      const bucket = allocsBySettlement.get(alloc.settlementId);
      if (bucket) {
        bucket.push(alloc);
      } else {
        allocsBySettlement.set(alloc.settlementId, [alloc]);
      }
    }

    return rows.map((r) => mapCashierSettlementRow(r, allocsBySettlement.get(asString(r.id)) ?? []));
  }

  insertImportedStatementEntries(entries: ImportedStatementEntry[]): {
    insertedCount: number;
    skippedDuplicateCount: number;
  } {
    if (entries.length === 0) {
      return { insertedCount: 0, skippedDuplicateCount: 0 };
    }

    let insertedCount = 0;
    let skippedDuplicateCount = 0;

    this.inTransaction((db) => {
      const stmt = db.prepare(
        `INSERT OR IGNORE INTO imported_statement_entries (
           id, fingerprint, source_file_name, booking_date, amount_bani, currency,
           direction, counterparty_name, counterparty_iban, payment_reference,
           bank_order_id, matched_transfer_id, matched_invoice_record_id,
           match_confidence, imported_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );

      for (const entry of entries) {
        const res = stmt.run(
          entry.id,
          entry.fingerprint,
          entry.sourceFileName,
          entry.bookingDate,
          BigInt(entry.amountBani),
          entry.currency,
          entry.direction,
          entry.counterpartyName,
          entry.counterpartyIban,
          entry.paymentReference,
          entry.bankOrderId,
          entry.matchedTransferId,
          entry.matchedInvoiceRecordId,
          entry.matchConfidence,
          entry.importedAt
        );
        if (asNumber(res.changes, 0) > 0) {
          insertedCount++;
        } else {
          skippedDuplicateCount++;
        }
      }
    });

    return { insertedCount, skippedDuplicateCount };
  }

  listImportedStatementEntries(): ImportedStatementEntry[] {
    const rows = this.requireDb()
      .prepare(
        'SELECT * FROM imported_statement_entries ORDER BY booking_date DESC, imported_at DESC, id ASC'
      )
      .all() as SqlRow[];
    return rows.map((r) => mapImportedStatementEntryRow(r));
  }

  hasArchivedPdfSha256(sha256: string): boolean {
    const normalized = sha256.trim().toLowerCase();
    if (!normalized) return false;
    const row = this.requireDb()
      .prepare('SELECT 1 FROM payment_transfers WHERE LOWER(pdf_sha256) = ? LIMIT 1')
      .get(normalized);
    return row !== undefined;
  }

  // -------------------------------------------------------------------------
  // Invoice-level Advance Ledger (schema v11 + v12 Model B reconciliations)
  // -------------------------------------------------------------------------

  private nextMonotonicTimestampForSource(db: DatabaseSync, advanceSourceId: string): string {
    const nowMs = Date.now();
    const row = db
      .prepare(
        `SELECT MAX(ts) AS max_ts FROM (
           SELECT created_at AS ts FROM advance_sources WHERE id = ?
           UNION ALL
           SELECT created_at AS ts FROM advance_allocations WHERE advance_source_id = ?
           UNION ALL
           SELECT created_at AS ts FROM advance_reconciliations WHERE advance_source_id = ?
         )`
      )
      .get(advanceSourceId, advanceSourceId, advanceSourceId) as SqlRow | undefined;
    const maxTs = asNullableString(row?.max_ts);
    const maxMs = maxTs ? Date.parse(maxTs) : NaN;
    const targetMs = Number.isFinite(maxMs) && maxMs >= nowMs ? maxMs + 1 : nowMs;
    return new Date(targetMs).toISOString();
  }

  private hydrateAdvanceSources(db: DatabaseSync, sourceRows: SqlRow[]): AdvanceSource[] {
    if (sourceRows.length === 0) return [];
    const bases = sourceRows.map((r) => mapAdvanceSourceRow(r));
    const sourceIds = bases.map((b) => b.id);
    const sourceInvoiceIds = Array.from(
      new Set(
        bases
          .map((b) => b.sourceInvoiceRecordId)
          .filter((id): id is string => id !== null && id.length > 0)
      )
    );

    const SQL_IN_CHUNK = 900;
    const reconsBySource = new Map<string, AdvanceReconciliation[]>();
    const allocsBySource = new Map<string, AdvanceAllocation[]>();
    const issueDateByInvoiceId = new Map<string, string | null>();

    for (let i = 0; i < sourceIds.length; i += SQL_IN_CHUNK) {
      const chunk = sourceIds.slice(i, i + SQL_IN_CHUNK);
      const placeholders = chunk.map(() => '?').join(',');
      const reconRows = db
        .prepare(
          `SELECT * FROM advance_reconciliations
           WHERE status = 'active' AND advance_source_id IN (${placeholders})
           ORDER BY effective_date DESC, created_at DESC, id DESC`
        )
        .all(...chunk) as SqlRow[];
      for (const r of reconRows) {
        const rec = mapAdvanceReconciliationRow(r);
        const list = reconsBySource.get(rec.advanceSourceId);
        if (list) list.push(rec);
        else reconsBySource.set(rec.advanceSourceId, [rec]);
      }

      const allocRows = db
        .prepare(
          `SELECT * FROM advance_allocations
           WHERE status = 'active' AND advance_source_id IN (${placeholders})`
        )
        .all(...chunk) as SqlRow[];
      for (const r of allocRows) {
        const alloc = mapAdvanceAllocationRow(r);
        const list = allocsBySource.get(alloc.advanceSourceId);
        if (list) list.push(alloc);
        else allocsBySource.set(alloc.advanceSourceId, [alloc]);
      }
    }

    for (let i = 0; i < sourceInvoiceIds.length; i += SQL_IN_CHUNK) {
      const chunk = sourceInvoiceIds.slice(i, i + SQL_IN_CHUNK);
      const placeholders = chunk.map(() => '?').join(',');
      const invRows = db
        .prepare(`SELECT id, issue_date FROM invoices_cache WHERE id IN (${placeholders})`)
        .all(...chunk) as SqlRow[];
      for (const r of invRows) {
        issueDateByInvoiceId.set(asString(r.id), asNullableString(r.issue_date));
      }
    }

    return bases.map((base) => {
      const reconciliations = reconsBySource.get(base.id) ?? [];
      const allocations = allocsBySource.get(base.id) ?? [];
      const balance = computeAdvanceSourceBalance({
        initialAmountBani: base.initialAmountBani,
        reconciliations,
        allocations
      });
      const sourceIssueDate = base.sourceInvoiceRecordId
        ? (issueDateByInvoiceId.get(base.sourceInvoiceRecordId) ?? null)
        : null;

      return {
        ...base,
        sourceIssueDate,
        consumedBani: balance.postAnchorConsumedBani.toString(10),
        remainingBani: balance.remainingBani.toString(10),
        activeCheckpoint: balance.activeCheckpoint,
        anchorBalanceBani: balance.anchorBalanceBani.toString(10),
        postAnchorConsumedBani: balance.postAnchorConsumedBani.toString(10),
        postAnchorAdjustmentsBani: balance.postAnchorAdjustmentsBani.toString(10),
        includedInAnchorCount: balance.includedInAnchorCount,
        includedInAnchorBani: balance.includedInAnchorBani.toString(10),
        postAnchorCount: balance.postAnchorCount
      };
    });
  }

  private hydrateAdvanceSource(db: DatabaseSync, sourceRow: SqlRow): AdvanceSource {
    return this.hydrateAdvanceSources(db, [sourceRow])[0]!;
  }

  private loadActiveReconciliationsForSource(
    db: DatabaseSync,
    advanceSourceId: string
  ): AdvanceReconciliation[] {
    const rows = db
      .prepare(
        `SELECT * FROM advance_reconciliations
         WHERE advance_source_id = ? AND status = 'active'
         ORDER BY effective_date DESC, created_at DESC, id DESC`
      )
      .all(advanceSourceId) as SqlRow[];
    return rows.map((r) => mapAdvanceReconciliationRow(r));
  }

  private loadActiveAllocationsForSource(
    db: DatabaseSync,
    advanceSourceId: string
  ): AdvanceAllocation[] {
    const rows = db
      .prepare(
        `SELECT * FROM advance_allocations
         WHERE advance_source_id = ? AND status = 'active'`
      )
      .all(advanceSourceId) as SqlRow[];
    return rows.map((r) => mapAdvanceAllocationRow(r));
  }

  private queryAdvanceSourceRow(db: DatabaseSync, id: string): AdvanceSource | null {
    const row = db
      .prepare('SELECT * FROM advance_sources WHERE id = ?')
      .get(id) as SqlRow | undefined;
    return row ? this.hydrateAdvanceSource(db, row) : null;
  }

  listAdvanceSources(filter?: {
    portalAccountId?: string;
    consumptionId?: string;
    includeArchived?: boolean;
  }): AdvanceSource[] {
    const db = this.requireDb();
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (filter?.portalAccountId) {
      clauses.push('portal_account_id = ?');
      params.push(filter.portalAccountId);
    }
    if (filter?.consumptionId) {
      clauses.push('consumption_id = ?');
      params.push(filter.consumptionId);
    }
    if (!filter?.includeArchived) {
      clauses.push("status = 'active'");
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = db
      .prepare(`SELECT * FROM advance_sources ${where} ORDER BY status ASC, created_at DESC, id ASC`)
      .all(...params) as SqlRow[];
    return this.hydrateAdvanceSources(db, rows);
  }

  getAdvanceSource(advanceSourceId: string): AdvanceSource | null {
    return this.queryAdvanceSourceRow(this.requireDb(), advanceSourceId);
  }

  listAdvanceAllocations(filter?: {
    portalAccountId?: string;
    consumptionId?: string;
    advanceSourceId?: string;
    targetInvoiceRecordId?: string;
    includeReversed?: boolean;
  }): AdvanceAllocation[] {
    const db = this.requireDb();
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (filter?.portalAccountId) {
      clauses.push('portal_account_id = ?');
      params.push(filter.portalAccountId);
    }
    if (filter?.consumptionId) {
      clauses.push('consumption_id = ?');
      params.push(filter.consumptionId);
    }
    if (filter?.advanceSourceId) {
      clauses.push('advance_source_id = ?');
      params.push(filter.advanceSourceId);
    }
    if (filter?.targetInvoiceRecordId) {
      clauses.push('target_invoice_record_id = ?');
      params.push(filter.targetInvoiceRecordId);
    }
    if (!filter?.includeReversed) {
      clauses.push("status = 'active'");
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = db
      .prepare(
        `SELECT * FROM advance_allocations ${where} ORDER BY status ASC, created_at DESC, id ASC`
      )
      .all(...params) as SqlRow[];
    const mapped = rows.map((r) => mapAdvanceAllocationRow(r));
    if (mapped.length === 0) return mapped;

    const sourceIds = Array.from(new Set(mapped.map((a) => a.advanceSourceId)));
    const sp = sourceIds.map(() => '?').join(',');
    const cpRows = db
      .prepare(
        `SELECT * FROM advance_reconciliations
         WHERE status = 'active' AND kind = 'checkpoint' AND advance_source_id IN (${sp})`
      )
      .all(...sourceIds) as SqlRow[];
    const cpBySource = new Map<string, AdvanceReconciliation[]>();
    for (const r of cpRows) {
      const rec = mapAdvanceReconciliationRow(r);
      const list = cpBySource.get(rec.advanceSourceId);
      if (list) list.push(rec);
      else cpBySource.set(rec.advanceSourceId, [rec]);
    }
    const anchorBySource = new Map<string, AdvanceReconciliation | null>();
    for (const sid of sourceIds) {
      anchorBySource.set(sid, pickActiveAdvanceCheckpoint(cpBySource.get(sid) ?? []));
    }

    return mapped.map((a) => ({
      ...a,
      includedInAnchor:
        a.status === 'active'
          ? isAllocationIncludedInAnchor(a, anchorBySource.get(a.advanceSourceId) ?? null)
          : false
    }));
  }

  listAdvanceReconciliations(filter?: {
    advanceSourceId?: string;
    portalAccountId?: string;
    consumptionId?: string;
    includeReversed?: boolean;
  }): AdvanceReconciliation[] {
    const db = this.requireDb();
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    let needsJoin = false;
    if (filter?.advanceSourceId) {
      clauses.push('r.advance_source_id = ?');
      params.push(filter.advanceSourceId);
    }
    if (filter?.portalAccountId) {
      needsJoin = true;
      clauses.push('s.portal_account_id = ?');
      params.push(filter.portalAccountId);
    }
    if (filter?.consumptionId) {
      needsJoin = true;
      clauses.push('s.consumption_id = ?');
      params.push(filter.consumptionId);
    }
    if (!filter?.includeReversed) {
      clauses.push("r.status = 'active'");
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const joinClause = needsJoin
      ? 'INNER JOIN advance_sources s ON s.id = r.advance_source_id'
      : '';
    const rows = db
      .prepare(
        `SELECT r.* FROM advance_reconciliations r ${joinClause} ${where}
         ORDER BY r.status ASC, r.effective_date DESC, r.created_at DESC, r.id DESC`
      )
      .all(...params) as SqlRow[];
    return rows.map((r) => mapAdvanceReconciliationRow(r));
  }

  getAdvanceReconciliation(reconciliationId: string): AdvanceReconciliation | null {
    const row = this.requireDb()
      .prepare('SELECT * FROM advance_reconciliations WHERE id = ?')
      .get(reconciliationId) as SqlRow | undefined;
    return row ? mapAdvanceReconciliationRow(row) : null;
  }

  createAdvanceSource(input: {
    portalAccountId: string;
    consumptionId: string;
    locationName?: string;
    providerName?: string;
    providerCif?: string | null;
    allowAnyProvider?: boolean;
    sourceKind: AdvanceSourceKind;
    sourceInvoiceRecordId?: string | null;
    sourceInvoiceNumber?: string;
    sourceTransferId?: string | null;
    initialAmountBani: string;
    note?: string;
    initialCheckpoint?: {
      cutoffMode: AdvanceCutoffMode;
      effectiveDate: string;
      confirmedBalanceBani: string;
      documentRelPath?: string | null;
      documentFileName?: string;
      documentSha256?: string | null;
      documentSizeBytes?: number | null;
      note?: string;
    };
  }): AdvanceSource {
    const initial = BigInt(input.initialAmountBani);
    if (initial <= 0n) {
      throw new Error('Suma inițială a avansului trebuie să fie mai mare decât 0.');
    }

    return this.inTransaction((db) => {
      const now = new Date().toISOString();
      const locRow = db
        .prepare(
          'SELECT name FROM church_locations WHERE portal_account_id = ? AND consumption_id = ?'
        )
        .get(input.portalAccountId, input.consumptionId) as SqlRow | undefined;
      let locationName = input.locationName?.trim() || asString(locRow?.name).trim();
      let providerName = input.providerName?.trim() ?? '';
      let providerCif: string | null =
        input.providerCif !== undefined ? input.providerCif?.trim().slice(0, 40) || null : null;
      let sourceInvoiceRecordId: string | null = input.sourceInvoiceRecordId?.trim() || null;
      let sourceInvoiceNumber = input.sourceInvoiceNumber?.trim() ?? '';
      let sourceTransferId: string | null = input.sourceTransferId?.trim() || null;

      if (input.sourceKind === 'invoice_paid') {
        if (!sourceInvoiceRecordId) {
          throw new Error('Selectează o factură achitată pentru a crea sursa de avans.');
        }
        const invRow = db
          .prepare('SELECT * FROM invoices_cache WHERE id = ?')
          .get(sourceInvoiceRecordId) as SqlRow | undefined;
        if (!invRow) {
          throw new Error('Factura sursă de avans nu a fost găsită în listă.');
        }
        if (
          asString(invRow.portal_account_id) !== input.portalAccountId ||
          asString(invRow.consumption_id) !== input.consumptionId
        ) {
          throw new Error('Factura sursă de avans nu aparține locației selectate.');
        }
        const transferRow = db
          .prepare(
            `SELECT id, status FROM payment_transfers
             WHERE portal_account_id = ? AND consumption_id = ? AND invoice_id = ?
               AND status IN ('PORTAL_UPLOADED', 'CASHIER_NOTIFIED', 'COMPLETED')
             LIMIT 1`
          )
          .get(
            input.portalAccountId,
            input.consumptionId,
            asString(invRow.invoice_id)
          ) as SqlRow | undefined;
        const isPaidInvoice = asNumber(invRow.is_paid, 0) !== 0 || transferRow !== undefined;
        if (!isPaidInvoice) {
          throw new Error('Doar o factură achitată poate fi declarată ca sursă de avans.');
        }
        const suma = BigInt(asString(invRow.suma_bani, '0'));
        if (suma <= 0n) {
          throw new Error('Factura sursă de avans trebuie să aibă o valoare pozitivă.');
        }
        if (initial > suma) {
          throw new Error('Suma declarată ca avans nu poate depăși valoarea facturii sursă.');
        }
        const dup = db
          .prepare(
            `SELECT id FROM advance_sources
             WHERE source_invoice_record_id = ? AND status = 'active'
             LIMIT 1`
          )
          .get(sourceInvoiceRecordId) as SqlRow | undefined;
        if (dup) {
          throw new Error(
            `Factura ${asString(invRow.invoice_number)} este deja înregistrată ca sursă activă de avans.`
          );
        }
        locationName = locationName || asString(invRow.location_name);
        if (input.allowAnyProvider === true) {
          providerName = '';
          providerCif = null;
        } else {
          if (input.providerName === undefined) {
            providerName = asString(invRow.provider_name).trim();
          }
          if (!providerName.trim()) {
            throw new Error(
              'Selectează un furnizor pentru acest avans sau bifează explicit „Valabil pentru orice furnizor”.'
            );
          }
          if (input.providerCif === undefined) {
            const invCif = asString(invRow.cif).trim().slice(0, 40);
            if (invCif) providerCif = invCif;
          }
        }
        if (!sourceInvoiceNumber) {
          sourceInvoiceNumber = asString(invRow.invoice_number);
        }
        if (!sourceTransferId && transferRow) {
          sourceTransferId = asString(transferRow.id);
        }
      } else {
        sourceInvoiceRecordId = null;
        if (input.allowAnyProvider === true) {
          providerName = '';
          providerCif = null;
        } else if (!providerName.trim()) {
          throw new Error(
            'Selectează un furnizor pentru acest avans sau bifează explicit „Valabil pentru orice furnizor”.'
          );
        } else if (input.providerCif === undefined) {
          const targetKey = normalizeAdvanceProviderKey(providerName);
          const locInvRows = db
            .prepare(
              `SELECT DISTINCT provider_name, TRIM(cif) AS cif
               FROM invoices_cache
               WHERE portal_account_id = ? AND consumption_id = ?
                 AND cif IS NOT NULL AND TRIM(cif) != ''`
            )
            .all(input.portalAccountId, input.consumptionId) as SqlRow[];
          const matchingCifs = new Set<string>();
          for (const row of locInvRows) {
            if (normalizeAdvanceProviderKey(asString(row.provider_name)) === targetKey) {
              const norm = normalizeCif(asString(row.cif));
              if (norm) matchingCifs.add(norm);
            }
          }
          if (matchingCifs.size === 1) {
            providerCif = [...matchingCifs][0]!;
          }
        }
      }

      if (!locationName) {
        locationName = input.consumptionId;
      }

      const id = `adv_${randomUUID()}`;
      db.prepare(
        `INSERT INTO advance_sources (
           id, portal_account_id, consumption_id, location_name, provider_name, provider_cif,
           source_kind, source_invoice_record_id, source_invoice_number, source_transfer_id,
           initial_amount_bani, note, status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`
      ).run(
        id,
        input.portalAccountId,
        input.consumptionId,
        locationName,
        providerName,
        providerCif,
        input.sourceKind,
        sourceInvoiceRecordId,
        sourceInvoiceNumber,
        sourceTransferId,
        initial,
        (input.note ?? '').trim().slice(0, 240),
        now,
        now
      );

      db.prepare(
        `INSERT INTO audit_events (at, scope, level, entity_id, message)
         VALUES (?, 'advance', 'info', ?, ?)`
      ).run(
        now,
        id,
        `Sursă de avans creată pentru ${locationName} (${input.sourceKind === 'invoice_paid' ? sourceInvoiceNumber : 'credit manual'}).`
      );

      if (input.initialCheckpoint) {
        const cp = input.initialCheckpoint;
        const confirmedBani = BigInt(cp.confirmedBalanceBani);
        if (confirmedBani < 0n) {
          throw new Error('Soldul confirmat în tabel nu poate fi negativ.');
        }
        if (!/^\d{4}-\d{2}-\d{2}$/.test(cp.effectiveDate)) {
          throw new Error('Data reperului contabil trebuie să fie în format YYYY-MM-DD.');
        }
        const cpTime = new Date(Date.parse(now) + 1).toISOString();
        const cpId = `avr_${randomUUID()}`;
        const deltaBani = confirmedBani - initial;
        db.prepare(
          `INSERT INTO advance_reconciliations (
             id, advance_source_id, kind, cutoff_mode, effective_date,
             confirmed_balance_bani, delta_bani, linked_invoice_record_id,
             document_rel_path, document_file_name, document_sha256, document_size_bytes,
             note, status, created_at, reversed_at
           ) VALUES (?, ?, 'checkpoint', ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, 'active', ?, NULL)`
        ).run(
          cpId,
          id,
          cp.cutoffMode,
          cp.effectiveDate,
          confirmedBani,
          deltaBani,
          cp.documentRelPath ?? null,
          (cp.documentFileName ?? '').slice(0, 180),
          cp.documentSha256 ?? null,
          cp.documentSizeBytes ?? null,
          (cp.note ?? '').trim().slice(0, 240),
          cpTime
        );
        db.prepare(
          `INSERT INTO audit_events (at, scope, level, entity_id, message)
           VALUES (?, 'advance', 'info', ?, ?)`
        ).run(
          cpTime,
          cpId,
          `Reper contabil inițial înregistrat la ${cp.effectiveDate} (${formatRon(confirmedBani)}).`
        );
      }

      return this.queryAdvanceSourceRow(db, id)!;
    });
  }

  /**
   * Metadata-only update (`note`, `providerName`, `providerCif`).
   * `initial_amount_bani` is strictly immutable once created — use `recordAdvanceCheckpoint`
   * to confirm balances from Conference accounting tables.
   */
  updateAdvanceSource(input: {
    advanceSourceId: string;
    providerName?: string;
    providerCif?: string | null;
    allowAnyProvider?: boolean;
    note?: string;
  }): AdvanceSource {
    return this.inTransaction((db) => {
      const existing = this.queryAdvanceSourceRow(db, input.advanceSourceId);
      if (!existing) {
        throw new Error('Sursa de avans nu a fost găsită.');
      }
      if (existing.status !== 'active') {
        throw new Error('Sursa de avans este arhivată și nu mai poate fi modificată.');
      }

      let finalProvider = existing.providerName;
      let finalProviderCif = existing.providerCif ?? null;
      if (input.allowAnyProvider === true) {
        finalProvider = '';
        finalProviderCif = null;
      } else {
        if (input.providerName !== undefined) {
          finalProvider = input.providerName.trim().slice(0, 160);
          if (!finalProvider) {
            throw new Error(
              'Selectează un furnizor sau bifează explicit „Valabil pentru orice furnizor”.'
            );
          }
        }
        if (input.providerCif !== undefined) {
          finalProviderCif = input.providerCif?.trim().slice(0, 40) || null;
        }
      }
      const finalNote =
        input.note !== undefined ? input.note.trim().slice(0, 240) : existing.note;
      const now = new Date().toISOString();

      db.prepare(
        `UPDATE advance_sources
         SET provider_name = ?, provider_cif = ?, note = ?, updated_at = ?
         WHERE id = ?`
      ).run(finalProvider, finalProviderCif, finalNote, now, input.advanceSourceId);

      const changes: string[] = [];
      if (finalProvider !== existing.providerName) {
        changes.push('furnizor actualizat');
      }
      if (finalProviderCif !== (existing.providerCif ?? null)) {
        changes.push('CIF furnizor actualizat');
      }
      if (input.note !== undefined && finalNote !== existing.note) {
        changes.push('notă actualizată');
      }
      const detail = changes.length > 0 ? changes.join(', ') : 'fără modificări';

      db.prepare(
        `INSERT INTO audit_events (at, scope, level, entity_id, message)
         VALUES (?, 'advance', 'info', ?, ?)`
      ).run(
        now,
        input.advanceSourceId,
        `Sursa de avans pentru ${existing.locationName} a fost actualizată (${detail}).`
      );

      return this.queryAdvanceSourceRow(db, input.advanceSourceId)!;
    });
  }

  recordAdvanceCheckpoint(input: {
    advanceSourceId: string;
    cutoffMode: AdvanceCutoffMode;
    effectiveDate: string;
    confirmedBalanceBani: string;
    documentRelPath?: string | null;
    documentFileName?: string;
    documentSha256?: string | null;
    documentSizeBytes?: number | null;
    note?: string;
  }): { source: AdvanceSource; reconciliation: AdvanceReconciliation } {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.effectiveDate)) {
      throw new Error('Data reperului contabil trebuie să fie în format YYYY-MM-DD.');
    }
    const trimmedBal = input.confirmedBalanceBani.trim();
    if (!/^(0|[1-9]\d{0,14})$/.test(trimmedBal)) {
      throw new Error('Soldul confirmat trebuie să fie 0 sau un număr întreg pozitiv în bani.');
    }
    const confirmedBani = BigInt(trimmedBal);

    return this.inTransaction((db) => {
      const existing = this.queryAdvanceSourceRow(db, input.advanceSourceId);
      if (!existing) {
        throw new Error('Sursa de avans nu a fost găsită.');
      }
      if (existing.status !== 'active') {
        throw new Error('Sursa de avans este arhivată și nu mai acceptă repere contabile.');
      }

      const activeRecons = this.loadActiveReconciliationsForSource(db, existing.id);
      const activeAllocs = this.loadActiveAllocationsForSource(db, existing.id);
      const now = this.nextMonotonicTimestampForSource(db, existing.id);
      const id = `avr_${randomUUID()}`;

      // Variance relative to what the balance would have been at cutoff using prior state
      const priorBalance = computeAdvanceSourceBalance({
        initialAmountBani: existing.initialAmountBani,
        reconciliations: activeRecons,
        allocations: activeAllocs
      });
      const candidate: AdvanceReconciliation = {
        id,
        advanceSourceId: existing.id,
        kind: 'checkpoint',
        cutoffMode: input.cutoffMode,
        effectiveDate: input.effectiveDate,
        confirmedBalanceBani: confirmedBani.toString(10),
        deltaBani: '0',
        linkedInvoiceRecordId: null,
        documentRelPath: input.documentRelPath ?? null,
        documentFileName: (input.documentFileName ?? '').slice(0, 180),
        documentSha256: input.documentSha256 ?? null,
        documentSizeBytes: input.documentSizeBytes ?? null,
        note: (input.note ?? '').trim().slice(0, 240),
        status: 'active',
        createdAt: now,
        reversedAt: null
      };

      const projected = computeAdvanceSourceBalance({
        initialAmountBani: existing.initialAmountBani,
        reconciliations: [...activeRecons, candidate],
        allocations: activeAllocs
      });

      if (projected.rawRemainingBani < 0n) {
        throw new Error(
          `Soldul confirmat (${formatRon(confirmedBani)}) este mai mic decât facturile deja scăzute după data reperului (${formatRon(projected.postAnchorConsumedBani)}). Anulează mai întâi o alocare sau verifică data tabelului.`
        );
      }

      const balanceAtCutoffPrior =
        projected.rawRemainingBani === confirmedBani
          ? priorBalance.rawRemainingBani
          : priorBalance.rawRemainingBani + projected.postAnchorConsumedBani - projected.postAnchorAdjustmentsBani;
      const deltaBani =
        input.cutoffMode === 'as_of_now'
          ? confirmedBani - priorBalance.rawRemainingBani
          : confirmedBani - balanceAtCutoffPrior;

      db.prepare(
        `INSERT INTO advance_reconciliations (
           id, advance_source_id, kind, cutoff_mode, effective_date,
           confirmed_balance_bani, delta_bani, linked_invoice_record_id,
           document_rel_path, document_file_name, document_sha256, document_size_bytes,
           note, status, created_at, reversed_at
         ) VALUES (?, ?, 'checkpoint', ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, 'active', ?, NULL)`
      ).run(
        id,
        existing.id,
        input.cutoffMode,
        input.effectiveDate,
        confirmedBani,
        deltaBani,
        candidate.documentRelPath,
        candidate.documentFileName,
        candidate.documentSha256,
        candidate.documentSizeBytes,
        candidate.note,
        now
      );

      db.prepare('UPDATE advance_sources SET updated_at = ? WHERE id = ?').run(now, existing.id);
      db.prepare(
        `INSERT INTO audit_events (at, scope, level, entity_id, message)
         VALUES (?, 'advance', 'info', ?, ?)`
      ).run(
        now,
        id,
        `Reper contabil (${input.cutoffMode === 'cutoff_date' ? `la ${input.effectiveDate}` : 'sold azi'}) confirmat la ${formatRon(confirmedBani)}.`
      );

      const savedRow = db
        .prepare('SELECT * FROM advance_reconciliations WHERE id = ?')
        .get(id) as SqlRow;
      return {
        source: this.queryAdvanceSourceRow(db, existing.id)!,
        reconciliation: mapAdvanceReconciliationRow(savedRow)
      };
    });
  }

  recordAdvanceAdjustment(input: {
    advanceSourceId: string;
    effectiveDate: string;
    deltaBani: string;
    linkedInvoiceRecordId?: string | null;
    documentRelPath?: string | null;
    documentFileName?: string;
    documentSha256?: string | null;
    documentSizeBytes?: number | null;
    note?: string;
  }): { source: AdvanceSource; reconciliation: AdvanceReconciliation } {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.effectiveDate)) {
      throw new Error('Data ajustării trebuie să fie în format YYYY-MM-DD.');
    }
    const trimmedDelta = input.deltaBani.trim();
    if (!/^-?[1-9]\d{0,14}$/.test(trimmedDelta)) {
      throw new Error('Suma ajustării trebuie să fie un număr întreg nenul în bani.');
    }
    const deltaBani = BigInt(trimmedDelta);

    return this.inTransaction((db) => {
      const existing = this.queryAdvanceSourceRow(db, input.advanceSourceId);
      if (!existing) {
        throw new Error('Sursa de avans nu a fost găsită.');
      }
      if (existing.status !== 'active') {
        throw new Error('Sursa de avans este arhivată și nu mai acceptă ajustări.');
      }

      const linkedInvId = input.linkedInvoiceRecordId?.trim() || null;
      if (linkedInvId) {
        const invRow = db
          .prepare(
            'SELECT portal_account_id, consumption_id, invoice_number, provider_name, cif, suma_bani FROM invoices_cache WHERE id = ?'
          )
          .get(linkedInvId) as SqlRow | undefined;
        if (!invRow) {
          throw new Error('Factura asociată ajustării nu a fost găsită.');
        }
        if (
          asString(invRow.portal_account_id) !== existing.portalAccountId ||
          asString(invRow.consumption_id) !== existing.consumptionId
        ) {
          throw new Error('Factura asociată nu aparține aceleiași locații.');
        }
        if (existing.sourceInvoiceRecordId && existing.sourceInvoiceRecordId === linkedInvId) {
          throw new Error('Nu poți lega factura sursă de avans ca ajustare asupra ei înseși.');
        }
        const providerMatch = doesAdvanceSourceMatchProvider(
          { providerName: existing.providerName, providerCif: existing.providerCif },
          { providerName: asString(invRow.provider_name), providerCif: asString(invRow.cif) }
        );
        if (!providerMatch.matches) {
          if (providerMatch.reason === 'ambiguous_target') {
            throw new Error(
              `Factura ${asString(invRow.invoice_number)} nu are furnizor/CIF identificabil și nu poate fi legată de un avans dedicat (${existing.providerName || existing.providerCif || 'furnizor specificat'}).`
            );
          }
          throw new Error(
            `Furnizor diferit: sursa de avans aparține lui „${existing.providerName || existing.providerCif}”, iar factura ${asString(invRow.invoice_number)} este de la „${asString(invRow.provider_name) || asString(invRow.cif)}”.`
          );
        }
        const dupLink = db
          .prepare(
            `SELECT id FROM advance_reconciliations
             WHERE advance_source_id = ? AND linked_invoice_record_id = ? AND status = 'active'
             LIMIT 1`
          )
          .get(existing.id, linkedInvId) as SqlRow | undefined;
        if (dupLink) {
          throw new Error(
            `Factura ${asString(invRow.invoice_number)} este deja legată de o ajustare activă pe acest avans.`
          );
        }
        const sameSourceAlloc = db
          .prepare(
            `SELECT id FROM advance_allocations
             WHERE advance_source_id = ? AND target_invoice_record_id = ? AND status = 'active'
             LIMIT 1`
          )
          .get(existing.id, linkedInvId) as SqlRow | undefined;
        if (sameSourceAlloc) {
          throw new Error(
            `Factura ${asString(invRow.invoice_number)} are deja o alocare activă din această sursă de avans — nu poate fi scăzută din nou prin ajustare.`
          );
        }
        if (deltaBani < 0n) {
          const sumaBani = BigInt(asString(invRow.suma_bani, '0'));
          if (sumaBani <= 0n) {
            throw new Error(
              `Factura ${asString(invRow.invoice_number)} nu are o valoare pozitivă eligibilă pentru scădere din avans.`
            );
          }
          const usage = this.loadInvoiceAdvanceUsage(db, linkedInvId, sumaBani);
          if (usage.remainingEligibleBani <= 0n) {
            throw new Error(
              `Factura ${asString(invRow.invoice_number)} este deja acoperită integral din avans (${formatRon(usage.totalCoveredBani)} din ${formatRon(sumaBani)}). Nu poți scădea din nou aceeași factură.`
            );
          }
          const absDelta = -deltaBani;
          if (absDelta > usage.remainingEligibleBani) {
            throw new Error(
              `Suma ajustării (${formatRon(absDelta)}) depășește valoarea eligibilă rămasă a facturii ${asString(invRow.invoice_number)} (${formatRon(usage.remainingEligibleBani)} eligibil din ${formatRon(sumaBani)}).`
            );
          }
        }
      }

      const activeRecons = this.loadActiveReconciliationsForSource(db, existing.id);
      const activeAllocs = this.loadActiveAllocationsForSource(db, existing.id);
      const now = this.nextMonotonicTimestampForSource(db, existing.id);
      const id = `avr_${randomUUID()}`;
      const candidate: AdvanceReconciliation = {
        id,
        advanceSourceId: existing.id,
        kind: 'adjustment',
        cutoffMode: null,
        effectiveDate: input.effectiveDate,
        confirmedBalanceBani: null,
        deltaBani: deltaBani.toString(10),
        linkedInvoiceRecordId: linkedInvId,
        documentRelPath: input.documentRelPath ?? null,
        documentFileName: (input.documentFileName ?? '').slice(0, 180),
        documentSha256: input.documentSha256 ?? null,
        documentSizeBytes: input.documentSizeBytes ?? null,
        note: (input.note ?? '').trim().slice(0, 240),
        status: 'active',
        createdAt: now,
        reversedAt: null
      };

      const projected = computeAdvanceSourceBalance({
        initialAmountBani: existing.initialAmountBani,
        reconciliations: [...activeRecons, candidate],
        allocations: activeAllocs
      });
      if (projected.rawRemainingBani < 0n) {
        throw new Error(
          `Ajustarea de ${formatRon(deltaBani)} ar duce soldul disponibil sub 0,00 RON (disponibil curent: ${formatRon(existing.remainingBani)}).`
        );
      }

      db.prepare(
        `INSERT INTO advance_reconciliations (
           id, advance_source_id, kind, cutoff_mode, effective_date,
           confirmed_balance_bani, delta_bani, linked_invoice_record_id,
           document_rel_path, document_file_name, document_sha256, document_size_bytes,
           note, status, created_at, reversed_at
         ) VALUES (?, ?, 'adjustment', NULL, ?, NULL, ?, ?, ?, ?, ?, ?, ?, 'active', ?, NULL)`
      ).run(
        id,
        existing.id,
        input.effectiveDate,
        deltaBani,
        linkedInvId,
        candidate.documentRelPath,
        candidate.documentFileName,
        candidate.documentSha256,
        candidate.documentSizeBytes,
        candidate.note,
        now
      );

      db.prepare('UPDATE advance_sources SET updated_at = ? WHERE id = ?').run(now, existing.id);
      db.prepare(
        `INSERT INTO audit_events (at, scope, level, entity_id, message)
         VALUES (?, 'advance', 'info', ?, ?)`
      ).run(now, id, `Ajustare avans înregistrată (${formatRon(deltaBani)}).`);

      const savedRow = db
        .prepare('SELECT * FROM advance_reconciliations WHERE id = ?')
        .get(id) as SqlRow;
      return {
        source: this.queryAdvanceSourceRow(db, existing.id)!,
        reconciliation: mapAdvanceReconciliationRow(savedRow)
      };
    });
  }

  reverseAdvanceReconciliation(
    reconciliationId: string,
    note?: string
  ): { source: AdvanceSource; reconciliation: AdvanceReconciliation } {
    return this.inTransaction((db) => {
      const row = db
        .prepare('SELECT * FROM advance_reconciliations WHERE id = ?')
        .get(reconciliationId) as SqlRow | undefined;
      if (!row) {
        throw new Error('Reperul contabil sau ajustarea nu a fost găsită.');
      }
      if (asString(row.status) !== 'active') {
        throw new Error('Această înregistrare a fost deja anulată.');
      }
      const sourceId = asString(row.advance_source_id);
      const sourceRow = db
        .prepare('SELECT * FROM advance_sources WHERE id = ?')
        .get(sourceId) as SqlRow | undefined;
      if (!sourceRow) {
        throw new Error('Sursa de avans asociată nu a fost găsită.');
      }

      const activeRecons = this.loadActiveReconciliationsForSource(db, sourceId).filter(
        (r) => r.id !== reconciliationId
      );
      const activeAllocs = this.loadActiveAllocationsForSource(db, sourceId);
      const projected = computeAdvanceSourceBalance({
        initialAmountBani: asString(sourceRow.initial_amount_bani, '0'),
        reconciliations: activeRecons,
        allocations: activeAllocs
      });
      if (projected.rawRemainingBani < 0n) {
        throw new Error(
          `Nu poți anula această înregistrare deoarece soldul disponibil ar deveni negativ (${formatRon(projected.rawRemainingBani)}). Anulează mai întâi facturile alocate în exces.`
        );
      }

      const now = new Date().toISOString();
      const prevNote = asString(row.note).trim();
      const extraNote = (note ?? '').trim();
      const mergedNote = [prevNote, extraNote].filter(Boolean).join(' · ').slice(0, 240);

      db.prepare(
        `UPDATE advance_reconciliations
         SET status = 'reversed', reversed_at = ?, note = ?
         WHERE id = ?`
      ).run(now, mergedNote, reconciliationId);
      db.prepare('UPDATE advance_sources SET updated_at = ? WHERE id = ?').run(now, sourceId);

      db.prepare(
        `INSERT INTO audit_events (at, scope, level, entity_id, message)
         VALUES (?, 'advance', 'info', ?, ?)`
      ).run(
        now,
        reconciliationId,
        `${asString(row.kind) === 'checkpoint' ? 'Reper contabil anulat' : 'Ajustare avans anulată'}.`
      );

      const updatedRow = db
        .prepare('SELECT * FROM advance_reconciliations WHERE id = ?')
        .get(reconciliationId) as SqlRow;
      return {
        source: this.queryAdvanceSourceRow(db, sourceId)!,
        reconciliation: mapAdvanceReconciliationRow(updatedRow)
      };
    });
  }

  markAdvanceAllocationsPortalUploadPending(input: {
    targetInvoiceRecordId: string;
    startedAt?: string;
    portalProofRelPath?: string | null;
  }): void {
    const now = input.startedAt ?? new Date().toISOString();
    this.inTransaction((db) => {
      db.prepare(
        `UPDATE advance_allocations
         SET portal_upload_state = CASE
               WHEN portal_upload_state = 'confirmed' THEN 'confirmed'
               ELSE 'pending_uncertain'
             END,
             portal_proof_rel_path = COALESCE(?, portal_proof_rel_path)
         WHERE target_invoice_record_id = ? AND status = 'active'`
      ).run(input.portalProofRelPath ?? null, input.targetInvoiceRecordId);
      db.prepare(
        `INSERT INTO audit_events (at, scope, level, entity_id, message)
         VALUES (?, 'advance', 'info', ?, ?)`
      ).run(
        now,
        input.targetInvoiceRecordId,
        'Încărcare dovadă avans pe portal inițiată (stare pending_uncertain până la confirmare).'
      );
    });
  }

  markAdvanceAllocationsPortalUploaded(input: {
    targetInvoiceRecordId: string;
    portalBlobId: string | null;
    verifiedAt: string;
    portalProofRelPath: string | null;
  }): void {
    this.inTransaction((db) => {
      db.prepare(
        `UPDATE advance_allocations
         SET portal_blob_id = COALESCE(?, portal_blob_id),
             portal_verified_at = ?,
             portal_proof_rel_path = COALESCE(?, portal_proof_rel_path),
             portal_upload_state = 'confirmed'
         WHERE target_invoice_record_id = ? AND status = 'active'`
      ).run(
        input.portalBlobId?.trim() || null,
        input.verifiedAt,
        input.portalProofRelPath ?? null,
        input.targetInvoiceRecordId
      );
      db.prepare(
        `INSERT INTO audit_events (at, scope, level, entity_id, message)
         VALUES (?, 'advance', 'info', ?, ?)`
      ).run(
        input.verifiedAt,
        input.targetInvoiceRecordId,
        `Dovada acoperirii din avans a fost încărcată pe portal (blob=${input.portalBlobId ?? 'n/a'}).`
      );
    });
  }

  clearAdvanceAllocationsPortalUploadPending(input: {
    targetInvoiceRecordId: string;
    checkedAt: string;
    reasonRo: string;
  }): void {
    this.inTransaction((db) => {
      db.prepare(
        `UPDATE advance_allocations
         SET portal_upload_state = NULL
         WHERE target_invoice_record_id = ?
           AND status = 'active'
           AND portal_upload_state = 'pending_uncertain'`
      ).run(input.targetInvoiceRecordId);
      db.prepare(
        `INSERT INTO audit_events (at, scope, level, entity_id, message)
         VALUES (?, 'advance', 'info', ?, ?)`
      ).run(input.checkedAt, input.targetInvoiceRecordId, input.reasonRo);
    });
  }

  private loadInvoiceAdvanceUsage(
    db: DatabaseSync,
    invoiceRecordId: string,
    invoiceGrossBani: string | bigint
  ) {
    const allocRows = db
      .prepare(
        `SELECT advance_source_id, target_invoice_record_id, allocated_bani, status
         FROM advance_allocations
         WHERE target_invoice_record_id = ? AND status = 'active'`
      )
      .all(invoiceRecordId) as SqlRow[];
    const reconRows = db
      .prepare(
        `SELECT advance_source_id, kind, status, delta_bani, linked_invoice_record_id
         FROM advance_reconciliations
         WHERE linked_invoice_record_id = ? AND status = 'active' AND kind = 'adjustment'`
      )
      .all(invoiceRecordId) as SqlRow[];
    return computeInvoiceAdvanceUsage({
      invoiceRecordId,
      invoiceGrossBani,
      allocations: allocRows.map((r) => ({
        advanceSourceId: asString(r.advance_source_id),
        targetInvoiceRecordId: asString(r.target_invoice_record_id),
        allocatedBani: asString(r.allocated_bani, '0'),
        status: asString(r.status) as 'active' | 'reversed'
      })),
      reconciliations: reconRows.map((r) => ({
        advanceSourceId: asString(r.advance_source_id),
        kind: asString(r.kind) as 'checkpoint' | 'adjustment',
        status: asString(r.status) as 'active' | 'reversed',
        deltaBani: asString(r.delta_bani, '0'),
        linkedInvoiceRecordId: asNullableString(r.linked_invoice_record_id)
      }))
    });
  }

  archiveAdvanceSource(advanceSourceId: string): AdvanceSource {
    return this.inTransaction((db) => {
      const existing = this.queryAdvanceSourceRow(db, advanceSourceId);
      if (!existing) {
        throw new Error('Sursa de avans nu a fost găsită.');
      }
      const now = new Date().toISOString();
      db.prepare(
        "UPDATE advance_sources SET status = 'archived', updated_at = ? WHERE id = ?"
      ).run(now, advanceSourceId);
      db.prepare(
        `INSERT INTO audit_events (at, scope, level, entity_id, message)
         VALUES (?, 'advance', 'info', ?, ?)`
      ).run(now, advanceSourceId, `Sursa de avans pentru ${existing.locationName} a fost arhivată.`);
      return this.queryAdvanceSourceRow(db, advanceSourceId)!;
    });
  }

  private validateAdvanceTargetInvoice(
    db: DatabaseSync,
    source: AdvanceSource,
    targetInvoiceRecordId: string
  ): {
    invRow: SqlRow;
    targetPortalAccountId: string;
    targetConsumptionId: string;
    targetInvoiceId: string;
    netToPay: bigint;
  } {
    const invRow = db
      .prepare('SELECT * FROM invoices_cache WHERE id = ?')
      .get(targetInvoiceRecordId) as SqlRow | undefined;
    if (!invRow) {
      throw new Error('Factura țintă nu a fost găsită.');
    }

    const targetPortalAccountId = asString(invRow.portal_account_id);
    const targetConsumptionId = asString(invRow.consumption_id);
    const targetInvoiceId = asString(invRow.invoice_id);
    if (
      targetPortalAccountId !== source.portalAccountId ||
      targetConsumptionId !== source.consumptionId
    ) {
      throw new Error('Nu poți aloca un avans pe o factură aparținând altei biserici / locații.');
    }
    if (source.sourceInvoiceRecordId && source.sourceInvoiceRecordId === targetInvoiceRecordId) {
      throw new Error('Nu poți aloca o factură de avans asupra ei înseși.');
    }

    const providerMatch = doesAdvanceSourceMatchProvider(
      { providerName: source.providerName, providerCif: source.providerCif },
      { providerName: asString(invRow.provider_name), providerCif: asString(invRow.cif) }
    );
    if (!providerMatch.matches) {
      if (providerMatch.reason === 'ambiguous_target') {
        throw new Error(
          `Factura ${asString(invRow.invoice_number)} nu are furnizor/CIF identificabil și nu poate fi acoperită dintr-un avans dedicat (${source.providerName || source.providerCif || 'furnizor specificat'}).`
        );
      }
      throw new Error(
        `Furnizor diferit: sursa de avans aparține lui „${source.providerName || source.providerCif}”, iar factura ${asString(invRow.invoice_number)} este de la „${asString(invRow.provider_name) || asString(invRow.cif)}”. Nu poți acoperi un furnizor din avansul altui furnizor.`
      );
    }

    const hiddenRow = db
      .prepare(
        'SELECT 1 FROM hidden_invoices WHERE portal_account_id = ? AND consumption_id = ? AND invoice_id = ?'
      )
      .get(targetPortalAccountId, targetConsumptionId, targetInvoiceId);
    if (hiddenRow) {
      throw new Error('Factura este ascunsă. Afișeaz-o înainte de a aloca din avans.');
    }

    if (asNumber(invRow.is_paid, 0) !== 0) {
      throw new Error('Factura este deja achitată pe portal.');
    }

    const classification = asString(invRow.classification);
    if (classification === 'CREDIT_OR_ZERO' || classification === 'OFFSETTING_PAIR') {
      throw new Error('Nu poți aloca avans pe o factură de credit sau stornare.');
    }

    const locRow = db
      .prepare(
        'SELECT rule FROM church_locations WHERE portal_account_id = ? AND consumption_id = ?'
      )
      .get(targetPortalAccountId, targetConsumptionId) as SqlRow | undefined;
    if (asString(locRow?.rule) === 'SKIP_EXTERNAL_FUND') {
      throw new Error('Locația este marcată „Plătit din alt fond” — alocarea din avans este blocată.');
    }

    const activeTransfer = db
      .prepare(
        `SELECT id, status FROM payment_transfers
         WHERE portal_account_id = ? AND consumption_id = ? AND invoice_id = ?
           AND status NOT IN (${NON_LOCKING_SQL_LIST})
         LIMIT 1`
      )
      .get(targetPortalAccountId, targetConsumptionId, targetInvoiceId) as SqlRow | undefined;
    if (activeTransfer) {
      throw new Error(
        `Există deja un transfer activ sau confirmat (${asString(activeTransfer.status)}) pentru această factură.`
      );
    }

    const existingPair = db
      .prepare(
        `SELECT id FROM advance_allocations
         WHERE advance_source_id = ? AND target_invoice_record_id = ? AND status = 'active'
         LIMIT 1`
      )
      .get(source.id, targetInvoiceRecordId) as SqlRow | undefined;
    if (existingPair) {
      throw new Error(
        'Acest avans este deja alocat pe factura selectată. Anulează alocarea existentă dacă vrei să modifici suma.'
      );
    }

    const existingSameSourceAdj = db
      .prepare(
        `SELECT id FROM advance_reconciliations
         WHERE advance_source_id = ? AND linked_invoice_record_id = ? AND status = 'active' AND kind = 'adjustment'
         LIMIT 1`
      )
      .get(source.id, targetInvoiceRecordId) as SqlRow | undefined;
    if (existingSameSourceAdj) {
      throw new Error(
        `Factura ${asString(invRow.invoice_number)} este deja legată de o ajustare activă pe această sursă de avans.`
      );
    }

    const sumaBani = BigInt(asString(invRow.suma_bani, '0'));
    const portalRemaining = BigInt(asString(invRow.remaining_bani, '0'));
    const usage = this.loadInvoiceAdvanceUsage(db, targetInvoiceRecordId, sumaBani);
    const remainingByPortal =
      portalRemaining > usage.totalCoveredBani ? portalRemaining - usage.totalCoveredBani : 0n;
    const netToPay =
      remainingByPortal < usage.remainingEligibleBani
        ? remainingByPortal
        : usage.remainingEligibleBani;

    return {
      invRow,
      targetPortalAccountId,
      targetConsumptionId,
      targetInvoiceId,
      netToPay
    };
  }

  allocateAdvanceToInvoice(input: {
    advanceSourceId: string;
    targetInvoiceRecordId: string;
    allocatedBani: string;
    note?: string;
  }): { source: AdvanceSource; allocation: AdvanceAllocation } {
    const allocated = BigInt(input.allocatedBani);
    if (allocated <= 0n) {
      throw new Error('Suma alocată din avans trebuie să fie mai mare decât 0.');
    }

    return this.inTransaction((db) => {
      const source = this.queryAdvanceSourceRow(db, input.advanceSourceId);
      if (!source || source.status !== 'active') {
        throw new Error('Sursa de avans nu există sau a fost arhivată.');
      }

      const { invRow, targetPortalAccountId, targetConsumptionId, targetInvoiceId, netToPay } =
        this.validateAdvanceTargetInvoice(db, source, input.targetInvoiceRecordId);

      const now = this.nextMonotonicTimestampForSource(db, source.id);
      const includedInAnchor = isAllocationIncludedInAnchor(
        { targetIssueDate: asString(invRow.issue_date), createdAt: now },
        source.activeCheckpoint ?? null
      );
      const remainingAdvance = BigInt(source.remainingBani);
      if (!includedInAnchor && allocated > remainingAdvance) {
        throw new Error('Sold insuficient pe sursa de avans selectată.');
      }
      if (allocated > netToPay) {
        throw new Error('Suma introdusă depășește restul rămas de plată al facturii.');
      }

      const id = `ava_${randomUUID()}`;
      db.prepare(
        `INSERT INTO advance_allocations (
           id, advance_source_id, target_invoice_record_id, portal_account_id,
           consumption_id, target_invoice_id, target_invoice_number, target_provider_name,
           target_issue_date, allocated_bani, status, note, created_at, reversed_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, NULL)`
      ).run(
        id,
        source.id,
        input.targetInvoiceRecordId,
        targetPortalAccountId,
        targetConsumptionId,
        targetInvoiceId,
        asString(invRow.invoice_number),
        asString(invRow.provider_name),
        asString(invRow.issue_date),
        allocated,
        (input.note ?? '').trim().slice(0, 240),
        now
      );

      db.prepare(
        `INSERT INTO audit_events (at, scope, level, entity_id, message)
         VALUES (?, 'advance', 'info', ?, ?)`
      ).run(
        now,
        id,
        `Alocare avans pe factura ${asString(invRow.invoice_number)} (${allocated.toString(10)} bani).`
      );

      const allocRow = db
        .prepare('SELECT * FROM advance_allocations WHERE id = ?')
        .get(id) as SqlRow;
      return {
        source: this.queryAdvanceSourceRow(db, source.id)!,
        allocation: mapAdvanceAllocationRow(allocRow)
      };
    });
  }

  allocateAdvanceBatch(input: {
    advanceSourceId: string;
    items: Array<{ targetInvoiceRecordId: string; allocatedBani?: string }>;
    note?: string;
  }): {
    source: AdvanceSource;
    allocations: AdvanceAllocation[];
    skippedInvoiceIds: string[];
  } {
    if (!Array.isArray(input.items) || input.items.length === 0) {
      throw new Error('Selectează cel puțin o factură pentru alocarea din avans.');
    }
    if (input.items.length > 100) {
      throw new Error('Poți aloca avans pe cel mult 100 de facturi într-o singură operațiune.');
    }

    const seenTargets = new Set<string>();
    for (const item of input.items) {
      if (seenTargets.has(item.targetInvoiceRecordId)) {
        throw new Error('Lista de facturi selectate conține intrări duplicate.');
      }
      seenTargets.add(item.targetInvoiceRecordId);
    }

    return this.inTransaction((db) => {
      const source = this.queryAdvanceSourceRow(db, input.advanceSourceId);
      if (!source || source.status !== 'active') {
        throw new Error('Sursa de avans nu există sau a fost arhivată.');
      }

      let remainingAdvance = BigInt(source.remainingBani);
      const allocations: AdvanceAllocation[] = [];
      const skippedInvoiceIds: string[] = [];
      const cleanNote = (input.note ?? '').trim().slice(0, 240);
      const baseNowMs = Date.parse(this.nextMonotonicTimestampForSource(db, source.id));
      let allocSeq = 0;

      const insertAllocStmt = db.prepare(
        `INSERT INTO advance_allocations (
           id, advance_source_id, target_invoice_record_id, portal_account_id,
           consumption_id, target_invoice_id, target_invoice_number, target_provider_name,
           target_issue_date, allocated_bani, status, note, created_at, reversed_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, NULL)`
      );
      const insertAuditStmt = db.prepare(
        `INSERT INTO audit_events (at, scope, level, entity_id, message)
         VALUES (?, 'advance', 'info', ?, ?)`
      );
      const selectAllocStmt = db.prepare('SELECT * FROM advance_allocations WHERE id = ?');

      for (const item of input.items) {
        const { invRow, targetPortalAccountId, targetConsumptionId, targetInvoiceId, netToPay } =
          this.validateAdvanceTargetInvoice(db, source, item.targetInvoiceRecordId);

        const now = new Date(baseNowMs + allocSeq++).toISOString();
        const includedInAnchor = isAllocationIncludedInAnchor(
          { targetIssueDate: asString(invRow.issue_date), createdAt: now },
          source.activeCheckpoint ?? null
        );

        let allocated: bigint;
        if (item.allocatedBani !== undefined) {
          const trimmed = item.allocatedBani.trim();
          if (!/^-?\d+$/.test(trimmed)) {
            throw new Error('Suma alocată din avans trebuie să fie un număr întreg valid în bani.');
          }
          allocated = BigInt(trimmed);
          if (allocated <= 0n) {
            throw new Error('Suma alocată din avans trebuie să fie mai mare decât 0.');
          }
          if (!includedInAnchor && allocated > remainingAdvance) {
            throw new Error('Sold insuficient pe sursa de avans selectată.');
          }
          if (allocated > netToPay) {
            throw new Error('Suma introdusă depășește restul rămas de plată al facturii.');
          }
        } else {
          if (netToPay === 0n || (!includedInAnchor && remainingAdvance === 0n)) {
            skippedInvoiceIds.push(item.targetInvoiceRecordId);
            continue;
          }
          allocated = includedInAnchor
            ? netToPay
            : remainingAdvance < netToPay
              ? remainingAdvance
              : netToPay;
        }

        const id = `ava_${randomUUID()}`;
        insertAllocStmt.run(
          id,
          source.id,
          item.targetInvoiceRecordId,
          targetPortalAccountId,
          targetConsumptionId,
          targetInvoiceId,
          asString(invRow.invoice_number),
          asString(invRow.provider_name),
          asString(invRow.issue_date),
          allocated,
          cleanNote,
          now
        );

        insertAuditStmt.run(
          now,
          id,
          `Alocare avans (lot) pe factura ${asString(invRow.invoice_number)} (${allocated.toString(10)} bani).`
        );

        if (!includedInAnchor) {
          remainingAdvance -= allocated;
        }
        const allocRow = selectAllocStmt.get(id) as SqlRow;
        allocations.push(mapAdvanceAllocationRow(allocRow));
      }

      if (allocations.length === 0) {
        throw new Error(
          'Nicio factură eligibilă nu a putut fi acoperită din soldul disponibil al avansului.'
        );
      }

      return {
        source: this.queryAdvanceSourceRow(db, source.id)!,
        allocations,
        skippedInvoiceIds
      };
    });
  }

  reverseAdvanceAllocation(
    allocationId: string,
    note?: string
  ): { source: AdvanceSource; allocation: AdvanceAllocation } {
    return this.inTransaction((db) => {
      const allocRow = db
        .prepare('SELECT * FROM advance_allocations WHERE id = ?')
        .get(allocationId) as SqlRow | undefined;
      if (!allocRow) {
        throw new Error('Alocarea din avans nu a fost găsită.');
      }
      if (asString(allocRow.status) !== 'active') {
        throw new Error('Această alocare din avans a fost deja anulată.');
      }

      const activeTransfer = db
        .prepare(
          `SELECT id, status FROM payment_transfers
           WHERE portal_account_id = ? AND consumption_id = ? AND invoice_id = ?
             AND status NOT IN (${NON_LOCKING_SQL_LIST})
           LIMIT 1`
        )
        .get(
          asString(allocRow.portal_account_id),
          asString(allocRow.consumption_id),
          asString(allocRow.target_invoice_id)
        ) as SqlRow | undefined;
      if (activeTransfer) {
        throw new Error(
          `Nu poți anula alocarea din avans deoarece există deja un transfer bancar activ sau confirmat (${asString(activeTransfer.status)}) pe această factură.`
        );
      }

      const alloc = mapAdvanceAllocationRow(allocRow);
      const activeRecons = this.loadActiveReconciliationsForSource(db, alloc.advanceSourceId);
      const activeCheckpoint = pickActiveAdvanceCheckpoint(activeRecons);
      const includedInAnchor = isAllocationIncludedInAnchor(alloc, activeCheckpoint);
      const invRow = db
        .prepare('SELECT is_paid, documents_blob_id FROM invoices_cache WHERE id = ?')
        .get(alloc.targetInvoiceRecordId) as SqlRow | undefined;
      const undoLock = getAllocationUndoLockReason(
        alloc,
        invRow
          ? {
              isPaid: asNumber(invRow.is_paid, 0) !== 0,
              documentsBlobId: asNullableString(invRow.documents_blob_id)
            }
          : null,
        { includedInAnchor }
      );
      if (undoLock.locked) {
        throw new Error(
          undoLock.messageRo ||
            'Această alocare nu poate fi anulată simplu. Folosește „Confirmă sold” / „Actualizează soldul” pentru o reconciliere explicită cu istoric.'
        );
      }

      const now = new Date().toISOString();
      const prevNote = asString(allocRow.note).trim();
      const extraNote = (note ?? '').trim();
      const mergedNote = [prevNote, extraNote].filter(Boolean).join(' · ').slice(0, 240);

      db.prepare(
        `UPDATE advance_allocations
         SET status = 'reversed', reversed_at = ?, note = ?
         WHERE id = ?`
      ).run(now, mergedNote, allocationId);

      db.prepare(
        `INSERT INTO audit_events (at, scope, level, entity_id, message)
         VALUES (?, 'advance', 'info', ?, ?)`
      ).run(
        now,
        allocationId,
        `Alocare avans anulată pentru factura ${asString(allocRow.target_invoice_number)}.`
      );

      const updatedRow = db
        .prepare('SELECT * FROM advance_allocations WHERE id = ?')
        .get(allocationId) as SqlRow;
      return {
        source: this.queryAdvanceSourceRow(db, asString(allocRow.advance_source_id))!,
        allocation: mapAdvanceAllocationRow(updatedRow)
      };
    });
  }

  // -------------------------------------------------------------------------
  // Local proof retention cleanup helpers
  // -------------------------------------------------------------------------

  listCleanupEligibleTransfers(retentionDays: number, now: Date = new Date()): PaymentTransfer[] {
    if (!Number.isFinite(retentionDays) || retentionDays <= 0) return [];

    const nowMs = now.getTime();
    const thresholdMs = retentionDays * 86_400_000;
    const rows = this.requireDb()
      .prepare(
        `SELECT * FROM payment_transfers
         WHERE status = 'COMPLETED'
           AND portal_blob_id IS NOT NULL AND TRIM(portal_blob_id) != ''
           AND portal_verified_at IS NOT NULL AND TRIM(portal_verified_at) != ''
           AND archived_pdf_path IS NOT NULL AND TRIM(archived_pdf_path) != ''
         ORDER BY updated_at ASC`
      )
      .all() as SqlRow[];

    const eligible: PaymentTransfer[] = [];
    for (const row of rows) {
      const t = this.mapTransfer(row);
      const refIso = t.portalVerifiedAt ?? t.updatedAt;
      let refMs = Date.parse(refIso);
      if (!Number.isFinite(refMs)) {
        refMs = Date.parse(t.updatedAt);
      }
      if (Number.isFinite(refMs) && nowMs - refMs >= thresholdMs) {
        eligible.push(t);
      }
    }
    return eligible;
  }

  clearTransferLocalPdfAfterCleanup(transferId: string): void {
    this.requireDb()
      .prepare('UPDATE payment_transfers SET archived_pdf_path = NULL WHERE id = ?')
      .run(transferId);
  }

  updateTransferArchivedPdfPath(transferId: string, archivedPdfPath: string): void {
    this.requireDb()
      .prepare('UPDATE payment_transfers SET archived_pdf_path = ? WHERE id = ?')
      .run(archivedPdfPath, transferId);
  }

  // -------------------------------------------------------------------------
  // Settings
  // -------------------------------------------------------------------------

  getSettings(): AppSettings {
    const allowedRetention = new Set([0, 7, 30, 90]);
    const rows = this.requireDb()
      .prepare('SELECT key, value_json FROM app_settings')
      .all() as SqlRow[];
    const merged: Record<string, unknown> = {
      ...DEFAULT_SETTINGS,
      allowedConferenceIbans: [...DEFAULT_SETTINGS.allowedConferenceIbans],
      sourceIbanByAccountId: {},
      locationOrderByAccount: {},
      localProofRetentionDays: 30
    };
    for (const row of rows) {
      const key = asString(row.key);
      if (key in DEFAULT_SETTINGS || key === 'localProofRetentionDays') {
        try {
          merged[key] = JSON.parse(asString(row.value_json));
        } catch {
          // Keep default if setting row is malformed
        }
      }
    }
    const rawRetention = merged.localProofRetentionDays;
    merged.localProofRetentionDays =
      typeof rawRetention === 'number' && allowedRetention.has(rawRetention) ? rawRetention : 30;
    if (merged.invoicesGroupBy !== 'churches' && merged.invoicesGroupBy !== 'months') {
      merged.invoicesGroupBy = 'churches';
    }
    if (
      !merged.locationOrderByAccount ||
      typeof merged.locationOrderByAccount !== 'object' ||
      Array.isArray(merged.locationOrderByAccount)
    ) {
      merged.locationOrderByAccount = {};
    }
    return merged as unknown as AppSettings;
  }

  updateSettings(patch: UpdateSettingsInput): AppSettings {
    const allowedRetention = new Set([0, 7, 30, 90]);
    const now = new Date().toISOString();
    this.inTransaction((db) => {
      const stmt = db.prepare(
        `INSERT INTO app_settings (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
      );
      for (const [key, value] of Object.entries(patch)) {
        if (value === undefined) continue;
        if (!(key in DEFAULT_SETTINGS) && key !== 'localProofRetentionDays') continue;
        // Never allow storing secrets through app_settings
        if (key === 'hasStoredGeorgeUserId') continue;
        if (key === 'localProofRetentionDays') {
          if (typeof value !== 'number' || !allowedRetention.has(value)) {
            throw new Error(
              'Perioada de păstrare a dovezilor locale trebuie să fie 0, 7, 30 sau 90 de zile.'
            );
          }
        }
        if (key === 'invoicesGroupBy' && value !== 'churches' && value !== 'months') {
          throw new Error('Modul de grupare al facturilor trebuie să fie „churches” sau „months”.');
        }
        stmt.run(key, JSON.stringify(value), now);
      }
    });
    return this.getSettings();
  }

  // -------------------------------------------------------------------------
  // Backup export & non-destructive merge
  // -------------------------------------------------------------------------

  exportBackupPayload(options: { formatVersion?: 1 | 2; mode?: BackupMode } = {}): BackupPayload {
    const formatVersion = options.formatVersion ?? 2;
    const mode: BackupMode = options.mode ?? 'full';
    const fullSettings = this.getSettings();
    const settings: Partial<AppSettings> = {
      ...sanitizeBackupSettings(fullSettings),
      localProofRetentionDays: fullSettings.localProofRetentionDays
    };
    const locations = this.listLocations();
    const rawTransfers = this.listTransfers();
    const transfers = rawTransfers.map((t) => sanitizeBackupTransferForExport(t));

    if (formatVersion === 1) {
      return {
        formatVersion: 1,
        exportedAt: new Date().toISOString(),
        settings,
        locations,
        transfers
      };
    }

    return {
      formatVersion: 2,
      schemaVersion: LATEST_SCHEMA_VERSION,
      sourcePlatform: detectSourcePlatform(),
      mode,
      exportedAt: new Date().toISOString(),
      settings,
      portalAccounts: this.listPortalAccounts().map((a) => ({
        id: a.id,
        label: a.label,
        kind: a.kind
      })),
      locations,
      transfers,
      documents: [],
      cashierRequests: this.listCashierRequests(),
      cashierSettlements: this.listCashierSettlements(),
      importedStatementEntries: this.listImportedStatementEntries(),
      hiddenInvoices: this.listHiddenInvoices(),
      advanceSources: this.listAdvanceSources({ includeArchived: true }),
      advanceAllocations: this.listAdvanceAllocations({ includeReversed: true }),
      advanceReconciliations: this.listAdvanceReconciliations({ includeReversed: true })
    };
  }

  private hasVerifiedLocalFile(filePath: string | null, expectedSha256: string | null): boolean {
    if (!filePath || !existsSync(filePath)) return false;
    if (!expectedSha256) return true;
    try {
      const actual = computeSha256Hex(readFileSync(filePath));
      return actual.toLowerCase() === expectedSha256.toLowerCase();
    } catch {
      return false;
    }
  }

  private classifyIncomingTransfer(
    db: DatabaseSync,
    inc: PaymentTransfer
  ):
    | { action: 'insert'; conflicts: BackupRestoreConflict[] }
    | { action: 'update'; existing: PaymentTransfer; conflicts: BackupRestoreConflict[] }
    | { action: 'keep_local'; existing?: PaymentTransfer; conflicts: BackupRestoreConflict[] } {
    const existingByIdRow = db
      .prepare('SELECT * FROM payment_transfers WHERE id = ?')
      .get(inc.id) as SqlRow | undefined;
    const existingActiveRow = db
      .prepare(
        `SELECT * FROM payment_transfers
         WHERE portal_account_id = ? AND consumption_id = ? AND invoice_id = ?
           AND status NOT IN (${NON_LOCKING_SQL_LIST})
         LIMIT 1`
      )
      .get(inc.portalAccountId, inc.consumptionId, inc.invoiceId) as SqlRow | undefined;
    const existingByOrderRow = inc.bankOrderId
      ? (db
          .prepare('SELECT * FROM payment_transfers WHERE bank_order_id = ? LIMIT 1')
          .get(inc.bankOrderId) as SqlRow | undefined)
      : undefined;

    const existing = existingByIdRow
      ? this.mapTransfer(existingByIdRow)
      : existingActiveRow
        ? this.mapTransfer(existingActiveRow)
        : null;
    const orderOwner = existingByOrderRow ? this.mapTransfer(existingByOrderRow) : null;

    if (!existing) {
      if (orderOwner) {
        return {
          action: 'keep_local',
          existing: orderOwner,
          conflicts: [
            {
              transferId: inc.id,
              invoiceNumber: inc.invoiceNumber,
              locationName: inc.locationName,
              reason: 'bank_order_mismatch',
              localStatus: orderOwner.status,
              incomingStatus: inc.status,
              detailRo: `Ordinul bancar ${inc.bankOrderId} este deja asociat transferului local ${orderOwner.invoiceNumber}.`
            }
          ]
        };
      }
      return { action: 'insert', conflicts: [] };
    }

    const conflicts: BackupRestoreConflict[] = [];

    // Bank order mismatch (different non-null IDs or incoming order owned by a third row)
    if (
      (existing.bankOrderId && inc.bankOrderId && existing.bankOrderId !== inc.bankOrderId) ||
      (orderOwner && orderOwner.id !== existing.id)
    ) {
      conflicts.push({
        transferId: inc.id,
        invoiceNumber: inc.invoiceNumber,
        locationName: inc.locationName,
        reason: 'bank_order_mismatch',
        localStatus: existing.status,
        incomingStatus: inc.status,
        detailRo: `Ordin bancar diferit între baza locală (${existing.bankOrderId ?? '-'}) și backup (${inc.bankOrderId ?? '-'}).`
      });
    }

    // Exact amount mismatch -> never silently overwrite monetary amounts
    if (existing.amountBani !== inc.amountBani) {
      conflicts.push({
        transferId: inc.id,
        invoiceNumber: inc.invoiceNumber,
        locationName: inc.locationName,
        reason: 'amount_mismatch',
        localStatus: existing.status,
        incomingStatus: inc.status,
        detailRo: `Sumă diferită între baza locală (${existing.amountBani} bani) și backup (${inc.amountBani} bani).`
      });
    }

    // If bank_order_mismatch or amount_mismatch occurred, always keep local untouched
    if (conflicts.length > 0) {
      return { action: 'keep_local', existing, conflicts };
    }

    const localRank = STATUS_PROTECTION_RANK[existing.status];
    const incomingRank = STATUS_PROTECTION_RANK[inc.status];
    const isProtected =
      existing.status === 'COMPLETED' ||
      existing.status === 'UNKNOWN_PENDING_RECONCILE' ||
      incomingRank <= localRank;

    const isDifferentTransferForSameInvoice = existing.id !== inc.id;

    if (isProtected) {
      if (isDifferentTransferForSameInvoice) {
        conflicts.push({
          transferId: inc.id,
          invoiceNumber: inc.invoiceNumber,
          locationName: inc.locationName,
          reason: 'unique_invoice_conflict',
          localStatus: existing.status,
          incomingStatus: inc.status,
          detailRo: `Factura are deja un transfer activ local (${existing.id}, stare ${existing.status}).`
        });
      } else if (existing.status !== inc.status) {
        conflicts.push({
          transferId: inc.id,
          invoiceNumber: inc.invoiceNumber,
          locationName: inc.locationName,
          reason: 'local_higher_or_protected',
          localStatus: existing.status,
          incomingStatus: inc.status,
          detailRo: `Înregistrarea locală (${existing.status}) este protejată sau mai avansată decât cea din backup (${inc.status}).`
        });
      }
      return { action: 'keep_local', existing, conflicts };
    }

    if (isDifferentTransferForSameInvoice) {
      conflicts.push({
        transferId: inc.id,
        invoiceNumber: inc.invoiceNumber,
        locationName: inc.locationName,
        reason: 'unique_invoice_conflict',
        localStatus: existing.status,
        incomingStatus: inc.status,
        detailRo: `Transfer local (${existing.id}, ${existing.status}) actualizat la starea mai avansată din backup (${inc.status}).`
      });
    }

    return { action: 'update', existing, conflicts };
  }

  private loadAllCashierSettlements(db: DatabaseSync): CashierSettlement[] {
    const rows = db
      .prepare('SELECT * FROM cashier_settlements ORDER BY settled_at DESC, created_at DESC, id ASC')
      .all() as SqlRow[];
    if (rows.length === 0) return [];

    const allocRows = db
      .prepare('SELECT * FROM cashier_settlement_allocations ORDER BY id ASC')
      .all() as SqlRow[];
    const allocsBySettlement = new Map<string, CashierSettlementAllocation[]>();
    for (const ar of allocRows) {
      const alloc = mapCashierSettlementAllocationRow(ar);
      const bucket = allocsBySettlement.get(alloc.settlementId);
      if (bucket) {
        bucket.push(alloc);
      } else {
        allocsBySettlement.set(alloc.settlementId, [alloc]);
      }
    }

    return rows.map((r) => mapCashierSettlementRow(r, allocsBySettlement.get(asString(r.id)) ?? []));
  }

  /**
   * Pure divergent-history conflict detector shared by `previewBackupMerge` and
   * `mergeBackupPayload`. Detects orphan/duplicate reversals, divergent settlement
   * forks on the same invoice (different UUIDs across machines), negative projected
   * net balances, and projected over-allocations above invoice amount.
   */
  private detectCashierSettlementConflicts(
    db: DatabaseSync,
    payload: BackupPayload
  ): BackupRestoreConflict[] {
    if (payload.formatVersion !== 2) return [];
    const incomingSettlements = Array.isArray(payload.cashierSettlements)
      ? payload.cashierSettlements
      : [];
    if (incomingSettlements.length === 0) return [];

    const localSettlements = this.loadAllCashierSettlements(db);
    const localIds = new Set<string>(localSettlements.map((s) => s.id));
    const incomingIds = new Set<string>(incomingSettlements.map((s) => s.id));

    const localReversalsByTarget = new Map<string, string[]>();
    const localInvIds = new Map<string, Set<string>>();
    const localNetByInv = new Map<string, bigint>();
    const invoiceNumberByRecordId = new Map<string, string>();
    const locationNameByRecordId = new Map<string, string>();

    for (const s of localSettlements) {
      if (s.kind === 'reversal' && s.reversesSettlementId) {
        const list = localReversalsByTarget.get(s.reversesSettlementId) ?? [];
        list.push(s.id);
        localReversalsByTarget.set(s.reversesSettlementId, list);
      }
      for (const a of s.allocations ?? []) {
        const invSet = localInvIds.get(a.invoiceRecordId) ?? new Set<string>();
        invSet.add(s.id);
        localInvIds.set(a.invoiceRecordId, invSet);
        localNetByInv.set(
          a.invoiceRecordId,
          (localNetByInv.get(a.invoiceRecordId) ?? 0n) + BigInt(a.amountBani)
        );
        if (a.invoiceNumber && !invoiceNumberByRecordId.has(a.invoiceRecordId)) {
          invoiceNumberByRecordId.set(a.invoiceRecordId, a.invoiceNumber);
        }
        if (s.locationName && !locationNameByRecordId.has(a.invoiceRecordId)) {
          locationNameByRecordId.set(a.invoiceRecordId, s.locationName);
        }
      }
    }

    const incomingReversalsByTarget = new Map<string, string[]>();
    const incomingInvIds = new Map<string, Set<string>>();
    for (const inc of incomingSettlements) {
      if (inc.kind === 'reversal' && inc.reversesSettlementId) {
        const list = incomingReversalsByTarget.get(inc.reversesSettlementId) ?? [];
        if (!list.includes(inc.id)) list.push(inc.id);
        incomingReversalsByTarget.set(inc.reversesSettlementId, list);
      }
      for (const a of inc.allocations ?? []) {
        const invSet = incomingInvIds.get(a.invoiceRecordId) ?? new Set<string>();
        invSet.add(inc.id);
        incomingInvIds.set(a.invoiceRecordId, invSet);
        if (a.invoiceNumber && !invoiceNumberByRecordId.has(a.invoiceRecordId)) {
          invoiceNumberByRecordId.set(a.invoiceRecordId, a.invoiceNumber);
        }
        if (inc.locationName && !locationNameByRecordId.has(a.invoiceRecordId)) {
          locationNameByRecordId.set(a.invoiceRecordId, inc.locationName);
        }
      }
    }

    // Lookup invoice amount ceilings: invoices_cache > local transfers > incoming transfers
    const invoiceAmountByRecordId = new Map<string, bigint>();
    const transferStatusByRecordId = new Map<string, TransferStatus>();
    for (const t of payload.transfers) {
      const recId = `${t.portalAccountId}:${t.consumptionId}:${t.invoiceId}`;
      const amt = BigInt(t.amountBani);
      if (amt > 0n && !invoiceAmountByRecordId.has(recId)) {
        invoiceAmountByRecordId.set(recId, amt);
      }
      if (!transferStatusByRecordId.has(recId)) {
        transferStatusByRecordId.set(recId, t.status);
      }
    }

    const localTransferRows = db
      .prepare('SELECT portal_account_id, consumption_id, invoice_id, amount_bani, status FROM payment_transfers')
      .all() as SqlRow[];
    for (const row of localTransferRows) {
      const recId = `${asString(row.portal_account_id)}:${asString(row.consumption_id)}:${asString(row.invoice_id)}`;
      const status = asString(row.status) as TransferStatus;
      const amt =
        typeof row.amount_bani === 'bigint'
          ? row.amount_bani
          : BigInt(asString(row.amount_bani, '0'));
      if (amt > 0n && !(NON_LOCKING_STATUSES as readonly string[]).includes(status)) {
        invoiceAmountByRecordId.set(recId, amt);
      } else if (amt > 0n && !invoiceAmountByRecordId.has(recId)) {
        invoiceAmountByRecordId.set(recId, amt);
      }
      transferStatusByRecordId.set(recId, status);
    }

    const cacheRows = db.prepare('SELECT id, suma_bani FROM invoices_cache').all() as SqlRow[];
    for (const row of cacheRows) {
      const recId = asString(row.id);
      const amt =
        typeof row.suma_bani === 'bigint'
          ? row.suma_bani
          : BigInt(asString(row.suma_bani, '0'));
      if (amt > 0n) {
        invoiceAmountByRecordId.set(recId, amt);
      }
    }

    const conflicts: BackupRestoreConflict[] = [];
    const touchedInvoiceIds = new Set<string>();
    const newIncomingNetByInv = new Map<string, bigint>();

    for (const inc of incomingSettlements) {
      if (localIds.has(inc.id)) continue; // Already exists locally (idempotent skip)

      const firstAlloc = inc.allocations?.[0];
      const fallbackInvNum =
        inc.allocations
          ?.map((a) => a.invoiceNumber)
          .filter(Boolean)
          .join(', ') ||
        inc.reference ||
        '-';
      const fallbackStatus: TransferStatus =
        (firstAlloc ? transferStatusByRecordId.get(firstAlloc.invoiceRecordId) : undefined) ??
        'COMPLETED';

      if (inc.kind === 'reversal') {
        const targetId = inc.reversesSettlementId;
        if (!targetId || (!localIds.has(targetId) && !incomingIds.has(targetId))) {
          conflicts.push({
            transferId: inc.id,
            invoiceNumber: fallbackInvNum,
            locationName: inc.locationName || '-',
            reason: 'cashier_settlement_divergent',
            localStatus: fallbackStatus,
            incomingStatus: fallbackStatus,
            detailRo: `Stornarea orfană (${inc.id}) face referire la o decontare inexistentă (${targetId ?? 'lipsă'}).`
          });
        } else {
          const localRevs = localReversalsByTarget.get(targetId) ?? [];
          if (localRevs.some((revId) => revId !== inc.id)) {
            conflicts.push({
              transferId: inc.id,
              invoiceNumber: fallbackInvNum,
              locationName: inc.locationName || '-',
              reason: 'cashier_settlement_divergent',
              localStatus: fallbackStatus,
              incomingStatus: fallbackStatus,
              detailRo: `Decontarea ${targetId} este deja stornată local printr-un alt identificator (${localRevs.join(', ')}).`
            });
          } else {
            const incRevs = incomingReversalsByTarget.get(targetId) ?? [];
            if (incRevs.length > 1 && incRevs[0] !== inc.id) {
              conflicts.push({
                transferId: inc.id,
                invoiceNumber: fallbackInvNum,
                locationName: inc.locationName || '-',
                reason: 'cashier_settlement_divergent',
                localStatus: fallbackStatus,
                incomingStatus: fallbackStatus,
                detailRo: `Backup-ul conține stornări duplicate pentru decontarea ${targetId} (${incRevs.join(', ')}).`
              });
            }
          }
        }
      }

      for (const a of inc.allocations ?? []) {
        touchedInvoiceIds.add(a.invoiceRecordId);
        newIncomingNetByInv.set(
          a.invoiceRecordId,
          (newIncomingNetByInv.get(a.invoiceRecordId) ?? 0n) + BigInt(a.amountBani)
        );
      }
    }

    for (const invoiceRecordId of touchedInvoiceIds) {
      const invNum = invoiceNumberByRecordId.get(invoiceRecordId) ?? invoiceRecordId;
      const locName = locationNameByRecordId.get(invoiceRecordId) ?? '-';
      const status: TransferStatus = transferStatusByRecordId.get(invoiceRecordId) ?? 'COMPLETED';

      const localSet = localInvIds.get(invoiceRecordId);
      const incSet = incomingInvIds.get(invoiceRecordId);
      if (localSet && localSet.size > 0) {
        const missingFromIncoming = [...localSet].filter((id) => !incSet?.has(id));
        if (missingFromIncoming.length > 0) {
          conflicts.push({
            transferId: invoiceRecordId,
            invoiceNumber: invNum,
            locationName: locName,
            reason: 'cashier_settlement_divergent',
            localStatus: status,
            incomingStatus: status,
            detailRo: `Istoric divergent pentru factura ${invNum}: baza locală are decontări (${missingFromIncoming.join(', ')}) absente din backup. Restaurarea a fost oprită pentru a preveni dublarea încasărilor.`
          });
        }
      }

      const localNet = localNetByInv.get(invoiceRecordId) ?? 0n;
      const addedNet = newIncomingNetByInv.get(invoiceRecordId) ?? 0n;
      const projectedNet = localNet + addedNet;
      const invoiceAmount = invoiceAmountByRecordId.get(invoiceRecordId) ?? 0n;

      if (projectedNet < 0n) {
        conflicts.push({
          transferId: invoiceRecordId,
          invoiceNumber: invNum,
          locationName: locName,
          reason: 'cashier_settlement_divergent',
          localStatus: status,
          incomingStatus: status,
          detailRo: `Soldul decontărilor pentru factura ${invNum} ar deveni negativ (${projectedNet.toString()} bani) după restaurare.`
        });
      } else if (invoiceAmount > 0n && projectedNet > invoiceAmount) {
        conflicts.push({
          transferId: invoiceRecordId,
          invoiceNumber: invNum,
          locationName: locName,
          reason: 'cashier_settlement_divergent',
          localStatus: status,
          incomingStatus: status,
          detailRo: `Soldul proiectat pentru factura ${invNum} (${projectedNet.toString()} bani) depășește valoarea facturii (${invoiceAmount.toString()} bani).`
        });
      }
    }

    return conflicts;
  }

  /**
   * Read-only preview of what merging `payload` into the current database would do.
   * Matches `mergeBackupPayload` classification logic exactly.
   */
  previewBackupMerge(payload: BackupPayload): BackupMergePreviewStats {
    const db = this.requireDb();
    let transfersToInsert = 0;
    let transfersToUpdate = 0;
    let transfersProtectedLocal = 0;
    const conflicts: BackupRestoreConflict[] = [];

    for (const inc of payload.transfers) {
      const decision = this.classifyIncomingTransfer(db, inc);
      if (decision.conflicts.length > 0) conflicts.push(...decision.conflicts);

      if (decision.action === 'insert') {
        transfersToInsert++;
      } else if (decision.action === 'update') {
        transfersToUpdate++;
      } else {
        transfersProtectedLocal++;
      }
    }

    const settlementConflicts = this.detectCashierSettlementConflicts(db, payload);
    if (settlementConflicts.length > 0) {
      conflicts.push(...settlementConflicts);
    }

    const countsRow = db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM payment_transfers) AS transfer_count,
           (SELECT COUNT(*) FROM church_locations) AS location_count,
           (SELECT MAX(updated_at) FROM payment_transfers) AS max_updated_at`
      )
      .get() as SqlRow | undefined;

    const transferCount = asNumber(countsRow?.transfer_count, 0);
    const locationCount = asNumber(countsRow?.location_count, 0);
    const maxUpdatedAt = asNullableString(countsRow?.max_updated_at);

    const localMaxMs = maxUpdatedAt ? Date.parse(maxUpdatedAt) : NaN;
    const exportedMs = payload.exportedAt ? Date.parse(payload.exportedAt) : NaN;
    const isOlderThanLocalHistory =
      Number.isFinite(localMaxMs) && Number.isFinite(exportedMs) && exportedMs < localMaxMs;
    const isFreshDevice = transferCount === 0 && locationCount === 0;

    return {
      transfersToInsert,
      transfersToUpdate,
      transfersProtectedLocal,
      conflicts,
      isOlderThanLocalHistory,
      isFreshDevice
    };
  }

  /**
   * Non-destructive backup merge:
   * - Never deletes existing rows.
   * - Never overwrites a local transfer whose `STATUS_PROTECTION_RANK` is greater than
   *   or equal to the incoming row (specifically protects `COMPLETED` and `UNKNOWN_PENDING_RECONCILE`).
   * - Records explicit conflicts (`local_higher_or_protected`, `bank_order_mismatch`,
   *   `amount_mismatch`, `unique_invoice_conflict`).
   * - Maps restored local `archivedPdfPath` from `restoredPathByTransferId`; stores `null`
   *   when no restored document or verified local file exists on disk (clean `D05` recovery).
   * - Preserves existing portal accounts by inserting placeholder records only when needed for FK integrity.
   */
  mergeBackupData(
    payload: BackupPayload
  ): Omit<BackupImportSummary, 'imported' | 'safetySnapshotPath'> {
    return this.mergeBackupPayload(payload);
  }

  mergeBackupPayload(
    payload: BackupPayload,
    options?: {
      restoredPathByTransferId?: ReadonlyMap<string, string>;
      markPostRestoreSyncRequired?: boolean;
      postRestoreSyncReasonRo?: string | null;
    }
  ): Omit<BackupImportSummary, 'imported' | 'safetySnapshotPath'> {
    let locationsMerged = 0;
    let transfersInserted = 0;
    let transfersUpdated = 0;
    let transfersProtectedKept = 0;
    const warnings: string[] = [];
    const conflicts: BackupRestoreConflict[] = [];
    const restoredMap = options?.restoredPathByTransferId;

    this.inTransaction((db) => {
      // Abort BEFORE mutating anything if incoming cashier settlements diverge from local history
      const settlementConflicts = this.detectCashierSettlementConflicts(db, payload);
      if (settlementConflicts.length > 0) {
        const affectedInvoices = [
          ...new Set(settlementConflicts.map((c) => c.invoiceNumber || c.transferId))
        ].join(', ');
        throw new Error(
          `Restaurarea a fost oprită: există conflicte divergente în decontările cu casierul pentru facturile: ${affectedInvoices}. Reconciliați manual înainte de import.`
        );
      }

      const now = new Date().toISOString();

      // Merge safe settings without overwriting existing source IBAN if already configured locally
      const currentSettings = this.getSettings();
      const incomingSettings = sanitizeBackupSettings(payload.settings ?? {});
      const settingsToApply: UpdateSettingsInput = {};
      if (incomingSettings.proofTemplateTu) settingsToApply.proofTemplateTu = incomingSettings.proofTemplateTu;
      if (incomingSettings.proofTemplatePolite) settingsToApply.proofTemplatePolite = incomingSettings.proofTemplatePolite;
      if (incomingSettings.reimbursementTemplateTu) {
        settingsToApply.reimbursementTemplateTu = incomingSettings.reimbursementTemplateTu;
      }
      if (incomingSettings.reimbursementTemplatePolite) {
        settingsToApply.reimbursementTemplatePolite = incomingSettings.reimbursementTemplatePolite;
      }
      if (incomingSettings.advanceRequestTemplateTu) {
        settingsToApply.advanceRequestTemplateTu = incomingSettings.advanceRequestTemplateTu;
      }
      if (incomingSettings.advanceRequestTemplatePolite) {
        settingsToApply.advanceRequestTemplatePolite = incomingSettings.advanceRequestTemplatePolite;
      }
      if (!currentSettings.defaultSourceIban && incomingSettings.defaultSourceIban) {
        settingsToApply.defaultSourceIban = incomingSettings.defaultSourceIban;
        settingsToApply.defaultSourceLabel = incomingSettings.defaultSourceLabel ?? '';
      }
      if (incomingSettings.amountWarningBani) settingsToApply.amountWarningBani = incomingSettings.amountWarningBani;
      if (incomingSettings.amountHardBlockBani) settingsToApply.amountHardBlockBani = incomingSettings.amountHardBlockBani;
      if (incomingSettings.allowedConferenceIbans && incomingSettings.allowedConferenceIbans.length > 0) {
        settingsToApply.allowedConferenceIbans = incomingSettings.allowedConferenceIbans;
      }
      const rawIncomingRetention = (payload.settings as Record<string, unknown> | undefined)
        ?.localProofRetentionDays;
      if (
        typeof rawIncomingRetention === 'number' &&
        (rawIncomingRetention === 0 ||
          rawIncomingRetention === 7 ||
          rawIncomingRetention === 30 ||
          rawIncomingRetention === 90)
      ) {
        settingsToApply.localProofRetentionDays = rawIncomingRetention;
      }
      if (
        incomingSettings.invoicesGroupBy === 'churches' ||
        incomingSettings.invoicesGroupBy === 'months'
      ) {
        settingsToApply.invoicesGroupBy = incomingSettings.invoicesGroupBy;
      }
      if (
        incomingSettings.locationOrderByAccount &&
        typeof incomingSettings.locationOrderByAccount === 'object' &&
        !Array.isArray(incomingSettings.locationOrderByAccount)
      ) {
        const sanitizedOrder: Record<string, string[]> = {};
        for (const [acctId, ids] of Object.entries(incomingSettings.locationOrderByAccount)) {
          const cleanAcctId = acctId.trim();
          if (!cleanAcctId || !Array.isArray(ids)) continue;
          sanitizedOrder[cleanAcctId] = ids
            .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
            .map((id) => id.trim())
            .slice(0, 200);
        }
        if (Object.keys(sanitizedOrder).length > 0) {
          settingsToApply.locationOrderByAccount = {
            ...(currentSettings.locationOrderByAccount ?? {}),
            ...sanitizedOrder
          };
        }
      }

      if (options?.markPostRestoreSyncRequired) {
        settingsToApply.postRestoreSyncRequired = true;
        settingsToApply.postRestoreSyncReasonRo =
          options.postRestoreSyncReasonRo ??
          'Datele au fost restaurate dintr-un backup. Sincronizați portalul și verificați eventualele dovezi lipsă înainte de a iniția plăți noi.';
        settingsToApply.lastRestoredBackupAt = now;
      }

      const settingStmt = db.prepare(
        `INSERT INTO app_settings (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
      );
      for (const [k, v] of Object.entries(settingsToApply)) {
        if (v !== undefined) settingStmt.run(k, JSON.stringify(v), now);
      }

      // Ensure FK parent portal account rows exist for imported locations
      const backupAccountMeta = new Map(
        (payload.formatVersion === 2 ? payload.portalAccounts ?? [] : []).map((a) => [a.id, a])
      );
      const ensureAccountStmt = db.prepare(
        `INSERT OR IGNORE INTO portal_accounts (id, label, email, kind, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      );

      const upsertLocStmt = db.prepare(
        `INSERT INTO church_locations (
           portal_account_id, consumption_id, name, iban, pay_enabled, pay_op_enabled,
           rule, cashier_name, cashier_phone_e164, formality, send_reimbursement_template,
           dashboard_balance_bani, computed_balance_bani, balance_reconciled, last_sync_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(portal_account_id, consumption_id) DO UPDATE SET
           rule = excluded.rule,
           cashier_name = CASE WHEN excluded.cashier_name != '' THEN excluded.cashier_name ELSE church_locations.cashier_name END,
           cashier_phone_e164 = CASE WHEN excluded.cashier_phone_e164 != '' THEN excluded.cashier_phone_e164 ELSE church_locations.cashier_phone_e164 END,
           formality = excluded.formality,
           send_reimbursement_template = excluded.send_reimbursement_template,
           updated_at = excluded.updated_at`
      );

      let normalizedTrackAdvanceCount = 0;
      for (const loc of payload.locations) {
        const meta = backupAccountMeta.get(loc.portalAccountId);
        const normalizedRule = loc.rule === 'TRACK_ADVANCE' ? 'BANK_TRANSFER' : loc.rule;
        if (loc.rule === 'TRACK_ADVANCE') normalizedTrackAdvanceCount++;
        ensureAccountStmt.run(
          loc.portalAccountId,
          meta?.label?.trim() || `Cont importat (${loc.portalAccountId})`,
          'importat@local.invalid',
          meta?.kind === 'personal' || loc.rule === 'PERSONAL_NO_CASHIER' ? 'personal' : 'biserici',
          now,
          now
        );
        upsertLocStmt.run(
          loc.portalAccountId,
          loc.consumptionId,
          loc.name,
          loc.iban,
          loc.payEnabled ? 1 : 0,
          loc.payOpEnabled ? 1 : 0,
          normalizedRule,
          loc.cashierName,
          loc.cashierPhoneE164,
          loc.formality,
          loc.sendReimbursementTemplate ? 1 : 0,
          BigInt(loc.dashboardBalanceBani),
          BigInt(loc.computedBalanceBani),
          loc.balanceReconciled ? 1 : 0,
          loc.lastSyncAt,
          now
        );
        locationsMerged++;
      }
      if (normalizedTrackAdvanceCount > 0) {
        warnings.push(
          `${normalizedTrackAdvanceCount} locații cu regula veche „TRACK_ADVANCE” au fost actualizate automat la „Plătesc și anunț casierul”.`
        );
      }

      // Non-destructive transfer merge
      const resolveArchivedPdfPath = (
        inc: PaymentTransfer,
        existing: PaymentTransfer | null
      ): string | null => {
        const restoredPath = restoredMap?.get(inc.id) ?? null;
        if (restoredPath && this.hasVerifiedLocalFile(restoredPath, inc.pdfSha256)) {
          return restoredPath;
        }
        if (
          existing?.archivedPdfPath &&
          this.hasVerifiedLocalFile(existing.archivedPdfPath, existing.pdfSha256)
        ) {
          return existing.archivedPdfPath;
        }
        if (
          inc.archivedPdfPath &&
          this.hasVerifiedLocalFile(inc.archivedPdfPath, inc.pdfSha256)
        ) {
          return inc.archivedPdfPath;
        }
        return null;
      };

      for (const inc of payload.transfers) {
        const decision = this.classifyIncomingTransfer(db, inc);
        if (decision.conflicts.length > 0) conflicts.push(...decision.conflicts);

        if (decision.action === 'insert') {
          const resolvedPdfPath = resolveArchivedPdfPath(inc, null);
          try {
            db.prepare(
              `INSERT INTO payment_transfers (
                 id, batch_id, portal_account_id, consumption_id, invoice_id, invoice_number,
                 location_name, provider_name, issue_date, amount_bani, currency,
                 source_iban, destination_iban, beneficiary_name, payment_reference, reference_compacted,
                 status, bank_order_id, bank_printed_reference, balance_before_bani, balance_after_bani, pre_submit_order_ids_json,
                 proof_source, proof_verification_method, staging_pdf_path, archived_pdf_path, pdf_sha256, pdf_size_bytes,
                 portal_blob_id, portal_verified_at, whatsapp_mode, whatsapp_ack_at, whatsapp_template_mode, skip_whatsapp,
                 bank_confirmed_at, bank_verified_at, bank_status_evidence,
                 submitted_at, push_expires_at, last_error_code, last_error_message_ro,
                 last_error_technical, created_at, updated_at
               ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
            ).run(
              inc.id,
              inc.batchId,
              inc.portalAccountId,
              inc.consumptionId,
              inc.invoiceId,
              inc.invoiceNumber,
              inc.locationName,
              inc.providerName,
              inc.issueDate,
              BigInt(inc.amountBani),
              inc.currency,
              inc.sourceIban,
              inc.destinationIban,
              inc.beneficiaryName,
              inc.paymentReference,
              inc.referenceCompacted ? 1 : 0,
              inc.status,
              inc.bankOrderId,
              inc.bankPrintedReference ?? null,
              inc.balanceBeforeBani !== null ? BigInt(inc.balanceBeforeBani) : null,
              inc.balanceAfterBani !== null ? BigInt(inc.balanceAfterBani) : null,
              JSON.stringify(inc.preSubmitOrderIds),
              inc.proofSource,
              inc.proofVerificationMethod ?? null,
              null, // never import foreign staging paths
              resolvedPdfPath,
              inc.pdfSha256,
              inc.pdfSizeBytes,
              inc.portalBlobId,
              inc.portalVerifiedAt,
              inc.whatsappMode,
              inc.whatsappAckAt,
              inc.whatsappTemplateMode ?? null,
              inc.skipWhatsApp || inc.whatsappMode === 'skipped_user' ? 1 : 0,
              inc.bankConfirmedAt ?? null,
              inc.bankVerifiedAt ?? null,
              inc.bankStatusEvidence ?? null,
              inc.submittedAt,
              inc.pushExpiresAt,
              inc.lastErrorCode,
              inc.lastErrorMessageRo,
              inc.lastErrorTechnical,
              inc.createdAt,
              inc.updatedAt
            );
            transfersInserted++;
          } catch (err) {
            warnings.push(
              `Transferul ${inc.invoiceNumber} nu a putut fi importat (conflict unic): ${err instanceof Error ? err.message : String(err)}`
            );
          }
          continue;
        }

        if (decision.action === 'keep_local') {
          transfersProtectedKept++;
          continue;
        }

        // Incoming is strictly further along and local isn't protected -> safe update
        const existing = decision.existing;
        const resolvedPdfPath = resolveArchivedPdfPath(inc, existing);
        try {
          db.prepare(
            `UPDATE payment_transfers SET
               status = ?,
               bank_order_id = COALESCE(?, bank_order_id),
               bank_printed_reference = COALESCE(?, bank_printed_reference),
               balance_after_bani = COALESCE(?, balance_after_bani),
               proof_source = COALESCE(?, proof_source),
               proof_verification_method = COALESCE(?, proof_verification_method),
               archived_pdf_path = ?,
               pdf_sha256 = COALESCE(?, pdf_sha256),
               pdf_size_bytes = COALESCE(?, pdf_size_bytes),
               portal_blob_id = COALESCE(?, portal_blob_id),
               portal_verified_at = COALESCE(?, portal_verified_at),
               whatsapp_mode = COALESCE(?, whatsapp_mode),
               whatsapp_ack_at = COALESCE(?, whatsapp_ack_at),
               whatsapp_template_mode = COALESCE(?, whatsapp_template_mode),
               skip_whatsapp = CASE WHEN ? = 1 THEN 1 ELSE skip_whatsapp END,
               bank_confirmed_at = COALESCE(?, bank_confirmed_at),
               bank_verified_at = COALESCE(?, bank_verified_at),
               bank_status_evidence = COALESCE(?, bank_status_evidence),
               updated_at = ?
             WHERE id = ?`
          ).run(
            inc.status,
            inc.bankOrderId,
            inc.bankPrintedReference ?? null,
            inc.balanceAfterBani !== null ? BigInt(inc.balanceAfterBani) : null,
            inc.proofSource,
            inc.proofVerificationMethod ?? null,
            resolvedPdfPath,
            inc.pdfSha256,
            inc.pdfSizeBytes,
            inc.portalBlobId,
            inc.portalVerifiedAt,
            inc.whatsappMode,
            inc.whatsappAckAt,
            inc.whatsappTemplateMode ?? null,
            inc.skipWhatsApp || inc.whatsappMode === 'skipped_user' ? 1 : 0,
            inc.bankConfirmedAt ?? null,
            inc.bankVerifiedAt ?? null,
            inc.bankStatusEvidence ?? null,
            now,
            existing.id
          );
          transfersUpdated++;
        } catch (err) {
          warnings.push(
            `Transferul ${inc.invoiceNumber} nu a putut fi actualizat: ${err instanceof Error ? err.message : String(err)}`
          );
          transfersProtectedKept++;
        }
      }

      // Phase 3 optional tables (100% backward-compatible with V1 and V2-v3 backups)
      if (payload.formatVersion === 2) {
        if (Array.isArray(payload.cashierRequests) && payload.cashierRequests.length > 0) {
          const upsertReqStmt = db.prepare(
            `INSERT INTO invoice_cashier_requests (
               id, portal_account_id, consumption_id, invoice_record_id, invoice_id, invoice_number,
               mode, status, requested_bani, message_text, requested_at, note, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               mode = excluded.mode,
               status = excluded.status,
               requested_bani = excluded.requested_bani,
               message_text = excluded.message_text,
               requested_at = excluded.requested_at,
               note = excluded.note,
               updated_at = excluded.updated_at
             WHERE excluded.updated_at >= invoice_cashier_requests.updated_at`
          );

          for (const req of payload.cashierRequests) {
            ensureAccountStmt.run(
              req.portalAccountId,
              `Cont importat (${req.portalAccountId})`,
              'importat@local.invalid',
              'biserici',
              now,
              now
            );
            upsertReqStmt.run(
              req.id,
              req.portalAccountId,
              req.consumptionId,
              req.invoiceRecordId,
              req.invoiceId,
              req.invoiceNumber,
              req.mode,
              req.status,
              BigInt(req.requestedBani),
              req.messageText,
              req.requestedAt,
              req.note ?? '',
              req.updatedAt
            );
          }
        }

        if (Array.isArray(payload.cashierSettlements) && payload.cashierSettlements.length > 0) {
          const insertSettlementStmt = db.prepare(
            `INSERT OR IGNORE INTO cashier_settlements (
               id, portal_account_id, consumption_id, location_name, kind,
               reverses_settlement_id, method, total_amount_bani, settled_at,
               reference, note, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          );
          const insertAllocStmt = db.prepare(
            `INSERT OR IGNORE INTO cashier_settlement_allocations (
               id, settlement_id, invoice_record_id, invoice_id, invoice_number, amount_bani
             ) VALUES (?, ?, ?, ?, ?, ?)`
          );

          for (const s of payload.cashierSettlements) {
            ensureAccountStmt.run(
              s.portalAccountId,
              `Cont importat (${s.portalAccountId})`,
              'importat@local.invalid',
              'biserici',
              now,
              now
            );
            insertSettlementStmt.run(
              s.id,
              s.portalAccountId,
              s.consumptionId,
              s.locationName,
              s.kind,
              s.reversesSettlementId ?? null,
              s.method,
              BigInt(s.totalAmountBani),
              s.settledAt,
              s.reference ?? '',
              s.note ?? '',
              s.createdAt
            );
            if (Array.isArray(s.allocations)) {
              for (const alloc of s.allocations) {
                insertAllocStmt.run(
                  alloc.id,
                  s.id,
                  alloc.invoiceRecordId,
                  alloc.invoiceId,
                  alloc.invoiceNumber,
                  BigInt(alloc.amountBani)
                );
              }
            }
          }
        }

        if (
          Array.isArray(payload.importedStatementEntries) &&
          payload.importedStatementEntries.length > 0
        ) {
          const insertEntryStmt = db.prepare(
            `INSERT OR IGNORE INTO imported_statement_entries (
               id, fingerprint, source_file_name, booking_date, amount_bani, currency,
               direction, counterparty_name, counterparty_iban, payment_reference,
               bank_order_id, matched_transfer_id, matched_invoice_record_id,
               match_confidence, imported_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          );

          for (const entry of payload.importedStatementEntries) {
            insertEntryStmt.run(
              entry.id,
              entry.fingerprint,
              entry.sourceFileName,
              entry.bookingDate,
              BigInt(entry.amountBani),
              entry.currency || 'RON',
              entry.direction,
              entry.counterpartyName ?? '',
              entry.counterpartyIban ?? '',
              entry.paymentReference ?? '',
              entry.bankOrderId ?? null,
              entry.matchedTransferId ?? null,
              entry.matchedInvoiceRecordId ?? null,
              entry.matchConfidence,
              entry.importedAt
            );
          }
        }

        if (Array.isArray(payload.hiddenInvoices) && payload.hiddenInvoices.length > 0) {
          const insertHiddenStmt = db.prepare(
            `INSERT OR IGNORE INTO hidden_invoices (
               portal_account_id, consumption_id, invoice_id, reason, hidden_at
             ) VALUES (?, ?, ?, ?, ?)`
          );
          for (const h of payload.hiddenInvoices) {
            if (!h?.portalAccountId || !h?.consumptionId || !h?.invoiceId) continue;
            insertHiddenStmt.run(
              h.portalAccountId,
              h.consumptionId,
              h.invoiceId,
              (h.reason ?? '').trim().slice(0, 120),
              h.hiddenAt || now
            );
          }
        }

        if (Array.isArray(payload.advanceSources) && payload.advanceSources.length > 0) {
          const insertAdvSourceStmt = db.prepare(
            `INSERT OR IGNORE INTO advance_sources (
               id, portal_account_id, consumption_id, location_name, provider_name, provider_cif,
               source_kind, source_invoice_record_id, source_invoice_number, source_transfer_id,
               initial_amount_bani, note, status, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          );
          for (const s of payload.advanceSources) {
            if (!s?.id || !s.portalAccountId || !s.consumptionId) continue;
            const meta = backupAccountMeta.get(s.portalAccountId);
            ensureAccountStmt.run(
              s.portalAccountId,
              meta?.label ?? `Cont importat (${s.portalAccountId})`,
              'importat@local.invalid',
              meta?.kind ?? 'biserici',
              now,
              now
            );
            const initBani = BigInt(s.initialAmountBani || '0');
            if (initBani <= 0n) continue;
            insertAdvSourceStmt.run(
              s.id,
              s.portalAccountId,
              s.consumptionId,
              s.locationName || s.consumptionId,
              s.providerName ?? '',
              s.providerCif?.trim().slice(0, 40) || null,
              s.sourceKind === 'invoice_paid' ? 'invoice_paid' : 'manual_credit',
              s.sourceInvoiceRecordId ?? null,
              s.sourceInvoiceNumber ?? '',
              s.sourceTransferId ?? null,
              initBani,
              (s.note ?? '').trim().slice(0, 240),
              s.status === 'archived' ? 'archived' : 'active',
              s.createdAt || now,
              s.updatedAt || now
            );
          }
        }

        if (
          Array.isArray(payload.advanceReconciliations) &&
          payload.advanceReconciliations.length > 0
        ) {
          const insertAdvReconStmt = db.prepare(
            `INSERT OR IGNORE INTO advance_reconciliations (
               id, advance_source_id, kind, cutoff_mode, effective_date,
               confirmed_balance_bani, delta_bani, linked_invoice_record_id,
               document_rel_path, document_file_name, document_sha256, document_size_bytes,
               note, status, created_at, reversed_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          );
          for (const r of payload.advanceReconciliations) {
            if (!r?.id || !r.advanceSourceId || !r.effectiveDate) continue;
            const srcExists = db
              .prepare('SELECT 1 FROM advance_sources WHERE id = ?')
              .get(r.advanceSourceId);
            if (!srcExists) {
              warnings.push(
                `Reperul/ajustarea din avans ${r.id} a fost omisă (sursa ${r.advanceSourceId} lipsește).`
              );
              continue;
            }
            const kind = r.kind === 'adjustment' ? 'adjustment' : 'checkpoint';
            const cutoffMode =
              kind === 'checkpoint'
                ? r.cutoffMode === 'as_of_now'
                  ? 'as_of_now'
                  : 'cutoff_date'
                : null;
            const confirmedVal =
              kind === 'checkpoint' && r.confirmedBalanceBani !== null
                ? BigInt(r.confirmedBalanceBani)
                : null;
            if (confirmedVal !== null && confirmedVal < 0n) continue;
            const deltaVal = BigInt(r.deltaBani || '0');
            if (kind === 'adjustment' && deltaVal === 0n) continue;
            const safeRel =
              r.documentRelPath && !r.documentRelPath.includes('..') && !r.documentRelPath.startsWith('/')
                ? r.documentRelPath
                : null;
            insertAdvReconStmt.run(
              r.id,
              r.advanceSourceId,
              kind,
              cutoffMode,
              r.effectiveDate,
              confirmedVal,
              deltaVal,
              r.linkedInvoiceRecordId ?? null,
              safeRel,
              (r.documentFileName ?? '').slice(0, 180),
              r.documentSha256 ?? null,
              r.documentSizeBytes ?? null,
              (r.note ?? '').trim().slice(0, 240),
              r.status === 'reversed' ? 'reversed' : 'active',
              r.createdAt || now,
              r.reversedAt ?? null
            );
          }
        }

        if (Array.isArray(payload.advanceAllocations) && payload.advanceAllocations.length > 0) {
          const insertAdvAllocStmt = db.prepare(
            `INSERT OR IGNORE INTO advance_allocations (
               id, advance_source_id, target_invoice_record_id, portal_account_id,
               consumption_id, target_invoice_id, target_invoice_number, target_provider_name,
               target_issue_date, allocated_bani, status, note, created_at, reversed_at,
               portal_blob_id, portal_verified_at, portal_proof_rel_path, portal_upload_state
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          );
          for (const a of payload.advanceAllocations) {
            if (!a?.id || !a.advanceSourceId || !a.targetInvoiceRecordId) continue;
            const allocBani = BigInt(a.allocatedBani || '0');
            if (allocBani <= 0n) continue;
            const srcExists = db
              .prepare('SELECT initial_amount_bani FROM advance_sources WHERE id = ?')
              .get(a.advanceSourceId) as SqlRow | undefined;
            if (!srcExists) {
              warnings.push(
                `Alocarea din avans ${a.id} a fost omisă (sursa ${a.advanceSourceId} lipsește).`
              );
              continue;
            }
            const alreadyById = db
              .prepare('SELECT 1 FROM advance_allocations WHERE id = ?')
              .get(a.id);
            if (alreadyById) continue;
            if (a.status === 'active') {
              const dupPair = db
                .prepare(
                  `SELECT 1 FROM advance_allocations
                   WHERE advance_source_id = ? AND target_invoice_record_id = ? AND status = 'active'
                   LIMIT 1`
                )
                .get(a.advanceSourceId, a.targetInvoiceRecordId);
              if (dupPair) {
                warnings.push(
                  `Alocarea activă din avans pentru factura ${a.targetInvoiceNumber} există deja — intrarea duplicat a fost ignorată.`
                );
                continue;
              }
              const activeRecons = this.loadActiveReconciliationsForSource(db, a.advanceSourceId);
              const activeAllocs = this.loadActiveAllocationsForSource(db, a.advanceSourceId);
              const candidateAlloc: AdvanceAllocation = {
                id: a.id,
                advanceSourceId: a.advanceSourceId,
                targetInvoiceRecordId: a.targetInvoiceRecordId,
                portalAccountId: a.portalAccountId,
                consumptionId: a.consumptionId,
                targetInvoiceId: a.targetInvoiceId,
                targetInvoiceNumber: a.targetInvoiceNumber,
                targetProviderName: a.targetProviderName ?? '',
                targetIssueDate: a.targetIssueDate ?? '',
                allocatedBani: allocBani.toString(10),
                status: 'active',
                note: (a.note ?? '').trim().slice(0, 240),
                createdAt: a.createdAt || now,
                reversedAt: null
              };
              const projected = computeAdvanceSourceBalance({
                initialAmountBani: asString(srcExists.initial_amount_bani, '0'),
                reconciliations: activeRecons,
                allocations: [...activeAllocs, candidateAlloc]
              });
              if (projected.rawRemainingBani < 0n) {
                warnings.push(
                  `Alocarea din avans pentru factura ${a.targetInvoiceNumber} a fost omisă la restaurare (ar depăși soldul sursei ${a.advanceSourceId}).`
                );
                continue;
              }
            }
            const safeProofRel =
              a.portalProofRelPath &&
              !a.portalProofRelPath.includes('..') &&
              !a.portalProofRelPath.startsWith('/')
                ? a.portalProofRelPath
                : null;
            const safeUploadState =
              a.portalUploadState === 'confirmed' || a.portalUploadState === 'pending_uncertain'
                ? a.portalUploadState
                : a.portalVerifiedAt || a.portalBlobId
                  ? 'confirmed'
                  : null;
            insertAdvAllocStmt.run(
              a.id,
              a.advanceSourceId,
              a.targetInvoiceRecordId,
              a.portalAccountId,
              a.consumptionId,
              a.targetInvoiceId,
              a.targetInvoiceNumber,
              a.targetProviderName ?? '',
              a.targetIssueDate ?? '',
              allocBani,
              a.status === 'reversed' ? 'reversed' : 'active',
              (a.note ?? '').trim().slice(0, 240),
              a.createdAt || now,
              a.reversedAt ?? null,
              a.portalBlobId ?? null,
              a.portalVerifiedAt ?? null,
              safeProofRel,
              safeUploadState
            );
          }
        }

        // Non-destructive post-merge audit: flag any contradictory advance records for review
        // (never destructively rewrite or delete pre-existing historical rows).
        if (
          (Array.isArray(payload.advanceAllocations) && payload.advanceAllocations.length > 0) ||
          (Array.isArray(payload.advanceReconciliations) &&
            payload.advanceReconciliations.length > 0)
        ) {
          const touchedInvIds = new Set<string>();
          const invNumFallback = new Map<string, string>();
          for (const a of payload.advanceAllocations ?? []) {
            if (a?.targetInvoiceRecordId) {
              touchedInvIds.add(a.targetInvoiceRecordId);
              if (a.targetInvoiceNumber) {
                invNumFallback.set(a.targetInvoiceRecordId, a.targetInvoiceNumber);
              }
            }
          }
          for (const r of payload.advanceReconciliations ?? []) {
            if (r?.linkedInvoiceRecordId) {
              touchedInvIds.add(r.linkedInvoiceRecordId);
            }
          }
          for (const invId of touchedInvIds) {
            const invRow = db
              .prepare('SELECT invoice_number, suma_bani FROM invoices_cache WHERE id = ?')
              .get(invId) as SqlRow | undefined;
            const grossBani = invRow ? BigInt(asString(invRow.suma_bani, '0')) : 0n;
            const usage = this.loadInvoiceAdvanceUsage(
              db,
              invId,
              grossBani > 0n ? grossBani : 0n
            );
            const hasGrossOverflow = grossBani > 0n && usage.totalCoveredBani > grossBani;
            const hasUnverifiedMixedCoverage =
              grossBani === 0n &&
              usage.activeAllocatedBani > 0n &&
              usage.linkedAdjustmentBani > 0n;
            if (usage.sameSourceOverlap || hasGrossOverflow || hasUnverifiedMixedCoverage) {
              const label =
                (invRow ? asString(invRow.invoice_number) : '') ||
                invNumFallback.get(invId) ||
                invId;
              warnings.push(
                `Conflict posibil de dublă scădere din avans pe factura ${label} (alocări ${formatRon(usage.activeAllocatedBani)} + ajustări legate ${formatRon(usage.linkedAdjustmentBani)}). Rândurile istorice au fost păstrate intacte — verifică și reconciliază explicit.`
              );
            }
          }

          for (const a of payload.advanceAllocations ?? []) {
            if (!a?.id || a.status !== 'active') continue;
            const srcRow = db
              .prepare('SELECT provider_name, provider_cif FROM advance_sources WHERE id = ?')
              .get(a.advanceSourceId) as SqlRow | undefined;
            if (!srcRow) continue;
            const invRow = db
              .prepare('SELECT provider_name, cif FROM invoices_cache WHERE id = ?')
              .get(a.targetInvoiceRecordId) as SqlRow | undefined;
            const match = doesAdvanceSourceMatchProvider(
              {
                providerName: asString(srcRow.provider_name),
                providerCif: asNullableString(srcRow.provider_cif)
              },
              {
                providerName: invRow ? asString(invRow.provider_name) : a.targetProviderName,
                providerCif: invRow ? asNullableString(invRow.cif) : null
              }
            );
            if (!match.matches) {
              warnings.push(
                `Atenție: alocarea istorică din avans pentru factura ${a.targetInvoiceNumber || a.targetInvoiceRecordId} are furnizor diferit față de sursa ${a.advanceSourceId}. Rândul istoric a fost păstrat intact pentru verificare manuală.`
              );
            }
          }
        }
      }
    });

    return {
      locationsMerged,
      transfersInserted,
      transfersUpdated,
      transfersProtectedKept,
      warnings,
      conflicts,
      formatVersion: payload.formatVersion,
      requiresPostRestoreSync: Boolean(options?.markPostRestoreSyncRequired),
      postRestoreSyncReasonRo: options?.markPostRestoreSyncRequired
        ? (options.postRestoreSyncReasonRo ??
          'Datele au fost restaurate dintr-un backup. Sincronizați portalul și verificați eventualele dovezi lipsă înainte de a iniția plăți noi.')
        : null
    };
  }
}
