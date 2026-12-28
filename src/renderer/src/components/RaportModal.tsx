import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  BarChart3,
  Calendar,
  CheckCircle2,
  Download,
  FileText,
  Info,
  X
} from 'lucide-react';
import { formatRon, stringToBani } from '@shared/money';
import type {
  CashierMonthlyPdfExportResult,
  ChurchLocation,
  MonthlyCommunityReport,
  ReportDateAxis
} from '@shared/types';
import { formatMonthLabel, formatRoDate, splitFriendlyError } from '@renderer/src/utils/formatters';

export interface RaportModalProps {
  locations: ChurchLocation[];
  portalAccounts?: Array<{ id: string; label: string; kind: 'biserici' | 'personal' }>;
  activePortalAccountId?: string | null;
  availableYears: number[];
  onGenerateReport: (input: {
    axis: ReportDateAxis;
    year?: number | null;
    month?: string | null;
    portalAccountId?: string | null;
    consumptionId?: string | null;
  }) => Promise<MonthlyCommunityReport>;
  onExportCsv: (input: {
    axis: ReportDateAxis;
    year?: number | null;
    month?: string | null;
    portalAccountId?: string | null;
    consumptionId?: string | null;
  }) => Promise<{ exported: boolean; cancelled?: boolean; filePath: string | null }>;
  onExportCashierPdf?: (input: {
    axis: ReportDateAxis;
    year?: number | null;
    month?: string | null;
    portalAccountId?: string | null;
    consumptionId?: string | null;
  }) => Promise<CashierMonthlyPdfExportResult>;
  onJumpToInvoice: (invoiceRecordId: string) => void;
  onClose: () => void;
}

const MONTH_OPTIONS = [
  ['01', 'Ianuarie'],
  ['02', 'Februarie'],
  ['03', 'Martie'],
  ['04', 'Aprilie'],
  ['05', 'Mai'],
  ['06', 'Iunie'],
  ['07', 'Iulie'],
  ['08', 'August'],
  ['09', 'Septembrie'],
  ['10', 'Octombrie'],
  ['11', 'Noiembrie'],
  ['12', 'Decembrie']
] as const;

