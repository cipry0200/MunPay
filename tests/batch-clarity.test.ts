import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { BatchRunProgress, PaymentTransfer, PreparedPaymentPreview } from '../src/shared/types';
import { BatchStepper } from '../src/renderer/src/components/BatchStepper';
import { ErrorRecoveryCard } from '../src/renderer/src/components/ErrorRecoveryCard';
import { SafetyCard } from '../src/renderer/src/components/SafetyCard';
import { classifyStartBatchCatchOutcome } from '../src/renderer/src/utils/batch-catch-state';
import { createCoalescedRefreshController } from '../src/renderer/src/utils/refresh-controller';

function makeTransfer(overrides: Partial<PaymentTransfer>): PaymentTransfer {
  return {
    id: 'tr-1',
    batchId: 'batch-1',
    portalAccountId: 'acc-1',
    consumptionId: 'loc-1',
    invoiceId: 'inv-1',
    invoiceNumber: 'INV-101',
    locationName: 'Biserica Alfa',
    providerName: 'Energie',
    issueDate: '2026-12-10',
    amountBani: '10000',
    currency: 'RON',
    sourceIban: 'RO49AAAA1B31007593840000',
    destinationIban: 'RO98RNCB0074029236240001',
    beneficiaryName: 'BISERICA',
    paymentReference: 'REF-101',
    referenceCompacted: false,
    status: 'DISCOVERED',
    bankOrderId: null,
    balanceBeforeBani: null,
    balanceAfterBani: null,
    preSubmitOrderIds: [],
    proofSource: 'george_cdp',
    proofVerificationMethod: null,
    stagingPdfPath: null,
    archivedPdfPath: null,
    pdfSha256: null,
    pdfSizeBytes: null,
    portalBlobId: null,
    portalVerifiedAt: null,
    whatsappMode: null,
    whatsappAckAt: null,
    bankConfirmedAt: null,
    submittedAt: null,
    pushExpiresAt: null,
    lastErrorCode: null,
    lastErrorMessageRo: null,
    lastErrorTechnical: null,
    createdAt: '2026-12-25T10:00:00.000Z',
    updatedAt: '2026-12-25T10:00:00.000Z',
    ...overrides
  };
}

