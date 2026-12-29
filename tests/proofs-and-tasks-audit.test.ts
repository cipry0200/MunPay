import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type {
  AdvanceAllocation,
  AdvanceReconciliation,
  AdvanceSource,
  InvoiceRecord,
  ManualPdfInspection
} from '@shared/types';
import { ManualPdfPreview } from '@renderer/src/components/ManualPdfPreview';
import {
  AdvanceSummaryStrip,
  PendingPortalProofsPanel,
  type OpenAdvanceSourceTarget
} from '@renderer/src/components/FacturiAdvancePanels';
import {
  buildDemoManualInspection,
  DEMO_RASTER_PREVIEW_DATA_URL
} from '@renderer/src/demo/demoData';
import {
  classifyAdvanceStripSources,
  collectAdvancePortalProofCandidates,
  formatBatchAdvanceAllocationSummaryRo,
  isAdvanceFullyCoveredMissingPortalProof,
  recomputeDemoInvoicesWithAdvances
} from '@renderer/src/utils/advance-helpers';

function makeInvoice(overrides: Partial<InvoiceRecord> = {}): InvoiceRecord {
  return {
    id: 'acc-1:235:1001',
    portalAccountId: 'acc-1',
    consumptionId: '235',
    invoiceId: '1001',
    locationName: 'Biserica Centru',
    providerName: 'ENGIE ROMANIA SA',
    cif: 'RO13093222',
    invoiceNumber: 'ENG-350',
    referintaConferinta: '1042',
    issueDate: '2026-12-10',
    dueDate: '2026-12-28',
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
    destinationIban: 'RO98RNCB0074029236240001',
    payEnabled: true,
    activeTransferId: null,
    activeTransferStatus: null,
    updatedAt: '2026-12-20T10:00:00.000Z',
    ...overrides
  };
}

function makeSource(overrides: Partial<AdvanceSource> = {}): AdvanceSource {
  return {
    id: 'src-1',
    portalAccountId: 'acc-1',
    consumptionId: '235',
    locationName: 'Biserica Centru',
    providerName: 'ENGIE ROMANIA SA',
    sourceKind: 'invoice_paid',
    sourceInvoiceRecordId: 'acc-1:235:900',
    sourceInvoiceNumber: '1000997771',
    sourceTransferId: null,
    initialAmountBani: '100000',
    consumedBani: '0',
    remainingBani: '100000',
    note: '',
    status: 'active',
    createdAt: '2026-01-01T10:00:00.000Z',
    updatedAt: '2026-01-01T10:00:00.000Z',
    ...overrides
  };
}

function makeAllocation(overrides: Partial<AdvanceAllocation> = {}): AdvanceAllocation {
  return {
    id: 'alloc-1',
    advanceSourceId: 'src-1',
    targetInvoiceRecordId: 'acc-1:235:1001',
    portalAccountId: 'acc-1',
    consumptionId: '235',
    targetInvoiceId: '1001',
    targetInvoiceNumber: 'ENG-350',
    targetProviderName: 'ENGIE ROMANIA SA',
    targetIssueDate: '2026-12-10',
    allocatedBani: '20000',
    status: 'active',
    note: '',
    createdAt: '2026-12-15T10:00:00.000Z',
    reversedAt: null,
    ...overrides
  };
}

function makeReconciliation(
  overrides: Partial<AdvanceReconciliation> = {}
): AdvanceReconciliation {
  return {
    id: 'rec-1',
    advanceSourceId: 'src-1',
    kind: 'checkpoint',
    cutoffMode: 'cutoff_date',
    effectiveDate: '2026-11-30',
    confirmedBalanceBani: '50000',
    deltaBani: '0',
    linkedInvoiceRecordId: null,
    documentRelPath: 'Dovezi/Avansuri/tabel_2026_11.pdf',
    documentFileName: 'tabel_2026_11.pdf',
    documentSha256: 'abc',
    documentSizeBytes: 12000,
    note: 'Situație contabilitate noiembrie',
    status: 'active',
    createdAt: '2026-11-30T12:00:00.000Z',
    reversedAt: null,
    ...overrides
  };
}