export const RaportModal: React.FC<RaportModalProps> = ({
  locations,
  portalAccounts = [],
  activePortalAccountId = null,
  availableYears,
  onGenerateReport,
  onExportCsv,
  onExportCashierPdf,
  onJumpToInvoice,
  onClose
}) => {
  const [axis, setAxis] = useState<ReportDateAxis>('invoice_month');
  const [year, setYear] = useState<number | null>(null);
  const [monthNum, setMonthNum] = useState<string>('all');
  const [selectedCommunityKey, setSelectedCommunityKey] = useState<string>('all');
  const scopedLocations = useMemo(() => {
    if (!activePortalAccountId || portalAccounts.length < 2) return locations;
    return locations.filter((l) => l.portalAccountId === activePortalAccountId);
  }, [locations, activePortalAccountId, portalAccounts.length]);
  const [report, setReport] = useState<MonthlyCommunityReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportingPdf, setExportingPdf] = useState(false);
  const [errorRo, setErrorRo] = useState<string | null>(null);
  const [pdfFeedback, setPdfFeedback] = useState<{
    messageRo: string;
    excludedNoteRo: string | null;
  } | null>(null);

  const selectedCommunity = useMemo<{
    portalAccountId: string | null;
    consumptionId: string | null;
  }>(() => {
    if (selectedCommunityKey === 'all') {
      return { portalAccountId: null, consumptionId: null };
    }
    const sepIdx = selectedCommunityKey.indexOf('::');
    if (sepIdx === -1) {
      return { portalAccountId: null, consumptionId: selectedCommunityKey };
    }
    return {
      portalAccountId: selectedCommunityKey.slice(0, sepIdx),
      consumptionId: selectedCommunityKey.slice(sepIdx + 2)
    };
  }, [selectedCommunityKey]);

  const effectiveMonth = useMemo(() => {
    if (year !== null && monthNum !== 'all') {
      return `${year}-${monthNum}`;
    }
    return null;
  }, [year, monthNum]);

  const sortedChurches = useMemo(
    () =>
      [...scopedLocations].sort(
        (a, b) =>
          a.name.localeCompare(b.name, 'ro') ||
          a.portalAccountId.localeCompare(b.portalAccountId)
      ),
    [scopedLocations]
  );

  const yearChoices = useMemo(() => {
    const set = new Set<number>(availableYears);
    if (report) {
      for (const row of report.rows) {
        const y = Number.parseInt(row.period.slice(0, 4), 10);
        if (Number.isFinite(y) && y >= 2000) set.add(y);
      }
    }
    return Array.from(set).sort((a, b) => b - a);
  }, [availableYears, report]);

  const selectedLocationObj = useMemo(() => {
    if (!selectedCommunity.consumptionId) return null;
    return (
      locations.find(
        (loc) =>
          loc.consumptionId === selectedCommunity.consumptionId &&
          (!selectedCommunity.portalAccountId ||
            loc.portalAccountId === selectedCommunity.portalAccountId)
      ) ?? null
    );
  }, [locations, selectedCommunity.consumptionId, selectedCommunity.portalAccountId]);

  const isPersonalSelected = Boolean(
    selectedLocationObj?.rule === 'PERSONAL_NO_CASHIER' ||
      portalAccounts.find((a) => a.id === (selectedCommunity.portalAccountId ?? activePortalAccountId))?.kind === 'personal' ||
      (report &&
        selectedCommunity.consumptionId &&
        report.rows.length > 0 &&
        report.rows.every((r) => r.isPersonalLocation))
  );

  const hasConfirmedPayments = Boolean(
    report &&
      report.rows.some(
        (r) =>
          !r.isPersonalLocation &&
          !r.isOffsettingPair &&
          !r.hasDataContradiction &&
          stringToBani(r.paidToConferenceBani) > 0n
      )
  );

  const pdfDisabledReason = !onExportCashierPdf
    ? 'Exportul PDF pentru casier nu este disponibil.'
    : selectedCommunityKey === 'all'
      ? 'Selectează o singură biserică pentru a genera rezumatul PDF pentru casier.'
      : isPersonalSelected
        ? 'Rezumatul PDF pentru casier nu se generează pentru locațiile personale.'
        : !hasConfirmedPayments
          ? 'Nu există plăți confirmate pentru biserica și perioada selectată.'
          : null;

  const canExportCashierPdf =
    Boolean(onExportCashierPdf) &&
    !exporting &&
    !exportingPdf &&
    !loading &&
    Boolean(report) &&
    pdfDisabledReason === null;

  const effectivePortalAccountId =
    selectedCommunity.portalAccountId ??
    (portalAccounts.length >= 2 ? activePortalAccountId : null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setErrorRo(null);
    setPdfFeedback(null);
    void onGenerateReport({
      axis,
      year,
      month: effectiveMonth,
      portalAccountId: effectivePortalAccountId,
      consumptionId: selectedCommunity.consumptionId
    })
      .then((res) => {
        if (!cancelled) setReport(res);
      })
      .catch((err) => {
        if (!cancelled) {
          setErrorRo(
            splitFriendlyError(err, 'Nu am putut genera raportul comunităților.').messageRo
          );
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [
    axis,
    year,
    effectiveMonth,
    effectivePortalAccountId,
    selectedCommunity.consumptionId,
    onGenerateReport
  ]);

  async function handleExport() {
    setExporting(true);
    setErrorRo(null);
    try {
      await onExportCsv({
        axis,
        year,
        month: effectiveMonth,
        portalAccountId: effectivePortalAccountId,
        consumptionId: selectedCommunity.consumptionId
      });
    } catch (err) {
      setErrorRo(splitFriendlyError(err, 'Nu am putut exporta fișierul CSV.').messageRo);
    } finally {
      setExporting(false);
    }
  }

  async function handleExportCashierPdf() {
    if (!onExportCashierPdf || !canExportCashierPdf) return;
    setExportingPdf(true);
    setErrorRo(null);
    setPdfFeedback(null);
    try {
      const res = await onExportCashierPdf({
        axis,
        year,
        month: effectiveMonth,
        portalAccountId: effectivePortalAccountId,
        consumptionId: selectedCommunity.consumptionId
      });
      if (res.exported && !res.cancelled) {
        const countLabel = res.confirmedCount === 1 ? 'plată confirmată' : 'plăți confirmate';
        const excludedNoteRo =
          res.excludedUncertainCount > 0
            ? `${res.excludedUncertainCount} ${
                res.excludedUncertainCount === 1
                  ? 'operațiune incertă sau neconfirmată a fost exclusă'
                  : 'operațiuni incerte sau neconfirmate au fost excluse'
              } din rezumat.`
            : null;
        setPdfFeedback({
          messageRo: `PDF salvat: ${res.confirmedCount} ${countLabel} · ${formatRon(res.totalConfirmedBani)}`,
          excludedNoteRo
        });
      }
    } catch (err) {
      setErrorRo(
        splitFriendlyError(err, 'Nu am putut exporta rezumatul PDF pentru casier.').messageRo
      );
    } finally {
      setExportingPdf(false);
    }
  }

  const busyAny = exporting || exportingPdf;

  return (
    <div className="sheet-backdrop" onClick={() => !busyAny && onClose()}>
      <div
        className="sheet"
        style={{ maxWidth: 'min(calc(100vw - 24px), 860px)' }}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby="raport-modal-title"
      >
        {/* Pinned Header */}
        <div className="sheet-header">
          <div className="row" style={{ gap: 10 }}>
            <BarChart3 size={19} color="var(--accent)" />
            <div>
              <h2 id="raport-modal-title" className="sheet-title">
                Raport lunar și anual pe comunități
              </h2>
              <p className="sheet-subtitle">
                Centralizare exactă a facturilor emise și achitate, gata pentru export CSV.
              </p>
            </div>
          </div>
          <button
            type="button"
            className="icon-btn"
            aria-label="Închide"
            disabled={busyAny}
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="sheet-body">
          {/* 2-Axis Toggle & Filters */}
          <div className="card card-padded col" style={{ gap: 12 }}>
            <div className="row-between" style={{ flexWrap: 'wrap', gap: 10 }}>
              <div className="row" style={{ gap: 7 }}>
                <Calendar size={14} color="var(--accent)" />
                <span style={{ fontWeight: 600, fontSize: 13 }}>Grupare calendaristică</span>
              </div>

              <div className="segmented" role="tablist" aria-label="Axă dată raport">
                <button
                  type="button"
                  role="tab"
                  aria-selected={axis === 'invoice_month'}
                  className={`segmented-btn ${axis === 'invoice_month' ? 'active' : ''}`}
                  onClick={() => setAxis('invoice_month')}
                >
                  După luna facturii
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={axis === 'payment_date'}
                  className={`segmented-btn ${axis === 'payment_date' ? 'active' : ''}`}
                  onClick={() => setAxis('payment_date')}
                >
                  După data plății
                </button>
              </div>
            </div>

            <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
              <select
                className="select"
                style={{ width: 140, height: 34 }}
                value={year === null ? 'all' : String(year)}
                onChange={(e) => {
                  const v = e.target.value;
                  if (v === 'all') {
                    setYear(null);
                    setMonthNum('all');
                  } else {
                    setYear(Number.parseInt(v, 10));
                  }
                }}
                aria-label="Filtrează după an"
              >
                <option value="all">Toți anii</option>
                {yearChoices.map((y) => (
                  <option key={y} value={String(y)}>
                    {y}
                  </option>
                ))}
              </select>

              <select
                className="select"
                style={{ width: 155, height: 34 }}
                disabled={year === null}
                value={year === null ? 'all' : monthNum}
                onChange={(e) => setMonthNum(e.target.value)}
                aria-label="Filtrează după lună"
              >
                <option value="all">Toate lunile</option>
                {MONTH_OPTIONS.map(([code, label]) => (
                  <option key={code} value={code}>
                    {label}
                  </option>
                ))}
              </select>

              <select
                className="select"
                style={{ flex: '1 1 200px', height: 34 }}
                value={selectedCommunityKey}
                onChange={(e) => setSelectedCommunityKey(e.target.value)}
                aria-label="Filtrează după comunitate"
              >
                <option value="all">Toate comunitățile</option>
                {sortedChurches.map((loc) => {
                  const key = `${loc.portalAccountId}::${loc.consumptionId}`;
                  return (
                    <option key={key} value={key}>
                      {loc.name}
                      {loc.rule === 'PERSONAL_NO_CASHIER' ? ' (Personal)' : ''}
                    </option>
                  );
                })}
              </select>
            </div>

            <div className="row" style={{ gap: 7, fontSize: 12, color: 'var(--text-secondary)' }}>
              <Info size={14} color="var(--text-tertiary)" style={{ flexShrink: 0 }} />
              <span>
                Facturile ascunse sunt excluse automat. Facturile emise într-o lună și achitate
                ulterior apar exact pe axa aleasă, fără dublare.
              </span>
            </div>
          </div>

          {errorRo ? (
            <div className="callout callout-red">
              <AlertTriangle size={16} color="var(--red)" style={{ flexShrink: 0 }} />
              <div className="callout-text">{errorRo}</div>
            </div>
          ) : null}

          {pdfFeedback ? (
            <div className="callout callout-green" style={{ padding: '10px 13px' }}>
              <CheckCircle2
                size={16}
                color="var(--green)"
                style={{ marginTop: 2, flexShrink: 0 }}
              />
              <div className="callout-body">
                <div className="callout-title" style={{ fontSize: 13 }}>
                  {pdfFeedback.messageRo}
                </div>
                {pdfFeedback.excludedNoteRo ? (
                  <div className="callout-text">{pdfFeedback.excludedNoteRo}</div>
                ) : null}
              </div>
            </div>
          ) : null}

          {loading && !report ? (
            <div className="card empty-state" style={{ padding: '28px 20px' }}>
              <p className="empty-desc">Se calculează raportul comunităților…</p>
            </div>
          ) : report ? (
            <>
              {/* 3 (or 4 with advances) Clean Summary Cards */}
              {(() => {
                const hasAdvancesInReport =
                  stringToBani(report.totals.coveredByAdvanceBani ?? '0') > 0n;
                return (
                  <>
                    <div
                      style={{
                        display: 'grid',
                        gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))',
                        gap: 10
                      }}
                    >
                      <div className="card card-padded" style={{ padding: '13px 16px' }}>
                        <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>Facturat</div>
                        <div className="num" style={{ fontSize: 19, fontWeight: 700, marginTop: 3 }}>
                          {formatRon(report.totals.invoicedBani)}
                        </div>
                        <div style={{ fontSize: 11.5, color: 'var(--text-tertiary)' }} className="num">
                          {report.totals.invoiceCount}{' '}
                          {report.totals.invoiceCount === 1 ? 'factură' : 'facturi'}
                        </div>
                      </div>

                      <div className="card card-padded" style={{ padding: '13px 16px' }}>
                        <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>Plătit</div>
                        <div
                          className="num"
                          style={{ fontSize: 19, fontWeight: 700, marginTop: 3, color: 'var(--green)' }}
                        >
                          {formatRon(report.totals.paidToConferenceBani)}
                        </div>
                        <div style={{ fontSize: 11.5, color: 'var(--text-tertiary)' }}>
                          Confirmate către Conferință
                        </div>
                      </div>

                      {hasAdvancesInReport ? (
                        <div className="card card-padded" style={{ padding: '13px 16px' }}>
                          <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                            Acoperit din avans
                          </div>
                          <div
                            className="num"
                            style={{
                              fontSize: 19,
                              fontWeight: 700,
                              marginTop: 3,
                              color: 'var(--accent)'
                            }}
                          >
                            {formatRon(report.totals.coveredByAdvanceBani ?? '0')}
                          </div>
                          <div style={{ fontSize: 11.5, color: 'var(--text-tertiary)' }}>
                            Scăzut din avansuri anterioare
                          </div>
                        </div>
                      ) : null}

                      <div className="card card-padded" style={{ padding: '13px 16px' }}>
                        <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                          Rămas de plată
                        </div>
                        <div
                          className="num"
                          style={{
                            fontSize: 19,
                            fontWeight: 700,
                            marginTop: 3,
                            color:
                              stringToBani(report.totals.unpaidBani) > 0n
                                ? 'var(--amber)'
                                : 'var(--text-primary)'
                          }}
                        >
                          {formatRon(report.totals.unpaidBani)}
                        </div>
                        <div style={{ fontSize: 11.5, color: 'var(--text-tertiary)' }}>
                          Neachitat în perioada aleasă
                        </div>
                      </div>
                    </div>

              {report.groups.length === 0 ? (
                <div className="card empty-state" style={{ padding: '28px 20px' }}>
                  <div className="empty-icon">
                    <BarChart3 size={22} />
                  </div>
                  <h3 className="empty-title">Nicio înregistrare pentru filtrele selectate</h3>
                  <p className="empty-desc">
                    Încearcă o altă axă calendaristică sau selectează „Toți anii” / „Toate
                    comunitățile”.
                  </p>
                </div>
              ) : (
                <>
                  {/* Community Summary Table */}
                  <section>
                    <h3 className="section-heading">Sumar pe comunități și perioade</h3>
                    <div className="card" style={{ overflowX: 'auto' }}>
                      <table
                        style={{
                          width: '100%',
                          borderCollapse: 'collapse',
                          fontSize: 13
                        }}
                      >
                        <thead>
                          <tr
                            style={{
                              borderBottom: '1px solid var(--border-hairline)',
                              color: 'var(--text-secondary)',
                              fontSize: 12,
                              textAlign: 'left'
                            }}
                          >
                            <th
                              style={{
                                padding: '10px 14px',
                                fontWeight: 600,
                                whiteSpace: 'nowrap'
                              }}
                            >
                              Perioadă
                            </th>
                            <th style={{ padding: '10px 12px', fontWeight: 600 }}>Comunitate</th>
                            <th
                              style={{
                                padding: '10px 12px',
                                fontWeight: 600,
                                textAlign: 'right',
                                whiteSpace: 'nowrap'
                              }}
                            >
                              Facturi
                            </th>
                            <th
                              style={{
                                padding: '10px 12px',
                                fontWeight: 600,
                                textAlign: 'right',
                                whiteSpace: 'nowrap'
                              }}
                            >
                              Facturat
                            </th>
                            <th
                              style={{
                                padding: '10px 12px',
                                fontWeight: 600,
                                textAlign: 'right',
                                whiteSpace: 'nowrap'
                              }}
                            >
                              Plătit
                            </th>
                            {hasAdvancesInReport ? (
                              <th
                                style={{
                                  padding: '10px 12px',
                                  fontWeight: 600,
                                  textAlign: 'right',
                                  whiteSpace: 'nowrap'
                                }}
                              >
                                Avans
                              </th>
                            ) : null}
                            <th
                              style={{
                                padding: '10px 14px',
                                fontWeight: 600,
                                textAlign: 'right',
                                whiteSpace: 'nowrap'
                              }}
                            >
                              Rămas de plată
                            </th>
                          </tr>
                        </thead>
                        <tbody>
                          {report.groups.map((g) => (
                            <tr
                              key={`${g.period}:${g.portalAccountId}:${g.consumptionId}`}
                              style={{ borderBottom: '1px solid var(--border-hairline)' }}
                            >
                              <td
                                style={{
                                  padding: '10px 14px',
                                  fontWeight: 500,
                                  whiteSpace: 'nowrap'
                                }}
                              >
                                {g.period === 'nedatat' ? 'Nedatat' : formatMonthLabel(g.period)}
                              </td>
                              <td style={{ padding: '10px 12px', fontWeight: 600 }}>
                                {g.locationName}
                              </td>
                              <td
                                style={{
                                  padding: '10px 12px',
                                  textAlign: 'right',
                                  whiteSpace: 'nowrap'
                                }}
                                className="num"
                              >
                                {g.invoiceCount}
                              </td>
                              <td
                                style={{
                                  padding: '10px 12px',
                                  textAlign: 'right',
                                  whiteSpace: 'nowrap'
                                }}
                                className="num"
                              >
                                {formatRon(g.invoicedBani)}
                              </td>
                              <td
                                style={{
                                  padding: '10px 12px',
                                  textAlign: 'right',
                                  color: 'var(--green)',
                                  whiteSpace: 'nowrap'
                                }}
                                className="num"
                              >
                                {formatRon(g.paidToConferenceBani)}
                              </td>
                              {hasAdvancesInReport ? (
                                <td
                                  style={{
                                    padding: '10px 12px',
                                    textAlign: 'right',
                                    color: 'var(--accent)',
                                    whiteSpace: 'nowrap'
                                  }}
                                  className="num"
                                >
                                  {formatRon(g.coveredByAdvanceBani ?? '0')}
                                </td>
                              ) : null}
                              <td
                                style={{
                                  padding: '10px 14px',
                                  textAlign: 'right',
                                  fontWeight: 600,
                                  whiteSpace: 'nowrap',
                                  color:
                                    stringToBani(g.unpaidBani) > 0n
                                      ? 'var(--amber)'
                                      : 'var(--text-secondary)'
                                }}
                                className="num"
                              >
                                {formatRon(g.unpaidBani)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </section>

                  {/* Detailed Invoice List with 1-Click Jump */}
                  <section>
                    <h3 className="section-heading">Detaliu facturi</h3>
                    <div className="card" style={{ overflow: 'hidden' }}>
                      {report.rows.map((row) => {
                        const statusTone = row.isOffsettingPair
                          ? 'pill-neutral'
                          : row.isPartialPaid
                            ? 'pill-amber'
                            : stringToBani(row.unpaidBani) === 0n &&
                                stringToBani(row.paidToConferenceBani) > 0n
                              ? 'pill-green'
                              : 'pill-neutral';

                        return (
                          <div
                            key={row.invoiceRecordId}
                            className="settings-row"
                            style={{ flexWrap: 'wrap', gap: 10, padding: '11px 16px' }}
                          >
                            <div style={{ flex: '1 1 300px', minWidth: 0 }}>
                              <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                                <span className="church-pill">{row.locationName}</span>
                                <span style={{ fontWeight: 600, fontSize: 13.5 }}>
                                  {row.providerName}
                                </span>
                                <span className="pill pill-neutral num">Nr. {row.invoiceNumber}</span>
                                {row.isPersonalLocation ? (
                                  <span className="pill pill-blue">Personal</span>
                                ) : null}
                                <span className={`pill ${statusTone}`}>{row.statusLabelRo}</span>
                                {row.hasDataContradiction ? (
                                  <span
                                    title={
                                      row.dataContradictionNoteRo ??
                                      'Date contradictorii raportate pe portal'
                                    }
                                    style={{
                                      display: 'inline-flex',
                                      alignItems: 'center',
                                      color: 'var(--amber)'
                                    }}
                                  >
                                    <AlertTriangle size={14} />
                                  </span>
                                ) : null}
                              </div>

                              {row.hasDataContradiction && row.dataContradictionNoteRo ? (
                                <div style={{ fontSize: 11.5, color: 'var(--amber)', marginTop: 3 }}>
                                  {row.dataContradictionNoteRo}
                                </div>
                              ) : null}

                              <div
                                style={{
                                  fontSize: 12,
                                  color: 'var(--text-secondary)',
                                  marginTop: 4,
                                  display: 'flex',
                                  gap: 12,
                                  flexWrap: 'wrap'
                                }}
                              >
                                <span>
                                  Emisă:{' '}
                                  <strong className="num">{formatRoDate(row.issueDate)}</strong>
                                </span>
                                <span>
                                  Scadență:{' '}
                                  <strong className="num">{formatRoDate(row.dueDate)}</strong>
                                </span>
                                <span>
                                  Plătită:{' '}
                                  <strong className="num">{formatRoDate(row.paidAt)}</strong>
                                </span>
                              </div>
                            </div>

                            <div className="row" style={{ gap: 10, flexShrink: 0 }}>
                              <div style={{ textAlign: 'right', minWidth: 96 }}>
                                <div
                                  className="num"
                                  style={{ fontWeight: 700, fontSize: 14, whiteSpace: 'nowrap' }}
                                >
                                  {formatRon(row.invoiceAmountBani)}
                                </div>
                                {stringToBani(row.coveredByAdvanceBani ?? '0') > 0n ? (
                                  <div
                                    className="num"
                                    style={{
                                      fontSize: 11.5,
                                      color: 'var(--accent)',
                                      fontWeight: 600,
                                      whiteSpace: 'nowrap'
                                    }}
                                  >
                                    Din avans: {formatRon(row.coveredByAdvanceBani ?? '0')}
                                  </div>
                                ) : null}
                                {stringToBani(row.unpaidBani) > 0n ? (
                                  <div
                                    className="num"
                                    style={{
                                      fontSize: 11.5,
                                      color: 'var(--amber)',
                                      fontWeight: 600,
                                      whiteSpace: 'nowrap'
                                    }}
                                  >
                                    Rămas: {formatRon(row.unpaidBani)}
                                  </div>
                                ) : null}
                              </div>

                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                onClick={() => onJumpToInvoice(row.invoiceRecordId)}
                              >
                                Mergi la factură
                                <ArrowUpRight size={13} />
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </section>
                </>
              )}
                  </>
                );
              })()}
            </>
          ) : null}
        </div>

        {/* Pinned Footer */}
        <div className="sheet-footer" style={{ flexWrap: 'wrap', gap: 8 }}>
          <button type="button" className="btn btn-ghost" disabled={busyAny} onClick={onClose}>
            Închide
          </button>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn btn-secondary"
              disabled={!canExportCashierPdf}
              title={
                pdfDisabledReason ??
                'Generează rezumatul PDF cu plățile confirmate pentru casierul bisericii'
              }
              onClick={() => void handleExportCashierPdf()}
            >
              <FileText size={14} />
              {exportingPdf ? 'Se generează PDF…' : 'Rezumat PDF casier'}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={busyAny || loading || !report}
              onClick={() => void handleExport()}
            >
              <Download size={14} />
              {exporting ? 'Se exportă…' : 'Exportă CSV'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
