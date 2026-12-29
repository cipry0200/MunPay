/**
 * Strictly renderer-side Demo Mode dataset and interactive simulations.
 * Allows users to explore every screen, Safety Card, Batch Stepper, Manual PDF Attach
 * (valid, raster visual preview, and wrong-PDF contradiction), Reconcile Banner,
 * History, and Settings WITHOUT ever touching real bank/portal IPCs.
 */

import { getInvoiceAdvanceCoveredBani, getInvoiceNetToPayBani } from '@shared/advance';
import { MUNTENIA_CONFERENCE_BENEFICIARY, MUNTENIA_CONFERENCE_IBAN } from '@shared/iban';
import { baniToString, formatRon, stringToBani } from '@shared/money';
import { buildPaymentReference, DEFAULT_TEMPLATES, renderTemplate } from '@shared/templates';
import type {
  AppSettings,
  BatchProofImportPreview,
  BrowserDiscoveryResult,
  CommunityReportGroup,
  CommunityReportRow,
  DashboardSnapshot,
  DiagnosticReport,
  ImportedStatementEntry,
  InvoiceLineItem,
  InvoiceRecord,
  ManualPdfInspection,
  MonthlyCommunityReport,
  PaymentTransfer,
  PreparedPaymentPreview,
  ReportDateAxis,
  SourceAccountInfo,
  StatementCsvImportPreview
} from '@shared/types';

