/**
 * Modular UI panels for FacturiScreen advance workflows:
 * - `<AdvanceSummaryStrip />`: permanent calm strip of active/low/exhausted advance pills
 *   opening the exact source card via `focusSourceId`.
 * - `<PendingPortalProofsPanel />`: unmistakable panel for 100%-advance-covered invoices
 *   that still need a proof document uploaded on the portal (independent of `De plată` / `De rezolvat`).
 */

import React from 'react';
import { FileUp, Wallet } from 'lucide-react';
import { getInvoiceAdvanceCoveredBani } from '@shared/advance';
import { formatRon } from '@shared/money';
import type { InvoiceRecord } from '@shared/types';
import {
  isAdvanceFullyCoveredMissingPortalProof,
  type AdvanceStripSourceItem
} from '@renderer/src/utils/advance-helpers';
import { formatRoDate } from '@renderer/src/utils/formatters';

export interface OpenAdvanceSourceTarget {
  portalAccountId: string;
  consumptionId: string;
  locationName: string;
  focusSourceId: string;
}

export interface AdvanceSummaryStripProps {
  items: readonly AdvanceStripSourceItem[];
  onOpenSource: (target: OpenAdvanceSourceTarget) => void;
}

export const AdvanceSummaryStrip: React.FC<AdvanceSummaryStripProps> = ({
  items,
  onOpenSource
}) => {
  if (items.length === 0) return null;

  return (
    <div
      className="facturi-advance-strip"
      role="region"
      aria-label="Solduri avans disponibile"
    >
      {items.map(({ source: s, isExhausted, isLow, remainingBani, oldestUnpaidInvoice }) => {
        const title = isExhausted
          ? 'Avans epuizat — deschide această sursă pentru a confirma un nou tabel sau a o arhiva'
          : isLow && oldestUnpaidInvoice
            ? `Sold redus (sub factura ${oldestUnpaidInvoice.invoiceNumber}) — deschide această sursă de avans`
            : isLow
              ? 'Sold redus — deschide această sursă de avans'
              : 'Deschide fișa acestei surse de avans';

        return (
          <button
            key={s.id}
            type="button"
            className={`facturi-advance-pill ${
              isExhausted ? 'is-exhausted' : isLow ? 'is-low' : ''
            }`}
            title={title}
            data-source-id={s.id}
            onClick={() =>
              onOpenSource({
                portalAccountId: s.portalAccountId,
                consumptionId: s.consumptionId,
                locationName: s.locationName,
                focusSourceId: s.id
              })
            }
          >
            <Wallet size={13} />
            <span className="facturi-advance-pill-text">
              {isExhausted ? 'Avans' : 'Disponibil din avans'} · {s.locationName}
              {s.providerName ? ` (${s.providerName})` : ''}:{' '}
              {isExhausted ? (
                <strong>epuizat</strong>
              ) : (
                <>
                  <strong className="num">{formatRon(remainingBani)}</strong>
                  {isLow ? ' · aproape epuizat' : ''}
                </>
              )}
            </span>
          </button>
        );
      })}
    </div>
  );
};

export interface PendingPortalProofsPanelProps {
  invoices: readonly InvoiceRecord[];
  onUploadProof: (invoice: InvoiceRecord) => void;
  onFocusInvoice?: (invoice: InvoiceRecord) => void;
}

export const PendingPortalProofsPanel: React.FC<PendingPortalProofsPanelProps> = ({
  invoices,
  onUploadProof,
  onFocusInvoice
}) => {
  const pendingInvoices = invoices.filter((inv) => isAdvanceFullyCoveredMissingPortalProof(inv));
  if (pendingInvoices.length === 0) return null;

  return (
    <section
      className="card"
      role="region"
      aria-label={`De încărcat pe portal (${pendingInvoices.length})`}
      style={{
        padding: '14px 16px',
        borderColor: 'var(--accent-border)',
        background: 'var(--bg-card)'
      }}
    >
      <div className="col" style={{ gap: 10 }}>
        <div className="row-between" style={{ gap: 12, flexWrap: 'wrap', alignItems: 'center' }}>
          <div className="row" style={{ gap: 10, alignItems: 'center' }}>
            <div
              style={{
                width: 30,
                height: 30,
                borderRadius: 9,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                background: 'var(--accent-soft)',
                color: 'var(--accent)',
                flexShrink: 0
              }}
            >
              <FileUp size={15} />
            </div>
            <div>
              <div style={{ fontSize: 14, fontWeight: 650, color: 'var(--text-primary)' }}>
                De încărcat pe portal ({pendingInvoices.length})
              </div>
              <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', marginTop: 1 }}>
                Acoperite din avans — fără transfer bancar nou
              </div>
            </div>
          </div>
          <span className="pill pill-blue" style={{ fontSize: 11.5 }}>
            0,00 RON prin bancă
          </span>
        </div>

        <div className="col" style={{ gap: 8 }}>
          {pendingInvoices.map((inv) => {
            const coveredBani = getInvoiceAdvanceCoveredBani(inv);
            return (
              <div
                key={inv.id}
                className="row-between"
                style={{
                  gap: 12,
                  flexWrap: 'wrap',
                  padding: '9px 12px',
                  borderRadius: 10,
                  border: '1px solid var(--border-hairline)',
                  background: 'var(--bg-subtle)'
                }}
              >
                <div style={{ minWidth: 0, flex: '1 1 240px' }}>
                  <div
                    style={{
                      fontSize: 13.5,
                      fontWeight: 600,
                      color: 'var(--text-primary)',
                      display: 'flex',
                      alignItems: 'center',
                      gap: 6,
                      flexWrap: 'wrap'
                    }}
                  >
                    {onFocusInvoice ? (
                      <button
                        type="button"
                        onClick={() => onFocusInvoice(inv)}
                        style={{
                          appearance: 'none',
                          border: 0,
                          background: 'transparent',
                          padding: 0,
                          font: 'inherit',
                          color: 'inherit',
                          cursor: 'pointer',
                          textAlign: 'left'
                        }}
                      >
                        {inv.locationName}
                      </button>
                    ) : (
                      <span>{inv.locationName}</span>
                    )}
                    <span style={{ color: 'var(--text-tertiary)', fontWeight: 400 }}>·</span>
                    <span style={{ color: 'var(--text-secondary)', fontWeight: 500 }}>
                      {inv.providerName}
                    </span>
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 2 }}>
                    Factura <strong className="num">{inv.invoiceNumber}</strong>
                    {inv.issueDate ? (
                      <>
                        {' '}
                        · Emisă <span className="num">{formatRoDate(inv.issueDate)}</span>
                      </>
                    ) : null}{' '}
                    · <strong className="num">{formatRon(coveredBani)}</strong> acoperită din avans
                  </div>
                </div>

                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => onUploadProof(inv)}
                  style={{ flexShrink: 0 }}
                >
                  <FileUp size={13} />
                  Încarcă dovada pe portal
                </button>
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
};
