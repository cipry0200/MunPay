import React, { memo, useCallback, useMemo, useState } from 'react';
import {
  BarChart3,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CloudDownload,
  Eye,
  EyeOff,
  FileText,
  FileUp,
  FolderOpen,
  FolderUp,
  History,
  MessageSquare,
  RefreshCw,
  Search,
  Trash2
} from 'lucide-react';
import { formatIban } from '@shared/iban';
import { formatRon } from '@shared/money';
import {
  buildTransferSearchHaystack,
  matchesParsedMoney,
  matchesSearchTokens,
  normalizeSearchText,
  parseMoneySearchCriteria,
  tokenizeSearchQuery
} from '@shared/search-normalize';
import type {
  ChurchLocation,
  OpenTransferProofResult,
  PaymentTransfer,
  PortalAccount,
  ReconciliationItem
} from '@shared/types';
import {
  extractInvoiceMonthKey,
  formatMonthLabel,
  formatRoDate,
  formatRoDateTime,
  getProofSourceLabel,
  getTransferStatusMeta
} from '@renderer/src/utils/formatters';

function isFailedAttemptStatus(status: PaymentTransfer['status']): boolean {
  return (
    status === 'ABORTED' ||
    status === 'REJECTED_PRE_SUBMIT' ||
    status === 'EXPIRED_NOT_EXECUTED'
  );
}

function isUnconfirmedTransferStatus(status: PaymentTransfer['status']): boolean {
  return (
    status === 'UNKNOWN_PENDING_RECONCILE' ||
    status === 'INITIATING' ||
    status === 'AWAITING_BIOMETRIC_PAY' ||
    status === 'USER_CONFIRMED' ||
    status === 'DISCOVERED'
  );
}

function canSafelyDeleteTransfer(tr: PaymentTransfer): boolean {
  return (
    isFailedAttemptStatus(tr.status) &&
    !tr.bankOrderId &&
    !tr.portalVerifiedAt
  );
}

function getBillingMonthKey(tr: PaymentTransfer): string {
  const fromIssue = extractInvoiceMonthKey(tr.issueDate);
  if (fromIssue !== '0000-00') return fromIssue;
  const fallback = tr.createdAt.slice(0, 7);
  return /^\d{4}-\d{2}$/.test(fallback) ? fallback : '0000-00';
}

function getTransferSortKey(tr: PaymentTransfer): string {
  if (tr.bankConfirmedAt && /^\d{4}-\d{2}-\d{2}/.test(tr.bankConfirmedAt.trim())) {
    return tr.bankConfirmedAt.trim().slice(0, 10);
  }
  if (tr.issueDate && /^\d{4}-\d{2}-\d{2}/.test(tr.issueDate.trim())) {
    return tr.issueDate.trim().slice(0, 10);
  }
  return tr.createdAt.slice(0, 10);
}

function formatOpReference(raw: string): string {
  const cleaned = raw.trim();
  return /^OP\b/i.test(cleaned) ? cleaned : `OP ${cleaned}`;
}

const PDF_RECOVERABLE_STATUSES: ReadonlySet<PaymentTransfer['status']> = new Set([
  'PDF_VERIFIED',
  'PARTIAL_FAILED_PORTAL',
  'PORTAL_UPLOADED',
  'PARTIAL_FAILED_WHATSAPP'
]);

function needsMissingPdfRecovery(tr: PaymentTransfer): boolean {
  if (tr.status === 'COMPLETED') return false;
  if (tr.proofSource === 'portal_existing') return false;
  if (!PDF_RECOVERABLE_STATUSES.has(tr.status)) return false;
  return (
    !tr.archivedPdfPath ||
    tr.lastErrorCode === 'MISSING_LOCAL_PDF' ||
    tr.lastErrorCode === 'PDF_INTEGRITY_MISMATCH'
  );
}

function toReconcileItem(tr: PaymentTransfer): ReconciliationItem {
  return {
    transferId: tr.id,
    portalAccountId: tr.portalAccountId,
    consumptionId: tr.consumptionId,
    invoiceId: tr.invoiceId,
    invoiceNumber: tr.invoiceNumber,
    locationName: tr.locationName,
    providerName: tr.providerName,
    amountBani: tr.amountBani,
    status: tr.status,
    submittedAt: tr.submittedAt,
    pushExpiresAt: tr.pushExpiresAt,
    secondsRemaining: 0,
    canManualResolve: true,
    bankOrderId: tr.bankOrderId,
    archivedPdfPath: tr.archivedPdfPath,
    lastErrorMessageRo: tr.lastErrorMessageRo
  };
}

