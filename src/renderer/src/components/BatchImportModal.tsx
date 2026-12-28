import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  EyeOff,
  FileSpreadsheet,
  FileUp,
  FolderUp,
  ShieldCheck,
  X
} from 'lucide-react';
import { formatRon } from '@shared/money';
import type {
  BatchProofImportPreview,
  BatchProofImportResult,
  InvoiceRecord,
  PaymentTransfer,
  StatementCsvImportPreview,
  StatementCsvImportResult,
  StatementImportProgressEvent,
  StatementMatchConfidence
} from '@shared/types';
import { formatFileSize, formatRoDate, splitFriendlyError } from '@renderer/src/utils/formatters';

type ImportTab = 'proofs' | 'statement';

interface BatchImportModalProps {
  invoices: InvoiceRecord[];
  transfers: PaymentTransfer[];
  isDemoMode: boolean;
  importProgress?: StatementImportProgressEvent | null;
  hiddenInvoicesCount?: number;
  onUnhideInvoice?: (invoiceRecordId: string) => Promise<void>;
  onPreviewProofs: () => Promise<BatchProofImportPreview>;
  onCommitProofs: (input: {
    previewToken: string;
    items: Array<{
      fileIndex: number;
      invoiceRecordId: string;
      visualConfirmed: boolean;
    }>;
  }) => Promise<BatchProofImportResult>;
  onPreviewStatementCsv: () => Promise<StatementCsvImportPreview>;
  onCommitStatementCsv: (input: {
    previewToken: string;
    decisions: Array<{
      rowIndex: number;
      fingerprint: string;
      selectedTransferId: string | null;
      selectedInvoiceRecordId: string | null;
    }>;
  }) => Promise<StatementCsvImportResult>;
  onClose: () => void;
}

function getConfidencePill(
  confidence: StatementMatchConfidence,
  hasErrors?: boolean
): { label: string; tone: 'green' | 'blue' | 'amber' | 'neutral' | 'red' } {
  if (hasErrors) return { label: 'Invalid', tone: 'red' };
  switch (confidence) {
    case 'exact':
      return { label: 'Potrivire exactă', tone: 'green' };
    case 'manual_confirmed':
      return { label: 'Confirmat manual', tone: 'blue' };
    case 'ambiguous':
      return { label: 'Ambiguu', tone: 'amber' };
    case 'duplicate':
      return { label: 'Duplicat', tone: 'neutral' };
    case 'unmatched':
    default:
      return { label: 'Nepotrivit', tone: 'amber' };
  }
}

