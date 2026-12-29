import React, { useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Eye,
  FileText,
  FileUp,
  ShieldAlert,
  Sparkles
} from 'lucide-react';
import { getInvoiceAdvanceCoveredBani, getInvoiceNetToPayBani } from '@shared/advance';
import { formatRon } from '@shared/money';
import type {
  ChurchLocation,
  InvoiceRecord,
  ManualPdfInspection,
  PortalAccount
} from '@shared/types';
import { formatFileSize } from '@renderer/src/utils/formatters';

interface ManualPdfPreviewProps {
  invoice: InvoiceRecord;
  location: ChurchLocation | undefined;
  portalAccount?: PortalAccount | null;
  inspection: ManualPdfInspection | null;
  inspecting: boolean;
  committing: boolean;
  isDemoMode: boolean;
  onPickFile: () => Promise<void>;
  onDemoPickVariant?: (variant: 'valid' | 'raster' | 'contradiction') => void;
  onCommit: (opts: {
    visualConfirmed: boolean;
    contradictionOverrideConfirmed: boolean;
    skipPortalUploadIfAlreadyDone: boolean;
    skipWhatsApp: boolean;
  }) => Promise<void>;
  onPortalAlreadyPaidCashierOnly: () => Promise<void>;
  onCancel: () => void;
}