function stripTags(html: string): string {
  return html.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
}

describe('ManualPdfPreview — unambiguous net vs gross confirmation for partial advance', () => {
  const partialInvoice = makeInvoice({
    invoiceNumber: 'ENG-350',
    remainingBani: '35000',
    advanceCoveredBani: '20000',
    netToPayBani: '15000',
    documentsBlobId: '55110'
  });

  const rasterAndContradiction: ManualPdfInspection = {
    sourcePath: '/Users/demo/Downloads/dovada_mobila.pdf',
    sizeBytes: 240_000,
    mimeType: 'application/pdf',
    isImage: false,
    wasDownscaled: false,
    downscaledPath: null,
    hasTextLayer: false,
    extractedTextSample: '',
    matchesAmount: false,
    matchesInvoiceNumber: false,
    matchesIban: true,
    detectedAmountHint: '912,00 RON',
    contradictions: [
      'Suma găsită în fișier (912,00 RON) nu corespunde cu suma de transferat (150,00 RON).'
    ],
    previewDataUrl: DEMO_RASTER_PREVIEW_DATA_URL,
    requiresVisualConfirmation: true
  };

  it('shows 150,00 RON net transfer + (din 350,00 RON · 200,00 RON acoperit din avans) in BOTH checkboxes and escape hatch', () => {
    const html = renderToStaticMarkup(
      React.createElement(ManualPdfPreview, {
        invoice: partialInvoice,
        location: undefined,
        inspection: rasterAndContradiction,
        inspecting: false,
        committing: false,
        isDemoMode: true,
        onPickFile: async () => {},
        onCommit: async () => {},
        onPortalAlreadyPaidCashierOnly: async () => {},
        onCancel: () => {}
      })
    );

    const text = stripTags(html);

    // Contradiction override checkbox
    expect(text).toContain(
      'Am verificat personal fișierul și confirm dovada transferului de 150,00 RON pentru factura ENG-350 (din 350,00 RON · 200,00 RON acoperit din avans).'
    );
    // Visual image confirmation checkbox
    expect(text).toContain(
      'Confirm dovada transferului de 150,00 RON pentru factura ENG-350 (din 350,00 RON · 200,00 RON acoperit din avans) pentru Biserica Centru.'
    );
    // Escape hatch copy
    expect(text).toContain(
      'Poți sări peste încărcare și să trimiți direct dovada transferului de 150,00 RON (din 350,00 RON · 200,00 RON acoperit din avans) către casier.'
    );

    // NO bare claim confirming gross 350,00 RON transfer anywhere
    expect(text).not.toContain('de 350,00 RON');
    expect(text).not.toContain('(350,00 RON)');
    expect(text).not.toContain('confirm dovada transferului de 350,00 RON');
    expect(text).not.toContain('Confirm dovada transferului de 350,00 RON');
  });

  it('keeps standard gross wording without advance breakdown when invoice has no advance', () => {
    const regularInvoice = makeInvoice({
      invoiceNumber: 'ENG-REG',
      remainingBani: '35000',
      advanceCoveredBani: '0',
      netToPayBani: '35000'
    });

    const html = renderToStaticMarkup(
      React.createElement(ManualPdfPreview, {
        invoice: regularInvoice,
        location: undefined,
        inspection: rasterAndContradiction,
        inspecting: false,
        committing: false,
        isDemoMode: true,
        onPickFile: async () => {},
        onCommit: async () => {},
        onPortalAlreadyPaidCashierOnly: async () => {},
        onCancel: () => {}
      })
    );

    const text = stripTags(html);
    expect(text).toContain('confirm dovada transferului de 350,00 RON pentru factura ENG-REG.');
    expect(text).toContain(
      'Confirm dovada transferului de 350,00 RON pentru factura ENG-REG pentru Biserica Centru.'
    );
    expect(text).not.toContain('acoperit din avans');
  });
});

