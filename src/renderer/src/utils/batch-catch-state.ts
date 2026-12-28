/**
 * Pure deterministic classifier for `startBatch` catch recovery states.
 * Guarantees the UI never claims a payment succeeded when status is uncertain,
 * never claims no money left when local refresh failed, and never treats a bare
 * `bankOrderId` as confirmation without a confirmed post-payment transfer status.
 */

import type { PaymentTransfer, TransferStatus } from '@shared/types';

export type BatchCatchPaymentOutcome = 'none' | 'confirmed' | 'uncertain' | 'unknown_state';

export interface ClassifyStartBatchCatchInput {
  refreshedOk: boolean;
  batchInvoiceRecordIds: readonly string[];
  transfers: readonly PaymentTransfer[];
  errorMessageRo: string;
}

export interface ClassifyStartBatchCatchResult {
  paymentOutcome: BatchCatchPaymentOutcome;
  titleRo: string;
  messageRo: string;
  clearSelection: boolean;
}

const UNCERTAIN_OR_IN_FLIGHT_STATUSES = new Set<TransferStatus>([
  'UNKNOWN_PENDING_RECONCILE',
  'INITIATING',
  'AWAITING_BIOMETRIC_PAY'
]);

const CONFIRMED_POST_PAYMENT_STATUSES = new Set<TransferStatus>([
  'GEORGE_CONFIRMED',
  'PDF_VERIFIED',
  'PORTAL_UPLOADED',
  'CASHIER_NOTIFIED',
  'COMPLETED',
  'PARTIAL_FAILED_PDF',
  'PARTIAL_FAILED_PORTAL',
  'PARTIAL_FAILED_WHATSAPP'
]);

export function classifyStartBatchCatchOutcome(
  input: ClassifyStartBatchCatchInput
): ClassifyStartBatchCatchResult {
  // Case 1: Refresh failed — never claim paid OR unpaid
  if (!input.refreshedOk) {
    return {
      paymentOutcome: 'unknown_state',
      clearSelection: false,
      titleRo: 'Starea plății nu a putut fi verificată',
      messageRo:
        'Operațiunea s-a întrerupt și nu am putut reciti starea locală a lotului. Verifică în Istoric și Dovezi și în BCR George înainte de a reîncerca.'
    };
  }

  const batchIds = new Set(input.batchInvoiceRecordIds);
  const matchingTransfers = input.transfers.filter((tr) =>
    batchIds.has(`${tr.portalAccountId}:${tr.consumptionId}:${tr.invoiceId}`)
  );

  const uncertainTransfers = matchingTransfers.filter((tr) =>
    UNCERTAIN_OR_IN_FLIGHT_STATUSES.has(tr.status)
  );
  const confirmedTransfers = matchingTransfers.filter((tr) =>
    CONFIRMED_POST_PAYMENT_STATUSES.has(tr.status)
  );

  const detail = input.errorMessageRo.trim();

  // Case 2: Any uncertain / in-flight matching transfer MUST be treated as 'uncertain'
  // (never trust mere bankOrderId or UNKNOWN_PENDING_RECONCILE as confirmed payment)
  if (uncertainTransfers.length > 0) {
    const confirmedCount = new Set(
      confirmedTransfers.map((tr) => `${tr.portalAccountId}:${tr.consumptionId}:${tr.invoiceId}`)
    ).size;
    const earlierPaidNote =
      confirmedCount > 0
        ? ` ${confirmedCount} ${
            confirmedCount === 1
              ? 'altă factură din lot a fost confirmată anterior.'
              : 'alte facturi din lot au fost confirmate anterior.'
          }`
        : '';
    return {
      paymentOutcome: 'uncertain',
      clearSelection: true,
      titleRo: 'Verifică starea transferului în BCR George',
      messageRo: `${detail ? `${detail} ` : ''}Nu putem confirma automat dacă transferul a fost executat sau nu.${earlierPaidNote} Verifică istoricul din BCR George Mobile înainte de orice altă acțiune.`
    };
  }

  // Case 3: Strictly confirmed post-payment statuses only
  if (confirmedTransfers.length > 0) {
    const confirmedCount = new Set(
      confirmedTransfers.map((tr) => `${tr.portalAccountId}:${tr.consumptionId}:${tr.invoiceId}`)
    ).size;
    return {
      paymentOutcome: 'confirmed',
      clearSelection: true,
      titleRo: 'Operațiunea s-a întrerupt după confirmarea plății',
      messageRo: `${detail ? `${detail} ` : ''}${
        confirmedCount === 1
          ? '1 factură din lot este deja confirmată în bancă.'
          : `${confirmedCount} facturi din lot sunt deja confirmate în bancă.`
      } Nu reiniția plata înainte de verificare în Istoric și Dovezi.`
    };
  }

  // Case 4: Refresh succeeded and zero confirmed / uncertain / in-flight matching transfers
  return {
    paymentOutcome: 'none',
    clearSelection: false,
    titleRo: 'Inițierea plății s-a oprit în siguranță',
    messageRo:
      detail || 'Nu am putut iniția plata în BCR George. Niciun transfer nu a fost trimis.'
  };
}
