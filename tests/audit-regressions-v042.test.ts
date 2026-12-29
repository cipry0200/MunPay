import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { extractText, getDocumentProxy } from 'unpdf';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildCashierAmountRequestMessage,
  buildCashierRequestSlipModel,
  evaluateCashierRequestEligibility
} from '../src/shared/cashier-request';
import { analyzeConsumptionAnomaly } from '../src/shared/consumption-anomaly';
import {
  formatRoDateBucharest,
  formatRoDateTimeBucharest,
  getRelativeDueDateBadge,
  toBucharestDateKey
} from '../src/shared/date-ro';
import { MUNTENIA_CONFERENCE_BENEFICIARY, MUNTENIA_CONFERENCE_IBAN } from '../src/shared/iban';
import {
  buildInvoiceSearchHaystack,
  matchesMoneyQuery,
  matchesNormalizedQuery,
  matchesParsedMoney,
  matchesSearchTokens,
  normalizeSearchText,
  parseMoneySearchCriteria,
  parseSearchMoneyBani,
  tokenizeSearchQuery
} from '../src/shared/search-normalize';
import type {
  AppSettings,
  ChurchLocation,
  DashboardSnapshot,
  InvoiceLineItem,
  InvoiceRecord,
  PaymentTransfer,
  PortalAccount,
  PreparedPaymentPreview
} from '../src/shared/types';
import {
  buildCashierMonthlySummaryData,
  DiagnosticRedactor,
  PaymentOrchestrator,
  PdfVerifier,
  renderCashierMonthlyPdfBuffer,
  ReportsService
} from '../src/main/core';
import { ArchiveFs, BackupCrypto, LedgerStore } from '../src/main/storage';
import { SafetyCard } from '../src/renderer/src/components/SafetyCard';
import { SolicitaSumaModal } from '../src/renderer/src/components/SolicitaSumaModal';
import { WhatsAppSafeSheet } from '../src/renderer/src/components/WhatsAppSafeSheet';
import { FacturiScreen } from '../src/renderer/src/screens/FacturiScreen';
import { IstoricDoveziScreen } from '../src/renderer/src/screens/IstoricDoveziScreen';

const SYNTH_SOURCE_IBAN = 'RO49AAAA1B31007593840000';
const tempDirs: string[] = [];

function makeTempRoot(label = 'v042'): string {
  const dir = mkdtempSync(join(tmpdir(), `um-${label}-`));
  tempDirs.push(dir);
  return dir;
}

function makeSettings(overrides?: Partial<AppSettings>): AppSettings {
  return {
    defaultSourceIban: SYNTH_SOURCE_IBAN,
    defaultSourceLabel: 'Cont Sintetic RON',
    allowedConferenceIbans: [MUNTENIA_CONFERENCE_IBAN],
    amountWarningBani: '500000',
    amountHardBlockBani: '1500000',
    whatsappMode: 'wa_me_manual',
    whatsappAutoSendTosAccepted: false,
    customBrowserPath: '',
    remoteManifestEnabled: false,
    remoteManifestUrl: '',
    proofTemplateTu: 'Salut {{casier}}! Dovada {{nrFactura}} {{suma}} {{dataPlata}}',
    proofTemplatePolite: 'Bună ziua {{casier}}! Dovada {{nrFactura}} {{suma}} {{dataPlata}}',
    reimbursementTemplateTu: 'Salut {{casier}}! Fonduri proprii {{nrFactura}} {{suma}} {{dataPlata}}',
    reimbursementTemplatePolite:
      'Bună ziua {{casier}}! Fonduri proprii {{nrFactura}} {{suma}} {{dataPlata}}',
    hasStoredGeorgeUserId: true,
    hasCompletedOnboarding: true,
    manifestVersion: '1.0.0',
    manifestGeorgeReady: true,
    ...overrides
  };
}

function makeAccount(id: string, label: string, kind: PortalAccount['kind'] = 'biserici'): PortalAccount {
  return {
    id,
    label,
    email: `${id}@example.invalid`,
    kind,
    hasStoredPassword: true,
    lastSyncAt: '2026-12-20T10:00:00.000Z',
    lastAnafSyncAt: '2026-12-20T10:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-12-20T10:00:00.000Z'
  };
}

function makeLocation(overrides?: Partial<ChurchLocation>): ChurchLocation {
  return {
    portalAccountId: 'acc-0',
    consumptionId: 'C',
    name: 'Biserica Câmpina',
    iban: MUNTENIA_CONFERENCE_IBAN,
    payEnabled: true,
    payOpEnabled: false,
    rule: 'BANK_TRANSFER',
    cashierName: 'Andrei Test',
    cashierPhoneE164: '+40700000201',
    formality: 'tu',
    sendReimbursementTemplate: false,
    dashboardBalanceBani: '0',
    computedBalanceBani: '0',
    balanceReconciled: true,
    lastSyncAt: '2026-12-20T10:00:00.000Z',
    updatedAt: '2026-12-20T10:00:00.000Z',
    ...overrides
  };
}

function makeInvoice(overrides?: Partial<InvoiceRecord>): InvoiceRecord {
  const portalAccountId = overrides?.portalAccountId ?? 'acc-0';
  const consumptionId = overrides?.consumptionId ?? 'C';
  const invoiceId = overrides?.invoiceId ?? 'inv-1';
  const sumaBani = overrides?.sumaBani ?? '24850';
  const paidAmountBani = overrides?.paidAmountBani ?? (overrides?.isPaid ? sumaBani : '0');
  const remainingBani =
    overrides?.remainingBani ?? (BigInt(sumaBani) - BigInt(paidAmountBani)).toString();
  return {
    id: overrides?.id ?? `${portalAccountId}:${consumptionId}:${invoiceId}`,
    portalAccountId,
    consumptionId,
    invoiceId,
    locationName: overrides?.locationName ?? 'Biserica Câmpina',
    providerName: overrides?.providerName ?? 'Electrica Furnizare',
    cif: overrides?.cif ?? 'RO12345678',
    invoiceNumber: overrides?.invoiceNumber ?? 'EL-2026-01',
    referintaConferinta: overrides?.referintaConferinta ?? 'REF01',
    issueDate: overrides?.issueDate ?? '2026-12-10',
    dueDate: overrides?.dueDate !== undefined ? overrides.dueDate : '2026-12-28',
    sumaBani,
    paidAmountBani,
    remainingBani,
    currencyId: overrides?.currencyId ?? 'RON',
    paidFlag: overrides?.paidFlag ?? Boolean(overrides?.isPaid),
    paymentStatus: overrides?.paymentStatus ?? (overrides?.isPaid ? 1 : 0),
    isPaid: overrides?.isPaid ?? false,
    documentsBlobId: overrides?.documentsBlobId ?? null,
    hasAttachment: overrides?.hasAttachment ?? false,
    opNumber: overrides?.opNumber ?? null,
    opDate: overrides?.opDate ?? null,
    classification: overrides?.classification ?? (overrides?.isPaid ? 'PAID' : 'PAYABLE'),
    blockingReason: overrides?.blockingReason ?? null,
    sharedSiblingLocations: overrides?.sharedSiblingLocations ?? [],
    offsettingPairInvoiceIds: overrides?.offsettingPairInvoiceIds ?? [],
    destinationIban: overrides?.destinationIban ?? MUNTENIA_CONFERENCE_IBAN,
    payEnabled: overrides?.payEnabled ?? true,
    activeTransferId: overrides?.activeTransferId ?? null,
    activeTransferStatus: overrides?.activeTransferStatus ?? null,
    isHidden: overrides?.isHidden ?? false,
    updatedAt: overrides?.updatedAt ?? '2026-12-20T10:00:00.000Z'
  };
}