const HISTORY_PAGE_SIZE = 100;

interface TransferHistoryRowProps {
  tr: PaymentTransfer;
  loc: ChurchLocation | undefined;
  portalAccountKind?: PortalAccount['kind'];
  isExpanded: boolean;
  isBusy: boolean;
  onToggleExpand: (id: string) => void;
  onOpenPdf: (pdfPath: string) => Promise<void>;
  onOpenTransferProof?: (transferId: string) => Promise<OpenTransferProofResult | void>;
  onRevealPdf: (pdfPath: string) => Promise<void>;
  onResumeTransfer: (item: ReconciliationItem) => void;
  onAutoReconcile: (transferId: string) => void;
  onDeleteFailedTransfer: (transferId: string) => Promise<void>;
  onSendWhatsAppForTransfer: (
    transfer: PaymentTransfer,
    opts?: { explicitManualSend?: boolean }
  ) => Promise<void>;
  onMarkCompletedWithoutWhatsApp: (transferId: string) => Promise<void>;
  onRecoverMissingPdf: (transfer: PaymentTransfer) => void;
}

const TransferHistoryRow = memo<TransferHistoryRowProps>(({
  tr,
  loc,
  portalAccountKind,
  isExpanded,
  isBusy,
  onToggleExpand,
  onOpenPdf,
  onOpenTransferProof,
  onRevealPdf,
  onResumeTransfer,
  onAutoReconcile,
  onDeleteFailedTransfer,
  onSendWhatsAppForTransfer,
  onMarkCompletedWithoutWhatsApp,
  onRecoverMissingPdf
}) => {
  const [openingProof, setOpeningProof] = useState(false);
  const meta = getTransferStatusMeta(tr.status);
  const isPartial =
    tr.status === 'PARTIAL_FAILED_PDF' ||
    tr.status === 'PARTIAL_FAILED_PORTAL' ||
    tr.status === 'PARTIAL_FAILED_WHATSAPP';
  const isUnknown = tr.status === 'UNKNOWN_PENDING_RECONCILE';
  const isUnconfirmed = isUnconfirmedTransferStatus(tr.status);
  const isPortalUploaded = tr.status === 'PORTAL_UPLOADED';
  const isCompleted = tr.status === 'COMPLETED';
  const isNonExecuted = isFailedAttemptStatus(tr.status);
  const canDelete = canSafelyDeleteTransfer(tr);
  const canRecoverPdf = needsMissingPdfRecovery(tr);
  const isArchivedOnPortalOnly = isCompleted && !tr.archivedPdfPath && Boolean(tr.portalBlobId);

  const handleOpenProof = async () => {
    if (openingProof) return;
    setOpeningProof(true);
    try {
      if (onOpenTransferProof) {
        await onOpenTransferProof(tr.id);
      } else if (tr.archivedPdfPath) {
        await onOpenPdf(tr.archivedPdfPath);
      }
    } finally {
      setOpeningProof(false);
    }
  };

  const issueMonthKey = extractInvoiceMonthKey(tr.issueDate);
  const hasIssueMonth = issueMonthKey !== '0000-00';
  const hasCashierPhone = Boolean(loc?.cashierPhoneE164?.trim());
  const isPersonal = loc?.rule === 'PERSONAL_NO_CASHIER' || portalAccountKind === 'personal';
  const wasSkippedWa =
    tr.whatsappMode === 'skipped_user' || tr.whatsappMode === 'skipped_no_phone';

  return (
    <div style={{ borderBottom: '1px solid var(--border-hairline)' }}>
      <div
        className="settings-row"
        style={{ borderBottom: 'none', cursor: 'pointer' }}
        onClick={() => onToggleExpand(tr.id)}
      >
        <div className="row" style={{ flex: 1, minWidth: 0, gap: 10 }}>
          {isExpanded ? (
            <ChevronDown size={15} color="var(--text-tertiary)" style={{ flexShrink: 0 }} />
          ) : (
            <ChevronRight size={15} color="var(--text-tertiary)" style={{ flexShrink: 0 }} />
          )}
          <div style={{ minWidth: 0, flex: 1 }}>
            <div className="row" style={{ gap: 7, flexWrap: 'wrap' }}>
              <span className="church-pill">{tr.locationName}</span>
              <span style={{ fontWeight: 600 }}>{tr.providerName}</span>
              {hasIssueMonth ? (
                <span className="pill pill-neutral">
                  Factura {formatMonthLabel(issueMonthKey)}
                </span>
              ) : null}
              <span className={`pill pill-${meta.tone}`}>{meta.label}</span>
              {isArchivedOnPortalOnly ? (
                <span className="pill pill-neutral">Arhivată pe portal</span>
              ) : null}
            </div>
            <div
              style={{
                fontSize: 12.5,
                color: 'var(--text-secondary)',
                marginTop: 3
              }}
            >
              Nr. <span className="num">{tr.invoiceNumber}</span> · Emisă:{' '}
              <span className="num">{formatRoDate(tr.issueDate)}</span> ·{' '}
              {isNonExecuted ? (
                <>
                  Încercare: <span className="num">{formatRoDateTime(tr.createdAt)}</span>
                </>
              ) : isUnconfirmed ? (
                <>
                  Inițiată:{' '}
                  <span className="num">{formatRoDateTime(tr.submittedAt ?? tr.createdAt)}</span>
                </>
              ) : tr.bankConfirmedAt ? (
                <>
                  Plătită:{' '}
                  <span className="num">
                    {/^\d{4}-\d{2}-\d{2}$/.test(tr.bankConfirmedAt.trim())
                      ? formatRoDate(tr.bankConfirmedAt)
                      : formatRoDateTime(tr.bankConfirmedAt)}
                  </span>
                </>
              ) : tr.proofSource === 'portal_existing' ? (
                <span>Achitată pe portal</span>
              ) : (
                <span>Data plății necunoscută</span>
              )}
              {!isNonExecuted &&
              !isUnconfirmed &&
              tr.bankVerifiedAt &&
              (!tr.bankConfirmedAt || tr.bankVerifiedAt !== tr.bankConfirmedAt) ? (
                <>
                  {' '}
                  · Verificată la:{' '}
                  <span className="num">{formatRoDateTime(tr.bankVerifiedAt)}</span>
                </>
              ) : null}
            </div>
            {isUnknown ? (
              <div style={{ fontSize: 12, color: 'var(--amber)', marginTop: 3 }}>
                Verifică doar în citire în BCR George; dacă plata e confirmată, descarcă dovada
                PDF și o încarcă automat pe portal (fără plată nouă).
              </div>
            ) : isUnconfirmed ? (
              <div style={{ fontSize: 12, color: 'var(--amber)', marginTop: 3 }}>
                Verifică în BCR George înainte de orice acțiune — nu iniția o plată nouă.
              </div>
            ) : null}
          </div>
        </div>

        <div
          className="row"
          style={{ gap: 8, flexShrink: 0, flexWrap: 'wrap', justifyContent: 'flex-end' }}
          onClick={(e) => e.stopPropagation()}
        >
          <span className="num" style={{ fontWeight: 700, fontSize: 14.5 }}>
            {formatRon(tr.amountBani)}
          </span>

          {tr.archivedPdfPath && !canRecoverPdf ? (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={openingProof}
              onClick={() => void handleOpenProof()}
            >
              {openingProof ? (
                <RefreshCw size={13} className="spin" />
              ) : (
                <FileText size={13} />
              )}
              Deschide PDF
            </button>
          ) : null}

          {isArchivedOnPortalOnly && onOpenTransferProof ? (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={openingProof || isBusy}
              onClick={() => void handleOpenProof()}
            >
              {openingProof ? (
                <RefreshCw size={13} className="spin" />
              ) : (
                <CloudDownload size={13} />
              )}
              Deschide de pe portal
            </button>
          ) : null}

          {canRecoverPdf ? (
            <button
              type="button"
              className="btn btn-amber btn-sm"
              disabled={isBusy}
              onClick={() => onRecoverMissingPdf(tr)}
            >
              <FileUp size={13} />
              Recuperează dovada PDF
            </button>
          ) : null}

          {isPortalUploaded && !isPersonal ? (
            hasCashierPhone ? (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={isBusy}
                onClick={() => void onSendWhatsAppForTransfer(tr)}
              >
                <MessageSquare size={13} />
                Trimite pe WhatsApp
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={isBusy}
                onClick={() => void onMarkCompletedWithoutWhatsApp(tr.id)}
              >
                <CheckCircle2 size={13} />
                Finalizează fără WhatsApp
              </button>
            )
          ) : null}

          {isCompleted && !isPersonal && tr.proofSource !== 'portal_existing' ? (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={isBusy}
              onClick={() => void onSendWhatsAppForTransfer(tr, { explicitManualSend: true })}
            >
              <MessageSquare size={13} />
              {wasSkippedWa ? 'Trimite dovada' : 'Trimite dovada din nou'}
            </button>
          ) : null}

          {isPartial ? (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={isBusy}
              onClick={() => onResumeTransfer(toReconcileItem(tr))}
            >
              Reia
            </button>
          ) : null}

          {isUnknown ? (
            <button
              type="button"
              className="btn btn-amber btn-sm"
              disabled={isBusy}
              title="Verifică doar în citire în BCR George; dacă plata e confirmată, descarcă dovada PDF și o încarcă automat pe portal (fără plată nouă)."
              onClick={() => onAutoReconcile(tr.id)}
            >
              <RefreshCw size={13} className={isBusy ? 'spin' : undefined} />
              Verifică starea
            </button>
          ) : null}

          {canDelete ? (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={isBusy}
              title="Șterge această încercare neexecutată"
              onClick={() => void onDeleteFailedTransfer(tr.id)}
            >
              <Trash2 size={13} color="var(--red)" />
              Șterge
            </button>
          ) : null}
        </div>
      </div>

      {isExpanded ? (
        <div
          style={{
            padding: '12px 22px 16px 46px',
            background: 'var(--bg-subtle)',
            borderTop: '1px solid var(--border-hairline)'
          }}
        >
          <div className="kv-grid">
            <div>
              <div className="kv-label">Referință plată</div>
              <div className="kv-value mono selectable" style={{ fontSize: 12.5 }}>
                {tr.paymentReference}
              </div>
            </div>
            <div>
              <div className="kv-label">Sursă dovadă / Ordin bancă</div>
              <div className="kv-value" style={{ fontSize: 13 }}>
                {getProofSourceLabel(tr.proofSource)}
                {tr.bankOrderId ? (
                  <span className="mono"> · {tr.bankOrderId}</span>
                ) : tr.bankPrintedReference ? (
                  <span className="mono"> · {formatOpReference(tr.bankPrintedReference)}</span>
                ) : null}
                {tr.bankStatusEvidence === 'executed' || tr.bankStatusEvidence === 'registered' ? (
                  <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 2 }}>
                    {tr.bankStatusEvidence === 'executed'
                      ? 'Executată în bancă'
                      : 'Înregistrată în bancă'}
                  </div>
                ) : null}
                {tr.proofVerificationMethod ? (
                  <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 2 }}>
                    {tr.proofVerificationMethod === 'official_modal_dom_verified'
                      ? 'Verificată automat din fereastra oficială BCR'
                      : tr.proofVerificationMethod === 'pdf_ocr_verified'
                        ? 'Verificată automat prin OCR local'
                        : tr.proofVerificationMethod === 'pdf_text_verified'
                          ? 'Verificată automat din textul documentului PDF'
                          : tr.proofVerificationMethod === 'portal_existing_verified'
                            ? 'Verificată pe portalul Conferinței'
                            : 'Confirmată vizual manual'}
                  </div>
                ) : null}
              </div>
            </div>
            <div>
              <div className="kv-label">IBAN destinatar</div>
              <div className="kv-value mono" style={{ fontSize: 12.5 }}>
                {formatIban(tr.destinationIban)}
              </div>
            </div>
            <div>
              <div className="kv-label">Data facturii / Încărcare portal</div>
              <div className="kv-value num" style={{ fontSize: 13 }}>
                {formatRoDate(tr.issueDate)} ·{' '}
                {tr.portalVerifiedAt ? formatRoDateTime(tr.portalVerifiedAt) : 'În așteptare'}
              </div>
            </div>
          </div>

          {isPortalUploaded && !isPersonal && !hasCashierPhone ? (
            <div
              style={{
                marginTop: 10,
                fontSize: 12.5,
                color: 'var(--text-secondary)'
              }}
            >
              Nu este configurat încă un număr de telefon pentru casierul acestei
              biserici — îl poți adăuga oricând din <strong>Setări → Biserici și Casieri</strong>.
            </div>
          ) : null}

          <div className="row" style={{ marginTop: 12, gap: 8, flexWrap: 'wrap' }}>
            {tr.archivedPdfPath && !canRecoverPdf ? (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => void onRevealPdf(tr.archivedPdfPath!)}
              >
                <FolderOpen size={13} />
                Arată fișierul în folder
              </button>
            ) : null}

            {canRecoverPdf ? (
              <button
                type="button"
                className="btn btn-amber btn-sm"
                disabled={isBusy}
                onClick={() => onRecoverMissingPdf(tr)}
              >
                <FileUp size={13} />
                Recuperează dovada PDF
              </button>
            ) : null}

            {isPortalUploaded && !isPersonal && hasCashierPhone ? (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={isBusy}
                onClick={() => void onSendWhatsAppForTransfer(tr)}
              >
                <MessageSquare size={13} />
                Trimite pe WhatsApp
              </button>
            ) : null}

            {isPortalUploaded && !isPersonal ? (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={isBusy}
                onClick={() => void onMarkCompletedWithoutWhatsApp(tr.id)}
              >
                <CheckCircle2 size={13} />
                Finalizează fără WhatsApp
              </button>
            ) : null}

            {isCompleted && !isPersonal && tr.proofSource === 'portal_existing' ? (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={isBusy}
                onClick={() => void onSendWhatsAppForTransfer(tr, { explicitManualSend: true })}
              >
                <MessageSquare size={13} />
                Trimite dovada pe WhatsApp
              </button>
            ) : null}

            {canDelete ? (
              <button
                type="button"
                className="btn btn-danger btn-sm"
                disabled={isBusy}
                onClick={() => void onDeleteFailedTransfer(tr.id)}
              >
                <Trash2 size={13} />
                Șterge încercarea
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
});

