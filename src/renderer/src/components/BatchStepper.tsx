import React, { useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  Copy,
  ExternalLink,
  FileUp,
  Loader2,
  PauseCircle,
  ShieldCheck,
  Smartphone
} from 'lucide-react';
import { formatRon } from '@shared/money';
import type { BatchItemProgress, BatchItemStep, BatchRunProgress } from '@shared/types';

interface BatchStepperProps {
  progress: BatchRunProgress;
  onStopAfterCurrent: () => void;
  onClose?: () => void;
  onSwitchToManualAttach?: (invoiceRecordId: string) => void;
  onCopyDiagnostics?: () => Promise<void>;
  onRetryWhatsApp?: (transferId: string) => void;
  onFinishWithoutWhatsApp?: (transferId: string) => void;
  waActionBusyId?: string | null;
}

const FOUR_STEPS: ReadonlyArray<{
  key: 'george' | 'pdf' | 'portal' | 'whatsapp';
  number: number;
  title: string;
  subtitle: string;
}> = [
  {
    key: 'george',
    number: 1,
    title: 'Aprobare George ID pe telefon',
    subtitle: 'Verifică suma și IBAN-ul direct pe ecranul telefonului și aprobă cu amprenta.'
  },
  {
    key: 'pdf',
    number: 2,
    title: 'Verificare confirmare bancară și dovadă PDF',
    subtitle: 'Verificăm confirmarea oficială în bancă și salvăm dovada PDF local.'
  },
  {
    key: 'portal',
    number: 3,
    title: 'Încărcare dovadă pe e-utilitati',
    subtitle: 'Încărcăm dovada și confirmăm marcarea facturii ca achitată.'
  },
  {
    key: 'whatsapp',
    number: 4,
    title: 'Trimitere către casier pe WhatsApp',
    subtitle: 'Pregătim sau trimitem dovada și mesajul către casierul bisericii.'
  }
];

const POST_APPROVAL_VERIFICATION_ERROR_CODES = new Set<string>([
  'MODAL_VERIFICATION_FAILED',
  'MODAL_STATUS_PROCESSING',
  'MODAL_STATUS_REJECTED',
  'MODAL_STATUS_CONTRADICTORY',
  'MODAL_STATUS_UNKNOWN',
  'MODAL_NOT_UNIQUE',
  'MODAL_INCOMPLETE',
  'MODAL_EMPTY',
  'MODAL_FIELD_MISMATCH',
  'MODAL_PDF_DOWNLOAD_FAILED',
  'ROW_PRINT_BUTTON_AMBIGUOUS',
  'ROW_PRINT_BUTTON_TIMEOUT',
  'BANK_STILL_PROCESSING_TIMEOUT',
  'DR_MATCH_AMBIGUOUS',
  'ORDER_ID_AMBIGUOUS',
  'ORDER_ID_NOT_UNIQUE',
  'FAILED_ORDER_LISTED'
]);

function getStepIndex(step: BatchItemStep, status?: string, errorCode?: string | null): number {
  switch (step) {
    case 'queued':
    case 'awaiting_george_id':
    case 'failed_pre_submit':
    case 'stopped':
      return 0;
    case 'capturing_pdf':
      return 1;
    case 'uploading_portal':
      return 2;
    case 'sending_whatsapp':
      return 3;
    case 'done':
      return 4;
    case 'needs_attention':
      if (status === 'PARTIAL_FAILED_PDF') return 1;
      if (status === 'PARTIAL_FAILED_PORTAL') return 2;
      if (status === 'PARTIAL_FAILED_WHATSAPP') return 3;
      if (
        status === 'UNKNOWN_PENDING_RECONCILE' &&
        errorCode &&
        POST_APPROVAL_VERIFICATION_ERROR_CODES.has(errorCode)
      ) {
        return 1;
      }
      return 0;
    default:
      return 0;
  }
}

