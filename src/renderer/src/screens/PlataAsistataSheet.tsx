import React, { useEffect, useState } from 'react';
import { CheckCircle2, FileText, X } from 'lucide-react';
import { formatRon } from '@shared/money';
import type {
  AppSettings,
  BatchRunProgress,
  ChurchLocation,
  InvoiceRecord,
  ManualAttachCommitResult,
  ManualPdfInspection,
  PaymentTransfer,
  PreparedPaymentPreview,
  ReconciliationItem,
  SourceAccountInfo,
  WhatsAppMessageKind
} from '@shared/types';
import { BatchStepper } from '@renderer/src/components/BatchStepper';
import { ErrorRecoveryCard } from '@renderer/src/components/ErrorRecoveryCard';
import { ManualPdfPreview } from '@renderer/src/components/ManualPdfPreview';
import { SafetyCard } from '@renderer/src/components/SafetyCard';
import { WhatsAppSafeSheet } from '@renderer/src/components/WhatsAppSafeSheet';

export type AssistedSheetMode =
  | { kind: 'george_safety'; previews: PreparedPaymentPreview[] }
  | { kind: 'george_running'; progress: BatchRunProgress }
  | { kind: 'manual_attach'; invoice: InvoiceRecord }
  | {
      kind: 'whatsapp_safe';
      transferId: string;
      locationName: string;
      cashierName: string;
      cashierPhone: string;
      messageText: string;
      waMeUrl: string | null;
      pdfPath: string | null;
      whatsappReady?: boolean;
      isPersonal?: boolean;
      isPortalExisting?: boolean;
      isResendOnly?: boolean;
    }
  | {
      kind: 'resume_partial';
      item: ReconciliationItem;
    }
  | {
      kind: 'completed';
      headlineRo: string;
      detailRo: string;
      pdfPath: string | null;
      amountBani?: string;
      transferIdForSkipWhatsApp?: string | null;
    }
  | {
      kind: 'error';
      titleRo: string;
      messageRo: string;
      technical: string;
      isPostPayment: boolean;
      paymentOutcome?: 'none' | 'confirmed' | 'uncertain' | 'unknown_state';
      retryAction?: () => void;
      retryLabel?: string;
    };

interface PlataAsistataSheetProps {
  mode: AssistedSheetMode;
  settings: AppSettings;
  locations: ChurchLocation[];
  sourceAccounts: SourceAccountInfo[];
  selectedSourceIban: string;
  onSelectSourceIban: (iban: string, label?: string) => void;
  onDiscoverSourceAccounts: () => Promise<void>;
  discoveringAccounts: boolean;
  startingBatch: boolean;
  isDemoMode: boolean;
  // Manual PDF state
  manualInspection: ManualPdfInspection | null;
  inspectingManual: boolean;
  committingManual: boolean;
  onPickAndInspectManual: (invoice: InvoiceRecord) => Promise<void>;
  onDemoPickManualVariant: (invoice: InvoiceRecord, variant: 'valid' | 'raster' | 'contradiction') => void;
  onCommitManual: (
    invoice: InvoiceRecord,
    opts: {
      visualConfirmed: boolean;
      contradictionOverrideConfirmed: boolean;
      skipPortalUploadIfAlreadyDone: boolean;
      skipWhatsApp: boolean;
    }
  ) => Promise<ManualAttachCommitResult | void>;
  onPortalAlreadyPaidCashierOnly: (invoice: InvoiceRecord) => Promise<void>;
  // Batch actions
  onConfirmStartBatch: (
    previews: PreparedPaymentPreview[],
    confirmedWarnings: boolean,
    skipWhatsAppInvoiceIds: string[],
    whatsappTemplateByInvoiceId?: Record<string, WhatsAppMessageKind>
  ) => Promise<void>;
  onStopAfterCurrent: () => Promise<void>;
  onSwitchToManualAttach: (invoiceRecordId: string) => void;
  onSwitchToAdvanceAllocate?: (invoiceRecordId: string) => void;
  // Resume & WhatsApp actions
  onExecuteResumePartial: (item: ReconciliationItem) => Promise<PaymentTransfer | void>;
  onRetryWhatsApp?: (transferId: string) => void;
  onFinishWithoutWhatsApp?: (transferId: string) => void;
  waActionBusyId?: string | null;
  onOpenWhatsAppUrl: (url: string) => Promise<void>;
  onRevealPdf: (pdfPath: string) => Promise<void>;
  onOpenPdf: (pdfPath: string) => Promise<void>;
  onConfirmWhatsAppSent: (transferId: string) => Promise<void>;
  onMarkCompletedWithoutWhatsApp?: (transferId: string) => Promise<void>;
  onFinishWithoutMessage?: (transferId: string) => Promise<void>;
  onGoToSettings?: () => void;
  onRecoverOrAttachPdf?: (transferId: string) => void;
  onCopyDiagnostics: () => Promise<void>;
  onClose: () => void;
}