function makeTransfer(overrides?: Partial<PaymentTransfer>): PaymentTransfer {
  const now = '2026-12-20T10:00:00.000Z';
  return {
    id: overrides?.id ?? 'tr-1',
    batchId: overrides?.batchId ?? null,
    portalAccountId: overrides?.portalAccountId ?? 'acc-0',
    consumptionId: overrides?.consumptionId ?? 'C',
    invoiceId: overrides?.invoiceId ?? 'inv-1',
    invoiceNumber: overrides?.invoiceNumber ?? 'EL-2026-01',
    locationName: overrides?.locationName ?? 'Biserica Câmpina',
    providerName: overrides?.providerName ?? 'Electrica Furnizare',
    issueDate: overrides?.issueDate ?? '2026-12-10',
    amountBani: overrides?.amountBani ?? '24850',
    currency: 'RON',
    sourceIban: overrides?.sourceIban ?? SYNTH_SOURCE_IBAN,
    destinationIban: overrides?.destinationIban ?? MUNTENIA_CONFERENCE_IBAN,
    beneficiaryName: overrides?.beneficiaryName ?? MUNTENIA_CONFERENCE_BENEFICIARY,
    paymentReference: overrides?.paymentReference ?? 'ELECTRICA/REF01/EL-2026-01',
    referenceCompacted: overrides?.referenceCompacted ?? false,
    status: overrides?.status ?? 'COMPLETED',
    bankOrderId: overrides?.bankOrderId !== undefined ? overrides.bankOrderId : 'ORD-001',
    balanceBeforeBani: overrides?.balanceBeforeBani ?? null,
    balanceAfterBani: overrides?.balanceAfterBani ?? null,
    preSubmitOrderIds: overrides?.preSubmitOrderIds ?? [],
    proofSource: overrides?.proofSource ?? 'george_cdp',
    proofVerificationMethod: overrides?.proofVerificationMethod ?? 'official_modal_dom_verified',
    stagingPdfPath: overrides?.stagingPdfPath ?? null,
    archivedPdfPath: overrides?.archivedPdfPath !== undefined ? overrides.archivedPdfPath : '/tmp/proof.pdf',
    pdfSha256: overrides?.pdfSha256 ?? 'a'.repeat(64),
    pdfSizeBytes: overrides?.pdfSizeBytes ?? 1024,
    portalBlobId: overrides?.portalBlobId ?? 'blob-1',
    portalVerifiedAt: overrides?.portalVerifiedAt ?? now,
    whatsappMode: overrides?.whatsappMode !== undefined ? overrides.whatsappMode : 'wa_me_manual',
    whatsappTemplateMode:
      overrides?.whatsappTemplateMode !== undefined ? overrides.whatsappTemplateMode : null,
    skipWhatsApp: overrides?.skipWhatsApp ?? false,
    whatsappAckAt: overrides?.whatsappAckAt ?? now,
    bankConfirmedAt: overrides?.bankConfirmedAt !== undefined ? overrides.bankConfirmedAt : now,
    submittedAt: overrides?.submittedAt ?? now,
    pushExpiresAt: overrides?.pushExpiresAt ?? null,
    lastErrorCode: overrides?.lastErrorCode ?? null,
    lastErrorMessageRo: overrides?.lastErrorMessageRo ?? null,
    lastErrorTechnical: overrides?.lastErrorTechnical ?? null,
    createdAt: overrides?.createdAt ?? '2026-11-29T08:00:00.000Z',
    updatedAt: overrides?.updatedAt ?? now
  };
}

