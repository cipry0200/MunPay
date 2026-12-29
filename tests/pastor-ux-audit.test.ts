import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { MUNTENIA_CONFERENCE_IBAN } from '@shared/iban';
import type {
  AdvanceAllocation,
  AdvanceReconciliation,
  AdvanceSource,
  ChurchLocation,
  DashboardSnapshot,
  InvoiceRecord,
  PortalAccount
} from '@shared/types';
import { AdvanceFisaCard } from '../src/renderer/src/components/AdvanceFisaCard';
import { AlocaAvansModal } from '../src/renderer/src/components/AlocaAvansModal';
import {
  FacturiScreen,
  isAttentionInvoice,
  isEligiblePayableInvoice,
  shouldShowDueDateBadge
} from '../src/renderer/src/screens/FacturiScreen';

const ACC_1: PortalAccount = {
  id: 'acc_1',
  label: 'District Nord',
  email: 'district@exemplu.ro',
  kind: 'biserici',
  hasStoredPassword: true,
  lastSyncAt: '2026-12-28T11:30:00.000Z',
  lastAnafSyncAt: '2026-12-28T09:15:00.000Z',
  createdAt: '2026-01-01T08:00:00.000Z',
  updatedAt: '2026-12-28T11:30:00.000Z'
};

const LOC_1: ChurchLocation = {
  portalAccountId: 'acc_1',
  consumptionId: '101',
  name: 'Biserica Speranța',
  iban: MUNTENIA_CONFERENCE_IBAN,
  payEnabled: true,
  payOpEnabled: false,
  rule: 'BANK_TRANSFER',
  cashierName: 'Fr. Casier',
  cashierPhoneE164: '+40740111222',
  formality: 'tu',
  sendReimbursementTemplate: false,
  dashboardBalanceBani: '0',
  computedBalanceBani: '0',
  balanceReconciled: true,
  lastSyncAt: '2026-12-28T11:30:00.000Z',
  updatedAt: '2026-12-28T11:30:00.000Z'
};

