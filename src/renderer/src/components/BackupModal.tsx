import React, { useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Download,
  FileArchive,
  Lock,
  RefreshCw,
  ShieldCheck,
  Upload,
  X
} from 'lucide-react';
import type {
  BackupExportResult,
  BackupImportPreview,
  BackupImportSummary,
  BackupMode
} from '@shared/types';
import { formatRoDateTime, splitFriendlyError } from '@renderer/src/utils/formatters';

interface BackupModalProps {
  mode: 'export' | 'import';
  onClose: () => void;
  onExport: (passphrase: string, backupMode: BackupMode) => Promise<BackupExportResult>;
  onPreviewImport: (passphrase: string) => Promise<BackupImportPreview>;
  onImport: (passphrase: string, previewToken?: string) => Promise<BackupImportSummary>;
  onTriggerPostRestoreSync?: () => void;
}

export const BackupModal: React.FC<BackupModalProps> = ({
  mode,
  onClose,
  onExport,
  onPreviewImport,
  onImport,
  onTriggerPostRestoreSync
}) => {
  const [passphrase, setPassphrase] = useState('');
  const [confirmPassphrase, setConfirmPassphrase] = useState('');
  const [exportBackupMode, setExportBackupMode] = useState<BackupMode>('full');
  const [busy, setBusy] = useState(false);
  const [errorRo, setErrorRo] = useState<string | null>(null);
  const [exportResult, setExportResult] = useState<BackupExportResult | null>(null);
  const [importPreview, setImportPreview] = useState<BackupImportPreview | null>(null);
  const [importSummary, setImportSummary] = useState<BackupImportSummary | null>(null);

  const isExport = mode === 'export';
  const passphraseValid = passphrase.length >= 8;
  const matchesConfirm = !isExport || passphrase === confirmPassphrase;
  const canSubmitStep1 = passphraseValid && matchesConfirm && !busy;

  async function handleStep1Submit(e: React.FormEvent) {
    e.preventDefault();
    if (!canSubmitStep1) return;
    setBusy(true);
    setErrorRo(null);
    try {
      if (isExport) {
        const res = await onExport(passphrase, exportBackupMode);
        if (!res.cancelled) setExportResult(res);
      } else {
        const preview = await onPreviewImport(passphrase);
        if (!preview.cancelled) {
          setImportPreview(preview);
        }
      }
    } catch (err) {
      setErrorRo(
        splitFriendlyError(
          err,
          isExport
            ? 'Nu am putut salva copia de siguranță. Încearcă din nou.'
            : 'Parola nu se potrivește sau fișierul de backup nu este valid.'
        ).messageRo
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleConfirmRestore() {
    if (!importPreview || busy) return;
    setBusy(true);
    setErrorRo(null);
    try {
      const res = await onImport(passphrase, importPreview.previewToken);
      if (!res.cancelled) {
        setImportSummary(res);
        setImportPreview(null);
      }
    } catch (err) {
      setErrorRo(
        splitFriendlyError(
          err,
          'Restaurarea nu a putut fi finalizată. Datele tale actuale au rămas neschimbate.'
        ).messageRo
      );
    } finally {
      setBusy(false);
    }
  }

  const modalTitle = isExport
    ? 'Exportă copie de siguranță criptată'
    : importSummary
      ? 'Raport al restaurării'
      : importPreview
        ? 'Previzualizare restaurare backup'
        : 'Importă copie de siguranță';

  const modalSubtitle = isExport
    ? 'Salvează bisericile, casierii, istoricul și dovezile PDF într-un fișier protejat.'
    : importSummary
      ? 'Rezumatul exact al datelor și dovezilor restaurate.'
      : importPreview
        ? 'Verifică ce se va adăuga sau proteja înainte să modificăm datele locale.'
        : 'Îmbină datele în siguranță, păstrând automat o copie a istoricului actual.';

  return (
    <div
      className="sheet-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="backup-modal-title"
    >
      <div className={`sheet ${importPreview || importSummary || exportResult ? '' : 'sheet-sm'}`}>
        <div className="sheet-header">
          <div>
            <h2 id="backup-modal-title" className="sheet-title">
              {modalTitle}
            </h2>
            <p className="sheet-subtitle">{modalSubtitle}</p>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Închide">
            <X size={18} />
          </button>
        </div>

        {/* ===================== EXPORT RESULT ===================== */}
        {exportResult ? (
          <>
            <div className="sheet-body">
              <div className="callout callout-green">
                <CheckCircle2 size={20} color="var(--green)" style={{ marginTop: 2, flexShrink: 0 }} />
                <div className="callout-body">
                  <div className="callout-title">Copie de siguranță salvată</div>
                  <div className="callout-text">
                    {exportResult.mode === 'metadata_only'
                      ? 'Backup rapid (doar setări și istoric)'
                      : 'Backup complet (date + dovezi PDF)'}{' '}
                    · Format v{exportResult.formatVersion ?? 2}
                  </div>
                </div>
              </div>

              <div className="card card-padded">
                <div className="kv-grid">
                  <div>
                    <div className="kv-label">Biserici / locații</div>
                    <div className="kv-value num">{exportResult.locationCount}</div>
                  </div>
                  <div>
                    <div className="kv-label">Plăți în istoric</div>
                    <div className="kv-value num">{exportResult.recordCount}</div>
                  </div>
                  <div>
                    <div className="kv-label">Dovezi PDF incluse</div>
                    <div className="kv-value num">{exportResult.documentsIncluded ?? 0}</div>
                  </div>
                  <div>
                    <div className="kv-label">Dovezi lipsă / deteriorate</div>
                    <div className="kv-value num">
                      {(exportResult.documentsMissing ?? 0) + (exportResult.documentsCorrupted ?? 0)}
                    </div>
                  </div>
                </div>
              </div>

              {(exportResult.documentsMissing ?? 0) > 0 ||
              (exportResult.documentsCorrupted ?? 0) > 0 ||
              (exportResult.warnings && exportResult.warnings.length > 0) ? (
                <div className="callout callout-amber">
                  <AlertTriangle size={18} color="var(--amber)" style={{ marginTop: 2, flexShrink: 0 }} />
                  <div className="callout-body">
                    <div className="callout-title">Observații la export</div>
                    <ul style={{ margin: '5px 0 0', paddingLeft: 18, fontSize: 12.5 }}>
                      {(exportResult.documentsMissing ?? 0) > 0 ? (
                        <li>
                          <strong className="num">{exportResult.documentsMissing}</strong> dovezi nu au
                          mai fost găsite pe disc și nu au putut fi incluse.
                        </li>
                      ) : null}
                      {(exportResult.documentsCorrupted ?? 0) > 0 ? (
                        <li>
                          <strong className="num">{exportResult.documentsCorrupted}</strong> fișiere nu
                          au trecut verificarea de integritate și au fost omise preventiv.
                        </li>
                      ) : null}
                      {(exportResult.warnings ?? []).map((w, idx) => (
                        <li key={idx}>{w}</li>
                      ))}
                    </ul>
                  </div>
                </div>
              ) : null}
            </div>

            <div className="sheet-footer">
              <span className="row" style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                <Lock size={13} /> Fără parole bancare în fișier
              </span>
              <button type="button" className="btn btn-primary" onClick={onClose}>
                Închide
              </button>
            </div>
          </>
        ) : /* ===================== IMPORT REPORT ===================== */
        importSummary ? (
          <>
            <div className="sheet-body">
              <div className="callout callout-green">
                <CheckCircle2 size={20} color="var(--green)" style={{ marginTop: 2, flexShrink: 0 }} />
                <div className="callout-body">
                  <div className="callout-title">Restaurare finalizată cu succes</div>
                  <div className="callout-text">
                    {importSummary.safetySnapshotPath
                      ? 'Am salvat automat o copie de siguranță a istoricului tău anterior înainte de îmbinare.'
                      : 'Datele au fost îmbinate în siguranță.'}
                  </div>
                </div>
              </div>

              <div className="card card-padded">
                <div className="kv-grid">
                  <div>
                    <div className="kv-label">Locații actualizate</div>
                    <div className="kv-value num">{importSummary.locationsMerged}</div>
                  </div>
                  <div>
                    <div className="kv-label">Plăți adăugate / actualizate</div>
                    <div className="kv-value num">
                      {importSummary.transfersInserted} / {importSummary.transfersUpdated}
                    </div>
                  </div>
                  <div>
                    <div className="kv-label">Plăți locale protejate</div>
                    <div className="kv-value num">{importSummary.transfersProtectedKept}</div>
                  </div>
                  <div>
                    <div className="kv-label">Dovezi PDF restaurate / existente</div>
                    <div className="kv-value num">
                      {importSummary.documentsRestored ?? 0} / {importSummary.documentsAlreadyPresent ?? 0}
                    </div>
                  </div>
                </div>
              </div>

              {importSummary.requiresPostRestoreSync ? (
                <div className="callout callout-amber">
                  <RefreshCw size={18} color="var(--amber)" style={{ marginTop: 2, flexShrink: 0 }} />
                  <div className="callout-body">
                    <div className="callout-title">Sincronizare necesară cu portalul e-utilitati</div>
                    <div className="callout-text">
                      {importSummary.postRestoreSyncReasonRo ||
                        'Pentru a preveni plățile duble după restaurare, actualizează facturile din portal înainte de a iniția o plată nouă.'}
                    </div>
                  </div>
                </div>
              ) : null}

              {(importSummary.documentsMissing ?? 0) > 0 ||
              (importSummary.documentsCorrupted ?? 0) > 0 ? (
                <div className="callout callout-amber">
                  <AlertTriangle size={18} color="var(--amber)" style={{ marginTop: 2, flexShrink: 0 }} />
                  <div className="callout-body">
                    <div className="callout-title">Dovezi care necesită atenție</div>
                    <div className="callout-text">
                      {(importSummary.documentsMissing ?? 0) > 0 ? (
                        <>
                          Lipsă: <strong className="num">{importSummary.documentsMissing}</strong>.{' '}
                        </>
                      ) : null}
                      {(importSummary.documentsCorrupted ?? 0) > 0 ? (
                        <>
                          Deteriorate (ignorate preventiv):{' '}
                          <strong className="num">{importSummary.documentsCorrupted}</strong>.{' '}
                        </>
                      ) : null}
                      Poți folosi oricând butonul „Recuperează dovada PDF” din Istoric și Dovezi.
                    </div>
                  </div>
                </div>
              ) : null}

              {importSummary.conflicts && importSummary.conflicts.length > 0 ? (
                <div className="card" style={{ overflow: 'hidden' }}>
                  <div className="card-header" style={{ padding: '10px 16px' }}>
                    <span style={{ fontWeight: 600, fontSize: 13 }}>
                      Conflicte rezolvate în siguranță ({importSummary.conflicts.length})
                    </span>
                  </div>
                  {importSummary.conflicts.map((c, idx) => (
                    <div key={`${c.transferId}-${idx}`} className="settings-row" style={{ padding: '10px 16px' }}>
                      <div className="settings-row-info">
                        <div style={{ fontSize: 13, fontWeight: 600 }}>
                          {c.locationName} · Nr. {c.invoiceNumber}
                        </div>
                        <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                          {c.detailRo}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              ) : null}

              {importSummary.warnings.length > 0 ? (
                <div className="callout callout-blue">
                  <div className="callout-body">
                    <div className="callout-title">Note restaurare</div>
                    <ul style={{ margin: '5px 0 0', paddingLeft: 18, fontSize: 12.5 }}>
                      {importSummary.warnings.map((w, i) => (
                        <li key={i}>{w}</li>
                      ))}
                    </ul>
                  </div>
                </div>
              ) : null}
            </div>

            <div className="sheet-footer">
              <button type="button" className="btn btn-secondary" onClick={onClose}>
                Închide
              </button>
              {importSummary.requiresPostRestoreSync && onTriggerPostRestoreSync ? (
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={onTriggerPostRestoreSync}
                >
                  <RefreshCw size={14} />
                  Sincronizează acum
                </button>
              ) : null}
            </div>
          </>
        ) : /* ===================== IMPORT PREVIEW (DRY-RUN) ===================== */
        importPreview ? (
          <>
            <div className="sheet-body">
              <div className="callout callout-blue">
                <FileArchive size={18} color="var(--accent)" style={{ marginTop: 2, flexShrink: 0 }} />
                <div className="callout-body">
                  <div className="callout-title">
                    {importPreview.formatVersion === 2
                      ? importPreview.documentsCount > 0
                        ? 'Backup complet (cu dovezi PDF incluse)'
                        : 'Backup cifrat (setări și istoric)'
                      : 'Backup format anterior (doar setări și istoric)'}
                  </div>
                  <div className="callout-text">
                    Creat la: <strong className="num">{formatRoDateTime(importPreview.exportedAt)}</strong>
                    {importPreview.isFreshDevice ? ' · Dispozitiv nou (istoric local gol)' : ''}
                    {importPreview.isOlderThanLocalHistory
                      ? ' · Mai vechi decât istoricul local actual'
                      : ''}
                  </div>
                </div>
              </div>

              <div className="card card-padded">
                <div className="kv-grid">
                  <div>
                    <div className="kv-label">Biserici / locații în backup</div>
                    <div className="kv-value num">{importPreview.locationsCount}</div>
                  </div>
                  <div>
                    <div className="kv-label">Plăți de adăugat / actualizat</div>
                    <div className="kv-value num">
                      {importPreview.transfersToInsert} / {importPreview.transfersToUpdate}
                    </div>
                  </div>
                  <div>
                    <div className="kv-label">Plăți locale protejate (nemodificate)</div>
                    <div className="kv-value num">{importPreview.transfersProtectedLocal}</div>
                  </div>
                  <div>
                    <div className="kv-label">Dovezi PDF valide / lipsă / deteriorate</div>
                    <div className="kv-value num">
                      {importPreview.documentsValidCount} / {importPreview.documentsMissingRefCount} /{' '}
                      {importPreview.documentsCorruptedCount}
                    </div>
                  </div>
                </div>
              </div>

              {importPreview.requiresPostRestoreSync || importPreview.isOlderThanLocalHistory ? (
                <div className="callout callout-amber">
                  <AlertTriangle size={18} color="var(--amber)" style={{ marginTop: 2, flexShrink: 0 }} />
                  <div className="callout-body">
                    <div className="callout-title">După restaurare va fi necesară o sincronizare</div>
                    <div className="callout-text">
                      Plățile noi vor fi oprite preventiv până actualizezi facturile de pe
                      muntenia.e-utilitati.ro, ca să evităm orice plată dublă.
                    </div>
                  </div>
                </div>
              ) : null}

              {importPreview.conflicts.length > 0 ? (
                <div className="card" style={{ overflow: 'hidden' }}>
                  <div className="card-header" style={{ padding: '10px 16px' }}>
                    <span style={{ fontWeight: 600, fontSize: 13 }}>
                      Conflicte detectate ({importPreview.conflicts.length}) — datele locale mai
                      noi rămân protejate
                    </span>
                  </div>
                  {importPreview.conflicts.map((c, idx) => (
                    <div key={`${c.transferId}-${idx}`} className="settings-row" style={{ padding: '10px 16px' }}>
                      <div className="settings-row-info">
                        <div style={{ fontSize: 13, fontWeight: 600 }}>
                          {c.locationName} · Nr. {c.invoiceNumber}
                        </div>
                        <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                          {c.detailRo}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              ) : null}

              {importPreview.warnings.length > 0 ? (
                <div className="callout callout-amber">
                  <div className="callout-body">
                    <div className="callout-title">Atenționări înainte de confirmare</div>
                    <ul style={{ margin: '5px 0 0', paddingLeft: 18, fontSize: 12.5 }}>
                      {importPreview.warnings.map((w, i) => (
                        <li key={i}>{w}</li>
                      ))}
                    </ul>
                  </div>
                </div>
              ) : null}

              {errorRo ? (
                <div className="callout callout-red">
                  <div className="callout-text" style={{ color: 'var(--red)' }}>
                    {errorRo}
                  </div>
                </div>
              ) : null}
            </div>

            <div className="sheet-footer">
              <button
                type="button"
                className="btn btn-secondary"
                disabled={busy}
                onClick={() => {
                  setImportPreview(null);
                  setErrorRo(null);
                }}
              >
                <ArrowLeft size={14} />
                Înapoi
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={busy}
                onClick={() => void handleConfirmRestore()}
              >
                <Upload size={14} />
                {busy ? 'Se restaurează…' : 'Confirmă și restaurează'}
              </button>
            </div>
          </>
        ) : (
          /* ===================== STEP 1: PASSPHRASE & OPTIONS ===================== */
          <form onSubmit={handleStep1Submit}>
            <div className="sheet-body">
              <div className="callout callout-blue">
                <ShieldCheck size={18} color="var(--accent)" style={{ marginTop: 2, flexShrink: 0 }} />
                <div className="callout-body">
                  <div className="callout-title">Fără parole și fără date de autentificare</div>
                  <div className="callout-text">
                    {isExport
                      ? 'Fișierul de backup NU include parola portalului e-utilitati, codul George sau sesiunile de browser — acestea rămân strict pe calculatorul tău.'
                      : 'Mai întâi previzualizăm conținutul fără să modificăm nimic. Nicio plată finalizată local nu va fi suprascrisă.'}
                  </div>
                </div>
              </div>

              {isExport ? (
                <div className="col" style={{ gap: 8 }}>
                  <label
                    className="card"
                    style={{
                      padding: '12px 14px',
                      display: 'flex',
                      gap: 10,
                      cursor: 'pointer',
                      borderColor:
                        exportBackupMode === 'full' ? 'var(--accent)' : 'var(--border-hairline)'
                    }}
                  >
                    <input
                      type="radio"
                      name="backup-export-mode"
                      checked={exportBackupMode === 'full'}
                      onChange={() => setExportBackupMode('full')}
                      style={{ marginTop: 2 }}
                    />
                    <div>
                      <div className="row" style={{ gap: 8 }}>
                        <span style={{ fontWeight: 600 }}>Backup complet (date + dovezi PDF)</span>
                        <span className="pill pill-green">Recomandat</span>
                      </div>
                      <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', marginTop: 2 }}>
                        Include bisericile, casierii, istoricul și toate dovezile PDF arhivate.
                        Ideal la mutarea pe alt calculator.
                      </div>
                    </div>
                  </label>

                  <label
                    className="card"
                    style={{
                      padding: '12px 14px',
                      display: 'flex',
                      gap: 10,
                      cursor: 'pointer',
                      borderColor:
                        exportBackupMode === 'metadata_only'
                          ? 'var(--accent)'
                          : 'var(--border-hairline)'
                    }}
                  >
                    <input
                      type="radio"
                      name="backup-export-mode"
                      checked={exportBackupMode === 'metadata_only'}
                      onChange={() => setExportBackupMode('metadata_only')}
                      style={{ marginTop: 2 }}
                    />
                    <div>
                      <div style={{ fontWeight: 600 }}>Backup rapid (doar setări și istoric)</div>
                      <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', marginTop: 2 }}>
                        Fișier mic, fără copiile PDF ale dovezilor.
                      </div>
                    </div>
                  </label>
                </div>
              ) : null}

              <div className="field">
                <label className="field-label">
                  {isExport
                    ? 'Alege o parolă pentru fișierul de backup (minim 8 caractere)'
                    : 'Introdu parola fișierului de backup'}
                </label>
                <input
                  type="password"
                  className="input"
                  value={passphrase}
                  onChange={(e) => setPassphrase(e.target.value)}
                  placeholder="Minim 8 caractere"
                  autoFocus
                />
              </div>

              {isExport ? (
                <div className="field">
                  <label className="field-label">Confirmă parola</label>
                  <input
                    type="password"
                    className="input"
                    value={confirmPassphrase}
                    onChange={(e) => setConfirmPassphrase(e.target.value)}
                    placeholder="Repetă parola"
                  />
                  {confirmPassphrase.length > 0 && !matchesConfirm ? (
                    <span className="field-hint" style={{ color: 'var(--red)' }}>
                      Parolele nu coincid.
                    </span>
                  ) : null}
                </div>
              ) : null}

              {errorRo ? (
                <div className="callout callout-red">
                  <div className="callout-text" style={{ color: 'var(--red)' }}>
                    {errorRo}
                  </div>
                </div>
              ) : null}
            </div>

            <div className="sheet-footer">
              <button type="button" className="btn btn-secondary" onClick={onClose}>
                Anulează
              </button>
              <button type="submit" className="btn btn-primary" disabled={!canSubmitStep1}>
                {isExport ? <Download size={14} /> : <Upload size={14} />}
                {busy
                  ? 'Se procesează…'
                  : isExport
                    ? 'Alege locația și exportă'
                    : 'Alege fișierul și previzualizează'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
};
