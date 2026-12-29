/**
 * Milestone 2 (Etapa 3) comprehensive test suite:
 * - SQLite v10 -> v11 migration (`advance_sources`, `advance_allocations`)
 * - Atomic `LedgerStore` advance creation, sequential deduction, guards & Undo lock
 * - Persistence across `replaceInvoicesForAccount` & conflict flags
 * - `PaymentOrchestrator` full-advance hard-block & partial-advance net George payment
 * - `ReportsService` zero double-counting & CSV `Acoperit din avans (RON)`
 * - Backup V2 export/restore roundtrip & anti-overallocation guard
 * - SSR checks for `AlocaAvansModal`, `FacturiScreen`, `SafetyCard`, and `RaportModal`
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getInvoiceAdvanceCoveredBani,
  getInvoiceNetToPayBani,
  isInvoiceFullyCoveredByAdvance,
  isInvoicePartiallyCoveredByAdvance,
  parseRonInputToBani
} from '../src/shared/advance';
import { evaluateCashierRequestEligibility } from '../src/shared/cashier-request';
import { MUNTENIA_CONFERENCE_BENEFICIARY, MUNTENIA_CONFERENCE_IBAN } from '../src/shared/iban';
import {
  AllocateAdvanceBatchSchema,
  IPC_CHANNELS,
  UpdateAdvanceSourceSchema,
  UpdateSettingsSchema
} from '../src/shared/ipc-contracts';
import type {
  AdvanceAllocation,
  AdvanceSource,
  ChurchLocation,
  DashboardSnapshot,
  InvoiceRecord,
  MonthlyCommunityReport
} from '../src/shared/types';
import { ManualAttachAdapter } from '../src/main/adapters/bank/manual-attach';
import { SelectorManifestService } from '../src/main/browser/selector-manifest';
import { PaymentOrchestrator, ReportsService } from '../src/main/core';
import { registerIpcHandlers, type IpcHandlerDeps } from '../src/main/ipc/handlers';
import type {
  BackupPayloadV2,
  IBcrGeorgeAdapter,
  IManualAttachAdapter,
  IPortalAdapter,
  ISecretVault,
  IWhatsAppMessenger
} from '../src/main/interfaces';
import { applyLedgerMigrations, LATEST_SCHEMA_VERSION } from '../src/main/storage/ledger-schema';
import { ArchiveFs, BackupCrypto, LedgerStore } from '../src/main/storage';
import { AlocaAvansModal } from '../src/renderer/src/components/AlocaAvansModal';
import { RaportModal } from '../src/renderer/src/components/RaportModal';
import { SafetyCard } from '../src/renderer/src/components/SafetyCard';
import { FacturiScreen } from '../src/renderer/src/screens/FacturiScreen';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `munpay-adv-${prefix}-`));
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
  ledger.upsertLocationFromSync({
    portalAccountId: 'acc_1',
    consumptionId: '102',
    name: 'Biserica Sud',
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
  return {
    id: `acc_1:${consumptionId}:${invoiceId}`,
    portalAccountId: 'acc_1',
    consumptionId,
    invoiceId,
    locationName: consumptionId === '102' ? 'Biserica Sud' : 'Biserica Nord',
    providerName: 'ENGIE EXEMPLU SA',
    cif: 'RO123456',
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

describe('Pure advance helpers', () => {
  it('parses Romanian and dot-decimal RON inputs accurately without float coercion', () => {
    expect(parseRonInputToBani('150,50')).toBe(15050n);
    expect(parseRonInputToBani('1.250,00')).toBe(125000n);
    expect(parseRonInputToBani('150.5')).toBe(15050n);
    expect(parseRonInputToBani('200 RON')).toBe(20000n);
    expect(parseRonInputToBani('0')).toBe(0n);
    expect(parseRonInputToBani('-10')).toBeNull();
    expect(parseRonInputToBani('12,345')).toBeNull();
    expect(parseRonInputToBani('abc')).toBeNull();
  });

  it('computes net to pay and full/partial coverage flags cleanly', () => {
    const partial = makeInv('101', '1', '30000', { advanceCoveredBani: '12000' });
    expect(getInvoiceAdvanceCoveredBani(partial)).toBe(12000n);
    expect(getInvoiceNetToPayBani(partial)).toBe(18000n);
    expect(isInvoicePartiallyCoveredByAdvance(partial)).toBe(true);
    expect(isInvoiceFullyCoveredByAdvance(partial)).toBe(false);

    const full = makeInv('101', '2', '12000', { advanceCoveredBani: '12000' });
    expect(getInvoiceNetToPayBani(full)).toBe(0n);
    expect(isInvoiceFullyCoveredByAdvance(full)).toBe(true);
    expect(isInvoicePartiallyCoveredByAdvance(full)).toBe(false);

    // Cashier request eligibility honors net amount & blocks fully covered
    const loc: ChurchLocation = {
      portalAccountId: 'acc_1',
      consumptionId: '101',
      name: 'Biserica Nord',
      iban: MUNTENIA_CONFERENCE_IBAN,
      payEnabled: true,
      payOpEnabled: false,
      rule: 'BANK_TRANSFER',
      cashierName: 'Fr. Test',
      cashierPhoneE164: '+40740111222',
      formality: 'tu',
      sendReimbursementTemplate: false,
      dashboardBalanceBani: '0',
      computedBalanceBani: '0',
      balanceReconciled: true,
      lastSyncAt: null,
      updatedAt: '2026-12-28T10:00:00.000Z'
    };
    const eligFull = evaluateCashierRequestEligibility(full, loc, null, []);
    expect(eligFull.eligible).toBe(false);
    expect(eligFull.hardBlocks.some((h) => h.includes('acoperită integral din avans'))).toBe(true);

    const eligPartial = evaluateCashierRequestEligibility(partial, loc, null, []);
    expect(eligPartial.eligible).toBe(true);
    expect(eligPartial.requestedBani).toBe('18000');
  });
});

describe('SQLite v10 -> v11 migration & atomic LedgerStore advance ledger', () => {
  it('migrates v10 to v12 adding advance_sources, advance_allocations portal cols, and advance_reconciliations', () => {
    const dir = makeTempDir('mig-v12');
    const db = new DatabaseSync(join(dir, 'ledger.sqlite'), { readBigInts: true });
    applyLedgerMigrations(db, 0);
    db.exec(
      'DROP TABLE IF EXISTS advance_reconciliations; DROP TABLE IF EXISTS advance_allocations; DROP TABLE IF EXISTS advance_sources;'
    );
    db.exec('PRAGMA user_version = 10;');

    applyLedgerMigrations(db, 10);
    const ver = db.prepare('PRAGMA user_version;').get() as { user_version: bigint };
    const tables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>
    ).map((t) => t.name);
    const allocCols = (
      db.prepare('PRAGMA table_info(advance_allocations)').all() as Array<{ name: string }>
    ).map((c) => c.name);

    expect(LATEST_SCHEMA_VERSION).toBe(13);
    expect(Number(ver.user_version)).toBe(13);
    expect(tables).toContain('advance_sources');
    expect(tables).toContain('advance_allocations');
    expect(tables).toContain('advance_reconciliations');
    expect(allocCols).toContain('portal_blob_id');
    expect(allocCols).toContain('portal_verified_at');
    expect(allocCols).toContain('portal_proof_rel_path');
    db.close();
  });

  it('supports sequential multi-invoice deduction, guards, sync persistence, conflict flags, and locked Undo', () => {
    const { ledger } = seedStore('crud');
    const paidSrc = makeInv('101', '10', '50000', {
      isPaid: true,
      paidFlag: true,
      paidAmountBani: '50000',
      remainingBani: '0',
      classification: 'PAID',
      issueDate: '2026-10-01'
    });
    const invA = makeInv('101', '11', '20000', { issueDate: '2026-11-01' });
    const invB = makeInv('101', '12', '40000', { issueDate: '2026-12-01' });
    const invOtherChurch = makeInv('102', '13', '10000', { issueDate: '2026-12-01' });
    ledger.replaceInvoicesForAccount('acc_1', [paidSrc, invA, invB, invOtherChurch]);

    // Reject exceeding paid source sumaBani
    expect(() =>
      ledger.createAdvanceSource({
        portalAccountId: 'acc_1',
        consumptionId: '101',
        providerName: paidSrc.providerName,
        sourceKind: 'invoice_paid',
        sourceInvoiceRecordId: paidSrc.id,
        initialAmountBani: '50001'
      })
    ).toThrow(/depăși/);

    const src = ledger.createAdvanceSource({
      portalAccountId: 'acc_1',
      consumptionId: '101',
      providerName: paidSrc.providerName,
      sourceKind: 'invoice_paid',
      sourceInvoiceRecordId: paidSrc.id,
      initialAmountBani: '50000',
      note: 'Avans gaze octombrie'
    });
    expect(src.remainingBani).toBe('50000');

    // Reject duplicate active source for same paid invoice
    expect(() =>
      ledger.createAdvanceSource({
        portalAccountId: 'acc_1',
        consumptionId: '101',
        sourceKind: 'invoice_paid',
        sourceInvoiceRecordId: paidSrc.id,
        initialAmountBani: '10000'
      })
    ).toThrow(/deja înregistrată/);

    // Reject cross-location allocation & self-allocation
    expect(() =>
      ledger.allocateAdvanceToInvoice({
        advanceSourceId: src.id,
        targetInvoiceRecordId: invOtherChurch.id,
        allocatedBani: '5000'
      })
    ).toThrow(/altei biserici/);
    expect(() =>
      ledger.allocateAdvanceToInvoice({
        advanceSourceId: src.id,
        targetInvoiceRecordId: paidSrc.id,
        allocatedBani: '5000'
      })
    ).toThrow(/asupra ei înseși/);

    // Full cover on invA (200 RON) -> remaining advance 300 RON
    const rA = ledger.allocateAdvanceToInvoice({
      advanceSourceId: src.id,
      targetInvoiceRecordId: invA.id,
      allocatedBani: '20000'
    });
    expect(rA.source.remainingBani).toBe('30000');
    expect(ledger.getInvoiceByRecordId(invA.id)?.netToPayBani).toBe('0');

    // Reject allocating more than remaining advance (350 > 300)
    expect(() =>
      ledger.allocateAdvanceToInvoice({
        advanceSourceId: src.id,
        targetInvoiceRecordId: invB.id,
        allocatedBani: '35000'
      })
    ).toThrow(/insuficient/);

    // Partial cover on invB (300 of 400 RON) -> remaining advance 0, invB net = 100 RON
    const rB = ledger.allocateAdvanceToInvoice({
      advanceSourceId: src.id,
      targetInvoiceRecordId: invB.id,
      allocatedBani: '30000'
    });
    expect(rB.source.remainingBani).toBe('0');
    expect(ledger.getInvoiceByRecordId(invB.id)?.advanceCoveredBani).toBe('30000');
    expect(ledger.getInvoiceByRecordId(invB.id)?.netToPayBani).toBe('10000');

    // Survives replaceInvoicesForAccount portal re-sync
    ledger.replaceInvoicesForAccount('acc_1', [paidSrc, invA, invB, invOtherChurch]);
    expect(ledger.getInvoiceByRecordId(invA.id)?.advanceCoveredBani).toBe('20000');
    expect(ledger.getInvoiceByRecordId(invB.id)?.netToPayBani).toBe('10000');

    // Detects over-allocation when portal lowers remainingBani below allocated advance
    ledger.replaceInvoicesForAccount('acc_1', [
      paidSrc,
      invA,
      makeInv('101', '12', '25000', { issueDate: '2026-12-01' }),
      invOtherChurch
    ]);
    expect(ledger.getInvoiceByRecordId(invB.id)?.advanceOverAllocated).toBe(true);

    // Detects portal-paid conflict when portal marks covered invoice PAID without local transfer
    ledger.replaceInvoicesForAccount('acc_1', [
      paidSrc,
      makeInv('101', '11', '20000', {
        issueDate: '2026-11-01',
        isPaid: true,
        paidFlag: true,
        paidAmountBani: '20000',
        remainingBani: '0',
        classification: 'PAID'
      }),
      invB,
      invOtherChurch
    ]);
    expect(ledger.getInvoiceByRecordId(invA.id)?.advancePortalPaidConflict).toBe(true);

    // Undo MUST be locked once target invoice is marked paid on portal (post-anchor)
    expect(() => ledger.reverseAdvanceAllocation(rA.allocation.id, 'Test undo')).toThrow(
      /achitată pe portal/
    );

    // Auditable local Undo succeeds when target invoice is unpaid and has no active transfer
    ledger.replaceInvoicesForAccount('acc_1', [paidSrc, invA, invB, invOtherChurch]);
    const undone = ledger.reverseAdvanceAllocation(rA.allocation.id, 'Test undo');
    expect(undone.allocation.status).toBe('reversed');
    expect(undone.source.remainingBani).toBe('20000');

    // Undo MUST be blocked when target invoice has an active transfer
    ledger.createTransfer({
      id: 'tr_lock_b',
      batchId: null,
      portalAccountId: 'acc_1',
      consumptionId: '101',
      invoiceId: '12',
      invoiceNumber: invB.invoiceNumber,
      locationName: invB.locationName,
      providerName: invB.providerName,
      issueDate: invB.issueDate,
      amountBani: '10000',
      sourceIban: 'RO49AAAA1B31007593840000',
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: invB.referintaConferinta,
      referenceCompacted: false,
      status: 'AWAITING_BIOMETRIC_PAY'
    });
    expect(() => ledger.reverseAdvanceAllocation(rB.allocation.id)).toThrow(/transfer bancar activ/);

    ledger.close();
  });
});

describe('PaymentOrchestrator, ReportsService & Backup V2 integration', () => {
  it('hard-blocks full-advance invoice and prepares exact netToPayBani for partial-advance invoice', async () => {
    const { ledger } = seedStore('orch');
    const invFull = makeInv('101', '21', '15000');
    const invPart = makeInv('101', '22', '40000');
    ledger.replaceInvoicesForAccount('acc_1', [invFull, invPart]);

    const src = ledger.createAdvanceSource({
      portalAccountId: 'acc_1',
      consumptionId: '101',
      providerName: invFull.providerName,
      sourceKind: 'manual_credit',
      initialAmountBani: '25000'
    });
    ledger.allocateAdvanceToInvoice({
      advanceSourceId: src.id,
      targetInvoiceRecordId: invFull.id,
      allocatedBani: '15000'
    });
    ledger.allocateAdvanceToInvoice({
      advanceSourceId: src.id,
      targetInvoiceRecordId: invPart.id,
      allocatedBani: '10000'
    });

    const manifest = new SelectorManifestService({
      bundledManifestPath: join(process.cwd(), 'selectors/muntenia-v1.json')
    });
    const verifyLive = vi.fn().mockResolvedValue({
      isPaid: false,
      documentsBlobId: null,
      found: true,
      remainingBani: '40000', // gross remaining reported by portal!
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      currencyId: 'RON',
      paymentStatus: 0
    });
    const orch = new PaymentOrchestrator({
      ledger,
      vault: {
        getGeorgeUserId: () => '123456',
        getPortalPassword: () => 'synth-pass'
      } as unknown as ISecretVault,
      archiveFs: {} as never,
      pdfVerifier: {} as never,
      portalAdapter: { verifyInvoicePaidWithProof: verifyLive } as unknown as IPortalAdapter,
      georgeAdapter: {
        openBankSession: vi.fn().mockRejectedValue(new Error('STOP_AFTER_PREFLIGHT'))
      } as unknown as IBcrGeorgeAdapter,
      manualAttachAdapter: {} as IManualAttachAdapter,
      whatsappMessenger: {} as IWhatsAppMessenger,
      selectorManifest: manifest,
      redactor: { record: () => {}, redactString: (s: string) => s, buildReport: () => ({ redactedText: '' }) } as never
    });

    const [fullPreview] = orch.prepareBatch([invFull.id]);
    expect(fullPreview!.hardBlocks.some((b) => b.includes('acoperită integral din avans'))).toBe(true);

    const [partPreview] = orch.prepareBatch([invPart.id]);
    expect(partPreview!.hardBlocks).toEqual([]);
    expect(partPreview!.amountBani).toBe('30000'); // net = 400 - 100
    expect(partPreview!.invoiceRemainingBani).toBe('40000');
    expect(partPreview!.advanceCoveredBani).toBe('10000');
    expect(partPreview!.minorNotes?.some((n) => n.includes('300,00 RON'))).toBe(true);

    // Live portal verification compares against gross invoiceRemainingBani (40000), not net (30000)
    await expect(
      orch.startBatch({
        invoiceRecordIds: [invPart.id],
        sourceIban: 'RO49AAAA1B31007593840000',
        confirmedWarnings: true,
        expectedPreviews: [
          {
            invoiceRecordId: invPart.id,
            amountBani: '30000',
            destinationIban: MUNTENIA_CONFERENCE_IBAN,
            paymentReference: partPreview!.paymentReference
          }
        ]
      })
    ).rejects.toThrow(/STOP_AFTER_PREFLIGHT/);
    expect(verifyLive).toHaveBeenCalledTimes(1);

    ledger.close();
  });

  it('prevents double-counting in ReportsService and exports coveredByAdvanceBani in CSV', () => {
    const { ledger } = seedStore('reports');
    const paidSrc = makeInv('101', '30', '50000', {
      isPaid: true,
      paidFlag: true,
      paidAmountBani: '50000',
      remainingBani: '0',
      classification: 'PAID',
      opDate: '2026-10-05',
      issueDate: '2026-10-01'
    });
    const invFull = makeInv('101', '31', '20000', { issueDate: '2026-11-01' });
    const invPart = makeInv('101', '32', '40000', { issueDate: '2026-12-01' });
    ledger.replaceInvoicesForAccount('acc_1', [paidSrc, invFull, invPart]);

    const src = ledger.createAdvanceSource({
      portalAccountId: 'acc_1',
      consumptionId: '101',
      providerName: paidSrc.providerName,
      sourceKind: 'invoice_paid',
      sourceInvoiceRecordId: paidSrc.id,
      initialAmountBani: '50000'
    });
    ledger.allocateAdvanceToInvoice({
      advanceSourceId: src.id,
      targetInvoiceRecordId: invFull.id,
      allocatedBani: '20000'
    });
    ledger.allocateAdvanceToInvoice({
      advanceSourceId: src.id,
      targetInvoiceRecordId: invPart.id,
      allocatedBani: '30000'
    });

    const reports = new ReportsService({ ledger });
    const report = reports.generateReport({ axis: 'invoice_month', year: 2026 });
    expect(report.totals.invoicedBani).toBe('110000'); // 500 + 200 + 400
    expect(report.totals.paidToConferenceBani).toBe('50000'); // ONLY cash paid (source invoice!)
    expect(report.totals.coveredByAdvanceBani).toBe('50000'); // 200 + 300 from advance
    expect(report.totals.unpaidBani).toBe('10000'); // 100 RON net left on invPart

    const csv = reports.exportReportCsv(report);
    expect(csv).toContain('Acoperit din avans (RON)');
    expect(csv).toContain(',200.00,0.00,200.00,0.00,');
    expect(csv).toContain(',400.00,0.00,300.00,100.00,');

    ledger.close();
  });

  it('roundtrips advanceSources & advanceAllocations in Backup V2 and blocks overallocation on merge', () => {
    const srcEnv = seedStore('bkp-src');
    const dstEnv = seedStore('bkp-dst');
    const inv = makeInv('101', '40', '20000');
    srcEnv.ledger.replaceInvoicesForAccount('acc_1', [inv]);

    const advSrc = srcEnv.ledger.createAdvanceSource({
      portalAccountId: 'acc_1',
      consumptionId: '101',
      providerName: inv.providerName,
      sourceKind: 'manual_credit',
      initialAmountBani: '25000'
    });
    srcEnv.ledger.allocateAdvanceToInvoice({
      advanceSourceId: advSrc.id,
      targetInvoiceRecordId: inv.id,
      allocatedBani: '15000'
    });

    const payload = srcEnv.ledger.exportBackupPayload({ formatVersion: 2 }) as BackupPayloadV2;
    expect(payload.advanceSources?.length).toBe(1);
    expect(payload.advanceAllocations?.length).toBe(1);

    // Inject a conflicting allocation that would push total > 25000
    const badAlloc: AdvanceAllocation = {
      id: 'ava_overflow',
      advanceSourceId: advSrc.id,
      targetInvoiceRecordId: 'acc_1:101:999',
      portalAccountId: 'acc_1',
      consumptionId: '101',
      targetInvoiceId: '999',
      targetInvoiceNumber: 'OVER-999',
      targetProviderName: 'ENGIE',
      targetIssueDate: '2026-12-20',
      allocatedBani: '15000',
      status: 'active',
      note: '',
      createdAt: '2026-12-28T10:00:00.000Z',
      reversedAt: null
    };
    const mergedPayload: BackupPayloadV2 = {
      ...payload,
      advanceAllocations: [...(payload.advanceAllocations ?? []), badAlloc]
    };

    const summary = dstEnv.ledger.mergeBackupPayload(mergedPayload);
    expect(summary.warnings.some((w) => w.includes('OVER-999'))).toBe(true);
    expect(dstEnv.ledger.listAdvanceSources().length).toBe(1);
    expect(dstEnv.ledger.listAdvanceAllocations().length).toBe(1);
    expect(dstEnv.ledger.getAdvanceSource(advSrc.id)?.remainingBani).toBe('10000');

    srcEnv.ledger.close();
    dstEnv.ledger.close();
  });
});

describe('SSR checks for AlocaAvansModal, FacturiScreen, SafetyCard & RaportModal', () => {
  it('renders advance balances, partial breakdown, and Undo controls cleanly', () => {
    const loc: ChurchLocation = {
      portalAccountId: 'acc_1',
      consumptionId: '101',
      name: 'Biserica Nord',
      iban: MUNTENIA_CONFERENCE_IBAN,
      payEnabled: true,
      payOpEnabled: false,
      rule: 'BANK_TRANSFER',
      cashierName: 'Fr. Test',
      cashierPhoneE164: '+40740111222',
      formality: 'tu',
      sendReimbursementTemplate: false,
      dashboardBalanceBani: '0',
      computedBalanceBani: '0',
      balanceReconciled: true,
      lastSyncAt: null,
      updatedAt: '2026-12-28T10:00:00.000Z'
    };
    const advSrc: AdvanceSource = {
      id: 'adv_1',
      portalAccountId: 'acc_1',
      consumptionId: '101',
      locationName: 'Biserica Nord',
      providerName: 'ENGIE EXEMPLU SA',
      sourceKind: 'manual_credit',
      sourceInvoiceRecordId: null,
      sourceInvoiceNumber: '',
      sourceTransferId: null,
      initialAmountBani: '50000',
      consumedBani: '15000',
      remainingBani: '35000',
      note: 'Avans test',
      status: 'active',
      createdAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-01T10:00:00.000Z'
    };
    const advAlloc: AdvanceAllocation = {
      id: 'ava_1',
      advanceSourceId: 'adv_1',
      targetInvoiceRecordId: 'acc_1:101:50',
      portalAccountId: 'acc_1',
      consumptionId: '101',
      targetInvoiceId: '50',
      targetInvoiceNumber: 'INV-50',
      targetProviderName: 'ENGIE EXEMPLU SA',
      targetIssueDate: '2026-12-10',
      allocatedBani: '15000',
      status: 'active',
      note: '',
      createdAt: '2026-12-15T10:00:00.000Z',
      reversedAt: null
    };
    const partialInv = makeInv('101', '50', '40000', {
      advanceCoveredBani: '15000',
      netToPayBani: '25000'
    });
    const fullInv = makeInv('101', '51', '12000', {
      advanceCoveredBani: '12000',
      netToPayBani: '0'
    });

    const modalHtml = renderToStaticMarkup(
      React.createElement(AlocaAvansModal, {
        mode: { kind: 'allocate', invoice: partialInv },
        invoices: [partialInv, fullInv],
        locations: [loc],
        advanceSources: [advSrc],
        advanceAllocations: [advAlloc],
        onCreateSource: async () => advSrc,
        onArchiveSource: async () => advSrc,
        onAllocate: async () => ({ source: advSrc, allocation: advAlloc }),
        onReverseAllocation: async () => ({ source: advSrc, allocation: advAlloc }),
        onClose: () => {}
      })
    );
    expect(modalHtml).toContain('Gestionează avansul facturii');
    expect(modalHtml).toContain('350,00 RON');
    expect(modalHtml).toContain('Anulează');

    const snapshot: DashboardSnapshot = {
      portalAccounts: [
        {
          id: 'acc_1',
          label: 'District Nord',
          email: 'd@exemplu.ro',
          kind: 'biserici',
          hasStoredPassword: true,
          lastSyncAt: null,
          lastAnafSyncAt: null,
          createdAt: '2026-12-01T10:00:00.000Z',
          updatedAt: '2026-12-01T10:00:00.000Z'
        }
      ],
      locations: [loc],
      invoices: [partialInv, fullInv],
      attentionItems: [],
      totalPayableBani: '25000',
      totalDashboardBalanceBani: '0',
      allBalancesReconciled: true,
      truncatedLocationIds: [],
      lastAnafSyncAt: null,
      lastLocalSyncAt: null,
      needsKeychainReauth: false,
      hasCompletedOnboarding: true,
      advanceSources: [advSrc],
      advanceAllocations: [advAlloc]
    };

    const facturiHtml = renderToStaticMarkup(
      React.createElement(FacturiScreen, {
        snapshot,
        syncing: false,
        syncProgress: null,
        busyTransferId: null,
        isDemoMode: true,
        onSync: async () => {},
        onStartPaySelected: () => {},
        onOpenManualAttach: () => {},
        onOpenPortalAlreadyPaidCashierOnly: () => {},
        onOpenAdvanceAllocate: () => {},
        onOpenAdvanceCreateSource: () => {},
        onOpenAdvanceManageLocation: () => {},
        onLoadInvoiceLines: async () => [],
        onAutoReconcile: () => {},
        onResumePartial: () => {},
        onManualResolve: async () => {},
        onPickProofFile: async () => null,
        onGoToSettings: () => {},
        onEnterDemoMode: () => {}
      })
    );
    expect(facturiHtml).toContain('250,00 RON');
    expect(facturiHtml).toContain('150,00 RON avans');

    const safetyHtml = renderToStaticMarkup(
      React.createElement(SafetyCard, {
        previews: [
          {
            invoiceRecordId: partialInv.id,
            portalAccountId: 'acc_1',
            consumptionId: '101',
            invoiceId: '50',
            invoiceNumber: 'INV-50',
            locationName: 'Biserica Nord',
            providerName: 'ENGIE EXEMPLU SA',
            issueDate: '2026-12-10',
            amountBani: '25000',
            invoiceRemainingBani: '40000',
            advanceCoveredBani: '15000',
            sourceIban: 'RO49AAAA1B31007593840000',
            destinationIban: MUNTENIA_CONFERENCE_IBAN,
            beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
            paymentReference: 'ENGIE/101/INV-50',
            referenceCompacted: false,
            exceedsReferenceLimit: false,
            exceedsWarningCeiling: false,
            exceedsHardBlockCeiling: false,
            cashierName: 'Fr. Test',
            cashierPhoneE164: '+40740111222',
            whatsappPreviewText: 'Test',
            whatsappBlockedReason: null,
            warnings: [],
            hardBlocks: []
          }
        ],
        allowedConferenceIbans: [MUNTENIA_CONFERENCE_IBAN],
        sourceAccounts: [],
        selectedSourceIban: 'RO49AAAA1B31007593840000',
        onSelectSourceIban: () => {},
        georgeReady: true,
        onConfirmStart: () => {},
        onSwitchToManualAttach: () => {},
        onCancel: () => {},
        starting: false
      })
    );
    expect(safetyHtml).toContain('Parțial din avans');
    expect(safetyHtml).toContain('−150,00 RON');
    expect(safetyHtml).toContain('250,00 RON');

    const mockReport: MonthlyCommunityReport = {
      axis: 'invoice_month',
      year: 2026,
      month: null,
      consumptionId: null,
      generatedAt: '2026-12-28T10:00:00.000Z',
      rows: [],
      groups: [],
      totals: {
        invoiceCount: 2,
        invoicedBani: '52000',
        paidToConferenceBani: '0',
        coveredByAdvanceBani: '27000',
        unpaidBani: '25000'
      }
    };
    const raportHtml = renderToStaticMarkup(
      React.createElement(RaportModal, {
        locations: [loc],
        availableYears: [2026],
        onGenerateReport: async () => mockReport,
        onExportCsv: async () => ({ exported: true, filePath: 'r.csv' }),
        onJumpToInvoice: () => {},
        onClose: () => {}
      })
    );
    expect(raportHtml).toContain('Raport');
  });
});

describe('Editable advance sources, batch allocation & persistent UI settings', () => {
  it('keeps initialAmountBani strictly immutable on updateAdvanceSource (metadata-only)', () => {
    const { dir, ledger } = seedStore('update-src');
    const paidSrc = makeInv('101', '60', '50000', {
      isPaid: true,
      paidFlag: true,
      paidAmountBani: '50000',
      remainingBani: '0',
      classification: 'PAID',
      issueDate: '2026-10-01'
    });
    ledger.replaceInvoicesForAccount('acc_1', [paidSrc]);

    const src = ledger.createAdvanceSource({
      portalAccountId: 'acc_1',
      consumptionId: '101',
      providerName: paidSrc.providerName,
      sourceKind: 'invoice_paid',
      sourceInvoiceRecordId: paidSrc.id,
      initialAmountBani: '50000',
      note: 'Sursă inițială imutabilă'
    });
    expect(src.initialAmountBani).toBe('50000');
    expect(src.remainingBani).toBe('50000');

    // Update note & provider metadata only (initial_amount_bani NEVER changes)
    const longNote = `  ${'A'.repeat(260)}  `;
    const noteUpdated = ledger.updateAdvanceSource({
      advanceSourceId: src.id,
      note: longNote
    });
    expect(noteUpdated.initialAmountBani).toBe('50000');
    expect(noteUpdated.note.length).toBe(240);

    // Zod schema rejects initialAmountBani-only update
    expect(
      UpdateAdvanceSourceSchema.safeParse({ advanceSourceId: src.id, initialAmountBani: '20000' })
        .success
    ).toBe(false);

    const dbCheck = new DatabaseSync(join(dir, 'ledger.sqlite'), { readBigInts: true });
    const auditRows = dbCheck
      .prepare("SELECT message FROM audit_events WHERE scope = 'advance' AND entity_id = ?")
      .all(src.id) as Array<{ message: string }>;
    dbCheck.close();
    expect(auditRows.some((r) => r.message.includes('actualizată'))).toBe(true);

    // Reject updates on archived or missing source
    ledger.archiveAdvanceSource(src.id);
    expect(() =>
      ledger.updateAdvanceSource({ advanceSourceId: src.id, note: 'după arhivare' })
    ).toThrow(/arhivată/);
    expect(() =>
      ledger.updateAdvanceSource({ advanceSourceId: 'adv_missing', note: 'test' })
    ).toThrow(/nu a fost găsită/);

    ledger.close();
  });

  it('allocates across multiple invoices atomically in order, handles partial + overflow skips, and rolls back on any guard violation', () => {
    const { ledger } = seedStore('batch-alloc');
    const inv1 = makeInv('101', '71', '15000', { issueDate: '2026-10-01' });
    const inv2 = makeInv('101', '72', '25000', { issueDate: '2026-11-01' });
    const inv3 = makeInv('101', '73', '10000', { issueDate: '2026-12-01' });
    const invOther = makeInv('102', '74', '10000', { issueDate: '2026-12-01' });
    const invPaid = makeInv('101', '75', '10000', {
      isPaid: true,
      paidFlag: true,
      paidAmountBani: '10000',
      remainingBani: '0',
      classification: 'PAID'
    });
    const invLocked = makeInv('101', '76', '10000');
    const invHidden = makeInv('101', '77', '10000');
    const invCredit = makeInv('101', '78', '-5000', {
      remainingBani: '-5000',
      classification: 'CREDIT_OR_ZERO'
    });
    ledger.replaceInvoicesForAccount('acc_1', [
      inv1,
      inv2,
      inv3,
      invOther,
      invPaid,
      invLocked,
      invHidden,
      invCredit
    ]);

    ledger.setInvoiceHidden({
      portalAccountId: 'acc_1',
      consumptionId: '101',
      invoiceId: invHidden.invoiceId,
      hidden: true,
      reason: 'test'
    });
    ledger.createTransfer({
      id: 'tr_batch_lock',
      batchId: null,
      portalAccountId: 'acc_1',
      consumptionId: '101',
      invoiceId: invLocked.invoiceId,
      invoiceNumber: invLocked.invoiceNumber,
      locationName: invLocked.locationName,
      providerName: invLocked.providerName,
      issueDate: invLocked.issueDate,
      amountBani: '10000',
      sourceIban: 'RO49AAAA1B31007593840000',
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: invLocked.referintaConferinta,
      referenceCompacted: false,
      status: 'AWAITING_BIOMETRIC_PAY'
    });

    const src = ledger.createAdvanceSource({
      portalAccountId: 'acc_1',
      consumptionId: '101',
      providerName: 'ENGIE EXEMPLU SA',
      sourceKind: 'manual_credit',
      initialAmountBani: '30000'
    });

    // Reject duplicate target in same call
    expect(() =>
      ledger.allocateAdvanceBatch({
        advanceSourceId: src.id,
        items: [{ targetInvoiceRecordId: inv1.id }, { targetInvoiceRecordId: inv1.id }]
      })
    ).toThrow(/duplicate/);

    // Atomic rollback checks: 1st item is valid (inv1), 2nd item violates a guard -> ZERO rows written
    const guardCases: Array<{ target: InvoiceRecord; pattern: RegExp }> = [
      { target: invOther, pattern: /altei biserici/ },
      { target: invPaid, pattern: /deja achitată/ },
      { target: invLocked, pattern: /transfer activ/ },
      { target: invHidden, pattern: /ascunsă/ },
      { target: invCredit, pattern: /credit sau stornare/ }
    ];
    for (const tc of guardCases) {
      expect(() =>
        ledger.allocateAdvanceBatch({
          advanceSourceId: src.id,
          items: [{ targetInvoiceRecordId: inv1.id }, { targetInvoiceRecordId: tc.target.id }]
        })
      ).toThrow(tc.pattern);
      expect(ledger.listAdvanceAllocations({ advanceSourceId: src.id })).toHaveLength(0);
      expect(ledger.getAdvanceSource(src.id)?.remainingBani).toBe('30000');
    }

    // Atomic rollback on SKIP_EXTERNAL_FUND location rule
    ledger.updateLocationConfig('acc_1', '101', {
      rule: 'SKIP_EXTERNAL_FUND',
      cashierName: '',
      cashierPhoneE164: '',
      formality: 'dumneavoastra',
      sendReimbursementTemplate: false
    });
    expect(() =>
      ledger.allocateAdvanceBatch({
        advanceSourceId: src.id,
        items: [{ targetInvoiceRecordId: inv1.id }]
      })
    ).toThrow(/Plătit din alt fond/);
    expect(ledger.listAdvanceAllocations({ advanceSourceId: src.id })).toHaveLength(0);
    ledger.updateLocationConfig('acc_1', '101', {
      rule: 'BANK_TRANSFER',
      cashierName: '',
      cashierPhoneE164: '',
      formality: 'dumneavoastra',
      sendReimbursementTemplate: false
    });

    // Auto mode: 300 RON across [inv1=150, inv2=250, inv3=100]
    // -> inv1 fully covered (150), inv2 partially covered (150, net 100), inv3 skipped
    const batchRes = ledger.allocateAdvanceBatch({
      advanceSourceId: src.id,
      items: [
        { targetInvoiceRecordId: inv1.id },
        { targetInvoiceRecordId: inv2.id },
        { targetInvoiceRecordId: inv3.id }
      ],
      note: 'Acoperire lot decembrie'
    });
    expect(batchRes.allocations).toHaveLength(2);
    expect(batchRes.allocations[0]?.targetInvoiceRecordId).toBe(inv1.id);
    expect(batchRes.allocations[0]?.allocatedBani).toBe('15000');
    expect(batchRes.allocations[1]?.targetInvoiceRecordId).toBe(inv2.id);
    expect(batchRes.allocations[1]?.allocatedBani).toBe('15000');
    expect(batchRes.skippedInvoiceIds).toEqual([inv3.id]);
    expect(batchRes.source.remainingBani).toBe('0');
    expect(ledger.getInvoiceByRecordId(inv1.id)?.netToPayBani).toBe('0');
    expect(ledger.getInvoiceByRecordId(inv2.id)?.netToPayBani).toBe('10000');
    expect(ledger.getInvoiceByRecordId(inv3.id)?.advanceCoveredBani).toBeUndefined();

    // When balance is already 0, batch auto mode throws clear Romanian error
    expect(() =>
      ledger.allocateAdvanceBatch({
        advanceSourceId: src.id,
        items: [{ targetInvoiceRecordId: inv3.id }]
      })
    ).toThrow('Nicio factură eligibilă nu a putut fi acoperită din soldul disponibil al avansului.');

    // Second source covers remaining net on inv2 (100 RON) and full inv3 (100 RON) while skipping already-covered inv1
    const src2 = ledger.createAdvanceSource({
      portalAccountId: 'acc_1',
      consumptionId: '101',
      providerName: 'ENGIE EXEMPLU SA',
      sourceKind: 'manual_credit',
      initialAmountBani: '25000'
    });
    const batchRes2 = ledger.allocateAdvanceBatch({
      advanceSourceId: src2.id,
      items: [
        { targetInvoiceRecordId: inv1.id }, // netToPay === 0n -> skipped
        { targetInvoiceRecordId: inv2.id }, // netToPay === 10000 -> allocated 10000
        { targetInvoiceRecordId: inv3.id, allocatedBani: '10000' } // explicit full coverage
      ]
    });
    expect(batchRes2.skippedInvoiceIds).toEqual([inv1.id]);
    expect(batchRes2.allocations.map((a) => [a.targetInvoiceRecordId, a.allocatedBani])).toEqual([
      [inv2.id, '10000'],
      [inv3.id, '10000']
    ]);
    expect(batchRes2.source.remainingBani).toBe('5000');
    expect(ledger.getInvoiceByRecordId(inv2.id)?.netToPayBani).toBe('0');
    expect(ledger.getInvoiceByRecordId(inv3.id)?.netToPayBani).toBe('0');

    ledger.close();
  });

  it('persists invoicesGroupBy and locationOrderByAccount across reopen, Backup V2 roundtrip, and IPC handlers', async () => {
    const srcEnv = seedStore('ui-prefs-src');
    const dstEnv = seedStore('ui-prefs-dst');

    // Defaults
    const defaults = srcEnv.ledger.getSettings();
    expect(defaults.invoicesGroupBy).toBe('churches');
    expect(defaults.locationOrderByAccount).toEqual({});

    // Update & verify persistence across reopen
    srcEnv.ledger.updateSettings({
      invoicesGroupBy: 'months',
      locationOrderByAccount: {
        acc_1: ['102', '101']
      }
    });
    srcEnv.ledger.close();

    const reopened = new LedgerStore(join(srcEnv.dir, 'ledger.sqlite'));
    reopened.open();
    expect(reopened.getSettings().invoicesGroupBy).toBe('months');
    expect(reopened.getSettings().locationOrderByAccount).toEqual({
      acc_1: ['102', '101']
    });

    // Backup V2 encrypted export & import preserves both settings cleanly
    const backupFile = join(srcEnv.dir, 'prefs-backup.muntenia-backup');
    const crypto = new BackupCrypto(join(srcEnv.dir, 'backups'));
    crypto.exportEncrypted(reopened, 'TestPassphrase123!', backupFile, { mode: 'metadata_only' });
    const decrypted = crypto.decryptFromFile(backupFile, 'TestPassphrase123!');
    expect(decrypted.settings.invoicesGroupBy).toBe('months');
    expect(decrypted.settings.locationOrderByAccount).toEqual({
      acc_1: ['102', '101']
    });

    crypto.importEncryptedMerge(dstEnv.ledger, 'TestPassphrase123!', backupFile);
    expect(dstEnv.ledger.getSettings().invoicesGroupBy).toBe('months');
    expect(dstEnv.ledger.getSettings().locationOrderByAccount).toEqual({
      acc_1: ['102', '101']
    });

    // Zod schema validation checks
    expect(
      UpdateSettingsSchema.safeParse({
        invoicesGroupBy: 'months',
        locationOrderByAccount: { acc_1: ['102', '101'] }
      }).success
    ).toBe(true);
    expect(UpdateSettingsSchema.safeParse({ invoicesGroupBy: 'invalid' }).success).toBe(false);
    expect(
      UpdateSettingsSchema.safeParse({
        locationOrderByAccount: { acc_1: Array.from({ length: 201 }, (_, i) => `c${i}`) }
      }).success
    ).toBe(false);
    expect(UpdateAdvanceSourceSchema.safeParse({ advanceSourceId: 'adv_1' }).success).toBe(false);
    expect(
      AllocateAdvanceBatchSchema.safeParse({
        advanceSourceId: 'adv_1',
        items: [{ targetInvoiceRecordId: 'a' }, { targetInvoiceRecordId: 'a' }]
      }).success
    ).toBe(false);

    // IPC handler verification: UI prefs NOT blocked by SENSITIVE_SETTING_KEYS when orchestrator is busy;
    // advance:updateSource & advance:allocateBatch emit dashboard updates cleanly
    const handlers = new Map<string, (event: unknown, arg?: unknown) => Promise<unknown>>();
    const sentEvents: Array<{ channel: string; payload: unknown }> = [];
    let orchestratorRunning = true;

    const inv1 = makeInv('101', '81', '12000');
    const inv2 = makeInv('101', '82', '18000');
    reopened.replaceInvoicesForAccount('acc_1', [inv1, inv2]);
    const advSrc = reopened.createAdvanceSource({
      portalAccountId: 'acc_1',
      consumptionId: '101',
      providerName: inv1.providerName,
      sourceKind: 'manual_credit',
      initialAmountBani: '20000'
    });

    const manifest = new SelectorManifestService({
      bundledManifestPath: join(process.cwd(), 'selectors/muntenia-v1.json')
    });
    const dispose = registerIpcHandlers({
      ipcMain: {
        handle: (channel, listener) => {
          handlers.set(channel, listener as (event: unknown, arg?: unknown) => Promise<unknown>);
        },
        removeHandler: (channel) => {
          handlers.delete(channel);
        }
      },
      getMainWindow: () =>
        ({
          isDestroyed: () => false,
          webContents: {
            send: (channel: string, payload: unknown) => {
              sentEvents.push({ channel, payload });
            }
          }
        }) as unknown as Electron.BrowserWindow,
      appVersion: '0.6.1-beta.2-test',
      ledger: reopened,
      vault: {
        initAfterAppReady: () => {},
        isAvailable: () => true,
        needsReauth: () => false,
        setPortalPassword: () => {},
        getPortalPassword: () => null,
        hasPortalPassword: () => true,
        deletePortalPassword: () => {},
        setGeorgeUserId: () => {},
        getGeorgeUserId: () => null,
        hasGeorgeUserId: () => true,
        clearGeorgeUserId: () => {}
      },
      backupCrypto: crypto,
      browserSupervisor: {} as never,
      selectorManifest: manifest,
      portalAdapter: {} as never,
      georgeAdapter: {} as never,
      manualAttachAdapter: {} as never,
      whatsappMessenger: {} as never,
      orchestrator: {
        isRunning: () => orchestratorRunning
      } as never,
      redactor: {
        record: () => {},
        redactString: (s: string) => s,
        buildReport: () => ({ redactedText: '' })
      } as never,
      osActions: {} as never,
      onCloseGuardResponse: () => {}
    } as IpcHandlerDeps);

    // Updating UI prefs succeeds even while orchestrator.isRunning() === true
    const settingsRes = (await handlers.get(IPC_CHANNELS.settingsUpdate)!({}, {
      invoicesGroupBy: 'churches',
      locationOrderByAccount: { acc_1: ['101', '102'] }
    })) as { invoicesGroupBy?: string; locationOrderByAccount?: Record<string, string[]> };
    expect(settingsRes.invoicesGroupBy).toBe('churches');
    expect(settingsRes.locationOrderByAccount).toEqual({ acc_1: ['101', '102'] });

    // Switch orchestrator to idle for advance mutations
    orchestratorRunning = false;
    const updatedSrc = (await handlers.get(IPC_CHANNELS.advanceUpdateSource)!({}, {
      advanceSourceId: advSrc.id,
      note: 'Actualizat prin IPC'
    })) as AdvanceSource;
    expect(updatedSrc.initialAmountBani).toBe('20000');
    expect(updatedSrc.note).toBe('Actualizat prin IPC');

    const cpRes = (await handlers.get(IPC_CHANNELS.advanceRecordCheckpoint)!({}, {
      advanceSourceId: advSrc.id,
      cutoffMode: 'as_of_now',
      effectiveDate: '2026-12-29',
      confirmedBalanceBani: '35000',
      note: 'Reper IPC'
    })) as { source: AdvanceSource; reconciliation: { confirmedBalanceBani: string | null } };
    expect(cpRes.source.initialAmountBani).toBe('20000');
    expect(cpRes.source.remainingBani).toBe('35000');
    expect(cpRes.reconciliation.confirmedBalanceBani).toBe('35000');

    const batchIpcRes = (await handlers.get(IPC_CHANNELS.advanceAllocateBatch)!({}, {
      advanceSourceId: advSrc.id,
      items: [{ targetInvoiceRecordId: inv1.id }, { targetInvoiceRecordId: inv2.id }],
      note: 'Lot IPC'
    })) as { source: AdvanceSource; allocations: AdvanceAllocation[]; skippedInvoiceIds: string[] };
    expect(batchIpcRes.allocations).toHaveLength(2);
    expect(batchIpcRes.source.remainingBani).toBe('5000');
    expect(batchIpcRes.skippedInvoiceIds).toEqual([]);
    expect(sentEvents.filter((e) => e.channel === IPC_CHANNELS.eventDashboardUpdated)).toHaveLength(3);

    dispose();
    reopened.close();
    dstEnv.ledger.close();
  });
});

describe('Model B Cutoff-Anchor Reconciliation, Partial-Invoice Fixes, Guardrail & Upload', () => {
  it('reproduces exact Model B math on real Titu-shaped scenario & safe Undo invariants', () => {
    const { ledger } = seedStore('model-b-math');
    const srcInv = makeInv('101', '100', '617099', {
      isPaid: true,
      paidFlag: true,
      paidAmountBani: '617099',
      remainingBani: '0',
      classification: 'PAID',
      issueDate: '2025-06-05'
    });
    const feb = makeInv('101', '101', '10153', { issueDate: '2026-02-10' });
    const mar = makeInv('101', '102', '51097', { issueDate: '2026-03-12' });
    const apr = makeInv('101', '103', '113720', { issueDate: '2026-04-15' });
    const mai = makeInv('101', '104', '22004', { issueDate: '2026-05-25' });
    const octPaid = makeInv('101', '105', '3820', {
      isPaid: true,
      paidFlag: true,
      paidAmountBani: '3820',
      remainingBani: '0',
      classification: 'PAID',
      issueDate: '2026-10-15'
    });
    const nov = makeInv('101', '106', '7670', { issueDate: '2026-11-12' });
    const dec = makeInv('101', '107', '15115', { issueDate: '2026-12-11' });
    ledger.replaceInvoicesForAccount('acc_1', [srcInv, feb, mar, apr, mai, octPaid, nov, dec]);

    const src = ledger.createAdvanceSource({
      portalAccountId: 'acc_1',
      consumptionId: '101',
      providerName: srcInv.providerName,
      sourceKind: 'invoice_paid',
      sourceInvoiceRecordId: srcInv.id,
      initialAmountBani: '617099'
    });

    const aFeb = ledger.allocateAdvanceToInvoice({ advanceSourceId: src.id, targetInvoiceRecordId: feb.id, allocatedBani: '10153' }).allocation;
    ledger.allocateAdvanceToInvoice({ advanceSourceId: src.id, targetInvoiceRecordId: mar.id, allocatedBani: '51097' });
    ledger.allocateAdvanceToInvoice({ advanceSourceId: src.id, targetInvoiceRecordId: apr.id, allocatedBani: '113720' });
    ledger.allocateAdvanceToInvoice({ advanceSourceId: src.id, targetInvoiceRecordId: mai.id, allocatedBani: '22004' });
    ledger.allocateAdvanceToInvoice({ advanceSourceId: src.id, targetInvoiceRecordId: nov.id, allocatedBani: '7670' });
    const aDec = ledger.allocateAdvanceToInvoice({ advanceSourceId: src.id, targetInvoiceRecordId: dec.id, allocatedBani: '15115' }).allocation;

    // Before checkpoint: 617099 - 219759 = 397340
    expect(ledger.getAdvanceSource(src.id)!.remainingBani).toBe('397340');

    // Guard: reject checkpoint smaller than post-cutoff allocations (158509)
    expect(() =>
      ledger.recordAdvanceCheckpoint({
        advanceSourceId: src.id,
        cutoffMode: 'cutoff_date',
        effectiveDate: '2026-03-31',
        confirmedBalanceBani: '100000'
      })
    ).toThrow(/mai mic decât facturile deja scăzute/);

    // Conference table cutoff 2026-03-31 = 259965
    const cp = ledger.recordAdvanceCheckpoint({
      advanceSourceId: src.id,
      cutoffMode: 'cutoff_date',
      effectiveDate: '2026-03-31',
      confirmedBalanceBani: '259965',
      note: 'Tabel contabilitate 31.03.2026'
    });
    expect(cp.source.initialAmountBani).toBe('617099');
    expect(cp.source.anchorBalanceBani).toBe('259965');
    expect(cp.source.includedInAnchorCount).toBe(2);
    expect(cp.source.postAnchorCount).toBe(4);
    expect(cp.source.remainingBani).toBe('101456'); // 259965 - 158509

    // Portal-paid Oct -3820 linked adjustment -> 97636
    const octAdj = ledger.recordAdvanceAdjustment({
      advanceSourceId: src.id,
      effectiveDate: '2026-10-15',
      deltaBani: '-3820',
      linkedInvoiceRecordId: octPaid.id,
      note: 'Factură achitată pe portal din avans'
    });
    expect(octAdj.source.remainingBani).toBe('97636');

    // ReportsService zero double-counting: Oct row shifts 38,20 into coveredByAdvanceBani
    const reports = new ReportsService({ ledger });
    const rep = reports.generateReport({ axis: 'invoice_month', year: 2026, month: '2026-10' });
    expect(rep.rows).toHaveLength(1);
    expect(rep.rows[0]!.coveredByAdvanceBani).toBe('3820');
    expect(rep.rows[0]!.paidToConferenceBani).toBe('0');

    // Undo Feb (pre-cutoff) -> stays 97636 (NO phantom credit!)
    const afterUndoFeb = ledger.reverseAdvanceAllocation(aFeb.id);
    expect(afterUndoFeb.source.remainingBani).toBe('97636');

    // Undo Dec (post-cutoff) -> 112751
    const afterUndoDec = ledger.reverseAdvanceAllocation(aDec.id);
    expect(afterUndoDec.source.remainingBani).toBe('112751');

    // Undo Oct adjustment -> 116571 (97636 + 15115 + 3820)
    const afterUndoOct = ledger.reverseAdvanceReconciliation(octAdj.reconciliation.id);
    expect(afterUndoOct.source.remainingBani).toBe('116571');

    // Undo checkpoint -> reverts cleanly to 617099 - (219759 - 10153 - 15115) = 422608
    const afterUndoCp = ledger.reverseAdvanceReconciliation(cp.reconciliation.id);
    expect(afterUndoCp.source.remainingBani).toBe('422608');
    ledger.close();
  });

  it('supports as_of_now monotonic checkpoint & atomic initialCheckpoint on createAdvanceSource', () => {
    const { ledger } = seedStore('model-b-asof');
    const paidSrc = makeInv('101', '200', '50000', {
      isPaid: true,
      paidFlag: true,
      paidAmountBani: '50000',
      remainingBani: '0',
      classification: 'PAID',
      issueDate: '2026-01-01'
    });
    const oldUnalloc = makeInv('101', '201', '12000', { issueDate: '2026-02-01' });
    ledger.replaceInvoicesForAccount('acc_1', [paidSrc, oldUnalloc]);

    const created = ledger.createAdvanceSource({
      portalAccountId: 'acc_1',
      consumptionId: '101',
      providerName: paidSrc.providerName,
      sourceKind: 'invoice_paid',
      sourceInvoiceRecordId: paidSrc.id,
      initialAmountBani: '50000',
      initialCheckpoint: {
        cutoffMode: 'as_of_now',
        effectiveDate: '2026-12-29',
        confirmedBalanceBani: '30000',
        note: 'Sold azi'
      }
    });
    expect(created.initialAmountBani).toBe('50000');
    expect(created.remainingBani).toBe('30000');

    // Allocating an older-dated bill AFTER as_of_now checkpoint MUST still deduct
    const res = ledger.allocateAdvanceToInvoice({
      advanceSourceId: created.id,
      targetInvoiceRecordId: oldUnalloc.id,
      allocatedBani: '12000'
    });
    expect(res.source.remainingBani).toBe('18000');
    ledger.close();
  });

  it('allows allocating pre-cutoff invoices after a cutoff_date checkpoint without double-deducting', () => {
    const { ledger } = seedStore('model-b-precutoff-alloc');
    const paidSrc = makeInv('101', '210', '50000', {
      isPaid: true,
      paidFlag: true,
      paidAmountBani: '50000',
      remainingBani: '0',
      classification: 'PAID',
      issueDate: '2026-01-01'
    });
    const oldSingle = makeInv('101', '212', '25000', { issueDate: '2026-03-10' });
    const oldBatch = makeInv('101', '213', '30000', { issueDate: '2026-03-20' });
    ledger.replaceInvoicesForAccount('acc_1', [paidSrc, oldSingle, oldBatch]);

    const src = ledger.createAdvanceSource({
      portalAccountId: 'acc_1',
      consumptionId: '101',
      providerName: paidSrc.providerName,
      sourceKind: 'invoice_paid',
      sourceInvoiceRecordId: paidSrc.id,
      initialAmountBani: '50000'
    });
    const cpCutoff = ledger.recordAdvanceCheckpoint({
      advanceSourceId: src.id,
      cutoffMode: 'cutoff_date',
      effectiveDate: '2026-03-31',
      confirmedBalanceBani: '5000',
      note: 'Sold mic rămas la 31.03'
    });
    expect(cpCutoff.source.remainingBani).toBe('5000');

    const singlePre = ledger.allocateAdvanceToInvoice({
      advanceSourceId: src.id,
      targetInvoiceRecordId: oldSingle.id,
      allocatedBani: '25000'
    });
    expect(singlePre.allocation.allocatedBani).toBe('25000');
    expect(singlePre.source.remainingBani).toBe('5000');

    const batchPre = ledger.allocateAdvanceBatch({
      advanceSourceId: src.id,
      items: [{ targetInvoiceRecordId: oldBatch.id }]
    });
    expect(batchPre.allocations).toHaveLength(1);
    expect(batchPre.allocations[0]!.allocatedBani).toBe('30000');
    expect(batchPre.skippedInvoiceIds).toEqual([]);
    expect(batchPre.source.remainingBani).toBe('5000');
    ledger.close();
  });

  it('fixes partial-advance ManualAttachAdapter, commitManualAttach, prepareBatch guardrail & uploadAdvanceProofToPortal', async () => {
    const { dir, ledger } = seedStore('partial-upload');
    ledger.updateLocationConfig('acc_1', '101', {
      rule: 'BANK_TRANSFER',
      cashierName: 'Casier Test',
      cashierPhoneE164: '+40740111222',
      formality: 'dumneavoastra',
      sendReimbursementTemplate: false
    });
    const bill = makeInv('101', '301', '35000', { issueDate: '2026-11-10' });
    const otherBill = makeInv('101', '302', '10000', { issueDate: '2026-12-10' });
    ledger.replaceInvoicesForAccount('acc_1', [bill, otherBill]);

    const src = ledger.createAdvanceSource({
      portalAccountId: 'acc_1',
      consumptionId: '101',
      providerName: bill.providerName,
      sourceKind: 'manual_credit',
      initialAmountBani: '50000'
    });
    ledger.allocateAdvanceToInvoice({
      advanceSourceId: src.id,
      targetInvoiceRecordId: bill.id,
      allocatedBani: '20000'
    });

    const docsDir = join(dir, 'docs');
    mkdirSync(docsDir, { recursive: true });
    const pdfPath = join(docsDir, 'op-150.pdf');
    writeFileSync(pdfPath, '%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
    const xlsxPath = join(docsDir, 'tabel.xlsx');
    writeFileSync(xlsxPath, 'fake-xlsx-content');

    const seenAmounts: string[] = [];
    const archiveFs = new ArchiveFs({ userDataDir: dir, documentsDir: docsDir });
    const manualAttachAdapter = new ManualAttachAdapter({
      archiveFs,
      pdfVerifier: {
        verifyBankProof: async () => ({} as never),
        inspectManualProof: async (_file, expected) => {
          seenAmounts.push(expected.amountBani);
          return {
            sourcePath: _file,
            sizeBytes: 64,
            mimeType: 'application/pdf',
            isImage: false,
            wasDownscaled: false,
            downscaledPath: null,
            hasTextLayer: true,
            extractedTextSample: '150,00 RON',
            matchesAmount: expected.amountBani === '15000',
            matchesInvoiceNumber: true,
            matchesIban: true,
            detectedAmountHint: '150,00 RON',
            contradictions: [],
            previewDataUrl: null,
            requiresVisualConfirmation: false
          };
        }
      }
    });

    const uploadCalls: string[] = [];
    const manifest = new SelectorManifestService({
      bundledManifestPath: join(process.cwd(), 'selectors/muntenia-v1.json'),
      bundledSignaturePath: join(process.cwd(), 'selectors/muntenia-v1.json.sig'),
      cachedRemoteDir: join(dir, 'cache'),
      remoteEnabled: false
    });
    const orchestrator = new PaymentOrchestrator({
      ledger,
      vault: {
        initAfterAppReady: () => {},
        isAvailable: () => true,
        needsReauth: () => false,
        setPortalPassword: () => {},
        getPortalPassword: () => 'pw',
        hasPortalPassword: () => true,
        deletePortalPassword: () => {},
        setGeorgeUserId: () => {},
        getGeorgeUserId: () => 'george1',
        hasGeorgeUserId: () => true,
        clearGeorgeUserId: () => {}
      },
      archiveFs,
      pdfVerifier: {
        verifyBankProof: async () => ({ valid: true, contradictions: [] } as never),
        inspectManualProof: async () => ({} as never)
      },
      portalAdapter: {
        syncAll: async () => ({} as never),
        getInvoiceLines: async () => [],
        verifyInvoicePaidWithProof: async () => ({ isPaid: false, documentsBlobId: null }),
        uploadPaymentProof: async (inp) => {
          uploadCalls.push(inp.invoiceId);
          return {
            verified: true,
            portalBlobId: 'blob_adv_1',
            verifiedAt: '2026-12-29T10:00:00.000Z',
            siblingUpdatedIds: [],
            dashboardDeltaMatched: true
          };
        }
      },
      georgeAdapter: {} as never,
      manualAttachAdapter,
      whatsappMessenger: {
        checkWebSession: async () => ({ mode: 'wa_me_manual', state: 'idle', messageRo: '' }),
        buildWaMeUrl: (_p, msg) => `https://wa.me/40740111222?text=${encodeURIComponent(msg)}`,
        sendProof: async () => ({ kind: 'wa_me_opened', waMeUrl: '', messageText: '' })
      },
      selectorManifest: manifest,
      redactor: { record: () => {}, redactString: (s: string) => s, buildReport: () => ({ redactedText: '' }) } as never
    });

    // 1. Overpayment guardrail warns on otherBill (no allocation, matching active advance exists)
    const previews = orchestrator.prepareBatch([otherBill.id]);
    expect(previews[0]!.matchingActiveAdvance?.sourceId).toBe(src.id);
    expect(previews[0]!.warnings.some((w) => w.includes('Există un avans activ'))).toBe(true);

    // 2. ManualAttachAdapter inspects NET 15000 (not gross 35000)
    const freshBill = ledger.getInvoiceByRecordId(bill.id)!;
    const insp = await manualAttachAdapter.inspectPdfOrImage(freshBill, pdfPath);
    expect(insp.matchesAmount).toBe(true);
    expect(seenAmounts[0]).toBe('15000');

    // 3. commitManualAttach saves net transfer.amountBani === '15000' & WhatsApp msg has 150,00 RON
    const commitRes = await orchestrator.commitManualAttach({
      invoiceRecordId: bill.id,
      filePath: pdfPath,
      visualConfirmed: true,
      contradictionOverrideConfirmed: false,
      skipPortalUploadIfAlreadyDone: false,
      skipWhatsApp: false
    });
    expect(commitRes.transfer.amountBani).toBe('15000');
    expect(commitRes.whatsappMessageText).toContain('150,00 RON');
    expect(commitRes.whatsappMessageText).not.toContain('350,00 RON');

    // 4. Full advance upload: reject .xlsx with PDF guidance, accept .pdf without creating fake payment_transfers
    ledger.allocateAdvanceToInvoice({
      advanceSourceId: src.id,
      targetInvoiceRecordId: otherBill.id,
      allocatedBani: '10000'
    });
    await expect(
      orchestrator.uploadAdvanceProofToPortal({
        invoiceRecordId: otherBill.id,
        filePath: xlsxPath
      })
    ).rejects.toThrow(/Excel\/CSV/);

    const advUploadRes = await orchestrator.uploadAdvanceProofToPortal({
      invoiceRecordId: otherBill.id,
      filePath: pdfPath
    });
    expect(advUploadRes.portalBlobId).toBe('blob_adv_1');
    const updatedOther = ledger.getInvoiceByRecordId(otherBill.id)!;
    expect(updatedOther.isPaid).toBe(true);
    expect(updatedOther.advancePortalBlobId).toBe('blob_adv_1');
    expect(updatedOther.advancePortalPaidConflict).toBeUndefined();
    expect(ledger.listTransfers().find((t) => t.invoiceId === otherBill.invoiceId)).toBeUndefined();
    expect(uploadCalls).toContain(otherBill.invoiceId);
    ledger.close();
  });

  it('round-trips advanceReconciliations and advanceDocuments (.xlsx & .pdf) through Backup V2', () => {
    const srcEnv = seedStore('backup-recon-src');
    const dstEnv = seedStore('backup-recon-dst');
    const docsDir = join(srcEnv.dir, 'docs');
    mkdirSync(docsDir, { recursive: true });
    const srcArchive = new ArchiveFs({ userDataDir: srcEnv.dir, documentsDir: docsDir });
    const dstArchive = new ArchiveFs({ userDataDir: dstEnv.dir, documentsDir: join(dstEnv.dir, 'docs') });

    const xlsxSrc = join(docsDir, 'situatie-q1.xlsx');
    writeFileSync(xlsxSrc, 'synthetic-xlsx-bytes-2026');
    const archivedDoc = srcArchive.archiveAdvanceDocument({
      sourceFilePath: xlsxSrc,
      effectiveDate: '2026-03-31',
      locationName: 'Biserica Test 1',
      providerName: 'ENGIE ROMANIA S.A.'
    });

    const src = srcEnv.ledger.createAdvanceSource({
      portalAccountId: 'acc_1',
      consumptionId: '101',
      providerName: 'ENGIE ROMANIA S.A.',
      sourceKind: 'manual_credit',
      initialAmountBani: '617099'
    });
    const cp = srcEnv.ledger.recordAdvanceCheckpoint({
      advanceSourceId: src.id,
      cutoffMode: 'cutoff_date',
      effectiveDate: '2026-03-31',
      confirmedBalanceBani: '259965',
      documentRelPath: archivedDoc.portableRelPath,
      documentFileName: archivedDoc.fileName,
      documentSha256: archivedDoc.sha256,
      documentSizeBytes: archivedDoc.sizeBytes,
      note: 'Tabel Q1'
    });

    const backupFile = join(srcEnv.dir, 'adv-v2.muntenia-backup');
    const srcCrypto = new BackupCrypto(join(srcEnv.dir, 'backups'), srcArchive);
    srcCrypto.exportEncrypted(srcEnv.ledger, 'TestPassphrase123!', backupFile, {
      mode: 'full',
      archiveFs: srcArchive
    });

    const dstCrypto = new BackupCrypto(join(dstEnv.dir, 'backups'), dstArchive);
    const importRes = dstCrypto.importEncryptedMerge(dstEnv.ledger, 'TestPassphrase123!', backupFile, {
      archiveFs: dstArchive
    });
    expect(importRes.imported).toBe(true);
    expect(importRes.documentsRestored).toBe(1);

    const restoredRecons = dstEnv.ledger.listAdvanceReconciliations({ includeReversed: true });
    expect(restoredRecons).toHaveLength(1);
    expect(restoredRecons[0]!.id).toBe(cp.reconciliation.id);
    expect(restoredRecons[0]!.confirmedBalanceBani).toBe('259965');
    const restoredPath = dstArchive.resolvePortableRelativePath(restoredRecons[0]!.documentRelPath!);
    expect(restoredPath).not.toBeNull();
    expect(dstArchive.computeFileSha256(restoredPath!).sha256).toBe(archivedDoc.sha256);

    srcEnv.ledger.close();
    dstEnv.ledger.close();
  });
});