describe('buildDemoManualInspection — net amount for partially covered invoices', () => {
  const partialInvoice = makeInvoice({
    invoiceNumber: 'ENG-350',
    remainingBani: '35000',
    advanceCoveredBani: '20000',
    netToPayBani: '15000'
  });

  it('uses net transfer 150,00 RON for valid, raster, and contradiction variants', () => {
    const valid = buildDemoManualInspection(partialInvoice, 'valid');
    expect(valid.detectedAmountHint).toBe('150,00 RON');
    expect(valid.extractedTextSample).toContain('150,00 RON');
    expect(valid.extractedTextSample).toContain('350,00 RON');
    expect(valid.extractedTextSample).toContain('200,00 RON');

    const raster = buildDemoManualInspection(partialInvoice, 'raster');
    expect(raster.requiresVisualConfirmation).toBe(true);
    const decodedSvg = decodeURIComponent(raster.previewDataUrl ?? '');
    expect(decodedSvg).toContain('150,00 RON');
    expect(decodedSvg).toContain('din 350,00 RON');
    expect(decodedSvg).toContain('200,00 RON acoperit din avans');
    expect(decodedSvg).not.toContain('248,50 RON');

    const contradiction = buildDemoManualInspection(partialInvoice, 'contradiction');
    expect(contradiction.contradictions[0]).toContain('150,00 RON');
    expect(contradiction.contradictions[0]).toContain('350,00 RON');
    expect(contradiction.contradictions[0]).toContain('200,00 RON');
    expect(contradiction.contradictions[0]).not.toContain('suma facturii selectate (350,00 RON)');
  });

  it('keeps default DEMO_RASTER_PREVIEW_DATA_URL for non-partial invoices', () => {
    const plain = makeInvoice({ remainingBani: '24850', advanceCoveredBani: '0' });
    const raster = buildDemoManualInspection(plain, 'raster');
    expect(raster.previewDataUrl).toBe(DEMO_RASTER_PREVIEW_DATA_URL);
  });
});

describe('formatBatchAdvanceAllocationSummaryRo', () => {
  it('formats integral-only singular and plural', () => {
    const inv1 = makeInvoice({ id: 'i1', remainingBani: '15000' });
    const inv2 = makeInvoice({ id: 'i2', remainingBani: '20000' });

    expect(
      formatBatchAdvanceAllocationSummaryRo(
        {
          allocations: [{ targetInvoiceRecordId: 'i1', allocatedBani: '15000' }],
          skippedInvoiceIds: []
        },
        { invoices: [inv1] }
      )
    ).toBe('1 factură acoperită integral din avans (150,00 RON).');

    expect(
      formatBatchAdvanceAllocationSummaryRo(
        {
          allocations: [
            { targetInvoiceRecordId: 'i1', allocatedBani: '15000' },
            { targetInvoiceRecordId: 'i2', allocatedBani: '20000' }
          ],
          skippedInvoiceIds: []
        },
        { invoices: [inv1, inv2] }
      )
    ).toBe('2 facturi acoperite integral din avans (350,00 RON).');
  });

  it('formats partial-only with bank transfer remainder', () => {
    const inv1 = makeInvoice({ id: 'i1', remainingBani: '35000' });
    expect(
      formatBatchAdvanceAllocationSummaryRo(
        {
          allocations: [{ targetInvoiceRecordId: 'i1', allocatedBani: '20000' }],
          skippedInvoiceIds: []
        },
        { invoices: [inv1] }
      )
    ).toBe(
      '1 factură acoperită parțial din avans (200,00 RON · rest de transferat prin bancă: 150,00 RON).'
    );
  });

  it('formats mixed integral + partial + skipped counts clearly', () => {
    const inv1 = makeInvoice({ id: 'i1', remainingBani: '10000' });
    const inv2 = makeInvoice({ id: 'i2', remainingBani: '20000' });
    const inv3 = makeInvoice({ id: 'i3', remainingBani: '35000' });

    expect(
      formatBatchAdvanceAllocationSummaryRo(
        {
          allocations: [
            { targetInvoiceRecordId: 'i1', allocatedBani: '10000' },
            { targetInvoiceRecordId: 'i2', allocatedBani: '20000' },
            { targetInvoiceRecordId: 'i3', allocatedBani: '20000' }
          ],
          skippedInvoiceIds: ['i4', 'i5']
        },
        { invoices: [inv1, inv2, inv3] }
      )
    ).toBe(
      '2 facturi acoperite integral din avans (300,00 RON) și 1 factură acoperită parțial din avans (200,00 RON · rest de transferat prin bancă: 150,00 RON) · 2 facturi neacoperite / omise.'
    );
  });

  it('supports post-allocation timing and all-skipped cases', () => {
    const postIntegral = makeInvoice({
      id: 'i1',
      remainingBani: '10000',
      advanceCoveredBani: '10000',
      netToPayBani: '0'
    });
    const postPartial = makeInvoice({
      id: 'i2',
      remainingBani: '35000',
      advanceCoveredBani: '20000',
      netToPayBani: '15000'
    });

    expect(
      formatBatchAdvanceAllocationSummaryRo(
        {
          allocations: [
            { targetInvoiceRecordId: 'i1', allocatedBani: '10000' },
            { targetInvoiceRecordId: 'i2', allocatedBani: '20000' }
          ],
          skippedInvoiceIds: ['i3']
        },
        { invoices: [postIntegral, postPartial], invoiceTiming: 'post_allocation' }
      )
    ).toBe(
      '1 factură acoperită integral din avans (100,00 RON) și 1 factură acoperită parțial din avans (200,00 RON · rest de transferat prin bancă: 150,00 RON) · 1 factură neacoperită / omisă.'
    );

    expect(
      formatBatchAdvanceAllocationSummaryRo({
        allocations: [],
        skippedInvoiceIds: ['i1']
      })
    ).toBe('Nicio factură nu a fost acoperită din avans (1 factură neacoperită / omisă).');
  });
});