function makeSnapshot(invoices: InvoiceRecord[], accounts?: PortalAccount[], locations?: ChurchLocation[]): DashboardSnapshot {
  const portalAccounts = accounts ?? [makeAccount('acc-0', 'District Zero')];
  const locs = locations ?? [makeLocation()];
  return {
    portalAccounts,
    locations: locs,
    invoices,
    attentionItems: [],
    totalPayableBani: invoices
      .filter((i) => i.classification === 'PAYABLE' && !i.isPaid && !i.isHidden && !i.activeTransferId)
      .reduce((acc, i) => acc + BigInt(i.remainingBani), 0n)
      .toString(),
    totalDashboardBalanceBani: '0',
    allBalancesReconciled: true,
    truncatedLocationIds: [],
    lastAnafSyncAt: '2026-12-20T10:00:00.000Z',
    lastLocalSyncAt: '2026-12-20T10:00:00.000Z',
    needsKeychainReauth: false,
    hasCompletedOnboarding: true
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe('v0.4.2 — Search normalization & Bucharest date helpers', () => {
  it('handles Romanian cedilla/comma-below diacritics and money queries accurately', () => {
    expect(normalizeSearchText('Biserica Câmpina — Şcoala / Țara')).toBe(
      'biserica campina — scoala / tara'
    );
    expect(normalizeSearchText('şțŞȚăâî')).toBe('ststaai');
    // ASCII fast-path & exotic non-Romanian accented characters
    expect(normalizeSearchText('  DEMO   EL-2026-01  ')).toBe('demo el-2026-01');
    expect(normalizeSearchText('Café München')).toBe('cafe munchen');

    expect(parseSearchMoneyBani('10,00')).toBe(1000n);
    expect(parseSearchMoneyBani('1.234,56')).toBe(123456n);
    expect(parseSearchMoneyBani('248,5')).toBe(24850n);
    expect(parseSearchMoneyBani('248,50 RON')).toBe(24850n);
    expect(parseSearchMoneyBani('1 234,56')).toBe(123456n);
    expect(parseSearchMoneyBani('Campina')).toBeNull();

    expect(matchesMoneyQuery('24850', '248,5')).toBe(true);
    expect(matchesMoneyQuery('24850', '248')).toBe(true);
    expect(matchesMoneyQuery('123456', '1.234,56')).toBe(true);
    expect(matchesMoneyQuery('1000', '10,00')).toBe(true);
    expect(matchesMoneyQuery('1050', '10,00')).toBe(false);

    // Pre-parsed money & token helpers
    const exactCriteria = parseMoneySearchCriteria('10,00');
    expect(exactCriteria).toEqual({ queryBani: 1000n, exactOnly: true });
    expect(matchesParsedMoney('1000', exactCriteria)).toBe(true);
    expect(matchesParsedMoney('1050', exactCriteria)).toBe(false);
    const intCriteria = parseMoneySearchCriteria('248');
    expect(intCriteria).toEqual({ queryBani: 24800n, exactOnly: false });
    expect(matchesParsedMoney('24850', intCriteria)).toBe(true);
    expect(matchesParsedMoney('24850', null)).toBe(false);

    const tokens = tokenizeSearchQuery(normalizeSearchText('Biserica   Campina'));
    expect(tokens).toEqual(['biserica', 'campina']);

    const inv = makeInvoice({ locationName: 'Biserica Câmpina', sumaBani: '123456' });
    const hay = buildInvoiceSearchHaystack(inv);
    expect(matchesNormalizedQuery(hay, normalizeSearchText('Campina'))).toBe(true);
    expect(matchesSearchTokens(hay, tokens)).toBe(true);
    expect(matchesSearchTokens(hay, tokenizeSearchQuery('campina speranta'))).toBe(false);
  });

  it('formats Europe/Bucharest midnight boundaries and relative due-date badges accurately', () => {
    expect(toBucharestDateKey('2026-11-30T22:30:00Z')).toBe('2026-12-01');
    expect(formatRoDateBucharest('2026-11-30T22:30:00Z')).toContain('1 dec. 2026');
    expect(formatRoDateTimeBucharest('2026-11-30T22:30:00Z')).toContain('00:30');
    expect(formatRoDateBucharest('2026-12-01')).toContain('1 dec. 2026');

    const now = new Date('2026-12-20T10:00:00Z');
    expect(getRelativeDueDateBadge('2026-12-20', now)?.label).toBe('Scadentă astăzi');
    expect(getRelativeDueDateBadge('2026-12-21', now)?.label).toBe('Scadentă mâine');
    expect(getRelativeDueDateBadge('2026-12-24', now)?.label).toBe('Peste 4 zile');
    expect(getRelativeDueDateBadge('2026-12-17', now)?.label).toMatch(/^Întârziată/);
  });
});

describe('v0.4.2 — IstoricDoveziScreen truthfulness, account separation & resend labels', () => {
  it('renders UNKNOWN_PENDING_RECONCILE without "Plătită", Bucharest midnight date, missing date honesty, dual-account filters, and resend buttons', () => {
    const acc0 = makeAccount('A0', 'District Alfa');
    const acc1 = makeAccount('A1', 'District Beta');
    const loc0 = makeLocation({ portalAccountId: 'A0', consumptionId: 'C', name: 'Biserica Unirii' });
    const loc1 = makeLocation({ portalAccountId: 'A1', consumptionId: 'C', name: 'Biserica Unirii' });

    const trUnknown = makeTransfer({
      id: 'tr-unk',
      portalAccountId: 'A0',
      consumptionId: 'C',
      invoiceNumber: 'UNK-01',
      status: 'UNKNOWN_PENDING_RECONCILE',
      bankConfirmedAt: null,
      submittedAt: '2026-12-20T09:00:00.000Z'
    });
    const trMidnight = makeTransfer({
      id: 'tr-mid',
      portalAccountId: 'A0',
      consumptionId: 'C',
      invoiceNumber: 'MID-01',
      status: 'COMPLETED',
      whatsappMode: 'skipped_user',
      skipWhatsApp: true,
      bankConfirmedAt: '2026-11-30T22:30:00Z'
    });
    const trNoBankDate = makeTransfer({
      id: 'tr-nodate',
      portalAccountId: 'A1',
      consumptionId: 'C',
      invoiceNumber: 'NODATE-01',
      status: 'COMPLETED',
      whatsappMode: 'wa_me_manual',
      bankConfirmedAt: null,
      createdAt: '2026-10-05T08:00:00.000Z'
    });

    const html = renderToStaticMarkup(
      React.createElement(IstoricDoveziScreen, {
        transfers: [trUnknown, trMidnight, trNoBankDate],
        locations: [loc0, loc1],
        portalAccounts: [acc0, acc1],
        busyTransferId: null,
        onOpenPdf: vi.fn(),
        onRevealPdf: vi.fn(),
        onResumeTransfer: vi.fn(),
        onAutoReconcile: vi.fn(),
        onDeleteFailedTransfer: vi.fn(),
        onClearFailedTransfers: vi.fn(),
        onSendWhatsAppForTransfer: vi.fn(),
        onMarkCompletedWithoutWhatsApp: vi.fn(),
        onRecoverMissingPdf: vi.fn()
      })
    );

    // UNKNOWN_PENDING_RECONCILE never displays "Plătită" on its row
    expect(html).toContain('Inițiată:');
    expect(html).toContain('BCR George');
    // Midnight boundary rendered in Europe/Bucharest
    expect(html).toContain('1 dec. 2026');
    // Missing bankConfirmedAt shows honest label (never createdAt Oct 2026)
    expect(html).toContain('Data plății necunoscută');
    expect(html).not.toContain('5 oct. 2026');
    // Dual-account disambiguation for identical consumptionId 'C' and same name
    expect(html).toContain('District Alfa');
    expect(html).toContain('District Beta');
    expect(html).toContain('value="A0:C"');
    expect(html).toContain('value="A1:C"');
    // Truthful resend button labels
    expect(html).toContain('Trimite dovada din nou');
    expect(html).toContain('Trimite dovada');
  });
});

describe('v0.4.2 — FacturiScreen locked exclusion, relative due dates & clean rendering', () => {
  it('excludes locked UNKNOWN_PENDING_RECONCILE invoice from De plată count and shows relative due-date badge', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-26T10:00:00Z'));
      const todayIso = '2026-12-26';
      const invPayable = makeInvoice({
        invoiceId: 'p-1',
        invoiceNumber: 'PAY-01',
        locationName: 'Biserica Câmpina',
        dueDate: todayIso
      });
      const invLocked = makeInvoice({
        invoiceId: 'l-1',
        invoiceNumber: 'LOCK-01',
        locationName: 'Biserica Blocat',
        activeTransferId: 'tr-lock',
        activeTransferStatus: 'UNKNOWN_PENDING_RECONCILE'
      });

      const html = renderToStaticMarkup(
        React.createElement(FacturiScreen, {
          snapshot: makeSnapshot([invPayable, invLocked]),
          transfers: [
            makeTransfer({
              id: 'tr-lock',
              invoiceId: 'l-1',
              invoiceNumber: 'LOCK-01',
              status: 'UNKNOWN_PENDING_RECONCILE'
            })
          ],
          syncing: false,
          syncProgress: null,
          busyTransferId: null,
          isDemoMode: true,
          onSync: vi.fn(),
          onStartPaySelected: vi.fn(),
          onOpenManualAttach: vi.fn(),
          onOpenPortalAlreadyPaidCashierOnly: vi.fn(),
          onLoadInvoiceLines: vi.fn(async () => []),
          onAutoReconcile: vi.fn(),
          onResumePartial: vi.fn(),
          onManualResolve: vi.fn(),
          onPickProofFile: vi.fn(async () => null),
          onGoToSettings: vi.fn()
        })
      );

      expect(html).toContain('PAY-01');
      expect(html).not.toContain('LOCK-01'); // excluded from De plată!
      expect(html).toContain('Scadentă astăzi');
      expect(html).toContain('Biserica Câmpina');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('v0.4.2 — WhatsAppSafeSheet strict truthfulness', () => {
  it('disables copy/open/confirm when prerequisites are missing and avoids false "copiat" claim', () => {
    const html = renderToStaticMarkup(
      React.createElement(WhatsAppSafeSheet, {
        cashierName: 'Casier',
        cashierPhone: '',
        messageText: '',
        waMeUrl: null,
        pdfPath: null,
        whatsappReady: false,
        onOpenWhatsApp: vi.fn(),
        onRevealPdf: vi.fn(),
        onConfirmSent: vi.fn(),
        onFinishWithoutMessage: vi.fn(),
        onDefer: vi.fn(),
        onGoToSettings: vi.fn(),
        onRecoverOrAttachPdf: vi.fn()
      })
    );

    expect(html).not.toContain('deja pregătit și copiat');
    expect(html).toContain('Completează telefonul în Setări');
    expect(html).toContain('Recuperează / atașează PDF');
    // All primary send/copy/confirm buttons disabled
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>[\s\S]*?Am trimis dovada/);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>[\s\S]*?Copiază mesajul/);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>[\s\S]*?Deschide WhatsApp/);
  });

  it('hides financial confirmation in isResendOnly mode and blocks personal locations', () => {
    const resendHtml = renderToStaticMarkup(
      React.createElement(WhatsAppSafeSheet, {
        cashierName: 'Casier',
        cashierPhone: '+40700000201',
        messageText: 'Mesaj dovadă',
        waMeUrl: 'https://wa.me/40700000201',
        pdfPath: '/tmp/proof.pdf',
        isResendOnly: true,
        onOpenWhatsApp: vi.fn(),
        onRevealPdf: vi.fn(),
        onConfirmSent: vi.fn(),
        onFinishWithoutMessage: vi.fn(),
        onDefer: vi.fn()
      })
    );
    expect(resendHtml).not.toContain('Am trimis dovada');
    expect(resendHtml).not.toContain('Încheie fără mesaj');
    expect(resendHtml).toContain('Închide');

    const persHtml = renderToStaticMarkup(
      React.createElement(WhatsAppSafeSheet, {
        cashierName: '',
        cashierPhone: '',
        messageText: '',
        waMeUrl: null,
        pdfPath: '/tmp/proof.pdf',
        isPersonal: true,
        onOpenWhatsApp: vi.fn(),
        onRevealPdf: vi.fn(),
        onConfirmSent: vi.fn(),
        onDefer: vi.fn()
      })
    );
    expect(persHtml).toContain('Locație personală');
  });
});

describe('v0.4.2 — SolicitaSumaModal, eligibility, slip privacy & SafetyCard template toggle', () => {
  it('enforces cashier request eligibility blocks/warnings and privacy-safe slip stamp', () => {
    const acc = makeAccount('acc-0', 'District');
    const loc = makeLocation();
    const persLoc = makeLocation({ rule: 'PERSONAL_NO_CASHIER' });

    expect(
      evaluateCashierRequestEligibility(makeInvoice({ isPaid: true }), loc, acc, []).eligible
    ).toBe(false);
    expect(
      evaluateCashierRequestEligibility(
        makeInvoice({ activeTransferId: 't1', activeTransferStatus: 'UNKNOWN_PENDING_RECONCILE' }),
        loc,
        acc,
        []
      ).eligible
    ).toBe(false);
    expect(evaluateCashierRequestEligibility(makeInvoice(), persLoc, acc, []).eligible).toBe(false);
    expect(evaluateCashierRequestEligibility(makeInvoice({ isHidden: true }), loc, acc, []).eligible).toBe(
      false
    );
    expect(
      evaluateCashierRequestEligibility(
        makeInvoice({ classification: 'CREDIT_OR_ZERO', sumaBani: '-1000', remainingBani: '-1000' }),
        loc,
        acc,
        []
      ).eligible
    ).toBe(false);
    expect(
      evaluateCashierRequestEligibility(
        makeInvoice({ classification: 'UNPAID_WITH_PROOF' }),
        loc,
        acc,
        []
      ).eligible
    ).toBe(false);

    const partialInv = makeInvoice({
      classification: 'PARTIAL_PAID',
      sumaBani: '50000',
      paidAmountBani: '20000',
      remainingBani: '30000',
      sharedSiblingLocations: ['loc-2']
    });
    const elig = evaluateCashierRequestEligibility(partialInv, loc, acc, []);
    expect(elig.eligible).toBe(true);
    expect(elig.warnings.length).toBeGreaterThanOrEqual(2);
    const msg = buildCashierAmountRequestMessage(makeSettings(), loc, partialInv);
    expect(msg).toContain('300,00 RON');
    expect(msg).not.toContain('500,00 RON');

    const slip = buildCashierRequestSlipModel(partialInv, loc);
    expect(slip.stampRo).toBe('SOLICITARE SUMĂ — NU ESTE DOVADĂ DE PLATĂ');
    const slipJson = JSON.stringify(slip);
    expect(slipJson).not.toContain('example.invalid');
    expect(slipJson).not.toContain('+40700000201');
    expect(slipJson).not.toContain(SYNTH_SOURCE_IBAN);

    const modalHtml = renderToStaticMarkup(
      React.createElement(SolicitaSumaModal, {
        invoice: partialInv,
        location: loc,
        portalAccount: acc,
        settings: makeSettings(),
        transfers: [],
        lastRequestedAtIso: new Date().toISOString(),
        onClose: vi.fn()
      })
    );
    expect(modalHtml).toContain('Solicită suma casierului');
    expect(modalHtml).toContain('Ai mai pregătit o solicitare pentru această factură');
    expect(modalHtml).toContain('strict restul de plată (300,00 RON)');
    expect(modalHtml).toContain('Include fișă vizuală informativă');
    expect(modalHtml).toMatch(/<button[^>]*disabled=""[^>]*>[\s\S]*?Deschide WhatsApp/);
  });

  it('SafetyCard shows per-invoice template segmented toggle, "Modifică opțiunea", and separates minorNotes from warnings', () => {
    const p1: PreparedPaymentPreview = {
      invoiceRecordId: 'acc-0:C:i1',
      portalAccountId: 'acc-0',
      consumptionId: 'C',
      invoiceId: 'i1',
      invoiceNumber: 'INV-1',
      locationName: 'Biserica Câmpina',
      providerName: 'Electrica',
      issueDate: '2026-12-10',
      amountBani: '10000',
      sourceIban: SYNTH_SOURCE_IBAN,
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: 'EL/REF/INV-1',
      referenceCompacted: true,
      exceedsReferenceLimit: false,
      exceedsWarningCeiling: false,
      exceedsHardBlockCeiling: false,
      cashierName: 'Andrei',
      cashierPhoneE164: '+40700000201',
      whatsappPreviewText: 'Dovada text',
      whatsappPreviewProofText: 'Doar dovada preview',
      whatsappPreviewReimbursementText: 'Decontare preview',
      defaultWhatsappTemplateMode: 'proof',
      whatsappBlockedReason: null,
      minorNotes: ['Numele furnizorului a fost scurtat în referință.'],
      warnings: [],
      hardBlocks: []
    };

    const html = renderToStaticMarkup(
      React.createElement(SafetyCard, {
        previews: [p1],
        allowedConferenceIbans: [MUNTENIA_CONFERENCE_IBAN],
        sourceAccounts: [
          {
            iban: SYNTH_SOURCE_IBAN,
            label: 'Cont RON',
            currency: 'RON',
            availableBalanceBani: '500000',
            isDefault: true
          }
        ],
        selectedSourceIban: SYNTH_SOURCE_IBAN,
        onSelectSourceIban: vi.fn(),
        georgeReady: true,
        whatsappMode: 'wa_me_manual',
        onConfirmStart: vi.fn(),
        onSwitchToManualAttach: vi.fn(),
        onCancel: vi.fn(),
        starting: false
      })
    );

    expect(html).toContain('Doar dovada');
    expect(html).toContain('Dovada și cerere de decontare');
    expect(html).toContain('Informații utile');
    expect(html).toContain('Numele furnizorului a fost scurtat');
  });
});

describe('v0.4.2 — Durable whatsappTemplateMode in PaymentOrchestrator + SQLite v7 + Backup V2', () => {
  it('persists per-invoice proof vs reimbursement across mixed batch, DB reopen, resume, and older v6 backup merge', async () => {
    const root = makeTempRoot('tpl-mode');
    const userDataDir = join(root, 'userData');
    const documentsDir = join(root, 'docs');
    const dbPath = join(userDataDir, 'ledger.sqlite');
    const archiveFs = new ArchiveFs({ userDataDir, documentsDir });
    const backupsDir = archiveFs.getBackupsDir();
    let ledger = new LedgerStore({ dbPath, backupsDir });
    ledger.open();
    const backupCrypto = new BackupCrypto(backupsDir, archiveFs);

    ledger.upsertPortalAccount(makeAccount('acc-0', 'District'));
    ledger.upsertLocationFromSync({
      portalAccountId: 'acc-0',
      consumptionId: 'C',
      name: 'Biserica Câmpina',
      iban: MUNTENIA_CONFERENCE_IBAN,
      payEnabled: true,
      payOpEnabled: false,
      dashboardBalanceBani: '0',
      computedBalanceBani: '0',
      balanceReconciled: true,
      lastSyncAt: '2026-12-20T10:00:00.000Z',
      rule: 'BANK_TRANSFER'
    });
    ledger.updateLocationConfig('acc-0', 'C', {
      rule: 'BANK_TRANSFER',
      cashierName: 'Andrei',
      cashierPhoneE164: '+40700000201',
      formality: 'tu',
      sendReimbursementTemplate: false
    });
    ledger.updateSettings(makeSettings());

    const inv1 = makeInvoice({ invoiceId: 't1', invoiceNumber: 'T-1', sumaBani: '10000' });
    const inv2 = makeInvoice({ invoiceId: 't2', invoiceNumber: 'T-2', sumaBani: '20000' });
    ledger.replaceInvoicesForAccount('acc-0', [inv1, inv2]);

    const sentTexts: Array<{ invoiceNumber: string; text: string }> = [];
    const buildOrch = (activeLedger: LedgerStore) =>
      new PaymentOrchestrator({
        ledger: activeLedger,
        vault: {
          initAfterAppReady: () => {},
          isAvailable: () => true,
          needsReauth: () => false,
          setPortalPassword: () => {},
          getPortalPassword: () => 'secret',
          hasPortalPassword: () => true,
          deletePortalPassword: () => {},
          setGeorgeUserId: () => {},
          getGeorgeUserId: () => 'USER1',
          hasGeorgeUserId: () => true,
          clearGeorgeUserId: () => {}
        },
        archiveFs,
        pdfVerifier: Object.assign(new PdfVerifier(), {
          verifyOfficialBankPdfStrict: async (filePath: string) => {
            const buf = readFileSync(filePath);
            return {
              valid: true,
              hasTextLayer: true,
              sizeBytes: buf.length,
              sha256: createHash('sha256').update(buf).digest('hex'),
              matchesDestinationIban: true,
              matchesSourceIban: true,
              matchesAmount: true,
              matchesReference: true,
              matchesInvoiceNumber: true,
              matchesOrderId: true,
              contradictions: [],
              extractedTextSample: '',
              outcome: 'verified' as const,
              reasonCode: 'PDF_VERIFIED_TEXT',
              verificationSource: 'native_text' as const,
              manualReviewRequired: false
            };
          },
          verifyOfficialBankPdf: (filePath: string) => {
            const buf = readFileSync(filePath);
            return {
              valid: true,
              hasTextLayer: true,
              sizeBytes: buf.length,
              sha256: createHash('sha256').update(buf).digest('hex'),
              matchesDestinationIban: true,
              matchesSourceIban: true,
              matchesAmount: true,
              matchesReference: true,
              matchesInvoiceNumber: true,
              matchesOrderId: true,
              contradictions: [],
              extractedTextSample: ''
            };
          }
        }) as never,
        portalAdapter: {
          syncAll: async () => {
            throw new Error('unused');
          },
          getInvoiceLines: async () => [],
          uploadPaymentProof: async () => ({
            verified: true,
            portalBlobId: 'blob-1',
            verifiedAt: '2026-12-20T10:05:00.000Z',
            siblingUpdatedIds: [],
            dashboardDeltaMatched: true
          }),
          verifyInvoicePaidWithProof: async (
            _a: unknown,
            _p: unknown,
            c: string,
            id: string
          ) => {
            const m = activeLedger.getInvoiceByRecordId(`acc-0:${c}:${id}`);
            return {
              found: true,
              isPaid: false,
              documentsBlobId: null,
              remainingBani: m?.remainingBani ?? '0',
              destinationIban: MUNTENIA_CONFERENCE_IBAN,
              currencyId: 'RON',
              paymentStatus: 0
            };
          }
        } as never,
        georgeAdapter: {
          openBankSession: async () => {},
          closeBankSession: async () => {},
          discoverSourceAccounts: async () => [],
          executeSingleTransfer: async (params: { stagingPdfPath: string; paymentReference: string }) => {
            const w = 300;
            const h = 200;
            const rowBytes = Math.ceil(w / 8);
            const imgBytes = Buffer.alloc(rowBytes * h, 0xff);
            for (let y = 20; y < 30; y++) {
              for (let x = 0; x < rowBytes; x++) imgBytes[y * rowBytes + x] = 0x00;
            }
            const content = `q 300 0 0 200 0 0 cm /Im1 Do Q\n${' '.repeat(5_000)}`;
            const objs: Buffer[] = [
              Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'ascii'),
              Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'ascii'),
              Buffer.from(
                '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /XObject << /Im1 5 0 R >> >> /Contents 4 0 R >>',
                'ascii'
              ),
              Buffer.from(`<< /Length ${content.length} >>\nstream\n${content}endstream`, 'ascii'),
              Buffer.concat([
                Buffer.from(
                  `<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceGray /BitsPerComponent 1 /Length ${imgBytes.length} >>\nstream\n`,
                  'ascii'
                ),
                imgBytes,
                Buffer.from('\nendstream', 'ascii')
              ])
            ];
            const parts: Buffer[] = [Buffer.from('%PDF-1.6\n', 'ascii')];
            const offsets: number[] = [];
            let pos = parts[0]!.length;
            for (let i = 0; i < objs.length; i++) {
              offsets.push(pos);
              const chunk = Buffer.concat([
                Buffer.from(`${i + 1} 0 obj\n`, 'ascii'),
                objs[i]!,
                Buffer.from('\nendobj\n', 'ascii')
              ]);
              parts.push(chunk);
              pos += chunk.length;
            }
            const xrefPos = pos;
            let trailer = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
            for (const off of offsets) {
              trailer += `${String(off).padStart(10, '0')} 00000 n \n`;
            }
            trailer += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
            parts.push(Buffer.from(trailer, 'ascii'));
            writeFileSync(params.stagingPdfPath, Buffer.concat(parts));
            return {
              kind: 'confirmed',
              bankOrderId: `ORD-${params.paymentReference}`,
              bankConfirmedAt: '2026-12-20T10:02:00.000Z',
              balanceBeforeBani: '500000',
              balanceAfterBani: '490000',
              pdfCapturedPath: params.stagingPdfPath,
              proofCaptureMethod: 'official_bcr_server_pdf',
              modalDomVerified: true,
              preSubmitOrderIds: []
            };
          },
          captureOrderPdf: async () => {
            throw new Error('unused');
          },
          reconcileOrder: async () => {
            throw new Error('unused');
          }
        } as never,
        manualAttachAdapter: {} as never,
        whatsappMessenger: {
          checkWebSession: async () => ({ mode: 'wa_me_manual', state: 'connected', messageRo: 'ok' }),
          buildWaMeUrl: () => 'https://wa.me/40700000201',
          sendProof: async (input: { invoiceNumber: string; messageText: string }) => {
            sentTexts.push({ invoiceNumber: input.invoiceNumber, text: input.messageText });
            return { kind: 'wa_me_opened', waMeUrl: 'https://wa.me/40700000201', messageText: input.messageText };
          }
        } as never,
        selectorManifest: {
          getManifest: () => ({ george: { referenceMaxLen: 70 } }) as never,
          getSourceInfo: () => ({ version: '1.0.0', source: 'bundled' }),
          refreshFromRemote: async () => ({ updated: false, version: '1.0.0' }),
          verifyRawManifest: () => ({}) as never
        },
        redactor: new DiagnosticRedactor()
      });

    const orch1 = buildOrch(ledger);
    const previews = orch1.prepareBatch([inv1.id, inv2.id]);
    expect(previews[0]!.whatsappPreviewProofText).toContain('Dovada');
    expect(previews[0]!.whatsappPreviewReimbursementText).toContain('Fonduri proprii');

    const res = await orch1.startBatch({
      invoiceRecordIds: [inv1.id, inv2.id],
      sourceIban: SYNTH_SOURCE_IBAN,
      confirmedWarnings: true,
      whatsappTemplateByInvoiceId: {
        [inv1.id]: 'proof',
        [inv2.id]: 'reimbursement'
      },
      expectedPreviews: previews.map((p) => ({
        invoiceRecordId: p.invoiceRecordId,
        amountBani: p.amountBani,
        destinationIban: p.destinationIban,
        paymentReference: p.paymentReference,
        beneficiaryName: p.beneficiaryName,
        issueDate: p.issueDate
      }))
    });

    const tr1Id = res.items.find((i) => i.invoiceRecordId === inv1.id)!.transferId;
    const tr2Id = res.items.find((i) => i.invoiceRecordId === inv2.id)!.transferId;
    expect(sentTexts.find((s) => s.invoiceNumber === 'T-1')?.text).toContain('Dovada');
    expect(sentTexts.find((s) => s.invoiceNumber === 'T-2')?.text).toContain('Fonduri proprii');

    // Reopen DB -> durable whatsappTemplateMode preserved
    ledger.close();
    ledger = new LedgerStore({ dbPath, backupsDir });
    ledger.open();
    expect(ledger.getTransfer(tr1Id)?.whatsappTemplateMode).toBe('proof');
    expect(ledger.getTransfer(tr2Id)?.whatsappTemplateMode).toBe('reimbursement');

    // Restore older v6 backup omitting whatsappTemplateMode -> preserves local non-null value!
    const bkpPath = join(root, 'v6-compat.muntenia-backup');
    const v6Payload = {
      ...ledger.exportBackupPayload({ formatVersion: 2, mode: 'metadata_only' }),
      schemaVersion: 6,
      transfers: [
        { ...ledger.getTransfer(tr2Id)!, whatsappTemplateMode: undefined }
      ]
    };
    backupCrypto.encryptToFile(v6Payload as never, 'Synth-Pass-2026!', bkpPath);
    backupCrypto.importEncryptedMerge(ledger, 'Synth-Pass-2026!', bkpPath, { archiveFs });
    expect(ledger.getTransfer(tr2Id)?.whatsappTemplateMode).toBe('reimbursement');

    ledger.close();
  });
});