export const ManualPdfPreview: React.FC<ManualPdfPreviewProps> = ({
  invoice,
  location,
  portalAccount,
  inspection,
  inspecting,
  committing,
  isDemoMode,
  onPickFile,
  onDemoPickVariant,
  onCommit,
  onPortalAlreadyPaidCashierOnly,
  onCancel
}) => {
  const [visualConfirmed, setVisualConfirmed] = useState(false);
  const [contradictionOverride, setContradictionOverride] = useState(false);
  const [skipWhatsApp, setSkipWhatsApp] = useState(false);

  const isPersonal =
    location?.rule === 'PERSONAL_NO_CASHIER' || portalAccount?.kind === 'personal';
  const advanceCovered = getInvoiceAdvanceCoveredBani(invoice);
  const netToPay = getInvoiceNetToPayBani(invoice);
  const isPartialAdvance = advanceCovered > 0n && netToPay > 0n;
  const displayAmountBani = isPartialAdvance ? netToPay.toString(10) : invoice.remainingBani;
  const hasContradictions = (inspection?.contradictions.length ?? 0) > 0;
  const exceedsPortal4Mb =
    inspection !== null && !inspection.wasDownscaled && inspection.sizeBytes > 4_194_304;

  const canCommit =
    inspection !== null &&
    !exceedsPortal4Mb &&
    (!inspection.requiresVisualConfirmation || visualConfirmed) &&
    (!hasContradictions || contradictionOverride) &&
    !committing;

  const fileName = inspection?.sourcePath.split(/[\\/]/).pop() ?? '';

  return (
    <div className="col" style={{ gap: 16 }}>
      {/* Invoice summary header */}
      <div className="card card-padded">
        <div className="row-between" style={{ alignItems: 'flex-start', gap: 12 }}>
          <div>
            <div className="kv-label">{invoice.locationName}</div>
            <div style={{ fontSize: 16, fontWeight: 600, marginTop: 2 }}>
              {invoice.providerName}
            </div>
            <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', marginTop: 2 }}>
              Factura <strong className="num">{invoice.invoiceNumber}</strong> · Emisă{' '}
              <span className="num">{invoice.issueDate}</span>
            </div>
          </div>
          <div style={{ textAlign: 'right', flexShrink: 0 }}>
            <div className="num" style={{ fontSize: 20, fontWeight: 700 }}>
              {formatRon(displayAmountBani)}
            </div>
            {isPartialAdvance ? (
              <div className="num" style={{ fontSize: 11.5, color: 'var(--accent)', marginTop: 2 }}>
                din {formatRon(invoice.remainingBani)} · {formatRon(advanceCovered)} acoperit din avans
              </div>
            ) : null}
          </div>
        </div>
      </div>

      {/* File picker zone */}
      <div
        className="card card-padded"
        style={{
          borderStyle: 'dashed',
          borderColor: inspection ? 'var(--accent-border)' : 'var(--border-strong)',
          textAlign: 'center'
        }}
      >
        <div className="col" style={{ alignItems: 'center', gap: 10 }}>
          <div className="empty-icon">
            <FileUp size={22} strokeWidth={1.6} />
          </div>
          <div>
            <div style={{ fontWeight: 600, fontSize: 14.5 }}>
              {inspection
                ? `Fișier selectat: ${fileName}`
                : 'Alege dovada de plată (PDF sau imagine din BCR George)'}
            </div>
            <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', marginTop: 3 }}>
              Fișierul este copiat imediat în arhiva ta locală de dovezi și verificat înainte de
              încărcare pe portal (limită 4 MB).
            </div>
          </div>

          {isDemoMode && onDemoPickVariant ? (
            <div className="row" style={{ flexWrap: 'wrap', justifyContent: 'center', gap: 8 }}>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => {
                  setVisualConfirmed(false);
                  setContradictionOverride(false);
                  onDemoPickVariant('valid');
                }}
              >
                <Sparkles size={13} />
                Demo: Dovadă George validă
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => {
                  setVisualConfirmed(false);
                  setContradictionOverride(false);
                  onDemoPickVariant('raster');
                }}
              >
                <Eye size={13} />
                Demo: Dovadă mobil (imagine)
              </button>
              <button
                type="button"
                className="btn btn-amber btn-sm"
                onClick={() => {
                  setVisualConfirmed(false);
                  setContradictionOverride(false);
                  onDemoPickVariant('contradiction');
                }}
              >
                <AlertTriangle size={13} />
                Demo: Fișier greșit (sumă diferită)
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="btn btn-primary"
              disabled={inspecting}
              onClick={() => {
                setVisualConfirmed(false);
                setContradictionOverride(false);
                void onPickFile();
              }}
            >
              <FileText size={15} />
              {inspecting
                ? 'Se verifică fișierul…'
                : inspection
                  ? 'Alege alt fișier'
                  : 'Alege dovada din calculator'}
            </button>
          )}
        </div>
      </div>

      {/* Inspection results */}
      {inspection ? (
        <div className="col" style={{ gap: 12 }}>
          {/* Size & downscale note */}
          <div className="row-between" style={{ padding: '0 4px', fontSize: 12.5 }}>
            <span style={{ color: 'var(--text-secondary)' }}>
              Dimensiune: <strong className="num">{formatFileSize(inspection.sizeBytes)}</strong>
              {inspection.wasDownscaled
                ? ' · Imagine optimizată automat sub limita de 4 MB'
                : ''}
            </span>
            {inspection.hasTextLayer && !hasContradictions && !exceedsPortal4Mb ? (
              <span className="pill pill-green">
                <CheckCircle2 size={12} /> Date confirmate în dovadă
              </span>
            ) : null}
          </div>

          {/* > 4 MB hard block */}
          {exceedsPortal4Mb ? (
            <div className="callout callout-red">
              <ShieldAlert size={19} color="var(--red)" style={{ marginTop: 2, flexShrink: 0 }} />
              <div className="callout-body">
                <div className="callout-title">
                  Fișierul depășește limita portalului de 4 MB
                </div>
                <div className="callout-text">
                  Fișierul ales are <strong className="num">{formatFileSize(inspection.sizeBytes)}</strong>.
                  Descarcă dovada PDF direct din aplicația BCR George sau alege un fișier mai mic.
                </div>
              </div>
            </div>
          ) : null}

          {/* LOUD Contradiction Warning (wrong PDF picked from Downloads!) */}
          {hasContradictions ? (
            <div className="callout callout-red">
              <ShieldAlert size={20} color="var(--red)" style={{ marginTop: 2, flexShrink: 0 }} />
              <div className="callout-body">
                <div className="callout-title">
                  Atenție — fișierul ales pare să fie pentru o altă factură!
                </div>
                <ul style={{ margin: '6px 0 10px', paddingLeft: 18, color: 'var(--text-primary)' }}>
                  {inspection.contradictions.map((c, idx) => (
                    <li key={idx} style={{ marginBottom: 4 }}>
                      {c}
                    </li>
                  ))}
                </ul>
                <label className="row" style={{ alignItems: 'flex-start', cursor: 'pointer', gap: 8 }}>
                  <input
                    type="checkbox"
                    className="checkbox"
                    checked={contradictionOverride}
                    onChange={(e) => setContradictionOverride(e.target.checked)}
                    style={{ marginTop: 2 }}
                  />
                  <span style={{ fontSize: 12.5, fontWeight: 500 }}>
                    Am verificat personal fișierul și confirm dovada transferului de{' '}
                    <strong className="num">{formatRon(displayAmountBani)}</strong> pentru factura{' '}
                    <strong>{invoice.invoiceNumber}</strong>
                    {isPartialAdvance ? (
                      <>
                        {' '}
                        <span style={{ color: 'var(--text-secondary)', fontWeight: 400 }}>
                          (din <span className="num">{formatRon(invoice.remainingBani)}</span> ·{' '}
                          <span className="num">{formatRon(advanceCovered)}</span> acoperit din avans)
                        </span>
                      </>
                    ) : null}
                    .
                  </span>
                </label>
              </div>
            </div>
          ) : null}

          {/* Visual Preview for Raster Mobile PDFs / Images (no text layer) */}
          {!inspection.hasTextLayer ? (
            <div className="col" style={{ gap: 10 }}>
              <div className="callout callout-amber">
                <Eye size={18} color="var(--amber)" style={{ marginTop: 2, flexShrink: 0 }} />
                <div className="callout-body">
                  <div className="callout-title">
                    Dovadă în format imagine (fără text citibil automat)
                  </div>
                  <div className="callout-text">
                    Dovezile descărcate din aplicația mobilă George sunt salvate ca imagine. Verifică
                    vizual suma și beneficiarul mai jos înainte de încărcare.
                  </div>
                </div>
              </div>

              {inspection.previewDataUrl ? (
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
                  Confirm dovada transferului de{' '}
                  <strong className="num">{formatRon(displayAmountBani)}</strong> pentru factura{' '}
                  <strong>{invoice.invoiceNumber}</strong>
                  {isPartialAdvance ? (
                    <>
                      {' '}
                      <span style={{ color: 'var(--text-secondary)' }}>
                        (din <span className="num">{formatRon(invoice.remainingBani)}</span> ·{' '}
                        <span className="num">{formatRon(advanceCovered)}</span> acoperit din avans)
                      </span>
                    </>
                  ) : null}{' '}
                  pentru <strong>{invoice.locationName}</strong>.
                </span>
              </label>
            </div>
          ) : null}

          {/* Personal location wall notice OR optional skip WhatsApp */}
          {isPersonal ? (
            <div className="callout callout-blue">
              <div className="callout-body">
                <div className="callout-title">Locație personală — fără trimitere la casier</div>
                <div className="callout-text">
                  Dovada va fi salvată local și încărcată pe portal, fără a trimite mesaj pe
                  WhatsApp niciunui casier.
                </div>
              </div>
            </div>
          ) : (
            <label
              className="row"
              style={{ padding: '4px 2px', cursor: 'pointer', gap: 8, fontSize: 13 }}
            >
              <input
                type="checkbox"
                className="checkbox"
                checked={skipWhatsApp}
                onChange={(e) => setSkipWhatsApp(e.target.checked)}
              />
              <span style={{ color: 'var(--text-secondary)' }}>
                Încarcă doar pe portal (fără trimitere WhatsApp acum)
              </span>
            </label>
          )}
        </div>
      ) : null}

      {/* Secondary escape hatch: already uploaded on portal */}
      {!isPersonal && (invoice.isPaid || invoice.documentsBlobId !== null) ? (
        <div className="card" style={{ padding: '12px 16px' }}>
          <div className="row-between" style={{ gap: 12, flexWrap: 'wrap' }}>
            <div>
              <div style={{ fontSize: 13.5, fontWeight: 600 }}>
                Dovada este deja încărcată pe portal?
              </div>
              <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                {isPartialAdvance ? (
                  <>
                    Poți sări peste încărcare și să trimiți direct dovada transferului de{' '}
                    <strong className="num">{formatRon(displayAmountBani)}</strong> (din{' '}
                    <span className="num">{formatRon(invoice.remainingBani)}</span> ·{' '}
                    <span className="num">{formatRon(advanceCovered)}</span> acoperit din avans)
                    către casier.
                  </>
                ) : (
                  'Poți sări peste încărcare și să trimiți direct dovada către casier.'
                )}
              </div>
            </div>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={committing}
              onClick={() => void onPortalAlreadyPaidCashierOnly()}
            >
              Trimite doar casierului
            </button>
          </div>
        </div>
      ) : null}

      {/* Footer buttons */}
      <div className="row-between" style={{ paddingTop: 4 }}>
        <button type="button" className="btn btn-secondary" onClick={onCancel}>
          Anulează
        </button>
        <button
          type="button"
          className="btn btn-primary btn-lg"
          disabled={!canCommit}
          onClick={() =>
            void onCommit({
              visualConfirmed,
              contradictionOverrideConfirmed: contradictionOverride,
              skipPortalUploadIfAlreadyDone: false,
              skipWhatsApp: isPersonal || skipWhatsApp
            })
          }
        >
          {committing
            ? 'Se încarcă pe portal…'
            : isPersonal || skipWhatsApp
              ? 'Încarcă dovada pe portal'
              : 'Încarcă pe portal și continuă la WhatsApp'}
        </button>
      </div>
    </div>
  );
};
