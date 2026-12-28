import React, { useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  Copy,
  RefreshCw,
  ShieldCheck
} from 'lucide-react';

export type ErrorPaymentOutcome = 'none' | 'confirmed' | 'uncertain' | 'unknown_state';

export interface ErrorRecoveryCardProps {
  titleRo: string;
  messageRo: string;
  isPostPayment?: boolean;
  paymentOutcome?: ErrorPaymentOutcome;
  technicalDetails?: string | null;
  primaryLabel?: string;
  onPrimaryAction?: () => void;
  primaryBusy?: boolean;
  secondaryLabel?: string;
  onSecondaryAction?: () => void;
  secondaryBusy?: boolean;
  onCopyDiagnostics?: () => Promise<void>;
}

export const ErrorRecoveryCard: React.FC<ErrorRecoveryCardProps> = ({
  titleRo,
  messageRo,
  isPostPayment = false,
  paymentOutcome,
  technicalDetails,
  primaryLabel,
  onPrimaryAction,
  primaryBusy = false,
  secondaryLabel,
  onSecondaryAction,
  secondaryBusy = false,
  onCopyDiagnostics
}) => {
  const [copied, setCopied] = useState(false);

  const effectiveOutcome: ErrorPaymentOutcome =
    paymentOutcome ?? (isPostPayment ? 'confirmed' : 'none');
  const useAmberIcon = effectiveOutcome !== 'none';

  async function handleCopy() {
    if (!onCopyDiagnostics) return;
    await onCopyDiagnostics();
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2500);
  }

  return (
    <div className="card card-padded col" style={{ gap: 14 }}>
      <div className="row" style={{ alignItems: 'flex-start', gap: 12 }}>
        <div
          style={{
            width: 38,
            height: 38,
            borderRadius: 10,
            background: useAmberIcon ? 'var(--amber-soft)' : 'var(--red-soft)',
            color: useAmberIcon ? 'var(--amber)' : 'var(--red)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            flexShrink: 0
          }}
        >
          <AlertTriangle size={20} strokeWidth={1.75} />
        </div>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 16, fontWeight: 600 }}>{titleRo}</div>
          <div style={{ fontSize: 13.5, color: 'var(--text-secondary)', marginTop: 4 }}>
            {messageRo}
          </div>
        </div>
      </div>

      {effectiveOutcome === 'confirmed' ? (
        <div className="callout callout-green" style={{ padding: '10px 13px' }}>
          <ShieldCheck size={16} color="var(--green)" style={{ marginTop: 2, flexShrink: 0 }} />
          <div className="callout-text" style={{ color: 'var(--text-primary)' }}>
            <strong>Protecție activă:</strong> Plata în bancă este deja înregistrată. Reluarea nu va
            mai deschide transferul bancar și nu poate plăti factura de două ori.
          </div>
        </div>
      ) : null}

      {effectiveOutcome === 'uncertain' ? (
        <div className="callout callout-amber" style={{ padding: '10px 13px' }}>
          <AlertTriangle size={16} color="var(--amber)" style={{ marginTop: 2, flexShrink: 0 }} />
          <div className="callout-text" style={{ color: 'var(--text-primary)' }}>
            <strong>Verificare necesară în BCR George:</strong> Nu putem confirma automat dacă
            transferul a fost executat sau nu. Verifică istoricul din aplicația George Mobile —
            factura rămâne blocată împotriva unei plăți duble.
          </div>
        </div>
      ) : null}

      {effectiveOutcome === 'unknown_state' ? (
        <div className="callout callout-amber" style={{ padding: '10px 13px' }}>
          <AlertTriangle size={16} color="var(--amber)" style={{ marginTop: 2, flexShrink: 0 }} />
          <div className="callout-text" style={{ color: 'var(--text-primary)' }}>
            <strong>Stare neconfirmată:</strong> Nu am putut reciti starea locală după eroare. Nu
            presupune că plata a reușit sau că nu a plecat — verifică în Istoric și Dovezi și în BCR
            George înainte de a reîncerca.
          </div>
        </div>
      ) : null}

      <div className="row" style={{ flexWrap: 'wrap', gap: 10 }}>
        {primaryLabel && onPrimaryAction ? (
          <button
            type="button"
            className="btn btn-primary"
            disabled={primaryBusy}
            onClick={onPrimaryAction}
          >
            <RefreshCw size={14} className={primaryBusy ? 'spin' : undefined} />
            {primaryBusy ? 'Se procesează…' : primaryLabel}
          </button>
        ) : null}

        {secondaryLabel && onSecondaryAction ? (
          <button
            type="button"
            className="btn btn-secondary"
            disabled={secondaryBusy}
            onClick={onSecondaryAction}
          >
            {secondaryBusy ? 'Se procesează…' : secondaryLabel}
          </button>
        ) : null}
      </div>

      {technicalDetails || onCopyDiagnostics ? (
        <details className="tech-disclosure">
          <summary>
            <span>Detalii tehnice (pentru asistență)</span>
            <ChevronDown size={14} />
          </summary>
          <div className="tech-disclosure-body col" style={{ gap: 8 }}>
            {technicalDetails ? <div className="mono selectable">{technicalDetails}</div> : null}
            {onCopyDiagnostics ? (
              <div>
                <button type="button" className="btn btn-secondary btn-sm" onClick={handleCopy}>
                  {copied ? <Check size={13} color="var(--green)" /> : <Copy size={13} />}
                  {copied
                    ? 'Raport copiat în clipboard'
                    : 'Copiază raport diagnostic (fără date bancare)'}
                </button>
              </div>
            ) : null}
          </div>
        </details>
      ) : null}
    </div>
  );
};