describe('v0.4.2 — Consumption anomaly detector & Monthly cashier PDF summary (unpdf)', () => {
  it('detects YoY spike, price-only increase, and returns null on insufficient/storno/unit mismatch', () => {
    const curr = makeInvoice({ invoiceId: 'c1', issueDate: '2026-11-15', sumaBani: '14200' });
    const prevYoy = makeInvoice({ invoiceId: 'p1', issueDate: '2025-11-15', sumaBani: '10000' });

    const spike = analyzeConsumptionAnomaly({
      currentInvoice: curr,
      currentLines: [{ description: 'Energie', quantity: '142', unit: 'kWh', unitPrice: '1.00', total: '142.00', vat: '19%' }],
      historicalInvoices: [prevYoy],
      historicalLinesByInvoiceId: {
        [prevYoy.id]: [{ description: 'Energie', quantity: '100', unit: 'kWh', unitPrice: '1.00', total: '100.00', vat: '19%' }]
      }
    });
    expect(spike?.kind).toBe('consumption_spike');
    expect(spike?.comparisonBasis).toBe('yoy');

    const priceOnly = analyzeConsumptionAnomaly({
      currentInvoice: curr,
      currentLines: [{ description: 'Energie', quantity: '100', unit: 'kWh', unitPrice: '1.25', total: '125.00', vat: '19%' }],
      historicalInvoices: [prevYoy],
      historicalLinesByInvoiceId: {
        [prevYoy.id]: [{ description: 'Energie', quantity: '100', unit: 'kWh', unitPrice: '1.00', total: '100.00', vat: '19%' }]
      }
    });
    expect(priceOnly?.kind).toBe('price_increase_stable_consumption');

    // Unit mismatch kWh vs m³ -> null
    expect(
      analyzeConsumptionAnomaly({
        currentInvoice: curr,
        currentLines: [{ description: 'Energie', quantity: '142', unit: 'kWh', unitPrice: '1.00', total: '142.00', vat: '19%' }],
        historicalInvoices: [prevYoy],
        historicalLinesByInvoiceId: {
          [prevYoy.id]: [{ description: 'Gaz', quantity: '100', unit: 'm³', unitPrice: '1.00', total: '100.00', vat: '19%' }]
        }
      })
    ).toBeNull();

    // Insufficient data & storno -> null
    expect(
      analyzeConsumptionAnomaly({
        currentInvoice: curr,
        currentLines: [{ description: 'Energie', quantity: '142', unit: 'kWh', unitPrice: '1.00', total: '142.00', vat: '19%' }],
        historicalInvoices: [],
        historicalLinesByInvoiceId: {}
      })
    ).toBeNull();
    expect(
      analyzeConsumptionAnomaly({
        currentInvoice: makeInvoice({ sumaBani: '-1000', classification: 'CREDIT_OR_ZERO' }),
        currentLines: [{ description: 'Storno', quantity: '-10', unit: 'kWh', unitPrice: '1.00', total: '-10.00', vat: '19%' }],
        historicalInvoices: [prevYoy],
        historicalLinesByInvoiceId: {
          [prevYoy.id]: [{ description: 'Energie', quantity: '100', unit: 'kWh', unitPrice: '1.00', total: '100.00', vat: '19%' }]
        }
      })
    ).toBeNull();
  });

  it('generates valid multi-page %PDF-1.4 cashier summary verified by unpdf with zero PII and zero uncertain rows as paid', async () => {
    const root = makeTempRoot('pdf-summary');
    const ledger = new LedgerStore({ dbPath: join(root, 'ledger.sqlite') });
    ledger.open();
    ledger.upsertPortalAccount(makeAccount('acc-0', 'District'));
    const loc = makeLocation({ name: 'Biserica Câmpina' });
    ledger.upsertLocationFromSync({
      portalAccountId: 'acc-0',
      consumptionId: 'C',
      name: 'Biserica Câmpina',
      iban: MUNTENIA_CONFERENCE_IBAN,
      payEnabled: true,
      payOpEnabled: false,
      dashboardBalanceBani: '0',
      computedBalanceBani: '0',
      balanceReconciled: true,
      lastSyncAt: '2026-12-20T10:00:00.000Z',
      rule: 'BANK_TRANSFER'
    });

    const invoices: InvoiceRecord[] = [];
    for (let i = 1; i <= 45; i++) {
      const inv = makeInvoice({
        invoiceId: `m-${i}`,
        invoiceNumber: `F-${String(i).padStart(2, '0')}`,
        sumaBani: '1000',
        isPaid: true,
        paidFlag: true,
        opDate: i === 1 ? '2026-12-01' : '2026-12-05'
      });
      invoices.push(inv);
      ledger.createTransfer({
        id: `tr-m-${i}`,
        batchId: null,
        portalAccountId: 'acc-0',
        consumptionId: 'C',
        invoiceId: inv.invoiceId,
        invoiceNumber: inv.invoiceNumber,
        locationName: inv.locationName,
        providerName: inv.providerName,
        issueDate: inv.issueDate,
        amountBani: inv.sumaBani,
        sourceIban: SYNTH_SOURCE_IBAN,
        destinationIban: MUNTENIA_CONFERENCE_IBAN,
        beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
        paymentReference: `REF-${i} pastor@example.invalid +40712345678`,
        referenceCompacted: false,
        status: 'COMPLETED',
        bankConfirmedAt: i === 2 ? null : '2026-11-30T22:30:00Z'
      });
    }
    // Add an uncertain transfer that MUST be excluded from confirmed rows
    const invUnc = makeInvoice({ invoiceId: 'm-unc', invoiceNumber: 'F-UNC', sumaBani: '99900' });
    invoices.push(invUnc);
    ledger.replaceInvoicesForAccount('acc-0', invoices);
    ledger.createTransfer({
      id: 'tr-m-unc',
      batchId: null,
      portalAccountId: 'acc-0',
      consumptionId: 'C',
      invoiceId: 'm-unc',
      invoiceNumber: 'F-UNC',
      locationName: invUnc.locationName,
      providerName: invUnc.providerName,
      issueDate: invUnc.issueDate,
      amountBani: '99900',
      sourceIban: SYNTH_SOURCE_IBAN,
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: 'REF-UNC',
      referenceCompacted: false,
      status: 'INITIATING'
    });
    ledger.transitionTransfer('tr-m-unc', { status: 'UNKNOWN_PENDING_RECONCILE' });

    const reports = new ReportsService({ ledger });
    const report = reports.generateReport({
      axis: 'invoice_month',
      portalAccountId: 'acc-0',
      consumptionId: 'C'
    });
    const summary = buildCashierMonthlySummaryData(report, ledger.listTransfers(), [loc]);
    expect(summary.confirmedCount).toBe(45);
    expect(summary.totalConfirmedBani).toBe('45000'); // 45 * 1000
    expect(summary.excludedUncertainCount).toBe(1);

    const pdfBuf = renderCashierMonthlyPdfBuffer(summary);
    expect(pdfBuf.subarray(0, 8).toString('latin1')).toContain('%PDF-1.4');
    expect(pdfBuf.subarray(pdfBuf.length - 32).toString('latin1')).toContain('%%EOF');

    const proxy = await getDocumentProxy(new Uint8Array(pdfBuf));
    const { text } = await extractText(proxy, { mergePages: true });
    expect(text).toContain('450,00 RON');
    expect(text).toContain('F-45');
    expect(text).toContain('1 dec. 2026');
    expect(text).not.toContain('F-UNC');
    expect(text).not.toContain('999,00');
    expect(text).not.toContain('pastor@example.invalid');
    expect(text).not.toContain('40712345678');

    ledger.close();
  });
});

