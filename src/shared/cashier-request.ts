/**
 * Pure non-proof cashier amount-request eligibility, message builder, and slip model.
 * IMPORTANT: A cashier amount request is NEVER a proof of payment — slips are stamped
 * `SOLICITARE SUMĂ — NU ESTE DOVADĂ DE PLATĂ` and omit pastor email, phone, personal IBAN,
 * and bank order identifiers.
 */

import {
  getInvoiceNetToPayBani,
  isInvoiceFullyCoveredByAdvance,
  isInvoicePartiallyCoveredByAdvance
} from './advance';
import { formatRoDateBucharest } from './date-ro';
import { isNonLockingStatus } from './fsm';
import { formatRon } from './money';
import { buildPaymentReference, DEFAULT_TEMPLATES, renderTemplate } from './templates';
import type {
  AppSettings,
  ChurchLocation,
  InvoiceRecord,
  PaymentTransfer,
  PortalAccount
} from './types';

export const CASHIER_REQUEST_SLIP_STAMP_RO = 'SOLICITARE SUMĂ — NU ESTE DOVADĂ DE PLATĂ';

export interface CashierRequestEligibility {
  eligible: boolean;
  hardBlocks: string[];
  warnings: string[];
  requestedBani: string;
}

export interface CashierRequestSlipModel {
  stampRo: string;
  churchName: string;
  providerName: string;
  invoiceNumber: string;
  amountDueBani: string;
  amountDueFormatted: string;
  dueDateFormatted: string | null;
  paymentReference: string | null;
  isPartialPaid: boolean;
  isCollectiveInvoice: boolean;
  cashierName: string | null;
}

function safeNetToPayBani(invoice: InvoiceRecord): bigint {
  return getInvoiceNetToPayBani(invoice);
}

function isDummyReference(ref: string | null | undefined): boolean {
  if (!ref) return true;
  const trimmed = ref.trim().toLowerCase();
  return !trimmed || trimmed === 'dummy' || trimmed === '-' || trimmed === 'n/a';
}

/**
 * Evaluates whether a polite pre-payment amount request can be prepared for a church cashier.
 */
export function evaluateCashierRequestEligibility(
  invoice: InvoiceRecord,
  location: ChurchLocation | null | undefined,
  portalAccount: PortalAccount | null | undefined,
  transfers: readonly PaymentTransfer[] = []
): CashierRequestEligibility {
  const hardBlocks: string[] = [];
  const warnings: string[] = [];
  const remainingBani = safeNetToPayBani(invoice);

  if (invoice.isHidden) {
    hardBlocks.push('Factura este ascunsă.');
  }

  if (isInvoiceFullyCoveredByAdvance(invoice)) {
    hardBlocks.push(
      'Factura este acoperită integral din avans — nu este necesară solicitarea sumei de la casier.'
    );
  }

  if (location?.rule === 'PERSONAL_NO_CASHIER' || portalAccount?.kind === 'personal') {
    hardBlocks.push('Locație personală — nu se trimite solicitare de sumă către casier.');
  }

  if (location?.rule === 'SKIP_EXTERNAL_FUND') {
    hardBlocks.push('Locație achitată din fond extern — nu se solicită sumă casierului.');
  }

  if (
    invoice.isPaid ||
    invoice.classification === 'PAID' ||
    invoice.activeTransferStatus === 'COMPLETED'
  ) {
    hardBlocks.push('Factura este deja achitată.');
  }

  if (invoice.classification === 'UNPAID_WITH_PROOF') {
    hardBlocks.push('Factura are deja o dovadă atașată pe portal și așteaptă verificare.');
  }

  if (
    invoice.classification === 'CREDIT_OR_ZERO' ||
    invoice.classification === 'OFFSETTING_PAIR' ||
    remainingBani <= 0n
  ) {
    hardBlocks.push('Factura este stornare, credit sau sumă zero.');
  }

  const hasActiveTransferRecord =
    invoice.activeTransferId !== null ||
    transfers.some(
      (t) =>
        t.portalAccountId === invoice.portalAccountId &&
        t.consumptionId === invoice.consumptionId &&
        t.invoiceId === invoice.invoiceId &&
        !isNonLockingStatus(t.status)
    );
  if (hasActiveTransferRecord) {
    hardBlocks.push('Există deja un transfer activ sau în verificare pentru această factură.');
  }

  if (hardBlocks.length === 0) {
    if (invoice.sharedSiblingLocations.length > 0) {
      warnings.push(
        'Factură colectivă — verifică suma alocată acestei biserici înainte de a trimite solicitarea.'
      );
    }
    if (invoice.classification === 'PARTIAL_PAID') {
      warnings.push(
        `Factură achitată parțial — solicitarea folosește strict restul de plată (${formatRon(remainingBani)}), nu totalul facturii.`
      );
    }
    if (isInvoicePartiallyCoveredByAdvance(invoice)) {
      warnings.push(
        `Factură parțial acoperită din avans — solicitarea folosește strict diferența rămasă (${formatRon(remainingBani)}).`
      );
    }
  }

  return {
    eligible: hardBlocks.length === 0,
    hardBlocks,
    warnings,
    requestedBani: remainingBani > 0n ? remainingBani.toString(10) : '0'
  };
}