describe('collectAdvancePortalProofCandidates', () => {
  it('collects ALL valid candidate documents across ALL active sources covering the invoice, sorted portal-safe and newest first', () => {
    const invoice = makeInvoice({ id: 'inv-split' });
    const srcA = makeSource({
      id: 'src-a',
      sourceInvoiceNumber: '1001',
      providerName: 'ENGIE'
    });
    const srcB = makeSource({
      id: 'src-b',
      sourceKind: 'manual_credit',
      sourceInvoiceNumber: '',
      providerName: 'ENGIE'
    });
    const srcArchived = makeSource({
      id: 'src-arch',
      status: 'archived',
      sourceInvoiceNumber: '9999',
      providerName: 'ENGIE'
    });

    const allocations: AdvanceAllocation[] = [
      makeAllocation({ id: 'a1', advanceSourceId: 'src-a', targetInvoiceRecordId: 'inv-split' }),
      makeAllocation({ id: 'a2', advanceSourceId: 'src-b', targetInvoiceRecordId: 'inv-split' }),
      makeAllocation({
        id: 'a3',
        advanceSourceId: 'src-arch',
        targetInvoiceRecordId: 'inv-split'
      }),
      makeAllocation({
        id: 'a4',
        advanceSourceId: 'src-b',
        targetInvoiceRecordId: 'inv-split',
        status: 'reversed'
      })
    ];

    const reconciliations: AdvanceReconciliation[] = [
      makeReconciliation({
        id: 'rec-xlsx-new',
        advanceSourceId: 'src-a',
        effectiveDate: '2026-12-15',
        documentRelPath: 'Dovezi/Avansuri/situatie_dec.xlsx',
        documentFileName: 'situatie_dec.xlsx',
        note: 'Excel conferință'
      }),
      makeReconciliation({
        id: 'rec-pdf-old',
        advanceSourceId: 'src-a',
        effectiveDate: '2026-03-31',
        documentRelPath: 'Dovezi/Avansuri/reper_martie.pdf',
        documentFileName: 'reper_martie.pdf',
        note: 'Reper martie'
      }),
      makeReconciliation({
        id: 'rec-pdf-new-b',
        advanceSourceId: 'src-b',
        effectiveDate: '2026-10-31',
        documentRelPath: 'Dovezi/Avansuri/reper_oct.pdf',
        documentFileName: '',
        note: 'Reper octombrie'
      }),
      makeReconciliation({
        id: 'rec-png-src-a',
        advanceSourceId: 'src-a',
        effectiveDate: '2026-06-30',
        documentRelPath: 'Dovezi/Avansuri/scan_iunie.png',
        documentFileName: 'scan_iunie.png',
        note: 'Scan semnat'
      }),
      // Ignored: reversed, archived source, missing document, unrelated source
      makeReconciliation({
        id: 'rec-reversed',
        advanceSourceId: 'src-a',
        status: 'reversed',
        documentRelPath: 'Dovezi/Avansuri/anulat.pdf',
        documentFileName: 'anulat.pdf'
      }),
      makeReconciliation({
        id: 'rec-archived-src',
        advanceSourceId: 'src-arch',
        documentRelPath: 'Dovezi/Avansuri/arhivat.pdf',
        documentFileName: 'arhivat.pdf'
      }),
      makeReconciliation({
        id: 'rec-no-doc',
        advanceSourceId: 'src-a',
        documentRelPath: null,
        documentFileName: ''
      }),
      makeReconciliation({
        id: 'rec-other-src',
        advanceSourceId: 'src-unrelated',
        documentRelPath: 'Dovezi/Avansuri/alta.pdf',
        documentFileName: 'alta.pdf'
      })
    ];

    const candidates = collectAdvancePortalProofCandidates(invoice, allocations, reconciliations, [
      srcA,
      srcB,
      srcArchived
    ]);

    expect(candidates).toHaveLength(4);
    expect(candidates.map((c) => c.reconciliationId)).toEqual([
      'rec-pdf-new-b', // portal-safe, newest (2026-10-31)
      'rec-png-src-a', // portal-safe (2026-06-30)
      'rec-pdf-old', // portal-safe (2026-03-31)
      'rec-xlsx-new' // NOT portal-safe (2026-12-15)
    ]);

    expect(candidates[0]).toEqual({
      reconciliationId: 'rec-pdf-new-b',
      sourceId: 'src-b',
      sourceLabel: 'Avans contabilitate · ENGIE',
      fileName: 'reper_oct.pdf',
      effectiveDate: '2026-10-31',
      isPortalSafe: true,
      note: 'Reper octombrie'
    });
    expect(candidates[1]?.sourceLabel).toBe('Factura 1001 · ENGIE');
    expect(candidates[3]?.isPortalSafe).toBe(false);
  });
});