const BANK_CONFIRMED_STATUSES = new Set<string>([
  'GEORGE_CONFIRMED',
  'PDF_VERIFIED',
  'PORTAL_UPLOADED',
  'CASHIER_NOTIFIED',
  'COMPLETED',
  'PARTIAL_FAILED_PDF',
  'PARTIAL_FAILED_PORTAL',
  'PARTIAL_FAILED_WHATSAPP'
]);

export function isBankConfirmedItem(item: BatchItemProgress): boolean {
  if (item.status === 'UNKNOWN_PENDING_RECONCILE') return false;
  return Boolean(item.bankConfirmed) || BANK_CONFIRMED_STATUSES.has(item.status);
}

export type BatchHaltKind =
  | 'uncertain_reconcile'
  | 'mixed_pre_submit_stop'
  | 'pure_pre_submit_stop'
  | 'whatsapp_partial'
  | 'post_pay_partial';

export interface BatchHaltSummary {
  kind: BatchHaltKind;
  calloutTone: 'green' | 'amber';
  iconTone: 'amber' | 'red';
  titleRo: string;
  detailRo: string;
  calloutLeadRo: string;
  calloutBodyRo: string;
  confirmedPaidCount: number;
  unknownCount: number;
  totalCount: number;
  failedItem: BatchItemProgress | undefined;
  isPreSubmitStop: boolean;
  isWhatsAppPartial: boolean;
  isWaUncertain: boolean;
  isPostPayPartial: boolean;
  isUnknownReconcile: boolean;
}

function formatInvoiceLabel(item: BatchItemProgress | undefined): string {
  if (!item) return 'factura curentă';
  const num = item.invoiceNumber?.trim();
  const loc = item.locationName?.trim();
  if (num && loc) return `${num} (${loc})`;
  return num || loc || 'factura curentă';
}

