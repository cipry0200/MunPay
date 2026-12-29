import React, { useRef, useState } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  FileUp,
  Info,
  Lock,
  MessageSquare,
  ShieldAlert,
  ShieldCheck
} from 'lucide-react';
import { formatIban, isAllowedConferenceIban, normalizeIban } from '@shared/iban';
import { formatRon, stringToBani } from '@shared/money';
import type {
  PreparedPaymentPreview,
  SourceAccountInfo,
  WhatsAppMessageKind,
  WhatsAppMode
} from '@shared/types';
import { AccountPicker } from './AccountPicker';

export interface SafetyCardProps {
  previews: PreparedPaymentPreview[];
  allowedConferenceIbans: string[];
  sourceAccounts: SourceAccountInfo[];
  selectedSourceIban: string;
  onSelectSourceIban: (iban: string, label?: string) => void;
  georgeReady: boolean;
  whatsappMode?: WhatsAppMode;
  onConfirmStart: (
    confirmedWarnings: boolean,
    skipWhatsAppInvoiceIds: string[],
    whatsappTemplateByInvoiceId?: Record<string, WhatsAppMessageKind>
  ) => void;
  onSwitchToManualAttach: (invoiceRecordId: string) => void;
  onSwitchToAdvanceAllocate?: (invoiceRecordId: string) => void;
  onCancel: () => void;
  starting: boolean;
}

function classifyPreviewWhatsApp(
  item: PreparedPaymentPreview,
  isSkipped: boolean
): {
  isPersonal: boolean;
  isMissingPhone: boolean;
  willNotify: boolean;
} {
  const isPersonal =
    Boolean(item.isPersonalLocation) ||
    (typeof item.whatsappBlockedReason === 'string' &&
      !item.missingCashierPhone &&
      /personal/i.test(item.whatsappBlockedReason));
  const isMissingPhone =
    !isPersonal &&
    (Boolean(item.missingCashierPhone) || !item.cashierPhoneE164?.trim());
  const willNotify = !isPersonal && !isMissingPhone && !isSkipped;
  return { isPersonal, isMissingPhone, willNotify };
}