describe('classifyAdvanceStripSources', () => {
  it('classifies active, low_balance (<20% and <oldest unpaid), and exhausted sources in O(N + S)', () => {
    const sources: AdvanceSource[] = [
      makeSource({
        id: 'src-ok',
        providerName: 'ENGIE ROMANIA SA',
        initialAmountBani: '100000',
        remainingBani: '50000'
      }),
      makeSource({
        id: 'src-low-pct',
        providerName: 'DIGI',
        initialAmountBani: '100000',
        anchorBalanceBani: '100000',
        remainingBani: '15000' // 15% < 20%
      }),
      makeSource({
        id: 'src-low-inv',
        providerName: 'ELECTRICA FURNIZARE',
        initialAmountBani: '100000',
        remainingBani: '25000' // 25% >= 20%, but < oldest invoice 30000
      }),
      makeSource({
        id: 'src-zero',
        providerName: 'APA NOVA',
        initialAmountBani: '50000',
        remainingBani: '0'
      }),
      makeSource({
        id: 'src-wildcard',
        providerName: '',
        initialAmountBani: '50000',
        remainingBani: '20000' // < oldest unpaid invoice across location (24000)
      }),
      makeSource({
        id: 'src-archived',
        status: 'archived',
        remainingBani: '10000'
      }),
      makeSource({
        id: 'src-other-acc',
        portalAccountId: 'acc-excluded',
        remainingBani: '10000'
      })
    ];

    const invoices: InvoiceRecord[] = [
      makeInvoice({
        id: 'i-eng-ok',
        providerName: 'ENGIE ROMANIA SA',
        issueDate: '2026-12-01',
        remainingBani: '24000'
      }),
      makeInvoice({
        id: 'i-el-old',
        providerName: 'Electrică Furnizare', // diacritics + case test
        issueDate: '2026-11-15',
        remainingBani: '30000'
      }),
      makeInvoice({
        id: 'i-el-new',
        providerName: 'ELECTRICA FURNIZARE',
        issueDate: '2026-12-15',
        remainingBani: '10000'
      }),
      makeInvoice({
        id: 'i-hidden',
        providerName: 'ENGIE ROMANIA SA',
        issueDate: '2025-01-01',
        remainingBani: '999999',
        isHidden: true
      }),
      makeInvoice({
        id: 'i-paid',
        providerName: 'ENGIE ROMANIA SA',
        issueDate: '2025-01-02',
        remainingBani: '999999',
        isPaid: true
      })
    ];

    const classified = classifyAdvanceStripSources(sources, invoices, new Set(['acc-1']));
    expect(classified.map((c) => [c.source.id, c.state, c.oldestUnpaidInvoice?.id ?? null])).toEqual([
      ['src-ok', 'active', 'i-eng-ok'],
      ['src-low-pct', 'low_balance', null],
      ['src-low-inv', 'low_balance', 'i-el-old'],
      ['src-zero', 'exhausted', null],
      ['src-wildcard', 'low_balance', 'i-el-old']
    ]);
  });

  it('matches Romanian legal-entity suffixes (S.A./SA) and respects CIF mismatches identically to shared helper', () => {
    const srcNameOnly = makeSource({
      id: 'src-sa',
      providerName: 'ENGIE ROMANIA S.A.',
      providerCif: null,
      remainingBani: '10000'
    });
    const srcWrongCif = makeSource({
      id: 'src-cif-mismatch',
      providerName: 'ENGIE ROMANIA SA',
      providerCif: 'RO99999999',
      remainingBani: '10000'
    });
    const inv = makeInvoice({
      id: 'i-eng-cif',
      providerName: 'ENGIE ROMANIA SA',
      cif: 'RO13093222',
      remainingBani: '25000'
    });

    const classified = classifyAdvanceStripSources([srcNameOnly, srcWrongCif], [inv]);
    expect(classified.map((c) => [c.source.id, c.oldestUnpaidInvoice?.id ?? null])).toEqual([
      ['src-sa', 'i-eng-cif'],
      ['src-cif-mismatch', null]
    ]);
  });

  it('scales cleanly with 5,000 invoices and 50 sources without nested loops', () => {
    const manyInvoices: InvoiceRecord[] = [];
    for (let i = 0; i < 5000; i++) {
      manyInvoices.push(
        makeInvoice({
          id: `inv-${i}`,
          consumptionId: String(i % 25),
          providerName: i % 2 === 0 ? 'ENGIE' : 'ELECTRICA',
          issueDate: `2026-${String((i % 12) + 1).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}`,
          remainingBani: '15000'
        })
      );
    }
    const manySources: AdvanceSource[] = [];
    for (let s = 0; s < 50; s++) {
      manySources.push(
        makeSource({
          id: `src-${s}`,
          consumptionId: String(s % 25),
          providerName: s % 2 === 0 ? 'ENGIE' : 'ELECTRICA',
          remainingBani: '12000'
        })
      );
    }

    const start = performance.now();
    const res = classifyAdvanceStripSources(manySources, manyInvoices);
    const elapsedMs = performance.now() - start;

    expect(res).toHaveLength(50);
    expect(res.every((r) => r.state === 'low_balance')).toBe(true);
    expect(elapsedMs).toBeLessThan(200);
  });
});