export function describeBatchHaltSummary(progress: BatchRunProgress): BatchHaltSummary {
  const items = progress.items;
  const totalCount = items.length > 0 ? items.length : progress.totalCount;
  const confirmedPaidCount = items.filter(isBankConfirmedItem).length;
  const unknownItems = items.filter((i) => i.status === 'UNKNOWN_PENDING_RECONCILE');
  const unknownCount = unknownItems.length;
  const activeItem = items[progress.activeIndex] ?? items[0];

  const failedItem =
    unknownItems[0] ??
    items.find(
      (i) =>
        i.step === 'failed_pre_submit' ||
        i.step === 'needs_attention' ||
        i.status === 'REJECTED_PRE_SUBMIT' ||
        i.status === 'ABORTED' ||
        i.status === 'PARTIAL_FAILED_PDF' ||
        i.status === 'PARTIAL_FAILED_PORTAL' ||
        i.status === 'PARTIAL_FAILED_WHATSAPP' ||
        (i.step === 'stopped' && i.errorCode !== null)
    ) ??
    items.find((i) => i.step === 'stopped') ??
    activeItem;

  const isWhatsAppPartial = failedItem?.status === 'PARTIAL_FAILED_WHATSAPP';
  const isWaUncertain =
    isWhatsAppPartial &&
    Boolean(
      failedItem?.whatsappDeliveryUncertain ||
        failedItem?.errorCode === 'WHATSAPP_DELIVERY_UNCERTAIN'
    );
  const isPostPayPartial =
    failedItem !== undefined &&
    (failedItem.status === 'PARTIAL_FAILED_PDF' ||
      failedItem.status === 'PARTIAL_FAILED_PORTAL' ||
      failedItem.status === 'PARTIAL_FAILED_WHATSAPP');
  const isPreSubmitStop =
    failedItem !== undefined &&
    unknownCount === 0 &&
    !isBankConfirmedItem(failedItem) &&
    (failedItem.status === 'ABORTED' ||
      failedItem.status === 'REJECTED_PRE_SUBMIT' ||
      failedItem.step === 'failed_pre_submit' ||
      failedItem.step === 'stopped');

  const failedLabel = formatInvoiceLabel(failedItem);

  // 1. Uncertain reconcile takes highest precedence — NEVER green, NEVER claims paid/unpaid
  if (unknownCount > 0) {
    const unknownLabels = unknownItems.map((u) => formatInvoiceLabel(u)).join(', ');
    const unknownTargetRo =
      unknownCount === 1 ? `factura ${unknownLabels}` : `facturile ${unknownLabels}`;
    const earlierPrefix =
      confirmedPaidCount > 0 ? `${confirmedPaidCount} din ${totalCount} achitate anterior; ` : '';
    return {
      kind: 'uncertain_reconcile',
      calloutTone: 'amber',
      iconTone: 'amber',
      titleRo: 'Verificare necesară în BCR George',
      detailRo:
        unknownItems[0]?.messageRo ||
        progress.detailRo ||
        `Nu putem confirma automat starea transferului pentru ${unknownTargetRo}. Verifică în BCR George Mobile înainte de a reîncerca.`,
      calloutLeadRo: 'Protecție anti-dublă plată:',
      calloutBodyRo:
        confirmedPaidCount > 0
          ? `${earlierPrefix}pentru ${unknownTargetRo} nu putem confirma automat dacă transferul a fost executat sau nu. Verifică istoricul în BCR George Mobile — blocarea împotriva unei plăți duble rămâne activă (poți folosi «Verifică starea» din Istoric sau din banner).`
          : `Pentru ${unknownTargetRo} nu putem confirma automat dacă transferul a fost executat sau nu. Verifică istoricul în BCR George Mobile — blocarea împotriva unei plăți duble rămâne activă (poți folosi «Verifică starea» din Istoric sau din banner).`,
      confirmedPaidCount,
      unknownCount,
      totalCount,
      failedItem,
      isPreSubmitStop: false,
      isWhatsAppPartial: false,
      isWaUncertain: false,
      isPostPayPartial: false,
      isUnknownReconcile: true
    };
  }

  // 2. Post-pay partial — WhatsApp failed or uncertain
  if (isWhatsAppPartial) {
    const detailRo = isWaUncertain
      ? failedItem?.messageRo ||
        'Livrarea pe WhatsApp este incertă — verifică conversația înainte de a retrimite.'
      : 'WhatsApp nu s-a deschis.';
    const calloutBodyRo =
      items.length > 1
        ? `${confirmedPaidCount} din ${totalCount} achitate. Pentru factura ${failedLabel} a rămas doar trimiterea mesajului pe WhatsApp — poți deschide WhatsApp acum sau poți încheia fără mesaj către casier.`
        : 'Poți deschide WhatsApp acum pentru a trimite dovada sau poți încheia fără mesaj către casier.';
    return {
      kind: 'whatsapp_partial',
      calloutTone: isWaUncertain ? 'amber' : 'green',
      iconTone: 'amber',
      titleRo: 'Factura e plătită. Dovada e pe portal.',
      detailRo,
      calloutLeadRo: 'Nicio plată nouă nu va fi inițiată.',
      calloutBodyRo,
      confirmedPaidCount,
      unknownCount,
      totalCount,
      failedItem,
      isPreSubmitStop: false,
      isWhatsAppPartial: true,
      isWaUncertain,
      isPostPayPartial: true,
      isUnknownReconcile: false
    };
  }

  // 3. Post-pay partial — PDF or portal upload remaining
  if (isPostPayPartial) {
    const remainingStepRo =
      failedItem?.status === 'PARTIAL_FAILED_PDF'
        ? 'salvarea dovezii PDF și încărcarea pe portal'
        : 'încărcarea dovezii pe portalul e-utilitati';
    const calloutBodyRo =
      items.length > 1
        ? `${confirmedPaidCount} din ${totalCount} achitate. Pentru factura ${failedLabel} a rămas doar ${remainingStepRo} — poți relua din lista de facturi, fără a plăti de două ori.`
        : `Plata în bancă este înregistrată. A rămas doar ${remainingStepRo} — poți relua din lista de facturi, fără a plăti de două ori.`;
    return {
      kind: 'post_pay_partial',
      calloutTone: 'green',
      iconTone: 'amber',
      titleRo: 'Plata în bancă a reușit — lipsește finalizarea unui pas',
      detailRo:
        failedItem?.messageRo ||
        progress.detailRo ||
        'Plata în bancă a fost confirmată, însă ultimul pas nu s-a finalizat.',
      calloutLeadRo: 'Protecție activă:',
      calloutBodyRo,
      confirmedPaidCount,
      unknownCount,
      totalCount,
      failedItem,
      isPreSubmitStop: false,
      isWhatsAppPartial: false,
      isWaUncertain: false,
      isPostPayPartial: true,
      isUnknownReconcile: false
    };
  }

  // 4. Mixed pre-submit stop — earlier invoice(s) ALREADY paid; NEVER green, NEVER "Niciun ban..."
  if (isPreSubmitStop && confirmedPaidCount > 0) {
    const remainingUnstartedCount = items.filter(
      (i) =>
        i.invoiceRecordId !== failedItem?.invoiceRecordId &&
        !isBankConfirmedItem(i) &&
        (i.step === 'queued' || i.step === 'stopped')
    ).length;
    const calloutLeadRo = `Facturi achitate deja: ${confirmedPaidCount} din ${totalCount}.`;
    const stoppedScopeRo =
      remainingUnstartedCount > 0
        ? `Factura ${failedLabel} și ${
            remainingUnstartedCount === 1
              ? 'cealaltă factură rămasă neîncepută au fost oprite'
              : `celelalte ${remainingUnstartedCount} facturi rămase neîncepute au fost oprite`
          } înainte de trimiterea în bancă — acestea nu au fost debitate.`
        : `Factura ${failedLabel} a fost oprită înainte de trimiterea în bancă — aceasta nu a fost debitată. Poți închide și relua separat sau poți atașa dovada dacă ai achitat-o din telefon.`;
    return {
      kind: 'mixed_pre_submit_stop',
      calloutTone: 'amber',
      iconTone: 'amber',
      titleRo: `Lotul s-a oprit la factura ${failedLabel}`,
      detailRo:
        failedItem?.messageRo ||
        progress.detailRo ||
        'Operațiunea s-a oprit înainte de trimiterea acestei facturi către bancă.',
      calloutLeadRo,
      calloutBodyRo: stoppedScopeRo,
      confirmedPaidCount,
      unknownCount,
      totalCount,
      failedItem,
      isPreSubmitStop: true,
      isWhatsAppPartial: false,
      isWaUncertain: false,
      isPostPayPartial: false,
      isUnknownReconcile: false
    };
  }

  // 5. Pure pre-submit stop — zero confirmed paid AND zero uncertain across entire batch
  if (isPreSubmitStop && confirmedPaidCount === 0) {
    return {
      kind: 'pure_pre_submit_stop',
      calloutTone: 'green',
      iconTone: 'red',
      titleRo: 'Plata s-a oprit înainte de trimitere',
      detailRo:
        failedItem?.messageRo ||
        progress.detailRo ||
        'Operațiunea s-a oprit în siguranță. Încearcă din nou sau folosește atașarea manuală a dovezii.',
      calloutLeadRo: 'Niciun ban nu a fost transferat.',
      calloutBodyRo: `Factura ${failedLabel} a fost oprită înainte de trimiterea în bancă. Poți închide și încerca din nou sau poți atașa dovada dacă ai achitat deja din telefon.`,
      confirmedPaidCount,
      unknownCount,
      totalCount,
      failedItem,
      isPreSubmitStop: true,
      isWhatsAppPartial: false,
      isWaUncertain: false,
      isPostPayPartial: false,
      isUnknownReconcile: false
    };
  }

  // Conservative fallback for any unclassified halt — amber verification, never claims no transfer sent
  const earlierPrefix =
    confirmedPaidCount > 0 ? `${confirmedPaidCount} din ${totalCount} achitate anterior; ` : '';
  return {
    kind: 'uncertain_reconcile',
    calloutTone: 'amber',
    iconTone: 'amber',
    titleRo: 'Verificare necesară în BCR George',
    detailRo:
      failedItem?.messageRo ||
      progress.detailRo ||
      `Nu am putut confirma automat starea pentru factura ${failedLabel}.`,
    calloutLeadRo: 'Protecție anti-dublă plată:',
    calloutBodyRo:
      confirmedPaidCount > 0
        ? `${earlierPrefix}pentru factura ${failedLabel} nu putem confirma automat starea transferului. Verifică istoricul în BCR George Mobile înainte de a reîncerca.`
        : `Pentru factura ${failedLabel} nu putem confirma automat starea transferului. Verifică istoricul în BCR George Mobile — blocarea împotriva unei plăți duble rămâne activă.`,
    confirmedPaidCount,
    unknownCount,
    totalCount,
    failedItem,
    isPreSubmitStop: false,
    isWhatsAppPartial: false,
    isWaUncertain: false,
    isPostPayPartial: false,
    isUnknownReconcile: true
  };
}

