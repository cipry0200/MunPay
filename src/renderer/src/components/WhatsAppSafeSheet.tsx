import React, { useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  FileUp,
  FolderOpen,
  Info,
  MessageSquare,
  Settings
} from 'lucide-react';
import { formatRoPhone, isValidRoPhone } from '@shared/phone';

export interface WhatsAppSafeSheetProps {
  cashierName: string;
  cashierPhone: string;
  messageText: string;
  waMeUrl: string | null;
  pdfPath: string | null;
  whatsappReady?: boolean;
  isPersonal?: boolean;
  isPortalExisting?: boolean;
  isResendOnly?: boolean;
  onGoToSettings?: () => void;
  onRecoverOrAttachPdf?: () => void;
  onOpenWhatsApp: () => Promise<void>;
  onRevealPdf: () => Promise<void>;
  onConfirmSent: () => Promise<void>;
  onFinishWithoutMessage?: () => Promise<void>;
  onDefer: () => void;
  busy?: boolean;
}

export const WhatsAppSafeSheet: React.FC<WhatsAppSafeSheetProps> = ({
  cashierName,
  cashierPhone,
  messageText,
  waMeUrl,
  pdfPath,
  whatsappReady,
  isPersonal = false,
  isPortalExisting = false,
  isResendOnly = false,
  onGoToSettings,
  onRecoverOrAttachPdf,
  onOpenWhatsApp,
  onRevealPdf,
  onConfirmSent,
  onFinishWithoutMessage,
  onDefer,
  busy = false
}) => {
  const [copied, setCopied] = useState(false);
  const [finishingWithout, setFinishingWithout] = useState(false);

  const trimmedMessage = messageText.trim();
  const hasValidRecipient = Boolean(cashierPhone && isValidRoPhone(cashierPhone));
  const hasMessage = Boolean(trimmedMessage);
  const hasLocalPdf = Boolean(pdfPath && pdfPath.trim());
  const hasWaUrl = Boolean(waMeUrl && waMeUrl.trim());
  const canOpenWhatsApp = !isPersonal && hasValidRecipient && hasMessage && hasWaUrl;
  const canConfirmSent =
    !isPersonal &&
    whatsappReady !== false &&
    hasValidRecipient &&
    hasMessage &&
    hasWaUrl &&
    (hasLocalPdf || isPortalExisting === true);

  async function handleCopyMessage() {
    if (!hasMessage || isPersonal) return;
    try {
      await navigator.clipboard.writeText(messageText);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2200);
    } catch {
      // Clipboard write unavailable in headless/restricted contexts
    }
  }

  const allReadyForSend =
    !isPersonal && hasValidRecipient && hasMessage && hasWaUrl && (hasLocalPdf || isPortalExisting);

  return (
    <div className="col" style={{ gap: 16 }}>
      {isPersonal ? (
        <div className="callout callout-amber">
          <AlertTriangle size={19} color="var(--amber)" style={{ marginTop: 2, flexShrink: 0 }} />
          <div className="callout-body">
            <div className="callout-title">Trimitere dezactivată pentru locație personală</div>
            <div className="callout-text">
              Locație personală — nu se trimite mesaj casierului.
            </div>
          </div>
        </div>
      ) : (
        <div className={`callout ${allReadyForSend ? 'callout-green' : 'callout-amber'}`}>
          {allReadyForSend ? (
            <MessageSquare size={19} color="var(--green)" style={{ marginTop: 2, flexShrink: 0 }} />
          ) : (
            <AlertTriangle size={19} color="var(--amber)" style={{ marginTop: 2, flexShrink: 0 }} />
          )}
          <div className="callout-body">
            <div className="callout-title">
              Trimitere sigură pe WhatsApp către {cashierName || 'casier'}
            </div>
            <div className="callout-text">
              {hasValidRecipient ? (
                <>
                  Destinatar: <strong className="num">{formatRoPhone(cashierPhone)}</strong> ·{' '}
                </>
              ) : null}
              {hasMessage
                ? copied
                  ? 'Mesajul a fost copiat. Atașează dovada PDF în conversația WhatsApp și apasă Trimite.'
                  : 'Mesajul este pregătit. Apasă „Copiază mesajul” sau deschide WhatsApp.'
                : 'Nu există încă un mesaj pregătit pentru această factură.'}
              {isResendOnly
                ? ' Deschiderea linkului WhatsApp nu confirmă automat livrarea și nu modifică starea plății.'
                : ''}
            </div>
          </div>
        </div>
      )}

      {/* Calm remediation callout when recipient phone is missing or invalid */}
      {!isPersonal && !hasValidRecipient ? (
        <div className="callout callout-amber" style={{ padding: '10px 13px' }}>
          <AlertTriangle size={16} color="var(--amber)" style={{ marginTop: 2, flexShrink: 0 }} />
          <div className="callout-body">
            <div className="callout-title" style={{ fontSize: 13 }}>
              Lipsește sau este invalid numărul de telefon al casierului
            </div>
            <div className="callout-text">
              Completează un număr de telefon românesc valid pentru această biserică înainte de a
              trimite dovada pe WhatsApp.
            </div>
            {onGoToSettings ? (
              <div style={{ marginTop: 8 }}>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={onGoToSettings}
                >
                  <Settings size={13} />
                  Completează telefonul în Setări
                </button>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* Calm remediation callout when local PDF is missing */}
      {!isPersonal && !hasLocalPdf ? (
        <div
          className={`callout ${isPortalExisting ? 'callout-blue' : 'callout-amber'}`}
          style={{ padding: '10px 13px' }}
        >
          {isPortalExisting ? (
            <Info size={16} color="var(--accent)" style={{ marginTop: 2, flexShrink: 0 }} />
          ) : (
            <AlertTriangle size={16} color="var(--amber)" style={{ marginTop: 2, flexShrink: 0 }} />
          )}
          <div className="callout-body">
            <div className="callout-title" style={{ fontSize: 13 }}>
              Lipsește fișierul PDF local pentru atașare.
            </div>
            <div className="callout-text">
              {isPortalExisting
                ? 'Dovada există deja pe portal. Poți trimite mesajul informativ sau poți atașa o copie PDF locală.'
                : 'Recuperează sau atașează dovada PDF înainte de a confirma trimiterea către casier.'}
            </div>
            {onRecoverOrAttachPdf ? (
              <div style={{ marginTop: 8 }}>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={onRecoverOrAttachPdf}
                >
                  <FileUp size={13} />
                  Recuperează / atașează PDF
                </button>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* Message preview */}
      <div className="col" style={{ gap: 6 }}>
        <div className="row-between">
          <span className="section-heading" style={{ margin: 0 }}>
            Mesaj pregătit
          </span>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={!hasMessage || isPersonal}
            onClick={() => void handleCopyMessage()}
          >
            {copied ? <Check size={13} color="var(--green)" /> : <Copy size={13} />}
            {copied ? 'Copiat' : 'Copiază mesajul'}
          </button>
        </div>
        {hasMessage ? (
          <div className="whatsapp-preview-bubble selectable">{messageText}</div>
        ) : (
          <div
            className="whatsapp-preview-bubble"
            style={{ color: 'var(--text-secondary)', fontStyle: 'italic' }}
          >
            Nu există încă un mesaj pregătit pentru această factură.
          </div>
        )}
      </div>

      {/* 2-step calm guide */}
      <div className="stepper-list">
        <div className="step-row">
          <div className="step-circle">1</div>
          <div style={{ flex: 1 }}>
            <div style={{ fontWeight: 600, fontSize: 13.5 }}>Deschide conversația WhatsApp</div>
            <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
              {isResendOnly
                ? 'Deschide conversația cu mesajul completat; trimiterea o confirmi direct în WhatsApp.'
                : 'Deschide conversația cu mesajul completat (poți folosi și „Copiază mesajul”).'}
            </div>
          </div>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={!canOpenWhatsApp || busy || finishingWithout}
            onClick={() => void onOpenWhatsApp()}
          >
            <ExternalLink size={13} />
            Deschide WhatsApp
          </button>
        </div>

        <div className="step-row">
          <div className="step-circle">2</div>
          <div style={{ flex: 1 }}>
            <div style={{ fontWeight: 600, fontSize: 13.5 }}>Trage dovada PDF în conversație</div>
            <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
              {hasLocalPdf
                ? 'Deschide folderul cu fișierul exact evidențiat pentru a-l atașa fără căutare.'
                : 'Lipsește fișierul PDF local pentru atașare.'}
            </div>
          </div>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={!hasLocalPdf || isPersonal || busy || finishingWithout}
            onClick={() => void onRevealPdf()}
          >
            <FolderOpen size={13} />
            Arată dovada PDF
          </button>
        </div>
      </div>

      {isResendOnly ? (
        <div className="row-between" style={{ paddingTop: 4, flexWrap: 'wrap', gap: 10 }}>
          <span style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
            Retrimiterea pe WhatsApp este informativă și nu modifică starea plății.
          </span>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || finishingWithout}
            onClick={onDefer}
          >
            Închide
          </button>
        </div>
      ) : (
        <div className="row-between" style={{ paddingTop: 4, flexWrap: 'wrap', gap: 10 }}>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn btn-ghost"
              disabled={busy || finishingWithout}
              onClick={onDefer}
            >
              Trimit mai târziu
            </button>
            {onFinishWithoutMessage && !isPersonal ? (
              <button
                type="button"
                className="btn btn-secondary"
                disabled={busy || finishingWithout}
                onClick={async () => {
                  setFinishingWithout(true);
                  try {
                    await onFinishWithoutMessage();
                  } finally {
                    setFinishingWithout(false);
                  }
                }}
              >
                {finishingWithout ? 'Se încheie…' : 'Încheie fără mesaj'}
              </button>
            ) : null}
          </div>
          <button
            type="button"
            className="btn btn-green btn-lg"
            disabled={!canConfirmSent || busy || finishingWithout}
            onClick={() => void onConfirmSent()}
          >
            <CheckCircle2 size={16} />
            {busy ? 'Se confirmă…' : 'Am trimis dovada'}
          </button>
        </div>
      )}
    </div>
  );
};