describe('isAdvanceFullyCoveredMissingPortalProof & recomputeDemoInvoicesWithAdvances', () => {
  it('matches strictly when fully covered, unpaid, non-hidden, and documentsBlobId === null', () => {
    expect(
      isAdvanceFullyCoveredMissingPortalProof(
        makeInvoice({
          remainingBani: '20000',
          advanceCoveredBani: '20000',
          netToPayBani: '0',
          isPaid: false,
          isHidden: false,
          documentsBlobId: null
        })
      )
    ).toBe(true);

    // Partial -> false
    expect(
      isAdvanceFullyCoveredMissingPortalProof(
        makeInvoice({
          remainingBani: '35000',
          advanceCoveredBani: '20000',
          netToPayBani: '15000'
        })
      )
    ).toBe(false);
    // Paid -> false
    expect(
      isAdvanceFullyCoveredMissingPortalProof(
        makeInvoice({ remainingBani: '20000', advanceCoveredBani: '20000', isPaid: true })
      )
    ).toBe(false);
    // Hidden -> false
    expect(
      isAdvanceFullyCoveredMissingPortalProof(
        makeInvoice({ remainingBani: '20000', advanceCoveredBani: '20000', isHidden: true })
      )
    ).toBe(false);
    // Has blob -> false
    expect(
      isAdvanceFullyCoveredMissingPortalProof(
        makeInvoice({
          remainingBani: '20000',
          advanceCoveredBani: '20000',
          documentsBlobId: 'blob-123'
        })
      )
    ).toBe(false);
    // Over-allocated -> false
    expect(
      isAdvanceFullyCoveredMissingPortalProof(
        makeInvoice({
          remainingBani: '20000',
          advanceCoveredBani: '25000',
          advanceOverAllocated: true
        })
      )
    ).toBe(false);
  });

  it('recomputeDemoInvoicesWithAdvances suppresses portal-paid conflict for pre-cutoff allocations', () => {
    const preCutoff = makeInvoice({ id: 'inv-pre', issueDate: '2026-03-10', isPaid: true, remainingBani: '10000' });
    const postCutoff = makeInvoice({ id: 'inv-post', issueDate: '2026-04-10', isPaid: true, remainingBani: '10000' });
    const src = makeSource({ id: 'src-1' });
    const cp = makeReconciliation({ advanceSourceId: 'src-1', effectiveDate: '2026-03-31' });
    const res = recomputeDemoInvoicesWithAdvances(
      [preCutoff, postCutoff],
      [src],
      [
        makeAllocation({ id: 'a1', advanceSourceId: 'src-1', targetInvoiceRecordId: 'inv-pre', allocatedBani: '10000' }),
        makeAllocation({ id: 'a2', advanceSourceId: 'src-1', targetInvoiceRecordId: 'inv-post', allocatedBani: '10000' })
      ],
      [cp]
    );
    expect(res[0]?.advancePortalPaidConflict).toBe(false);
    expect(res[1]?.advancePortalPaidConflict).toBe(true);
  });
});