export const PlataAsistataSheet: React.FC<PlataAsistataSheetProps> = ({
  mode,
  settings,
  locations,
  sourceAccounts,
  selectedSourceIban,
  onSelectSourceIban,
  onDiscoverSourceAccounts,
  discoveringAccounts,
  startingBatch,
  isDemoMode,
  manualInspection,
  inspectingManual,
  committingManual,
  onPickAndInspectManual,
  onDemoPickManualVariant,
  onCommitManual,
  onPortalAlreadyPaidCashierOnly,
  onConfirmStartBatch,
  onStopAfterCurrent,
  onSwitchToManualAttach,
  onSwitchToAdvanceAllocate,
  onExecuteResumePartial,
  // Resume & WhatsApp actions
  onRetryWhatsApp,
  onFinishWithoutWhatsApp,
  waActionBusyId,
  onOpenWhatsAppUrl,
  onRevealPdf,
  onOpenPdf,
  onConfirmWhatsAppSent,
  onMarkCompletedWithoutWhatsApp,
  onFinishWithoutMessage,
  onGoToSettings,
  onRecoverOrAttachPdf,
  onCopyDiagnostics,
  onClose
}) => {
  const [waBusy, setWaBusy] = useState(false);
  const [waError, setWaError] = useState<string | null>(null);
  const [resumeBusy, setResumeBusy] = useState(false);
  const [resumeError, setResumeError] = useState<string | null>(null);
  const [skippingWa, setSkippingWa] = useState(false);

  useEffect(() => {
    setWaError(null);
    setResumeError(null);
  }, [mode]);

  const activeRunningItem =
    mode.kind === 'george_running'
      ? mode.progress.items[mode.progress.activeIndex] ?? mode.progress.items[0]
      : undefined;
  const isGeorgeHalted =
    mode.kind === 'george_running' &&
    (mode.progress.phase === 'halted' ||
      activeRunningItem?.step === 'failed_pre_submit' ||
      activeRunningItem?.step === 'needs_attention' ||
      activeRunningItem?.step === 'stopped');

  const isRunning =
    mode.kind === 'george_running' &&
    !isGeorgeHalted &&
    (mode.progress.phase === 'preflight' ||
      mode.progress.phase === 'bank_phase_a' ||
      mode.progress.phase === 'post_phase_b');

  const headerTitle =
    mode.kind === 'george_safety'
      ? 'Verificare înainte de plată'
      : mode.kind === 'george_running'
        ? isGeorgeHalted
          ? 'Plată oprită în siguranță'
          : 'Plată asistată în desfășurare'
        : mode.kind === 'manual_attach'
          ? 'Atașează dovada de plată'
          : mode.kind === 'whatsapp_safe'
            ? 'Trimitere dovadă pe WhatsApp'
            : mode.kind === 'resume_partial'
              ? 'Reluare pas rămas'
              : mode.kind === 'completed'
                ? 'Plată finalizată'
                : 'Atenție necesară';

  const headerSubtitle =
    mode.kind === 'george_safety'
      ? 'Verifică beneficiarul, suma exactă și referința înainte de deschiderea BCR George.'
      : mode.kind === 'george_running'
        ? isGeorgeHalted
          ? 'Vezi explicația exactă de mai jos și alege pasul următor.'
          : 'Urmărește pașii de mai jos și aprobă pe telefon când apare solicitarea George ID.'
        : mode.kind === 'manual_attach'
          ? 'Pentru facturi achitate deja din George Mobile sau altă metodă.'
          : mode.kind === 'whatsapp_safe'
            ? mode.isResendOnly
              ? 'Retrimitere dovadă · fără modificarea stării plății'
              : 'Mod Sigur · 0% risc de blocare a contului WhatsApp'
            : mode.kind === 'resume_partial'
              ? 'Plata în bancă este deja înregistrată — reluăm doar pasul neterminat.'
              : '';

  return (
    <div
      className="sheet-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="assisted-sheet-title"
    >
      <div className="sheet sheet-lg">
        <div className="sheet-header">
          <div>
            <h2 id="assisted-sheet-title" className="sheet-title">
              {headerTitle}
            </h2>
            {headerSubtitle ? <p className="sheet-subtitle">{headerSubtitle}</p> : null}
          </div>
          {!isRunning ? (
            <button type="button" className="icon-btn" onClick={onClose} aria-label="Închide">
              <X size={18} />
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={onClose}
              title="Minimizează — plata continuă în fundal și o poți redeschide din meniul stânga"
            >
              Minimizează
            </button>
          )}
        </div>

        <div className={`sheet-body${mode.kind === 'george_safety' ? ' sheet-body-pinned' : ''}`}>
          {mode.kind === 'george_safety' ? (
            <SafetyCard
              previews={mode.previews}
              allowedConferenceIbans={settings.allowedConferenceIbans}
              sourceAccounts={sourceAccounts}
              selectedSourceIban={selectedSourceIban}
              onSelectSourceIban={onSelectSourceIban}
              georgeReady={settings.manifestGeorgeReady}
              whatsappMode={settings.whatsappMode}
              onConfirmStart={(
                confirmedWarnings,
                skipWhatsAppInvoiceIds,
                whatsappTemplateByInvoiceId
              ) =>
                void onConfirmStartBatch(
                  mode.previews,
                  confirmedWarnings,
                  skipWhatsAppInvoiceIds,
                  whatsappTemplateByInvoiceId
                )
              }
              onSwitchToManualAttach={onSwitchToManualAttach}
              onSwitchToAdvanceAllocate={onSwitchToAdvanceAllocate}
              onCancel={onClose}
              starting={startingBatch}
            />
          ) : null}

          {mode.kind === 'george_running' ? (
            <BatchStepper
              progress={mode.progress}
              onStopAfterCurrent={() => void onStopAfterCurrent()}
              onClose={onClose}
              onSwitchToManualAttach={onSwitchToManualAttach}
              onRetryWhatsApp={onRetryWhatsApp}
              onFinishWithoutWhatsApp={onFinishWithoutWhatsApp}
              waActionBusyId={waActionBusyId}
              onCopyDiagnostics={onCopyDiagnostics}
            />
          ) : null}

          {mode.kind === 'manual_attach' ? (
            <ManualPdfPreview
              invoice={mode.invoice}
              location={locations.find(
                (l) =>
                  l.portalAccountId === mode.invoice.portalAccountId &&
                  l.consumptionId === mode.invoice.consumptionId
              )}
              inspection={manualInspection}
              inspecting={inspectingManual}
              committing={committingManual}
              isDemoMode={isDemoMode}
              onPickFile={() => onPickAndInspectManual(mode.invoice)}
              onDemoPickVariant={(variant) => onDemoPickManualVariant(mode.invoice, variant)}
              onCommit={async (opts) => {
                await onCommitManual(mode.invoice, opts);
              }}
              onPortalAlreadyPaidCashierOnly={() =>
                onPortalAlreadyPaidCashierOnly(mode.invoice)
              }
              onCancel={onClose}
            />
          ) : null}

          {mode.kind === 'whatsapp_safe' ? (
            <div className="col" style={{ gap: 12 }}>
              {waError ? (
                <ErrorRecoveryCard
                  titleRo="Confirmarea trimiterii nu a reușit"
                  messageRo={waError}
                  isPostPayment
                  onCopyDiagnostics={onCopyDiagnostics}
                />
              ) : null}
              <WhatsAppSafeSheet
                cashierName={mode.cashierName}
                cashierPhone={mode.cashierPhone}
                messageText={mode.messageText}
                waMeUrl={mode.waMeUrl}
                pdfPath={mode.pdfPath}
                busy={waBusy}
                whatsappReady={mode.whatsappReady}
                isPersonal={mode.isPersonal}
                isPortalExisting={mode.isPortalExisting}
                isResendOnly={mode.isResendOnly}
                onGoToSettings={onGoToSettings}
                onRecoverOrAttachPdf={
                  onRecoverOrAttachPdf
                    ? () => onRecoverOrAttachPdf(mode.transferId)
                    : undefined
                }
                onOpenWhatsApp={async () => {
                  if (mode.waMeUrl) await onOpenWhatsAppUrl(mode.waMeUrl);
                }}
                onRevealPdf={async () => {
                  if (mode.pdfPath) await onRevealPdf(mode.pdfPath);
                }}
                onConfirmSent={async () => {
                  setWaBusy(true);
                  setWaError(null);
                  try {
                    await onConfirmWhatsAppSent(mode.transferId);
                  } catch (err) {
                    setWaError(
                      err instanceof Error
                        ? err.message
                        : 'Confirmarea trimiterii nu a reușit. Încercați din nou.'
                    );
                  } finally {
                    setWaBusy(false);
                  }
                }}
                onDefer={() => {
                  setWaError(null);
                  onClose();
                }}
                onFinishWithoutMessage={
                  onFinishWithoutMessage
                    ? async () => {
                        setWaBusy(true);
                        setWaError(null);
                        try {
                          await onFinishWithoutMessage(mode.transferId);
                        } catch (err) {
                          setWaError(
                            err instanceof Error
                              ? err.message
                              : 'Finalizarea fără mesaj nu a reușit. Încercați din nou.'
                          );
                        } finally {
                          setWaBusy(false);
                        }
                      }
                    : undefined
                }
              />
            </div>
          ) : null}

          {mode.kind === 'resume_partial' ? (
            <ErrorRecoveryCard
              titleRo={
                mode.item.status === 'PARTIAL_FAILED_PDF'
                  ? 'Plata a reușit — lipsește salvarea dovezii PDF'
                  : mode.item.status === 'PARTIAL_FAILED_PORTAL'
                    ? 'Plata și dovada PDF au reușit — lipsește încărcarea pe portal'
                    : 'Plata și încărcarea pe portal au reușit — lipsește trimiterea pe WhatsApp'
              }
              messageRo={`${mode.item.locationName} · Factura ${mode.item.invoiceNumber} (${formatRon(
                mode.item.amountBani
              )}). ${resumeError ?? mode.item.lastErrorMessageRo ?? ''}`}
              isPostPayment
              technicalDetails={resumeError}
              primaryLabel={
                mode.item.status === 'PARTIAL_FAILED_PDF'
                  ? 'Salvează dovada PDF din George'
                  : mode.item.status === 'PARTIAL_FAILED_PORTAL'
                    ? 'Încarcă dovada pe e-utilitati'
                    : 'Trimite dovada către casier'
              }
              primaryBusy={resumeBusy}
              onPrimaryAction={async () => {
                setResumeBusy(true);
                setResumeError(null);
                try {
                  await onExecuteResumePartial(mode.item);
                } catch (err) {
                  setResumeError(
                    err instanceof Error
                      ? err.message
                      : 'Reluarea pasului a eșuat. Încercați din nou.'
                  );
                } finally {
                  setResumeBusy(false);
                }
              }}
              secondaryLabel="Înapoi"
              secondaryBusy={resumeBusy}
              onSecondaryAction={() => {
                setResumeError(null);
                onClose();
              }}
              onCopyDiagnostics={onCopyDiagnostics}
            />
          ) : null}

          {mode.kind === 'completed' ? (
            <div className="empty-state" style={{ padding: '28px 16px' }}>
              <div
                style={{
                  width: 58,
                  height: 58,
                  borderRadius: 16,
                  background: 'var(--green-soft)',
                  color: 'var(--green)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center'
                }}
              >
                <CheckCircle2 size={30} strokeWidth={1.75} />
              </div>
              <h3 style={{ margin: '6px 0 0', fontSize: 21, fontWeight: 700 }}>
                {mode.headlineRo}
              </h3>
              <p className="empty-desc">{mode.detailRo}</p>
              {mode.amountBani ? (
                <div className="num" style={{ fontSize: 18, fontWeight: 700, marginTop: 4 }}>
                  {formatRon(mode.amountBani)}
                </div>
              ) : null}

              <div className="row" style={{ marginTop: 14, gap: 10, flexWrap: 'wrap', justifyContent: 'center' }}>
                {mode.pdfPath ? (
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => void onOpenPdf(mode.pdfPath!)}
                  >
                    <FileText size={15} />
                    Deschide dovada PDF
                  </button>
                ) : null}
                {mode.transferIdForSkipWhatsApp && onMarkCompletedWithoutWhatsApp ? (
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={skippingWa}
                    onClick={async () => {
                      setSkippingWa(true);
                      try {
                        await onMarkCompletedWithoutWhatsApp(mode.transferIdForSkipWhatsApp!);
                        onClose();
                      } finally {
                        setSkippingWa(false);
                      }
                    }}
                  >
                    <CheckCircle2 size={15} />
                    {skippingWa ? 'Se salvează…' : 'Marchează finalizată fără WhatsApp'}
                  </button>
                ) : null}
                <button type="button" className="btn btn-primary" onClick={onClose}>
                  Înapoi la facturi
                </button>
              </div>
            </div>
          ) : null}

          {mode.kind === 'error' ? (
            <ErrorRecoveryCard
              titleRo={mode.titleRo}
              messageRo={mode.messageRo}
              isPostPayment={mode.isPostPayment}
              paymentOutcome={mode.paymentOutcome}
              technicalDetails={mode.technical}
              primaryLabel={mode.retryLabel}
              onPrimaryAction={mode.retryAction}
              secondaryLabel="Închide"
              onSecondaryAction={onClose}
              onCopyDiagnostics={onCopyDiagnostics}
            />
          ) : null}
        </div>
      </div>
    </div>
  );
};