function buildDemoRasterPreviewDataUrl(amountLabel: string, breakdownLabel?: string): string {
  const breakdownSvg = breakdownLabel
    ? `<text x="24" y="241" fill="#0071e3" font-family="-apple-system,sans-serif" font-size="11">${breakdownLabel}</text>`
    : '';
  return (
    'data:image/svg+xml;charset=utf-8,' +
    encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" width="520" height="300" viewBox="0 0 520 300">
      <rect width="520" height="300" rx="10" fill="#ffffff" stroke="#d2d2d7"/>
      <rect x="0" y="0" width="520" height="52" rx="10" fill="#004a99"/>
      <text x="24" y="33" fill="#ffffff" font-family="-apple-system,sans-serif" font-size="17" font-weight="600">BCR George · Dovadă tranzacție (exemplu mobil)</text>
      <text x="24" y="88" fill="#6e6e73" font-family="-apple-system,sans-serif" font-size="12">Beneficiar</text>
      <text x="24" y="108" fill="#1d1d1f" font-family="-apple-system,sans-serif" font-size="14" font-weight="600">BISERICA ADVENTISTA ZIUA SAPTEA CM</text>
      <text x="24" y="142" fill="#6e6e73" font-family="-apple-system,sans-serif" font-size="12">IBAN Destinatar</text>
      <text x="24" y="162" fill="#1d1d1f" font-family="monospace" font-size="13">RO98 RNCB 0074 0292 3624 0001</text>
      <text x="24" y="198" fill="#6e6e73" font-family="-apple-system,sans-serif" font-size="12">Sumă achitată</text>
      <text x="24" y="222" fill="#1f8a4c" font-family="-apple-system,sans-serif" font-size="22" font-weight="700">${amountLabel}</text>
      ${breakdownSvg}
      <text x="260" y="198" fill="#6e6e73" font-family="-apple-system,sans-serif" font-size="12">Stare tranzacție</text>
      <text x="260" y="220" fill="#1d1d1f" font-family="-apple-system,sans-serif" font-size="14" font-weight="600">Transmis · Plată instant</text>
      <line x1="24" y1="250" x2="496" y2="250" stroke="#e5e5ea"/>
      <text x="24" y="274" fill="#86868b" font-family="-apple-system,sans-serif" font-size="11">Imagine PDF fără strat de text — previzualizare demonstrativă</text>
    </svg>`
    )
  );
}

/** Tiny crisp SVG data-URI mimicking a BCR George mobile raster PDF page 1 preview. */
export const DEMO_RASTER_PREVIEW_DATA_URL = buildDemoRasterPreviewDataUrl('248,50 RON');

export interface DemoStateBundle {
  snapshot: DashboardSnapshot;
  settings: AppSettings;
  transfers: PaymentTransfer[];
  sourceAccounts: SourceAccountInfo[];
  browserStatus: BrowserDiscoveryResult;
  importedStatementEntries: ImportedStatementEntry[];
}

export function buildDemoCommunityReport(
  bundle: DemoStateBundle,
  filter: {
    axis: ReportDateAxis;
    year?: number | null;
    month?: string | null;
    portalAccountId?: string | null;
    consumptionId?: string | null;
  }
): MonthlyCommunityReport {
  const { snapshot, transfers } = bundle;
  const locByKey = new Map(
    snapshot.locations.map((l) => [`${l.portalAccountId}:${l.consumptionId}`, l])
  );
  const accById = new Map(snapshot.portalAccounts.map((a) => [a.id, a]));
  const transferByInvId = new Map<string, PaymentTransfer>();
  for (const tr of transfers) {
    const invKey = `${tr.portalAccountId}:${tr.consumptionId}:${tr.invoiceId}`;
    const existing = transferByInvId.get(invKey);
    if (!existing || tr.updatedAt > existing.updatedAt) {
      transferByInvId.set(invKey, tr);
    }
  }

  const nonHidden = snapshot.invoices.filter((inv) => !inv.isHidden);
  const byInvId = new Map<string, InvoiceRecord>();
  const byGroup = new Map<string, InvoiceRecord[]>();
  for (const inv of nonHidden) {
    byInvId.set(`${inv.portalAccountId}:${inv.consumptionId}:${inv.invoiceId}`, inv);
    const gk = `${inv.portalAccountId}:${inv.consumptionId}`;
    const list = byGroup.get(gk);
    if (list) list.push(inv);
    else byGroup.set(gk, [inv]);
  }

  // Detect confirmed offsetting pairs (same-month and cross-month)
  const offsetCounterpartMonth = new Map<string, string>();
  const getInvMonth = (inv: InvoiceRecord) =>
    /^\d{4}-\d{2}/.test(inv.issueDate) ? inv.issueDate.slice(0, 7) : 'nedatat';

  for (const [gk, list] of byGroup.entries()) {
    // 1. Explicit offsettingPairInvoiceIds
    for (const inv of list) {
      if (offsetCounterpartMonth.has(inv.id)) continue;
      if (inv.offsettingPairInvoiceIds.length === 0) continue;
      const invSum = stringToBani(inv.sumaBani);
      for (const peerInvId of inv.offsettingPairInvoiceIds) {
        const peer = byInvId.get(`${gk}:${peerInvId}`);
        if (!peer || peer.id === inv.id || offsetCounterpartMonth.has(peer.id)) continue;
        if (invSum + stringToBani(peer.sumaBani) === 0n) {
          offsetCounterpartMonth.set(inv.id, getInvMonth(peer));
          offsetCounterpartMonth.set(peer.id, getInvMonth(inv));
          break;
        }
      }
    }
    // 2. Fallback for OFFSETTING_PAIR rows without explicit IDs
    const unpaired = list
      .filter((i) => i.classification === 'OFFSETTING_PAIR' && !offsetCounterpartMonth.has(i.id))
      .sort(
        (a, b) =>
          (a.issueDate || '').localeCompare(b.issueDate || '') ||
          a.invoiceId.localeCompare(b.invoiceId)
      );
    for (let i = 0; i < unpaired.length; i++) {
      const a = unpaired[i]!;
      if (offsetCounterpartMonth.has(a.id)) continue;
      const aSum = stringToBani(a.sumaBani);
      if (aSum === 0n) continue;
      const aProv = a.providerName.trim().toLowerCase();
      for (let j = i + 1; j < unpaired.length; j++) {
        const b = unpaired[j]!;
        if (offsetCounterpartMonth.has(b.id)) continue;
        if (b.providerName.trim().toLowerCase() !== aProv) continue;
        if (aSum + stringToBani(b.sumaBani) === 0n) {
          offsetCounterpartMonth.set(a.id, getInvMonth(b));
          offsetCounterpartMonth.set(b.id, getInvMonth(a));
          break;
        }
      }
    }
  }

  const rows: CommunityReportRow[] = [];
  for (const inv of nonHidden) {
    if (filter.portalAccountId && inv.portalAccountId !== filter.portalAccountId) continue;
    if (filter.consumptionId && inv.consumptionId !== filter.consumptionId) continue;

    const loc = locByKey.get(`${inv.portalAccountId}:${inv.consumptionId}`);
    const acc = accById.get(inv.portalAccountId);
    const isPersonal = loc?.rule === 'PERSONAL_NO_CASHIER' || acc?.kind === 'personal';
    const tr = transferByInvId.get(inv.id);
    const isConfirmedTransfer =
      tr !== undefined &&
      (tr.status === 'GEORGE_CONFIRMED' ||
        tr.status === 'PDF_VERIFIED' ||
        tr.status === 'PARTIAL_FAILED_PDF' ||
        tr.status === 'PARTIAL_FAILED_PORTAL' ||
        tr.status === 'PORTAL_UPLOADED' ||
        tr.status === 'PARTIAL_FAILED_WHATSAPP' ||
        tr.status === 'CASHIER_NOTIFIED' ||
        tr.status === 'COMPLETED');
    const isOffsettingPair = offsetCounterpartMonth.has(inv.id);
    const invoiceMonth = getInvMonth(inv);
    const rawPaid =
      (isConfirmedTransfer ? tr?.bankConfirmedAt : null) ?? (inv.isPaid ? inv.opDate : null) ?? null;
    const paidAt = rawPaid && /^\d{4}-\d{2}-\d{2}/.test(rawPaid) ? rawPaid.slice(0, 10) : null;

    const invBani = stringToBani(inv.sumaBani);
    const portalPaid = stringToBani(inv.paidAmountBani);
    const portalRemaining = stringToBani(inv.remainingBani);

    const hasDataContradiction =
      invBani > 0n &&
      (portalPaid < 0n ||
        portalRemaining < 0n ||
        portalPaid > invBani ||
        portalPaid + portalRemaining !== invBani ||
        (inv.isPaid && portalRemaining > 0n));
    const dataContradictionNoteRo = hasDataContradiction
      ? 'Datele de sumă achitată și rest de plată din portal nu corespund cu totalul facturii.'
      : null;

    let paidBani = 0n;
    let coveredByAdvanceBani = 0n;
    let unpaidBani = 0n;
    let isPartialPaid = false;
    let isPaidEffective = false;
    let statusLabelRo: string;
    const invAdvCovered = inv.advanceCoveredBani ? stringToBani(inv.advanceCoveredBani) : 0n;

    if (isOffsettingPair) {
      const peerMonth = offsetCounterpartMonth.get(inv.id)!;
      const crossMonth = peerMonth !== invoiceMonth;
      paidBani = 0n;
      unpaidBani = 0n;
      statusLabelRo = crossMonth ? 'Compensată (altă lună)' : 'Compensată';
    } else if (invBani < 0n || inv.classification === 'CREDIT_OR_ZERO') {
      paidBani = 0n;
      unpaidBani = 0n;
      statusLabelRo = invBani === 0n ? 'Stornare / zero' : 'Credit / stornare';
    } else if (isConfirmedTransfer || inv.isPaid || inv.classification === 'PAID') {
      isPaidEffective = true;
      paidBani = invBani;
      unpaidBani = 0n;
      statusLabelRo = isPersonal ? 'Personal — achitat' : 'Achitat';
    } else if (invAdvCovered > 0n) {
      const clampedPaid = portalPaid < 0n ? 0n : portalPaid > invBani ? invBani : portalPaid;
      paidBani = clampedPaid;
      const headroom = invBani > clampedPaid ? invBani - clampedPaid : 0n;
      coveredByAdvanceBani = invAdvCovered < headroom ? invAdvCovered : headroom;
      unpaidBani =
        invBani > clampedPaid + coveredByAdvanceBani
          ? invBani - clampedPaid - coveredByAdvanceBani
          : 0n;
      isPartialPaid = unpaidBani > 0n;
      statusLabelRo = unpaidBani === 0n ? 'Acoperită din avans' : 'Parțial din avans';
    } else if (inv.classification === 'PARTIAL_PAID' || portalPaid > 0n) {
      isPartialPaid = true;
      isPaidEffective = true;
      const clampedPaid = portalPaid < 0n ? 0n : portalPaid > invBani ? invBani : portalPaid;
      paidBani = clampedPaid;
      unpaidBani =
        !hasDataContradiction && portalRemaining >= 0n && portalRemaining <= invBani
          ? portalRemaining
          : invBani - clampedPaid;
      statusLabelRo = isPersonal ? 'Personal — achitat parțial' : 'Achitat parțial';
      if (hasDataContradiction) {
        statusLabelRo += ' (date contradictorii)';
      }
    } else {
      paidBani = 0n;
      unpaidBani = invBani;
      statusLabelRo = isPersonal
        ? 'Personal — de plată'
        : inv.classification === 'BLOCKED_RULE'
          ? 'Blocat (regulă locație)'
          : 'De plată';
    }

    const period =
      filter.axis === 'invoice_month' ? invoiceMonth : paidAt ? paidAt.slice(0, 7) : 'nedatat';

    if (filter.axis === 'payment_date' && !isPaidEffective) continue;
    if (filter.month && period !== filter.month) continue;
    if (filter.year !== null && filter.year !== undefined) {
      if (!period.startsWith(`${filter.year}-`)) continue;
    }

    rows.push({
      period,
      portalAccountId: inv.portalAccountId,
      consumptionId: inv.consumptionId,
      locationName: inv.locationName,
      invoiceRecordId: inv.id,
      invoiceNumber: inv.invoiceNumber,
      providerName: inv.providerName,
      invoiceMonth,
      issueDate: inv.issueDate,
      dueDate: inv.dueDate,
      paidAt,
      invoiceAmountBani: inv.sumaBani,
      paidToConferenceBani: baniToString(paidBani),
      coveredByAdvanceBani: baniToString(coveredByAdvanceBani),
      unpaidBani: baniToString(unpaidBani),
      isPersonalLocation: isPersonal,
      isOffsettingPair,
      isPartialPaid,
      hasDataContradiction,
      dataContradictionNoteRo,
      statusLabelRo
    });
  }

  rows.sort(
    (a, b) =>
      b.period.localeCompare(a.period) ||
      a.locationName.localeCompare(b.locationName, 'ro') ||
      b.issueDate.localeCompare(a.issueDate)
  );

  const groupMap = new Map<
    string,
    {
      period: string;
      portalAccountId: string;
      consumptionId: string;
      locationName: string;
      invoiceCount: number;
      invoiced: bigint;
      paid: bigint;
      advance: bigint;
      unpaid: bigint;
    }
  >();

  let totInvoiced = 0n;
  let totPaid = 0n;
  let totAdvance = 0n;
  let totUnpaid = 0n;

  for (const r of rows) {
    const invB = stringToBani(r.invoiceAmountBani);
    const paidB = stringToBani(r.paidToConferenceBani);
    const advB = stringToBani(r.coveredByAdvanceBani ?? '0');
    const unpaidB = stringToBani(r.unpaidBani);

    totInvoiced += invB;
    totPaid += paidB;
    totAdvance += advB;
    totUnpaid += unpaidB;

    const gKey = `${r.period}::${r.portalAccountId}::${r.consumptionId}`;
    const existing = groupMap.get(gKey);
    if (existing) {
      existing.invoiceCount++;
      existing.invoiced += invB;
      existing.paid += paidB;
      existing.advance += advB;
      existing.unpaid += unpaidB;
    } else {
      groupMap.set(gKey, {
        period: r.period,
        portalAccountId: r.portalAccountId,
        consumptionId: r.consumptionId,
        locationName: r.locationName,
        invoiceCount: 1,
        invoiced: invB,
        paid: paidB,
        advance: advB,
        unpaid: unpaidB
      });
    }
  }

  const groups: CommunityReportGroup[] = Array.from(groupMap.values()).map((g) => ({
    period: g.period,
    portalAccountId: g.portalAccountId,
    consumptionId: g.consumptionId,
    locationName: g.locationName,
    invoiceCount: g.invoiceCount,
    invoicedBani: baniToString(g.invoiced),
    paidToConferenceBani: baniToString(g.paid),
    coveredByAdvanceBani: baniToString(g.advance),
    unpaidBani: baniToString(g.unpaid)
  }));

  return {
    axis: filter.axis,
    year: filter.year ?? null,
    month: filter.month ?? null,
    consumptionId: filter.consumptionId ?? null,
    generatedAt: new Date().toISOString(),
    rows,
    groups,
    totals: {
      invoiceCount: rows.length,
      invoicedBani: baniToString(totInvoiced),
      paidToConferenceBani: baniToString(totPaid),
      coveredByAdvanceBani: baniToString(totAdvance),
      unpaidBani: baniToString(totUnpaid)
    }
  };
}

export function buildDemoBatchProofPreview(bundle: DemoStateBundle): BatchProofImportPreview {
  const firstPayable = bundle.snapshot.invoices.find((i) => i.invoiceNumber === 'EF260048192');
  const secondPayable = bundle.snapshot.invoices.find((i) => i.invoiceNumber === 'PPC26188241');
  const thirdPayable = bundle.snapshot.invoices.find((i) => i.invoiceNumber === 'ENG261198431');

  return {
    previewToken: 'demo-proof-preview-token',
    items: [
      {
        filePath: '/Users/demo/Downloads/OP_EF260048192.pdf',
        fileName: 'OP_EF260048192.pdf',
        sizeBytes: 162400,
        sha256: 'demo-sha-1',
        duplicateKind: 'none',
        hasTextLayer: true,
        requiresVisualConfirmation: false,
        proposedInvoiceRecordId: firstPayable?.id ?? null,
        proposedInvoiceNumber: firstPayable?.invoiceNumber ?? null,
        proposedLocationName: firstPayable?.locationName ?? null,
        candidateInvoiceRecordIds: firstPayable ? [firstPayable.id] : [],
        matchConfidence: 'exact',
        warnings: [],
        errors: []
      },
      {
        filePath: '/Users/demo/Downloads/Dovada_Scan_Mobil.jpg',
        fileName: 'Dovada_Scan_Mobil.jpg',
        sizeBytes: 312800,
        sha256: 'demo-sha-2',
        duplicateKind: 'none',
        hasTextLayer: false,
        requiresVisualConfirmation: true,
        proposedInvoiceRecordId: secondPayable?.id ?? null,
        proposedInvoiceNumber: secondPayable?.invoiceNumber ?? null,
        proposedLocationName: secondPayable?.locationName ?? null,
        candidateInvoiceRecordIds: [secondPayable?.id, thirdPayable?.id].filter(
          (x): x is string => Boolean(x)
        ),
        matchConfidence: 'ambiguous',
        warnings: ['Imagine fără text extractibil — verifică factura înainte de arhivare.'],
        errors: []
      },
      {
        filePath: '/Users/demo/Downloads/OP_EF260031902_duplicat.pdf',
        fileName: 'OP_EF260031902_duplicat.pdf',
        sizeBytes: 164200,
        sha256: 'demo-sha-existing',
        duplicateKind: 'already_archived',
        hasTextLayer: true,
        requiresVisualConfirmation: false,
        proposedInvoiceRecordId: null,
        proposedInvoiceNumber: null,
        proposedLocationName: null,
        candidateInvoiceRecordIds: [],
        matchConfidence: 'duplicate',
        warnings: [],
        errors: []
      },
      {
        filePath: '/Users/demo/Downloads/Chitanta_Necunoscuta.pdf',
        fileName: 'Chitanta_Necunoscuta.pdf',
        sizeBytes: 98400,
        sha256: 'demo-sha-4',
        duplicateKind: 'none',
        hasTextLayer: true,
        requiresVisualConfirmation: false,
        proposedInvoiceRecordId: null,
        proposedInvoiceNumber: null,
        proposedLocationName: null,
        candidateInvoiceRecordIds: [],
        matchConfidence: 'unmatched',
        warnings: ['Nu a fost găsită o potrivire automată — poți selecta manual factura.'],
        errors: []
      }
    ],
    totalFiles: 4,
    exactCount: 1,
    ambiguousCount: 1,
    unmatchedCount: 1,
    duplicateCount: 1,
    invalidCount: 0,
    warnings: [],
    cancelled: false
  };
}

export function buildDemoStatementCsvPreview(bundle: DemoStateBundle): StatementCsvImportPreview {
  const trCompleted = bundle.transfers.find((t) => t.id === 'demo-tr-completed-1');
  const trWa = bundle.transfers.find((t) => t.id === 'demo-tr-wa-pending');
  return {
    previewToken: 'demo-csv-preview-token',
    sourceFileName: 'Extras_BCR_Demo_2026_12.csv',
    delimiter: ';',
    rows: [
      {
        rowIndex: 0,
        fingerprint: 'demo-fp-1',
        bookingDate: '2026-12-22',
        amountBani: '21500',
        currency: 'RON',
        direction: 'debit',
        counterpartyName: MUNTENIA_CONFERENCE_BENEFICIARY,
        counterpartyIban: MUNTENIA_CONFERENCE_IBAN,
        paymentReference: 'ENGIE ROMANIA S.A./1088/ENG26105511',
        bankOrderId: 'ORD-DEMO-88412',
        isDuplicate: false,
        proposedTransferId: trWa?.id ?? null,
        proposedInvoiceRecordId: trWa
          ? `${trWa.portalAccountId}:${trWa.consumptionId}:${trWa.invoiceId}`
          : null,
        proposedInvoiceNumber: trWa?.invoiceNumber ?? null,
        candidateTransferIds: trWa ? [trWa.id] : [],
        matchConfidence: 'exact',
        warnings: []
      },
      {
        rowIndex: 1,
        fingerprint: 'demo-fp-2',
        bookingDate: '2026-11-18',
        amountBani: '22940',
        currency: 'RON',
        direction: 'debit',
        counterpartyName: MUNTENIA_CONFERENCE_BENEFICIARY,
        counterpartyIban: MUNTENIA_CONFERENCE_IBAN,
        paymentReference: 'ELECTRICA FURNIZARE SA/1042/EF260031902',
        bankOrderId: 'ORD-DEMO-77102',
        isDuplicate: true,
        proposedTransferId: trCompleted?.id ?? null,
        proposedInvoiceRecordId: null,
        proposedInvoiceNumber: trCompleted?.invoiceNumber ?? null,
        candidateTransferIds: trCompleted ? [trCompleted.id] : [],
        matchConfidence: 'duplicate',
        warnings: []
      },
      {
        rowIndex: 2,
        fingerprint: 'demo-fp-3',
        bookingDate: '2026-12-23',
        amountBani: '10000',
        currency: 'RON',
        direction: 'credit',
        counterpartyName: 'Sora Elena Popescu',
        counterpartyIban: 'RO00DEMO0000000000000999',
        paymentReference: 'Restituire partiala ENGIE Nord',
        bankOrderId: null,
        isDuplicate: false,
        proposedTransferId: null,
        proposedInvoiceRecordId: null,
        proposedInvoiceNumber: null,
        candidateTransferIds: [],
        matchConfidence: 'unmatched',
        warnings: []
      }
    ],
    totalRows: 3,
    duplicateCount: 1,
    exactCount: 1,
    ambiguousCount: 0,
    unmatchedCount: 1,
    parseErrors: [],
    cancelled: false
  };
}

export function createInitialDemoBundle(): DemoStateBundle {
  const nowIso = new Date().toISOString();
  const expiresSoon = new Date(Date.now() + 185 * 1000).toISOString();

  const snapshot: DashboardSnapshot = {
    portalAccounts: [
      {
        id: 'demo-acc-biserici',
        label: 'Districtul Exemplu (Biserici)',
        email: 'pastor.exemplu@muntenia.ro',
        kind: 'biserici',
        hasStoredPassword: true,
        lastSyncAt: nowIso,
        lastAnafSyncAt: '2026-12-24 14:20:00',
        createdAt: '2026-12-01T08:00:00Z',
        updatedAt: nowIso
      },
      {
        id: 'demo-acc-personal',
        label: 'Casa Parohială (Demo)',
        email: 'personal.exemplu@muntenia.ro',
        kind: 'personal',
        hasStoredPassword: true,
        lastSyncAt: nowIso,
        lastAnafSyncAt: '2026-12-24 14:20:00',
        createdAt: '2026-12-01T08:00:00Z',
        updatedAt: nowIso
      },
      {
        id: 'demo-acc-imported',
        label: 'Cont importat din backup (Demo)',
        email: 'importat@local.invalid',
        kind: 'biserici',
        hasStoredPassword: false,
        lastSyncAt: null,
        lastAnafSyncAt: null,
        createdAt: '2026-12-01T08:00:00Z',
        updatedAt: nowIso
      }
    ],
    locations: [
      {
        portalAccountId: 'demo-acc-biserici',
        consumptionId: '235',
        name: 'Biserica Adventistă Centru (Demo)',
        iban: MUNTENIA_CONFERENCE_IBAN,
        payEnabled: true,
        payOpEnabled: false,
        rule: 'BANK_TRANSFER',
        cashierName: 'Fr. Mihai Ionescu',
        cashierPhoneE164: '+40740111222',
        formality: 'tu',
        sendReimbursementTemplate: false,
        dashboardBalanceBani: '63710',
        computedBalanceBani: '63710',
        balanceReconciled: true,
        lastSyncAt: nowIso,
        updatedAt: nowIso
      },
      {
        portalAccountId: 'demo-acc-biserici',
        consumptionId: '236',
        name: 'Biserica Adventistă Nord (Demo)',
        iban: MUNTENIA_CONFERENCE_IBAN,
        payEnabled: true,
        payOpEnabled: false,
        rule: 'BANK_TRANSFER',
        cashierName: 'Sora Elena Popescu',
        cashierPhoneE164: '+40741333444',
        formality: 'dumneavoastra',
        sendReimbursementTemplate: true,
        dashboardBalanceBani: '18420',
        computedBalanceBani: '18420',
        balanceReconciled: true,
        lastSyncAt: nowIso,
        updatedAt: nowIso
      },
      {
        portalAccountId: 'demo-acc-personal',
        consumptionId: '901',
        name: 'Casa Parohială (Cont Personal Demo)',
        iban: MUNTENIA_CONFERENCE_IBAN,
        payEnabled: true,
        payOpEnabled: false,
        rule: 'PERSONAL_NO_CASHIER',
        cashierName: '',
        cashierPhoneE164: '',
        formality: 'tu',
        sendReimbursementTemplate: false,
        dashboardBalanceBani: '14250',
        computedBalanceBani: '14250',
        balanceReconciled: true,
        lastSyncAt: nowIso,
        updatedAt: nowIso
      },
      {
        portalAccountId: 'demo-acc-biserici',
        consumptionId: '459',
        name: 'Librăria Locală (Demo — Fond separat)',
        iban: MUNTENIA_CONFERENCE_IBAN,
        payEnabled: true,
        payOpEnabled: false,
        rule: 'SKIP_EXTERNAL_FUND',
        cashierName: 'Responsabil Librărie',
        cashierPhoneE164: '+40742555666',
        formality: 'tu',
        sendReimbursementTemplate: false,
        dashboardBalanceBani: '9500',
        computedBalanceBani: '9500',
        balanceReconciled: true,
        lastSyncAt: nowIso,
        updatedAt: nowIso
      },
      {
        portalAccountId: 'demo-acc-biserici',
        consumptionId: '371',
        name: 'Locuință Pastorală (Demo — Personal)',
        iban: MUNTENIA_CONFERENCE_IBAN,
        payEnabled: true,
        payOpEnabled: false,
        rule: 'PERSONAL_NO_CASHIER',
        cashierName: '',
        cashierPhoneE164: '',
        formality: 'tu',
        sendReimbursementTemplate: false,
        dashboardBalanceBani: '11200',
        computedBalanceBani: '11200',
        balanceReconciled: true,
        lastSyncAt: nowIso,
        updatedAt: nowIso
      },
      {
        portalAccountId: 'demo-acc-biserici',
        consumptionId: '512',
        name: 'Biserica Adventistă Dealul Viilor — Comunitatea de Vest (Demo)',
        iban: MUNTENIA_CONFERENCE_IBAN,
        payEnabled: true,
        payOpEnabled: false,
        rule: 'BANK_TRANSFER',
        cashierName: 'Fr. Daniel Matei',
        cashierPhoneE164: '',
        formality: 'dumneavoastra',
        sendReimbursementTemplate: false,
        dashboardBalanceBani: '1277075',
        computedBalanceBani: '1277075',
        balanceReconciled: true,
        lastSyncAt: nowIso,
        updatedAt: nowIso
      },
      {
        portalAccountId: 'demo-acc-biserici',
        consumptionId: '615',
        name: 'Biserica Câmpina (Demo)',
        iban: MUNTENIA_CONFERENCE_IBAN,
        payEnabled: true,
        payOpEnabled: false,
        rule: 'BANK_TRANSFER',
        cashierName: 'Fr. Andrei Popa',
        cashierPhoneE164: '+40743777888',
        formality: 'tu',
        sendReimbursementTemplate: false,
        dashboardBalanceBani: '56800',
        computedBalanceBani: '56800',
        balanceReconciled: true,
        lastSyncAt: nowIso,
        updatedAt: nowIso
      }
    ],
    invoices: [
      {
        id: 'demo-acc-personal:901:99101',
        portalAccountId: 'demo-acc-personal',
        consumptionId: '901',
        invoiceId: '99101',
        locationName: 'Casa Parohială (Cont Personal Demo)',
        providerName: 'ENGIE ROMANIA SA',
        cif: 'RO13093222',
        invoiceNumber: 'ENG-PERS-2026-01',
        referintaConferinta: '90101',
        issueDate: '2026-12-12',
        dueDate: '2027-01-12',
        sumaBani: '14250',
        paidAmountBani: '0',
        remainingBani: '14250',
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
        updatedAt: nowIso
      },
      {
        id: 'demo-acc-personal:901:99102',
        portalAccountId: 'demo-acc-personal',
        consumptionId: '901',
        invoiceId: '99102',
        locationName: 'Casa Parohială (Cont Personal Demo)',
        providerName: 'PPC ENERGIE SA',
        cif: 'RO24387371',
        invoiceNumber: 'PPC-PERS-2026-11',
        referintaConferinta: '90102',
        issueDate: '2026-11-10',
        dueDate: '2026-12-10',
        sumaBani: '8840',
        paidAmountBani: '8840',
        remainingBani: '0',
        currencyId: 'RON',
        paidFlag: true,
        paymentStatus: 0,
        isPaid: true,
        documentsBlobId: '8801',
        hasAttachment: false,
        opNumber: 'OP-DEMO-P11',
        opDate: '2026-11-14',
        classification: 'PAID',
        blockingReason: null,
        sharedSiblingLocations: [],
        offsettingPairInvoiceIds: [],
        destinationIban: MUNTENIA_CONFERENCE_IBAN,
        payEnabled: true,
        activeTransferId: null,
        activeTransferStatus: null,
        updatedAt: nowIso
      },
      {
        id: 'demo-acc-biserici:235:90101',
        portalAccountId: 'demo-acc-biserici',
        consumptionId: '235',
        invoiceId: '90101',
        locationName: 'Biserica Adventistă Centru (Demo)',
        providerName: 'ELECTRICA FURNIZARE SA',
        cif: 'RO28909028',
        invoiceNumber: 'EF260048192',
        referintaConferinta: '1042',
        issueDate: '2026-12-10',
        dueDate: '2026-12-28',
        sumaBani: '24850',
        paidAmountBani: '0',
        remainingBani: '24850',
        currencyId: 'RON',
        paidFlag: false,
        paymentStatus: 0,
        isPaid: false,
        documentsBlobId: null,
        hasAttachment: true,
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
        updatedAt: nowIso
      },
      {
        id: 'demo-acc-biserici:235:90102',
        portalAccountId: 'demo-acc-biserici',
        consumptionId: '235',
        invoiceId: '90102',
        locationName: 'Biserica Adventistă Centru (Demo)',
        providerName: 'ENGIE ROMANIA S.A. GAZE NATURALE',
        cif: 'RO13093222',
        invoiceNumber: 'ENG261198431',
        referintaConferinta: '1042',
        issueDate: '2026-12-12',
        dueDate: '2026-12-30',
        sumaBani: '38860',
        paidAmountBani: '0',
        remainingBani: '38860',
        currencyId: 'RON',
        paidFlag: false,
        paymentStatus: 0,
        isPaid: false,
        documentsBlobId: null,
        hasAttachment: true,
        opNumber: null,
        opDate: null,
        classification: 'PAYABLE',
        blockingReason: null,
        sharedSiblingLocations: ['236'],
        offsettingPairInvoiceIds: [],
        destinationIban: MUNTENIA_CONFERENCE_IBAN,
        payEnabled: true,
        activeTransferId: null,
        activeTransferStatus: null,
        advanceCoveredBani: '15000',
        netToPayBani: '23860',
        updatedAt: nowIso
      },
      {
        id: 'demo-acc-biserici:235:90103',
        portalAccountId: 'demo-acc-biserici',
        consumptionId: '235',
        invoiceId: '90103',
        locationName: 'Biserica Adventistă Centru (Demo)',
        providerName: 'COMPANIA DE APA TARGOVISTE',
        cif: 'RO10084149',
        invoiceNumber: 'CAT2609112',
        referintaConferinta: '1042',
        issueDate: '2026-12-05',
        dueDate: '2026-12-20',
        sumaBani: '6400',
        paidAmountBani: '0',
        remainingBani: '6400',
        currencyId: 'RON',
        paidFlag: false,
        paymentStatus: 0,
        isPaid: false,
        documentsBlobId: null,
        hasAttachment: false,
        opNumber: null,
        opDate: null,
        classification: 'OFFSETTING_PAIR',
        blockingReason: 'Există o factură de stornare (-64,00 RON) pentru același furnizor.',
        sharedSiblingLocations: [],
        offsettingPairInvoiceIds: ['90104'],
        destinationIban: MUNTENIA_CONFERENCE_IBAN,
        payEnabled: true,
        activeTransferId: null,
        activeTransferStatus: null,
        updatedAt: nowIso
      },
      {
        id: 'demo-acc-biserici:235:90104',
        portalAccountId: 'demo-acc-biserici',
        consumptionId: '235',
        invoiceId: '90104',
        locationName: 'Biserica Adventistă Centru (Demo)',
        providerName: 'COMPANIA DE APA TARGOVISTE',
        cif: 'RO10084149',
        invoiceNumber: 'CAT2609113',
        referintaConferinta: '1042',
        issueDate: '2026-12-06',
        dueDate: null,
        sumaBani: '-6400',
        paidAmountBani: '0',
        remainingBani: '-6400',
        currencyId: 'RON',
        paidFlag: false,
        paymentStatus: 0,
        isPaid: false,
        documentsBlobId: null,
        hasAttachment: false,
        opNumber: null,
        opDate: null,
        classification: 'CREDIT_OR_ZERO',
        blockingReason: 'Factură de stornare / sumă negativă.',
        sharedSiblingLocations: [],
        offsettingPairInvoiceIds: ['90103'],
        destinationIban: MUNTENIA_CONFERENCE_IBAN,
        payEnabled: true,
        activeTransferId: null,
        activeTransferStatus: null,
        updatedAt: nowIso
      },
      {
        id: 'demo-acc-biserici:236:90201',
        portalAccountId: 'demo-acc-biserici',
        consumptionId: '236',
        invoiceId: '90201',
        locationName: 'Biserica Adventistă Nord (Demo)',
        providerName: 'PPC ENERGIE MUNTENIA S.A.',
        cif: 'RO24387371',
        invoiceNumber: 'PPC26188241',
        referintaConferinta: '1088',
        issueDate: '2026-12-14',
        dueDate: '2026-12-29',
        sumaBani: '18420',
        paidAmountBani: '0',
        remainingBani: '18420',
        currencyId: 'RON',
        paidFlag: false,
        paymentStatus: 0,
        isPaid: false,
        documentsBlobId: null,
        hasAttachment: true,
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
        updatedAt: nowIso
      },
      {
        id: 'demo-acc-biserici:236:90202',
        portalAccountId: 'demo-acc-biserici',
        consumptionId: '236',
        invoiceId: '90202',
        locationName: 'Biserica Adventistă Nord (Demo)',
        providerName: 'ENGIE ROMANIA S.A.',
        cif: 'RO13093222',
        invoiceNumber: 'ENG26100112',
        referintaConferinta: '1088',
        issueDate: '2026-11-15',
        dueDate: '2026-11-30',
        sumaBani: '14200',
        paidAmountBani: '0',
        remainingBani: '14200',
        currencyId: 'RON',
        paidFlag: false,
        paymentStatus: 0,
        isPaid: false,
        documentsBlobId: '55102',
        hasAttachment: true,
        opNumber: null,
        opDate: null,
        classification: 'UNPAID_WITH_PROOF',
        blockingReason: 'Există deja o dovadă încărcată pe portal, dar factura figurează neachitată.',
        sharedSiblingLocations: [],
        offsettingPairInvoiceIds: [],
        destinationIban: MUNTENIA_CONFERENCE_IBAN,
        payEnabled: true,
        activeTransferId: null,
        activeTransferStatus: null,
        updatedAt: nowIso
      },
      {
        id: 'demo-acc-biserici:459:90401',
        portalAccountId: 'demo-acc-biserici',
        consumptionId: '459',
        invoiceId: '90401',
        locationName: 'Librăria Locală (Demo — Fond separat)',
        providerName: 'ELECTRICA FURNIZARE SA',
        cif: 'RO28909028',
        invoiceNumber: 'EF260049991',
        referintaConferinta: 'dummy',
        issueDate: '2026-12-11',
        dueDate: '2026-12-27',
        sumaBani: '9500',
        paidAmountBani: '0',
        remainingBani: '9500',
        currencyId: 'RON',
        paidFlag: false,
        paymentStatus: 0,
        isPaid: false,
        documentsBlobId: null,
        hasAttachment: false,
        opNumber: null,
        opDate: null,
        classification: 'BLOCKED_RULE',
        blockingReason: 'Locație configurată pe „Fond separat” — nu se achită din contul personal.',
        sharedSiblingLocations: [],
        offsettingPairInvoiceIds: [],
        destinationIban: MUNTENIA_CONFERENCE_IBAN,
        payEnabled: true,
        activeTransferId: null,
        activeTransferStatus: null,
        updatedAt: nowIso
      },
      {
        id: 'demo-acc-biserici:371:90301',
        portalAccountId: 'demo-acc-biserici',
        consumptionId: '371',
        invoiceId: '90301',
        locationName: 'Locuință Pastorală (Demo — Personal)',
        providerName: 'ELECTRICA FURNIZARE SA',
        cif: 'RO28909028',
        invoiceNumber: 'EF260051104',
        referintaConferinta: '1042',
        issueDate: '2026-12-15',
        dueDate: '2026-12-30',
        sumaBani: '11200',
        paidAmountBani: '0',
        remainingBani: '11200',
        currencyId: 'RON',
        paidFlag: false,
        paymentStatus: 0,
        isPaid: false,
        documentsBlobId: null,
        hasAttachment: true,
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
        updatedAt: nowIso
      },
      {
        id: 'demo-acc-biserici:235:89501',
        portalAccountId: 'demo-acc-biserici',
        consumptionId: '235',
        invoiceId: '89501',
        locationName: 'Biserica Adventistă Centru (Demo)',
        providerName: 'ELECTRICA FURNIZARE SA',
        cif: 'RO28909028',
        invoiceNumber: 'EF260031902',
        referintaConferinta: '1042',
        issueDate: '2026-11-10',
        dueDate: '2026-11-28',
        sumaBani: '22940',
        paidAmountBani: '22940',
        remainingBani: '0',
        currencyId: 'RON',
        paidFlag: true,
        paymentStatus: 1,
        isPaid: true,
        documentsBlobId: '54910',
        hasAttachment: true,
        opNumber: 'ORD-DEMO-77102',
        opDate: '2026-11-18',
        classification: 'PAID',
        blockingReason: null,
        sharedSiblingLocations: [],
        offsettingPairInvoiceIds: [],
        destinationIban: MUNTENIA_CONFERENCE_IBAN,
        payEnabled: true,
        activeTransferId: 'demo-tr-completed-1',
        activeTransferStatus: 'COMPLETED',
        updatedAt: nowIso
      },
      {
        id: 'demo-acc-biserici:235:90199',
        portalAccountId: 'demo-acc-biserici',
        consumptionId: '235',
        invoiceId: '90199',
        locationName: 'Biserica Adventistă Centru (Demo)',
        providerName: 'ENGIE ROMANIA S.A.',
        cif: 'RO13093222',
        invoiceNumber: 'ENG26129901',
        referintaConferinta: '1042',
        issueDate: '2026-12-20',
        dueDate: '2027-01-10',
        sumaBani: '31000',
        paidAmountBani: '31000',
        remainingBani: '0',
        currencyId: 'RON',
        paidFlag: true,
        paymentStatus: 1,
        isPaid: true,
        documentsBlobId: '55401',
        hasAttachment: true,
        opNumber: 'ORD-DEMO-90199',
        opDate: '2027-01-04',
        classification: 'PAID',
        blockingReason: null,
        sharedSiblingLocations: [],
        offsettingPairInvoiceIds: [],
        destinationIban: MUNTENIA_CONFERENCE_IBAN,
        payEnabled: true,
        activeTransferId: 'demo-tr-crossyear-1',
        activeTransferStatus: 'COMPLETED',
        updatedAt: nowIso
      },
      {
        id: 'demo-acc-biserici:236:89912',
        portalAccountId: 'demo-acc-biserici',
        consumptionId: '236',
        invoiceId: '89912',
        locationName: 'Biserica Adventistă Nord (Demo)',
        providerName: 'ENGIE ROMANIA S.A.',
        cif: 'RO13093222',
        invoiceNumber: 'ENG26105511',
        referintaConferinta: '1088',
        issueDate: '2026-12-08',
        dueDate: '2026-12-23',
        sumaBani: '21500',
        paidAmountBani: '21500',
        remainingBani: '0',
        currencyId: 'RON',
        paidFlag: true,
        paymentStatus: 1,
        isPaid: true,
        documentsBlobId: '55188',
        hasAttachment: true,
        opNumber: 'ORD-DEMO-88412',
        opDate: '2026-12-22',
        classification: 'PAID',
        blockingReason: null,
        sharedSiblingLocations: [],
        offsettingPairInvoiceIds: [],
        destinationIban: MUNTENIA_CONFERENCE_IBAN,
        payEnabled: true,
        activeTransferId: 'demo-tr-wa-pending',
        activeTransferStatus: 'PARTIAL_FAILED_WHATSAPP',
        updatedAt: nowIso
      },
      {
        id: 'demo-acc-biserici:512:90501',
        portalAccountId: 'demo-acc-biserici',
        consumptionId: '512',
        invoiceId: '90501',
        locationName: 'Biserica Adventistă Dealul Viilor — Comunitatea de Vest (Demo)',
        providerName: 'COMPANIA NATIONALA DE DISTRIBUTIE ENERGIE ELECTRICA MUNTENIA SUD S.A.',
        cif: 'RO14507322',
        invoiceNumber: 'MUNT260994128',
        referintaConferinta: '1512',
        issueDate: '2026-12-16',
        dueDate: '2026-12-31',
        sumaBani: '1245075',
        paidAmountBani: '0',
        remainingBani: '1245075',
        currencyId: 'RON',
        paidFlag: false,
        paymentStatus: 0,
        isPaid: false,
        documentsBlobId: null,
        hasAttachment: true,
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
        updatedAt: nowIso
      },
      {
        id: 'demo-acc-biserici:512:90502',
        portalAccountId: 'demo-acc-biserici',
        consumptionId: '512',
        invoiceId: '90502',
        locationName: 'Biserica Adventistă Dealul Viilor — Comunitatea de Vest (Demo)',
        providerName: 'COMPANIA DE APA SI CANALIZARE ILFOV NORD S.A.',
        cif: 'RO18992341',
        invoiceNumber: 'ACIN2604118',
        referintaConferinta: '1512',
        issueDate: '2026-12-09',
        dueDate: '2026-12-26',
        sumaBani: '52000',
        paidAmountBani: '20000',
        remainingBani: '32000',
        currencyId: 'RON',
        paidFlag: false,
        paymentStatus: 2,
        isPaid: false,
        documentsBlobId: null,
        hasAttachment: true,
        opNumber: null,
        opDate: null,
        classification: 'PARTIAL_PAID',
        blockingReason: 'Achitată parțial pe portal — verifică diferența înainte de plată.',
        sharedSiblingLocations: [],
        offsettingPairInvoiceIds: [],
        destinationIban: MUNTENIA_CONFERENCE_IBAN,
        payEnabled: true,
        activeTransferId: null,
        activeTransferStatus: null,
        updatedAt: nowIso
      },
      {
        id: 'demo-acc-biserici:235:90198',
        portalAccountId: 'demo-acc-biserici',
        consumptionId: '235',
        invoiceId: '90198',
        locationName: 'Biserica Adventistă Centru (Demo)',
        providerName: 'SALUBRITATE SI MEDIU URBAN S.R.L.',
        cif: 'RO22114488',
        invoiceNumber: 'SMU2600812',
        referintaConferinta: '1042',
        issueDate: '2026-10-18',
        dueDate: '2026-11-02',
        sumaBani: '4800',
        paidAmountBani: '0',
        remainingBani: '4800',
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
        isHidden: true,
        hiddenReason: 'Acoperită din avans',
        hiddenAt: nowIso,
        updatedAt: nowIso
      },
      {
        id: 'demo-acc-biserici:615:90601',
        portalAccountId: 'demo-acc-biserici',
        consumptionId: '615',
        invoiceId: '90601',
        locationName: 'Biserica Câmpina (Demo)',
        providerName: 'ELECTRICA FURNIZARE SA',
        cif: 'RO28909028',
        invoiceNumber: 'EF260061501',
        referintaConferinta: '1615',
        issueDate: '2026-12-12',
        dueDate: '2026-12-27',
        sumaBani: '56800',
        paidAmountBani: '0',
        remainingBani: '56800',
        currencyId: 'RON',
        paidFlag: false,
        paymentStatus: 0,
        isPaid: false,
        documentsBlobId: null,
        hasAttachment: true,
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
        updatedAt: nowIso
      },
      {
        id: 'demo-acc-biserici:615:80601',
        portalAccountId: 'demo-acc-biserici',
        consumptionId: '615',
        invoiceId: '80601',
        locationName: 'Biserica Câmpina (Demo)',
        providerName: 'ELECTRICA FURNIZARE SA',
        cif: 'RO28909028',
        invoiceNumber: 'EF250061501',
        referintaConferinta: '1615',
        issueDate: '2025-12-10',
        dueDate: '2025-12-26',
        sumaBani: '40000',
        paidAmountBani: '40000',
        remainingBani: '0',
        currencyId: 'RON',
        paidFlag: true,
        paymentStatus: 1,
        isPaid: true,
        documentsBlobId: '51615',
        hasAttachment: true,
        opNumber: 'ORD-DEMO-2025-615',
        opDate: '2025-12-19',
        classification: 'PAID',
        blockingReason: null,
        sharedSiblingLocations: [],
        offsettingPairInvoiceIds: [],
        destinationIban: MUNTENIA_CONFERENCE_IBAN,
        payEnabled: true,
        activeTransferId: null,
        activeTransferStatus: null,
        updatedAt: nowIso
      },
      {
        id: 'demo-acc-biserici:235:80101',
        portalAccountId: 'demo-acc-biserici',
        consumptionId: '235',
        invoiceId: '80101',
        locationName: 'Biserica Adventistă Centru (Demo)',
        providerName: 'ELECTRICA FURNIZARE SA',
        cif: 'RO28909028',
        invoiceNumber: 'EF250031101',
        referintaConferinta: '1042',
        issueDate: '2025-12-10',
        dueDate: '2025-12-26',
        sumaBani: '24000',
        paidAmountBani: '24000',
        remainingBani: '0',
        currencyId: 'RON',
        paidFlag: true,
        paymentStatus: 1,
        isPaid: true,
        documentsBlobId: '51042',
        hasAttachment: true,
        opNumber: 'ORD-DEMO-2025-101',
        opDate: '2025-12-18',
        classification: 'PAID',
        blockingReason: null,
        sharedSiblingLocations: [],
        offsettingPairInvoiceIds: [],
        destinationIban: MUNTENIA_CONFERENCE_IBAN,
        payEnabled: true,
        activeTransferId: null,
        activeTransferStatus: null,
        updatedAt: nowIso
      }
    ],
    attentionItems: [
      {
        transferId: 'demo-tr-wa-pending',
        portalAccountId: 'demo-acc-biserici',
        consumptionId: '236',
        invoiceId: '89912',
        invoiceNumber: 'ENG26105511',
        locationName: 'Biserica Adventistă Nord (Demo)',
        providerName: 'ENGIE ROMANIA S.A.',
        amountBani: '21500',
        status: 'PARTIAL_FAILED_WHATSAPP',
        submittedAt: '2026-12-22T10:12:00Z',
        pushExpiresAt: null,
        secondsRemaining: 0,
        canManualResolve: false,
        bankOrderId: 'ORD-DEMO-88412',
        archivedPdfPath: '/Users/demo/Documents/UtilitatiMuntenia/Dovezi/2026/Biserica_Nord/ENG26105511.pdf',
        lastErrorMessageRo:
          'Plata în bancă și încărcarea pe portal au reușit. Mai lipsește trimiterea dovezii către casier pe WhatsApp.'
      },
      {
        transferId: 'demo-tr-reconcile',
        portalAccountId: 'demo-acc-biserici',
        consumptionId: '235',
        invoiceId: '89877',
        invoiceNumber: 'DIGI2604481',
        locationName: 'Biserica Adventistă Centru (Demo)',
        providerName: 'DIGI ROMANIA S.A.',
        amountBani: '7900',
        status: 'UNKNOWN_PENDING_RECONCILE',
        submittedAt: nowIso,
        pushExpiresAt: expiresSoon,
        secondsRemaining: 185,
        canManualResolve: false,
        bankOrderId: null,
        archivedPdfPath: null,
        lastErrorMessageRo:
          'Confirmarea pe telefon nu a fost recepționată în timp util. Verificăm starea reală în George înainte de orice altă acțiune.'
      }
    ],
    totalPayableBani: '93330',
    totalDashboardBalanceBani: '102830',
    allBalancesReconciled: true,
    truncatedLocationIds: [],
    lastAnafSyncAt: '2026-12-24 14:20:00',
    lastLocalSyncAt: nowIso,
    needsKeychainReauth: false,
    hasCompletedOnboarding: true,
    postRestoreSyncRequired: false,
    postRestoreSyncReasonRo: null
  };

  const settings: AppSettings = {
    defaultSourceIban: 'RO49RNCB0082000012340001',
    defaultSourceLabel: 'Cont curent RON · BCR George (Demo)',
    allowedConferenceIbans: [MUNTENIA_CONFERENCE_IBAN],
    amountWarningBani: '50000',
    amountHardBlockBani: '1500000',
    whatsappMode: 'wa_me_manual',
    whatsappAutoSendTosAccepted: false,
    customBrowserPath: '',
    remoteManifestEnabled: true,
    remoteManifestUrl: '',
    proofTemplateTu: DEFAULT_TEMPLATES.proof.tu,
    proofTemplatePolite: DEFAULT_TEMPLATES.proof.dumneavoastra,
    reimbursementTemplateTu: DEFAULT_TEMPLATES.reimbursement.tu,
    reimbursementTemplatePolite: DEFAULT_TEMPLATES.reimbursement.dumneavoastra,
    advanceRequestTemplateTu: DEFAULT_TEMPLATES.advanceRequest.tu,
    advanceRequestTemplatePolite: DEFAULT_TEMPLATES.advanceRequest.dumneavoastra,
    hasStoredGeorgeUserId: true,
    hasCompletedOnboarding: true,
    manifestVersion: '1.0.0-demo',
    manifestGeorgeReady: true,
    postRestoreSyncRequired: false,
    postRestoreSyncReasonRo: null,
    lastRestoredBackupAt: null,
    localProofRetentionDays: 30,
    invoicesGroupBy: 'churches',
    locationOrderByAccount: {}
  };

  const transfers: PaymentTransfer[] = [
    {
      id: 'demo-tr-completed-1',
      batchId: 'demo-batch-01',
      portalAccountId: 'demo-acc-biserici',
      consumptionId: '235',
      invoiceId: '89501',
      invoiceNumber: 'EF260031902',
      locationName: 'Biserica Adventistă Centru (Demo)',
      providerName: 'ELECTRICA FURNIZARE SA',
      issueDate: '2026-11-10',
      amountBani: '22940',
      currency: 'RON',
      sourceIban: 'RO49RNCB0082000012340001',
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: 'ELECTRICA FURNIZARE SA/1042/EF260031902',
      referenceCompacted: false,
      status: 'COMPLETED',
      bankOrderId: 'ORD-DEMO-77102',
      balanceBeforeBani: '485000',
      balanceAfterBani: '462060',
      preSubmitOrderIds: [],
      proofSource: 'george_cdp',
      proofVerificationMethod: 'official_modal_dom_verified',
      stagingPdfPath: null,
      archivedPdfPath:
        '/Users/demo/Documents/UtilitatiMuntenia/Dovezi/2026/Biserica_Centru/EF260031902.pdf',
      pdfSha256: 'demo',
      pdfSizeBytes: 164200,
      portalBlobId: '54910',
      portalVerifiedAt: '2026-11-18T09:32:10Z',
      whatsappMode: 'wa_me_manual',
      whatsappAckAt: '2026-11-18T09:33:02Z',
      bankConfirmedAt: '2026-11-18T09:31:00Z',
      submittedAt: '2026-11-18T09:30:12Z',
      pushExpiresAt: null,
      lastErrorCode: null,
      lastErrorMessageRo: null,
      lastErrorTechnical: null,
      createdAt: '2026-11-18T09:30:00Z',
      updatedAt: '2026-11-18T09:33:02Z'
    },
    {
      id: 'demo-tr-crossyear-1',
      batchId: null,
      portalAccountId: 'demo-acc-biserici',
      consumptionId: '235',
      invoiceId: '90199',
      invoiceNumber: 'ENG26129901',
      locationName: 'Biserica Adventistă Centru (Demo)',
      providerName: 'ENGIE ROMANIA S.A.',
      issueDate: '2026-12-20',
      amountBani: '31000',
      currency: 'RON',
      sourceIban: 'RO49RNCB0082000012340001',
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: 'ENGIE ROMANIA S.A./1042/ENG26129901',
      referenceCompacted: false,
      status: 'COMPLETED',
      bankOrderId: 'ORD-DEMO-90199',
      balanceBeforeBani: '430000',
      balanceAfterBani: '399000',
      preSubmitOrderIds: [],
      proofSource: 'george_cdp',
      proofVerificationMethod: 'official_modal_dom_verified',
      stagingPdfPath: null,
      archivedPdfPath:
        '/Users/demo/Documents/UtilitatiMuntenia/Dovezi/2026/Biserica_Centru/ENG26129901.pdf',
      pdfSha256: 'demo-crossyear',
      pdfSizeBytes: 158900,
      portalBlobId: '55401',
      portalVerifiedAt: '2027-01-04T11:05:00Z',
      whatsappMode: 'wa_me_manual',
      whatsappAckAt: '2027-01-04T11:07:00Z',
      bankConfirmedAt: '2027-01-04T11:02:00Z',
      submittedAt: '2027-01-04T11:01:00Z',
      pushExpiresAt: null,
      lastErrorCode: null,
      lastErrorMessageRo: null,
      lastErrorTechnical: null,
      createdAt: '2027-01-04T11:00:00Z',
      updatedAt: '2027-01-04T11:07:00Z'
    },
    {
      id: 'demo-tr-skipped-user',
      batchId: null,
      portalAccountId: 'demo-acc-biserici',
      consumptionId: '615',
      invoiceId: '89615',
      invoiceNumber: 'EF260058812',
      locationName: 'Biserica Câmpina (Demo)',
      providerName: 'ELECTRICA FURNIZARE SA',
      issueDate: '2026-11-12',
      amountBani: '31200',
      currency: 'RON',
      sourceIban: 'RO49RNCB0082000012340001',
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: 'ELECTRICA FURNIZARE SA/1615/EF260058812',
      referenceCompacted: false,
      status: 'COMPLETED',
      bankOrderId: 'ORD-DEMO-89615',
      balanceBeforeBani: '495000',
      balanceAfterBani: '463800',
      preSubmitOrderIds: [],
      proofSource: 'george_cdp',
      proofVerificationMethod: 'official_modal_dom_verified',
      stagingPdfPath: null,
      archivedPdfPath:
        '/Users/demo/Documents/UtilitatiMuntenia/Dovezi/2026/Biserica_Campina/EF260058812.pdf',
      pdfSha256: 'demo-skipped',
      pdfSizeBytes: 159400,
      portalBlobId: '55115',
      portalVerifiedAt: '2026-11-30T22:34:00Z',
      whatsappMode: 'skipped_user',
      whatsappAckAt: null,
      skipWhatsApp: true,
      bankConfirmedAt: '2026-11-30T22:30:00Z',
      submittedAt: '2026-11-30T22:29:00Z',
      pushExpiresAt: null,
      lastErrorCode: null,
      lastErrorMessageRo: null,
      lastErrorTechnical: null,
      createdAt: '2026-11-30T22:28:00Z',
      updatedAt: '2026-11-30T22:34:00Z'
    },
    {
      id: 'demo-tr-wa-pending',
      batchId: null,
      portalAccountId: 'demo-acc-biserici',
      consumptionId: '236',
      invoiceId: '89912',
      invoiceNumber: 'ENG26105511',
      locationName: 'Biserica Adventistă Nord (Demo)',
      providerName: 'ENGIE ROMANIA S.A.',
      issueDate: '2026-12-08',
      amountBani: '21500',
      currency: 'RON',
      sourceIban: 'RO49RNCB0082000012340001',
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: 'ENGIE ROMANIA S.A./1088/ENG26105511',
      referenceCompacted: false,
      status: 'PARTIAL_FAILED_WHATSAPP',
      bankOrderId: 'ORD-DEMO-88412',
      balanceBeforeBani: '462060',
      balanceAfterBani: '440560',
      preSubmitOrderIds: ['ORD-DEMO-77102'],
      proofSource: 'george_cdp',
      proofVerificationMethod: 'official_modal_dom_verified',
      stagingPdfPath: null,
      archivedPdfPath:
        '/Users/demo/Documents/UtilitatiMuntenia/Dovezi/2026/Biserica_Nord/ENG26105511.pdf',
      pdfSha256: 'demo',
      pdfSizeBytes: 162575,
      portalBlobId: '55188',
      portalVerifiedAt: '2026-12-22T10:14:00Z',
      whatsappMode: null,
      whatsappAckAt: null,
      bankConfirmedAt: '2026-12-22T10:12:45Z',
      submittedAt: '2026-12-22T10:12:00Z',
      pushExpiresAt: null,
      lastErrorCode: 'WHATSAPP_NOT_SENT',
      lastErrorMessageRo:
        'Plata în bancă și încărcarea pe portal au reușit. Mai lipsește trimiterea dovezii către casier pe WhatsApp.',
      lastErrorTechnical: 'Demo partial state: WhatsApp pending',
      createdAt: '2026-12-22T10:11:30Z',
      updatedAt: '2026-12-22T10:15:00Z'
    },
    {
      id: 'demo-tr-reconcile',
      batchId: null,
      portalAccountId: 'demo-acc-biserici',
      consumptionId: '235',
      invoiceId: '89877',
      invoiceNumber: 'DIGI2604481',
      locationName: 'Biserica Adventistă Centru (Demo)',
      providerName: 'DIGI ROMANIA S.A.',
      issueDate: '2026-12-10',
      amountBani: '7900',
      currency: 'RON',
      sourceIban: 'RO49RNCB0082000012340001',
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: 'DIGI ROMANIA S.A./1042/DIGI2604481',
      referenceCompacted: false,
      status: 'UNKNOWN_PENDING_RECONCILE',
      bankOrderId: null,
      balanceBeforeBani: '440560',
      balanceAfterBani: null,
      preSubmitOrderIds: ['ORD-DEMO-88412'],
      proofSource: null,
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
      submittedAt: nowIso,
      pushExpiresAt: expiresSoon,
      lastErrorCode: 'BIOMETRIC_TIMEOUT',
      lastErrorMessageRo:
        'Confirmarea pe telefon nu a fost recepționată în timp util. Verificăm starea reală în George înainte de orice altă acțiune.',
      lastErrorTechnical: 'Demo reconcile state: awaiting push TTL',
      createdAt: nowIso,
      updatedAt: nowIso
    }
  ];

  const sourceAccounts: SourceAccountInfo[] = [
    {
      iban: 'RO49RNCB0082000012340001',
      label: 'Cont curent RON · Salariu & District',
      currency: 'RON',
      availableBalanceBani: '440560',
      isDefault: true
    },
    {
      iban: 'RO22RNCB0082000098760002',
      label: 'Cont curent RON · Fonduri biserici',
      currency: 'RON',
      availableBalanceBani: '192000',
      isDefault: false
    },
    {
      iban: 'RO77RNCB0082000055550003',
      label: 'Cont EUR · Economii',
      currency: 'EUR',
      availableBalanceBani: '85000',
      isDefault: false
    }
  ];

  const browserStatus: BrowserDiscoveryResult = {
    found: true,
    browser: 'chrome',
    executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    channel: 'chrome',
    checkedPaths: []
  };

  const importedStatementEntries: ImportedStatementEntry[] = [];

  snapshot.placeholderAccountsCount = snapshot.portalAccounts.filter(
    (a) => a.email.trim().toLowerCase() === 'importat@local.invalid'
  ).length;
  snapshot.advanceSources = [
    {
      id: 'demo-adv-engie-235',
      portalAccountId: 'demo-acc-biserici',
      consumptionId: '235',
      locationName: 'Biserica Adventistă Centru (Demo)',
      providerName: 'ENGIE ROMANIA S.A. GAZE NATURALE',
      sourceKind: 'manual_credit',
      sourceInvoiceRecordId: null,
      sourceInvoiceNumber: '',
      sourceTransferId: null,
      initialAmountBani: '50000',
      consumedBani: '15000',
      remainingBani: '35000',
      note: 'Avans demonstrativ gaze naturale',
      status: 'active',
      createdAt: nowIso,
      updatedAt: nowIso
    }
  ];
  snapshot.advanceAllocations = [
    {
      id: 'demo-ava-engie-90102',
      advanceSourceId: 'demo-adv-engie-235',
      targetInvoiceRecordId: 'demo-acc-biserici:235:90102',
      portalAccountId: 'demo-acc-biserici',
      consumptionId: '235',
      targetInvoiceId: '90102',
      targetInvoiceNumber: 'ENG261198431',
      targetProviderName: 'ENGIE ROMANIA S.A. GAZE NATURALE',
      targetIssueDate: '2026-12-12',
      allocatedBani: '15000',
      status: 'active',
      note: 'Scădere parțială demonstrativă',
      createdAt: nowIso,
      reversedAt: null
    }
  ];
  snapshot.advanceReconciliations = [
    {
      id: 'demo-avr-engie-cp1',
      advanceSourceId: 'demo-adv-engie-235',
      kind: 'checkpoint',
      cutoffMode: 'cutoff_date',
      effectiveDate: '2026-11-30',
      confirmedBalanceBani: '50000',
      deltaBani: '0',
      linkedInvoiceRecordId: null,
      documentRelPath: null,
      documentFileName: '',
      documentSha256: null,
      documentSizeBytes: null,
      note: 'Tabel demonstrativ contabilitate',
      status: 'active',
      createdAt: '2026-11-30T10:00:00.000Z',
      reversedAt: null
    }
  ];
  snapshot.totalPayableBani = baniToString(
    snapshot.invoices
      .filter(
        (inv) =>
          inv.classification === 'PAYABLE' &&
          !inv.isPaid &&
          !inv.activeTransferId &&
          !inv.isHidden
      )
      .reduce((acc, inv) => {
        const rem = stringToBani(inv.remainingBani);
        const cov = inv.advanceCoveredBani ? stringToBani(inv.advanceCoveredBani) : 0n;
        return acc + (rem > cov ? rem - cov : 0n);
      }, 0n)
  );

  return {
    snapshot,
    settings,
    transfers,
    sourceAccounts,
    browserStatus,
    importedStatementEntries
  };
}

export const createDemoBundle = createInitialDemoBundle;

export function buildDemoPreparedPreviews(
  bundle: DemoStateBundle,
  invoiceRecordIds: string[]
): PreparedPaymentPreview[] {
  const warningBani = stringToBani(bundle.settings.amountWarningBani);
  const hardBlockBani = stringToBani(bundle.settings.amountHardBlockBani);

  return invoiceRecordIds
    .map((id) => bundle.snapshot.invoices.find((inv) => inv.id === id))
    .filter((inv): inv is InvoiceRecord => Boolean(inv))
    .map((inv) => {
      const loc = bundle.snapshot.locations.find(
        (l) => l.portalAccountId === inv.portalAccountId && l.consumptionId === inv.consumptionId
      );
      const refInfo = buildPaymentReference(
        inv.providerName,
        inv.referintaConferinta,
        inv.invoiceNumber,
        46 // demo limit showing clean prefix-shortening on long provider names
      );
      const portalRemBani = stringToBani(inv.remainingBani);
      const advCovBani = inv.advanceCoveredBani ? stringToBani(inv.advanceCoveredBani) : 0n;
      const amtBani = portalRemBani > advCovBani ? portalRemBani - advCovBani : 0n;
      const exceedsWarning = amtBani > warningBani;
      const exceedsHard = amtBani > hardBlockBani;

      const defaultMode = loc?.sendReimbursementTemplate ? 'reimbursement' : 'proof';
      const proofTpl =
        loc?.formality === 'tu'
          ? bundle.settings.proofTemplateTu
          : bundle.settings.proofTemplatePolite;
      const reimbTpl =
        loc?.formality === 'tu'
          ? bundle.settings.reimbursementTemplateTu
          : bundle.settings.reimbursementTemplatePolite;

      const templateVars = {
        casier: loc?.cashierName || 'Casier',
        biserica: inv.locationName,
        furnizor: inv.providerName,
        nrFactura: inv.invoiceNumber,
        suma: formatRon(amtBani),
        dataPlata: 'la data confirmării plății',
        referinta: refInfo.reference
      };

      const isPersonal = loc?.rule === 'PERSONAL_NO_CASHIER';
      const whatsappPreviewProofText = isPersonal ? '' : renderTemplate(proofTpl, templateVars);
      const whatsappPreviewReimbursementText = isPersonal
        ? ''
        : renderTemplate(reimbTpl, templateVars);
      const whatsappPreviewText =
        defaultMode === 'reimbursement'
          ? whatsappPreviewReimbursementText
          : whatsappPreviewProofText;

      const minorNotes: string[] = [];
      if (refInfo.compacted) {
        minorNotes.push(
          'Numele furnizorului a fost scurtat automat în referință, păstrând integral codul conferinței și numărul facturii.'
        );
      }

      const warnings: string[] = [];
      if (inv.sharedSiblingLocations.length > 0) {
        warnings.push(
          'Această factură apare și pe o altă locație din district — verifică să nu fie achitată de două ori.'
        );
      }
      if (exceedsWarning) {
        warnings.push(
          `Suma depășește pragul de atenționare (${formatRon(bundle.settings.amountWarningBani)}).`
        );
      }

      const hardBlocks: string[] = [];
      if (exceedsHard) {
        hardBlocks.push(
          `Suma depășește limita maximă de siguranță (${formatRon(bundle.settings.amountHardBlockBani)}).`
        );
      }

      return {
        invoiceRecordId: inv.id,
        portalAccountId: inv.portalAccountId,
        consumptionId: inv.consumptionId,
        invoiceId: inv.invoiceId,
        invoiceNumber: inv.invoiceNumber,
        locationName: inv.locationName,
        providerName: inv.providerName,
        issueDate: inv.issueDate,
        amountBani: baniToString(amtBani),
        invoiceRemainingBani: inv.remainingBani,
        advanceCoveredBani: baniToString(advCovBani),
        sourceIban: bundle.settings.defaultSourceIban,
        destinationIban: inv.destinationIban,
        beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
        paymentReference: refInfo.reference,
        referenceCompacted: refInfo.compacted,
        exceedsReferenceLimit: refInfo.exceedsLimit,
        exceedsWarningCeiling: exceedsWarning,
        exceedsHardBlockCeiling: exceedsHard,
        cashierName: isPersonal ? '' : loc?.cashierName ?? '',
        cashierPhoneE164: isPersonal ? '' : loc?.cashierPhoneE164 ?? '',
        defaultWhatsappTemplateMode: defaultMode,
        whatsappPreviewText,
        whatsappPreviewProofText,
        whatsappPreviewReimbursementText,
        whatsappBlockedReason: isPersonal
          ? 'Locație personală — dovada se încarcă pe portal fără mesaj către casier.'
          : !loc?.cashierPhoneE164
            ? 'Nu este completat numărul de telefon al casierului.'
            : null,
        isPersonalLocation: isPersonal,
        missingCashierPhone: !isPersonal && !loc?.cashierPhoneE164?.trim(),
        minorNotes,
        warnings,
        hardBlocks
      };
    });
}

export function getDemoInvoiceLines(invoice: InvoiceRecord): InvoiceLineItem[] {
  // Prior-year vs current-year Electrica Câmpina (+42% kWh YoY consumption spike)
  if (invoice.id === 'demo-acc-biserici:615:90601') {
    return [
      {
        description: 'Energie activă — tarif standard',
        details: 'Consum contor principal',
        quantity: '710',
        unit: 'kWh',
        unitPrice: '0,80 RON',
        vat: '19%',
        total: '568,00 RON',
        vatIncluded: 'included',
        totalEstimated: false,
        period: '01.11.2026 – 30.11.2026'
      }
    ];
  }
  if (invoice.id === 'demo-acc-biserici:615:80601') {
    return [
      {
        description: 'Energie activă — tarif standard',
        details: 'Consum contor principal (an anterior)',
        quantity: '500',
        unit: 'kWh',
        unitPrice: '0,80 RON',
        vat: '19%',
        total: '400,00 RON',
        vatIncluded: 'included',
        totalEstimated: false,
        period: '01.11.2025 – 30.11.2025'
      }
    ];
  }
  // Price-only increase on stable consumption (Centru Electrica 2025 vs 2026)
  if (invoice.id === 'demo-acc-biserici:235:90101') {
    return [
      {
        description: 'Energie activă — tarif standard',
        details: 'Consum stabil față de anul trecut',
        quantity: '248,5',
        unit: 'kWh',
        unitPrice: '1,00 RON',
        vat: '19%',
        total: '248,50 RON',
        vatIncluded: 'included',
        totalEstimated: false,
        period: '01.11.2026 – 30.11.2026'
      }
    ];
  }
  if (invoice.id === 'demo-acc-biserici:235:80101') {
    return [
      {
        description: 'Energie activă — tarif standard',
        details: 'Consum contor principal (an anterior)',
        quantity: '240',
        unit: 'kWh',
        unitPrice: '0,80 RON',
        vat: '19%',
        total: '240,00 RON',
        vatIncluded: 'included',
        totalEstimated: false,
        period: '01.11.2025 – 30.11.2025'
      }
    ];
  }

  const isGas = invoice.providerName.toUpperCase().includes('ENGIE');
  return isGas
    ? [
        {
          description: 'Furnizare gaze naturale',
          details: 'Consum energie termică gaze',
          quantity: '420',
          unit: 'kWh',
          unitPrice: '0,28 RON',
          vat: '19%',
          total: '139,94 RON',
          vatIncluded: 'included',
          totalEstimated: false,
          period: '01.11.2026 – 30.11.2026'
        },
        {
          description: 'Acciză necomercială gaze naturale',
          quantity: '420',
          unit: 'kWh',
          unitPrice: '0,02 RON',
          vat: '19%',
          total: '8,40 RON',
          vatIncluded: 'excluded',
          totalEstimated: true,
          period: '01.11.2026 – 30.11.2026'
        }
      ]
    : [
        {
          description: `Consum utilități — ${invoice.providerName}`,
          details: 'Perioada curentă de facturare',
          quantity: '248',
          unit: 'kWh',
          unitPrice: '1,00 RON',
          total: formatRon(invoice.remainingBani),
          vat: '19%',
          vatIncluded: 'included',
          totalEstimated: false,
          period: '01.12.2026 – 31.12.2026'
        }
      ];
}

export function buildDemoManualInspection(
  invoice: InvoiceRecord,
  variant: 'valid' | 'raster' | 'contradiction'
): ManualPdfInspection {
  const advanceCovered = getInvoiceAdvanceCoveredBani(invoice);
  const netToPay = getInvoiceNetToPayBani(invoice);
  const isPartialAdvance = advanceCovered > 0n && netToPay > 0n;
  const displayAmountBani = isPartialAdvance ? netToPay.toString(10) : invoice.remainingBani;
  const displayAmountLabel = formatRon(displayAmountBani);
  const breakdownLabel = isPartialAdvance
    ? `din ${formatRon(invoice.remainingBani)} · ${formatRon(advanceCovered)} acoperit din avans`
    : undefined;

  if (variant === 'valid') {
    return {
      sourcePath: `/Users/demo/Downloads/Dovada_George_${invoice.invoiceNumber}.pdf`,
      sizeBytes: 162575,
      mimeType: 'application/pdf',
      isImage: false,
      wasDownscaled: false,
      downscaledPath: null,
      hasTextLayer: true,
      extractedTextSample: `Confirmare plata instant · Catre BISERICA ADVENTISTA ZIUA SAPTEA CM · ${displayAmountLabel} · ${invoice.invoiceNumber}${breakdownLabel ? ` (${breakdownLabel})` : ''}`,
      matchesAmount: true,
      matchesInvoiceNumber: true,
      matchesIban: true,
      detectedAmountHint: displayAmountLabel,
      contradictions: [],
      previewDataUrl: null,
      requiresVisualConfirmation: false
    };
  }
  if (variant === 'raster') {
    return {
      sourcePath: `/Users/demo/Downloads/Tranzactie_DR_20261224.pdf`,
      sizeBytes: 286400,
      mimeType: 'application/pdf',
      isImage: false,
      wasDownscaled: false,
      downscaledPath: null,
      hasTextLayer: false,
      extractedTextSample: '',
      matchesAmount: null,
      matchesInvoiceNumber: null,
      matchesIban: null,
      detectedAmountHint: null,
      contradictions: [],
      previewDataUrl: isPartialAdvance
        ? buildDemoRasterPreviewDataUrl(displayAmountLabel, breakdownLabel)
        : DEMO_RASTER_PREVIEW_DATA_URL,
      requiresVisualConfirmation: true
    };
  }
  return {
    sourcePath: `/Users/demo/Downloads/Alta_Factura_Veche.pdf`,
    sizeBytes: 158100,
    mimeType: 'application/pdf',
    isImage: false,
    wasDownscaled: false,
    downscaledPath: null,
    hasTextLayer: true,
    extractedTextSample: 'Confirmare plata · 912,00 RON · Factura EF250011220',
    matchesAmount: false,
    matchesInvoiceNumber: false,
    matchesIban: true,
    detectedAmountHint: '912,00 RON',
    contradictions: [
      isPartialAdvance
        ? `Suma găsită în fișier (912,00 RON) nu corespunde cu suma de transferat (${displayAmountLabel}, din ${formatRon(invoice.remainingBani)} · ${formatRon(advanceCovered)} acoperit din avans).`
        : `Suma găsită în fișier (912,00 RON) nu corespunde cu suma facturii selectate (${displayAmountLabel}).`,
      `Numărul facturii (${invoice.invoiceNumber}) nu apare în textul dovezii selectate.`
    ],
    previewDataUrl: null,
    requiresVisualConfirmation: true
  };
}

export function buildDemoDiagnostics(): DiagnosticReport {
  const now = new Date().toISOString();
  return {
    generatedAt: now,
    appVersion: '0.6.1-beta.2',
    platform: 'demo',
    arch: 'arm64',
    electronVersion: '37.10.3',
    nodeVersion: '22.21.1',
    browserStatus: {
      found: true,
      browser: 'chrome',
      executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      channel: 'chrome',
      checkedPaths: []
    },
    manifestVersion: '1.0.0-demo',
    manifestSource: 'bundled',
    attentionCount: 2,
    recentEvents: [
      { at: now, scope: 'demo', level: 'info', message: 'Mod demonstrativ activ (fără date reale).' }
    ],
    redactedText: `MunPay (Utilități Muntenia) — Raport diagnostic (fără date bancare)\nGenerat: ${now}\nMod: Demonstrativ\nStare browser: Detectat\n`
  };
}