/**
 * Renders the polite Romanian pre-payment amount request message using the configured
 * `advanceRequest` template (per-tu or dumneavoastră) and the exact remaining amount due.
 */
export function buildCashierAmountRequestMessage(
  settings: Partial<AppSettings>,
  location: ChurchLocation | null | undefined,
  invoice: InvoiceRecord
): string {
  const formality = location?.formality === 'tu' ? 'tu' : 'dumneavoastra';
  const template =
    formality === 'tu'
      ? settings.advanceRequestTemplateTu?.trim() || DEFAULT_TEMPLATES.advanceRequest.tu
      : settings.advanceRequestTemplatePolite?.trim() ||
        DEFAULT_TEMPLATES.advanceRequest.dumneavoastra;

  const remainingBani = safeNetToPayBani(invoice);
  const dueFormatted = invoice.dueDate ? formatRoDateBucharest(invoice.dueDate) : 'conform facturii';
  const ref = isDummyReference(invoice.referintaConferinta)
    ? invoice.invoiceNumber
    : buildPaymentReference(
        invoice.providerName,
        invoice.referintaConferinta,
        invoice.invoiceNumber
      ).reference;

  return renderTemplate(template, {
    casier: location?.cashierName?.trim() || (formality === 'tu' ? 'dragă casier' : 'stimate casier'),
    biserica: location?.name?.trim() || invoice.locationName,
    furnizor: invoice.providerName,
    nrFactura: invoice.invoiceNumber,
    suma: formatRon(remainingBani),
    dataPlata: '',
    dataScadenta: dueFormatted,
    referinta: ref
  });
}

/**
 * Builds the minimal, privacy-safe non-proof cashier amount-request slip model.
 * Explicitly excludes pastor email, phone number, personal IBAN, and bank order IDs.
 */
export function buildCashierRequestSlipModel(
  invoice: InvoiceRecord,
  location: ChurchLocation | null | undefined
): CashierRequestSlipModel {
  const remainingBani = safeNetToPayBani(invoice);
  const ref = isDummyReference(invoice.referintaConferinta)
    ? null
    : buildPaymentReference(
        invoice.providerName,
        invoice.referintaConferinta,
        invoice.invoiceNumber
      ).reference;

  return {
    stampRo: CASHIER_REQUEST_SLIP_STAMP_RO,
    churchName: location?.name?.trim() || invoice.locationName,
    providerName: invoice.providerName,
    invoiceNumber: invoice.invoiceNumber,
    amountDueBani: remainingBani.toString(10),
    amountDueFormatted: formatRon(remainingBani),
    dueDateFormatted: invoice.dueDate ? formatRoDateBucharest(invoice.dueDate) : null,
    paymentReference: ref,
    isPartialPaid: invoice.classification === 'PARTIAL_PAID',
    isCollectiveInvoice: invoice.sharedSiblingLocations.length > 0,
    cashierName: location?.cashierName?.trim() || null
  };
}
