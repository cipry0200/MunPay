import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Copy,
  Download,
  ExternalLink,
  Image as ImageIcon,
  MessageSquare,
  Settings,
  X
} from 'lucide-react';
import {
  buildCashierAmountRequestMessage,
  buildCashierRequestSlipModel,
  evaluateCashierRequestEligibility,
  type CashierRequestSlipModel
} from '@shared/cashier-request';
import { formatRoDateTimeBucharest } from '@shared/date-ro';
import { formatRoPhone, isValidRoPhone, toWaDigits } from '@shared/phone';
import type {
  AppSettings,
  ChurchLocation,
  InvoiceRecord,
  PaymentTransfer,
  PortalAccount
} from '@shared/types';

export interface SolicitaSumaModalProps {
  invoice: InvoiceRecord;
  location: ChurchLocation | null;
  portalAccount: PortalAccount | null;
  settings: AppSettings;
  transfers: PaymentTransfer[];
  lastRequestedAtIso?: string | null;
  onRecordRequestAction?: (invoiceRecordId: string) => void;
  onGoToSettings?: () => void;
  onClose: () => void;
}

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

function isRecentRequestWithin7Days(iso: string | null | undefined): boolean {
  if (!iso) return false;
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return false;
  const diff = Date.now() - ts;
  return diff >= 0 && diff <= SEVEN_DAYS_MS;
}