function makeInv(overrides: Partial<InvoiceRecord> = {}): InvoiceRecord {
  const idNum = overrides.invoiceId ?? '1001';
  const cid = overrides.consumptionId ?? '101';
  const acc = overrides.portalAccountId ?? 'acc_1';
  return {
    id: `${acc}:${cid}:${idNum}`,
    portalAccountId: acc,
    consumptionId: cid,
    invoiceId: idNum,
    locationName: 'Biserica Speranța',
    providerName: 'ENGIE GAZ SA',
    cif: 'RO13093222',
    invoiceNumber: `INV-${idNum}`,
    referintaConferinta: '1042',
    issueDate: '2026-12-10',
    dueDate: '2026-12-20',
    sumaBani: '35000',
    paidAmountBani: '0',
    remainingBani: '35000',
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

function makeSource(overrides: Partial<AdvanceSource> = {}): AdvanceSource {
  return {
    id: 'src_gaz',
    portalAccountId: 'acc_1',
    consumptionId: '101',
    locationName: 'Biserica Speranța',
    providerName: 'ENGIE GAZ SA',
    providerCif: 'RO13093222',
    sourceKind: 'invoice_paid',
    sourceInvoiceRecordId: 'acc_1:101:900',
    sourceInvoiceNumber: 'ADV-900',
    sourceTransferId: null,
    sourceIssueDate: '2026-10-01',
    initialAmountBani: '100000',
    consumedBani: '20000',
    remainingBani: '80000',
    note: 'Avans sezon rece',
    status: 'active',
    createdAt: '2026-10-01T08:00:00.000Z',
    updatedAt: '2026-12-20T08:00:00.000Z',
    ...overrides
  };
}

function makeAllocation(overrides: Partial<AdvanceAllocation> = {}): AdvanceAllocation {
  return {
    id: 'alloc_1',
    advanceSourceId: 'src_gaz',
    targetInvoiceRecordId: 'acc_1:101:1001',
    portalAccountId: 'acc_1',
    consumptionId: '101',
    targetInvoiceId: '1001',
    targetInvoiceNumber: 'INV-1001',
    targetProviderName: 'ENGIE GAZ SA',
    targetIssueDate: '2026-12-10',
    allocatedBani: '20000',
    status: 'active',
    note: '',
    createdAt: '2026-12-15T10:00:00.000Z',
    reversedAt: null,
    ...overrides
  };
}

function makeRecon(overrides: Partial<AdvanceReconciliation> = {}): AdvanceReconciliation {
  return {
    id: 'rec_1',
    advanceSourceId: 'src_gaz',
    kind: 'checkpoint',
    cutoffMode: 'cutoff_date',
    effectiveDate: '2026-11-30',
    confirmedBalanceBani: '80000',
    deltaBani: '0',
    linkedInvoiceRecordId: null,
    documentRelPath: 'Dovezi/Avansuri/tabel_nov.pdf',
    documentFileName: 'tabel_nov.pdf',
    documentSha256: 'abc123',
    documentSizeBytes: 120_000,
    note: 'Confirmare contabilitate',
    status: 'active',
    createdAt: '2026-12-01T10:00:00.000Z',
    reversedAt: null,
    ...overrides
  };
}

function makeSnapshot(overrides: Partial<DashboardSnapshot> = {}): DashboardSnapshot {
  return {
    portalAccounts: [ACC_1],
    locations: [LOC_1],
    invoices: [],
    attentionItems: [],
    totalPayableBani: '0',
    totalDashboardBalanceBani: '0',
    allBalancesReconciled: true,
    truncatedLocationIds: [],
    lastAnafSyncAt: ACC_1.lastAnafSyncAt,
    lastLocalSyncAt: ACC_1.lastSyncAt,
    needsKeychainReauth: false,
    hasCompletedOnboarding: true,
    advanceSources: [],
    advanceAllocations: [],
    advanceReconciliations: [],
    ...overrides
  };
}

const BASE_FACTURI_PROPS = {
  syncing: false,
  syncProgress: null,
  busyTransferId: null,
  isDemoMode: false,
  onSync: async () => {},
  onStartPaySelected: () => {},
  onOpenManualAttach: () => {},
  onOpenPortalAlreadyPaidCashierOnly: () => {},
  onOpenAdvanceAllocate: () => {},
  onOpenAdvanceCreateSource: () => {},
  onOpenAdvanceUploadProof: () => {},
  onOpenAdvanceManageLocation: () => {},
  onLoadInvoiceLines: async () => [],
  onAutoReconcile: () => {},
  onResumePartial: () => {},
  onManualResolve: async () => {},
  onPickProofFile: async () => null,
  onGoToSettings: () => {},
  onEnterDemoMode: () => {}
};

describe('SWARM 3 — FacturiScreen: De rezolvat, overdue suppression & PendingPortalProofsPanel', () => {
  it('renames filter tab to De rezolvat, excludes CREDIT_OR_ZERO / OFFSETTING_PAIR / BLOCKED_RULE, and includes actionable items', () => {
    const creditInv = makeInv({
      invoiceId: '201',
      invoiceNumber: 'CRED-201',
      sumaBani: '-15000',
      remainingBani: '-15000',
      classification: 'CREDIT_OR_ZERO'
    });
    const offsetInv = makeInv({
      invoiceId: '202',
      invoiceNumber: 'OFF-202',
      classification: 'OFFSETTING_PAIR'
    });
    const blockedRuleInv = makeInv({
      invoiceId: '203',
      invoiceNumber: 'RULE-203',
      classification: 'BLOCKED_RULE'
    });
    const lockedTransferInv = makeInv({
      invoiceId: '204',
      invoiceNumber: 'LOCK-204',
      activeTransferId: 'tr_1',
      activeTransferStatus: 'PARTIAL_FAILED_PORTAL'
    });
    const unknownReconcileInv = makeInv({
      invoiceId: '205',
      invoiceNumber: 'UNK-205',
      activeTransferId: 'tr_2',
      activeTransferStatus: 'UNKNOWN_PENDING_RECONCILE'
    });
    const overAllocInv = makeInv({
      invoiceId: '206',
      invoiceNumber: 'OVER-206',
      advanceCoveredBani: '40000',
      advanceOverAllocated: true
    });
    const portalPaidConflictInv = makeInv({
      invoiceId: '207',
      invoiceNumber: 'PPC-207',
      isPaid: true,
      classification: 'PAID',
      advanceCoveredBani: '35000',
      advancePortalPaidConflict: true
    });
    const doubleCountInv = makeInv({
      invoiceId: '208',
      invoiceNumber: 'DBL-208',
      advanceCoveredBani: '20000',
      advanceDoubleCountingConflict: true
    });
    const uncertainUploadInv = makeInv({
      invoiceId: '209',
      invoiceNumber: 'UNC-209',
      advanceCoveredBani: '35000',
      netToPayBani: '0',
      advancePortalUploadState: 'pending_uncertain'
    });
    const dummyRefInv = makeInv({
      invoiceId: '210',
      invoiceNumber: 'REF-210',
      classification: 'BLOCKED_DUMMY_REF'
    });

    // Non-actionable classifications stay OUT of De rezolvat
    expect(isAttentionInvoice(creditInv)).toBe(false);
    expect(isAttentionInvoice(offsetInv)).toBe(false);
    expect(isAttentionInvoice(blockedRuleInv)).toBe(false);

    // Genuinely actionable items belong IN De rezolvat
    expect(isAttentionInvoice(lockedTransferInv)).toBe(true);
    expect(isAttentionInvoice(unknownReconcileInv)).toBe(true);
    expect(isAttentionInvoice(overAllocInv)).toBe(true);
    expect(isAttentionInvoice(portalPaidConflictInv)).toBe(true);
    expect(isAttentionInvoice(doubleCountInv)).toBe(true);
    expect(isEligiblePayableInvoice(doubleCountInv)).toBe(false);
    expect(isAttentionInvoice(uncertainUploadInv)).toBe(true);
    expect(isAttentionInvoice(dummyRefInv)).toBe(true);

    const snapshot = makeSnapshot({
      invoices: [
        creditInv,
        offsetInv,
        blockedRuleInv,
        lockedTransferInv,
        unknownReconcileInv,
        overAllocInv,
        portalPaidConflictInv,
        doubleCountInv,
        uncertainUploadInv,
        dummyRefInv
      ]
    });

    // Render De rezolvat tab
    const attentionHtml = renderToStaticMarkup(
      React.createElement(FacturiScreen, {
        ...BASE_FACTURI_PROPS,
        snapshot,
        initialFilter: 'attention'
      })
    );
    expect(attentionHtml).toContain('De rezolvat (7)');
    expect(attentionHtml).not.toContain('Necesită verificare (');
    expect(attentionHtml).toContain('LOCK-204');
    expect(attentionHtml).toContain('UNK-205');
    expect(attentionHtml).toContain('OVER-206');
    expect(attentionHtml).toContain('PPC-207');
    expect(attentionHtml).toContain('DBL-208');
    expect(attentionHtml).toContain('UNC-209');
    expect(attentionHtml).toContain('REF-210');
    expect(attentionHtml).not.toContain('CRED-201');
    expect(attentionHtml).not.toContain('OFF-202');
    expect(attentionHtml).not.toContain('RULE-203');

    // Non-actionable invoices remain visible in Toate
    const allHtml = renderToStaticMarkup(
      React.createElement(FacturiScreen, {
        ...BASE_FACTURI_PROPS,
        snapshot,
        initialFilter: 'all'
      })
    );
    expect(allHtml).toContain('CRED-201');
    expect(allHtml).toContain('OFF-202');
    expect(allHtml).toContain('RULE-203');
  });

  it('suppresses red Întârziată badge when invoice is not an actual debt, but keeps it for real overdue debt', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-29T10:00:00Z'));
      const pastDue = '2026-12-10';

      const paidInv = makeInv({
        invoiceId: '301',
        invoiceNumber: 'PAID-301',
        dueDate: pastDue,
        isPaid: true,
        classification: 'PAID',
        remainingBani: '0'
      });
      const zeroNetInv = makeInv({
        invoiceId: '302',
        invoiceNumber: 'ZERO-302',
        dueDate: pastDue,
        remainingBani: '0'
      });
      const creditInv = makeInv({
        invoiceId: '303',
        invoiceNumber: 'CRED-303',
        dueDate: pastDue,
        sumaBani: '-10000',
        remainingBani: '-10000',
        classification: 'CREDIT_OR_ZERO'
      });
      const offsetInv = makeInv({
        invoiceId: '304',
        invoiceNumber: 'OFF-304',
        dueDate: pastDue,
        classification: 'OFFSETTING_PAIR'
      });
      const blockedRuleInv = makeInv({
        invoiceId: '305',
        invoiceNumber: 'RULE-305',
        dueDate: pastDue,
        classification: 'BLOCKED_RULE'
      });
      const fullAdvanceInv = makeInv({
        invoiceId: '306',
        invoiceNumber: 'ADV-306',
        dueDate: pastDue,
        remainingBani: '35000',
        advanceCoveredBani: '35000',
        netToPayBani: '0'
      });
      const realDebtInv = makeInv({
        invoiceId: '307',
        invoiceNumber: 'DEBT-307',
        dueDate: pastDue,
        remainingBani: '35000',
        advanceCoveredBani: '10000',
        netToPayBani: '25000'
      });

      expect(shouldShowDueDateBadge(paidInv)).toBe(false);
      expect(shouldShowDueDateBadge(zeroNetInv)).toBe(false);
      expect(shouldShowDueDateBadge(creditInv)).toBe(false);
      expect(shouldShowDueDateBadge(offsetInv)).toBe(false);
      expect(shouldShowDueDateBadge(blockedRuleInv)).toBe(false);
      expect(shouldShowDueDateBadge(fullAdvanceInv)).toBe(false);
      expect(shouldShowDueDateBadge(realDebtInv)).toBe(true);

      // Render Toate with ONLY non-debt overdue items -> zero "Întârziată" badges!
      const nonDebtHtml = renderToStaticMarkup(
        React.createElement(FacturiScreen, {
          ...BASE_FACTURI_PROPS,
          snapshot: makeSnapshot({
            invoices: [paidInv, zeroNetInv, creditInv, offsetInv, blockedRuleInv, fullAdvanceInv]
          }),
          initialFilter: 'all'
        })
      );
      expect(nonDebtHtml).toContain('OFF-304');
      expect(nonDebtHtml).toContain('RULE-305');
      expect(nonDebtHtml).not.toContain('Întârziată');

      // Render with real overdue debt -> shows Întârziată
      const debtHtml = renderToStaticMarkup(
        React.createElement(FacturiScreen, {
          ...BASE_FACTURI_PROPS,
          snapshot: makeSnapshot({ invoices: [realDebtInv] }),
          initialFilter: 'payable'
        })
      );
      expect(debtHtml).toContain('DEBT-307');
      expect(debtHtml).toContain('Întârziată');
    } finally {
      vi.useRealTimers();
    }
  });

  it('moves advance-covered unpaid bills to a calm Din avans (N) tab (no top bloat, excludes pre-cutoff bills)', () => {
    const preCutoffAdv = makeInv({
      invoiceId: '400',
      invoiceNumber: 'ADV-PRE-400',
      issueDate: '2026-02-12',
      remainingBani: '10153',
      advanceCoveredBani: '10153',
      netToPayBani: '0',
      isPaid: false,
      documentsBlobId: null
    });
    const fullAdvPendingProof = makeInv({
      invoiceId: '401',
      invoiceNumber: 'ADV-PROOF-401',
      issueDate: '2026-05-25',
      remainingBani: '35000',
      advanceCoveredBani: '35000',
      netToPayBani: '0',
      isPaid: false,
      documentsBlobId: null
    });
    const cp = makeRecon({
      cutoffMode: 'cutoff_date',
      effectiveDate: '2026-03-31',
      confirmedBalanceBani: '259965'
    });
    const allocPre = makeAllocation({
      id: 'alloc_pre',
      targetInvoiceRecordId: preCutoffAdv.id,
      targetInvoiceNumber: preCutoffAdv.invoiceNumber,
      targetIssueDate: preCutoffAdv.issueDate
    });
    const allocPost = makeAllocation({
      id: 'alloc_post',
      targetInvoiceRecordId: fullAdvPendingProof.id,
      targetInvoiceNumber: fullAdvPendingProof.invoiceNumber,
      targetIssueDate: fullAdvPendingProof.issueDate
    });

    const snap = makeSnapshot({
      invoices: [preCutoffAdv, fullAdvPendingProof],
      advanceSources: [makeSource()],
      advanceAllocations: [allocPre, allocPost],
      advanceReconciliations: [cp],
      totalPayableBani: '0'
    });

    // On De plată (0): no bloated top panel, calm Din avans (1) tab (pre-cutoff excluded!), no misleading all-clear
    const payableHtml = renderToStaticMarkup(
      React.createElement(FacturiScreen, {
        ...BASE_FACTURI_PROPS,
        snapshot: snap,
        initialFilter: 'payable'
      })
    );
    expect(payableHtml).toContain('De plată (0)');
    expect(payableHtml).toContain('De rezolvat (0)');
    expect(payableHtml).toContain('Din avans (1)');
    expect(payableHtml).not.toContain('De încărcat pe portal (');
    expect(payableHtml).not.toContain('ADV-PRE-400');
    expect(payableHtml).toContain('Vezi factura din avans');
    expect(payableHtml).toContain('data-source-id="src_gaz"');
    expect(payableHtml).toContain('Actualizat ANAF:');
    expect(payableHtml).toContain('Actualizat portal:');
    expect(payableHtml).not.toContain('Toate facturile eligibile sunt la zi');

    // Inside Din avans tab: calm optional reassurance + 1-click upload button
    const advanceHtml = renderToStaticMarkup(
      React.createElement(FacturiScreen, {
        ...BASE_FACTURI_PROPS,
        snapshot: snap,
        onOpenAdvanceUploadProof: () => {},
        initialFilter: 'advance'
      })
    );
    expect(advanceHtml).toContain('Facturi acoperite integral din avans (0,00 RON prin bancă)');
    expect(advanceHtml).toContain('opțională');
    expect(advanceHtml).toContain('ADV-PROOF-401');
    expect(advanceHtml).not.toContain('ADV-PRE-400');
    expect(advanceHtml).toContain('Încarcă dovada');
  });

  it('keeps all churches visible in De plată (Pe biserici) with calm up-to-date status when 0 invoices are due', () => {
    const extLoc: ChurchLocation = {
      ...LOC_1,
      consumptionId: '102',
      name: 'Librăria Sola Scriptura',
      rule: 'SKIP_EXTERNAL_FUND'
    };
    const upToDateLoc: ChurchLocation = {
      ...LOC_1,
      consumptionId: '103',
      name: 'Odobești'
    };
    const html = renderToStaticMarkup(
      React.createElement(FacturiScreen, {
        ...BASE_FACTURI_PROPS,
        invoicesGroupBy: 'churches',
        snapshot: makeSnapshot({
          locations: [LOC_1, extLoc, upToDateLoc],
          invoices: [],
          advanceSources: [makeSource()],
          totalPayableBani: '0'
        }),
        initialFilter: 'payable'
      })
    );
    expect(html).toContain('De plată (0)');
    expect(html).toContain('Toate bisericile sunt la zi — nu ai facturi noi de plată');
    expect(html).toContain(LOC_1.name);
    expect(html).toContain('Librăria Sola Scriptura');
    expect(html).toContain('Odobești');
    expect(html).toContain('Situația este la zi — nu sunt facturi noi de plată');
    expect(html).toContain('Plătit din alt fond — exclusă din „De plată”');
  });
});

