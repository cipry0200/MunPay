import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  Coins,
  Info,
  Plus,
  RotateCcw,
  Wallet,
  X
} from 'lucide-react';
import {
  getInvoiceAdvanceCoveredBani,
  getInvoiceNetToPayBani,
  parseRonInputToBani
} from '@shared/advance';
import { baniToString, formatRon, stringToBani } from '@shared/money';
import type {
  AdvanceAllocation,
  AdvanceSource,
  AdvanceSourceKind,
  ChurchLocation,
  InvoiceRecord
} from '@shared/types';
import { formatRoDate, splitFriendlyError } from '@renderer/src/utils/formatters';

export type AlocaAvansModalMode =
  | { kind: 'allocate'; invoice: InvoiceRecord }
  | { kind: 'create_source'; invoice: InvoiceRecord }
  | { kind: 'manage_location'; portalAccountId: string; consumptionId: string; locationName: string };

export interface AlocaAvansModalProps {
  mode: AlocaAvansModalMode;
  invoices: InvoiceRecord[];
  locations: ChurchLocation[];
  advanceSources: AdvanceSource[];
  advanceAllocations: AdvanceAllocation[];
  onCreateSource: (input: {
    portalAccountId: string;
    consumptionId: string;
    locationName?: string;
    providerName?: string;
    sourceKind: AdvanceSourceKind;
    sourceInvoiceRecordId?: string;
    sourceInvoiceNumber?: string;
    initialAmountBani: string;
    note?: string;
  }) => Promise<AdvanceSource>;
  onArchiveSource: (advanceSourceId: string) => Promise<AdvanceSource>;
  onAllocate: (input: {
    advanceSourceId: string;
    targetInvoiceRecordId: string;
    allocatedBani: string;
    note?: string;
  }) => Promise<{ source: AdvanceSource; allocation: AdvanceAllocation }>;
  onReverseAllocation: (input: {
    allocationId: string;
    note?: string;
  }) => Promise<{ source: AdvanceSource; allocation: AdvanceAllocation }>;
  onClose: () => void;
}

function formatBaniForInput(bani: bigint): string {
  const whole = bani / 100n;
  const frac = (bani % 100n).toString().padStart(2, '0');
  return `${whole.toString()},${frac}`;
}