describe('Wave 2A — BatchStepper & ErrorRecoveryCard clarity (static render)', () => {
  it('BatchStepper mixed [COMPLETED, REJECTED_PRE_SUBMIT] never says "Niciun ban nu a fost transferat" and identifies both invoices', () => {
    const progress: BatchRunProgress = {
      batchId: 'batch-mixed',
      phase: 'halted',
      activeIndex: 1,
      totalCount: 2,
      stopAfterCurrentRequested: false,
      headlineRo: 'Oprit la a doua factură',
      detailRo: 'Eroare pre-submit la factura 2',
      updatedAt: '2026-12-25T10:05:00.000Z',
      items: [
        {
          transferId: 'tr-1',
          invoiceRecordId: 'acc-1:loc-1:inv-1',
          invoiceNumber: 'INV-101',
          locationName: 'Biserica Alfa',
          providerName: 'Energie',
          amountBani: '10000',
          status: 'COMPLETED',
          step: 'done',
          messageRo: 'Finalizat',
          archivedPdfPath: '/tmp/a.pdf',
          errorCode: null,
          bankConfirmed: true,
          portalUploaded: true
        },
        {
          transferId: 'tr-2',
          invoiceRecordId: 'acc-1:loc-1:inv-2',
          invoiceNumber: 'INV-202',
          locationName: 'Biserica Beta',
          providerName: 'Gaz',
          amountBani: '20000',
          status: 'REJECTED_PRE_SUBMIT',
          step: 'failed_pre_submit',
          messageRo: 'Refuzat înainte de trimitere',
          archivedPdfPath: null,
          errorCode: 'PRE_SUBMIT_ERROR'
        }
      ]
    };

    const html = renderToStaticMarkup(
      React.createElement(BatchStepper, {
        progress,
        onStopAfterCurrent: vi.fn()
      })
    );

    expect(html).not.toContain('Niciun ban nu a fost transferat');
    expect(html).toContain('Facturi achitate deja: 1 din 2.');
    expect(html).toContain('INV-202');
    expect(html).toContain('Biserica Beta');
  });

  it('BatchStepper single REJECTED_PRE_SUBMIT explicitly states "Niciun ban nu a fost transferat"', () => {
    const progress: BatchRunProgress = {
      batchId: 'batch-single-fail',
      phase: 'halted',
      activeIndex: 0,
      totalCount: 1,
      stopAfterCurrentRequested: false,
      headlineRo: 'Oprit înainte de trimitere',
      detailRo: 'Date invalide',
      updatedAt: '2026-12-25T10:05:00.000Z',
      items: [
        {
          transferId: 'tr-1',
          invoiceRecordId: 'acc-1:loc-1:inv-1',
          invoiceNumber: 'INV-101',
          locationName: 'Biserica Alfa',
          providerName: 'Energie',
          amountBani: '10000',
          status: 'REJECTED_PRE_SUBMIT',
          step: 'failed_pre_submit',
          messageRo: 'Refuzat înainte de trimitere',
          archivedPdfPath: null,
          errorCode: 'PRE_SUBMIT_ERROR'
        }
      ]
    };

    const html = renderToStaticMarkup(
      React.createElement(BatchStepper, {
        progress,
        onStopAfterCurrent: vi.fn()
      })
    );

    expect(html).toContain('Niciun ban nu a fost transferat');
    expect(html).toContain('INV-101');
  });

  it('BatchStepper [COMPLETED, UNKNOWN_PENDING_RECONCILE] renders amber verification copy without false paid/unpaid claim', () => {
    const progress: BatchRunProgress = {
      batchId: 'batch-unc',
      phase: 'halted',
      activeIndex: 1,
      totalCount: 2,
      stopAfterCurrentRequested: false,
      headlineRo: 'Verificare necesară',
      detailRo: 'Timeout după aprobare',
      updatedAt: '2026-12-25T10:05:00.000Z',
      items: [
        {
          transferId: 'tr-1',
          invoiceRecordId: 'acc-1:loc-1:inv-1',
          invoiceNumber: 'INV-101',
          locationName: 'Biserica Alfa',
          providerName: 'Energie',
          amountBani: '10000',
          status: 'COMPLETED',
          step: 'done',
          messageRo: 'Finalizat',
          archivedPdfPath: '/tmp/a.pdf',
          errorCode: null,
          bankConfirmed: true,
          portalUploaded: true
        },
        {
          transferId: 'tr-2',
          invoiceRecordId: 'acc-1:loc-1:inv-2',
          invoiceNumber: 'INV-202',
          locationName: 'Biserica Beta',
          providerName: 'Gaz',
          amountBani: '20000',
          status: 'UNKNOWN_PENDING_RECONCILE',
          step: 'needs_attention',
          messageRo: 'Stare necunoscută',
          archivedPdfPath: null,
          errorCode: 'TIMEOUT'
        }
      ]
    };

    const html = renderToStaticMarkup(
      React.createElement(BatchStepper, {
        progress,
        onStopAfterCurrent: vi.fn()
      })
    );

    expect(html).not.toContain('Niciun ban nu a fost transferat');
    expect(html).toContain('callout-amber');
    expect(html).toContain('George Mobile');
    expect(html).toContain('1 din 2 achitate anterior');
  });

  it('classifyStartBatchCatchOutcome + ErrorRecoveryCard handle uncertain, bare bankOrderId, refresh-failure, and confirmed accurately', () => {
    // 1. UNKNOWN_PENDING_RECONCILE even WITH bankOrderId -> uncertain (NEVER confirmed!)
    const uncOutcome = classifyStartBatchCatchOutcome({
      refreshedOk: true,
      batchInvoiceRecordIds: ['acc-1:loc-1:inv-1'],
      transfers: [makeTransfer({ status: 'UNKNOWN_PENDING_RECONCILE', bankOrderId: 'DR-MAYBE-1' })],
      errorMessageRo: 'Conexiune întreruptă'
    });
    expect(uncOutcome.paymentOutcome).toBe('uncertain');
    const uncHtml = renderToStaticMarkup(
      React.createElement(ErrorRecoveryCard, {
        titleRo: uncOutcome.titleRo,
        messageRo: uncOutcome.messageRo,
        paymentOutcome: uncOutcome.paymentOutcome
      })
    );
    expect(uncHtml).not.toContain('Plata în bancă este deja înregistrată');
    expect(uncHtml).toContain('Verificare necesară în BCR George');

    // 2. INITIATING with bare bankOrderId -> NOT confirmed!
    const initOutcome = classifyStartBatchCatchOutcome({
      refreshedOk: true,
      batchInvoiceRecordIds: ['acc-1:loc-1:inv-1'],
      transfers: [makeTransfer({ status: 'INITIATING', bankOrderId: 'DR-BARE-1' })],
      errorMessageRo: 'Eroare'
    });
    expect(initOutcome.paymentOutcome).toBe('uncertain');

    // 3. refreshedOk: false -> unknown_state neutral message
    const staleOutcome = classifyStartBatchCatchOutcome({
      refreshedOk: false,
      batchInvoiceRecordIds: ['acc-1:loc-1:inv-1'],
      transfers: [makeTransfer({ status: 'COMPLETED' })],
      errorMessageRo: 'Eroare rețea'
    });
    expect(staleOutcome.paymentOutcome).toBe('unknown_state');
    expect(staleOutcome.clearSelection).toBe(false);
    const staleHtml = renderToStaticMarkup(
      React.createElement(ErrorRecoveryCard, {
        titleRo: staleOutcome.titleRo,
        messageRo: staleOutcome.messageRo,
        paymentOutcome: staleOutcome.paymentOutcome
      })
    );
    expect(staleHtml).not.toContain('Plata în bancă este deja înregistrată');
    expect(staleHtml).not.toContain('Niciun transfer nu a fost trimis');
    expect(staleHtml).toContain('Stare neconfirmată');

    // 4. PORTAL_UPLOADED / PARTIAL_FAILED_WHATSAPP -> confirmed protection callout
    for (const st of ['PORTAL_UPLOADED', 'PARTIAL_FAILED_WHATSAPP'] as const) {
      const confOutcome = classifyStartBatchCatchOutcome({
        refreshedOk: true,
        batchInvoiceRecordIds: ['acc-1:loc-1:inv-1'],
        transfers: [makeTransfer({ status: st })],
        errorMessageRo: 'Eroare WhatsApp'
      });
      expect(confOutcome.paymentOutcome).toBe('confirmed');
      const confHtml = renderToStaticMarkup(
        React.createElement(ErrorRecoveryCard, {
          titleRo: confOutcome.titleRo,
          messageRo: confOutcome.messageRo,
          paymentOutcome: confOutcome.paymentOutcome
        })
      );
      expect(confHtml).toContain('Plata în bancă este deja înregistrată');
    }
  });

  it('SafetyCard with missingCashierPhone renders neutral "Încheie fără mesaj" button, zero switches, and permanent WhatsApp label', () => {
    const preview: PreparedPaymentPreview = {
      invoiceRecordId: 'acc-1:loc-1:inv-no-phone',
      portalAccountId: 'acc-1',
      consumptionId: 'loc-1',
      invoiceId: 'inv-no-phone',
      invoiceNumber: 'NP-101',
      locationName: 'Biserica Fără Telefon',
      providerName: 'Energie',
      issueDate: '2026-12-10',
      amountBani: '10000',
      sourceIban: 'RO49AAAA1B31007593840000',
      destinationIban: 'RO98RNCB0074029236240001',
      beneficiaryName: 'BISERICA ADVENTISTA ZIUA SAPTEA CM',
      paymentReference: 'ENERGIE/REF/NP-101',
      referenceCompacted: false,
      exceedsReferenceLimit: false,
      exceedsWarningCeiling: false,
      exceedsHardBlockCeiling: false,
      cashierName: 'Casier Fără Tel',
      cashierPhoneE164: '',
      whatsappPreviewText: 'Salut',
      whatsappBlockedReason: 'Numărul lipsește.',
      missingCashierPhone: true,
      isPersonalLocation: false,
      warnings: [],
      hardBlocks: []
    };

    const html = renderToStaticMarkup(
      React.createElement(SafetyCard, {
        previews: [preview],
        allowedConferenceIbans: ['RO98RNCB0074029236240001'],
        sourceAccounts: [
          {
            iban: 'RO49AAAA1B31007593840000',
            label: 'Cont Sintetic',
            currency: 'RON',
            availableBalanceBani: '500000',
            isDefault: true
          }
        ],
        selectedSourceIban: 'RO49AAAA1B31007593840000',
        onSelectSourceIban: vi.fn(),
        georgeReady: true,
        whatsappMode: 'wa_me_manual',
        onConfirmStart: vi.fn(),
        onSwitchToManualAttach: vi.fn(),
        onCancel: vi.fn(),
        starting: false
      })
    );

    expect(html).not.toContain('role="switch"');
    expect(html).not.toContain('Nu trimite');
    expect(html).not.toContain('1 factură ·');
    expect(html).toContain('Mesaj WhatsApp către casier');
    expect(html).toContain('Lipsește numărul casierului');
    expect(html).toContain('Încheie fără mesaj');
    expect(html.indexOf('IBAN destinatar')).toBeLessThan(html.indexOf('Mesaj WhatsApp către casier'));
  });

  it('SafetyCard single invoice omits redundant summary, places WhatsApp row after bank details, and distinguishes safe vs auto mode', () => {
    const preview: PreparedPaymentPreview = {
      invoiceRecordId: 'acc-1:loc-1:inv-single',
      portalAccountId: 'acc-1',
      consumptionId: 'loc-1',
      invoiceId: 'inv-single',
      invoiceNumber: 'SG-001',
      locationName: 'Biserica Alfa',
      providerName: 'ELECTRICA FURNIZARE SA',
      issueDate: '2026-12-10',
      amountBani: '24850',
      sourceIban: 'RO49AAAA1B31007593840000',
      destinationIban: 'RO98RNCB0074029236240001',
      beneficiaryName: 'BISERICA ADVENTISTA ZIUA SAPTEA CM',
      paymentReference: 'ELECTRICA/REF/SG-001',
      referenceCompacted: false,
      exceedsReferenceLimit: false,
      exceedsWarningCeiling: false,
      exceedsHardBlockCeiling: false,
      cashierName: 'Fr. Mihai Ionescu',
      cashierPhoneE164: '+40700000111',
      whatsappPreviewText: 'Mesaj preview unic',
      whatsappBlockedReason: null,
      missingCashierPhone: false,
      isPersonalLocation: false,
      warnings: [],
      hardBlocks: []
    };

    const baseProps = {
      previews: [preview],
      allowedConferenceIbans: ['RO98RNCB0074029236240001'],
      sourceAccounts: [
        {
          iban: 'RO49AAAA1B31007593840000',
          label: 'Cont Sintetic',
          currency: 'RON',
          availableBalanceBani: '500000',
          isDefault: true
        }
      ],
      selectedSourceIban: 'RO49AAAA1B31007593840000',
      onSelectSourceIban: vi.fn(),
      georgeReady: true,
      onConfirmStart: vi.fn(),
      onSwitchToManualAttach: vi.fn(),
      onCancel: vi.fn(),
      starting: false
    };

    const safeHtml = renderToStaticMarkup(
      React.createElement(SafetyCard, { ...baseProps, whatsappMode: 'wa_me_manual' })
    );
    expect(safeHtml).not.toContain('1 factură ·');
    expect(safeHtml).not.toContain('Nu trimite');
    expect(safeHtml).toContain('Mesaj WhatsApp către casier');
    expect(safeHtml).toContain('Fr. Mihai Ionescu');
    expect(safeHtml).toContain('După plată, tu trimiți mesajul din WhatsApp.');
    expect(safeHtml).toContain('Mesaj preview unic');
    expect(safeHtml).toContain('role="switch"');
    expect(safeHtml.indexOf('Referință plată')).toBeLessThan(
      safeHtml.indexOf('Mesaj WhatsApp către casier')
    );

    const autoHtml = renderToStaticMarkup(
      React.createElement(SafetyCard, { ...baseProps, whatsappMode: 'web_cdp_auto' })
    );
    expect(autoHtml).toContain('După plată, mesajul și dovada se trimit automat pe WhatsApp.');
  });

  it('SafetyCard multi-invoice (3 invoices) shows dedicated WhatsApp row on every collapsed card with preview only on expanded card', () => {
    const makePreview = (
      id: string,
      over: Partial<PreparedPaymentPreview> = {}
    ): PreparedPaymentPreview => ({
      invoiceRecordId: id,
      portalAccountId: 'acc-1',
      consumptionId: 'loc-1',
      invoiceId: id,
      invoiceNumber: `NR-${id}`,
      locationName: `Biserica ${id}`,
      providerName: 'Furnizor Sintetic',
      issueDate: '2026-12-10',
      amountBani: '10000',
      sourceIban: 'RO49AAAA1B31007593840000',
      destinationIban: 'RO98RNCB0074029236240001',
      beneficiaryName: 'BISERICA ADVENTISTA ZIUA SAPTEA CM',
      paymentReference: `REF-${id}`,
      referenceCompacted: false,
      exceedsReferenceLimit: false,
      exceedsWarningCeiling: false,
      exceedsHardBlockCeiling: false,
      cashierName: `Casier ${id}`,
      cashierPhoneE164: '+40700000222',
      whatsappPreviewText: `PREVIEW-${id}`,
      whatsappBlockedReason: null,
      missingCashierPhone: false,
      isPersonalLocation: false,
      warnings: [],
      hardBlocks: [],
      ...over
    });

    const html = renderToStaticMarkup(
      React.createElement(SafetyCard, {
        previews: [
          makePreview('1'),
          makePreview('2'),
          makePreview('3', { missingCashierPhone: true, cashierPhoneE164: '' })
        ],
        allowedConferenceIbans: ['RO98RNCB0074029236240001'],
        sourceAccounts: [
          {
            iban: 'RO49AAAA1B31007593840000',
            label: 'Cont Sintetic',
            currency: 'RON',
            availableBalanceBani: '500000',
            isDefault: true
          }
        ],
        selectedSourceIban: 'RO49AAAA1B31007593840000',
        onSelectSourceIban: vi.fn(),
        georgeReady: true,
        whatsappMode: 'wa_me_manual',
        onConfirmStart: vi.fn(),
        onSwitchToManualAttach: vi.fn(),
        onCancel: vi.fn(),
        starting: false
      })
    );

    // Every card (1 expanded + 2 collapsed) has its dedicated visible WhatsApp row title
    expect(html.match(/>Mesaj WhatsApp către casier<\/span>/g)?.length).toBe(3);
    // Only 2 switches (invoices 1 & 2); missing-phone invoice 3 uses neutral button
    expect(html.match(/role="switch"/g)?.length).toBe(2);
    expect(html).toContain('Încheie fără mesaj');
    expect(html).not.toContain('Nu trimite');
    // Preview rendered ONLY for expanded card #1
    expect(html).toContain('PREVIEW-1');
    expect(html).not.toContain('PREVIEW-2');
    expect(html).not.toContain('PREVIEW-3');
    // Multi-invoice summary IS shown
    expect(html).toContain('3 facturi');
    // Zero switch or WhatsApp label inside any .card-header
    const headerBlocks = html.match(/<div class="card-header"[\s\S]*?<\/div>\s*<\/div>/g) ?? [];
    for (const block of headerBlocks) {
      expect(block).not.toContain('role="switch"');
      expect(block).not.toContain('Încheie fără mesaj');
    }

    // Personal location renders personal note and zero switch
    const personalHtml = renderToStaticMarkup(
      React.createElement(SafetyCard, {
        previews: [
          makePreview('p', {
            isPersonalLocation: true,
            cashierName: '',
            cashierPhoneE164: '',
            whatsappBlockedReason: 'Locație personală'
          })
        ],
        allowedConferenceIbans: ['RO98RNCB0074029236240001'],
        sourceAccounts: [
          {
            iban: 'RO49AAAA1B31007593840000',
            label: 'Cont Sintetic',
            currency: 'RON',
            availableBalanceBani: '500000',
            isDefault: true
          }
        ],
        selectedSourceIban: 'RO49AAAA1B31007593840000',
        onSelectSourceIban: vi.fn(),
        georgeReady: true,
        whatsappMode: 'wa_me_manual',
        onConfirmStart: vi.fn(),
        onSwitchToManualAttach: vi.fn(),
        onCancel: vi.fn(),
        starting: false
      })
    );
    expect(personalHtml).not.toContain('role="switch"');
    expect(personalHtml).toContain('Locație personală — dovada se încarcă pe portal fără mesaj către casier.');
  });
});