export const SafetyCard: React.FC<SafetyCardProps> = ({
  previews,
  allowedConferenceIbans,
  sourceAccounts,
  selectedSourceIban,
  onSelectSourceIban,
  georgeReady,
  whatsappMode = 'wa_me_manual',
  onConfirmStart,
  onSwitchToManualAttach,
  onSwitchToAdvanceAllocate,
  onCancel,
  starting
}) => {
  const [warningsAccepted, setWarningsAccepted] = useState(false);
  const [expandedIndex, setExpandedIndex] = useState<number>(0);
  const [skipWhatsAppIds, setSkipWhatsAppIds] = useState<Set<string>>(() => new Set());
  const [templateOverrides, setTemplateOverrides] = useState<
    Record<string, WhatsAppMessageKind>
  >({});
  const warningsRef = useRef<HTMLDivElement | null>(null);

  const totalBani = previews.reduce((acc, p) => acc + stringToBani(p.amountBani), 0n);

  const allMinorNotes = previews.flatMap((p) =>
    (p.minorNotes ?? []).map((n) => ({ invoiceNumber: p.invoiceNumber, text: n }))
  );

  const allWarnings = previews.flatMap((p) =>
    p.warnings.map((w) => ({ invoiceNumber: p.invoiceNumber, text: w }))
  );

  const computedHardBlocks: string[] = [];
  for (const p of previews) {
    if (!isAllowedConferenceIban(p.destinationIban, allowedConferenceIbans)) {
      computedHardBlocks.push(
        `Factura ${p.invoiceNumber}: IBAN-ul destinatar (${formatIban(p.destinationIban)}) nu corespunde listei verificate a Conferinței Muntenia.`
      );
    }
    if (p.exceedsReferenceLimit) {
      computedHardBlocks.push(
        `Factura ${p.invoiceNumber}: Referința depășește lungimea maximă acceptată de bancă.`
      );
    }
    for (const hb of p.hardBlocks) {
      computedHardBlocks.push(`${p.invoiceNumber}: ${hb}`);
    }
  }

  const ronSourceAccounts = sourceAccounts.filter((a) => a.currency.toUpperCase() === 'RON');

  const selectedAccountObj =
    selectedSourceIban.trim().length > 0
      ? ronSourceAccounts.find(
          (a) => normalizeIban(a.iban) === normalizeIban(selectedSourceIban)
        )
      : undefined;
  const insufficientBalance =
    selectedAccountObj?.availableBalanceBani !== null &&
    selectedAccountObj?.availableBalanceBani !== undefined &&
    stringToBani(selectedAccountObj.availableBalanceBani) < totalBani;

  if (insufficientBalance && selectedAccountObj?.availableBalanceBani) {
    computedHardBlocks.push(
      `Sold disponibil insuficient în contul selectat (${formatRon(selectedAccountObj.availableBalanceBani)} față de ${formatRon(totalBani)}).`
    );
  }

  // Concise single-line summary counts
  let notifyCount = 0;
  let noMessageCount = 0;
  let missingPhonePendingCount = 0;
  for (const item of previews) {
    const isSkipped = skipWhatsAppIds.has(item.invoiceRecordId);
    const st = classifyPreviewWhatsApp(item, isSkipped);
    if (st.willNotify) {
      notifyCount++;
    } else if (st.isMissingPhone && !isSkipped) {
      missingPhonePendingCount++;
    } else {
      noMessageCount++;
    }
  }

  const summaryParts: string[] = [
    `${previews.length} ${previews.length === 1 ? 'factură' : 'facturi'}`
  ];
  if (notifyCount > 0) {
    const msgWord = notifyCount === 1 ? 'mesaj' : 'mesaje';
    summaryParts.push(
      whatsappMode === 'web_cdp_auto'
        ? `${notifyCount} ${msgWord} de trimis automat`
        : `${notifyCount} ${msgWord} de pregătit`
    );
  }
  if (noMessageCount > 0) {
    summaryParts.push(`${noMessageCount} fără mesaj`);
  }
  if (missingPhonePendingCount > 0) {
    summaryParts.push(`${missingPhonePendingCount} fără telefon`);
  }

  function toggleSkipWhatsApp(invoiceRecordId: string) {
    setSkipWhatsAppIds((prev) => {
      const next = new Set(prev);
      if (next.has(invoiceRecordId)) next.delete(invoiceRecordId);
      else next.add(invoiceRecordId);
      return next;
    });
  }

  function getTemplateMode(item: PreparedPaymentPreview): WhatsAppMessageKind {
    return templateOverrides[item.invoiceRecordId] ?? item.defaultWhatsappTemplateMode ?? 'proof';
  }

  function setInvoiceTemplateMode(invoiceRecordId: string, mode: WhatsAppMessageKind) {
    setTemplateOverrides((prev) => ({
      ...prev,
      [invoiceRecordId]: mode
    }));
  }

  function buildTemplateChoiceMap(): Record<string, WhatsAppMessageKind> {
    const map: Record<string, WhatsAppMessageKind> = {};
    for (const item of previews) {
      const isSkipped = skipWhatsAppIds.has(item.invoiceRecordId);
      const { isPersonal } = classifyPreviewWhatsApp(item, isSkipped);
      if (!isPersonal) {
        map[item.invoiceRecordId] = getTemplateMode(item);
      }
    }
    return map;
  }

  const canProceed =
    georgeReady &&
    computedHardBlocks.length === 0 &&
    (allWarnings.length === 0 || warningsAccepted) &&
    !starting;

  const firstPreview = previews[0];
  const needsWarningScrollHint =
    allWarnings.length > 0 && !warningsAccepted && computedHardBlocks.length === 0;

  return (
    <div className="safety-sheet-layout">
      <div className="safety-scroll-area">
        {/* Hero Amount Summary */}
        <div className="card card-padded" style={{ padding: '15px 18px' }}>
          <div className="row-between" style={{ alignItems: 'flex-start', flexWrap: 'wrap' }}>
            <div>
              <div className="kv-label">
                {previews.length === 1
                  ? 'Sumă exactă de achitat'
                  : `Total lot (${previews.length} facturi într-o singură sesiune George)`}
              </div>
              <div className="hero-amount num" style={{ fontSize: 28, marginTop: 2 }}>
                {formatRon(totalBani)}
              </div>
            </div>
            <span className="pill pill-green" style={{ padding: '5px 11px' }}>
              <ShieldCheck size={14} strokeWidth={1.8} />
              Verificare înainte de plată
            </span>
          </div>

          <div
            style={{
              marginTop: 10,
              paddingTop: 10,
              borderTop: '1px solid var(--border-hairline)',
              fontSize: 12.5,
              color: 'var(--text-secondary)',
              display: 'flex',
              alignItems: 'center',
              gap: 8
            }}
          >
            <Lock size={14} style={{ flexShrink: 0 }} />
            <span>
              Niciun ban nu pleacă fără aprobarea ta cu amprenta / Face ID direct în aplicația{' '}
              <strong>George ID</strong> de pe telefon.
            </span>
          </div>
        </div>

      {/* Phase 0 pending notice */}
      {!georgeReady ? (
        <div className="callout callout-blue">
          <div style={{ color: 'var(--accent)', marginTop: 2 }}>
            <AlertTriangle size={18} />
          </div>
          <div className="callout-body">
            <div className="callout-title">
              Plata automată în George așteaptă calibrarea inițială
            </div>
            <div className="callout-text">
              Pentru siguranță maximă, completarea automată în BCR George devine activă după testul
              inițial de 5 minute. Între timp, poți plăti pe telefon și folosi fluxul rapid de
              atașare a dovezii.
            </div>
            {firstPreview ? (
              <div style={{ marginTop: 10 }}>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => onSwitchToManualAttach(firstPreview.invoiceRecordId)}
                >
                  <FileUp size={14} />
                  Am plătit deja — atașează dovada
                </button>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* Hard Blocks */}
      {computedHardBlocks.length > 0 ? (
        <div className="callout callout-red">
          <div style={{ color: 'var(--red)', marginTop: 2 }}>
            <ShieldAlert size={19} />
          </div>
          <div className="callout-body">
            <div className="callout-title">Plată oprită de protecțiile de siguranță</div>
            <ul style={{ margin: '6px 0 0', paddingLeft: 18, color: 'var(--text-primary)' }}>
              {computedHardBlocks.map((hb, idx) => (
                <li key={idx} style={{ marginBottom: 4 }}>
                  {hb}
                </li>
              ))}
            </ul>
          </div>
        </div>
      ) : null}

      {/* Source RON Account — shown ONLY when multiple transfer-capable RON accounts exist */}
      {ronSourceAccounts.length > 1 ? (
        <div className="col" style={{ gap: 6 }}>
          <div className="section-heading">Cont sursă BCR (RON)</div>
          <AccountPicker
            accounts={ronSourceAccounts}
            selectedIban={selectedSourceIban}
            onSelectIban={onSelectSourceIban}
            allowManualInput={false}
          />
        </div>
      ) : null}

      {/* Per-invoice verified details (+ concise summary only for multi-invoice batches) */}
      <div className="col" style={{ gap: 8 }}>
        <div className="row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
          <div className="section-heading" style={{ margin: 0 }}>
            {previews.length === 1 ? 'Detalii plată și casier' : 'Facturi incluse'}
          </div>
          {previews.length > 1 ? (
            <div
              className="num"
              style={{ fontSize: 12.5, color: 'var(--text-secondary)', fontWeight: 500 }}
            >
              {summaryParts.join(' · ')}
            </div>
          ) : null}
        </div>

        {previews.map((item, idx) => {
          const isOpen = previews.length === 1 || expandedIndex === idx;
          const ibanOk = isAllowedConferenceIban(item.destinationIban, allowedConferenceIbans);
          const isSkipped = skipWhatsAppIds.has(item.invoiceRecordId);
          const { isPersonal, isMissingPhone, willNotify } = classifyPreviewWhatsApp(
            item,
            isSkipped
          );
          const switchId = `wa-notify-${item.invoiceRecordId}`;
          const showSwitch = !isPersonal && !isMissingPhone;
          const selectedTemplateMode = getTemplateMode(item);
          const activeWhatsappPreviewText =
            selectedTemplateMode === 'reimbursement'
              ? item.whatsappPreviewReimbursementText ?? item.whatsappPreviewText
              : item.whatsappPreviewProofText ?? item.whatsappPreviewText;
          const waStatusText = isPersonal
            ? 'Locație personală — dovada se încarcă pe portal fără mesaj către casier.'
            : isMissingPhone
              ? isSkipped
                ? 'Plata și încărcarea dovezii continuă fără mesaj.'
                : 'Lipsește numărul casierului — completează-l în Setări sau alege „Încheie fără mesaj”.'
              : !willNotify
                ? 'Plata și încărcarea dovezii continuă fără mesaj.'
                : whatsappMode === 'web_cdp_auto'
                  ? 'După plată, mesajul și dovada se trimit automat pe WhatsApp.'
                  : 'După plată, tu trimiți mesajul din WhatsApp.';

          const headerInfo = (
            <>
              {previews.length > 1 ? (
                isOpen ? (
                  <ChevronDown
                    size={15}
                    color="var(--text-tertiary)"
                    style={{ flexShrink: 0 }}
                  />
                ) : (
                  <ChevronRight
                    size={15}
                    color="var(--text-tertiary)"
                    style={{ flexShrink: 0 }}
                  />
                )
              ) : null}
              <div style={{ minWidth: 0, flex: 1 }}>
                <div className="card-header-title" style={{ gap: 6 }}>
                  {previews.length > 1 ? (
                    <span className="pill pill-neutral num" style={{ padding: '1px 7px' }}>
                      {idx + 1}
                    </span>
                  ) : null}
                  <span
                    style={{
                      whiteSpace: 'nowrap',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis'
                    }}
                    title={item.locationName}
                  >
                    {item.locationName}
                  </span>
                </div>
                <div
                  className="card-header-meta"
                  style={{
                    marginTop: 2,
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis'
                  }}
                  title={`${item.providerName} · Nr. ${item.invoiceNumber}`}
                >
                  {item.providerName} · Nr. <span className="num">{item.invoiceNumber}</span>
                </div>
              </div>
            </>
          );

          return (
            <div key={item.invoiceRecordId} className="card" style={{ overflow: 'hidden' }}>
              {/* Header row — ONLY invoice details and exact amount (never WhatsApp controls!) */}
              <div
                className="card-header"
                style={{
                  borderBottom: isOpen ? '1px solid var(--border-hairline)' : 'none',
                  padding: '12px 16px',
                  gap: 12
                }}
              >
                {previews.length > 1 ? (
                  <button
                    type="button"
                    aria-expanded={isOpen}
                    onClick={() => setExpandedIndex((cur) => (cur === idx ? -1 : idx))}
                    style={{
                      flex: '1 1 auto',
                      minWidth: 0,
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                      padding: 0,
                      border: 'none',
                      background: 'transparent',
                      textAlign: 'left',
                      cursor: 'pointer',
                      color: 'inherit',
                      fontFamily: 'inherit'
                    }}
                  >
                    {headerInfo}
                  </button>
                ) : (
                  <div
                    style={{
                      flex: '1 1 auto',
                      minWidth: 0,
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8
                    }}
                  >
                    {headerInfo}
                  </div>
                )}

                <div
                  className="num"
                  style={{
                    fontWeight: 700,
                    fontSize: 15,
                    whiteSpace: 'nowrap',
                    flexShrink: 0,
                    textAlign: 'right'
                  }}
                >
                  {formatRon(item.amountBani)}
                </div>
              </div>

              {/* Bank details (expanded only) */}
              {isOpen ? (
                <div className="card-padded col" style={{ gap: 12 }}>
                  {item.matchingActiveAdvance &&
                  !(item.advanceCoveredBani && stringToBani(item.advanceCoveredBani) > 0n) ? (
                    <div className="advance-safety-warn-strip">
                      <div className="row" style={{ gap: 8, minWidth: 0, flex: '1 1 220px' }}>
                        <AlertTriangle
                          size={15}
                          color="var(--amber)"
                          style={{ flexShrink: 0 }}
                        />
                        <span style={{ fontSize: 12.5 }}>
                          Există un avans activ de{' '}
                          <strong className="num">
                            {formatRon(item.matchingActiveAdvance.remainingBani)}
                          </strong>
                          {item.matchingActiveAdvance.providerName
                            ? ` (${item.matchingActiveAdvance.providerName})`
                            : ''}{' '}
                          pentru {item.locationName}.
                        </span>
                      </div>
                      {onSwitchToAdvanceAllocate ? (
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => onSwitchToAdvanceAllocate(item.invoiceRecordId)}
                        >
                          Scade din avans
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                  {item.advanceCoveredBani && stringToBani(item.advanceCoveredBani) > 0n ? (
                    <div className="advance-safety-strip">
                      <span className="pill pill-blue">Parțial din avans</span>
                      <span className="num" style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                        Total factură:{' '}
                        <strong style={{ color: 'var(--text-primary)' }}>
                          {formatRon(item.invoiceRemainingBani ?? item.amountBani)}
                        </strong>{' '}
                        · Din avans:{' '}
                        <strong style={{ color: 'var(--accent)' }}>
                          −{formatRon(item.advanceCoveredBani)}
                        </strong>{' '}
                        · De transferat:{' '}
                        <strong style={{ color: 'var(--text-primary)' }}>
                          {formatRon(item.amountBani)}
                        </strong>
                      </span>
                    </div>
                  ) : null}
                  <div className="kv-grid">
                    <div>
                      <div className="kv-label">Beneficiar</div>
                      <div className="kv-value">{item.beneficiaryName}</div>
                    </div>
                    <div>
                      <div className="kv-label">IBAN destinatar</div>
                      <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                        <span className="kv-value mono" style={{ fontSize: 13 }}>
                          {formatIban(item.destinationIban)}
                        </span>
                        {ibanOk ? (
                          <span className="pill pill-green">
                            <ShieldCheck size={12} /> Verificat
                          </span>
                        ) : (
                          <span className="pill pill-red">Neverificat</span>
                        )}
                      </div>
                    </div>

                    <div className="kv-item-full">
                      <div className="kv-label">Referință plată (completată automat în George)</div>
                      <div
                        className="kv-value mono selectable"
                        style={{
                          padding: '8px 11px',
                          borderRadius: 'var(--radius-md)',
                          background: 'var(--bg-subtle)',
                          border: '1px solid var(--border-hairline)',
                          fontSize: 13
                        }}
                      >
                        {item.paymentReference}
                      </div>
                      {item.referenceCompacted ? (
                        <div
                          style={{
                            marginTop: 5,
                            fontSize: 12,
                            color: 'var(--text-secondary)',
                            display: 'flex',
                            alignItems: 'center',
                            gap: 5
                          }}
                        >
                          <Info size={13} color="var(--accent)" style={{ flexShrink: 0 }} />
                          Furnizorul a fost scurtat automat; codul conferinței și numărul facturii
                          sunt păstrate integral.
                        </div>
                      ) : null}
                    </div>
                  </div>
                </div>
              ) : null}

              {/* Dedicated WhatsApp row — ALWAYS rendered after bank details (expanded OR collapsed!) */}
              <div
                style={{
                  padding: isOpen ? '12px 16px 14px' : '10px 16px',
                  borderTop: '1px solid var(--border-hairline)',
                  background: isOpen ? 'transparent' : 'var(--bg-subtle)'
                }}
              >
                <div
                  className="row-between"
                  style={{ gap: 12, alignItems: 'center', flexWrap: 'wrap' }}
                >
                  {showSwitch ? (
                    <label
                      htmlFor={switchId}
                      className="row"
                      style={{ gap: 7, minWidth: 0, cursor: 'pointer', flex: '1 1 200px' }}
                    >
                      <MessageSquare
                        size={14}
                        color={willNotify ? 'var(--green)' : 'var(--text-tertiary)'}
                        style={{ flexShrink: 0 }}
                      />
                      <span
                        style={{
                          fontSize: 12.5,
                          fontWeight: 600,
                          color: 'var(--text-primary)'
                        }}
                      >
                        Mesaj WhatsApp către casier
                      </span>
                      {item.cashierName ? (
                        <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                          · {item.cashierName}
                        </span>
                      ) : null}
                    </label>
                  ) : (
                    <div className="row" style={{ gap: 7, minWidth: 0, flex: '1 1 200px' }}>
                      <MessageSquare
                        size={14}
                        color="var(--text-tertiary)"
                        style={{ flexShrink: 0 }}
                      />
                      <span
                        style={{
                          fontSize: 12.5,
                          fontWeight: 600,
                          color: 'var(--text-primary)'
                        }}
                      >
                        Mesaj WhatsApp către casier
                      </span>
                      {!isPersonal && item.cashierName ? (
                        <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                          · {item.cashierName}
                        </span>
                      ) : null}
                    </div>
                  )}

                  {isPersonal ? (
                    <span className="pill pill-neutral">Personal</span>
                  ) : isMissingPhone ? (
                    isSkipped ? (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => toggleSkipWhatsApp(item.invoiceRecordId)}
                      >
                        Modifică opțiunea
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => toggleSkipWhatsApp(item.invoiceRecordId)}
                      >
                        Încheie fără mesaj
                      </button>
                    )
                  ) : (
                    <button
                      id={switchId}
                      type="button"
                      role="switch"
                      aria-checked={willNotify}
                      aria-label={`Mesaj WhatsApp către casier pentru ${item.locationName}`}
                      className="switch"
                      onClick={() => toggleSkipWhatsApp(item.invoiceRecordId)}
                    >
                      <span className="switch-thumb" />
                    </button>
                  )}
                </div>

                <div
                  style={{
                    fontSize: 12,
                    color:
                      isMissingPhone && !isSkipped ? 'var(--amber)' : 'var(--text-secondary)',
                    marginTop: 4,
                    paddingLeft: 21
                  }}
                >
                  {waStatusText}
                </div>

                {willNotify ? (
                  <div
                    style={{
                      paddingLeft: 21,
                      display: 'flex',
                      alignItems: 'center',
                      flexWrap: 'wrap',
                      gap: 8
                    }}
                  >
                    <div
                      className="segmented safety-template-segmented"
                      role="radiogroup"
                      aria-label={`Tip mesaj WhatsApp pentru ${item.locationName}`}
                    >
                      <button
                        type="button"
                        role="radio"
                        aria-checked={selectedTemplateMode === 'proof'}
                        className={`segmented-btn ${
                          selectedTemplateMode === 'proof' ? 'active' : ''
                        }`}
                        style={{ padding: '4px 10px', fontSize: 12 }}
                        onClick={() => setInvoiceTemplateMode(item.invoiceRecordId, 'proof')}
                      >
                        Doar dovada
                      </button>
                      <button
                        type="button"
                        role="radio"
                        aria-checked={selectedTemplateMode === 'reimbursement'}
                        className={`segmented-btn ${
                          selectedTemplateMode === 'reimbursement' ? 'active' : ''
                        }`}
                        style={{ padding: '4px 10px', fontSize: 12 }}
                        onClick={() =>
                          setInvoiceTemplateMode(item.invoiceRecordId, 'reimbursement')
                        }
                      >
                        Dovada și cerere de decontare
                      </button>
                    </div>
                  </div>
                ) : null}

                {willNotify && isOpen ? (
                  <div className="whatsapp-preview-bubble selectable" style={{ marginTop: 10 }}>
                    {activeWhatsappPreviewText}
                  </div>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>

      {/* Calm informational notes (NO confirmation checkbox required) */}
      {allMinorNotes.length > 0 ? (
        <div className="callout callout-blue">
          <div style={{ color: 'var(--accent)', marginTop: 2 }}>
            <Info size={17} />
          </div>
          <div className="callout-body">
            <div className="callout-title">Informații utile</div>
            <ul style={{ margin: '6px 0 0', paddingLeft: 18, color: 'var(--text-primary)' }}>
              {allMinorNotes.map((note, i) => (
                <li key={i} style={{ marginBottom: 3 }}>
                  <strong>{note.invoiceNumber}:</strong> {note.text}
                </li>
              ))}
            </ul>
          </div>
        </div>
      ) : null}

        {/* Soft warnings confirmation */}
        {allWarnings.length > 0 ? (
          <div ref={warningsRef} className="callout callout-amber">
            <div style={{ color: 'var(--amber)', marginTop: 2 }}>
              <AlertTriangle size={18} />
            </div>
            <div className="callout-body">
              <div className="callout-title">Atenționări înainte de continuare</div>
              <ul style={{ margin: '6px 0 10px', paddingLeft: 18, color: 'var(--text-primary)' }}>
                {allWarnings.map((w, i) => (
                  <li key={i} style={{ marginBottom: 3 }}>
                    <strong>{w.invoiceNumber}:</strong> {w.text}
                  </li>
                ))}
              </ul>
              <label className="row" style={{ cursor: 'pointer', gap: 8 }}>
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
      </div>

      {/* Pinned Actions Footer */}
      <div className="sheet-footer safety-sheet-footer">
        <button type="button" className="btn btn-secondary" onClick={onCancel}>
          Anulează
        </button>

        <div className="row" style={{ gap: 10, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
          {needsWarningScrollHint ? (
            <button
              type="button"
              className="btn btn-amber btn-sm"
              onClick={() =>
                warningsRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
              }
            >
              <AlertTriangle size={13} />
              Bifează atenționarea de mai sus
            </button>
          ) : null}
          {previews.length === 1 && firstPreview ? (
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => onSwitchToManualAttach(firstPreview.invoiceRecordId)}
            >
              <FileUp size={14} />
              Am plătit deja
            </button>
          ) : null}
          <button
            type="button"
            className="btn btn-primary btn-lg"
            disabled={!canProceed}
            onClick={() =>
              onConfirmStart(
                warningsAccepted,
                Array.from(skipWhatsAppIds),
                buildTemplateChoiceMap()
              )
            }
          >
            {starting ? 'Se deschide George…' : 'Confirmă și deschide George'}
          </button>
        </div>
      </div>
    </div>
  );
};
