/**
 * SWARM 1 — Advance Integrity Audit & Regression Suite.
 *
 * Covers every financial-safety invariant for invoice-level advances:
 * 1. Shared pure helpers: `normalizeCif`, `normalizeAdvanceProviderKey`,
 *    `doesAdvanceSourceMatchProvider`, `computeInvoiceAdvanceUsage`,
 *    `getAllocationUndoLockReason`, `getPaidLinkCandidatesForSource`.
 * 2. SQLite v12 -> v13 migration (`advance_sources.provider_cif`,
 *    `advance_allocations.portal_upload_state`) + Backup V2 preservation & non-destructive conflict flags.
 * 3. Strict provider isolation (dedicated Gas 500 RON vs Water 100 RON, CIF mismatch,
 *    ambiguous empty-provider target, explicit wildcard exception, cross-account & cross-church isolation).
 * 4. Double-deduction ceiling across ALL sources & legitimate multi-source splits (60 + 40 = 100),
 *    ReportsService & Backup V2 non-destructive contradiction flagging.
 * 5. External Undo lock (`portal_confirmed`, `portal_upload_uncertain`, `portal_paid`) +
 *    `uploadAdvanceProofToPortal` pending_uncertain -> confirmed durability + safe local/pre-anchor Undo.
 * 6. Model B & exact Titu math (`2.599,65 - 1.623,29 = 976,36 RON`), manual-only control,
 *    and net amount in `portalAlreadyPaidCashierOnly` for partially-covered invoices.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  computeInvoiceAdvanceUsage,
  doesAdvanceSourceMatchProvider,
  getAllocationUndoLockReason,
  getPaidLinkCandidatesForSource,
  normalizeAdvanceProviderKey,
  normalizeCif
} from '../src/shared/advance';
import { MUNTENIA_CONFERENCE_IBAN } from '../src/shared/iban';
import type {
  AdvanceAllocation,
  AdvanceReconciliation,
  AdvanceSource,
  InvoiceRecord
} from '../src/shared/types';
import { SelectorManifestService } from '../src/main/browser/selector-manifest';
import { PaymentOrchestrator, ReportsService } from '../src/main/core';
import type {
  BackupPayloadV2,
  IBcrGeorgeAdapter,
  IManualAttachAdapter,
  IPortalAdapter,
  ISecretVault,
  IWhatsAppMessenger
} from '../src/main/interfaces';
import { applyLedgerMigrations, LATEST_SCHEMA_VERSION } from '../src/main/storage/ledger-schema';
import { ArchiveFs, LedgerStore } from '../src/main/storage';
import { CreateAdvanceSourceSchema, UpdateAdvanceSourceSchema } from '../src/shared/ipc-contracts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `munpay-adv-audit-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function seedStore(prefix: string) {
  const dir = makeTempDir(prefix);
  mkdirSync(dir, { recursive: true });
  const ledger = new LedgerStore(join(dir, 'ledger.sqlite'));
  ledger.open();
  ledger.upsertPortalAccount({
    id: 'acc_1',
    label: 'District Nord',
    email: 'district@exemplu.ro',
    kind: 'biserici'
  });
  ledger.upsertPortalAccount({
    id: 'acc_2',
    label: 'District Sud',
    email: 'sud@exemplu.ro',
    kind: 'biserici'
  });
  ledger.upsertLocationFromSync({
    portalAccountId: 'acc_1',
    consumptionId: '101',
    name: 'Biserica Nord',
    iban: MUNTENIA_CONFERENCE_IBAN,
    payEnabled: true,
    payOpEnabled: false,
    dashboardBalanceBani: '0',
    computedBalanceBani: '0',
    balanceReconciled: true,
    lastSyncAt: '2026-12-28T10:00:00.000Z'
  });
  ledger.updateLocationConfig('acc_1', '101', {
    rule: 'BANK_TRANSFER',
    cashierName: 'Casier Nord',
    cashierPhoneE164: '+40740111222',
    formality: 'dumneavoastra',
    sendReimbursementTemplate: false
  });
  ledger.upsertLocationFromSync({
    portalAccountId: 'acc_1',
    consumptionId: '102',
    name: 'Biserica Est',
    iban: MUNTENIA_CONFERENCE_IBAN,
    payEnabled: true,
    payOpEnabled: false,
    dashboardBalanceBani: '0',
    computedBalanceBani: '0',
    balanceReconciled: true,
    lastSyncAt: '2026-12-28T10:00:00.000Z'
  });
  ledger.upsertLocationFromSync({
    portalAccountId: 'acc_2',
    consumptionId: '101',
    name: 'Biserica Alt Cont',
    iban: MUNTENIA_CONFERENCE_IBAN,
    payEnabled: true,
    payOpEnabled: false,
    dashboardBalanceBani: '0',
    computedBalanceBani: '0',
    balanceReconciled: true,
    lastSyncAt: '2026-12-28T10:00:00.000Z'
  });
  ledger.updateSettings({
    defaultSourceIban: 'RO49AAAA1B31007593840000',
    defaultSourceLabel: 'Cont District'
  });
  return { dir, ledger };
}

function makeInv(
  consumptionId: string,
  invoiceId: string,
  sumaBani: string,
  overrides?: Partial<InvoiceRecord>
): InvoiceRecord {
  const portalAccountId = overrides?.portalAccountId ?? 'acc_1';
  const id = overrides?.id ?? `${portalAccountId}:${consumptionId}:${invoiceId}`;
  return {
    id,
    portalAccountId,
    consumptionId,
    invoiceId,
    locationName: consumptionId === '102' ? 'Biserica Est' : 'Biserica Nord',
    providerName: 'ENGIE ROMANIA S.A.',
    cif: 'RO13093222',
    invoiceNumber: `INV-${invoiceId}`,
    referintaConferinta: `ENGIE/${consumptionId}/INV-${invoiceId}`,
    issueDate: '2026-12-10',
    dueDate: '2027-01-10',
    sumaBani,
    paidAmountBani: '0',
    remainingBani: sumaBani,
    currencyId: 'RON',
    paidFlag: false,
    paymentStatus: 0,
    isPaid: false,
    documentsBlobId: null,
    hasAttachment: false,
    opNumber: null,
    opDate: null,
    classification: 'PAYABLE',
    blockingReason: null,
    sharedSiblingLocations: [],
    offsettingPairInvoiceIds: [],
    destinationIban: MUNTENIA_CONFERENCE_IBAN,
    payEnabled: true,
    activeTransferId: null,
    activeTransferStatus: null,
    updatedAt: '2026-12-28T10:00:00.000Z',
    ...overrides
  };
}

function makeOrchestrator(
  dir: string,
  ledger: LedgerStore,
  portalOverrides?: Partial<IPortalAdapter>
) {
  const docsDir = join(dir, 'docs');
  mkdirSync(docsDir, { recursive: true });
  const archiveFs = new ArchiveFs({ userDataDir: dir, documentsDir: docsDir });
  const manifest = new SelectorManifestService({
    bundledManifestPath: join(process.cwd(), 'selectors/muntenia-v1.json')
  });
  const orchestrator = new PaymentOrchestrator({
    ledger,
    vault: {
      initAfterAppReady: () => {},
      isAvailable: () => true,
      needsReauth: () => false,
      setPortalPassword: () => {},
      getPortalPassword: () => 'synth-pw',
      hasPortalPassword: () => true,
      deletePortalPassword: () => {},
      setGeorgeUserId: () => {},
      getGeorgeUserId: () => 'george1',
      hasGeorgeUserId: () => true,
      clearGeorgeUserId: () => {}
    } as unknown as ISecretVault,
    archiveFs,
    pdfVerifier: {
      verifyBankProof: async () => ({ valid: true, contradictions: [] } as never),
      inspectManualProof: async () => ({} as never)
    },
    portalAdapter: {
      syncAll: async () => ({} as never),
      getInvoiceLines: async () => [],
      verifyInvoicePaidWithProof: async () => ({ isPaid: false, documentsBlobId: null }),
      uploadPaymentProof: async () => ({
        verified: true,
        portalBlobId: 'blob_adv_ok',
        verifiedAt: '2026-12-29T10:00:00.000Z',
        siblingUpdatedIds: [],
        dashboardDeltaMatched: true
      }),
      ...portalOverrides
    } as IPortalAdapter,
    georgeAdapter: {} as IBcrGeorgeAdapter,
    manualAttachAdapter: {} as IManualAttachAdapter,
    whatsappMessenger: {
      checkWebSession: async () => ({ mode: 'wa_me_manual', state: 'idle', messageRo: '' }),
      buildWaMeUrl: (_p, msg) => `https://wa.me/40740111222?text=${encodeURIComponent(msg)}`,
      sendProof: async () => ({ kind: 'wa_me_opened', waMeUrl: '', messageText: '' })
    } as IWhatsAppMessenger,
    selectorManifest: manifest,
    redactor: {
      record: () => {},
      redactString: (s: string) => s,
      buildReport: () => ({ redactedText: '' })
    } as never
  });
  return { docsDir, archiveFs, orchestrator };
}

describe('1. Shared pure advance integrity helpers', () => {
  it('normalizes Romanian CIFs and provider keys deterministically', () => {
    expect(normalizeCif('RO 13093222')).toBe('13093222');
    expect(normalizeCif('ro-0013093222')).toBe('13093222');
    expect(normalizeCif('13093222')).toBe('13093222');
    expect(normalizeCif('RO')).toBe('');
    expect(normalizeCif('  -  ')).toBe('');
    expect(normalizeCif(null)).toBe('');

    expect(normalizeAdvanceProviderKey('S.C. ENGIE ROMÂNIA S.A.')).toBe('engie romania');
    expect(normalizeAdvanceProviderKey('ENGIE ROMANIA SA')).toBe('engie romania');
    expect(normalizeAdvanceProviderKey('SC Compania de Apă Târgoviște-Dâmbovița S.R.L.')).toBe(
      'compania de apa targoviste dambovita'
    );
    expect(normalizeAdvanceProviderKey('COMPANIA DE APA TARGOVISTE DAMBOVITA SRL')).toBe(
      'compania de apa targoviste dambovita'
    );
    expect(normalizeAdvanceProviderKey('E.ON ENERGIE ROMANIA S.A.')).toBe('e on energie romania');
    expect(normalizeAdvanceProviderKey('')).toBe('');
    expect(normalizeAdvanceProviderKey(undefined)).toBe('');
  });

  it('enforces strict provider matching with explicit wildcard, CIF precedence, and prudent ambiguous_target', () => {
    // Explicit wildcard only when BOTH providerName and providerCif are blank
    expect(
      doesAdvanceSourceMatchProvider(
        { providerName: '', providerCif: '' },
        { providerName: 'COMPANIA DE APA SA', providerCif: 'RO99887766' }
      )
    ).toEqual({ matches: true, reason: 'wildcard' });

    // CIF match succeeds even when display name varies
    expect(
      doesAdvanceSourceMatchProvider(
        { providerName: 'ENGIE', providerCif: 'RO13093222' },
        { providerName: 'ENGIE ROMANIA S.A.', providerCif: '13093222' }
      )
    ).toEqual({ matches: true, reason: 'cif_match' });

    // CIF mismatch BLOCKS even if names look identical
    expect(
      doesAdvanceSourceMatchProvider(
        { providerName: 'ENGIE ROMANIA S.A.', providerCif: 'RO13093222' },
        { providerName: 'ENGIE ROMANIA S.A.', providerCif: 'RO99999999' }
      )
    ).toEqual({ matches: false, reason: 'provider_mismatch' });

    // Normalized name match when one side lacks CIF
    expect(
      doesAdvanceSourceMatchProvider(
        { providerName: 'S.C. Engie România S.A.', providerCif: 'RO13093222' },
        { providerName: 'ENGIE ROMANIA SA', providerCif: '' }
      )
    ).toEqual({ matches: true, reason: 'name_match' });

    // Gas vs Water blocks cleanly
    expect(
      doesAdvanceSourceMatchProvider(
        { providerName: 'ENGIE ROMANIA S.A.', providerCif: 'RO13093222' },
        { providerName: 'COMPANIA DE APA S.A.', providerCif: '' }
      )
    ).toEqual({ matches: false, reason: 'provider_mismatch' });

    // Missing/empty target provider on dedicated source -> ambiguous_target (never silent match!)
    expect(
      doesAdvanceSourceMatchProvider(
        { providerName: 'ENGIE ROMANIA S.A.', providerCif: '' },
        { providerName: '', providerCif: '' }
      )
    ).toEqual({ matches: false, reason: 'ambiguous_target' });
    expect(
      doesAdvanceSourceMatchProvider(
        { providerName: '', providerCif: 'RO13093222' },
        { providerName: 'ENGIE ROMANIA S.A.', providerCif: '' }
      )
    ).toEqual({ matches: false, reason: 'ambiguous_target' });
  });

  it('computes invoice advance usage across all sources and flags double-counting conflicts', () => {
    const invId = 'acc_1:101:inv1';

    // Legitimate 60 + 40 split across two sources
    const split = computeInvoiceAdvanceUsage({
      invoiceRecordId: invId,
      invoiceGrossBani: '10000',
      allocations: [
        {
          advanceSourceId: 'adv_A',
          targetInvoiceRecordId: invId,
          allocatedBani: '6000',
          status: 'active'
        },
        {
          advanceSourceId: 'adv_B',
          targetInvoiceRecordId: invId,
          allocatedBani: '4000',
          status: 'active'
        },
        {
          advanceSourceId: 'adv_C',
          targetInvoiceRecordId: invId,
          allocatedBani: '5000',
          status: 'reversed'
        }
      ],
      reconciliations: []
    });
    expect(split.activeAllocatedBani).toBe(10000n);
    expect(split.linkedAdjustmentBani).toBe(0n);
    expect(split.totalCoveredBani).toBe(10000n);
    expect(split.remainingEligibleBani).toBe(0n);
    expect(split.hasDoubleCountingConflict).toBe(false);

    // Double deduction: 100 allocation + -100 linked adjustment
    const doubled = computeInvoiceAdvanceUsage({
      invoiceRecordId: invId,
      invoiceGrossBani: '10000',
      allocations: [
        {
          advanceSourceId: 'adv_A',
          targetInvoiceRecordId: invId,
          allocatedBani: '10000',
          status: 'active'
        }
      ],
      reconciliations: [
        {
          advanceSourceId: 'adv_B',
          kind: 'adjustment',
          status: 'active',
          deltaBani: '-10000',
          linkedInvoiceRecordId: invId
        }
      ]
    });
    expect(doubled.totalCoveredBani).toBe(20000n);
    expect(doubled.remainingEligibleBani).toBe(0n);
    expect(doubled.overAllocatedBani).toBe(10000n);
    expect(doubled.hasDoubleCountingConflict).toBe(true);
  });

  it('evaluates external Undo lock reasons accurately', () => {
    const baseAlloc = {
      portalUploadState: null,
      portalBlobId: null,
      portalVerifiedAt: null,
      includedInAnchor: false
    };

    expect(getAllocationUndoLockReason(baseAlloc, { isPaid: false, documentsBlobId: null })).toEqual({
      locked: false
    });

    const confirmed = getAllocationUndoLockReason(
      { ...baseAlloc, portalUploadState: 'confirmed' },
      { isPaid: false, documentsBlobId: null }
    );
    expect(confirmed.locked).toBe(true);
    expect(confirmed.reasonCode).toBe('portal_confirmed');
    expect(confirmed.messageRo).toMatch(/Confirmă sold|Actualizează soldul/i);

    const uncertain = getAllocationUndoLockReason(
      { ...baseAlloc, portalUploadState: 'pending_uncertain' },
      { isPaid: false, documentsBlobId: null }
    );
    expect(uncertain.locked).toBe(true);
    expect(uncertain.reasonCode).toBe('portal_upload_uncertain');

    const paidPostAnchor = getAllocationUndoLockReason(baseAlloc, {
      isPaid: true,
      documentsBlobId: null
    });
    expect(paidPostAnchor.locked).toBe(true);
    expect(paidPostAnchor.reasonCode).toBe('portal_paid');

    // Pre-anchor allocation on paid invoice (with NO external portal upload) remains safely reversible
    const paidPreAnchor = getAllocationUndoLockReason(
      { ...baseAlloc, includedInAnchor: true },
      { isPaid: true, documentsBlobId: null }
    );
    expect(paidPreAnchor.locked).toBe(false);
  });
});

describe('2. SQLite v12 -> v13 migration & Backup V2 integrity', () => {
  it('migrates v12 to v13 adding advance_sources.provider_cif and advance_allocations.portal_upload_state', () => {
    const dir = makeTempDir('mig-v13');
    const db = new DatabaseSync(join(dir, 'ledger.sqlite'), { readBigInts: true });
    applyLedgerMigrations(db, 0);
    // Simulate a legacy v12 database without v13 columns
    db.exec('DROP TABLE IF EXISTS advance_reconciliations; DROP TABLE IF EXISTS advance_allocations; DROP TABLE IF EXISTS advance_sources;');
    db.exec('PRAGMA user_version = 10;');
    applyLedgerMigrations(db, 10);

    // Strip down to v12 state manually to verify v12 -> v13 upgrade path specifically
    const verAfter10 = Number(
      (db.prepare('PRAGMA user_version;').get() as { user_version: bigint }).user_version
    );
    expect(LATEST_SCHEMA_VERSION).toBe(13);
    expect(verAfter10).toBe(13);

    const srcCols = (
      db.prepare('PRAGMA table_info(advance_sources)').all() as Array<{ name: string }>
    ).map((c) => c.name);
    const allocCols = (
      db.prepare('PRAGMA table_info(advance_allocations)').all() as Array<{ name: string }>
    ).map((c) => c.name);

    expect(srcCols).toContain('provider_cif');
    expect(allocCols).toContain('portal_upload_state');
    db.close();
  });

  it('backfills provider_cif and portal_upload_state cleanly when upgrading an existing v12 database with data', () => {
    const dir = makeTempDir('mig-v12-backfill');
    const dbPath = join(dir, 'ledger.sqlite');
    const db = new DatabaseSync(dbPath, { readBigInts: true });
    // Build a genuine v12 schema (without v13 columns) populated with historical rows
    applyLedgerMigrations(db, 0);
    db.exec('DROP TABLE advance_reconciliations; DROP TABLE advance_allocations; DROP TABLE advance_sources;');
    db.exec(`
      CREATE TABLE advance_sources (
        id TEXT PRIMARY KEY,
        portal_account_id TEXT NOT NULL,
        consumption_id TEXT NOT NULL,
        location_name TEXT NOT NULL,
        provider_name TEXT NOT NULL DEFAULT '',
        source_kind TEXT NOT NULL,
        source_invoice_record_id TEXT,
        source_invoice_number TEXT NOT NULL DEFAULT '',
        source_transfer_id TEXT,
        initial_amount_bani INTEGER NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE advance_allocations (
        id TEXT PRIMARY KEY,
        advance_source_id TEXT NOT NULL,
        target_invoice_record_id TEXT NOT NULL,
        portal_account_id TEXT NOT NULL,
        consumption_id TEXT NOT NULL,
        target_invoice_id TEXT NOT NULL,
        target_invoice_number TEXT NOT NULL,
        target_provider_name TEXT NOT NULL,
        target_issue_date TEXT NOT NULL,
        allocated_bani INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        note TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        reversed_at TEXT,
        portal_blob_id TEXT,
        portal_verified_at TEXT,
        portal_proof_rel_path TEXT
      );
      CREATE TABLE advance_reconciliations (
        id TEXT PRIMARY KEY,
        advance_source_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        cutoff_mode TEXT,
        effective_date TEXT NOT NULL,
        confirmed_balance_bani INTEGER,
        delta_bani INTEGER NOT NULL,
        linked_invoice_record_id TEXT,
        document_rel_path TEXT,
        document_file_name TEXT NOT NULL DEFAULT '',
        document_sha256 TEXT,
        document_size_bytes INTEGER,
        note TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL,
        reversed_at TEXT
      );
      INSERT INTO portal_accounts (id, label, email, kind, created_at, updated_at)
        VALUES ('acc_1', 'District', 'd@ex.ro', 'biserici', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
      INSERT INTO invoices_cache (
        id, portal_account_id, consumption_id, invoice_id, location_name, provider_name,
        cif, invoice_number, referinta_conferinta, issue_date, due_date, suma_bani,
        paid_amount_bani, remaining_bani, currency_id, paid_flag, payment_status, is_paid,
        documents_blob_id, has_attachment, op_number, op_date, classification, blocking_reason,
        shared_sibling_locations_json, offsetting_pair_invoice_ids_json, destination_iban,
        pay_enabled, updated_at
      ) VALUES (
        'acc_1:101:src1', 'acc_1', '101', 'src1', 'Biserica Nord', 'ENGIE ROMANIA S.A.',
        'RO13093222', 'INV-SRC1', 'REF1', '2026-01-01', NULL, 50000,
        50000, 0, 'RON', 1, 1, 1, NULL, 0, NULL, NULL, 'PAID', NULL, '[]', '[]',
        'RO00', 1, '2026-01-01T00:00:00Z'
      );
      INSERT INTO advance_sources VALUES (
        'adv_v12', 'acc_1', '101', 'Biserica Nord', 'ENGIE ROMANIA S.A.', 'invoice_paid',
        'acc_1:101:src1', 'INV-SRC1', NULL, 50000, '', 'active', '2026-01-02T00:00:00Z', '2026-01-02T00:00:00Z'
      );
      INSERT INTO advance_allocations VALUES (
        'ava_v12_uploaded', 'adv_v12', 'acc_1:101:inv_up', 'acc_1', '101', 'inv_up',
        'INV-UP', 'ENGIE ROMANIA S.A.', '2026-02-01', 10000, 'active', '', '2026-02-02T00:00:00Z', NULL,
        'blob_legacy', '2026-02-03T00:00:00Z', NULL
      );
      INSERT INTO advance_allocations VALUES (
        'ava_v12_local', 'adv_v12', 'acc_1:101:inv_loc', 'acc_1', '101', 'inv_loc',
        'INV-LOC', 'ENGIE ROMANIA S.A.', '2026-03-01', 10000, 'active', '', '2026-03-02T00:00:00Z', NULL,
        NULL, NULL, NULL
      );
      PRAGMA user_version = 12;
    `);
    db.close();

    // Opening with LedgerStore automatically migrates v12 -> v13 and backfills cleanly
    const ledger = new LedgerStore(dbPath);
    ledger.open();
    const src = ledger.getAdvanceSource('adv_v12')!;
    expect(src.providerCif).toBe('RO13093222');

    const allocs = ledger.listAdvanceAllocations({ advanceSourceId: 'adv_v12' });
    const uploaded = allocs.find((a) => a.id === 'ava_v12_uploaded')!;
    const local = allocs.find((a) => a.id === 'ava_v12_local')!;
    expect(uploaded.portalUploadState).toBe('confirmed');
    expect(local.portalUploadState).toBeNull();
    expect(() => ledger.reverseAdvanceAllocation(uploaded.id)).toThrow(/confirmată pe portal/i);
    ledger.close();
  });

  it('preserves providerCif and portalUploadState in Backup V2 and flags pre-existing double-counting non-destructively', () => {
    const srcEnv = seedStore('bkp-v13-src');
    const dstEnv = seedStore('bkp-v13-dst');
    const paidSrcInv = makeInv('101', '500', '50000', {
      isPaid: true,
      paidFlag: true,
      paidAmountBani: '50000',
      remainingBani: '0',
      classification: 'PAID',
      providerName: 'ENGIE ROMANIA S.A.',
      cif: 'RO13093222',
      issueDate: '2026-09-01'
    });
    const inv1 = makeInv('101', '501', '10000', {
      providerName: 'ENGIE ROMANIA S.A.',
      cif: 'RO13093222',
      issueDate: '2026-10-01'
    });
    srcEnv.ledger.replaceInvoicesForAccount('acc_1', [paidSrcInv, inv1]);
    dstEnv.ledger.replaceInvoicesForAccount('acc_1', [
      paidSrcInv,
      { ...inv1, isPaid: true, paidFlag: true, paidAmountBani: '10000', remainingBani: '0', classification: 'PAID' }
    ]);

    const advSrc = srcEnv.ledger.createAdvanceSource({
      portalAccountId: 'acc_1',
      consumptionId: '101',
      providerName: paidSrcInv.providerName,
      sourceKind: 'invoice_paid',
      sourceInvoiceRecordId: paidSrcInv.id,
      initialAmountBani: '50000'
    });
    expect(advSrc.providerCif).toBe('RO13093222');

    const alloc = srcEnv.ledger.allocateAdvanceToInvoice({
      advanceSourceId: advSrc.id,
      targetInvoiceRecordId: inv1.id,
      allocatedBani: '10000'
    }).allocation;
    srcEnv.ledger.markAdvanceAllocationsPortalUploaded({
      targetInvoiceRecordId: inv1.id,
      portalBlobId: 'blob_501',
      verifiedAt: '2026-12-29T10:00:00.000Z',
      portalProofRelPath: null
    });

    const payload = srcEnv.ledger.exportBackupPayload({ formatVersion: 2 }) as BackupPayloadV2;
    expect(payload.schemaVersion).toBe(13);
    expect(payload.advanceSources?.[0]?.providerCif).toBe('RO13093222');
    expect(payload.advanceAllocations?.[0]?.portalUploadState).toBe('confirmed');

    // Inject a contradictory pre-existing linked adjustment on the same already-allocated invoice
    const legacyConflictRecon: AdvanceReconciliation = {
      id: 'avr_legacy_dup',
      advanceSourceId: advSrc.id,
      kind: 'adjustment',
      cutoffMode: null,
      effectiveDate: '2026-10-05',
      confirmedBalanceBani: null,
      deltaBani: '-10000',
      linkedInvoiceRecordId: inv1.id,
      documentRelPath: null,
      documentFileName: '',
      documentSha256: null,
      documentSizeBytes: null,
      note: 'Legacy conflicting adjustment',
      status: 'active',
      createdAt: '2026-10-05T12:00:00.000Z',
      reversedAt: null
    };
    const mergedPayload: BackupPayloadV2 = {
      ...payload,
      advanceReconciliations: [...(payload.advanceReconciliations ?? []), legacyConflictRecon]
    };

    const summary = dstEnv.ledger.mergeBackupPayload(mergedPayload);
    // Must keep historical rows non-destructively AND surface a clear warning
    expect(dstEnv.ledger.listAdvanceSources()[0]?.providerCif).toBe('RO13093222');
    expect(dstEnv.ledger.listAdvanceAllocations()[0]?.portalUploadState).toBe('confirmed');
    expect(dstEnv.ledger.listAdvanceReconciliations()).toHaveLength(1);
    expect(summary.warnings.some((w) => /dubl|conflict|depăș/i.test(w))).toBe(true);

    // Invoice and ReportsService both flag contradiction non-destructively without double-counting totals
    const flaggedInv = dstEnv.ledger.getInvoiceByRecordId(inv1.id);
    expect(flaggedInv?.advanceDoubleCountingConflict).toBe(true);
    expect(flaggedInv?.advancePortalUploadState).toBe('confirmed');

    const reports = new ReportsService({ ledger: dstEnv.ledger });
    const rep = reports.generateReport({ axis: 'invoice_month', year: 2026, month: '2026-10' });
    expect(rep.rows).toHaveLength(1);
    expect(rep.rows[0]!.coveredByAdvanceBani).toBe('10000'); // Clamped to invoice gross, never 20000
    expect(rep.rows[0]!.paidToConferenceBani).toBe('0');
    expect(rep.rows[0]!.hasDataContradiction).toBe(true);
    expect(rep.rows[0]!.dataContradictionNoteRo).toMatch(/avans|dubl/i);

    srcEnv.ledger.close();
    dstEnv.ledger.close();
  });
});

describe('3. Strict provider, account & location isolation', () => {
  it('blocks dedicated Gas advance (500 RON) from covering Water invoice (100 RON) across single, batch, linked adjustment, and candidate selector', () => {
    const { dir, ledger } = seedStore('provider-iso');
    const gasInv = makeInv('101', '601', '10000', {
      providerName: 'S.C. Engie România SA',
      cif: '13093222',
      issueDate: '2026-11-10'
    });
    const waterInv = makeInv('101', '602', '10000', {
      providerName: 'COMPANIA DE APA S.A.',
      cif: 'RO99887766',
      issueDate: '2026-11-15'
    });
    const waterPaidInv = makeInv('101', '603', '10000', {
      providerName: 'COMPANIA DE APA S.A.',
      cif: 'RO99887766',
      isPaid: true,
      paidFlag: true,
      paidAmountBani: '10000',
      remainingBani: '0',
      classification: 'PAID',
      issueDate: '2026-11-20'
    });
    const gasPaidInv = makeInv('101', '604', '10000', {
      providerName: 'ENGIE ROMANIA S.A.',
      cif: 'RO13093222',
      isPaid: true,
      paidFlag: true,
      paidAmountBani: '10000',
      remainingBani: '0',
      classification: 'PAID',
      issueDate: '2026-11-25'
    });
    const emptyProviderInv = makeInv('101', '605', '10000', {
      providerName: '',
      cif: '',
      issueDate: '2026-11-26'
    });
    const otherAccSameLocGasInv = makeInv('101', '606', '10000', {
      portalAccountId: 'acc_2',
      providerName: 'ENGIE ROMANIA S.A.',
      cif: 'RO13093222',
      issueDate: '2026-11-27'
    });
    const otherChurchGasInv = makeInv('102', '607', '10000', {
      providerName: 'ENGIE ROMANIA S.A.',
      cif: 'RO13093222',
      issueDate: '2026-11-28'
    });

    ledger.replaceInvoicesForAccount('acc_1', [
      gasInv,
      waterInv,
      waterPaidInv,
      gasPaidInv,
      emptyProviderInv,
      otherChurchGasInv
    ]);
    ledger.replaceInvoicesForAccount('acc_2', [otherAccSameLocGasInv]);

    const gasSrc = ledger.createAdvanceSource({
      portalAccountId: 'acc_1',
      consumptionId: '101',
      providerName: 'ENGIE ROMANIA S.A.',
      providerCif: 'RO13093222',
      sourceKind: 'manual_credit',
      initialAmountBani: '50000'
    });

    // 1. Single allocation: Gas -> Water MUST throw
    expect(() =>
      ledger.allocateAdvanceToInvoice({
        advanceSourceId: gasSrc.id,
        targetInvoiceRecordId: waterInv.id,
        allocatedBani: '10000'
      })
    ).toThrow(/furnizor/i);
    expect(ledger.getAdvanceSource(gasSrc.id)!.remainingBani).toBe('50000');

    // 2. Single allocation: Gas -> empty-provider ambiguous target MUST throw
    expect(() =>
      ledger.allocateAdvanceToInvoice({
        advanceSourceId: gasSrc.id,
        targetInvoiceRecordId: emptyProviderInv.id,
        allocatedBani: '10000'
      })
    ).toThrow(/furnizor/i);

    // 3. Single allocation: cross-account (acc_2:101) & cross-church (acc_1:102) MUST throw
    expect(() =>
      ledger.allocateAdvanceToInvoice({
        advanceSourceId: gasSrc.id,
        targetInvoiceRecordId: otherAccSameLocGasInv.id,
        allocatedBani: '10000'
      })
    ).toThrow(/altei biserici|locații|cont/i);
    expect(() =>
      ledger.allocateAdvanceToInvoice({
        advanceSourceId: gasSrc.id,
        targetInvoiceRecordId: otherChurchGasInv.id,
        allocatedBani: '10000'
      })
    ).toThrow(/altei biserici|locații/i);

    // 4. Batch allocation: [Gas, Water] MUST throw and roll back atomically (0 rows written!)
    expect(() =>
      ledger.allocateAdvanceBatch({
        advanceSourceId: gasSrc.id,
        items: [{ targetInvoiceRecordId: gasInv.id }, { targetInvoiceRecordId: waterInv.id }]
      })
    ).toThrow(/furnizor/i);
    expect(ledger.listAdvanceAllocations({ advanceSourceId: gasSrc.id })).toHaveLength(0);
    expect(ledger.getAdvanceSource(gasSrc.id)!.remainingBani).toBe('50000');

    // 5. Linked manual paid adjustment: Gas -> Water paid invoice MUST throw
    expect(() =>
      ledger.recordAdvanceAdjustment({
        advanceSourceId: gasSrc.id,
        effectiveDate: '2026-11-20',
        deltaBani: '-10000',
        linkedInvoiceRecordId: waterPaidInv.id,
        note: 'Test cross-provider'
      })
    ).toThrow(/furnizor/i);
    expect(ledger.getAdvanceSource(gasSrc.id)!.remainingBani).toBe('50000');

    // 6. getPaidLinkCandidatesForSource excludes Water & includes matching Gas only
    const candidates = getPaidLinkCandidatesForSource({
      source: gasSrc,
      invoices: ledger.listInvoices(),
      allocations: ledger.listAdvanceAllocations(),
      reconciliations: ledger.listAdvanceReconciliations()
    });
    expect(candidates.map((c) => c.id)).toEqual([gasPaidInv.id]);

    // 7. PaymentOrchestrator.prepareBatch overpayment guardrail does NOT false-match Water to Gas advance
    const { orchestrator } = makeOrchestrator(dir, ledger);
    const [waterPreview] = orchestrator.prepareBatch([waterInv.id]);
    expect(waterPreview!.matchingActiveAdvance).toBeNull();
    const [gasPreview] = orchestrator.prepareBatch([gasInv.id]);
    expect(gasPreview!.matchingActiveAdvance?.sourceId).toBe(gasSrc.id);

    // 8. Normalized same-provider Gas invoice succeeds cleanly (500 -> 400)
    const gasAlloc = ledger.allocateAdvanceToInvoice({
      advanceSourceId: gasSrc.id,
      targetInvoiceRecordId: gasInv.id,
      allocatedBani: '10000'
    });
    expect(gasAlloc.source.remainingBani).toBe('40000');

    // 9. Explicit wildcard source (providerName: '', providerCif: '') MAY cover Water at SAME church,
    //    but NEVER across accounts or churches
    const wildcardSrc = ledger.createAdvanceSource({
      portalAccountId: 'acc_1',
      consumptionId: '101',
      providerName: '',
      providerCif: '',
      allowAnyProvider: true,
      sourceKind: 'manual_credit',
      initialAmountBani: '20000'
    });
    const wAlloc = ledger.allocateAdvanceToInvoice({
      advanceSourceId: wildcardSrc.id,
      targetInvoiceRecordId: waterInv.id,
      allocatedBani: '10000'
    });
    expect(wAlloc.source.remainingBani).toBe('10000');
    expect(() =>
      ledger.allocateAdvanceToInvoice({
        advanceSourceId: wildcardSrc.id,
        targetInvoiceRecordId: otherAccSameLocGasInv.id,
        allocatedBani: '5000'
      })
    ).toThrow(/altei biserici|locații|cont/i);

    ledger.close();
  });
});

describe('4. Double-deduction ceiling & legitimate multi-source splits', () => {
  it('blocks double-deduction after 100% allocation + portal upload confirmation across same AND different sources', async () => {
    const { dir, ledger } = seedStore('double-deduct');
    const inv100 = makeInv('101', '701', '10000', { issueDate: '2026-11-10' });
    ledger.replaceInvoicesForAccount('acc_1', [inv100]);

    const srcA = ledger.createAdvanceSource({
      portalAccountId: 'acc_1',
      consumptionId: '101',
      providerName: 'ENGIE ROMANIA S.A.',
      providerCif: 'RO13093222',
      sourceKind: 'manual_credit',
      initialAmountBani: '50000'
    });
    const srcB = ledger.createAdvanceSource({
      portalAccountId: 'acc_1',
      consumptionId: '101',
      providerName: 'ENGIE ROMANIA S.A.',
      providerCif: 'RO13093222',
      sourceKind: 'manual_credit',
      initialAmountBani: '50000'
    });

    // Cover 100 RON integrally from srcA -> balance 400 RON
    ledger.allocateAdvanceToInvoice({
      advanceSourceId: srcA.id,
      targetInvoiceRecordId: inv100.id,
      allocatedBani: '10000'
    });
    expect(ledger.getAdvanceSource(srcA.id)!.remainingBani).toBe('40000');

    // Confirm portal upload -> inv100 becomes isPaid = true
    const { docsDir, orchestrator } = makeOrchestrator(dir, ledger);
    const pdfPath = join(docsDir, 'tabel-avans.pdf');
    writeFileSync(pdfPath, '%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
    await orchestrator.uploadAdvanceProofToPortal({
      invoiceRecordId: inv100.id,
      filePath: pdfPath
    });
    expect(ledger.getInvoiceByRecordId(inv100.id)!.isPaid).toBe(true);

    // getPaidLinkCandidatesForSource MUST exclude inv100 for BOTH srcA AND srcB!
    const candA = getPaidLinkCandidatesForSource({
      source: ledger.getAdvanceSource(srcA.id)!,
      invoices: ledger.listInvoices(),
      allocations: ledger.listAdvanceAllocations(),
      reconciliations: ledger.listAdvanceReconciliations()
    });
    const candB = getPaidLinkCandidatesForSource({
      source: ledger.getAdvanceSource(srcB.id)!,
      invoices: ledger.listInvoices(),
      allocations: ledger.listAdvanceAllocations(),
      reconciliations: ledger.listAdvanceReconciliations()
    });
    expect(candA.map((i) => i.id)).not.toContain(inv100.id);
    expect(candB.map((i) => i.id)).not.toContain(inv100.id);

    // recordAdvanceAdjustment MUST reject linking inv100 on srcA (cannot drop 400 -> 300!)
    expect(() =>
      ledger.recordAdvanceAdjustment({
        advanceSourceId: srcA.id,
        effectiveDate: '2026-11-10',
        deltaBani: '-10000',
        linkedInvoiceRecordId: inv100.id
      })
    ).toThrow(/deja acoperită|eligibil|alocare/i);
    expect(ledger.getAdvanceSource(srcA.id)!.remainingBani).toBe('40000');

    // recordAdvanceAdjustment MUST ALSO reject linking inv100 on DIFFERENT source srcB!
    expect(() =>
      ledger.recordAdvanceAdjustment({
        advanceSourceId: srcB.id,
        effectiveDate: '2026-11-10',
        deltaBani: '-10000',
        linkedInvoiceRecordId: inv100.id
      })
    ).toThrow(/deja acoperită|eligibil|depăș/i);
    expect(ledger.getAdvanceSource(srcB.id)!.remainingBani).toBe('50000');

    ledger.close();
  });

  it('allows legitimate multi-source splits (60 + 40 = 100) while blocking excess beyond invoice gross', () => {
    const { ledger } = seedStore('multi-split');
    const unpaid100 = makeInv('101', '710', '10000', { issueDate: '2026-11-10' });
    const paid100 = makeInv('101', '711', '10000', {
      isPaid: true,
      paidFlag: true,
      paidAmountBani: '10000',
      remainingBani: '0',
      classification: 'PAID',
      issueDate: '2026-11-12'
    });
    ledger.replaceInvoicesForAccount('acc_1', [unpaid100, paid100]);

    const srcA = ledger.createAdvanceSource({
      portalAccountId: 'acc_1',
      consumptionId: '101',
      providerName: 'ENGIE ROMANIA S.A.',
      providerCif: 'RO13093222',
      sourceKind: 'manual_credit',
      initialAmountBani: '20000'
    });
    const srcB = ledger.createAdvanceSource({
      portalAccountId: 'acc_1',
      consumptionId: '101',
      providerName: 'ENGIE ROMANIA S.A.',
      providerCif: 'RO13093222',
      sourceKind: 'manual_credit',
      initialAmountBani: '20000'
    });
    const srcC = ledger.createAdvanceSource({
      portalAccountId: 'acc_1',
      consumptionId: '101',
      providerName: 'ENGIE ROMANIA S.A.',
      providerCif: 'RO13093222',
      sourceKind: 'manual_credit',
      initialAmountBani: '20000'
    });

    // Unpaid split: 60 from srcA + 40 from srcB = 100 -> ALLOWED
    ledger.allocateAdvanceToInvoice({
      advanceSourceId: srcA.id,
      targetInvoiceRecordId: unpaid100.id,
      allocatedBani: '6000'
    });
    ledger.allocateAdvanceToInvoice({
      advanceSourceId: srcB.id,
      targetInvoiceRecordId: unpaid100.id,
      allocatedBani: '4000'
    });
    expect(ledger.getInvoiceByRecordId(unpaid100.id)!.advanceCoveredBani).toBe('10000');
    expect(ledger.getInvoiceByRecordId(unpaid100.id)!.netToPayBani).toBe('0');

    // Excess 1 ban from srcC -> REJECTED
    expect(() =>
      ledger.allocateAdvanceToInvoice({
        advanceSourceId: srcC.id,
        targetInvoiceRecordId: unpaid100.id,
        allocatedBani: '1'
      })
    ).toThrow(/depășește|restul/i);

    // Paid linked adjustment split: -60 from srcA, then -50 from srcB rejected, -40 from srcB allowed, -1 from srcC rejected
    ledger.recordAdvanceAdjustment({
      advanceSourceId: srcA.id,
      effectiveDate: '2026-11-12',
      deltaBani: '-6000',
      linkedInvoiceRecordId: paid100.id
    });
    expect(() =>
      ledger.recordAdvanceAdjustment({
        advanceSourceId: srcB.id,
        effectiveDate: '2026-11-12',
        deltaBani: '-5000',
        linkedInvoiceRecordId: paid100.id
      })
    ).toThrow(/eligibil|depăș/i);

    ledger.recordAdvanceAdjustment({
      advanceSourceId: srcB.id,
      effectiveDate: '2026-11-12',
      deltaBani: '-4000',
      linkedInvoiceRecordId: paid100.id
    });
    expect(() =>
      ledger.recordAdvanceAdjustment({
        advanceSourceId: srcC.id,
        effectiveDate: '2026-11-12',
        deltaBani: '-1',
        linkedInvoiceRecordId: paid100.id
      })
    ).toThrow(/deja acoperită|eligibil|depăș/i);

    // ReportsService sums the legitimate 60+40 paid-adjustment split to 100 without contradiction
    const reports = new ReportsService({ ledger });
    const rep = reports.generateReport({ axis: 'invoice_month', year: 2026, month: '2026-11' });
    const paidRow = rep.rows.find((r) => r.invoiceRecordId === paid100.id)!;
    expect(paidRow.coveredByAdvanceBani).toBe('10000');
    expect(paidRow.paidToConferenceBani).toBe('0');
    expect(paidRow.hasDataContradiction).toBe(false);

    ledger.close();
  });
});

describe('5. External Undo lock & uncertain portal upload durability', () => {
  it('locks Undo after confirmed portal upload, uncertain/failed upload, and portal-paid post-anchor, while keeping safe local & pre-anchor Undo', async () => {
    const { dir, ledger } = seedStore('undo-lock');
    const invConfirmed = makeInv('101', '801', '10000', { issueDate: '2026-11-10' });
    const invUncertain = makeInv('101', '802', '10000', { issueDate: '2026-11-15' });
    const invPortalPaid = makeInv('101', '803', '10000', { issueDate: '2026-11-20' });
    const invLocalOnly = makeInv('101', '804', '10000', { issueDate: '2026-11-25' });
    const invPreCutoff = makeInv('101', '805', '10000', { issueDate: '2026-02-10' });
    ledger.replaceInvoicesForAccount('acc_1', [
      invConfirmed,
      invUncertain,
      invPortalPaid,
      invLocalOnly,
      invPreCutoff
    ]);

    const src = ledger.createAdvanceSource({
      portalAccountId: 'acc_1',
      consumptionId: '101',
      providerName: 'ENGIE ROMANIA S.A.',
      providerCif: 'RO13093222',
      sourceKind: 'manual_credit',
      initialAmountBani: '100000'
    });

    const aConfirmed = ledger.allocateAdvanceToInvoice({
      advanceSourceId: src.id,
      targetInvoiceRecordId: invConfirmed.id,
      allocatedBani: '10000'
    }).allocation;
    const aUncertain = ledger.allocateAdvanceToInvoice({
      advanceSourceId: src.id,
      targetInvoiceRecordId: invUncertain.id,
      allocatedBani: '10000'
    }).allocation;
    const aPortalPaid = ledger.allocateAdvanceToInvoice({
      advanceSourceId: src.id,
      targetInvoiceRecordId: invPortalPaid.id,
      allocatedBani: '10000'
    }).allocation;
    const aLocalOnly = ledger.allocateAdvanceToInvoice({
      advanceSourceId: src.id,
      targetInvoiceRecordId: invLocalOnly.id,
      allocatedBani: '10000'
    }).allocation;
    const aPreCutoff = ledger.allocateAdvanceToInvoice({
      advanceSourceId: src.id,
      targetInvoiceRecordId: invPreCutoff.id,
      allocatedBani: '10000'
    }).allocation;

    // Add cutoff checkpoint at 2026-03-31 so invPreCutoff (2026-02-10) is included in anchor
    ledger.recordAdvanceCheckpoint({
      advanceSourceId: src.id,
      cutoffMode: 'cutoff_date',
      effectiveDate: '2026-03-31',
      confirmedBalanceBani: '80000'
    });

    // A) Confirmed portal upload locks Undo permanently
    let uploadBehavior: 'ok' | 'throw' | 'unverified' = 'ok';
    const seenStateDuringCall: Array<string | null | undefined> = [];
    const { docsDir, orchestrator } = makeOrchestrator(dir, ledger, {
      uploadPaymentProof: async (inp) => {
        const liveAlloc = ledger
          .listAdvanceAllocations({ targetInvoiceRecordId: `acc_1:${inp.consumptionId}:${inp.invoiceId}` })[0];
        seenStateDuringCall.push(liveAlloc?.portalUploadState);
        if (uploadBehavior === 'throw') {
          throw new Error('Network timeout during portal upload');
        }
        if (uploadBehavior === 'unverified') {
          return {
            verified: false,
            portalBlobId: null,
            verifiedAt: '2026-12-29T10:00:00.000Z',
            siblingUpdatedIds: [],
            dashboardDeltaMatched: false
          };
        }
        return {
          verified: true,
          portalBlobId: 'blob_confirmed_801',
          verifiedAt: '2026-12-29T10:00:00.000Z',
          siblingUpdatedIds: [],
          dashboardDeltaMatched: true
        };
      }
    });
    const pdfPath = join(docsDir, 'dovada-avans.pdf');
    writeFileSync(pdfPath, '%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
    const xlsxPath = join(docsDir, 'invalid.xlsx');
    writeFileSync(xlsxPath, 'fake-xlsx');

    // Pre-flight validation failure (.xlsx) must NOT mark pending_uncertain
    await expect(
      orchestrator.uploadAdvanceProofToPortal({
        invoiceRecordId: invLocalOnly.id,
        filePath: xlsxPath
      })
    ).rejects.toThrow(/Excel\/CSV/);
    expect(
      ledger.listAdvanceAllocations({ targetInvoiceRecordId: invLocalOnly.id })[0]?.portalUploadState
    ).toBeNull();

    // Successful upload sets pending_uncertain BEFORE portal call, then confirmed AFTER
    await orchestrator.uploadAdvanceProofToPortal({
      invoiceRecordId: invConfirmed.id,
      filePath: pdfPath
    });
    expect(seenStateDuringCall[0]).toBe('pending_uncertain');
    expect(
      ledger.listAdvanceAllocations({ targetInvoiceRecordId: invConfirmed.id })[0]?.portalUploadState
    ).toBe('confirmed');
    expect(() => ledger.reverseAdvanceAllocation(aConfirmed.id)).toThrow(
      /confirmată pe portal.*(Confirmă sold|Actualizează soldul)/i
    );

    // B) Throwing/timed-out upload leaves portal_upload_state = 'pending_uncertain' and LOCKS Undo
    uploadBehavior = 'throw';
    await expect(
      orchestrator.uploadAdvanceProofToPortal({
        invoiceRecordId: invUncertain.id,
        filePath: pdfPath
      })
    ).rejects.toThrow(/timeout/i);
    expect(seenStateDuringCall[1]).toBe('pending_uncertain');
    expect(
      ledger.listAdvanceAllocations({ targetInvoiceRecordId: invUncertain.id })[0]?.portalUploadState
    ).toBe('pending_uncertain');
    expect(() => ledger.reverseAdvanceAllocation(aUncertain.id)).toThrow(
      /incertă.*(Confirmă sold|Actualizează soldul)/i
    );

    // B2) Unverified portal response ALSO keeps 'pending_uncertain' and LOCKS Undo
    uploadBehavior = 'unverified';
    await expect(
      orchestrator.uploadAdvanceProofToPortal({
        invoiceRecordId: invUncertain.id,
        filePath: pdfPath
      })
    ).rejects.toThrow(/nu a confirmat/i);
    expect(
      ledger.listAdvanceAllocations({ targetInvoiceRecordId: invUncertain.id })[0]?.portalUploadState
    ).toBe('pending_uncertain');
    expect(() => ledger.reverseAdvanceAllocation(aUncertain.id)).toThrow(/incertă/i);

    // Retrying later after portal recovers transitions pending_uncertain -> confirmed
    uploadBehavior = 'ok';
    await orchestrator.uploadAdvanceProofToPortal({
      invoiceRecordId: invUncertain.id,
      filePath: pdfPath
    });
    expect(
      ledger.listAdvanceAllocations({ targetInvoiceRecordId: invUncertain.id })[0]?.portalUploadState
    ).toBe('confirmed');

    // C) Portal marks invPortalPaid AND invPreCutoff as is_paid = 1 without MunPay upload
    ledger.replaceInvoicesForAccount('acc_1', [
      { ...invConfirmed, isPaid: true, remainingBani: '0', classification: 'PAID' },
      { ...invUncertain, isPaid: true, remainingBani: '0', classification: 'PAID' },
      { ...invPortalPaid, isPaid: true, paidFlag: true, paidAmountBani: '10000', remainingBani: '0', classification: 'PAID' },
      invLocalOnly,
      { ...invPreCutoff, isPaid: true, paidFlag: true, paidAmountBani: '10000', remainingBani: '0', classification: 'PAID' }
    ]);

    // Post-anchor portal-paid invoice MUST lock Undo
    expect(() => ledger.reverseAdvanceAllocation(aPortalPaid.id)).toThrow(
      /achitată pe portal.*(Confirmă sold|Actualizează soldul)/i
    );

    // Pre-anchor allocation (Feb <= 2026-03-31) with NO external portal upload STILL allows safe Undo (balance unchanged)
    const balBeforePreUndo = ledger.getAdvanceSource(src.id)!.remainingBani;
    const preUndone = ledger.reverseAdvanceAllocation(aPreCutoff.id, 'Curățare pre-reper');
    expect(preUndone.allocation.status).toBe('reversed');
    expect(preUndone.source.remainingBani).toBe(balBeforePreUndo);

    // Local-only unpaid allocation STILL allows safe Undo and restores balance
    const balBeforeLocalUndo = BigInt(ledger.getAdvanceSource(src.id)!.remainingBani);
    const localUndone = ledger.reverseAdvanceAllocation(aLocalOnly.id, 'Corecție locală');
    expect(localUndone.allocation.status).toBe('reversed');
    expect(BigInt(localUndone.source.remainingBani)).toBe(balBeforeLocalUndo + 10000n);

    ledger.close();
  });
});

describe('6. Model B exact Titu math, manual-only control & partial-advance net amount in portalAlreadyPaidCashierOnly', () => {
  it('reproduces exact Titu math (2.599,65 - 1.623,29 = 976,36 RON), manual-only control, and pre-cutoff Undo invariance', () => {
    const { ledger } = seedStore('titu-exact');
    const srcInv = makeInv('101', '900', '617099', {
      isPaid: true,
      paidFlag: true,
      paidAmountBani: '617099',
      remainingBani: '0',
      classification: 'PAID',
      issueDate: '2025-06-05'
    });
    const feb = makeInv('101', '901', '10153', { issueDate: '2026-02-10' });
    const mar = makeInv('101', '902', '51097', { issueDate: '2026-03-12' });
    const apr = makeInv('101', '903', '113720', { issueDate: '2026-04-15' });
    const mai = makeInv('101', '904', '22004', { issueDate: '2026-05-25' });
    const octPaid = makeInv('101', '905', '3820', {
      isPaid: true,
      paidFlag: true,
      paidAmountBani: '3820',
      remainingBani: '0',
      classification: 'PAID',
      issueDate: '2026-10-15'
    });
    const nov = makeInv('101', '906', '7670', { issueDate: '2026-11-12' });
    const dec = makeInv('101', '907', '15115', { issueDate: '2026-12-11' });
    // Total post-cutoff: 113720 + 22004 + 3820 + 7670 + 15115 = 162329 (1.623,29 RON)
    ledger.replaceInvoicesForAccount('acc_1', [srcInv, feb, mar, apr, mai, octPaid, nov, dec]);

    const src = ledger.createAdvanceSource({
      portalAccountId: 'acc_1',
      consumptionId: '101',
      providerName: srcInv.providerName,
      sourceKind: 'invoice_paid',
      sourceInvoiceRecordId: srcInv.id,
      initialAmountBani: '617099'
    });

    // Manual-only control: syncing a new invoice NEVER auto-deducts from advance
    const janNext = makeInv('101', '908', '5000', { issueDate: '2027-01-10' });
    ledger.replaceInvoicesForAccount('acc_1', [srcInv, feb, mar, apr, mai, octPaid, nov, dec, janNext]);
    expect(ledger.getAdvanceSource(src.id)!.remainingBani).toBe('617099');
    expect(ledger.listAdvanceAllocations({ advanceSourceId: src.id })).toHaveLength(0);

    const aFeb = ledger.allocateAdvanceToInvoice({
      advanceSourceId: src.id,
      targetInvoiceRecordId: feb.id,
      allocatedBani: '10153'
    }).allocation;
    ledger.allocateAdvanceToInvoice({
      advanceSourceId: src.id,
      targetInvoiceRecordId: mar.id,
      allocatedBani: '51097'
    });
    ledger.allocateAdvanceToInvoice({
      advanceSourceId: src.id,
      targetInvoiceRecordId: apr.id,
      allocatedBani: '113720'
    });
    ledger.allocateAdvanceToInvoice({
      advanceSourceId: src.id,
      targetInvoiceRecordId: mai.id,
      allocatedBani: '22004'
    });
    ledger.allocateAdvanceToInvoice({
      advanceSourceId: src.id,
      targetInvoiceRecordId: nov.id,
      allocatedBani: '7670'
    });
    ledger.allocateAdvanceToInvoice({
      advanceSourceId: src.id,
      targetInvoiceRecordId: dec.id,
      allocatedBani: '15115'
    });

    const cp = ledger.recordAdvanceCheckpoint({
      advanceSourceId: src.id,
      cutoffMode: 'cutoff_date',
      effectiveDate: '2026-03-31',
      confirmedBalanceBani: '259965',
      note: 'Tabel contabilitate 31.03.2026'
    });
    expect(cp.source.initialAmountBani).toBe('617099'); // Immutable!
    expect(cp.source.remainingBani).toBe('101456'); // 259965 - (113720 + 22004 + 7670 + 15115)

    const adj = ledger.recordAdvanceAdjustment({
      advanceSourceId: src.id,
      effectiveDate: '2026-10-15',
      deltaBani: '-3820',
      linkedInvoiceRecordId: octPaid.id
    });
    // Exact Titu balance: 2.599,65 - 1.623,29 = 976,36 RON (97636 bani)
    expect(adj.source.remainingBani).toBe('97636');

    // Reversing pre-cutoff Feb allocation leaves EXACTLY 976,36 RON
    const afterPreUndo = ledger.reverseAdvanceAllocation(aFeb.id);
    expect(afterPreUndo.source.remainingBani).toBe('97636');
    expect(afterPreUndo.source.initialAmountBani).toBe('617099');

    ledger.close();
  });

  it('uses net amount (not gross) in portalAlreadyPaidCashierOnly for partially-covered advance invoices', async () => {
    const { dir, ledger } = seedStore('portal-paid-net');
    const partialBill = makeInv('101', '950', '40000', { issueDate: '2026-11-10' });
    const fullBill = makeInv('101', '951', '12000', { issueDate: '2026-11-15' });
    ledger.replaceInvoicesForAccount('acc_1', [partialBill, fullBill]);

    const src = ledger.createAdvanceSource({
      portalAccountId: 'acc_1',
      consumptionId: '101',
      providerName: 'ENGIE ROMANIA S.A.',
      providerCif: 'RO13093222',
      sourceKind: 'manual_credit',
      initialAmountBani: '50000'
    });
    ledger.allocateAdvanceToInvoice({
      advanceSourceId: src.id,
      targetInvoiceRecordId: partialBill.id,
      allocatedBani: '15000' // 150 RON advance -> 250 RON net paid by bank
    });
    ledger.allocateAdvanceToInvoice({
      advanceSourceId: src.id,
      targetInvoiceRecordId: fullBill.id,
      allocatedBani: '12000' // 100% covered by advance -> 0 RON cash paid
    });

    const { orchestrator } = makeOrchestrator(dir, ledger, {
      verifyInvoicePaidWithProof: async () => ({
        isPaid: true,
        documentsBlobId: 'blob_portal_existing_950'
      })
    });

    const res = await orchestrator.portalAlreadyPaidCashierOnly(partialBill.id);
    expect(res.transfer.amountBani).toBe('25000'); // Net 250,00 RON, NOT gross 400,00 RON!
    expect(res.whatsappMessageText).toContain('250,00 RON');
    expect(res.whatsappMessageText).not.toContain('400,00 RON');

    // ReportsService reflects 250 cash + 150 advance = 400 total (zero double-counting!)
    const reports = new ReportsService({ ledger });
    const rep = reports.generateReport({ axis: 'invoice_month', year: 2026, month: '2026-11' });
    const row = rep.rows.find((r) => r.invoiceRecordId === partialBill.id)!;
    expect(row.paidToConferenceBani).toBe('25000');
    expect(row.coveredByAdvanceBani).toBe('15000');
    expect(row.unpaidBani).toBe('0');

    // 100% advance-covered invoice must NOT create a bogus full-gross cashier transfer
    await expect(orchestrator.portalAlreadyPaidCashierOnly(fullBill.id)).rejects.toThrow(
      /acoperită integral din avans/i
    );

    ledger.close();
  });

  it('keeps explicit wildcard invoice_paid sources truly wildcard (no provider_cif leak on create, update, or v12->v13 migration)', () => {
    const { dir, ledger } = seedStore('wildcard-no-cif-leak');
    const srcInv = makeInv('101', 'SRC-WILD-1', '50000', {
      providerName: 'ENGIE ROMANIA S.A.',
      cif: 'RO13093222',
      isPaid: true,
      issueDate: '2026-06-01'
    });
    const srcInv2 = makeInv('101', 'SRC-DED-2', '20000', {
      providerName: 'ENGIE ROMANIA S.A.',
      cif: 'RO13093222',
      isPaid: true,
      issueDate: '2026-07-01'
    });
    const waterInv = makeInv('101', 'WATER-WILD-1', '10000', {
      providerName: 'APA NOVA S.A.',
      cif: 'RO12276949',
      isPaid: false,
      issueDate: '2026-11-10'
    });
    const noCifInv = makeInv('101', 'NOCIF-WILD-1', '5000', {
      providerName: 'ENGIE ROMANIA S.A.',
      cif: '',
      isPaid: false,
      issueDate: '2026-11-12'
    });
    ledger.replaceInvoicesForAccount('acc_1', [srcInv, srcInv2, waterInv, noCifInv]);

    // 1. Create explicit wildcard invoice_paid source (allowAnyProvider: true)
    const wildcard = ledger.createAdvanceSource({
      portalAccountId: 'acc_1',
      consumptionId: '101',
      sourceKind: 'invoice_paid',
      sourceInvoiceRecordId: srcInv.id,
      providerName: '',
      allowAnyProvider: true,
      initialAmountBani: '50000'
    });
    expect(wildcard.providerName).toBe('');
    expect(wildcard.providerCif).toBeNull();
    expect(doesAdvanceSourceMatchProvider(wildcard, waterInv).matches).toBe(true);
    expect(doesAdvanceSourceMatchProvider(wildcard, noCifInv).matches).toBe(true);

    // Allocating to Water and to no-CIF invoice succeeds!
    ledger.allocateAdvanceToInvoice({
      advanceSourceId: wildcard.id,
      targetInvoiceRecordId: waterInv.id,
      allocatedBani: '10000'
    });
    ledger.allocateAdvanceToInvoice({
      advanceSourceId: wildcard.id,
      targetInvoiceRecordId: noCifInv.id,
      allocatedBani: '5000'
    });

    // 2. Updating a dedicated source to wildcard (providerName: '') clears providerCif too
    const dedicated = ledger.createAdvanceSource({
      portalAccountId: 'acc_1',
      consumptionId: '101',
      sourceKind: 'invoice_paid',
      sourceInvoiceRecordId: srcInv2.id,
      initialAmountBani: '20000'
    });
    expect(dedicated.providerCif).toBe('RO13093222');
    const cleared = ledger.updateAdvanceSource({
      advanceSourceId: dedicated.id,
      providerName: '',
      allowAnyProvider: true
    });
    expect(cleared.providerName).toBe('');
    expect(cleared.providerCif).toBeNull();

    ledger.close();

    // 3. Re-test v12 -> v13 backfill directly: wildcard stays NULL, dedicated gets backfilled
    const db = new DatabaseSync(join(dir, 'ledger.sqlite'));
    db.prepare(
      `UPDATE advance_sources SET provider_name = '', provider_cif = NULL WHERE id = ?`
    ).run(wildcard.id);
    db.prepare(
      `UPDATE advance_sources SET provider_name = 'ENGIE ROMANIA S.A.', provider_cif = NULL WHERE id = ?`
    ).run(dedicated.id);
    db.exec('PRAGMA user_version = 12;');
    applyLedgerMigrations(db, 12);
    const uv = db.prepare('PRAGMA user_version;').get() as { user_version: number };
    expect(uv.user_version).toBe(13);
    const migratedWildcard = db
      .prepare('SELECT provider_name, provider_cif FROM advance_sources WHERE id = ?')
      .get(wildcard.id) as { provider_name: string; provider_cif: string | null };
    const migratedDedicated = db
      .prepare('SELECT provider_name, provider_cif FROM advance_sources WHERE id = ?')
      .get(dedicated.id) as { provider_name: string; provider_cif: string | null };
    expect(migratedWildcard.provider_name).toBe('');
    expect(migratedWildcard.provider_cif).toBeNull();
    expect(migratedDedicated.provider_name).toBe('ENGIE ROMANIA S.A.');
    expect(migratedDedicated.provider_cif).toBe('RO13093222');
    db.close();
  });

  it('rejects manual_credit advances without provider unless allowAnyProvider is explicitly true (schema + store + CIF lookup)', () => {
    const { ledger } = seedStore('manual-provider-required');
    const waterInv = makeInv('101', 'W-REQ-1', '10000', {
      providerName: 'APA NOVA S.A.',
      cif: 'RO12276949',
      isPaid: false,
      issueDate: '2026-11-10'
    });
    const gasInv = makeInv('101', 'G-REQ-1', '6000', {
      providerName: 'ENGIE ROMANIA S.A.',
      cif: 'RO13093222',
      isPaid: false,
      issueDate: '2026-11-12'
    });
    ledger.replaceInvoicesForAccount('acc_1', [waterInv, gasInv]);

    // 1. Schema rejects manual advance without provider and without allowAnyProvider
    expect(
      CreateAdvanceSourceSchema.safeParse({
        portalAccountId: 'acc_1',
        consumptionId: '101',
        sourceKind: 'manual_credit',
        providerName: '',
        initialAmountBani: '50000'
      }).success
    ).toBe(false);

    // 2. LedgerStore rejects direct call without provider and without allowAnyProvider
    expect(() =>
      ledger.createAdvanceSource({
        portalAccountId: 'acc_1',
        consumptionId: '101',
        sourceKind: 'manual_credit',
        providerName: '',
        initialAmountBani: '50000'
      })
    ).toThrow(/furnizor|Valabil pentru orice furnizor/i);

    // 3. Explicit provider locks the manual advance (and auto-attaches unique matching CIF!)
    const gasManual = ledger.createAdvanceSource({
      portalAccountId: 'acc_1',
      consumptionId: '101',
      sourceKind: 'manual_credit',
      providerName: 'ENGIE ROMANIA S.A.',
      initialAmountBani: '50000'
    });
    expect(gasManual.providerCif).toBe('13093222');
    expect(() =>
      ledger.allocateAdvanceToInvoice({
        advanceSourceId: gasManual.id,
        targetInvoiceRecordId: waterInv.id,
        allocatedBani: '10000'
      })
    ).toThrow(/Furnizor diferit/i);
    const okGas = ledger.allocateAdvanceToInvoice({
      advanceSourceId: gasManual.id,
      targetInvoiceRecordId: gasInv.id,
      allocatedBani: '6000'
    });
    expect(okGas.source.remainingBani).toBe('44000');

    // 4. Clearing provider via updateAdvanceSource without allowAnyProvider is rejected
    expect(
      UpdateAdvanceSourceSchema.safeParse({
        advanceSourceId: gasManual.id,
        providerName: ''
      }).success
    ).toBe(false);
    expect(() =>
      ledger.updateAdvanceSource({
        advanceSourceId: gasManual.id,
        providerName: ''
      })
    ).toThrow(/furnizor|Valabil pentru orice furnizor/i);

    // 5. Explicit allowAnyProvider: true permits both Water and Gas
    const universal = ledger.createAdvanceSource({
      portalAccountId: 'acc_1',
      consumptionId: '101',
      sourceKind: 'manual_credit',
      providerName: '',
      allowAnyProvider: true,
      initialAmountBani: '50000'
    });
    expect(universal.providerName).toBe('');
    expect(universal.providerCif).toBeNull();
    const afterWater = ledger.allocateAdvanceToInvoice({
      advanceSourceId: universal.id,
      targetInvoiceRecordId: waterInv.id,
      allocatedBani: '10000'
    });
    expect(afterWater.source.remainingBani).toBe('40000');

    ledger.close();
  });

  it('reconciles stuck pending_uncertain portal uploads on sync AND via read-only verifyAdvancePortalProof', async () => {
    const { dir, ledger } = seedStore('pending-uncertain-reconcile');
    const invAutoHeal = makeInv('101', 'UNC-SYNC-1', '15000', { issueDate: '2026-11-10' });
    const invVerifyOk = makeInv('101', 'UNC-VER-OK', '12000', { issueDate: '2026-11-12' });
    const invVerifyMissing = makeInv('101', 'UNC-VER-MISS', '9000', { issueDate: '2026-11-14' });
    const invVerifyPaidNoDoc = makeInv('101', 'UNC-VER-NODOC', '8000', { issueDate: '2026-11-16' });
    ledger.replaceInvoicesForAccount('acc_1', [
      invAutoHeal,
      invVerifyOk,
      invVerifyMissing,
      invVerifyPaidNoDoc
    ]);

    const src = ledger.createAdvanceSource({
      portalAccountId: 'acc_1',
      consumptionId: '101',
      sourceKind: 'manual_credit',
      providerName: 'ENGIE ROMANIA S.A.',
      providerCif: 'RO13093222',
      initialAmountBani: '100000'
    });

    const aAutoHeal = ledger.allocateAdvanceToInvoice({
      advanceSourceId: src.id,
      targetInvoiceRecordId: invAutoHeal.id,
      allocatedBani: '15000'
    }).allocation;
    const aVerifyOk = ledger.allocateAdvanceToInvoice({
      advanceSourceId: src.id,
      targetInvoiceRecordId: invVerifyOk.id,
      allocatedBani: '12000'
    }).allocation;
    const aVerifyMissing = ledger.allocateAdvanceToInvoice({
      advanceSourceId: src.id,
      targetInvoiceRecordId: invVerifyMissing.id,
      allocatedBani: '9000'
    }).allocation;
    const aVerifyPaidNoDoc = ledger.allocateAdvanceToInvoice({
      advanceSourceId: src.id,
      targetInvoiceRecordId: invVerifyPaidNoDoc.id,
      allocatedBani: '8000'
    }).allocation;

    for (const inv of [invAutoHeal, invVerifyOk, invVerifyMissing, invVerifyPaidNoDoc]) {
      ledger.markAdvanceAllocationsPortalUploadPending({
        targetInvoiceRecordId: inv.id,
        startedAt: '2026-12-29T10:00:00.000Z'
      });
    }

    // 1. Sync auto-heals invAutoHeal once portal reports isPaid + documentsBlobId
    ledger.replaceInvoicesForAccount('acc_1', [
      { ...invAutoHeal, isPaid: true, classification: 'PAID', documentsBlobId: 'blob_sync_777' },
      invVerifyOk,
      invVerifyMissing,
      invVerifyPaidNoDoc
    ]);
    const healedAlloc = ledger.listAdvanceAllocations({
      targetInvoiceRecordId: invAutoHeal.id
    })[0]!;
    expect(healedAlloc.portalUploadState).toBe('confirmed');
    expect(healedAlloc.portalBlobId).toBe('blob_sync_777');
    expect(ledger.getInvoiceByRecordId(invAutoHeal.id)?.advancePortalUploadState).toBe('confirmed');
    // Balance stays accurate (no double deduction) and Undo remains locked because confirmed!
    expect(ledger.getAdvanceSource(src.id)?.remainingBani).toBe('56000');
    expect(() => ledger.reverseAdvanceAllocation(aAutoHeal.id)).toThrow(/confirmată pe portal/i);

    // A missing invoice is not evidence that its proof was never received.
    for (const response of [
      { found: false, isPaid: false, documentsBlobId: null },
      { isPaid: false, documentsBlobId: null },
      { found: true, isPaid: false, documentsBlobId: 'pending-document' }
    ]) {
      const probe = makeOrchestrator(dir, ledger, {
        verifyInvoicePaidWithProof: async () => response
      });
      const result = await probe.orchestrator.verifyAdvancePortalProof(invVerifyMissing.id);
      expect(result.outcome).toBe('inconclusive');
      expect(ledger.getInvoiceByRecordId(invVerifyMissing.id)?.advancePortalUploadState).toBe(
        'pending_uncertain'
      );
      expect(() => ledger.reverseAdvanceAllocation(aVerifyMissing.id)).toThrow(/incertă/i);
      expect(ledger.getAdvanceSource(src.id)?.remainingBani).toBe('56000');
    }

    // A matching invoice row permits a definitive check.
    const responses = new Map<string, { isPaid: boolean; documentsBlobId: string | null }>([
      [invVerifyOk.invoiceId, { isPaid: true, documentsBlobId: 'blob_ver_888' }],
      [invVerifyMissing.invoiceId, { isPaid: false, documentsBlobId: null }],
      [invVerifyPaidNoDoc.invoiceId, { isPaid: true, documentsBlobId: null }]
    ]);
    const uploadSpy = vi.fn();
    const { orchestrator } = makeOrchestrator(dir, ledger, {
      verifyInvoicePaidWithProof: async (_acc, _pw, _cid, invoiceId) => {
        const match = responses.get(invoiceId);
        return match
          ? { ...match, found: true }
          : { found: false, isPaid: false, documentsBlobId: null };
      },
      uploadPaymentProof: uploadSpy
    });

    // 2a. Confirmed on portal -> clears pending_uncertain to confirmed, marks paid, stays locked
    const okRes = await orchestrator.verifyAdvancePortalProof(invVerifyOk.id);
    expect(okRes.outcome).toBe('confirmed');
    expect(ledger.getInvoiceByRecordId(invVerifyOk.id)?.advancePortalUploadState).toBe('confirmed');
    expect(ledger.getInvoiceByRecordId(invVerifyOk.id)?.isPaid).toBe(true);
    expect(() => ledger.reverseAdvanceAllocation(aVerifyOk.id)).toThrow(/confirmată pe portal/i);

    // 2b. Invoice explicitly found unpaid without a document -> local Undo is safe.
    const missRes = await orchestrator.verifyAdvancePortalProof(invVerifyMissing.id);
    expect(missRes.outcome).toBe('not_found_on_portal');
    expect(ledger.getInvoiceByRecordId(invVerifyMissing.id)?.advancePortalUploadState ?? null).toBeNull();
    const afterUndo = ledger.reverseAdvanceAllocation(aVerifyMissing.id);
    expect(afterUndo.allocation.status).toBe('reversed');
    expect(afterUndo.source.remainingBani).toBe('65000');

    // 2c. Paid without proof -> honest warning, does NOT falsely mark confirmed
    const noDocRes = await orchestrator.verifyAdvancePortalProof(invVerifyPaidNoDoc.id);
    expect(noDocRes.outcome).toBe('paid_without_proof');
    expect(ledger.getInvoiceByRecordId(invVerifyPaidNoDoc.id)?.advancePortalUploadState).toBe(
      'pending_uncertain'
    );
    expect(() => ledger.reverseAdvanceAllocation(aVerifyPaidNoDoc.id)).toThrow(/incertă/i);

    // Strictly read-only: NEVER uploads or creates transfers
    expect(uploadSpy).not.toHaveBeenCalled();
    expect(ledger.listTransfers()).toHaveLength(0);

    ledger.close();
  });
});