function sanitizeFileSlug(raw: string, fallback: string): string {
  const cleaned = raw
    .replace(/[ăâ]/g, 'a')
    .replace(/[ĂÂ]/g, 'A')
    .replace(/î/g, 'i')
    .replace(/Î/g, 'I')
    .replace(/[șş]/g, 's')
    .replace(/[ȘŞ]/g, 'S')
    .replace(/[țţ]/g, 't')
    .replace(/[ȚŢ]/g, 'T')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48);
  return cleaned || fallback;
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function wrapCanvasText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number
): string[] {
  const words = text.trim().split(/\s+/);
  const lines: string[] = [];
  let current = '';
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (ctx.measureText(candidate).width <= maxWidth) {
      current = candidate;
    } else {
      if (current) lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  return lines.length > 0 ? lines : ['—'];
}

export function renderCashierRequestSlipToPngDataUrl(slip: CashierRequestSlipModel): string | null {
  if (typeof document === 'undefined') return null;
  const scale = 2;
  const width = 760;
  const height = slip.paymentReference ? 520 : 468;
  const canvas = document.createElement('canvas');
  canvas.width = width * scale;
  canvas.height = height * scale;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  ctx.scale(scale, scale);

  // Outer canvas background
  ctx.fillStyle = '#F5F5F7';
  ctx.fillRect(0, 0, width, height);

  // Card shell
  const pad = 28;
  const cardW = width - pad * 2;
  const cardH = height - pad * 2;
  drawRoundedRect(ctx, pad, pad, cardW, cardH, 16);
  ctx.fillStyle = '#FFFFFF';
  ctx.fill();
  ctx.strokeStyle = '#D8DAE0';
  ctx.lineWidth = 1.25;
  ctx.stroke();

  const innerX = pad + 28;
  const innerW = cardW - 56;
  const fontStack = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';

  // Prominent non-proof stamp banner
  drawRoundedRect(ctx, innerX, pad + 24, innerW, 42, 10);
  ctx.fillStyle = '#FFF5E0';
  ctx.fill();
  ctx.strokeStyle = '#F0C36D';
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.fillStyle = '#8F4F00';
  ctx.font = `700 13.5px ${fontStack}`;
  ctx.textBaseline = 'middle';
  ctx.fillText(slip.stampRo, innerX + 16, pad + 45);

  // Church name & subtitle
  let cursorY = pad + 92;
  ctx.fillStyle = '#1D1D1F';
  ctx.font = `700 22px ${fontStack}`;
  ctx.textBaseline = 'top';
  const churchLines = wrapCanvasText(ctx, slip.churchName, innerW - 220);
  for (const line of churchLines.slice(0, 2)) {
    ctx.fillText(line, innerX, cursorY);
    cursorY += 27;
  }

  // Right-aligned hero amount
  ctx.textAlign = 'right';
  ctx.fillStyle = '#1D1D1F';
  ctx.font = `700 28px ${fontStack}`;
  ctx.fillText(slip.amountDueFormatted, innerX + innerW, pad + 90);
  ctx.fillStyle = '#6E6E73';
  ctx.font = `500 12.5px ${fontStack}`;
  ctx.fillText(
    slip.isPartialPaid ? 'Rest de plată solicitat' : 'Sumă solicitată',
    innerX + innerW,
    pad + 124
  );
  ctx.textAlign = 'left';

  // Divider
  const divY = Math.max(cursorY + 14, pad + 154);
  ctx.strokeStyle = '#E5E5EA';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(innerX, divY);
  ctx.lineTo(innerX + innerW, divY);
  ctx.stroke();

  // Key-value rows
  const rows: Array<[string, string]> = [
    ['Furnizor', slip.providerName],
    ['Număr factură', slip.invoiceNumber],
    ['Scadență', slip.dueDateFormatted ?? 'Conform facturii']
  ];
  if (slip.cashierName) {
    rows.push(['Casier', slip.cashierName]);
  }
  if (slip.paymentReference) {
    rows.push(['Referință plată', slip.paymentReference]);
  }

  let rowY = divY + 20;
  for (const [label, value] of rows) {
    ctx.fillStyle = '#6E6E73';
    ctx.font = `500 13px ${fontStack}`;
    ctx.fillText(label, innerX, rowY);

    ctx.fillStyle = '#1D1D1F';
    ctx.font = `600 14px ${fontStack}`;
    const valueLines = wrapCanvasText(ctx, value, innerW - 170);
    for (const vLine of valueLines.slice(0, 2)) {
      ctx.fillText(vLine, innerX + 165, rowY);
      rowY += 20;
    }
    rowY += 12;
  }

  // Footer disclaimer
  const footerY = pad + cardH - 34;
  ctx.strokeStyle = '#E5E5EA';
  ctx.beginPath();
  ctx.moveTo(innerX, footerY - 14);
  ctx.lineTo(innerX + innerW, footerY - 14);
  ctx.stroke();

  ctx.fillStyle = '#6E6E73';
  ctx.font = `500 12px ${fontStack}`;
  ctx.fillText(
    'Fișă informativă pregătită înainte de plată · Nu reprezintă dovadă de plată.',
    innerX,
    footerY
  );

  return canvas.toDataURL('image/png');
}

export const SolicitaSumaModal: React.FC<SolicitaSumaModalProps> = ({
  invoice,
  location,
  portalAccount,
  settings,
  transfers,
  lastRequestedAtIso,
  onRecordRequestAction,
  onGoToSettings,
  onClose
}) => {
  const eligibility = useMemo(
    () => evaluateCashierRequestEligibility(invoice, location, portalAccount, transfers),
    [invoice, location, portalAccount, transfers]
  );

  const recentWarning = useMemo(() => {
    if (!isRecentRequestWithin7Days(lastRequestedAtIso)) return null;
    const formatted = formatRoDateTimeBucharest(lastRequestedAtIso);
    return `Ai mai pregătit o solicitare pentru această factură (${formatted}). Verifică conversația WhatsApp înainte de a trimite din nou.`;
  }, [lastRequestedAtIso]);

  const allWarnings = useMemo(
    () => [...eligibility.warnings, ...(recentWarning ? [recentWarning] : [])],
    [eligibility.warnings, recentWarning]
  );

  const slipModel = useMemo(
    () => buildCashierRequestSlipModel(invoice, location),
    [invoice, location]
  );

  const [messageText, setMessageText] = useState<string>(() =>
    buildCashierAmountRequestMessage(settings, location, invoice)
  );
  const [warningsAccepted, setWarningsAccepted] = useState(false);
  const [includeSlip, setIncludeSlip] = useState(false);
  const [copied, setCopied] = useState(false);
  const [openedWhatsAppNote, setOpenedWhatsAppNote] = useState(false);
  const [pngSaved, setPngSaved] = useState(false);
  const [actionErrorRo, setActionErrorRo] = useState<string | null>(null);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const cashierPhone = location?.cashierPhoneE164 ?? '';
  const hasValidPhone = Boolean(cashierPhone && isValidRoPhone(cashierPhone));
  const hasMessage = messageText.trim().length > 0;
  const warningsOk = allWarnings.length === 0 || warningsAccepted;
  const canCopyMessage = eligibility.eligible && hasMessage && warningsOk;
  const canOpenWhatsApp = eligibility.eligible && hasValidPhone && hasMessage && warningsOk;
  const canSavePng = eligibility.eligible && includeSlip && warningsOk;

  async function handleCopyMessage() {
    if (!canCopyMessage) return;
    setActionErrorRo(null);
    try {
      await navigator.clipboard.writeText(messageText.trim());
      setCopied(true);
      onRecordRequestAction?.(invoice.id);
      window.setTimeout(() => setCopied(false), 2400);
    } catch {
      setActionErrorRo('Nu am putut copia mesajul automat. Selectează textul și copiază-l manual.');
    }
  }

  async function handleOpenWhatsApp() {
    if (!canOpenWhatsApp) return;
    setActionErrorRo(null);
    try {
      const digits = toWaDigits(cashierPhone);
      const url = `https://wa.me/${digits}?text=${encodeURIComponent(messageText.trim())}`;
      if (window.api?.openExternal) {
        await window.api.openExternal(url);
      } else {
        window.open(url, '_blank', 'noopener,noreferrer');
      }
      setOpenedWhatsAppNote(true);
      onRecordRequestAction?.(invoice.id);
    } catch {
      setActionErrorRo('Nu am putut deschide WhatsApp. Poți copia mesajul și îl poți lipi manual.');
    }
  }

  function handleDownloadPng() {
    if (!canSavePng) return;
    setActionErrorRo(null);
    try {
      const dataUrl = renderCashierRequestSlipToPngDataUrl(slipModel);
      if (!dataUrl) {
        setActionErrorRo('Nu am putut genera imaginea informativă.');
        return;
      }
      const churchSlug = sanitizeFileSlug(slipModel.churchName, 'biserica');
      const invSlug = sanitizeFileSlug(slipModel.invoiceNumber, 'factura');
      const link = document.createElement('a');
      link.href = dataUrl;
      link.download = `solicitare-suma-${churchSlug}-${invSlug}.png`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      setPngSaved(true);
      onRecordRequestAction?.(invoice.id);
      window.setTimeout(() => setPngSaved(false), 2600);
    } catch {
      setActionErrorRo('Nu am putut salva fișa vizuală în format PNG.');
    }
  }

  return (
    <div className="sheet-backdrop" onClick={onClose}>
      <div
        className="sheet"
        style={{ maxWidth: 'min(calc(100vw - 24px), 640px)' }}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby="solicita-suma-title"
      >
        {/* Header */}
        <div className="sheet-header">
          <div className="row" style={{ gap: 10 }}>
            <MessageSquare size={18} color="var(--accent)" />
            <div>
              <h2 id="solicita-suma-title" className="sheet-title">
                Solicită suma casierului
              </h2>
              <p className="sheet-subtitle">
                {slipModel.churchName} · {slipModel.providerName} · Nr. {slipModel.invoiceNumber}
              </p>
            </div>
          </div>
          <button type="button" className="icon-btn" aria-label="Închide" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        {/* Body */}
        <div className="sheet-body">
          {!eligibility.eligible ? (
            <div className="callout callout-amber">
              <AlertTriangle size={18} color="var(--amber)" style={{ marginTop: 2, flexShrink: 0 }} />
              <div className="callout-body">
                <div className="callout-title">
                  Solicitarea de sumă nu este disponibilă pentru această factură
                </div>
                <ul style={{ margin: '6px 0 0', paddingLeft: 18, color: 'var(--text-primary)' }}>
                  {eligibility.hardBlocks.map((reason, idx) => (
                    <li key={idx} style={{ marginBottom: 3 }}>
                      {reason}
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          ) : (
            <>
              {/* Compact invoice summary */}
              <div className="card card-padded">
                <div className="row-between" style={{ gap: 12, flexWrap: 'wrap' }}>
                  <div style={{ minWidth: 0, flex: '1 1 220px' }}>
                    <div className="kv-label">Sumă solicitată casierului</div>
                    <div className="num" style={{ fontSize: 22, fontWeight: 700, marginTop: 2 }}>
                      {slipModel.amountDueFormatted}
                    </div>
                  </div>
                  <div style={{ textAlign: 'right' }}>
                    <div className="kv-label">Destinatar</div>
                    <div style={{ fontSize: 13.5, fontWeight: 600, marginTop: 2 }}>
                      {location?.cashierName?.trim() || 'Casier biserică'}
                    </div>
                    {hasValidPhone ? (
                      <div className="num" style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                        {formatRoPhone(cashierPhone)}
                      </div>
                    ) : null}
                  </div>
                </div>
              </div>

              {/* Missing phone guidance */}
              {!hasValidPhone ? (
                <div className="callout callout-amber" style={{ padding: '10px 13px' }}>
                  <AlertTriangle
                    size={16}
                    color="var(--amber)"
                    style={{ marginTop: 2, flexShrink: 0 }}
                  />
                  <div className="callout-body">
                    <div className="callout-title" style={{ fontSize: 13 }}>
                      Lipsește numărul de telefon al casierului
                    </div>
                    <div className="callout-text">
                      Poți copia mesajul de mai jos sau poți completa telefonul în Setări pentru
                      deschiderea directă în WhatsApp.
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

              {/* Warnings requiring explicit checkbox acknowledgment */}
              {allWarnings.length > 0 ? (
                <div className="callout callout-amber">
                  <AlertTriangle
                    size={17}
                    color="var(--amber)"
                    style={{ marginTop: 2, flexShrink: 0 }}
                  />
                  <div className="callout-body">
                    <div className="callout-title">Verifică înainte de trimitere</div>
                    <ul style={{ margin: '6px 0 10px', paddingLeft: 18, color: 'var(--text-primary)' }}>
                      {allWarnings.map((w, idx) => (
                        <li key={idx} style={{ marginBottom: 3 }}>
                          {w}
                        </li>
                      ))}
                    </ul>
                    <label className="row" style={{ gap: 8, cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        className="checkbox"
                        checked={warningsAccepted}
                        onChange={(e) => setWarningsAccepted(e.target.checked)}
                      />
                      <span style={{ fontSize: 13, fontWeight: 500 }}>
                        Am verificat atenționările și doresc să continui
                      </span>
                    </label>
                  </div>
                </div>
              ) : null}

              {/* Editable message textarea */}
              <div className="col" style={{ gap: 6 }}>
                <div className="row-between">
                  <label
                    htmlFor="solicita-suma-msg"
                    className="section-heading"
                    style={{ margin: 0 }}
                  >
                    Mesaj către casier (editabil)
                  </label>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={!canCopyMessage}
                    onClick={() => void handleCopyMessage()}
                  >
                    {copied ? <Check size={13} color="var(--green)" /> : <Copy size={13} />}
                    {copied ? 'Copiat' : 'Copiază mesajul'}
                  </button>
                </div>
                <textarea
                  id="solicita-suma-msg"
                  className="textarea"
                  rows={6}
                  value={messageText}
                  onChange={(e) => setMessageText(e.target.value)}
                />
                <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                  Mesajul este strict informativ: nu inițiază plata în BCR George și nu înregistrează
                  automat încasarea sau achitarea facturii.
                </div>
              </div>

              {/* Optional visual non-proof slip */}
              <div className="card card-padded col" style={{ gap: 12 }}>
                <label className="row" style={{ gap: 9, cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    className="checkbox"
                    checked={includeSlip}
                    onChange={(e) => setIncludeSlip(e.target.checked)}
                  />
                  <ImageIcon size={15} color="var(--accent)" />
                  <span style={{ fontSize: 13.5, fontWeight: 600 }}>
                    Include fișă vizuală informativă
                  </span>
                </label>

                {includeSlip ? (
                  <div className="col" style={{ gap: 10 }}>
                    <div className="cashier-slip-card">
                      <div className="cashier-slip-stamp">{slipModel.stampRo}</div>

                      <div className="row-between" style={{ gap: 10, flexWrap: 'wrap' }}>
                        <div style={{ fontWeight: 700, fontSize: 15 }}>{slipModel.churchName}</div>
                        <div className="num cashier-slip-amount">
                          {slipModel.amountDueFormatted}
                        </div>
                      </div>

                      <div
                        style={{
                          display: 'grid',
                          gridTemplateColumns: '110px 1fr',
                          gap: '5px 10px',
                          fontSize: 12.5
                        }}
                      >
                        <span style={{ color: 'var(--text-secondary)' }}>Furnizor</span>
                        <span style={{ fontWeight: 500 }}>{slipModel.providerName}</span>

                        <span style={{ color: 'var(--text-secondary)' }}>Nr. factură</span>
                        <span className="num" style={{ fontWeight: 500 }}>
                          {slipModel.invoiceNumber}
                        </span>

                        <span style={{ color: 'var(--text-secondary)' }}>Scadență</span>
                        <span className="num" style={{ fontWeight: 500 }}>
                          {slipModel.dueDateFormatted ?? 'Conform facturii'}
                        </span>

                        {slipModel.paymentReference ? (
                          <>
                            <span style={{ color: 'var(--text-secondary)' }}>Referință</span>
                            <span className="mono" style={{ fontSize: 12 }}>
                              {slipModel.paymentReference}
                            </span>
                          </>
                        ) : null}
                      </div>
                    </div>

                    <div className="row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
                      <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                        Fără email, telefon sau date bancare personale.
                      </span>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={!canSavePng}
                        onClick={handleDownloadPng}
                      >
                        {pngSaved ? (
                          <Check size={13} color="var(--green)" />
                        ) : (
                          <Download size={13} />
                        )}
                        {pngSaved ? 'Imagine salvată' : 'Salvează imagine (PNG)'}
                      </button>
                    </div>
                  </div>
                ) : null}
              </div>

              {openedWhatsAppNote ? (
                <div className="callout callout-blue" style={{ padding: '10px 13px' }}>
                  <MessageSquare
                    size={15}
                    color="var(--accent)"
                    style={{ marginTop: 2, flexShrink: 0 }}
                  />
                  <div className="callout-text">
                    WhatsApp a fost deschis cu mesajul completat. Confirmarea trimiterii se face
                    direct în conversația WhatsApp — starea facturii nu a fost modificată.
                  </div>
                </div>
              ) : null}

              {actionErrorRo ? (
                <div className="callout callout-red" style={{ padding: '10px 13px' }}>
                  <AlertTriangle size={15} color="var(--red)" style={{ flexShrink: 0 }} />
                  <div className="callout-text">{actionErrorRo}</div>
                </div>
              ) : null}
            </>
          )}
        </div>

        {/* Footer */}
        <div className="sheet-footer" style={{ flexWrap: 'wrap', gap: 8 }}>
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            Închide
          </button>

          {eligibility.eligible ? (
            <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={!canCopyMessage}
                onClick={() => void handleCopyMessage()}
              >
                {copied ? <Check size={14} color="var(--green)" /> : <Copy size={14} />}
                {copied ? 'Mesaj copiat' : 'Copiază mesajul'}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={!canOpenWhatsApp}
                title={
                  !hasValidPhone
                    ? 'Completează un număr românesc valid în Setări pentru a deschide WhatsApp'
                    : !warningsOk
                      ? 'Confirmă mai întâi atenționările de mai sus'
                      : undefined
                }
                onClick={() => void handleOpenWhatsApp()}
              >
                <ExternalLink size={14} />
                Deschide WhatsApp
              </button>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
};