export const AlocaAvansModal: React.FC<AlocaAvansModalProps> = ({
  mode,
  invoices,
  locations,
  advanceSources,
  advanceAllocations,
  onCreateSource,
  onArchiveSource,
  onAllocate,
  onReverseAllocation,
  onClose
}) => {
  const scopePortalAccountId =
    mode.kind === 'manage_location' ? mode.portalAccountId : mode.invoice.portalAccountId;
  const scopeConsumptionId =
    mode.kind === 'manage_location' ? mode.consumptionId : mode.invoice.consumptionId;
  const locationObj = useMemo(
    () =>
      locations.find(
        (l) =>
          l.portalAccountId === scopePortalAccountId && l.consumptionId === scopeConsumptionId
      ) ?? null,
    [locations, scopePortalAccountId, scopeConsumptionId]
  );
  const locationName =
    mode.kind === 'manage_location'
      ? mode.locationName
      : locationObj?.name ?? mode.invoice.locationName;

  const targetInvoice = useMemo(() => {
    if (mode.kind !== 'allocate') return null;
    return invoices.find((i) => i.id === mode.invoice.id) ?? mode.invoice;
  }, [mode, invoices]);

  const sourceInvoiceForCreate = useMemo(() => {
    if (mode.kind !== 'create_source') return null;
    return invoices.find((i) => i.id === mode.invoice.id) ?? mode.invoice;
  }, [mode, invoices]);

  const locationSources = useMemo(
    () =>
      advanceSources.filter(
        (s) =>
          s.portalAccountId === scopePortalAccountId &&
          s.consumptionId === scopeConsumptionId
      ),
    [advanceSources, scopePortalAccountId, scopeConsumptionId]
  );

  const activeSourcesWithBalance = useMemo(() => {
    const targetProvider = targetInvoice?.providerName.trim().toLowerCase() ?? '';
    return locationSources
      .filter((s) => s.status === 'active' && stringToBani(s.remainingBani) > 0n)
      .sort((a, b) => {
        if (targetProvider) {
          const aMatch = a.providerName.trim().toLowerCase() === targetProvider ? 0 : 1;
          const bMatch = b.providerName.trim().toLowerCase() === targetProvider ? 0 : 1;
          if (aMatch !== bMatch) return aMatch - bMatch;
        }
        return a.createdAt.localeCompare(b.createdAt);
      });
  }, [locationSources, targetInvoice]);

  const paidCandidateInvoices = useMemo(() => {
    const activeSrcInvoiceIds = new Set(
      locationSources
        .filter((s) => s.status === 'active' && s.sourceInvoiceRecordId)
        .map((s) => s.sourceInvoiceRecordId!)
    );
    return invoices.filter(
      (i) =>
        i.portalAccountId === scopePortalAccountId &&
        i.consumptionId === scopeConsumptionId &&
        (i.isPaid ||
          i.activeTransferStatus === 'COMPLETED' ||
          i.activeTransferStatus === 'PORTAL_UPLOADED' ||
          i.activeTransferStatus === 'CASHIER_NOTIFIED') &&
        stringToBani(i.sumaBani) > 0n &&
        !activeSrcInvoiceIds.has(i.id)
    );
  }, [invoices, locationSources, scopePortalAccountId, scopeConsumptionId]);

  const sourceById = useMemo(
    () => new Map(advanceSources.map((s) => [s.id, s])),
    [advanceSources]
  );

  const targetActiveAllocations = useMemo(() => {
    if (!targetInvoice) return [];
    return advanceAllocations.filter(
      (a) => a.targetInvoiceRecordId === targetInvoice.id && a.status === 'active'
    );
  }, [advanceAllocations, targetInvoice]);

  const totalLocationAvailableBani = useMemo(
    () =>
      locationSources
        .filter((s) => s.status === 'active')
        .reduce((acc, s) => acc + stringToBani(s.remainingBani), 0n),
    [locationSources]
  );

  const [selectedSourceId, setSelectedSourceId] = useState<string>(
    () => activeSourcesWithBalance[0]?.id ?? ''
  );
  const effectiveSourceId = activeSourcesWithBalance.some((s) => s.id === selectedSourceId)
    ? selectedSourceId
    : activeSourcesWithBalance[0]?.id ?? '';
  const selectedSource =
    activeSourcesWithBalance.find((s) => s.id === effectiveSourceId) ?? null;

  const targetNetToPay = targetInvoice ? getInvoiceNetToPayBani(targetInvoice) : 0n;
  const targetCovered = targetInvoice ? getInvoiceAdvanceCoveredBani(targetInvoice) : 0n;
  const defaultAllocBani = useMemo(() => {
    if (!targetInvoice || !selectedSource) return 0n;
    const avail = stringToBani(selectedSource.remainingBani);
    return targetNetToPay < avail ? targetNetToPay : avail;
  }, [targetInvoice, selectedSource, targetNetToPay]);

  const [allocAmountText, setAllocAmountText] = useState<string>(() =>
    defaultAllocBani > 0n ? formatBaniForInput(defaultAllocBani) : ''
  );
  const [allocNote, setAllocNote] = useState('');

  // Create-source inline form state
  const [showCreateForm, setShowCreateForm] = useState<boolean>(
    () =>
      mode.kind === 'create_source' ||
      (mode.kind === 'allocate' && activeSourcesWithBalance.length === 0)
  );
  const [newSourceKind, setNewSourceKind] = useState<AdvanceSourceKind>(() =>
    mode.kind === 'create_source'
      ? 'invoice_paid'
      : paidCandidateInvoices.length > 0
        ? 'invoice_paid'
        : 'manual_credit'
  );
  const [newSourceInvoiceId, setNewSourceInvoiceId] = useState<string>(
    () =>
      sourceInvoiceForCreate?.id ??
      paidCandidateInvoices[0]?.id ??
      ''
  );
  const selectedNewSourceInv =
    sourceInvoiceForCreate ??
    paidCandidateInvoices.find((i) => i.id === newSourceInvoiceId) ??
    null;
  const [newSourceAmountText, setNewSourceAmountText] = useState<string>(() => {
    if (sourceInvoiceForCreate) {
      return formatBaniForInput(stringToBani(sourceInvoiceForCreate.sumaBani));
    }
    if (paidCandidateInvoices[0]) {
      return formatBaniForInput(stringToBani(paidCandidateInvoices[0].sumaBani));
    }
    return '';
  });
  const [anyProvider, setAnyProvider] = useState(false);
  const [newSourceNote, setNewSourceNote] = useState('');

  const [busy, setBusy] = useState(false);
  const [errorRo, setErrorRo] = useState<string | null>(null);
  const [feedbackRo, setFeedbackRo] = useState<string | null>(null);

  const parsedAllocBani = useMemo(
    () => parseRonInputToBani(allocAmountText),
    [allocAmountText]
  );

  const allocValidationError = useMemo(() => {
    if (!targetInvoice || !selectedSource) return null;
    if (!allocAmountText.trim()) return 'Introdu suma pe care vrei să o scazi din avans.';
    if (parsedAllocBani === null || parsedAllocBani <= 0n) {
      return 'Suma trebuie să fie un număr pozitiv (ex: 150,00).';
    }
    const avail = stringToBani(selectedSource.remainingBani);
    if (parsedAllocBani > avail) {
      return `Suma depășește soldul disponibil al avansului (${formatRon(avail)}).`;
    }
    if (parsedAllocBani > targetNetToPay) {
      return `Suma depășește restul rămas al facturii (${formatRon(targetNetToPay)}).`;
    }
    return null;
  }, [targetInvoice, selectedSource, allocAmountText, parsedAllocBani, targetNetToPay]);

  async function handleSubmitAllocate(e: React.FormEvent) {
    e.preventDefault();
    if (!targetInvoice || !selectedSource || allocValidationError || !parsedAllocBani) return;
    setBusy(true);
    setErrorRo(null);
    setFeedbackRo(null);
    try {
      await onAllocate({
        advanceSourceId: selectedSource.id,
        targetInvoiceRecordId: targetInvoice.id,
        allocatedBani: baniToString(parsedAllocBani),
        note: allocNote.trim() || undefined
      });
      onClose();
    } catch (err) {
      setErrorRo(splitFriendlyError(err, 'Nu am putut aloca suma din avans.').messageRo);
    } finally {
      setBusy(false);
    }
  }

  async function handleSubmitCreateSource(e: React.FormEvent) {
    e.preventDefault();
    const parsed = parseRonInputToBani(newSourceAmountText);
    if (parsed === null || parsed <= 0n) {
      setErrorRo('Introdu o sumă validă mai mare decât 0 (ex: 500,00).');
      return;
    }
    if (newSourceKind === 'invoice_paid') {
      if (!selectedNewSourceInv) {
        setErrorRo('Selectează o factură achitată drept sursă de avans.');
        return;
      }
      const maxBani = stringToBani(selectedNewSourceInv.sumaBani);
      if (parsed > maxBani) {
        setErrorRo(
          `Suma declarată ca avans nu poate depăși valoarea facturii (${formatRon(maxBani)}).`
        );
        return;
      }
    }

    setBusy(true);
    setErrorRo(null);
    setFeedbackRo(null);
    try {
      const created = await onCreateSource({
        portalAccountId: scopePortalAccountId,
        consumptionId: scopeConsumptionId,
        locationName,
        providerName: anyProvider
          ? ''
          : newSourceKind === 'invoice_paid'
            ? selectedNewSourceInv?.providerName ?? ''
            : targetInvoice?.providerName ?? '',
        sourceKind: newSourceKind,
        sourceInvoiceRecordId:
          newSourceKind === 'invoice_paid' ? selectedNewSourceInv?.id : undefined,
        sourceInvoiceNumber:
          newSourceKind === 'invoice_paid' ? selectedNewSourceInv?.invoiceNumber : undefined,
        initialAmountBani: baniToString(parsed),
        note: newSourceNote.trim() || undefined
      });
      if (mode.kind === 'create_source') {
        onClose();
        return;
      }
      setSelectedSourceId(created.id);
      if (targetInvoice) {
        const avail = stringToBani(created.remainingBani);
        const autoAmt = targetNetToPay < avail ? targetNetToPay : avail;
        setAllocAmountText(autoAmt > 0n ? formatBaniForInput(autoAmt) : '');
      }
      setShowCreateForm(false);
      setNewSourceNote('');
      setFeedbackRo(`Avans adăugat (${formatRon(created.initialAmountBani)}).`);
    } catch (err) {
      setErrorRo(splitFriendlyError(err, 'Nu am putut salva sursa de avans.').messageRo);
    } finally {
      setBusy(false);
    }
  }

  async function handleUndoAllocation(allocationId: string) {
    setBusy(true);
    setErrorRo(null);
    setFeedbackRo(null);
    try {
      await onReverseAllocation({ allocationId });
      setFeedbackRo('Alocarea a fost anulată, iar soldul avansului a fost restabilit.');
    } catch (err) {
      setErrorRo(splitFriendlyError(err, 'Nu am putut anula alocarea din avans.').messageRo);
    } finally {
      setBusy(false);
    }
  }

  async function handleArchiveSource(sourceId: string) {
    setBusy(true);
    setErrorRo(null);
    setFeedbackRo(null);
    try {
      await onArchiveSource(sourceId);
      setFeedbackRo('Sursa de avans a fost arhivată.');
    } catch (err) {
      setErrorRo(splitFriendlyError(err, 'Nu am putut arhiva sursa de avans.').messageRo);
    } finally {
      setBusy(false);
    }
  }

  const modalTitle =
    mode.kind === 'create_source'
      ? 'Folosește ca sursă de avans'
      : mode.kind === 'manage_location'
        ? `Avansuri — ${locationName}`
        : targetCovered > 0n
          ? 'Gestionează avansul facturii'
          : 'Acoperă factura din avans';

  const remainingAfterPreview =
    targetInvoice && selectedSource && !allocValidationError && parsedAllocBani
      ? {
          invoiceNetAfter: targetNetToPay - parsedAllocBani,
          sourceAvailAfter: stringToBani(selectedSource.remainingBani) - parsedAllocBani
        }
      : null;

  return (
    <div
      className="sheet-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={modalTitle}
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div className="sheet sheet-md">
        <div className="sheet-header">
          <div className="row" style={{ gap: 11, minWidth: 0 }}>
            <div className="advance-modal-icon" aria-hidden="true">
              <Wallet size={18} strokeWidth={1.8} />
            </div>
            <div style={{ minWidth: 0 }}>
              <h2 className="sheet-title">{modalTitle}</h2>
              <p className="sheet-subtitle">
                {locationName}
                {totalLocationAvailableBani > 0n ? (
                  <>
                    {' '}
                    · Avans disponibil:{' '}
                    <strong className="num">{formatRon(totalLocationAvailableBani)}</strong>
                  </>
                ) : null}
              </p>
            </div>
          </div>
          <button
            type="button"
            className="icon-btn"
            aria-label="Închide fereastra"
            disabled={busy}
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>

        <div className="sheet-body">
          {errorRo ? (
            <div className="callout callout-red">
              <AlertTriangle size={16} color="var(--red)" style={{ marginTop: 2, flexShrink: 0 }} />
              <div className="callout-text" style={{ color: 'var(--red)' }}>
                {errorRo}
              </div>
            </div>
          ) : null}

          {feedbackRo ? (
            <div className="callout callout-green">
              <CheckCircle2 size={16} color="var(--green)" style={{ marginTop: 2, flexShrink: 0 }} />
              <div className="callout-text" style={{ color: 'var(--text-primary)' }}>
                {feedbackRo}
              </div>
            </div>
          ) : null}

          {/* Target invoice summary */}
          {targetInvoice ? (
            <div className="card card-padded advance-target-card">
              <div className="row-between" style={{ gap: 12, flexWrap: 'wrap' }}>
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontWeight: 600, fontSize: 14 }}>
                    {targetInvoice.providerName}
                  </div>
                  <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', marginTop: 2 }}>
                    Factura <span className="num">{targetInvoice.invoiceNumber}</span> · Emisă:{' '}
                    <span className="num">{formatRoDate(targetInvoice.issueDate)}</span>
                  </div>
                </div>
                <div style={{ textAlign: 'right' }}>
                  <div className="num" style={{ fontSize: 16, fontWeight: 700 }}>
                    {formatRon(targetNetToPay)}
                  </div>
                  <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                    {targetCovered > 0n
                      ? `din ${formatRon(targetInvoice.remainingBani)} (${formatRon(targetCovered)} deja din avans)`
                      : 'de plată'}
                  </div>
                </div>
              </div>

              {targetInvoice.advanceOverAllocated ? (
                <div className="callout callout-amber" style={{ marginTop: 10, padding: '9px 12px' }}>
                  <AlertTriangle size={15} color="var(--amber)" style={{ flexShrink: 0, marginTop: 1 }} />
                  <div className="callout-text" style={{ fontSize: 12 }}>
                    Portalul raportează acum un rest mai mic decât suma alocată din avans. Anulează
                    alocarea veche și alocă din nou suma corectă.
                  </div>
                </div>
              ) : null}

              {targetActiveAllocations.length > 0 ? (
                <div className="advance-alloc-list">
                  <div className="field-label" style={{ marginTop: 8 }}>
                    Alocări active pe această factură
                  </div>
                  {targetActiveAllocations.map((alloc) => {
                    const src = sourceById.get(alloc.advanceSourceId);
                    const lockedByTransfer = Boolean(targetInvoice.activeTransferId);
                    return (
                      <div key={alloc.id} className="advance-alloc-row">
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div style={{ fontSize: 12.5, fontWeight: 600 }}>
                            {src?.sourceKind === 'invoice_paid'
                              ? `Din factura ${src.sourceInvoiceNumber || 'avans'}`
                              : 'Din credit manual'}
                          </div>
                          <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                            <span className="num">{formatRon(alloc.allocatedBani)}</span>
                            {alloc.note ? ` · ${alloc.note}` : ''}
                          </div>
                        </div>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={busy || lockedByTransfer}
                          title={
                            lockedByTransfer
                              ? 'Nu poți anula alocarea cât timp există un transfer bancar activ sau confirmat pe această factură.'
                              : 'Anulează această alocare și restituie suma în avans'
                          }
                          onClick={() => void handleUndoAllocation(alloc.id)}
                        >
                          <RotateCcw size={13} />
                          Anulează
                        </button>
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </div>
          ) : null}

          {/* Mode: allocate form */}
          {targetInvoice && !showCreateForm && activeSourcesWithBalance.length > 0 && targetNetToPay > 0n ? (
            <form id="advance-alloc-form" onSubmit={handleSubmitAllocate} className="col" style={{ gap: 13 }}>
              <div className="field">
                <div className="row-between">
                  <label className="field-label">Alege sursa de avans disponibil</label>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => setShowCreateForm(true)}
                  >
                    <Plus size={13} />
                    Adaugă avans nou
                  </button>
                </div>
                <div className="col" style={{ gap: 8 }}>
                  {activeSourcesWithBalance.map((src) => {
                    const isSelected = src.id === effectiveSourceId;
                    const init = stringToBani(src.initialAmountBani);
                    const avail = stringToBani(src.remainingBani);
                    const consumed = stringToBani(src.consumedBani);
                    const pct = init > 0n ? Number((consumed * 100n) / init) : 0;
                    const providerMatches =
                      !src.providerName ||
                      src.providerName.trim().toLowerCase() ===
                        targetInvoice.providerName.trim().toLowerCase();
                    return (
                      <button
                        key={src.id}
                        type="button"
                        className={`advance-source-card ${isSelected ? 'active' : ''}`}
                        onClick={() => {
                          setSelectedSourceId(src.id);
                          const autoAmt = targetNetToPay < avail ? targetNetToPay : avail;
                          setAllocAmountText(formatBaniForInput(autoAmt));
                          setErrorRo(null);
                        }}
                      >
                        <div className="row-between" style={{ gap: 10 }}>
                          <div style={{ minWidth: 0, textAlign: 'left' }}>
                            <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                              <span style={{ fontWeight: 600, fontSize: 13 }}>
                                {src.sourceKind === 'invoice_paid'
                                  ? `Factura ${src.sourceInvoiceNumber || 'avans'}`
                                  : 'Credit / avans manual'}
                              </span>
                              {src.providerName ? (
                                <span className={`pill ${providerMatches ? 'pill-green' : 'pill-neutral'}`}>
                                  {src.providerName}
                                </span>
                              ) : (
                                <span className="pill pill-blue">Orice furnizor</span>
                              )}
                            </div>
                            {src.note ? (
                              <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginTop: 2 }}>
                                {src.note}
                              </div>
                            ) : null}
                          </div>
                          <div style={{ textAlign: 'right', flexShrink: 0 }}>
                            <div className="num" style={{ fontWeight: 700, fontSize: 13.5, color: 'var(--accent)' }}>
                              {formatRon(avail)}
                            </div>
                            <div className="num" style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>
                              din {formatRon(init)}
                            </div>
                          </div>
                        </div>
                        <div className="advance-progress-track" aria-hidden="true">
                          <div
                            className="advance-progress-fill"
                            style={{ width: `${Math.min(100, Math.max(0, pct))}%` }}
                          />
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="grid-2">
                <div className="field">
                  <label className="field-label">Suma scăzută din avans (RON)</label>
                  <input
                    type="text"
                    className="input num"
                    value={allocAmountText}
                    onChange={(e) => {
                      setAllocAmountText(e.target.value);
                      setErrorRo(null);
                    }}
                    placeholder="Ex: 150,00"
                    required
                  />
                  {allocValidationError ? (
                    <span className="field-hint" style={{ color: 'var(--red)' }}>
                      {allocValidationError}
                    </span>
                  ) : null}
                </div>
                <div className="field">
                  <label className="field-label">Notă opțională</label>
                  <input
                    type="text"
                    className="input"
                    value={allocNote}
                    onChange={(e) => setAllocNote(e.target.value)}
                    placeholder="Ex: Compensare regularizare"
                    maxLength={240}
                  />
                </div>
              </div>

              {remainingAfterPreview ? (
                <div className="advance-preview-box">
                  <Info size={15} color="var(--accent)" style={{ marginTop: 2, flexShrink: 0 }} />
                  <div className="col" style={{ gap: 3, fontSize: 12.5 }}>
                    <div>
                      {remainingAfterPreview.invoiceNetAfter === 0n ? (
                        <>
                          Factura va fi <strong>acoperită integral din avans</strong> (0,00 RON de
                          plată prin BCR George).
                        </>
                      ) : (
                        <>
                          Rămâne de achitat prin BCR George diferența exactă de{' '}
                          <strong className="num">
                            {formatRon(remainingAfterPreview.invoiceNetAfter)}
                          </strong>
                          .
                        </>
                      )}
                    </div>
                    <div style={{ color: 'var(--text-secondary)' }}>
                      Sold avans rămas după alocare:{' '}
                      <strong className="num">
                        {formatRon(remainingAfterPreview.sourceAvailAfter)}
                      </strong>
                    </div>
                  </div>
                </div>
              ) : null}
            </form>
          ) : null}

          {/* Mode: create_source or inline add source */}
          {showCreateForm ? (
            <form id="advance-create-form" onSubmit={handleSubmitCreateSource} className="card card-padded col" style={{ gap: 12 }}>
              <div className="row-between">
                <div className="row" style={{ gap: 7 }}>
                  <Coins size={16} color="var(--accent)" />
                  <span style={{ fontWeight: 600, fontSize: 13.5 }}>
                    {mode.kind === 'create_source'
                      ? `Înregistrează factura ${sourceInvoiceForCreate?.invoiceNumber ?? ''} ca avans`
                      : 'Adaugă o sursă nouă de avans'}
                  </span>
                </div>
                {mode.kind !== 'create_source' && activeSourcesWithBalance.length > 0 ? (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => setShowCreateForm(false)}
                  >
                    Înapoi la alocare
                  </button>
                ) : null}
              </div>

              {mode.kind !== 'create_source' ? (
                <div className="segmented" role="group" aria-label="Tip sursă de avans" style={{ alignSelf: 'flex-start' }}>
                  <button
                    type="button"
                    className={`segmented-btn ${newSourceKind === 'invoice_paid' ? 'active' : ''}`}
                    onClick={() => {
                      setNewSourceKind('invoice_paid');
                      if (selectedNewSourceInv) {
                        setNewSourceAmountText(
                          formatBaniForInput(stringToBani(selectedNewSourceInv.sumaBani))
                        );
                      }
                    }}
                  >
                    Factură achitată
                  </button>
                  <button
                    type="button"
                    className={`segmented-btn ${newSourceKind === 'manual_credit' ? 'active' : ''}`}
                    onClick={() => setNewSourceKind('manual_credit')}
                  >
                    Credit manual
                  </button>
                </div>
              ) : null}

              {newSourceKind === 'invoice_paid' && mode.kind !== 'create_source' ? (
                paidCandidateInvoices.length > 0 ? (
                  <div className="field">
                    <label className="field-label">Factură de avans achitată</label>
                    <select
                      className="select"
                      value={newSourceInvoiceId}
                      onChange={(e) => {
                        setNewSourceInvoiceId(e.target.value);
                        const found = paidCandidateInvoices.find((i) => i.id === e.target.value);
                        if (found) {
                          setNewSourceAmountText(formatBaniForInput(stringToBani(found.sumaBani)));
                        }
                      }}
                    >
                      {paidCandidateInvoices.map((inv) => (
                        <option key={inv.id} value={inv.id}>
                          {inv.providerName} · Nr. {inv.invoiceNumber} · {formatRon(inv.sumaBani)} (
                          {formatRoDate(inv.issueDate)})
                        </option>
                      ))}
                    </select>
                  </div>
                ) : (
                  <div className="onboard-loc-note-inline">
                    <Info size={14} color="var(--accent)" style={{ flexShrink: 0, marginTop: 1 }} />
                    <span>
                      Nu există încă facturi achitate disponibile la această locație. Poți adăuga un
                      credit manual.
                    </span>
                  </div>
                )
              ) : null}

              <div className="grid-2">
                <div className="field">
                  <label className="field-label">
                    Sumă inițială avans (RON)
                    {newSourceKind === 'invoice_paid' && selectedNewSourceInv
                      ? ` · max. ${formatRon(selectedNewSourceInv.sumaBani)}`
                      : ''}
                  </label>
                  <input
                    type="text"
                    className="input num"
                    value={newSourceAmountText}
                    onChange={(e) => {
                      setNewSourceAmountText(e.target.value);
                      setErrorRo(null);
                    }}
                    placeholder="Ex: 500,00"
                    required
                  />
                </div>
                <div className="field">
                  <label className="field-label">Notă (opțional)</label>
                  <input
                    type="text"
                    className="input"
                    value={newSourceNote}
                    onChange={(e) => setNewSourceNote(e.target.value)}
                    placeholder="Ex: Factură în avans gaze"
                    maxLength={240}
                  />
                </div>
              </div>

              <label className="row" style={{ gap: 8, cursor: 'pointer', fontSize: 12.5 }}>
                <input
                  type="checkbox"
                  className="checkbox"
                  checked={anyProvider}
                  onChange={(e) => setAnyProvider(e.target.checked)}
                />
                <span>Valabil pentru orice furnizor al acestei biserici</span>
              </label>
            </form>
          ) : null}

          {/* Mode: manage_location list */}
          {mode.kind === 'manage_location' ? (
            <div className="col" style={{ gap: 12 }}>
              <div className="row-between">
                <div className="field-label">Surse de avans ale locației</div>
                {!showCreateForm ? (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => setShowCreateForm(true)}
                  >
                    <Plus size={13} />
                    Adaugă avans nou
                  </button>
                ) : null}
              </div>

              {locationSources.length === 0 ? (
                <div className="card empty-state" style={{ padding: '24px 16px' }}>
                  <p className="empty-desc">
                    Nu există încă surse de avans înregistrate pentru această locație.
                  </p>
                </div>
              ) : (
                locationSources.map((src) => {
                  const init = stringToBani(src.initialAmountBani);
                  const consumed = stringToBani(src.consumedBani);
                  const avail = stringToBani(src.remainingBani);
                  const pct = init > 0n ? Number((consumed * 100n) / init) : 0;
                  const srcAllocs = advanceAllocations.filter(
                    (a) => a.advanceSourceId === src.id && a.status === 'active'
                  );
                  return (
                    <div key={src.id} className="card card-padded col" style={{ gap: 10 }}>
                      <div className="row-between" style={{ gap: 10, flexWrap: 'wrap' }}>
                        <div style={{ minWidth: 0 }}>
                          <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                            <strong style={{ fontSize: 13.5 }}>
                              {src.sourceKind === 'invoice_paid'
                                ? `Factura ${src.sourceInvoiceNumber || 'avans'}`
                                : 'Credit / avans manual'}
                            </strong>
                            <span
                              className={`pill ${src.status === 'active' ? 'pill-green' : 'pill-neutral'}`}
                            >
                              {src.status === 'active' ? 'Activ' : 'Arhivat'}
                            </span>
                            {src.providerName ? (
                              <span className="pill pill-neutral">{src.providerName}</span>
                            ) : null}
                          </div>
                          {src.note ? (
                            <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 2 }}>
                              {src.note}
                            </div>
                          ) : null}
                        </div>

                        <div className="row" style={{ gap: 10 }}>
                          <div style={{ textAlign: 'right' }}>
                            <div className="num" style={{ fontWeight: 700, fontSize: 14, color: 'var(--accent)' }}>
                              {formatRon(avail)}
                            </div>
                            <div className="num" style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>
                              din {formatRon(init)}
                            </div>
                          </div>
                          {src.status === 'active' ? (
                            <button
                              type="button"
                              className="icon-btn"
                              title="Arhivează sursa de avans"
                              aria-label="Arhivează sursa de avans"
                              disabled={busy}
                              onClick={() => void handleArchiveSource(src.id)}
                            >
                              <Archive size={14} />
                            </button>
                          ) : null}
                        </div>
                      </div>

                      <div className="advance-progress-track" aria-hidden="true">
                        <div
                          className="advance-progress-fill"
                          style={{ width: `${Math.min(100, Math.max(0, pct))}%` }}
                        />
                      </div>

                      {srcAllocs.length > 0 ? (
                        <div className="advance-alloc-list">
                          {srcAllocs.map((alloc) => {
                            const invObj = invoices.find((i) => i.id === alloc.targetInvoiceRecordId);
                            const lockedByTransfer = Boolean(invObj?.activeTransferId);
                            return (
                              <div key={alloc.id} className="advance-alloc-row">
                                <div style={{ minWidth: 0, flex: 1 }}>
                                  <div style={{ fontSize: 12.5, fontWeight: 500 }}>
                                    {alloc.targetProviderName} · Nr.{' '}
                                    <span className="num">{alloc.targetInvoiceNumber}</span>
                                  </div>
                                  <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                                    <span className="num">{formatRon(alloc.allocatedBani)}</span> ·{' '}
                                    <span className="num">{formatRoDate(alloc.targetIssueDate)}</span>
                                  </div>
                                </div>
                                <button
                                  type="button"
                                  className="btn btn-secondary btn-sm"
                                  disabled={busy || lockedByTransfer}
                                  title={
                                    lockedByTransfer
                                      ? 'Transfer activ sau confirmat pe această factură — anularea este blocată.'
                                      : 'Anulează alocarea'
                                  }
                                  onClick={() => void handleUndoAllocation(alloc.id)}
                                >
                                  <RotateCcw size={13} />
                                  Anulează
                                </button>
                              </div>
                            );
                          })}
                        </div>
                      ) : (
                        <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>
                          Nicio factură acoperită încă din acest avans.
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          ) : null}
        </div>

        <div className="sheet-footer">
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={onClose}>
            Închide
          </button>

          <div className="row" style={{ gap: 8 }}>
            {showCreateForm ? (
              <button
                type="submit"
                form="advance-create-form"
                className="btn btn-primary"
                disabled={busy}
              >
                {busy ? 'Se salvează…' : 'Salvează avansul'}
              </button>
            ) : targetInvoice && activeSourcesWithBalance.length > 0 && targetNetToPay > 0n ? (
              <button
                type="submit"
                form="advance-alloc-form"
                className="btn btn-primary"
                disabled={busy || Boolean(allocValidationError)}
              >
                {busy ? 'Se aplică…' : 'Aplică scăderea din avans'}
              </button>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
};