describe('Wave 2A — createCoalescedRefreshController', () => {
  function deferred<T>() {
    let resolve!: (v: T) => void;
    let reject!: (err: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  it('ignores stale out-of-order listTransfers() responses from overlapping idle onDashboardEvent calls', async () => {
    const t1 = deferred<string[]>();
    const t2 = deferred<string[]>();
    let fetchCount = 0;
    let appliedTransfers: string[] = [];
    let appliedSnap = '';

    const ctrl = createCoalescedRefreshController<string, object, string[], object, null>({
      fetchFullState: async () => ({
        snapshot: 'full',
        settings: {},
        transfers: ['full'],
        browser: {},
        batch: null
      }),
      fetchTransfers: () => (++fetchCount === 1 ? t1.promise : t2.promise),
      applyFullState: () => {},
      applySnapshot: (s) => {
        appliedSnap = s;
      },
      applyTransfers: (list) => {
        appliedTransfers = list;
      }
    });

    ctrl.onDashboardEvent('snap-1');
    ctrl.onDashboardEvent('snap-2');
    expect(appliedSnap).toBe('snap-2');

    // Second event's transfers resolve FIRST, then first event's stale transfers resolve LATER
    t2.resolve(['new-tr']);
    await Promise.resolve();
    await Promise.resolve();
    expect(appliedTransfers).toEqual(['new-tr']);

    t1.resolve(['stale-tr']);
    await Promise.resolve();
    await Promise.resolve();
    expect(appliedTransfers).toEqual(['new-tr']); // stale response ignored!
  });

  it('runs a trailing full refresh when onDashboardEvent arrives while refresh() is in flight', async () => {
    const firstFull = deferred<{
      snapshot: string;
      settings: object;
      transfers: string[];
      browser: object;
      batch: null;
    }>();
    let fullCalls = 0;
    let appliedSnap = '';
    let appliedTransfers: string[] = [];

    const ctrl = createCoalescedRefreshController<string, object, string[], object, null>({
      fetchFullState: async () => {
        fullCalls += 1;
        if (fullCalls === 1) return firstFull.promise;
        return {
          snapshot: 'post-payment-snap',
          settings: {},
          transfers: ['post-payment-tr'],
          browser: {},
          batch: null
        };
      },
      fetchTransfers: async () => [],
      applyFullState: (st) => {
        appliedSnap = st.snapshot;
      },
      applySnapshot: (s) => {
        appliedSnap = s;
      },
      applyTransfers: (list) => {
        appliedTransfers = list;
      }
    });

    const p = ctrl.refresh();
    expect(ctrl.isInFlight()).toBe(true);

    // Event arrives mid-refresh -> must NOT be dropped!
    ctrl.onDashboardEvent('mid-flight-event');

    firstFull.resolve({
      snapshot: 'old-snap',
      settings: {},
      transfers: ['old-tr'],
      browser: {},
      batch: null
    });

    const finalSnap = await p;
    expect(fullCalls).toBe(2); // trailing full refresh ran!
    expect(finalSnap).toBe('post-payment-snap');
    expect(appliedSnap).toBe('post-payment-snap');
    expect(appliedTransfers).toEqual(['post-payment-tr']);
    expect(ctrl.isInFlight()).toBe(false);
  });

  it('returns null when a subsequent refresh() fails after an earlier successful refresh', async () => {
    let shouldFail = false;
    const errors: unknown[] = [];

    const ctrl = createCoalescedRefreshController<string, object, string[], object, null>({
      fetchFullState: async () => {
        if (shouldFail) throw new Error('DB read error');
        return {
          snapshot: 'ok-snap',
          settings: {},
          transfers: ['ok-tr'],
          browser: {},
          batch: null
        };
      },
      fetchTransfers: async () => [],
      applyFullState: () => {},
      applySnapshot: () => {},
      applyTransfers: () => {},
      onError: (e) => errors.push(e)
    });

    expect(await ctrl.refresh()).toBe('ok-snap');
    shouldFail = true;
    expect(await ctrl.refresh()).toBeNull(); // never masks failure with stale 'ok-snap'!
    expect(errors).toHaveLength(1);
  });
});