describe('SWARM 3 — AdvanceFisaCard & AlocaAvansModal Pastor UX', () => {
  it('renders calm first-glance AdvanceFisaCard without jargon, collapses history/details, and shows conflict notice when needed', () => {
    const cp = makeRecon({
      effectiveDate: '2026-11-30',
      confirmedBalanceBani: '80000'
    });
    const src = makeSource({
      activeCheckpoint: cp,
      anchorBalanceBani: '80000',
      remainingBani: '60000'
    });
    const alloc = makeAllocation({
      targetInvoiceRecordId: 'acc_1:101:1001',
      targetInvoiceNumber: 'INV-HIST-1001',
      allocatedBani: '20000',
      targetIssueDate: '2026-12-10'
    });
    const unpaidInv = makeInv({
      invoiceId: '1002',
      invoiceNumber: 'INV-1002',
      remainingBani: '15000'
    });
    const doubleCountInv = makeInv({
      invoiceId: '1001',
      invoiceNumber: 'INV-HIST-1001',
      advanceDoubleCountingConflict: true
    });

    const html = renderToStaticMarkup(
      React.createElement(AdvanceFisaCard, {
        source: src,
        invoices: [doubleCountInv, unpaidInv],
        advanceAllocations: [alloc],
        advanceReconciliations: [cp],
        onAllocateBatch: async () => ({ source: src, allocations: [], skippedInvoiceIds: [] }),
        onRecordCheckpoint: async () => ({ source: src, reconciliation: cp }),
        onRecordAdjustment: async () => ({ source: src, reconciliation: cp }),
        onReverseAllocation: async () => ({ source: src, allocation: alloc }),
        onReverseReconciliation: async () => ({ source: src, reconciliation: cp }),
        onArchiveSource: async () => src
      })
    );

    // First-glance essentials: church, provider, balance, Sold confirmat la..., 3 clear action buttons
    expect(html).toContain('Biserica Speranța');
    expect(html).toContain('ENGIE GAZ SA');
    expect(html).toContain('600,00');
    expect(html).toContain('Sold disponibil azi');
    expect(html).toContain('Sold confirmat la 30 nov. 2026');
    expect(html).toContain('Aplică pe facturi');
    expect(html).toContain('Actualizează soldul');
    expect(html).toContain('Vezi istoricul (');

    // Zero accountant jargon
    expect(html).not.toContain('Reper contabil');

    // History is collapsed at first glance (timeline not mounted until toggled)
    expect(html).not.toContain('advance-fisa-timeline');
    // Advanced details collapsed in <details> without `open`
    expect(html).toMatch(/<details class="advance-fisa-details">/);
    // Double-counting review notice shown calmly
    expect(html).toContain('consum înregistrat de două ori');
    expect(html).toContain('Nu am șters nimic automat');

    // Without checkpoint -> shows "Valoare inițială din [data]"
    const noCpHtml = renderToStaticMarkup(
      React.createElement(AdvanceFisaCard, {
        source: makeSource({ activeCheckpoint: null }),
        invoices: [],
        advanceAllocations: [],
        advanceReconciliations: []
      })
    );
    expect(noCpHtml).toContain('Valoare inițială din 1 oct. 2026');
    expect(noCpHtml).not.toContain('Reper contabil');

    // Update panel clearly distinguishes Sold din tabel la [data] vs Sold disponibil azi + Adaugă consum anterior
    const updateHtml = renderToStaticMarkup(
      React.createElement(AdvanceFisaCard, {
        source: src,
        defaultPanel: 'update',
        invoices: [unpaidInv],
        advanceAllocations: [alloc],
        advanceReconciliations: [cp],
        onRecordCheckpoint: async () => ({ source: src, reconciliation: cp }),
        onRecordAdjustment: async () => ({ source: src, reconciliation: cp })
      })
    );
    expect(updateHtml).toContain('Sold din tabel (la o dată)');
    expect(updateHtml).toContain('Sold disponibil azi');
    expect(updateHtml).toContain('Adaugă consum anterior');
    expect(updateHtml).not.toContain('Reper contabil');
  });

  it('opens and focuses exact source via focusSourceId when location has 2+ active sources', () => {
    const srcGaz = makeSource({
      id: 'src_gaz',
      providerName: 'ENGIE GAZ SA',
      remainingBani: '80000'
    });
    const srcApa = makeSource({
      id: 'src_apa',
      providerName: 'APA NOVA SRL',
      providerCif: 'RO12276949',
      sourceInvoiceRecordId: null,
      sourceKind: 'manual_credit',
      initialAmountBani: '45000',
      remainingBani: '45000'
    });

    const html = renderToStaticMarkup(
      React.createElement(AlocaAvansModal, {
        mode: {
          kind: 'manage_location',
          portalAccountId: 'acc_1',
          consumptionId: '101',
          locationName: 'Biserica Speranța',
          focusSourceId: 'src_apa'
        },
        invoices: [],
        locations: [LOC_1],
        advanceSources: [srcGaz, srcApa],
        advanceAllocations: [],
        advanceReconciliations: [],
        onCreateSource: async () => srcApa,
        onArchiveSource: async () => srcApa,
        onAllocate: async () => ({ source: srcApa, allocation: makeAllocation() }),
        onReverseAllocation: async () => ({ source: srcApa, allocation: makeAllocation() }),
        onClose: () => {}
      })
    );

    const posFocusedApa = html.indexOf('data-source-id="src_apa" data-focused="true"');
    const posOtherDetails = html.indexOf('<details class="advance-other-sources-details">');
    const posGaz = html.indexOf('data-source-id="src_gaz"');

    expect(posFocusedApa).toBeGreaterThan(-1);
    expect(posOtherDetails).toBeGreaterThan(posFocusedApa);
    expect(posGaz).toBeGreaterThan(posOtherDetails);
    expect(html).toContain('Alte surse de avans ale acestei biserici (1)');
  });

  it('enforces strict provider isolation in allocate and allocate_batch modes', () => {
    const srcGaz = makeSource({
      id: 'src_gaz',
      providerName: 'ENGIE GAZ SA',
      providerCif: 'RO13093222',
      remainingBani: '90000'
    });
    const waterInv = makeInv({
      invoiceId: '501',
      invoiceNumber: 'APA-501',
      providerName: 'APA NOVA BUCURESTI SA',
      cif: 'RO12276949',
      remainingBani: '20000'
    });
    const gasInv = makeInv({
      invoiceId: '502',
      invoiceNumber: 'GAZ-502',
      providerName: 'ENGIE GAZ SA',
      cif: 'RO13093222',
      remainingBani: '25000'
    });

    // Single allocate on water invoice with only gas source -> ineligible!
    const singleHtml = renderToStaticMarkup(
      React.createElement(AlocaAvansModal, {
        mode: { kind: 'allocate', invoice: waterInv },
        invoices: [waterInv, gasInv],
        locations: [LOC_1],
        advanceSources: [srcGaz],
        advanceAllocations: [],
        advanceReconciliations: [],
        onCreateSource: async () => srcGaz,
        onArchiveSource: async () => srcGaz,
        onAllocate: async () => ({ source: srcGaz, allocation: makeAllocation() }),
        onReverseAllocation: async () => ({ source: srcGaz, allocation: makeAllocation() }),
        onClose: () => {}
      })
    );
    expect(singleHtml).toContain('is-ineligible');
    expect(singleHtml).toContain('Furnizor diferit (doar ENGIE GAZ SA)');
    expect(singleHtml).toContain('Nu există un avans disponibil compatibil cu furnizorul');
    expect(singleHtml).not.toContain('Aplică scăderea din avans');

    // With no existing source, a mixed selection must not opt into a shared credit.
    const newCredit = renderToStaticMarkup(
      React.createElement(AlocaAvansModal, {
        mode: { kind: 'allocate_batch', invoices: [waterInv, gasInv] },
        invoices: [waterInv, gasInv],
        locations: [LOC_1],
        advanceSources: [],
        advanceAllocations: [],
        advanceReconciliations: [],
        onCreateSource: async () => srcGaz,
        onArchiveSource: async () => srcGaz,
        onAllocate: async () => ({ source: srcGaz, allocation: makeAllocation() }),
        onReverseAllocation: async () => ({ source: srcGaz, allocation: makeAllocation() }),
        onClose: () => {}
      })
    );
    expect(newCredit).toContain('id="advance-manual-provider"');
    expect(newCredit).toContain('Valabil pentru orice furnizor');
    expect(newCredit).not.toMatch(/<input[^>]*checked[^>]*>\s*<span>Valabil pentru orice furnizor/);

    // Batch allocate with 1 gas + 1 water invoice -> water invoice clearly marked Furnizor diferit
    const batchHtml = renderToStaticMarkup(
      React.createElement(AlocaAvansModal, {
        mode: { kind: 'allocate_batch', invoices: [waterInv, gasInv] },
        invoices: [waterInv, gasInv],
        locations: [LOC_1],
        advanceSources: [srcGaz],
        advanceAllocations: [],
        advanceReconciliations: [],
        onCreateSource: async () => srcGaz,
        onArchiveSource: async () => srcGaz,
        onAllocate: async () => ({ source: srcGaz, allocation: makeAllocation() }),
        onAllocateBatch: async () => ({
          source: srcGaz,
          allocations: [],
          skippedInvoiceIds: []
        }),
        onReverseAllocation: async () => ({ source: srcGaz, allocation: makeAllocation() }),
        onClose: () => {}
      })
    );
    expect(batchHtml).toContain('GAZ-502');
    expect(batchHtml).toContain('APA-501');
    expect(batchHtml).toContain('Furnizor diferit (doar ENGIE GAZ SA)');
    expect(batchHtml).toContain('Aplică din avans (1 factură)');
  });

  it('locks Undo button for portal_confirmed, portal_upload_uncertain, and portal_paid while keeping local-only Undo enabled', () => {
    const src = makeSource({ remainingBani: '20000' });
    const invConfirmed = makeInv({ invoiceId: '601', invoiceNumber: 'CONF-601' });
    const invUncertain = makeInv({ invoiceId: '602', invoiceNumber: 'UNC-602' });
    const invPaid = makeInv({
      invoiceId: '603',
      invoiceNumber: 'PAID-603',
      isPaid: true,
      classification: 'PAID'
    });
    const invLocal = makeInv({ invoiceId: '604', invoiceNumber: 'LOC-604' });

    const allocConfirmed = makeAllocation({
      id: 'a_conf',
      targetInvoiceRecordId: invConfirmed.id,
      targetInvoiceId: '601',
      targetInvoiceNumber: 'CONF-601',
      portalUploadState: 'confirmed',
      portalVerifiedAt: '2026-12-20T10:00:00.000Z',
      portalBlobId: 'blob_601'
    });
    const allocUncertain = makeAllocation({
      id: 'a_unc',
      targetInvoiceRecordId: invUncertain.id,
      targetInvoiceId: '602',
      targetInvoiceNumber: 'UNC-602',
      portalUploadState: 'pending_uncertain'
    });
    const allocPaid = makeAllocation({
      id: 'a_paid',
      targetInvoiceRecordId: invPaid.id,
      targetInvoiceId: '603',
      targetInvoiceNumber: 'PAID-603'
    });
    const allocLocal = makeAllocation({
      id: 'a_local',
      targetInvoiceRecordId: invLocal.id,
      targetInvoiceId: '604',
      targetInvoiceNumber: 'LOC-604'
    });

    const html = renderToStaticMarkup(
      React.createElement(AdvanceFisaCard, {
        source: src,
        defaultShowHistory: true,
        invoices: [invConfirmed, invUncertain, invPaid, invLocal],
        advanceAllocations: [allocConfirmed, allocUncertain, allocPaid, allocLocal],
        advanceReconciliations: [],
        onRecordCheckpoint: async () => ({ source: src, reconciliation: makeRecon() }),
        onReverseAllocation: async () => ({ source: src, allocation: allocLocal })
      })
    );

    expect(html).toContain('data-undo-locked="true" data-undo-lock-reason="portal_confirmed"');
    expect(html).toContain(
      'data-undo-locked="true" data-undo-lock-reason="portal_upload_uncertain"'
    );
    expect(html).toContain('data-undo-locked="true" data-undo-lock-reason="portal_paid"');
    expect(html).toContain('Încărcare neconfirmată pe portal');

    // Exactly 3 locked Undo buttons and 1 enabled local-only Undo button
    const disabledUndoMatches = html.match(/disabled=""[^>]*data-undo-locked="true"/g) ?? [];
    expect(disabledUndoMatches).toHaveLength(3);

    const enabledLocalUndoMatches =
      html.match(/<button[^>]*title="Anulează alocarea locală"[^>]*>/g) ?? [];
    expect(enabledLocalUndoMatches).toHaveLength(1);
    expect(enabledLocalUndoMatches[0]).not.toContain('disabled=');
  });

  it('renders a multi-document radio picker with ALL candidate documents and NO blind pre-selection', () => {
    const inv = makeInv({
      invoiceId: '701',
      invoiceNumber: 'SPLIT-701',
      remainingBani: '50000',
      advanceCoveredBani: '50000',
      netToPayBani: '0'
    });
    const src1 = makeSource({
      id: 'src_1',
      sourceInvoiceNumber: 'ADV-101',
      providerName: 'ENGIE GAZ SA'
    });
    const src2 = makeSource({
      id: 'src_2',
      sourceKind: 'manual_credit',
      sourceInvoiceRecordId: null,
      sourceInvoiceNumber: '',
      providerName: 'ENGIE GAZ SA'
    });
    const alloc1 = makeAllocation({
      id: 'a1',
      advanceSourceId: 'src_1',
      targetInvoiceRecordId: inv.id,
      allocatedBani: '30000'
    });
    const alloc2 = makeAllocation({
      id: 'a2',
      advanceSourceId: 'src_2',
      targetInvoiceRecordId: inv.id,
      allocatedBani: '20000'
    });
    const recPdf1 = makeRecon({
      id: 'rec_pdf_1',
      advanceSourceId: 'src_1',
      effectiveDate: '2026-11-30',
      documentRelPath: 'Dovezi/Avansuri/confirmare_noiembrie.pdf',
      documentFileName: 'confirmare_noiembrie.pdf'
    });
    const recPdf2 = makeRecon({
      id: 'rec_pdf_2',
      advanceSourceId: 'src_2',
      effectiveDate: '2026-12-15',
      documentRelPath: 'Dovezi/Avansuri/situatie_decembrie.pdf',
      documentFileName: 'situatie_decembrie.pdf'
    });
    const recXlsx = makeRecon({
      id: 'rec_xlsx_1',
      advanceSourceId: 'src_1',
      effectiveDate: '2026-10-31',
      documentRelPath: 'Dovezi/Avansuri/tabel_octombrie.xlsx',
      documentFileName: 'tabel_octombrie.xlsx'
    });

    const multiHtml = renderToStaticMarkup(
      React.createElement(AlocaAvansModal, {
        mode: { kind: 'upload_advance_proof', invoice: inv },
        invoices: [inv],
        locations: [LOC_1],
        advanceSources: [src1, src2],
        advanceAllocations: [alloc1, alloc2],
        advanceReconciliations: [recPdf1, recPdf2, recXlsx],
        onCreateSource: async () => src1,
        onArchiveSource: async () => src1,
        onAllocate: async () => ({ source: src1, allocation: alloc1 }),
        onReverseAllocation: async () => ({ source: src1, allocation: alloc1 }),
        onUploadAdvancePortalProof: async () => ({
          invoiceRecordId: inv.id,
          portalBlobId: 'b1',
          verifiedAt: '2026-12-29T10:00:00.000Z',
          portalProofRelPath: null,
          siblingUpdatedIds: []
        }),
        onClose: () => {}
      })
    );

    expect(multiHtml).toContain('role="radiogroup"');
    expect(multiHtml).toContain('confirmare_noiembrie.pdf');
    expect(multiHtml).toContain('situatie_decembrie.pdf');
    expect(multiHtml).toContain('tabel_octombrie.xlsx');
    expect(multiHtml).toContain('data-reconciliation-id="rec_pdf_1"');
    expect(multiHtml).toContain('data-reconciliation-id="rec_pdf_2"');
    expect(multiHtml).toContain('data-reconciliation-id="rec_xlsx_1"');
    // NEVER blindly pre-select when multiple candidate documents exist
    expect(multiHtml).not.toMatch(/<input type="radio"[^>]*checked/);
    // Primary upload submit button stays disabled until pastor explicitly selects a document
    expect(multiHtml).toMatch(/<button[^>]*disabled=""[^>]*>[\s\S]*?Încarcă pe e-utilitati\.ro/);

    // Single valid PDF candidate -> pre-selected cleanly
    const singleHtml = renderToStaticMarkup(
      React.createElement(AlocaAvansModal, {
        mode: { kind: 'upload_advance_proof', invoice: inv },
        invoices: [inv],
        locations: [LOC_1],
        advanceSources: [src1],
        advanceAllocations: [alloc1],
        advanceReconciliations: [recPdf1],
        onCreateSource: async () => src1,
        onArchiveSource: async () => src1,
        onAllocate: async () => ({ source: src1, allocation: alloc1 }),
        onReverseAllocation: async () => ({ source: src1, allocation: alloc1 }),
        onUploadAdvancePortalProof: async () => ({
          invoiceRecordId: inv.id,
          portalBlobId: 'b1',
          verifiedAt: '2026-12-29T10:00:00.000Z',
          portalProofRelPath: null,
          siblingUpdatedIds: []
        }),
        onClose: () => {}
      })
    );
    expect(singleHtml).toMatch(/<input type="radio"[^>]*checked=""[^>]*value="rec_pdf_1"/);
    expect(singleHtml).not.toMatch(/<button[^>]*disabled=""[^>]*>[\s\S]*?Încarcă pe e-utilitati\.ro/);
  });

  it('wires App.tsx sync-timestamp override, coalesced refreshIfNoPushSince, batch toast formatter, and FacturiScreen Mai multe menu', () => {
    const appSrc = readFileSync(join(process.cwd(), 'src/renderer/src/App.tsx'), 'utf8');
    expect(appSrc).toContain('lastAnafSyncAt: activeAccount.lastAnafSyncAt ?? null');
    expect(appSrc).toContain('lastLocalSyncAt: activeAccount.lastSyncAt ?? null');
    expect(appSrc).toContain('refreshControllerRef.current!.getSnapshotSeq()');
    expect(appSrc).toContain('refreshControllerRef.current!.refreshIfNoPushSince(seqBefore)');
    expect(appSrc).toContain('formatBatchAdvanceAllocationSummaryRo');
    expect(appSrc).toContain('recomputeDemoInvoicesWithAdvancesHelper');

    const facturiSrc = readFileSync(
      join(process.cwd(), 'src/renderer/src/screens/FacturiScreen.tsx'),
      'utf8'
    );
    expect(facturiSrc).toContain('menu-more-toggle');
    expect(facturiSrc).toContain("'Mai multe'");
    expect(facturiSrc).toContain("e.key === 'Escape'");
    expect(facturiSrc).toContain('AdvanceSummaryStrip');
    expect(facturiSrc).toContain('collectAdvancePendingPortalInvoices');

    const cssSrc = readFileSync(join(process.cwd(), 'src/renderer/src/theme/app.css'), 'utf8');
    expect(cssSrc).toContain('.advance-fisa-card.is-focused');
    expect(cssSrc).toContain('.advance-undo-lock-hint');
    expect(cssSrc).toContain('.advance-proof-radio-list');
    expect(cssSrc).toContain('.menu-more-toggle');
    expect(cssSrc).toContain('.top-alerts-group');
  });

  it('requires explicit provider selection on manual_credit form unless universal checkbox is checked', () => {
    const html = renderToStaticMarkup(
      React.createElement(AlocaAvansModal, {
        mode: {
          kind: 'allocate',
          invoice: {
            id: 'acc_1:101:m1',
            portalAccountId: 'acc_1',
            consumptionId: '101',
            invoiceId: 'm1',
            locationName: 'Biserica Test',
            providerName: '',
            cif: '',
            invoiceNumber: 'M-1',
            referintaConferinta: '',
            issueDate: '2026-12-01',
            dueDate: '2026-12-20',
            sumaBani: '10000',
            paidAmountBani: '0',
            remainingBani: '10000',
            currencyId: '1',
            paidFlag: false,
            paymentStatus: 'unpaid',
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
            updatedAt: '2026-12-28T10:00:00.000Z'
          }
        },
        invoices: [],
        locations: [
          {
            portalAccountId: 'acc_1',
            consumptionId: '101',
            name: 'Biserica Test',
            iban: MUNTENIA_CONFERENCE_IBAN,
            payEnabled: true,
            payOpEnabled: true,
            rule: 'BANK_TRANSFER',
            cashierName: 'Casier Test',
            cashierPhoneE164: '+40740111222',
            formality: 'dumneavoastra',
            sendReimbursementTemplate: false,
            dashboardBalanceBani: '0',
            computedBalanceBani: '0',
            balanceReconciled: true,
            updatedAt: '2026-12-28T10:00:00.000Z'
          }
        ],
        advanceSources: [],
        advanceAllocations: [],
        advanceReconciliations: [],
        onCreateSource: async (inp) => ({
          id: 'adv_new',
          portalAccountId: inp.portalAccountId,
          consumptionId: inp.consumptionId,
          locationName: 'Biserica Test',
          providerName: inp.providerName ?? '',
          providerCif: null,
          sourceKind: inp.sourceKind,
          sourceInvoiceRecordId: null,
          sourceInvoiceNumber: '',
          sourceTransferId: null,
          sourceIssueDate: null,
          initialAmountBani: inp.initialAmountBani,
          consumedBani: '0',
          remainingBani: inp.initialAmountBani,
          note: '',
          status: 'active',
          createdAt: '2026-12-28T10:00:00.000Z',
          updatedAt: '2026-12-28T10:00:00.000Z'
        }),
        onArchiveSource: async () => {
          throw new Error('unused');
        },
        onAllocate: async () => {
          throw new Error('unused');
        },
        onReverseAllocation: async () => {
          throw new Error('unused');
        },
        onClose: () => {}
      })
    );
    expect(html).toContain('Furnizor (obligatoriu)');
    expect(html).toContain('id="advance-manual-provider"');
    expect(html).toContain('Valabil pentru orice furnizor al acestei biserici');
  });

  it('shows Verifică pe portal on pending_uncertain allocations and groups non-urgent top alerts while keeping urgent bank alert visible', () => {
    const pendingInv: InvoiceRecord = {
      id: 'acc_1:101:unc1',
      portalAccountId: 'acc_1',
      consumptionId: '101',
      invoiceId: 'unc1',
      locationName: 'Biserica Test',
      providerName: 'ENGIE ROMANIA S.A.',
      cif: 'RO13093222',
      invoiceNumber: 'UNC-1',
      referintaConferinta: 'REF1',
      issueDate: '2026-12-01',
      dueDate: '2026-12-20',
      sumaBani: '15000',
      paidAmountBani: '0',
      remainingBani: '15000',
      advanceCoveredBani: '15000',
      advancePortalUploadState: 'pending_uncertain',
      currencyId: '1',
      paidFlag: false,
      paymentStatus: 'unpaid',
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
      updatedAt: '2026-12-28T10:00:00.000Z'
    };
    const src: AdvanceSource = {
      id: 'adv_unc',
      portalAccountId: 'acc_1',
      consumptionId: '101',
      locationName: 'Biserica Test',
      providerName: 'ENGIE ROMANIA S.A.',
      providerCif: 'RO13093222',
      sourceKind: 'manual_credit',
      sourceInvoiceRecordId: null,
      sourceInvoiceNumber: '',
      sourceTransferId: null,
      sourceIssueDate: null,
      initialAmountBani: '50000',
      consumedBani: '15000',
      remainingBani: '35000',
      note: '',
      status: 'active',
      createdAt: '2026-11-01T10:00:00.000Z',
      updatedAt: '2026-12-28T10:00:00.000Z'
    };
    const alloc: AdvanceAllocation = {
      id: 'alloc_unc',
      advanceSourceId: 'adv_unc',
      targetInvoiceRecordId: pendingInv.id,
      targetInvoiceNumber: pendingInv.invoiceNumber,
      targetIssueDate: pendingInv.issueDate,
      targetLocationName: pendingInv.locationName,
      targetProviderName: pendingInv.providerName,
      allocatedBani: '15000',
      portalUploadState: 'pending_uncertain',
      portalBlobId: null,
      portalVerifiedAt: null,
      portalProofRelPath: null,
      note: '',
      status: 'active',
      createdAt: '2026-12-28T10:00:00.000Z',
      reversedAt: null
    };

    const fisaHtml = renderToStaticMarkup(
      React.createElement(AdvanceFisaCard, {
        source: src,
        defaultShowHistory: true,
        invoices: [pendingInv],
        advanceAllocations: [alloc],
        advanceReconciliations: [],
        onVerifyAdvancePortalProof: async () => {},
        onReverseAllocation: async () => ({ source: src, allocation: alloc })
      })
    );
    expect(fisaHtml).toContain('Verifică pe portal');

    // FacturiScreen with 3 alerts: 1 urgent bank UNKNOWN_PENDING_RECONCILE + 2 secondary
    const snap: DashboardSnapshot = {
      portalAccounts: [ACC_1],
      locations: [],
      invoices: [pendingInv],
      totalPayableBani: '0',
      totalPayableCount: 0,
      allBalancesReconciled: true,
      lastLocalSyncAt: ACC_1.lastSyncAt,
      lastAnafSyncAt: ACC_1.lastAnafSyncAt,
      placeholderAccountsCount: 1,
      needsKeychainReauth: false,
      postRestoreSyncRequired: false,
      postRestoreSyncReasonRo: null,
      whatsappStatus: { state: 'dry_run', detailRo: 'Mod sigur' },
      browserReady: true,
      browserMessageRo: 'OK',
      attentionItems: [
        {
          transferId: 'tr_wa',
          portalAccountId: 'acc_1',
          consumptionId: '101',
          invoiceId: 'wa1',
          invoiceNumber: 'WA-1',
          locationName: 'Biserica Nord',
          providerName: 'ENGIE ROMANIA S.A.',
          amountBani: '21500',
          status: 'PARTIAL_FAILED_WHATSAPP',
          pushExpiresAt: null,
          secondsRemaining: 0,
          canManualResolve: false,
          lastErrorMessageRo: 'Trimite dovada pe WhatsApp.'
        },
        {
          transferId: 'tr_bank',
          portalAccountId: 'acc_1',
          consumptionId: '101',
          invoiceId: 'bk1',
          invoiceNumber: 'BK-1',
          locationName: 'Biserica Centru',
          providerName: 'DIGI ROMANIA S.A.',
          amountBani: '7900',
          status: 'UNKNOWN_PENDING_RECONCILE',
          pushExpiresAt: null,
          secondsRemaining: 120,
          canManualResolve: false,
          lastErrorMessageRo: 'Aprobare bancară neconfirmată.'
        }
      ],
      advanceSources: [src],
      advanceAllocations: [alloc],
      advanceReconciliations: []
    };

    const facturiHtml = renderToStaticMarkup(
      React.createElement(FacturiScreen, {
        snapshot: snap,
        syncing: false,
        syncProgress: null,
        busyTransferId: null,
        isDemoMode: true,
        onSync: async () => {},
        onStartPaySelected: () => {},
        onOpenManualAttach: () => {},
        onOpenPortalAlreadyPaidCashierOnly: () => {},
        onVerifyAdvancePortalProof: async () => {},
        onLoadInvoiceLines: async () => [],
        onAutoReconcile: () => {},
        onResumePartial: () => {},
        onManualResolve: async () => {},
        onPickProofFile: async () => null,
        onGoToSettings: () => {},
        onEnterDemoMode: () => {}
      })
    );

    // Urgent bank alert stays directly visible
    expect(facturiHtml).toContain('Aprobare bancară neconfirmată.');
    expect(facturiHtml).toContain('Verifică starea');
    // Secondary alerts collapsed into compact expandable bar
    expect(facturiHtml).toContain('Alte atenționări (');
    expect(facturiHtml).toContain('Reconectare cont');
    expect(facturiHtml).toContain('De trimis la casier');
    expect(facturiHtml).toContain('aria-expanded="false"');
    expect(facturiHtml).not.toContain('Trimite dovada pe WhatsApp.');
    expect(facturiHtml).not.toContain('Reconectează contul de pe muntenia.e-utilitati.ro');
  });

  it('always shows provider name and leaves pre-advance & review-only bills unchecked by default in Aplică pe facturi', () => {
    const src = makeSource({
      providerName: 'ENGIE ROMANIA SA',
      sourceIssueDate: '2025-06-05',
      initialAmountBani: '617099',
      remainingBani: '397340'
    });
    const preAdvInv = makeInv({
      invoiceId: 'p1',
      invoiceNumber: '11316574096',
      providerName: 'ENGIE ROMANIA SA',
      issueDate: '2025-03-12',
      sumaBani: '53548',
      remainingBani: '53548',
      classification: 'PAYABLE'
    });
    const sharedReviewInv = makeInv({
      invoiceId: 'p2',
      invoiceNumber: 'SHARED-2026',
      providerName: 'ENGIE ROMANIA SA',
      issueDate: '2026-10-10',
      sumaBani: '20000',
      remainingBani: '20000',
      classification: 'UNPAID_WITH_PROOF',
      sharedSiblingLocations: ['102']
    });
    const normalPostInv = makeInv({
      invoiceId: 'p3',
      invoiceNumber: 'POST-2026',
      providerName: 'ENGIE ROMANIA SA',
      issueDate: '2026-12-10',
      sumaBani: '15000',
      remainingBani: '15000',
      classification: 'PAYABLE'
    });

    const html = renderToStaticMarkup(
      React.createElement(AdvanceFisaCard, {
        source: src,
        defaultPanel: 'apply',
        invoices: [preAdvInv, sharedReviewInv, normalPostInv],
        advanceAllocations: [],
        advanceReconciliations: [],
        onAllocateBatch: async () => ({ source: src, allocations: [], skippedInvoiceIds: [] })
      })
    );

    // Provider name always shown on all 3 rows
    expect(html.match(/ENGIE ROMANIA SA · Nr\./g)?.length).toBe(3);
    // Amber caution pills present
    expect(html).toContain('Emisă înainte de avans');
    expect(html).toContain('Comună (De rezolvat)');
    // Checkboxes: pre-advance and review-only UNCHECKED, normal post-advance CHECKED
    const rows = html.split('class="advance-alloc-row"').slice(1);
    expect(rows.length).toBe(3);
    expect(rows[0]).toContain('11316574096');
    expect(rows[0]).not.toMatch(/<input[^>]*checked=/);
    expect(rows[1]).toContain('SHARED-2026');
    expect(rows[1]).not.toMatch(/<input[^>]*checked=/);
    expect(rows[2]).toContain('POST-2026');
    expect(rows[2]).toMatch(/<input[^>]*checked=/);
  });
});
