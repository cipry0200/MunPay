import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  FileUp,
  RefreshCw,
  ShieldAlert,
  X
} from 'lucide-react';
import { formatRon } from '@shared/money';
import type { ReconciliationItem } from '@shared/types';
import { formatCountdown, getTransferStatusMeta } from '@renderer/src/utils/formatters';

interface ReconcileBannerProps {
  items: ReconciliationItem[];
  busyTransferId: string | null;
  onAutoReconcile: (transferId: string) => void;
  onResumePartial: (item: ReconciliationItem) => void;
  onManualResolve: (
    transferId: string,
    outcome: 'not_executed' | 'executed_with_pdf',
    pdfFilePath?: string
  ) => Promise<void>;
  onPickProofFile: () => Promise<string | null>;
  isDemoMode: boolean;
}

export const ReconcileBanner: React.FC<ReconcileBannerProps> = ({
  items,
  busyTransferId,
  onAutoReconcile,
  onResumePartial,
  onManualResolve,
  onPickProofFile,
  isDemoMode
}) => {
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [manualModalItem, setManualModalItem] = useState<ReconciliationItem | null>(null);
  const [manualOutcome, setManualOutcome] = useState<'not_executed' | 'executed_with_pdf' | null>(
    null
  );
  const [manualPdfPath, setManualPdfPath] = useState<string>('');
  const [attested, setAttested] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const hasUnknown = items.some((i) => i.status === 'UNKNOWN_PENDING_RECONCILE');

  useEffect(() => {
    if (!hasUnknown) return;
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [hasUnknown]);

  if (items.length === 0) return null;

  function computeRemaining(item: ReconciliationItem): number {
    if (item.pushExpiresAt) {
      const target = Date.parse(item.pushExpiresAt);
      if (!Number.isNaN(target)) {
        return Math.max(0, Math.ceil((target - nowMs) / 1000));
      }
    }
    return Math.max(0, item.secondsRemaining);
  }

  async function handleChoosePdf() {
    if (isDemoMode) {
      setManualPdfPath('/Users/demo/Downloads/Dovada_George_Verificata.pdf');
      return;
    }
    const picked = await onPickProofFile();
    if (picked) setManualPdfPath(picked);
  }

  async function handleConfirmManualResolve() {
    if (!manualModalItem || manualOutcome === null || !attested) return;
    if (manualOutcome === 'executed_with_pdf' && !manualPdfPath) return;
    setSubmitting(true);
    try {
      await onManualResolve(
        manualModalItem.transferId,
        manualOutcome,
        manualOutcome === 'executed_with_pdf' ? manualPdfPath : undefined
      );
      setManualModalItem(null);
      setManualOutcome(null);
      setAttested(false);
      setManualPdfPath('');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <>
      <div className="col" style={{ gap: 10 }}>
        {items.map((item) => {
          const isUnknown = item.status === 'UNKNOWN_PENDING_RECONCILE';
          const remaining = isUnknown ? computeRemaining(item) : 0;
          const canManual = isUnknown && (item.canManualResolve || remaining === 0);
          const statusMeta = getTransferStatusMeta(item.status);
          const isBusy = busyTransferId === item.transferId;

          return (
            <div key={item.transferId} className="callout callout-amber">
              <div style={{ color: 'var(--amber)', marginTop: 2, flexShrink: 0 }}>
                {isUnknown ? (
                  <ShieldAlert size={19} strokeWidth={1.75} />
                ) : (
                  <AlertTriangle size={19} strokeWidth={1.75} />
                )}
              </div>

              <div className="callout-body">
                <div className="row" style={{ flexWrap: 'wrap', gap: 8, marginBottom: 3 }}>
                  <span className="callout-title" style={{ margin: 0 }}>
                    {item.locationName} · {item.providerName}
                  </span>
                  <span className="pill pill-amber">{statusMeta.label}</span>
                  <span className="num" style={{ fontWeight: 600, fontSize: 13 }}>
                    {formatRon(item.amountBani)}
                  </span>
                </div>

                <div className="callout-text">
                  {item.lastErrorMessageRo ||
                    (isUnknown
                      ? 'Confirmarea în bancă nu s-a finalizat clar. Factura rămâne blocată până verificăm starea reală pentru a preveni plata dublă.'
                      : 'Plata în bancă a reușit. Poți relua doar pasul rămas, fără a plăti din nou.')}
                </div>

                <div className="row" style={{ marginTop: 10, flexWrap: 'wrap', gap: 8 }}>
                  {isUnknown ? (
                    <>
                      <button
                        type="button"
                        className="btn btn-amber btn-sm"
                        disabled={isBusy}
                        title="Verifică doar în citire în BCR George; dacă plata e confirmată, descarcă dovada PDF și o încarcă automat pe portal (fără plată nouă)."
                        onClick={() => onAutoReconcile(item.transferId)}
                      >
                        <RefreshCw size={13} className={isBusy ? 'spin' : undefined} />
                        Verifică starea
                      </button>

                      {remaining > 0 ? (
                        <span
                          className="row num"
                          style={{ fontSize: 12, color: 'var(--text-secondary)', gap: 5 }}
                        >
                          <Clock size={13} />
                          Fereastră aprobare telefon: {formatCountdown(remaining)}
                        </span>
                      ) : canManual ? (
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={isBusy}
                          onClick={() => {
                            setManualModalItem(item);
                            setManualOutcome(null);
                            setManualPdfPath('');
                            setAttested(false);
                          }}
                        >
                          Am verificat în George Mobile…
                        </button>
                      ) : null}

                      <span
                        style={{
                          fontSize: 12,
                          color: 'var(--text-secondary)',
                          flexBasis: '100%'
                        }}
                      >
                        Verifică doar în citire în BCR George; dacă plata e confirmată, descarcă
                        dovada PDF și o încarcă automat pe portal (fără plată nouă).
                      </span>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={isBusy}
                      onClick={() => onResumePartial(item)}
                    >
                      <CheckCircle2 size={14} />
                      Reia pasul rămas
                    </button>
                  )}
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {manualModalItem ? (
        <div
          className="sheet-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="manual-resolve-title"
        >
          <div className="sheet sheet-sm">
            <div className="sheet-header">
              <div>
                <h2 id="manual-resolve-title" className="sheet-title">
                  Confirmare verificare în George Mobile
                </h2>
                <p className="sheet-subtitle">
                  {manualModalItem.locationName} · Factura {manualModalItem.invoiceNumber} (
                  <span className="num">{formatRon(manualModalItem.amountBani)}</span>)
                </p>
              </div>
              <button
                type="button"
                className="icon-btn"
                onClick={() => setManualModalItem(null)}
                aria-label="Închide"
              >
                <X size={18} />
              </button>
            </div>

            <div className="sheet-body">
              <p style={{ margin: 0, fontSize: 13.5, color: 'var(--text-secondary)' }}>
                Timpul de aprobare pe telefon a expirat. Verifică istoricul din aplicația{' '}
                <strong>BCR George Mobile</strong> și alege starea exactă a acestui transfer:
              </p>

              <label
                className="card"
                style={{
                  padding: '13px 15px',
                  display: 'flex',
                  gap: 11,
                  cursor: 'pointer',
                  borderColor:
                    manualOutcome === 'not_executed' ? 'var(--accent)' : 'var(--border-hairline)'
                }}
              >
                <input
                  type="radio"
                  name="manual-outcome"
                  checked={manualOutcome === 'not_executed'}
                  onChange={() => setManualOutcome('not_executed')}
                  style={{ marginTop: 2 }}
                />
                <div>
                  <div style={{ fontWeight: 600 }}>Nu s-a executat nicio plată</div>
                  <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', marginTop: 2 }}>
                    Banii nu au ieșit din cont și transferul nu apare în George. Deblochează factura
                    pentru o nouă încercare.
                  </div>
                </div>
              </label>

              <label
                className="card"
                style={{
                  padding: '13px 15px',
                  display: 'flex',
                  gap: 11,
                  cursor: 'pointer',
                  borderColor:
                    manualOutcome === 'executed_with_pdf'
                      ? 'var(--accent)'
                      : 'var(--border-hairline)'
                }}
              >
                <input
                  type="radio"
                  name="manual-outcome"
                  checked={manualOutcome === 'executed_with_pdf'}
                  onChange={() => setManualOutcome('executed_with_pdf')}
                  style={{ marginTop: 2 }}
                />
                <div style={{ flex: 1 }}>
                  <div style={{ fontWeight: 600 }}>Plata s-a executat — atașează dovada PDF</div>
                  <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', marginTop: 2 }}>
                    Continuă cu încărcarea pe portal și trimiterea către casier, fără a mai deschide
                    plata în bancă.
                  </div>

                  {manualOutcome === 'executed_with_pdf' ? (
                    <div style={{ marginTop: 10 }}>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={handleChoosePdf}
                      >
                        <FileUp size={14} />
                        {manualPdfPath ? 'Schimbă fișierul PDF' : 'Alege dovada PDF'}
                      </button>
                      {manualPdfPath ? (
                        <div
                          style={{
                            marginTop: 6,
                            fontSize: 12,
                            color: 'var(--green)',
                            wordBreak: 'break-all'
                          }}
                        >
                          Selectat: {manualPdfPath.split(/[\\/]/).pop()}
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </label>

              <label
                className="row"
                style={{
                  alignItems: 'flex-start',
                  padding: '10px 12px',
                  borderRadius: 'var(--radius-md)',
                  background: 'var(--bg-subtle)',
                  cursor: 'pointer'
                }}
              >
                <input
                  type="checkbox"
                  className="checkbox"
                  checked={attested}
                  onChange={(e) => setAttested(e.target.checked)}
                  style={{ marginTop: 2 }}
                />
                <span style={{ fontSize: 12.5, color: 'var(--text-primary)' }}>
                  Confirm că am verificat personal în <strong>BCR George</strong> starea exactă a
                  sumei de <strong className="num">{formatRon(manualModalItem.amountBani)}</strong>{' '}
                  pentru factura <strong>{manualModalItem.invoiceNumber}</strong>.
                </span>
              </label>
            </div>

            <div className="sheet-footer">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setManualModalItem(null)}
              >
                Înapoi
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={
                  manualOutcome === null ||
                  !attested ||
                  submitting ||
                  (manualOutcome === 'executed_with_pdf' && !manualPdfPath)
                }
                onClick={handleConfirmManualResolve}
              >
                {submitting ? 'Se salvează…' : 'Confirmă starea'}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
};
