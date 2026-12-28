import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  CloudDownload,
  RefreshCw,
  X
} from 'lucide-react';
import { formatRon } from '@shared/money';
import type {
  PortalHistoryImportPreview,
  PortalHistoryImportProgressEvent,
  PortalHistoryImportResult,
  PortalHistoryScope
} from '@shared/types';
import { formatRoDate, splitFriendlyError } from '@renderer/src/utils/formatters';

interface PortalHistoryImportModalProps {
  localProofRetentionDays: number;
  isDemoMode: boolean;
  progress: PortalHistoryImportProgressEvent | null;
  onPreview: (scope: PortalHistoryScope) => Promise<PortalHistoryImportPreview>;
  onCommit: (input: {
    scope: PortalHistoryScope;
    downloadLocalPdfs: boolean;
  }) => Promise<PortalHistoryImportResult>;
  onClose: () => void;
}

const SCOPE_OPTIONS: ReadonlyArray<{ value: PortalHistoryScope; label: string }> = [
  { value: 'all', label: 'Toate' },
  { value: 'current_year', label: 'Anul curent' },
  { value: 'last_12_months', label: 'Ultimele 12 luni' }
];

export const PortalHistoryImportModal: React.FC<PortalHistoryImportModalProps> = ({
  localProofRetentionDays,
  isDemoMode,
  progress,
  onPreview,
  onCommit,
  onClose
}) => {
  const [scope, setScope] = useState<PortalHistoryScope>('all');
  const [preview, setPreview] = useState<PortalHistoryImportPreview | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(true);
  const [downloadLocalPdfs, setDownloadLocalPdfs] = useState(false);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<PortalHistoryImportResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setLoadingPreview(true);
    setError(null);
    onPreview(scope)
      .then((next) => {
        if (!active) return;
        setPreview(next);
        if (next.downloadableMissingLocalCount === 0) {
          setDownloadLocalPdfs(false);
        }
      })
      .catch((err) => {
        if (!active) return;
        setError(
          splitFriendlyError(
            err,
            'Nu am putut analiza plățile disponibile în platformă.'
          ).messageRo
        );
      })
      .finally(() => {
        if (active) setLoadingPreview(false);
      });
    return () => {
      active = false;
    };
  }, [onPreview, scope]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !running) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, running]);

  const canCommit =
    !loadingPreview &&
    !running &&
    preview !== null &&
    (preview.newToImportCount > 0 ||
      (downloadLocalPdfs && preview.downloadableMissingLocalCount > 0));

  const primaryLabel = (() => {
    if (running) return 'Se importă…';
    if (!preview) return 'Importă';
    if (preview.newToImportCount > 0 && downloadLocalPdfs) {
      return 'Importă și descarcă dovezi';
    }
    if (preview.newToImportCount > 0) {
      return `Importă ${preview.newToImportCount} ${preview.newToImportCount === 1 ? 'plată' : 'plăți'}`;
    }
    if (downloadLocalPdfs && preview.downloadableMissingLocalCount > 0) {
      return `Descarcă ${preview.downloadableMissingLocalCount} ${preview.downloadableMissingLocalCount === 1 ? 'dovadă' : 'dovezi'} local`;
    }
    return 'Nimic nou de importat';
  })();

  const progressPct =
    progress && progress.total > 0
      ? Math.min(100, Math.round((progress.current / progress.total) * 100))
      : progress?.stage === 'linking'
        ? 25
        : 0;

  async function handleCommit() {
    if (!canCommit) return;
    setRunning(true);
    setError(null);
    try {
      const res = await onCommit({ scope, downloadLocalPdfs });
      setResult(res);
    } catch (err) {
      setError(
        splitFriendlyError(
          err,
          'Importul plăților din platformă a întâmpinat o eroare.'
        ).messageRo
      );
    } finally {
      setRunning(false);
    }
  }

  return (
    <div
      className="sheet-backdrop"
      onClick={() => {
        if (!running) onClose();
      }}
    >
      <div
        className="sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="portal-history-import-title"
        style={{ maxWidth: 560 }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="sheet-header">
          <div style={{ minWidth: 0 }}>
            <h2 id="portal-history-import-title" className="sheet-title">
              Importă din platformă
            </h2>
            <p className="sheet-subtitle">
              Creează legătura în Istoric și Dovezi pentru plățile deja achitate pe
              muntenia.e-utilitati.ro.
            </p>
          </div>
          <button
            type="button"
            className="icon-btn"
            disabled={running}
            onClick={onClose}
            aria-label="Închide"
          >
            <X size={16} />
          </button>
        </div>

        <div className="sheet-body col" style={{ gap: 16 }}>
          {result ? (
            <div className="col" style={{ gap: 14 }}>
              <div className="callout callout-green" style={{ padding: '14px 16px' }}>
                <CheckCircle2
                  size={19}
                  color="var(--green)"
                  style={{ marginTop: 1, flexShrink: 0 }}
                />
                <div className="callout-body">
                  <div className="callout-title">Import finalizat cu succes</div>
                  <div className="callout-text" style={{ marginTop: 4 }}>
                    <strong className="num">{result.importedCount}</strong>{' '}
                    {result.importedCount === 1 ? 'plată nouă legată' : 'plăți noi legate'} în
                    istoric
                    {result.downloadedLocalPdfCount > 0 ? (
                      <>
                        {' '}
                        · <strong className="num">{result.downloadedLocalPdfCount}</strong> dovezi
                        PDF salvate local
                      </>
                    ) : null}
                    {result.alreadyExistedCount > 0 ? (
                      <>
                        {' '}
                        · <span className="num">{result.alreadyExistedCount}</span> existau deja
                      </>
                    ) : null}
                    .
                  </div>
                </div>
              </div>

              {result.downloadFailedCount > 0 ? (
                <div className="callout callout-amber" style={{ padding: '12px 14px' }}>
                  <AlertTriangle
                    size={16}
                    color="var(--amber)"
                    style={{ marginTop: 2, flexShrink: 0 }}
                  />
                  <div className="callout-body">
                    <div className="callout-title">
                      <span className="num">{result.downloadFailedCount}</span> dovezi nu s-au
                      putut descărca local
                    </div>
                    <div className="callout-text" style={{ fontSize: 12.5 }}>
                      Legăturile rămân salvate în istoric și pot fi deschise oricând de pe portal.
                    </div>
                    {result.downloadWarnings.length > 0 ? (
                      <ul
                        style={{
                          margin: '6px 0 0',
                          paddingLeft: 18,
                          fontSize: 12,
                          color: 'var(--text-secondary)'
                        }}
                      >
                        {result.downloadWarnings.slice(0, 5).map((w, idx) => (
                          <li key={idx}>{w}</li>
                        ))}
                      </ul>
                    ) : null}
                  </div>
                </div>
              ) : null}
            </div>
          ) : (
            <>
              {/* Scope Selector */}
              <div className="row-between" style={{ gap: 10, flexWrap: 'wrap' }}>
                <span style={{ fontSize: 13, fontWeight: 500, color: 'var(--text-secondary)' }}>
                  Perioadă facturi
                </span>
                <div className="segmented" role="group" aria-label="Perioada de import">
                  {SCOPE_OPTIONS.map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      disabled={running}
                      className={`segmented-btn ${scope === opt.value ? 'active' : ''}`}
                      onClick={() => setScope(opt.value)}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Summary Metrics */}
              {loadingPreview ? (
                <div className="portal-import-stats">
                  <div className="portal-import-stat" style={{ gridColumn: '1 / -1' }}>
                    <span className="row" style={{ gap: 8, color: 'var(--text-secondary)', fontSize: 13 }}>
                      <RefreshCw size={14} className="spin" /> Se analizează plățile din platformă…
                    </span>
                  </div>
                </div>
              ) : preview ? (
                <div className="col" style={{ gap: 8 }}>
                  <div className="portal-import-stats">
                    <div className="portal-import-stat">
                      <span
                        className="portal-import-stat-value num"
                        style={{
                          color:
                            preview.newToImportCount > 0 ? 'var(--accent)' : 'var(--text-primary)'
                        }}
                      >
                        {preview.newToImportCount}
                      </span>
                      <span className="portal-import-stat-label">Plăți noi</span>
                    </div>
                    <div className="portal-import-stat">
                      <span className="portal-import-stat-value num">
                        {preview.withProofBlobCount}
                      </span>
                      <span className="portal-import-stat-label">Cu dovadă pe portal</span>
                    </div>
                    <div className="portal-import-stat">
                      <span className="portal-import-stat-value num">
                        {preview.alreadyInHistoryCount}
                      </span>
                      <span className="portal-import-stat-label">Deja în istoric</span>
                    </div>
                  </div>

                  <div
                    style={{
                      fontSize: 12.5,
                      color: 'var(--text-secondary)',
                      padding: '0 2px'
                    }}
                  >
                    {preview.newToImportCount > 0 ? (
                      <>
                        Total:{' '}
                        <strong className="num" style={{ color: 'var(--text-primary)' }}>
                          {formatRon(preview.totalAmountBani)}
                        </strong>{' '}
                        · <span className="num">{preview.churchesCount}</span>{' '}
                        {preview.churchesCount === 1 ? 'biserică' : 'biserici'}
                        {preview.oldestIssueDate && preview.newestIssueDate ? (
                          <>
                            {' '}
                            ·{' '}
                            <span className="num">
                              {formatRoDate(preview.oldestIssueDate)} –{' '}
                              {formatRoDate(preview.newestIssueDate)}
                            </span>
                          </>
                        ) : null}
                      </>
                    ) : (
                      'Toate plățile din această perioadă sunt deja în istoric.'
                    )}
                  </div>
                </div>
              ) : null}

              {/* Modular Storage Option */}
              <div className="portal-import-storage-card">
                <div className="row" style={{ gap: 11, alignItems: 'flex-start' }}>
                  <div className="onboard-loc-icon" aria-hidden="true" style={{ marginTop: 1 }}>
                    <CloudDownload size={16} strokeWidth={1.8} />
                  </div>
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ fontSize: 13.5, fontWeight: 600, color: 'var(--text-primary)' }}>
                      Mod rapid (implicit — 0 MB pe disc)
                    </div>
                    <div
                      style={{
                        fontSize: 12.5,
                        lineHeight: 1.42,
                        color: 'var(--text-secondary)',
                        marginTop: 2
                      }}
                    >
                      Detaliile fiecărei plăți apar imediat în Istoric, iar dovada PDF se deschide
                      la cerere direct de pe platformă.
                    </div>
                  </div>
                </div>

                <label
                  className={`portal-import-checkbox-row ${
                    running || (preview?.downloadableMissingLocalCount ?? 0) === 0
                      ? 'disabled'
                      : ''
                  }`}
                >
                  <input
                    type="checkbox"
                    className="checkbox"
                    checked={downloadLocalPdfs}
                    disabled={running || (preview?.downloadableMissingLocalCount ?? 0) === 0}
                    onChange={(e) => setDownloadLocalPdfs(e.target.checked)}
                    style={{ marginTop: 2 }}
                  />
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)' }}>
                      Descarcă și copiile PDF local pe calculator
                    </div>
                    <div
                      style={{
                        fontSize: 12.25,
                        lineHeight: 1.4,
                        color: 'var(--text-secondary)',
                        marginTop: 2
                      }}
                    >
                      {(preview?.downloadableMissingLocalCount ?? 0) > 0 ? (
                        <>
                          Salvează{' '}
                          <span className="num">{preview!.downloadableMissingLocalCount}</span>{' '}
                          {preview!.downloadableMissingLocalCount === 1
                            ? 'dovadă disponibilă'
                            : 'dovezi disponibile'}{' '}
                          în folderul Dovezi (An / Biserică / Lună).
                        </>
                      ) : (
                        'Nu există dovezi noi de descărcat pentru această perioadă.'
                      )}
                    </div>
                    {downloadLocalPdfs && localProofRetentionDays > 0 ? (
                      <div
                        style={{
                          fontSize: 11.75,
                          color: 'var(--text-tertiary)',
                          marginTop: 4
                        }}
                      >
                        Reține: auto-curățarea locală din Setări ({localProofRetentionDays} zile) se
                        aplică și copiilor descărcate.
                      </div>
                    ) : null}
                  </div>
                </label>
              </div>

              {isDemoMode ? (
                <div style={{ fontSize: 12, color: 'var(--text-tertiary)', padding: '0 2px' }}>
                  Mod demonstrativ: se creează legături locale fictive fără apeluri către portal.
                </div>
              ) : null}

              {/* Progress Bar */}
              {running && progress ? (
                <div className="col" style={{ gap: 6 }}>
                  <div className="row-between" style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                    <span>{progress.messageRo}</span>
                    {progress.stage === 'downloading' && progress.total > 0 ? (
                      <span className="num">
                        {progress.current} / {progress.total}
                      </span>
                    ) : null}
                  </div>
                  <div className="portal-import-progress-track">
                    <div
                      className="portal-import-progress-fill"
                      style={{ width: `${progressPct}%` }}
                    />
                  </div>
                </div>
              ) : null}

              {error ? (
                <div className="callout callout-amber" style={{ padding: '10px 13px' }}>
                  <AlertTriangle
                    size={15}
                    color="var(--amber)"
                    style={{ marginTop: 2, flexShrink: 0 }}
                  />
                  <div className="callout-text" style={{ fontSize: 12.5 }}>
                    {error}
                  </div>
                </div>
              ) : null}
            </>
          )}
        </div>

        <div className="sheet-footer">
          {result ? (
            <button type="button" className="btn btn-primary" onClick={onClose}>
              Gata
            </button>
          ) : (
            <>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={running}
                onClick={onClose}
              >
                Anulează
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={!canCommit}
                onClick={() => void handleCommit()}
              >
                {running ? <RefreshCw size={14} className="spin" /> : <CloudDownload size={14} />}
                {primaryLabel}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