describe('v0.4.2 — Large-list progressive rendering & search fold preservation', () => {
  it('slices FacturiScreen (50/month) and IstoricDoveziScreen (100/page) while preserving full counts and search folding', () => {
    const manyInvoices = Array.from({ length: 150 }, (_, i) =>
      makeInvoice({
        invoiceId: `pg-${i}`,
        invoiceNumber: `PG-${i}`,
        issueDate: '2026-12-10',
        locationName: 'Biserica Câmpina',
        sumaBani: String(10000 + i)
      })
    );
    const facturiHtml = renderToStaticMarkup(
      React.createElement(FacturiScreen, {
        snapshot: makeSnapshot(manyInvoices),
        transfers: [],
        syncing: false,
        syncProgress: null,
        busyTransferId: null,
        isDemoMode: true,
        onSync: vi.fn(),
        onStartPaySelected: vi.fn(),
        onOpenManualAttach: vi.fn(),
        onOpenPortalAlreadyPaidCashierOnly: vi.fn(),
        onLoadInvoiceLines: vi.fn(async () => []),
        onAutoReconcile: vi.fn(),
        onResumePartial: vi.fn(),
        onManualResolve: vi.fn(),
        onPickProofFile: vi.fn(async () => null),
        onGoToSettings: vi.fn(),
        onEnterDemoMode: vi.fn()
      })
    );
    expect(facturiHtml).toContain('De plată (150)');
    expect(facturiHtml.split('class="invoice-row ').length - 1).toBe(50);
    expect(facturiHtml).toContain('Afișate 50 din 150 facturi');
    expect(facturiHtml).toContain('Arată încă 50');
    expect(facturiHtml).toContain('Arată toate (150)');

    const manyTransfers = Array.from({ length: 150 }, (_, i) =>
      makeTransfer({
        id: `pg-tr-${i}`,
        invoiceId: `pg-${i}`,
        invoiceNumber: `PG-${i}`,
        amountBani: String(10000 + i)
      })
    );
    const istoricHtml = renderToStaticMarkup(
      React.createElement(IstoricDoveziScreen, {
        transfers: manyTransfers,
        locations: [makeLocation()],
        portalAccounts: [makeAccount('acc-0', 'District')],
        busyTransferId: null,
        onOpenPdf: vi.fn(),
        onRevealPdf: vi.fn(),
        onResumeTransfer: vi.fn(),
        onAutoReconcile: vi.fn(),
        onDeleteFailedTransfer: vi.fn(),
        onClearFailedTransfers: vi.fn(),
        onSendWhatsAppForTransfer: vi.fn(),
        onMarkCompletedWithoutWhatsApp: vi.fn(),
        onRecoverMissingPdf: vi.fn()
      })
    );
    expect(istoricHtml).toContain('150 înregistrări');
    expect(istoricHtml).toContain('Afișate 100 din 150 înregistrări');
    expect(istoricHtml).toContain('Arată încă 50');
    expect(istoricHtml).toContain('Arată toate (150)');

    // Search with 5 invoices across 5 months auto-expands all and allows folding a month (5 -> 4)
    const fiveInvoices = Array.from({ length: 5 }, (_, i) =>
      makeInvoice({
        invoiceId: `f-${i}`,
        invoiceNumber: `DEMO-${i}`,
        issueDate: `2026-${String(1 + i).padStart(2, '0')}-02`,
        locationName: 'Biserica Câmpina',
        sumaBani: '1000'
      })
    );
    const collectNodes = (tree: unknown): Array<{ props?: Record<string, unknown> }> => {
      if (!tree || typeof tree !== 'object') return [];
      if (Array.isArray(tree)) return tree.flatMap(collectNodes);
      const node = tree as { props?: Record<string, unknown> };
      return [node, ...collectNodes(node.props?.children)];
    };
    const renderSearchFold = (foldFirst: boolean) => {
      let pass = 0;
      const Host: React.FC = () => {
        const el = FacturiScreen({
          snapshot: makeSnapshot(fiveInvoices),
          invoicesGroupBy: 'months',
          transfers: [],
          syncing: false,
          syncProgress: null,
          busyTransferId: null,
          isDemoMode: true,
          onSync: vi.fn(),
          onStartPaySelected: vi.fn(),
          onOpenManualAttach: vi.fn(),
          onOpenPortalAlreadyPaidCashierOnly: vi.fn(),
          onLoadInvoiceLines: vi.fn(async () => []),
          onAutoReconcile: vi.fn(),
          onResumePartial: vi.fn(),
          onManualResolve: vi.fn(),
          onPickProofFile: vi.fn(async () => null),
          onGoToSettings: vi.fn(),
          onEnterDemoMode: vi.fn()
        });
        if (pass === 0) {
          const searchInput = collectNodes(el).find((n) => n.props?.type === 'search');
          (searchInput?.props?.onChange as (e: { target: { value: string } }) => void)({
            target: { value: 'DEMO' }
          });
        }
        if (pass === 1 && foldFirst) {
          const monthHdr = collectNodes(el).find(
            (n) =>
              typeof n.props?.className === 'string' &&
              n.props.className.includes('month-card-header')
          );
          (monthHdr?.props?.onClick as () => void)();
        }
        pass++;
        return el;
      };
      return renderToStaticMarkup(React.createElement(Host));
    };

    expect(renderSearchFold(false).split('class="invoice-row ').length - 1).toBe(5);
    expect(renderSearchFold(true).split('class="invoice-row ').length - 1).toBe(4);
  });
});