TransferHistoryRow.displayName = 'TransferHistoryRow';

interface IstoricDoveziScreenProps {
  transfers: PaymentTransfer[];
  locations: ChurchLocation[];
  portalAccounts?: PortalAccount[];
  activePortalAccountId?: string | null;
  busyTransferId: string | null;
  onOpenPdf: (pdfPath: string) => Promise<void>;
  onOpenTransferProof?: (transferId: string) => Promise<OpenTransferProofResult | void>;
  onRevealPdf: (pdfPath: string) => Promise<void>;
  onResumeTransfer: (item: ReconciliationItem) => void;
  onAutoReconcile: (transferId: string) => void;
  onDeleteFailedTransfer: (transferId: string) => Promise<void>;
  onClearFailedTransfers: () => Promise<void>;
  onSendWhatsAppForTransfer: (
    transfer: PaymentTransfer,
    opts?: { explicitManualSend?: boolean }
  ) => Promise<void>;
  onMarkCompletedWithoutWhatsApp: (transferId: string) => Promise<void>;
  onRecoverMissingPdf: (transfer: PaymentTransfer) => void;
  onOpenBatchImport?: () => void;
  onOpenPortalHistoryImport?: () => void;
  importablePortalPaidCount?: number;
  onOpenReportModal?: () => void;
}