function getTruthfulStagePills(
  item: BatchItemProgress
): Array<{ label: string; tone: 'green' | 'blue' | 'amber' | 'neutral' }> {
  const pills: Array<{ label: string; tone: 'green' | 'blue' | 'amber' | 'neutral' }> = [];
  const bankDone = isBankConfirmedItem(item);
  const portalDone =
    Boolean(item.portalUploaded) ||
    item.status === 'PORTAL_UPLOADED' ||
    item.status === 'PARTIAL_FAILED_WHATSAPP' ||
    item.status === 'CASHIER_NOTIFIED' ||
    item.status === 'COMPLETED';

  if (bankDone) {
    pills.push({ label: 'Plătită', tone: 'green' });
  }
  if (portalDone) {
    pills.push({ label: 'Pe portal', tone: 'green' });
  }

  if (item.step === 'done') {
    if (item.whatsappSkippedByUser) {
      pills.push({ label: 'Fără mesaj', tone: 'neutral' });
    } else if (item.status === 'COMPLETED' || item.status === 'CASHIER_NOTIFIED') {
      pills.push({ label: 'WhatsApp', tone: 'green' });
    }
  } else if (item.status === 'UNKNOWN_PENDING_RECONCILE') {
    pills.push({ label: 'Verifică în George', tone: 'amber' });
  } else if (item.status === 'PARTIAL_FAILED_WHATSAPP') {
    pills.push({
      label:
        item.whatsappDeliveryUncertain || item.errorCode === 'WHATSAPP_DELIVERY_UNCERTAIN'
          ? 'WhatsApp incert'
          : 'Verifică WhatsApp',
      tone: 'amber'
    });
  } else if (item.step === 'needs_attention') {
    pills.push({ label: 'Necesită verificare', tone: 'amber' });
  } else if (item.step === 'failed_pre_submit' || item.status === 'REJECTED_PRE_SUBMIT') {
    pills.push({ label: 'Neexecutată', tone: 'amber' });
  } else if (item.step === 'stopped') {
    pills.push({ label: 'Oprită', tone: 'neutral' });
  } else if (item.step === 'queued') {
    pills.push({ label: 'În așteptare', tone: 'neutral' });
  } else if (item.step === 'sending_whatsapp') {
    pills.push({ label: 'WhatsApp', tone: 'blue' });
  } else if (!bankDone) {
    pills.push({ label: 'În curs', tone: 'blue' });
  }

  return pills;
}

