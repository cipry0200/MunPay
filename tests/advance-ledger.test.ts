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

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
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
import type {
  AdvanceAllocation,
  AdvanceSource,
  ChurchLocation,
  DashboardSnapshot,
  InvoiceRecord,
  MonthlyCommunityReport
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
import { LedgerStore } from '../src/main/storage';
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
  it('migrates v10 to v11 adding advance_sources and advance_allocations tables', () => {
    const dir = makeTempDir('mig-v11');
    const db = new DatabaseSync(join(dir, 'ledger.sqlite'), { readBigInts: true });
    applyLedgerMigrations(db, 0);
    db.exec('DROP TABLE IF EXISTS advance_allocations; DROP TABLE IF EXISTS advance_sources;');
    db.exec('PRAGMA user_version = 10;');

    applyLedgerMigrations(db, 10);
    const ver = db.prepare('PRAGMA user_version;').get() as { user_version: bigint };
    const tables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>
    ).map((t) => t.name);

    expect(LATEST_SCHEMA_VERSION).toBe(11);
    expect(Number(ver.user_version)).toBe(11);
    expect(tables).toContain('advance_sources');
    expect(tables).toContain('advance_allocations');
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

    // Auditable Undo succeeds when no active transfer exists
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