describe('v0.4.2 — Static render performance benchmark (100 / 300 / 1000 rows, median of 7)', () => {
  it('prints static render medians for FacturiScreen and IstoricDoveziScreen', () => {
    const median = (arr: number[]) => {
      const s = [...arr].sort((a, b) => a - b);
      return s[Math.floor(s.length / 2)]!;
    };

    for (const count of [100, 300, 1000]) {
      const invoices = Array.from({ length: count }, (_, i) =>
        makeInvoice({
          invoiceId: `perf-${i}`,
          invoiceNumber: `DEMO-${i}`,
          locationName: i % 2 === 0 ? 'Biserica Câmpina' : 'Biserica Speranța',
          sumaBani: String(10000 + i)
        })
      );
      const transfers = Array.from({ length: count }, (_, i) =>
        makeTransfer({
          id: `perf-tr-${i}`,
          invoiceId: `perf-${i}`,
          invoiceNumber: `DEMO-${i}`,
          amountBani: String(10000 + i)
        })
      );
      const snap = makeSnapshot(invoices);

      const facturiTimes: number[] = [];
      for (let r = 0; r < 7; r++) {
        const t0 = performance.now();
        renderToStaticMarkup(
          React.createElement(FacturiScreen, {
            snapshot: snap,
            transfers,
            syncing: false,
            syncProgress: null,
            busyTransferId: null,
            isDemoMode: true,
            onSync: vi.fn(),
            onStartPaySelected: vi.fn(),
            onOpenManualAttach: vi.fn(),
            onOpenPortalAlreadyPaidCashierOnly: vi.fn(),
            onLoadInvoiceLines: vi.fn(async () => []),
            onAutoReconcile: vi.fn(),
            onResumePartial: vi.fn(),
            onManualResolve: vi.fn(),
            onPickProofFile: vi.fn(async () => null),
            onGoToSettings: vi.fn()
          })
        );
        facturiTimes.push(performance.now() - t0);
      }

      const istoricTimes: number[] = [];
      for (let r = 0; r < 7; r++) {
        const t0 = performance.now();
        renderToStaticMarkup(
          React.createElement(IstoricDoveziScreen, {
            transfers,
            locations: [makeLocation()],
            portalAccounts: [makeAccount('acc-0', 'District')],
            busyTransferId: null,
            onOpenPdf: vi.fn(),
            onRevealPdf: vi.fn(),
            onResumeTransfer: vi.fn(),
            onAutoReconcile: vi.fn(),
            onDeleteFailedTransfer: vi.fn(),
            onClearFailedTransfers: vi.fn(),
            onSendWhatsAppForTransfer: vi.fn(),
            onMarkCompletedWithoutWhatsApp: vi.fn(),
            onRecoverMissingPdf: vi.fn()
          })
        );
        istoricTimes.push(performance.now() - t0);
      }

      // Pure search filter benchmark matching "DEMO"
      const haystacks = invoices.map((inv) => ({ inv, h: buildInvoiceSearchHaystack(inv) }));
      const q = normalizeSearchText('DEMO');
      const searchTimes: number[] = [];
      for (let r = 0; r < 7; r++) {
        const t0 = performance.now();
        const matched = haystacks.filter((x) => matchesNormalizedQuery(x.h, q));
        expect(matched.length).toBe(count);
        searchTimes.push(performance.now() - t0);
      }

      console.info(
        `[ui-bench:same-month] n=${count}: Facturi=${median(facturiTimes).toFixed(1)}ms | Istoric=${median(istoricTimes).toFixed(1)}ms | Search("DEMO")=${median(searchTimes).toFixed(2)}ms`
      );
      expect(median(facturiTimes)).toBeGreaterThan(0);
      expect(median(istoricTimes)).toBeGreaterThan(0);

      // Apples-to-apples 12-month-rotated variant matching Astra check.tsx baseline
      const rotatedInvoices = Array.from({ length: count }, (_, i) =>
        makeInvoice({
          invoiceId: `rot-${i}`,
          invoiceNumber: `DEMO-${i}`,
          issueDate: `2026-${String(1 + (i % 12)).padStart(2, '0')}-02`,
          locationName: i % 2 === 0 ? 'Biserica Câmpina' : 'Biserica Speranța',
          sumaBani: String(10000 + i)
        })
      );
      const rotatedTransfers = Array.from({ length: count }, (_, i) =>
        makeTransfer({
          id: `rot-tr-${i}`,
          invoiceId: `rot-${i}`,
          invoiceNumber: `DEMO-${i}`,
          issueDate: `2026-${String(1 + (i % 12)).padStart(2, '0')}-02`,
          amountBani: String(10000 + i)
        })
      );
      const rotatedSnap = makeSnapshot(rotatedInvoices);
      const rotFacturiTimes: number[] = [];
      const rotIstoricTimes: number[] = [];
      for (let r = 0; r < 7; r++) {
        const tf = performance.now();
        renderToStaticMarkup(
          React.createElement(FacturiScreen, {
            snapshot: rotatedSnap,
            transfers: rotatedTransfers,
            syncing: false,
            syncProgress: null,
            busyTransferId: null,
            isDemoMode: true,
            onSync: vi.fn(),
            onStartPaySelected: vi.fn(),
            onOpenManualAttach: vi.fn(),
            onOpenPortalAlreadyPaidCashierOnly: vi.fn(),
            onLoadInvoiceLines: vi.fn(async () => []),
            onAutoReconcile: vi.fn(),
            onResumePartial: vi.fn(),
            onManualResolve: vi.fn(),
            onPickProofFile: vi.fn(async () => null),
            onGoToSettings: vi.fn()
          })
        );
        rotFacturiTimes.push(performance.now() - tf);

        const ti = performance.now();
        renderToStaticMarkup(
          React.createElement(IstoricDoveziScreen, {
            transfers: rotatedTransfers,
            locations: [makeLocation()],
            portalAccounts: [makeAccount('acc-0', 'District')],
            busyTransferId: null,
            onOpenPdf: vi.fn(),
            onRevealPdf: vi.fn(),
            onResumeTransfer: vi.fn(),
            onAutoReconcile: vi.fn(),
            onDeleteFailedTransfer: vi.fn(),
            onClearFailedTransfers: vi.fn(),
            onSendWhatsAppForTransfer: vi.fn(),
            onMarkCompletedWithoutWhatsApp: vi.fn(),
            onRecoverMissingPdf: vi.fn()
          })
        );
        rotIstoricTimes.push(performance.now() - ti);
      }
      console.info(
        `[ui-bench:12mo-rot] n=${count}: Facturi=${median(rotFacturiTimes).toFixed(1)}ms | Istoric=${median(rotIstoricTimes).toFixed(1)}ms`
      );
      expect(median(rotFacturiTimes)).toBeGreaterThan(0);
      expect(median(rotIstoricTimes)).toBeGreaterThan(0);
    }
  });
});