export const BatchStepper: React.FC<BatchStepperProps> = ({
  progress,
  onStopAfterCurrent,
  onClose,
  onSwitchToManualAttach,
  onCopyDiagnostics,
  onRetryWhatsApp,
  onFinishWithoutWhatsApp,
  waActionBusyId = null
}) => {
  const [diagCopied, setDiagCopied] = useState(false);

  const activeItem = progress.items[progress.activeIndex] ?? progress.items[0];
  const isHalted =
    progress.phase === 'halted' ||
    activeItem?.step === 'failed_pre_submit' ||
    activeItem?.step === 'needs_attention' ||
    activeItem?.step === 'stopped';

  const haltSummary = isHalted ? describeBatchHaltSummary(progress) : null;
  const failedItem = haltSummary?.failedItem ?? activeItem;
  const isPreSubmitStop = Boolean(haltSummary?.isPreSubmitStop);
  const isWhatsAppPartial = Boolean(haltSummary?.isWhatsAppPartial);

  const currentStepIdx = activeItem
    ? getStepIndex(activeItem.step, activeItem.status, activeItem.errorCode)
    : 0;
  const isWaitingPhone = !isHalted && activeItem?.step === 'awaiting_george_id';
  const showStopButton =
    !isHalted &&
    progress.totalCount > 1 &&
    progress.phase === 'bank_phase_a' &&
    progress.activeIndex < progress.totalCount - 1;

  const headerSubtitleRo = isHalted ? (haltSummary?.detailRo ?? progress.detailRo) : progress.detailRo;

  async function handleCopyDiag() {
    if (!onCopyDiagnostics) return;
    await onCopyDiagnostics();
    setDiagCopied(true);
    window.setTimeout(() => setDiagCopied(false), 2500);
  }

  const failedTransferBusy =
    Boolean(failedItem?.transferId) && waActionBusyId === failedItem?.transferId;

  return (
    <div className="col" style={{ gap: 16 }}>
      {/* Batch header */}
      <div className="card card-padded">
        <div className="row-between" style={{ flexWrap: 'wrap', gap: 10 }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            {progress.totalCount > 1 ? (
              <span
                className={`pill ${isHalted ? 'pill-amber' : 'pill-blue'} num`}
                style={{ marginBottom: 6 }}
              >
                Factura {Math.min(progress.activeIndex + 1, progress.totalCount)} din{' '}
                {progress.totalCount}
              </span>
            ) : null}
            <div style={{ fontSize: 17, fontWeight: 600 }}>{progress.headlineRo}</div>
            {!isHalted ? (
              <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginTop: 3 }}>
                {headerSubtitleRo}
              </div>
            ) : null}
          </div>

          {activeItem ? (
            <div style={{ textAlign: 'right', flexShrink: 0 }}>
              <div className="num" style={{ fontSize: 18, fontWeight: 700 }}>
                {formatRon(activeItem.amountBani)}
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                {activeItem.locationName}
              </div>
            </div>
          ) : null}
        </div>

        {showStopButton ? (
          <div
            style={{
              marginTop: 14,
              paddingTop: 12,
              borderTop: '1px solid var(--border-hairline)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10
            }}
          >
            <span style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
              {progress.stopAfterCurrentRequested
                ? 'Oprire programată: restul facturilor rămân neîncepute, iar dovezile deja plătite se finalizează.'
                : 'Poți opri lotul în siguranță după factura curentă.'}
            </span>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={progress.stopAfterCurrentRequested}
              onClick={onStopAfterCurrent}
            >
              <PauseCircle size={14} />
              {progress.stopAfterCurrentRequested
                ? 'Se oprește după plata curentă'
                : 'Oprește după plata curentă'}
            </button>
          </div>
        ) : null}
      </div>

      {/* Prominent Calm Error / Halted Recovery Card */}
      {isHalted && haltSummary ? (
        <div className="card card-padded col" style={{ gap: 14 }}>
          <div className="row" style={{ alignItems: 'flex-start', gap: 12 }}>
            <div
              style={{
                width: 38,
                height: 38,
                borderRadius: 10,
                background:
                  haltSummary.iconTone === 'amber' ? 'var(--amber-soft)' : 'var(--red-soft)',
                color: haltSummary.iconTone === 'amber' ? 'var(--amber)' : 'var(--red)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                flexShrink: 0
              }}
            >
              <AlertTriangle size={20} strokeWidth={1.75} />
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 15.5, fontWeight: 600 }}>{haltSummary.titleRo}</div>
              <div
                style={{
                  fontSize: 13.5,
                  color: 'var(--text-primary)',
                  marginTop: 4,
                  lineHeight: 1.5
                }}
              >
                {haltSummary.detailRo}
              </div>
            </div>
          </div>

          <div
            className={`callout ${
              haltSummary.calloutTone === 'amber' ? 'callout-amber' : 'callout-green'
            }`}
            style={{ padding: '10px 13px' }}
          >
            {haltSummary.calloutTone === 'amber' ? (
              <AlertTriangle
                size={16}
                color="var(--amber)"
                style={{ marginTop: 2, flexShrink: 0 }}
              />
            ) : (
              <ShieldCheck
                size={16}
                color="var(--green)"
                style={{ marginTop: 2, flexShrink: 0 }}
              />
            )}
            <div className="callout-text" style={{ color: 'var(--text-primary)' }}>
              <strong>{haltSummary.calloutLeadRo}</strong> {haltSummary.calloutBodyRo}
            </div>
          </div>

          {onCopyDiagnostics ? (
            <details className="tech-disclosure">
              <summary>
                <span>Detalii tehnice (pentru asistență)</span>
                <ChevronDown size={14} />
              </summary>
              <div className="tech-disclosure-body col" style={{ gap: 8 }}>
                {failedItem?.errorCode ? (
                  <div className="mono selectable">Cod intern: {failedItem.errorCode}</div>
                ) : null}
                <div>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => void handleCopyDiag()}
                  >
                    {diagCopied ? <Check size={13} color="var(--green)" /> : <Copy size={13} />}
                    {diagCopied
                      ? 'Raport copiat în clipboard'
                      : 'Copiază raport diagnostic (fără date bancare)'}
                  </button>
                </div>
              </div>
            </details>
          ) : null}

          <div className="row-between" style={{ paddingTop: 2, flexWrap: 'wrap', gap: 10 }}>
            <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
              {isWhatsAppPartial && failedItem?.transferId && onRetryWhatsApp ? (
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={failedTransferBusy}
                  onClick={() => onRetryWhatsApp(failedItem.transferId)}
                >
                  <ExternalLink size={14} />
                  {failedTransferBusy ? 'Se deschide…' : 'Deschide WhatsApp'}
                </button>
              ) : null}

              {isWhatsAppPartial && failedItem?.transferId && onFinishWithoutWhatsApp ? (
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={failedTransferBusy}
                  onClick={() => onFinishWithoutWhatsApp(failedItem.transferId)}
                >
                  <CheckCircle2 size={14} />
                  Încheie fără mesaj
                </button>
              ) : null}

              {isPreSubmitStop && onSwitchToManualAttach && failedItem ? (
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => onSwitchToManualAttach(failedItem.invoiceRecordId)}
                >
                  <FileUp size={14} />
                  Am plătit deja — atașează dovada
                </button>
              ) : null}
            </div>

            {onClose ? (
              <button
                type="button"
                className={
                  isWhatsAppPartial && onRetryWhatsApp ? 'btn btn-ghost' : 'btn btn-primary'
                }
                disabled={failedTransferBusy}
                onClick={onClose}
              >
                Închide
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* Calm phone biometric prompt */}
      {isWaitingPhone ? (
        <div className="callout callout-blue">
          <div style={{ color: 'var(--accent)', marginTop: 2 }}>
            <Smartphone size={20} strokeWidth={1.7} />
          </div>
          <div className="callout-body">
            <div className="callout-title">Aprobare necesară în George ID pe telefon</div>
            <div className="callout-text">
              Deschide notificarea <strong>George ID</strong>, verifică suma{' '}
              {activeItem ? <strong className="num">{formatRon(activeItem.amountBani)}</strong> : ''}{' '}
              și IBAN-ul Conferinței Muntenia, apoi confirmă cu amprenta / Face ID. Nu închide
              fereastra George deschisă.
            </div>
          </div>
        </div>
      ) : null}

      {/* 4 Calm Steps */}
      <div className="stepper-list">
        {FOUR_STEPS.map((step, idx) => {
          const isDone = currentStepIdx > idx || activeItem?.step === 'done';
          const isErr = isHalted && currentStepIdx === idx;
          const isActive = !isHalted && activeItem?.step !== 'done' && currentStepIdx === idx;

          const cls = isDone ? 'done' : isErr ? 'error' : isActive ? 'active' : '';

          return (
            <div key={step.key} className={`step-row ${cls}`}>
              <div className="step-circle">
                {isDone ? (
                  <Check size={15} strokeWidth={2.2} />
                ) : isErr ? (
                  <AlertTriangle size={14} strokeWidth={2} />
                ) : isActive ? (
                  <Loader2 size={15} className="spin" />
                ) : (
                  step.number
                )}
              </div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontWeight: 600, fontSize: 13.5 }}>{step.title}</div>
                <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', marginTop: 1 }}>
                  {(isActive || isErr) && activeItem?.messageRo
                    ? activeItem.messageRo
                    : step.subtitle}
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {/* Multi-invoice live truthful status list */}
      {progress.items.length > 1 ? (
        <div className="card" style={{ overflow: 'hidden' }}>
          <div className="card-header" style={{ padding: '11px 16px' }}>
            <span style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--text-secondary)' }}>
              Progres lot ({progress.items.filter((i) => i.step === 'done').length} /{' '}
              {progress.items.length} finalizate)
            </span>
          </div>
          {progress.items.map((item) => {
            const pills = getTruthfulStagePills(item);
            const itemWaPartial = item.status === 'PARTIAL_FAILED_WHATSAPP';
            const itemBusy = Boolean(item.transferId) && waActionBusyId === item.transferId;

            return (
              <div
                key={item.invoiceRecordId}
                className="settings-row"
                style={{ padding: '10px 16px', flexWrap: 'wrap', gap: 10 }}
              >
                <div style={{ minWidth: 0, flex: '1 1 200px' }}>
                  <div style={{ fontSize: 13, fontWeight: 500 }}>
                    {item.locationName} · <span className="num">{item.invoiceNumber}</span>
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                    {item.messageRo}
                  </div>
                </div>

                <div
                  className="row"
                  style={{ gap: 8, flexWrap: 'wrap', justifyContent: 'flex-end' }}
                >
                  <span
                    className="num"
                    style={{ fontWeight: 600, fontSize: 13, minWidth: 84, textAlign: 'right' }}
                  >
                    {formatRon(item.amountBani)}
                  </span>

                  <div className="row" style={{ gap: 4, flexWrap: 'wrap' }}>
                    {pills.map((p, idx) => (
                      <span key={idx} className={`pill pill-${p.tone}`}>
                        {p.label}
                      </span>
                    ))}
                  </div>

                  {itemWaPartial && item.transferId && (onRetryWhatsApp || onFinishWithoutWhatsApp) ? (
                    <div className="row" style={{ gap: 6 }}>
                      {onRetryWhatsApp ? (
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={itemBusy}
                          onClick={() => onRetryWhatsApp(item.transferId)}
                        >
                          Deschide WhatsApp
                        </button>
                      ) : null}
                      {onFinishWithoutWhatsApp ? (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          disabled={itemBusy}
                          onClick={() => onFinishWithoutWhatsApp(item.transferId)}
                        >
                          Încheie fără mesaj
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
};