export const BatchImportModal: React.FC<BatchImportModalProps> = ({
  invoices,
  transfers,
  isDemoMode,
  importProgress = null,
  hiddenInvoicesCount,
  onUnhideInvoice: _onUnhideInvoice,
  onPreviewProofs,
  onCommitProofs,
  onPreviewStatementCsv,
  onCommitStatementCsv,
  onClose
}) => {
  const [tab, setTab] = useState<ImportTab>('proofs');
  const [busy, setBusy] = useState(false);
  const [errorRo, setErrorRo] = useState<string | null>(null);

  // Tab 1: Multi-proof state
  const [proofPreview, setProofPreview] = useState<BatchProofImportPreview | null>(null);
  const [proofSelections, setProofSelections] = useState<
    Record<number, { selected: boolean; invoiceRecordId: string; visualConfirmed: boolean }>
  >({});
  const [proofResult, setProofResult] = useState<BatchProofImportResult | null>(null);

  // Tab 2: Statement CSV state
  const [csvPreview, setCsvPreview] = useState<StatementCsvImportPreview | null>(null);
  const [csvDecisions, setCsvDecisions] = useState<
    Record<
      number,
      {
        selected: boolean;
        selectedTransferId: string | null;
        selectedInvoiceRecordId: string | null;
      }
    >
  >({});
  const [csvResult, setCsvResult] = useState<StatementCsvImportResult | null>(null);

  const hiddenInvoiceIds = useMemo(
    () => new Set(invoices.filter((inv) => Boolean(inv.isHidden)).map((inv) => inv.id)),
    [invoices]
  );

  const visibleInvoices = useMemo(
    () => invoices.filter((inv) => !inv.isHidden),
    [invoices]
  );

  const visibleTransfers = useMemo(
    () =>
      transfers.filter(
        (t) => !hiddenInvoiceIds.has(`${t.portalAccountId}:${t.consumptionId}:${t.invoiceId}`)
      ),
    [transfers, hiddenInvoiceIds]
  );

  const effectiveHiddenCount = useMemo(
    () => hiddenInvoicesCount ?? hiddenInvoiceIds.size,
    [hiddenInvoicesCount, hiddenInvoiceIds]
  );

  const invoiceById = useMemo(() => {
    const map = new Map<string, InvoiceRecord>();
    for (const inv of visibleInvoices) map.set(inv.id, inv);
    return map;
  }, [visibleInvoices]);

  const transferById = useMemo(() => {
    const map = new Map<string, PaymentTransfer>();
    for (const tr of visibleTransfers) map.set(tr.id, tr);
    return map;
  }, [visibleTransfers]);

  async function handleStartProofPreview() {
    setBusy(true);
    setErrorRo(null);
    setProofResult(null);
    try {
      const prev = await onPreviewProofs();
      if (prev.cancelled) return;
      setProofPreview(prev);
      const initial: Record<
        number,
        { selected: boolean; invoiceRecordId: string; visualConfirmed: boolean }
      > = {};
      prev.items.forEach((item, idx) => {
        const isEligible = item.duplicateKind === 'none' && item.errors.length === 0;
        const proposedId = item.proposedInvoiceRecordId ?? item.candidateInvoiceRecordIds[0] ?? '';
        initial[idx] = {
          selected: isEligible && item.matchConfidence === 'exact' && Boolean(proposedId),
          invoiceRecordId: proposedId,
          visualConfirmed: !item.requiresVisualConfirmation
        };
      });
      setProofSelections(initial);
    } catch (err) {
      setErrorRo(
        splitFriendlyError(err, 'Nu am putut analiza fișierele selectate.').messageRo
      );
    } finally {
      setBusy(false);
    }
  }

  const readyProofItems = useMemo(() => {
    if (!proofPreview) return [];
    const list: Array<{ fileIndex: number; invoiceRecordId: string; visualConfirmed: boolean }> =
      [];
    proofPreview.items.forEach((item, idx) => {
      const sel = proofSelections[idx];
      if (!sel?.selected) return;
      if (item.duplicateKind !== 'none' || item.errors.length > 0) return;
      if (!sel.invoiceRecordId) return;
      if (item.requiresVisualConfirmation && !sel.visualConfirmed) return;
      list.push({
        fileIndex: idx,
        invoiceRecordId: sel.invoiceRecordId,
        visualConfirmed: sel.visualConfirmed
      });
    });
    return list;
  }, [proofPreview, proofSelections]);

  async function handleCommitProofs() {
    if (!proofPreview?.previewToken || readyProofItems.length === 0) return;
    setBusy(true);
    setErrorRo(null);
    try {
      const res = await onCommitProofs({
        previewToken: proofPreview.previewToken,
        items: readyProofItems
      });
      setProofResult(res);
    } catch (err) {
      setErrorRo(
        splitFriendlyError(err, 'Nu am putut arhiva dovezile selectate.').messageRo
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleStartCsvPreview() {
    setBusy(true);
    setErrorRo(null);
    setCsvResult(null);
    try {
      const prev = await onPreviewStatementCsv();
      if (prev.cancelled) return;
      setCsvPreview(prev);
      const initial: Record<
        number,
        {
          selected: boolean;
          selectedTransferId: string | null;
          selectedInvoiceRecordId: string | null;
        }
      > = {};
      for (const row of prev.rows) {
        const safeTransferId =
          row.proposedTransferId && transferById.has(row.proposedTransferId)
            ? row.proposedTransferId
            : null;
        const safeInvoiceId =
          row.proposedInvoiceRecordId && !hiddenInvoiceIds.has(row.proposedInvoiceRecordId)
            ? row.proposedInvoiceRecordId
            : null;
        initial[row.rowIndex] = {
          selected: !row.isDuplicate,
          selectedTransferId: safeTransferId,
          selectedInvoiceRecordId: safeInvoiceId
        };
      }
      setCsvDecisions(initial);
    } catch (err) {
      setErrorRo(splitFriendlyError(err, 'Nu am putut citi fișierul CSV selectat.').messageRo);
    } finally {
      setBusy(false);
    }
  }

  const readyCsvDecisions = useMemo(() => {
    if (!csvPreview) return [];
    return csvPreview.rows
      .filter((row) => !row.isDuplicate && csvDecisions[row.rowIndex]?.selected)
      .map((row) => {
        const d = csvDecisions[row.rowIndex]!;
        return {
          rowIndex: row.rowIndex,
          fingerprint: row.fingerprint,
          selectedTransferId: d.selectedTransferId,
          selectedInvoiceRecordId: d.selectedInvoiceRecordId
        };
      });
  }, [csvPreview, csvDecisions]);

  async function handleCommitCsv() {
    if (!csvPreview?.previewToken || readyCsvDecisions.length === 0) return;
    setBusy(true);
    setErrorRo(null);
    try {
      const res = await onCommitStatementCsv({
        previewToken: csvPreview.previewToken,
        decisions: readyCsvDecisions
      });
      setCsvResult(res);
    } catch (err) {
      setErrorRo(splitFriendlyError(err, 'Nu am putut importa rândurile selectate.').messageRo);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="sheet-backdrop" onClick={() => !busy && onClose()}>
      <div
        className="sheet"
        style={{ maxWidth: 'min(calc(100vw - 24px), 780px)' }}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
      >
        <div className="sheet-header">
          <div className="row" style={{ gap: 10 }}>
            <FolderUp size={19} color="var(--accent)" />
            <div>
              <h2 className="sheet-title">Import dovezi și extras bancar CSV</h2>
              <p className="sheet-subtitle">
                Previzualizezi și confirmi explicit fiecare potrivire înainte de salvare.
              </p>
            </div>
          </div>
          <button
            type="button"
            className="icon-btn"
            aria-label="Închide"
            disabled={busy}
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>

        <div className="sheet-body">
          {/* Calm Safety Reassurance */}
          <div className="callout callout-green">
            <ShieldCheck size={18} color="var(--green)" style={{ marginTop: 2, flexShrink: 0 }} />
            <div className="callout-body">
              <div className="callout-title">
                Nu se inițiază plăți bancare și nu se trimit mesaje WhatsApp
              </div>
              <div className="callout-text">
                Această fereastră doar arhivează dovezile locale și înregistrează rândurile din
                extrasul bancar CSV pentru evidență și reconciliere.
              </div>
            </div>
          </div>

          {/* Calm Hidden-Invoices Notice */}
          {effectiveHiddenCount > 0 ? (
            <div
              className="row"
              style={{
                gap: 8,
                padding: '9px 12px',
                borderRadius: 'var(--radius-md)',
                background: 'var(--bg-subtle)',
                border: '1px solid var(--border-hairline)',
                fontSize: 12,
                color: 'var(--text-secondary)'
              }}
            >
              <EyeOff size={14} color="var(--text-tertiary)" style={{ flexShrink: 0 }} />
              <span>
                <strong className="num">{effectiveHiddenCount}</strong>{' '}
                {effectiveHiddenCount === 1
                  ? 'factură ascunsă este exclusă'
                  : 'facturi ascunse sunt excluse'}{' '}
                automat din import. Dacă dorești să asociezi o dovadă, o poți afișa din nou din{' '}
                <strong>Facturi → Ascunse</strong>.
              </span>
            </div>
          ) : null}

          {/* 2-Tab Switcher */}
          <div className="segmented" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'proofs'}
              className={`segmented-btn row ${tab === 'proofs' ? 'active' : ''}`}
              style={{ gap: 6 }}
              onClick={() => {
                setTab('proofs');
                setErrorRo(null);
              }}
            >
              <FileUp size={14} />
              Dovezi multiple (PDF / imagini)
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'statement'}
              className={`segmented-btn row ${tab === 'statement' ? 'active' : ''}`}
              style={{ gap: 6 }}
              onClick={() => {
                setTab('statement');
                setErrorRo(null);
              }}
            >
              <FileSpreadsheet size={14} />
              Extras bancar CSV
            </button>
          </div>

          {/* ==================== TAB 1: MULTI-PROOF ==================== */}
          {tab === 'proofs' ? (
            proofResult ? (
              <div className="callout callout-green">
                <CheckCircle2
                  size={20}
                  color="var(--green)"
                  style={{ marginTop: 2, flexShrink: 0 }}
                />
                <div className="callout-body">
                  <div className="callout-title">Importul dovezilor a fost finalizat</div>
                  <div className="callout-text">
                    Arhivate și asociate:{' '}
                    <strong className="num">{proofResult.importedCount}</strong> · Duplicate omise:{' '}
                    <strong className="num">{proofResult.skippedDuplicateCount}</strong> · Invalide
                    omise: <strong className="num">{proofResult.skippedInvalidCount}</strong>.
                  </div>
                  {proofResult.warnings.length > 0 ? (
                    <div style={{ marginTop: 6, fontSize: 12 }}>
                      {proofResult.warnings.map((w, i) => (
                        <div key={i}>• {w}</div>
                      ))}
                    </div>
                  ) : null}
                </div>
              </div>
            ) : !proofPreview ? (
              <div className="card card-padded col" style={{ alignItems: 'center', gap: 12, padding: '28px 20px' }}>
                <FileUp size={26} color="var(--accent)" />
                <div style={{ textAlign: 'center', maxWidth: 460 }}>
                  <div style={{ fontWeight: 600, fontSize: 14.5 }}>
                    Selectează una sau mai multe dovezi de plată
                  </div>
                  <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginTop: 4 }}>
                    Aplicația verifică automat duplicatele și propune factura potrivită pentru
                    fiecare fișier PDF sau imagine (maxim 4 MB per fișier).
                  </div>
                </div>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={busy}
                  onClick={() => void handleStartProofPreview()}
                >
                  <FileUp size={15} />
                  {busy
                    ? 'Se analizează fișierele…'
                    : isDemoMode
                      ? 'Încarcă set demonstrativ (4 dovezi)'
                      : 'Alege fișierele PDF / imagini'}
                </button>
              </div>
            ) : (
              <div className="col" style={{ gap: 12 }}>
                <div className="row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
                  <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                    <span className="pill pill-neutral num">
                      Total: {proofPreview.totalFiles}
                    </span>
                    <span className="pill pill-green num">
                      Exacte: {proofPreview.exactCount}
                    </span>
                    <span className="pill pill-amber num">
                      Ambigue: {proofPreview.ambiguousCount}
                    </span>
                    <span className="pill pill-neutral num">
                      Duplicate: {proofPreview.duplicateCount}
                    </span>
                    {proofPreview.unmatchedCount > 0 ? (
                      <span className="pill pill-amber num">
                        Nepotrivite: {proofPreview.unmatchedCount}
                      </span>
                    ) : null}
                    {proofPreview.invalidCount > 0 ? (
                      <span className="pill pill-red num">
                        Invalide: {proofPreview.invalidCount}
                      </span>
                    ) : null}
                  </div>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={busy}
                    onClick={() => void handleStartProofPreview()}
                  >
                    Alege alte fișiere
                  </button>
                </div>

                <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                  Fișierele PDF al căror text contrazice factura selectată (sumă sau IBAN diferit)
                  sunt respinse automat și nu pot fi aprobate prin confirmare vizuală.
                </div>

                <div className="card" style={{ maxHeight: 'clamp(180px, 40vh, 360px)', overflowY: 'auto' }}>
                  {proofPreview.items.map((item, idx) => {
                    const sel = proofSelections[idx] ?? {
                      selected: false,
                      invoiceRecordId: '',
                      visualConfirmed: !item.requiresVisualConfirmation
                    };
                    const isBlocked = item.duplicateKind !== 'none' || item.errors.length > 0;
                    const pill = getConfidencePill(item.matchConfidence, item.errors.length > 0);
                    const candidateList =
                      item.candidateInvoiceRecordIds.length > 0
                        ? item.candidateInvoiceRecordIds
                            .map((id) => invoiceById.get(id))
                            .filter((x): x is InvoiceRecord => Boolean(x))
                        : visibleInvoices;

                    return (
                      <div
                        key={`${item.fileName}-${idx}`}
                        className="settings-row"
                        style={{ alignItems: 'flex-start', padding: '12px 16px' }}
                      >
                        <input
                          type="checkbox"
                          className="checkbox"
                          style={{ marginTop: 3 }}
                          disabled={isBlocked}
                          checked={sel.selected}
                          onChange={(e) =>
                            setProofSelections((prev) => ({
                              ...prev,
                              [idx]: { ...sel, selected: e.target.checked }
                            }))
                          }
                          aria-label={`Include ${item.fileName}`}
                        />

                        <div className="col" style={{ flex: 1, minWidth: 0, gap: 6 }}>
                          <div className="row" style={{ gap: 7, flexWrap: 'wrap' }}>
                            <span style={{ fontWeight: 600, fontSize: 13 }}>{item.fileName}</span>
                            <span className="pill pill-neutral num">
                              {formatFileSize(item.sizeBytes)}
                            </span>
                            <span className={`pill pill-${pill.tone}`}>{pill.label}</span>
                          </div>

                          {item.duplicateKind !== 'none' ? (
                            <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                              {item.duplicateKind === 'already_archived'
                                ? 'Acest fișier există deja în arhiva locală — va fi omis automat.'
                                : 'Duplicat al unui alt fișier din această selecție — va fi omis.'}
                            </div>
                          ) : null}

                          {item.errors.length > 0 ? (
                            <div style={{ fontSize: 12, color: 'var(--red)' }}>
                              {item.errors.join(' ')}
                            </div>
                          ) : null}

                          {!isBlocked ? (
                            <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                              <select
                                className="select"
                                style={{ flex: '1 1 260px', height: 32, fontSize: 12.5 }}
                                value={sel.invoiceRecordId}
                                onChange={(e) =>
                                  setProofSelections((prev) => ({
                                    ...prev,
                                    [idx]: {
                                      ...sel,
                                      invoiceRecordId: e.target.value,
                                      selected: Boolean(e.target.value)
                                    }
                                  }))
                                }
                              >
                                <option value="">— Alege factura asociată —</option>
                                {candidateList.map((inv) => (
                                  <option key={inv.id} value={inv.id}>
                                    {inv.locationName} · {inv.providerName} · Nr. {inv.invoiceNumber}{' '}
                                    ({formatRon(inv.sumaBani)})
                                  </option>
                                ))}
                                {item.candidateInvoiceRecordIds.length > 0 &&
                                visibleInvoices.length > candidateList.length ? (
                                  <optgroup label="Toate facturile">
                                    {visibleInvoices
                                      .filter((inv) => !item.candidateInvoiceRecordIds.includes(inv.id))
                                      .map((inv) => (
                                        <option key={inv.id} value={inv.id}>
                                          {inv.locationName} · {inv.providerName} · Nr.{' '}
                                          {inv.invoiceNumber} ({formatRon(inv.sumaBani)})
                                        </option>
                                      ))}
                                  </optgroup>
                                ) : null}
                              </select>
                            </div>
                          ) : null}

                          {!isBlocked && item.requiresVisualConfirmation && sel.selected ? (
                            <label className="row" style={{ gap: 7, cursor: 'pointer', fontSize: 12 }}>
                              <input
                                type="checkbox"
                                className="checkbox"
                                checked={sel.visualConfirmed}
                                onChange={(e) =>
                                  setProofSelections((prev) => ({
                                    ...prev,
                                    [idx]: { ...sel, visualConfirmed: e.target.checked }
                                  }))
                                }
                              />
                              <span>
                                Confirm că am verificat vizual documentul (imagine / fără text
                                extractibil) și corespunde facturii alese.
                              </span>
                            </label>
                          ) : null}

                          {item.warnings.length > 0 ? (
                            <div style={{ fontSize: 11.5, color: 'var(--amber)' }}>
                              {item.warnings.join(' · ')}
                            </div>
                          ) : null}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )
          ) : /* ==================== TAB 2: CSV STATEMENT ==================== */
          csvResult ? (
            <div className="callout callout-green">
              <CheckCircle2
                size={20}
                color="var(--green)"
                style={{ marginTop: 2, flexShrink: 0 }}
              />
              <div className="callout-body">
                <div className="callout-title">Extrasul bancar CSV a fost importat</div>
                <div className="callout-text">
                  Rânduri salvate: <strong className="num">{csvResult.importedCount}</strong> ·
                  Duplicate omise:{' '}
                  <strong className="num">{csvResult.skippedDuplicateCount}</strong>
                  {csvResult.skippedErrorCount > 0 ? (
                    <>
                      {' '}
                      · Omise cu erori:{' '}
                      <strong className="num">{csvResult.skippedErrorCount}</strong>
                    </>
                  ) : null}
                  .
                </div>
              </div>
            </div>
          ) : !csvPreview ? (
            <div className="card card-padded col" style={{ alignItems: 'center', gap: 12, padding: '28px 20px' }}>
              <FileSpreadsheet size={26} color="var(--accent)" />
              <div style={{ textAlign: 'center', maxWidth: 480 }}>
                <div style={{ fontWeight: 600, fontSize: 14.5 }}>
                  Importă un extras bancar în format CSV
                </div>
                <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginTop: 4 }}>
                  Acceptă coloane separate prin virgulă sau punct și virgulă, sume în format
                  românesc (1.234,56) sau zecimal (1234.56) și detectează automat rândurile deja
                  importate.
                </div>
              </div>
              <button
                type="button"
                className="btn btn-primary"
                disabled={busy}
                onClick={() => void handleStartCsvPreview()}
              >
                <FileSpreadsheet size={15} />
                {busy
                  ? 'Se citește extrasul…'
                  : isDemoMode
                    ? 'Încarcă extras CSV demonstrativ'
                    : 'Alege fișierul CSV'}
              </button>

              {importProgress && importProgress.phase !== 'done' ? (
                <div className="col" style={{ width: '100%', maxWidth: 420, gap: 6, marginTop: 4 }}>
                  <div
                    className="row-between"
                    style={{ fontSize: 12, color: 'var(--text-secondary)' }}
                  >
                    <span>{importProgress.messageRo}</span>
                    <span className="num">
                      {importProgress.totalRows > 0
                        ? `${importProgress.processedRows} / ${importProgress.totalRows}`
                        : `${importProgress.percent}%`}
                    </span>
                  </div>
                  <div
                    style={{
                      height: 6,
                      width: '100%',
                      borderRadius: 999,
                      background: 'var(--bg-subtle)',
                      overflow: 'hidden'
                    }}
                  >
                    <div
                      style={{
                        height: '100%',
                        width: `${Math.min(100, Math.max(4, importProgress.percent))}%`,
                        background: 'var(--accent)',
                        borderRadius: 999,
                        transition: 'width 160ms var(--ease-apple)'
                      }}
                    />
                  </div>
                </div>
              ) : null}
            </div>
          ) : (
            <div className="col" style={{ gap: 12 }}>
              <div className="row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
                <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                  <span style={{ fontWeight: 600, fontSize: 13 }}>{csvPreview.sourceFileName}</span>
                  <span className="pill pill-neutral num">Rânduri: {csvPreview.totalRows}</span>
                  <span className="pill pill-green num">Exacte: {csvPreview.exactCount}</span>
                  <span className="pill pill-amber num">Ambigue: {csvPreview.ambiguousCount}</span>
                  <span className="pill pill-neutral num">
                    Duplicate: {csvPreview.duplicateCount}
                  </span>
                </div>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  disabled={busy}
                  onClick={() => void handleStartCsvPreview()}
                >
                  Alege alt fișier
                </button>
              </div>

              {importProgress && importProgress.phase !== 'done' ? (
                <div className="col" style={{ gap: 6 }}>
                  <div
                    className="row-between"
                    style={{ fontSize: 12, color: 'var(--text-secondary)' }}
                  >
                    <span>{importProgress.messageRo}</span>
                    <span className="num">
                      {importProgress.totalRows > 0
                        ? `${importProgress.processedRows} / ${importProgress.totalRows}`
                        : `${importProgress.percent}%`}
                    </span>
                  </div>
                  <div
                    style={{
                      height: 6,
                      width: '100%',
                      borderRadius: 999,
                      background: 'var(--bg-subtle)',
                      overflow: 'hidden'
                    }}
                  >
                    <div
                      style={{
                        height: '100%',
                        width: `${Math.min(100, Math.max(4, importProgress.percent))}%`,
                        background: 'var(--accent)',
                        borderRadius: 999,
                        transition: 'width 160ms var(--ease-apple)'
                      }}
                    />
                  </div>
                </div>
              ) : null}

              {csvPreview.parseErrors.length > 0 ? (
                <div className="callout callout-amber">
                  <AlertTriangle size={16} color="var(--amber)" style={{ flexShrink: 0 }} />
                  <div className="callout-text">
                    {csvPreview.parseErrors.slice(0, 4).map((e, i) => (
                      <div key={i}>{e}</div>
                    ))}
                  </div>
                </div>
              ) : null}

              <div className="card" style={{ maxHeight: 'clamp(180px, 40vh, 360px)', overflowY: 'auto' }}>
                {csvPreview.rows.map((row) => {
                  const decision = csvDecisions[row.rowIndex] ?? {
                    selected: false,
                    selectedTransferId: row.proposedTransferId,
                    selectedInvoiceRecordId: row.proposedInvoiceRecordId
                  };
                  const pill = getConfidencePill(row.matchConfidence);
                  const filteredCandidates =
                    row.candidateTransferIds.length > 0
                      ? row.candidateTransferIds
                          .map((id) => transferById.get(id))
                          .filter((x): x is PaymentTransfer => Boolean(x))
                      : [];
                  const candidateTransfers =
                    filteredCandidates.length > 0 ? filteredCandidates : visibleTransfers;

                  return (
                    <div
                      key={`${row.rowIndex}-${row.fingerprint}`}
                      className="settings-row"
                      style={{ alignItems: 'flex-start', padding: '11px 16px' }}
                    >
                      <input
                        type="checkbox"
                        className="checkbox"
                        style={{ marginTop: 3 }}
                        disabled={row.isDuplicate}
                        checked={decision.selected}
                        onChange={(e) =>
                          setCsvDecisions((prev) => ({
                            ...prev,
                            [row.rowIndex]: { ...decision, selected: e.target.checked }
                          }))
                        }
                        aria-label={`Importă rândul ${row.rowIndex + 1}`}
                      />

                      <div className="col" style={{ flex: 1, minWidth: 0, gap: 5 }}>
                        <div className="row-between" style={{ gap: 8, flexWrap: 'wrap' }}>
                          <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                            <span className="num" style={{ fontWeight: 600, fontSize: 13 }}>
                              {formatRoDate(row.bookingDate)}
                            </span>
                            <span
                              className={`pill ${
                                row.direction === 'debit' ? 'pill-neutral' : 'pill-green'
                              }`}
                            >
                              {row.direction === 'debit' ? 'Plată' : 'Încasare'}
                            </span>
                            <span className={`pill pill-${pill.tone}`}>{pill.label}</span>
                          </div>
                          <span className="num" style={{ fontWeight: 700, fontSize: 14 }}>
                            {formatRon(row.amountBani)}
                          </span>
                        </div>

                        <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                          {row.counterpartyName || 'Partener nespecificat'}
                          {row.paymentReference ? ` · ${row.paymentReference}` : ''}
                        </div>

                        {!row.isDuplicate ? (
                          <select
                            className="select"
                            style={{ height: 31, fontSize: 12.5 }}
                            value={decision.selectedTransferId ?? ''}
                            onChange={(e) => {
                              const trId = e.target.value || null;
                              const matchedTr = trId ? transferById.get(trId) : undefined;
                              const invId = matchedTr
                                ? `${matchedTr.portalAccountId}:${matchedTr.consumptionId}:${matchedTr.invoiceId}`
                                : null;
                              setCsvDecisions((prev) => ({
                                ...prev,
                                [row.rowIndex]: {
                                  ...decision,
                                  selectedTransferId: trId,
                                  selectedInvoiceRecordId: invId
                                }
                              }));
                            }}
                          >
                            <option value="">— Fără asociere cu o plată din istoric —</option>
                            {candidateTransfers.map((tr) => (
                              <option key={tr.id} value={tr.id}>
                                {tr.locationName} · {tr.providerName} · Nr. {tr.invoiceNumber} (
                                {formatRon(tr.amountBani)})
                              </option>
                            ))}
                          </select>
                        ) : (
                          <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>
                            Deja prezent în evidență — va fi omis automat.
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {errorRo ? (
            <div className="callout callout-red">
              <AlertTriangle
                size={16}
                color="var(--red)"
                style={{ marginTop: 2, flexShrink: 0 }}
              />
              <div className="callout-text">{errorRo}</div>
            </div>
          ) : null}
        </div>

        <div className="sheet-footer">
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={onClose}>
            Închide
          </button>

          {tab === 'proofs' && proofPreview && !proofResult ? (
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy || readyProofItems.length === 0}
              onClick={() => void handleCommitProofs()}
            >
              {busy
                ? 'Se arhivează…'
                : `Arhivează dovezile selectate (${readyProofItems.length})`}
            </button>
          ) : null}

          {tab === 'statement' && csvPreview && !csvResult ? (
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy || readyCsvDecisions.length === 0}
              onClick={() => void handleCommitCsv()}
            >
              {busy
                ? 'Se importă…'
                : `Importă rândurile selectate (${readyCsvDecisions.length})`}
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
};