describe('FacturiAdvancePanels — PendingPortalProofsPanel & AdvanceSummaryStrip', () => {
  it('renders De încărcat pe portal (N) even when 0 payable/attention invoices exist, with no bank transfer wording', () => {
    const covered1 = makeInvoice({
      id: 'cov-1',
      invoiceNumber: 'ENG-COV-1',
      remainingBani: '18000',
      advanceCoveredBani: '18000',
      netToPayBani: '0',
      isPaid: false,
      documentsBlobId: null
    });
    const covered2 = makeInvoice({
      id: 'cov-2',
      invoiceNumber: 'ENG-COV-2',
      remainingBani: '22000',
      advanceCoveredBani: '22000',
      netToPayBani: '0',
      isPaid: false,
      documentsBlobId: null
    });
    const alreadyUploaded = makeInvoice({
      id: 'cov-done',
      invoiceNumber: 'ENG-DONE',
      remainingBani: '10000',
      advanceCoveredBani: '10000',
      netToPayBani: '0',
      isPaid: false,
      documentsBlobId: 'blob-99'
    });

    const html = renderToStaticMarkup(
      React.createElement(PendingPortalProofsPanel, {
        invoices: [covered1, covered2, alreadyUploaded],
        onUploadProof: () => {}
      })
    );
    const text = stripTags(html);

    expect(text).toContain('De încărcat pe portal (2)');
    expect(text).toContain('Acoperite din avans — fără transfer bancar nou');
    expect(text).toContain('Încarcă dovada pe portal');
    expect(text).toContain('ENG-COV-1');
    expect(text).toContain('ENG-COV-2');
    expect(text).not.toContain('ENG-DONE');
    // Zero bank transfer instruction wording
    expect(text).not.toContain('De plată');
    expect(text).not.toContain('BCR George');
    expect(text).not.toContain('de transferat');

    // Automatically disappears once confirmed on portal
    const emptyHtml = renderToStaticMarkup(
      React.createElement(PendingPortalProofsPanel, {
        invoices: [alreadyUploaded],
        onUploadProof: () => {}
      })
    );
    expect(emptyHtml).toBe('');
  });

  it('wires onUploadProof to the exact invoice row button', () => {
    const covered = makeInvoice({
      id: 'cov-click',
      invoiceNumber: 'ENG-CLICK',
      remainingBani: '18000',
      advanceCoveredBani: '18000',
      netToPayBani: '0',
      documentsBlobId: null
    });
    const onUploadProof = vi.fn();
    const element = PendingPortalProofsPanel({
      invoices: [covered],
      onUploadProof
    });
    expect(element).not.toBeNull();

    // Walk element tree to find and trigger the "Încarcă dovada pe portal" button
    let invoked = false;
    function walk(node: React.ReactNode): void {
      if (!node) return;
      if (Array.isArray(node)) {
        node.forEach(walk);
        return;
      }
      if (React.isValidElement<{ onClick?: () => void; children?: React.ReactNode }>(node)) {
        if (node.type === 'button' && typeof node.props.onClick === 'function') {
          const childrenText = JSON.stringify(node.props.children ?? '');
          if (childrenText.includes('Încarcă dovada pe portal')) {
            node.props.onClick();
            invoked = true;
          }
        }
        walk(node.props.children);
      }
    }
    walk(element);
    expect(invoked).toBe(true);
    expect(onUploadProof).toHaveBeenCalledTimes(1);
    expect(onUploadProof).toHaveBeenCalledWith(covered);
  });

  it('renders AdvanceSummaryStrip pills with amber/exhausted states and wires exact focusSourceId', () => {
    const sActive = makeSource({
      id: 'src-alpha',
      locationName: 'Biserica Alpha',
      providerName: 'ENGIE',
      remainingBani: '80000'
    });
    const sLow = makeSource({
      id: 'src-beta',
      locationName: 'Biserica Beta',
      providerName: 'ELECTRICA',
      initialAmountBani: '100000',
      remainingBani: '10000'
    });
    const sExhausted = makeSource({
      id: 'src-gamma',
      locationName: 'Biserica Gamma',
      providerName: 'APA',
      remainingBani: '0'
    });
    const items = classifyAdvanceStripSources([sActive, sLow, sExhausted], []);

    const html = renderToStaticMarkup(
      React.createElement(AdvanceSummaryStrip, {
        items,
        onOpenSource: () => {}
      })
    );
    expect(html).toContain('data-source-id="src-alpha"');
    expect(html).toContain('data-source-id="src-beta"');
    expect(html).toContain('is-low');
    expect(html).toContain('aproape epuizat');
    expect(html).toContain('data-source-id="src-gamma"');
    expect(html).toContain('is-exhausted');
    expect(html).toContain('epuizat');

    const calls: OpenAdvanceSourceTarget[] = [];
    const el = AdvanceSummaryStrip({
      items,
      onOpenSource: (target) => calls.push(target)
    });
    function clickAllButtons(node: React.ReactNode): void {
      if (!node) return;
      if (Array.isArray(node)) {
        node.forEach(clickAllButtons);
        return;
      }
      if (React.isValidElement<{ onClick?: () => void; children?: React.ReactNode }>(node)) {
        if (node.type === 'button' && typeof node.props.onClick === 'function') {
          node.props.onClick();
        }
        clickAllButtons(node.props.children);
      }
    }
    clickAllButtons(el);

    expect(calls).toEqual([
      {
        portalAccountId: 'acc-1',
        consumptionId: '235',
        locationName: 'Biserica Alpha',
        focusSourceId: 'src-alpha'
      },
      {
        portalAccountId: 'acc-1',
        consumptionId: '235',
        locationName: 'Biserica Beta',
        focusSourceId: 'src-beta'
      },
      {
        portalAccountId: 'acc-1',
        consumptionId: '235',
        locationName: 'Biserica Gamma',
        focusSourceId: 'src-gamma'
      }
    ]);
  });
});
