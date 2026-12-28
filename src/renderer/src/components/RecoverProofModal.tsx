import React, { useState } from 'react';
import {
  CheckCircle2,
  Eye,
  FileText,
  FileUp,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  X
} from 'lucide-react';
import { formatRon } from '@shared/money';
import type { InvoiceRecord, ManualPdfInspection, PaymentTransfer } from '@shared/types';
import { formatFileSize, splitFriendlyError } from '@renderer/src/utils/formatters';

interface RecoverProofModalProps {
  transfer: PaymentTransfer;
  invoice: InvoiceRecord | null;
  isDemoMode: boolean;
  onPickProofFile: () => Promise<string | null>;
  onInspectManualPdf: (invoiceRecordId: string, filePath: string) => Promise<ManualPdfInspection>;
  onRecoverMissingPdf: (input: {
    transferId: string;
    filePath: string;
    visualConfirmed: boolean;
  }) => Promise<PaymentTransfer>;
  onClose: () => void;
}

export const RecoverProofModal: React.FC<RecoverProofModalProps> = ({
  transfer,
  invoice,
  isDemoMode,
  onPickProofFile,
  onInspectManualPdf,
  onRecoverMissingPdf,
  onClose
}) => {
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null);
  const [inspection, setInspection] = useState<ManualPdfInspection | null>(null);
  const [inspecting, setInspecting] = useState(false);
  const [visualConfirmed, setVisualConfirmed] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorRo, setErrorRo] = useState<string | null>(null);
  const [recoveredTransfer, setRecoveredTransfer] = useState<PaymentTransfer | null>(null);

  const hasContradictions = (inspection?.contradictions.length ?? 0) > 0;
  const exceeds4Mb =
    inspection !== null && !inspection.wasDownscaled && inspection.sizeBytes > 4_194_304;
  const needsManualConfirm =
    selectedFilePath !== null &&
    (inspection === null || inspection.requiresVisualConfirmation || !inspection.hasTextLayer);

  const canSubmit =
    selectedFilePath !== null &&
    !inspecting &&
    !submitting &&
    !hasContradictions &&
    !exceeds4Mb &&
    (!needsManualConfirm || visualConfirmed);

  const fileName = selectedFilePath?.split(/[\\/]/).pop() ?? '';

  async function handlePickFile() {
    setErrorRo(null);
    setVisualConfirmed(false);
    try {
      if (isDemoMode) {
        const demoPath = `/Users/demo/Downloads/Dovada_George_${transfer.invoiceNumber}.pdf`;
        setSelectedFilePath(demoPath);
        if (invoice) {
          const res = await onInspectManualPdf(invoice.id, demoPath);
          setInspection(res);
        } else {
          setInspection(null);
        }
        return;
      }

      const picked = await onPickProofFile();
      if (!picked) return;
      setSelectedFilePath(picked);
      setInspection(null);

      if (invoice) {
        setInspecting(true);
        try {
          const res = await onInspectManualPdf(invoice.id, picked);
          setInspection(res);
        } finally {
          setInspecting(false);
        }
      }
    } catch (err) {
      setErrorRo(
        splitFriendlyError(
          err,
          'Nu am putut verifica fișierul ales. Alege un fișier PDF valid.'
        ).messageRo
      );
    }
  }

  async function handleSubmit() {
    if (!canSubmit || !selectedFilePath) return;
    setSubmitting(true);
    setErrorRo(null);
    try {
      const updated = await onRecoverMissingPdf({
        transferId: transfer.id,
        filePath: inspection?.downscaledPath ?? selectedFilePath,
        visualConfirmed
      });
      setRecoveredTransfer(updated);
    } catch (err) {
      setErrorRo(
        splitFriendlyError(
          err,
          'Nu am putut recupera dovada PDF acum. Nicio plată bancară nouă nu a fost inițiată.'
        ).messageRo
      );
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div
      className="sheet-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="recover-proof-title"
    >
      <div className="sheet">
        <div className="sheet-header">
          <div>
            <h2 id="recover-proof-title" className="sheet-title">
              Recuperează dovada PDF
            </h2>
            <p className="sheet-subtitle">
              {transfer.locationName} · Factura{' '}
              <span className="num">{transfer.invoiceNumber}</span> (
              <span className="num">{formatRon(transfer.amountBani)}</span>)
            </p>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Închide">
            <X size={18} />
          </button>
        </div>

        <div className="sheet-body">
          {recoveredTransfer ? (
            <div className="empty-state" style={{ padding: '24px 12px' }}>
              <div
                style={{
                  width: 54,
                  height: 54,
                  borderRadius: 15,
                  background: 'var(--green-soft)',
                  color: 'var(--green)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center'
                }}
              >
                <CheckCircle2 size={28} strokeWidth={1.75} />
              </div>
              <h3 className="empty-title" style={{ marginTop: 6 }}>
                Dovada PDF a fost recuperată cu succes
              </h3>
              <p className="empty-desc">
                {recoveredTransfer.status === 'PORTAL_UPLOADED' ||
                recoveredTransfer.status === 'COMPLETED'
                  ? 'Fișierul a fost arhivat local și verificat pe portal fără a iniția nicio plată bancară nouă.'
                  : 'Fișierul a fost salvat în arhiva locală fără a iniția nicio plată bancară nouă.'}
              </p>
            </div>
          ) : (
            <>
              <div className="callout callout-green">
                <ShieldCheck size={19} color="var(--green)" style={{ marginTop: 2, flexShrink: 0 }} />
                <div className="callout-body">
                  <div className="callout-title">Nu se inițiază nicio plată bancară nouă</div>
                  <div className="callout-text">
                    Plata este deja înregistrată în bancă
                    {transfer.bankOrderId ? (
                      <>
                        {' '}
                        (ordin <span className="mono">{transfer.bankOrderId}</span>)
                      </>
                    ) : null}
                    . Aici atașezi doar copia PDF lipsă din calculator, iar aplicația o arhivează
                    și reia încărcarea pe portal dacă este necesar.
                  </div>
                </div>
              </div>

              {/* File picker card */}
              <div
                className="card card-padded"
                style={{
                  borderStyle: 'dashed',
                  borderColor: selectedFilePath ? 'var(--accent-border)' : 'var(--border-strong)',
                  textAlign: 'center'
                }}
              >
                <div className="col" style={{ alignItems: 'center', gap: 10 }}>
                  <div className="empty-icon">
                    <FileUp size={22} strokeWidth={1.6} />
                  </div>
                  <div>
                    <div style={{ fontWeight: 600, fontSize: 14.5 }}>
                      {selectedFilePath
                        ? `Fișier selectat: ${fileName}`
                        : 'Selectează dovada PDF de plată pentru această factură'}
                    </div>
                    <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', marginTop: 3 }}>
                      Limită portal: 4 MB. Fișierul este copiat imediat în arhiva ta locală de
                      dovezi.
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={inspecting || submitting}
                    onClick={() => void handlePickFile()}
                  >
                    {isDemoMode ? <Sparkles size={14} /> : <FileText size={14} />}
                    {inspecting
                      ? 'Se verifică fișierul…'
                      : selectedFilePath
                        ? 'Alege alt fișier'
                        : isDemoMode
                          ? 'Demo: Selectează dovada PDF'
                          : 'Alege dovada PDF din calculator'}
                  </button>
                </div>
              </div>

              {inspection ? (
                <div className="col" style={{ gap: 10 }}>
                  <div className="row-between" style={{ padding: '0 4px', fontSize: 12.5 }}>
                    <span style={{ color: 'var(--text-secondary)' }}>
                      Dimensiune: <strong className="num">{formatFileSize(inspection.sizeBytes)}</strong>
                    </span>
                    {inspection.hasTextLayer && !hasContradictions && !exceeds4Mb ? (
                      <span className="pill pill-green">
                        <CheckCircle2 size={12} /> Date confirmate în dovadă
                      </span>
                    ) : null}
                  </div>

                  {exceeds4Mb ? (
                    <div className="callout callout-red">
                      <ShieldAlert size={18} color="var(--red)" style={{ marginTop: 2, flexShrink: 0 }} />
                      <div className="callout-body">
                        <div className="callout-title">Fișierul depășește limita de 4 MB</div>
                        <div className="callout-text">
                          Alege o dovadă PDF mai mică de 4 MB descărcată din BCR George.
                        </div>
                      </div>
                    </div>
                  ) : null}

                  {hasContradictions ? (
                    <div className="callout callout-red">
                      <ShieldAlert size={19} color="var(--red)" style={{ marginTop: 2, flexShrink: 0 }} />
                      <div className="callout-body">
                        <div className="callout-title">
                          Fișierul ales nu corespunde acestei facturi
                        </div>
                        <ul style={{ margin: '6px 0 0', paddingLeft: 18, fontSize: 12.5 }}>
                          {inspection.contradictions.map((c, idx) => (
                            <li key={idx}>{c}</li>
                          ))}
                        </ul>
                      </div>
                    </div>
                  ) : null}

                  {!inspection.hasTextLayer && inspection.previewDataUrl ? (
                    <div className="pdf-preview-box">
                      <img
                        src={inspection.previewDataUrl}
                        alt="Previzualizare prima pagină dovadă"
                        className="pdf-preview-img"
                      />
                      <span style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                        Previzualizare pagina 1 · {fileName}
                      </span>
                    </div>
                  ) : null}
                </div>
              ) : null}

              {needsManualConfirm && !hasContradictions && !exceeds4Mb ? (
                <label
                  className="row card"
                  style={{
                    padding: '11px 14px',
                    alignItems: 'flex-start',
                    cursor: 'pointer',
                    gap: 9
                  }}
                >
                  <input
                    type="checkbox"
                    className="checkbox"
                    checked={visualConfirmed}
                    onChange={(e) => setVisualConfirmed(e.target.checked)}
                    style={{ marginTop: 2 }}
                  />
                  <span style={{ fontSize: 13 }}>
                    <Eye size={13} style={{ verticalAlign: 'middle', marginRight: 5 }} />
                    Confirm că fișierul ales este dovada corectă pentru factura{' '}
                    <strong>{transfer.invoiceNumber}</strong> de{' '}
                    <strong className="num">{formatRon(transfer.amountBani)}</strong> (
                    {transfer.locationName}).
                  </span>
                </label>
              ) : null}

              {errorRo ? (
                <div className="callout callout-red">
                  <div className="callout-text" style={{ color: 'var(--red)' }}>
                    {errorRo}
                  </div>
                </div>
              ) : null}
            </>
          )}
        </div>

        <div className="sheet-footer">
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            {recoveredTransfer ? 'Închide' : 'Anulează'}
          </button>
          {!recoveredTransfer ? (
            <button
              type="button"
              className="btn btn-primary"
              disabled={!canSubmit}
              onClick={() => void handleSubmit()}
            >
              {submitting ? 'Se recuperează…' : 'Recuperează dovada și continuă'}
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
};