export const IstoricDoveziScreen: React.FC<IstoricDoveziScreenProps> = ({
  transfers,
  locations,
  portalAccounts = [],
  activePortalAccountId = null,
  busyTransferId,
  onOpenPdf,
  onOpenTransferProof,
  onRevealPdf,
  onResumeTransfer,
  onAutoReconcile,
  onDeleteFailedTransfer,
  onClearFailedTransfers,
  onSendWhatsAppForTransfer,
  onMarkCompletedWithoutWhatsApp,
  onRecoverMissingPdf,
  onOpenBatchImport,
  onOpenPortalHistoryImport,
  importablePortalPaidCount = 0,
  onOpenReportModal
}) => {
  const [search, setSearch] = useState('');
  const [accountScope, setAccountScope] = useState<'active' | 'all'>('active');
  const [churchFilter, setChurchFilter] = useState<string>('all');
  const [monthFilter, setMonthFilter] = useState<string>('all');
  const [showFailedAttempts, setShowFailedAttempts] = useState(false);
  const [clearingFailed, setClearingFailed] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [visibleCount, setVisibleCount] = useState(HISTORY_PAGE_SIZE);

  const locationMap = useMemo(() => {
    const map = new Map<string, ChurchLocation>();
    for (const loc of locations) {
      map.set(`${loc.portalAccountId}:${loc.consumptionId}`, loc);
    }
    return map;
  }, [locations]);

  const accountLabelById = useMemo(() => {
    const map = new Map<string, string>();
    for (const acc of portalAccounts) {
      map.set(acc.id, acc.label);
    }
    return map;
  }, [portalAccounts]);

  const accountKindById = useMemo(() => {
    const map = new Map<string, PortalAccount['kind']>();
    for (const acc of portalAccounts) {
      map.set(acc.id, acc.kind);
    }
    return map;
  }, [portalAccounts]);

  const scopedTransfers = useMemo(() => {
    if (accountScope === 'all' || !activePortalAccountId || portalAccounts.length < 2) {
      return transfers;
    }
    return transfers.filter((tr) => tr.portalAccountId === activePortalAccountId);
  }, [transfers, accountScope, activePortalAccountId, portalAccounts.length]);

  const scopedLocations = useMemo(() => {
    if (accountScope === 'all' || !activePortalAccountId || portalAccounts.length < 2) {
      return locations;
    }
    return locations.filter((loc) => loc.portalAccountId === activePortalAccountId);
  }, [locations, accountScope, activePortalAccountId, portalAccounts.length]);

  // Single-pass metadata index without building search haystacks until search is active
  const {
    nonExecutedCount,
    availableMonths,
    uniqueChurches,
    billingMonthById,
    churchKeyById
  } = useMemo(() => {
    const monthSet = new Set<string>();
    const billingMonthById = new Map<string, string>();
    const churchKeyById = new Map<string, string>();
    const byKey = new Map<string, { portalAccountId: string; name: string }>();
    let nonExec = 0;

    for (const loc of scopedLocations) {
      byKey.set(`${loc.portalAccountId}:${loc.consumptionId}`, {
        portalAccountId: loc.portalAccountId,
        name: loc.name
      });
    }

    for (const tr of scopedTransfers) {
      if (canSafelyDeleteTransfer(tr)) nonExec++;
      const m = getBillingMonthKey(tr);
      billingMonthById.set(tr.id, m);
      if (/^\d{4}-\d{2}$/.test(m)) monthSet.add(m);

      const cKey = `${tr.portalAccountId}:${tr.consumptionId}`;
      churchKeyById.set(tr.id, cKey);
      if (!byKey.has(cKey)) {
        byKey.set(cKey, {
          portalAccountId: tr.portalAccountId,
          name: tr.locationName
        });
      }
    }

    // Count duplicate display names to disambiguate with account label when needed
    const nameCounts = new Map<string, number>();
    for (const entry of byKey.values()) {
      const k = entry.name.trim().toLowerCase();
      nameCounts.set(k, (nameCounts.get(k) ?? 0) + 1);
    }
    const churches = Array.from(byKey.entries())
      .map(([key, entry]) => {
        const isDup = (nameCounts.get(entry.name.trim().toLowerCase()) ?? 0) > 1;
        const accLabel = accountLabelById.get(entry.portalAccountId);
        const label = isDup && accLabel ? `${entry.name} (${accLabel})` : entry.name;
        return [key, label] as const;
      })
      .sort((a, b) => a[1].localeCompare(b[1], 'ro'));

    return {
      nonExecutedCount: nonExec,
      availableMonths: Array.from(monthSet).sort().reverse(),
      uniqueChurches: churches,
      billingMonthById,
      churchKeyById
    };
  }, [scopedTransfers, scopedLocations, accountLabelById]);

  const normalizedQuery = useMemo(() => normalizeSearchText(search), [search]);
  const hasSearchQuery = normalizedQuery.length > 0;
  const searchTokens = useMemo(() => tokenizeSearchQuery(normalizedQuery), [normalizedQuery]);
  const moneyCriteria = useMemo(() => parseMoneySearchCriteria(search), [search]);
  const hasActiveFilters =
    hasSearchQuery || churchFilter !== 'all' || monthFilter !== 'all';

  // Lazy search indexing: 0ms cost when search input is empty
  const transferHaystacks = useMemo(() => {
    if (!hasSearchQuery) return null;
    const map = new Map<string, string>();
    for (const tr of scopedTransfers) {
      map.set(tr.id, buildTransferSearchHaystack(tr));
    }
    return map;
  }, [scopedTransfers, hasSearchQuery]);

  const filtered = useMemo(() => {
    return scopedTransfers
      .filter((tr) => {
        if (!showFailedAttempts && isFailedAttemptStatus(tr.status)) return false;
        if (churchFilter !== 'all' && churchKeyById.get(tr.id) !== churchFilter) return false;
        if (monthFilter !== 'all' && billingMonthById.get(tr.id) !== monthFilter) return false;
        if (!hasSearchQuery || !transferHaystacks) return true;
        const hay = transferHaystacks.get(tr.id) ?? '';
        return (
          matchesSearchTokens(hay, searchTokens) ||
          matchesParsedMoney(tr.amountBani, moneyCriteria)
        );
      })
      .sort((a, b) => {
        const primaryDiff = getTransferSortKey(b).localeCompare(getTransferSortKey(a));
        if (primaryDiff !== 0) return primaryDiff;
        const issueDiff = (b.issueDate || '').localeCompare(a.issueDate || '');
        if (issueDiff !== 0) return issueDiff;
        return b.createdAt.localeCompare(a.createdAt);
      });
  }, [
    scopedTransfers,
    showFailedAttempts,
    churchFilter,
    monthFilter,
    billingMonthById,
    churchKeyById,
    hasSearchQuery,
    transferHaystacks,
    searchTokens,
    moneyCriteria
  ]);

  const visibleTransfers = useMemo(
    () => filtered.slice(0, visibleCount),
    [filtered, visibleCount]
  );
  const remainingCount = filtered.length - visibleTransfers.length;

  const handleToggleExpand = useCallback((id: string) => {
    setExpandedId((cur) => (cur === id ? null : id));
  }, []);

  const handleClearFilters = useCallback(() => {
    setSearch('');
    setChurchFilter('all');
    setMonthFilter('all');
    setVisibleCount(HISTORY_PAGE_SIZE);
  }, []);

  return (
    <div className="screen-scroll">
      <div className="screen-container">
        <div className="page-header">
          <div>
            <h1 className="page-title">Istoric și Dovezi</h1>
            <p className="page-subtitle">
              Toate plățile înregistrate local și arhiva organizată a dovezilor PDF.
            </p>
          </div>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            {onOpenPortalHistoryImport ? (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={onOpenPortalHistoryImport}
              >
                <CloudDownload size={14} />
                Importă din platformă
              </button>
            ) : null}
            {onOpenBatchImport ? (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={onOpenBatchImport}
              >
                <FolderUp size={14} />
                Import dovezi / CSV
              </button>
            ) : null}
            {onOpenReportModal ? (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={onOpenReportModal}
              >
                <BarChart3 size={14} />
                Raport lunar / CSV
              </button>
            ) : null}
            <span className="pill pill-neutral num" style={{ fontSize: 12.5, padding: '5px 11px' }}>
              {filtered.length} {filtered.length === 1 ? 'înregistrare' : 'înregistrări'}
            </span>
          </div>
        </div>

        {/* Filters */}
        <div className="col" style={{ gap: 10 }}>
          {portalAccounts.length >= 2 && activePortalAccountId ? (
            <div className="segmented" role="group" aria-label="Domeniu istoric" style={{ alignSelf: 'flex-start' }}>
              <button
                type="button"
                className={`segmented-btn ${accountScope === 'active' ? 'active' : ''}`}
                onClick={() => {
                  setChurchFilter('all');
                  setVisibleCount(HISTORY_PAGE_SIZE);
                  setAccountScope('active');
                }}
              >
                Doar contul activ
              </button>
              <button
                type="button"
                className={`segmented-btn ${accountScope === 'all' ? 'active' : ''}`}
                onClick={() => {
                  setChurchFilter('all');
                  setVisibleCount(HISTORY_PAGE_SIZE);
                  setAccountScope('all');
                }}
              >
                Toate conturile
              </button>
            </div>
          ) : null}

          <div className="row" style={{ flexWrap: 'wrap', gap: 10 }}>
            <div style={{ position: 'relative', flex: '1 1 220px' }}>
              <Search
                size={14}
                style={{
                  position: 'absolute',
                  left: 11,
                  top: '50%',
                  transform: 'translateY(-50%)',
                  color: 'var(--text-tertiary)',
                  pointerEvents: 'none'
                }}
              />
              <input
                type="search"
                className="input"
                style={{ paddingLeft: 32, height: 35 }}
                placeholder="Caută factură, furnizor, ordin, sumă…"
                value={search}
                onChange={(e) => {
                  setVisibleCount(HISTORY_PAGE_SIZE);
                  setSearch(e.target.value);
                }}
              />
            </div>

            <select
              className="select"
              style={{ width: 220, height: 35 }}
              value={churchFilter}
              onChange={(e) => {
                setVisibleCount(HISTORY_PAGE_SIZE);
                setChurchFilter(e.target.value);
              }}
              aria-label="Filtrează după biserică"
            >
              <option value="all">Toate bisericile</option>
              {uniqueChurches.map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </select>

            <select
              className="select"
              style={{ width: 195, height: 35 }}
              value={monthFilter}
              onChange={(e) => {
                setVisibleCount(HISTORY_PAGE_SIZE);
                setMonthFilter(e.target.value);
              }}
              aria-label="Filtrează după luna facturii"
            >
              <option value="all">Toate lunile facturii</option>
              {availableMonths.map((m) => (
                <option key={m} value={m}>
                  {formatMonthLabel(m)}
                </option>
              ))}
            </select>
          </div>

          {nonExecutedCount > 0 ? (
            <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => {
                  setVisibleCount(HISTORY_PAGE_SIZE);
                  setShowFailedAttempts((v) => !v);
                }}
              >
                {showFailedAttempts ? <EyeOff size={13} /> : <Eye size={13} />}
                {showFailedAttempts
                  ? 'Ascunde încercări eșuate'
                  : `Arată încercări eșuate (${nonExecutedCount})`}
              </button>

              {showFailedAttempts ? (
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  disabled={clearingFailed}
                  onClick={async () => {
                    setClearingFailed(true);
                    try {
                      await onClearFailedTransfers();
                      setShowFailedAttempts(false);
                    } finally {
                      setClearingFailed(false);
                    }
                  }}
                >
                  <Trash2 size={13} />
                  {clearingFailed ? 'Se curăță…' : 'Curăță încercările eșuate'}
                </button>
              ) : null}
            </div>
          ) : null}
        </div>

        {filtered.length === 0 ? (
          hasActiveFilters && transfers.length > 0 ? (
            <div className="card empty-state">
              <div className="empty-icon">
                <Search size={24} />
              </div>
              <h2 className="empty-title">Niciun rezultat</h2>
              <p className="empty-desc">
                Nicio înregistrare nu corespunde căutării sau filtrelor active.
              </p>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={handleClearFilters}
              >
                Șterge filtrele
              </button>
            </div>
          ) : (
            <div className="card empty-state">
              <div className="empty-icon">
                <History size={24} />
              </div>
              <h2 className="empty-title">Nicio plată în istoric</h2>
              <p className="empty-desc">
                {nonExecutedCount > 0 && !showFailedAttempts
                  ? 'Nu există plăți finalizate în acest filtru. Poți afișa încercările eșuate din bara de mai sus.'
                  : 'După prima plată asistată sau dovadă atașată manual, fiecare confirmare PDF va apărea aici, gata de deschis oricând.'}
              </p>
              {onOpenPortalHistoryImport && importablePortalPaidCount > 0 ? (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  style={{ marginTop: 10 }}
                  onClick={onOpenPortalHistoryImport}
                >
                  <CloudDownload size={14} />
                  Importă din platformă ({importablePortalPaidCount}{' '}
                  {importablePortalPaidCount === 1 ? 'plată găsită' : 'plăți găsite'})
                </button>
              ) : null}
            </div>
          )
        ) : (
          <div className="card" style={{ overflow: 'hidden' }}>
            {visibleTransfers.map((tr) => (
              <TransferHistoryRow
                key={tr.id}
                tr={tr}
                loc={locationMap.get(`${tr.portalAccountId}:${tr.consumptionId}`)}
                portalAccountKind={accountKindById.get(tr.portalAccountId)}
                isExpanded={expandedId === tr.id}
                isBusy={busyTransferId === tr.id}
                onToggleExpand={handleToggleExpand}
                onOpenPdf={onOpenPdf}
                onOpenTransferProof={onOpenTransferProof}
                onRevealPdf={onRevealPdf}
                onResumeTransfer={onResumeTransfer}
                onAutoReconcile={onAutoReconcile}
                onDeleteFailedTransfer={onDeleteFailedTransfer}
                onSendWhatsAppForTransfer={onSendWhatsAppForTransfer}
                onMarkCompletedWithoutWhatsApp={onMarkCompletedWithoutWhatsApp}
                onRecoverMissingPdf={onRecoverMissingPdf}
              />
            ))}
            {remainingCount > 0 ? (
              <div className="list-load-more-bar">
                <span className="num">
                  Afișate {visibleTransfers.length} din {filtered.length} înregistrări
                </span>
                <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => setVisibleCount((c) => c + HISTORY_PAGE_SIZE)}
                  >
                    Arată încă {Math.min(HISTORY_PAGE_SIZE, remainingCount)}
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => setVisibleCount(filtered.length)}
                  >
                    Arată toate ({filtered.length})
                  </button>
                </div>
              </div>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
};
