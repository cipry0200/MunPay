import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Building2,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  FolderOpen,
  HardDrive,
  KeyRound,
  Lock,
  MessageSquare,
  Plus,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload
} from 'lucide-react';
import { formatIban, isValidIban, normalizeIban } from '@shared/iban';
import { baniToDecimalDot, formatRon, parseRawDecimalToBani, baniToString } from '@shared/money';
import { formatRoPhone, isValidRoPhone } from '@shared/phone';
import { renderTemplate } from '@shared/templates';
import { GeorgeIdHelpDisclosure } from '../components/GeorgeIdHelpDisclosure';
import { PortalLoginHelpDisclosure } from '../components/PortalLoginHelpDisclosure';
import type {
  AppSettings,
  BrowserDiscoveryResult,
  ChurchLocation,
  FormalityRegister,
  LocalProofStorageStats,
  LocationRule,
  PortalAccount,
  PortalAccountKind,
  SourceAccountInfo,
  SyncProgressEvent,
  UpdateSettingsInput,
  WhatsAppMode,
  WhatsAppSessionStatus
} from '@shared/types';

function formatBytesRo(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1).replace('.', ',')} MB`;
}
import { splitFriendlyError } from '@renderer/src/utils/formatters';

export type ThemeChoice = 'system' | 'light' | 'dark';

interface SetariScreenProps {
  portalAccounts: PortalAccount[];
  locations: ChurchLocation[];
  settings: AppSettings;
  sourceAccounts: SourceAccountInfo[];
  browserStatus: BrowserDiscoveryResult | null;
  whatsappStatus: WhatsAppSessionStatus | null;
  needsKeychainReauth: boolean;
  activePortalAccountId?: string | null;
  autoOpenAddPortalToken?: number;
  initialShowAddPortal?: boolean;
  onConsumeAutoOpenAddPortal?: () => void;
  syncProgress?: SyncProgressEvent | null;
  theme: ThemeChoice;
  isDemoMode: boolean;
  onChangeTheme: (theme: ThemeChoice) => void;
  onSavePortalAccount: (input: {
    id?: string;
    label: string;
    email: string;
    password?: string;
    kind: PortalAccountKind;
  }) => Promise<{ savedAccountId?: string; syncErrorRo?: string } | void>;
  onConnectPortalAccount?: (portalAccountId: string) => Promise<void>;
  onReconnectPortalAccount?: (input: {
    portalAccountId: string;
    label: string;
    email: string;
    password: string;
  }) => Promise<void>;
  onDeletePortalAccount: (portalAccountId: string) => Promise<void>;
  onUpdateLocation: (input: {
    portalAccountId: string;
    consumptionId: string;
    rule: LocationRule;
    cashierName: string;
    cashierPhone: string;
    formality: FormalityRegister;
    sendReimbursementTemplate: boolean;
  }) => Promise<void>;
  onSaveGeorgeUserId: (userId: string) => Promise<void>;
  onDiscoverSourceAccounts: () => Promise<void>;
  onUpdateSettings: (patch: UpdateSettingsInput) => Promise<void>;
  onCheckBrowser: () => Promise<void>;
  onCheckWhatsApp: () => Promise<void>;
  onOpenBackupModal: (mode: 'export' | 'import') => void;
  onCopyDiagnostics: () => Promise<void>;
  onToggleDemoMode: (enable: boolean) => void;
}

export const SetariScreen: React.FC<SetariScreenProps> = ({
  portalAccounts,
  locations,
  settings,
  sourceAccounts,
  browserStatus,
  whatsappStatus,
  needsKeychainReauth,
  activePortalAccountId = null,
  autoOpenAddPortalToken = 0,
  initialShowAddPortal = false,
  onConsumeAutoOpenAddPortal,
  syncProgress = null,
  theme,
  isDemoMode,
  onChangeTheme,
  onSavePortalAccount,
  onConnectPortalAccount,
  onReconnectPortalAccount,
  onDeletePortalAccount,
  onUpdateLocation,
  onSaveGeorgeUserId,
  onDiscoverSourceAccounts,
  onUpdateSettings,
  onCheckBrowser,
  onCheckWhatsApp,
  onOpenBackupModal,
  onCopyDiagnostics,
  onToggleDemoMode
}) => {
  // Portal account form
  const [showAddPortal, setShowAddPortal] = useState(initialShowAddPortal);
  const [editingPortalId, setEditingPortalId] = useState<string | null>(null);
  const [portalLabel, setPortalLabel] = useState('');
  const [portalEmail, setPortalEmail] = useState('');
  const [portalPassword, setPortalPassword] = useState('');
  const [portalKind, setPortalKind] = useState<PortalAccountKind>(() =>
    portalAccounts.some((a) => a.kind === 'biserici') ? 'personal' : 'biserici'
  );
  const [portalBusy, setPortalBusy] = useState(false);
  const [portalError, setPortalError] = useState<string | null>(null);
  const [connectingAccountId, setConnectingAccountId] = useState<string | null>(null);
  const [connectErrorByAccountId, setConnectErrorByAccountId] = useState<
    Record<string, string | null>
  >({});

  const defaultNewPortalKind: PortalAccountKind = portalAccounts.some(
    (a) => a.kind === 'biserici'
  )
    ? 'personal'
    : 'biserici';

  useEffect(() => {
    if (autoOpenAddPortalToken > 0) {
      setEditingPortalId(null);
      setPortalLabel(defaultNewPortalKind === 'personal' ? 'Casa Parohială' : '');
      setPortalEmail('');
      setPortalPassword('');
      setPortalError(null);
      setPortalKind(defaultNewPortalKind);
      setShowAddPortal(true);
      onConsumeAutoOpenAddPortal?.();
    }
    // Only consume when the token increments; never reset drafts when portalAccounts refreshes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoOpenAddPortalToken]);

  // Imported placeholder account reconnect state
  const placeholderAccounts = portalAccounts.filter(
    (a) => a.email.trim().toLowerCase() === 'importat@local.invalid'
  );
  const [reconnectAccountId, setReconnectAccountId] = useState<string | null>(null);
  const [reconnectLabel, setReconnectLabel] = useState('');
  const [reconnectEmail, setReconnectEmail] = useState('');
  const [reconnectPassword, setReconnectPassword] = useState('');
  const [reconnectBusy, setReconnectBusy] = useState(false);
  const [reconnectError, setReconnectError] = useState<string | null>(null);

  // Location editor
  const [expandedLocKey, setExpandedLocKey] = useState<string | null>(null);
  const [locSaving, setLocSaving] = useState(false);
  const [locError, setLocError] = useState<string | null>(null);
  const [locDraft, setLocDraft] = useState<{
    cashierName: string;
    cashierPhone: string;
    formality: FormalityRegister;
    rule: LocationRule;
    sendReimbursementTemplate: boolean;
  } | null>(null);

  // Templates editor
  const [templateTab, setTemplateTab] = useState<
    'proof_tu' | 'proof_polite' | 'reimb_tu' | 'reimb_polite'
  >('proof_tu');
  const [templateText, setTemplateText] = useState<string>(settings.proofTemplateTu);
  const [templateSaved, setTemplateSaved] = useState(false);

  // George settings
  const [georgeIdInput, setGeorgeIdInput] = useState('');
  const [georgeSaving, setGeorgeSaving] = useState(false);
  const [warnRonInput, setWarnRonInput] = useState(() =>
    baniToDecimalDot(BigInt(settings.amountWarningBani))
  );
  const [blockRonInput, setBlockRonInput] = useState(() =>
    baniToDecimalDot(BigInt(settings.amountHardBlockBani))
  );
  const [newAllowedIban, setNewAllowedIban] = useState('');

  // Browser & diagnostics
  const [customBrowserPath, setCustomBrowserPath] = useState(settings.customBrowserPath);
  const [checkingBrowser, setCheckingBrowser] = useState(false);
  const [checkingWa, setCheckingWa] = useState(false);
  const [diagCopied, setDiagCopied] = useState(false);

  // Local PDF proof storage & smart auto-cleanup
  const [proofStats, setProofStats] = useState<LocalProofStorageStats | null>(null);
  const [cleaningProofs, setCleaningProofs] = useState(false);
  const [cleanupFeedback, setCleanupFeedback] = useState<string | null>(null);

  const refreshProofStats = useCallback(async () => {
    if (typeof window === 'undefined' || !window.api?.getLocalProofStorageStats) return;
    try {
      const stats = await window.api.getLocalProofStorageStats();
      setProofStats(stats);
    } catch {
      // Ignore transient storage stat read errors
    }
  }, []);

  useEffect(() => {
    void refreshProofStats();
  }, [refreshProofStats, settings.localProofRetentionDays, isDemoMode]);

  async function handleCleanupProofsNow() {
    if (typeof window === 'undefined' || !window.api?.cleanupLocalProofs) return;
    setCleaningProofs(true);
    setCleanupFeedback(null);
    try {
      const res = await window.api.cleanupLocalProofs();
      if (res.deletedCount > 0) {
        setCleanupFeedback(
          `Curățare finalizată: ${res.deletedCount} ${res.deletedCount === 1 ? 'fișier șters' : 'fișiere șterse'} (${formatBytesRo(res.freedBytes)} eliberați).`
        );
      } else {
        setCleanupFeedback('Nu există dovezi eligibile de curățat acum.');
      }
      await refreshProofStats();
    } catch (err) {
      setCleanupFeedback(
        splitFriendlyError(err, 'Nu am putut curăța dovezile locale acum.').messageRo
      );
    } finally {
      setCleaningProofs(false);
    }
  }

  function selectTemplateTab(tab: typeof templateTab) {
    setTemplateTab(tab);
    setTemplateSaved(false);
    if (tab === 'proof_tu') setTemplateText(settings.proofTemplateTu);
    else if (tab === 'proof_polite') setTemplateText(settings.proofTemplatePolite);
    else if (tab === 'reimb_tu') setTemplateText(settings.reimbursementTemplateTu);
    else setTemplateText(settings.reimbursementTemplatePolite);
  }

  async function saveCurrentTemplate() {
    if (!templateText.trim()) return;
    const patch: UpdateSettingsInput =
      templateTab === 'proof_tu'
        ? { proofTemplateTu: templateText }
        : templateTab === 'proof_polite'
          ? { proofTemplatePolite: templateText }
          : templateTab === 'reimb_tu'
            ? { reimbursementTemplateTu: templateText }
            : { reimbursementTemplatePolite: templateText };
    await onUpdateSettings(patch);
    setTemplateSaved(true);
    window.setTimeout(() => setTemplateSaved(false), 2000);
  }

  function openLocationEditor(loc: ChurchLocation) {
    const key = `${loc.portalAccountId}:${loc.consumptionId}`;
    if (expandedLocKey === key) {
      setExpandedLocKey(null);
      setLocDraft(null);
      return;
    }
    setLocError(null);
    setExpandedLocKey(key);
    setLocDraft({
      cashierName: loc.cashierName,
      cashierPhone: loc.cashierPhoneE164 ? formatRoPhone(loc.cashierPhoneE164) : '',
      formality: loc.formality,
      rule: loc.rule,
      sendReimbursementTemplate: loc.sendReimbursementTemplate
    });
  }

  async function saveLocation(loc: ChurchLocation) {
    if (!locDraft) return;
    const ownerAccount = portalAccounts.find((a) => a.id === loc.portalAccountId);
    const isPersonalAccount = ownerAccount?.kind === 'personal';
    const finalRule: LocationRule =
      locDraft.rule === 'SKIP_EXTERNAL_FUND'
        ? 'SKIP_EXTERNAL_FUND'
        : isPersonalAccount
          ? 'PERSONAL_NO_CASHIER'
          : 'BANK_TRANSFER';
    const needsCashier = finalRule === 'BANK_TRANSFER';
    if (needsCashier && locDraft.cashierPhone.trim() && !isValidRoPhone(locDraft.cashierPhone)) {
      setLocError('Numărul WhatsApp trebuie să fie un mobil românesc valid (ex: 0740 123 456).');
      return;
    }
    setLocSaving(true);
    setLocError(null);
    try {
      await onUpdateLocation({
        portalAccountId: loc.portalAccountId,
        consumptionId: loc.consumptionId,
        rule: finalRule,
        cashierName: needsCashier ? locDraft.cashierName.trim() : '',
        cashierPhone: needsCashier ? locDraft.cashierPhone.trim() : '',
        formality: locDraft.formality,
        sendReimbursementTemplate: locDraft.sendReimbursementTemplate
      });
      setExpandedLocKey(null);
      setLocDraft(null);
    } catch (err) {
      setLocError(splitFriendlyError(err, 'Nu am putut salva locația.').messageRo);
    } finally {
      setLocSaving(false);
    }
  }

  async function handleSubmitPortalForm(e: React.FormEvent) {
    e.preventDefault();
    const trimmedLabel = portalLabel.trim();
    const trimmedEmail = portalEmail.trim();
    if (!trimmedLabel || !trimmedEmail) return;

    const duplicate = portalAccounts.find(
      (a) =>
        a.id !== editingPortalId &&
        a.email.trim().toLowerCase() === trimmedEmail.toLowerCase()
    );
    if (duplicate) {
      setPortalError(
        `Emailul „${trimmedEmail}” este deja configurat pentru contul „${duplicate.label}”.`
      );
      return;
    }

    const activeEl = document.activeElement;
    if (activeEl instanceof HTMLElement) {
      activeEl.blur();
    }

    setPortalBusy(true);
    setPortalError(null);
    try {
      const result = await onSavePortalAccount({
        id: editingPortalId ?? undefined,
        label: trimmedLabel,
        email: trimmedEmail,
        password: portalPassword || undefined,
        kind: portalKind
      });
      setShowAddPortal(false);
      setEditingPortalId(null);
      setPortalLabel('');
      setPortalEmail('');
      setPortalPassword('');
      setPortalError(null);
      if (result && result.savedAccountId) {
        setConnectErrorByAccountId((prev) => ({
          ...prev,
          [result.savedAccountId!]: result.syncErrorRo ?? null
        }));
      } else if (editingPortalId) {
        setConnectErrorByAccountId((prev) => ({ ...prev, [editingPortalId]: null }));
      }
    } catch (err) {
      setPortalError(splitFriendlyError(err, 'Nu am putut salva contul portal.').messageRo);
    } finally {
      setPortalBusy(false);
    }
  }

  async function handleConnectExistingAccount(acc: PortalAccount) {
    if (!onConnectPortalAccount) return;
    const activeEl = document.activeElement;
    if (activeEl instanceof HTMLElement) {
      activeEl.blur();
    }
    setConnectingAccountId(acc.id);
    setConnectErrorByAccountId((prev) => ({ ...prev, [acc.id]: null }));
    try {
      await onConnectPortalAccount(acc.id);
      if (
        showAddPortal &&
        !editingPortalId &&
        portalEmail.trim().toLowerCase() === acc.email.trim().toLowerCase()
      ) {
        setShowAddPortal(false);
        setPortalLabel('');
        setPortalEmail('');
        setPortalPassword('');
        setPortalError(null);
      }
    } catch (err) {
      setConnectErrorByAccountId((prev) => ({
        ...prev,
        [acc.id]: splitFriendlyError(
          err,
          'Nu am putut finaliza conectarea la portal. Poți încerca din nou oricând.'
        ).messageRo
      }));
    } finally {
      setConnectingAccountId(null);
    }
  }

  const editingAccount = editingPortalId
    ? portalAccounts.find((a) => a.id === editingPortalId) ?? null
    : null;
  const portalWillSyncOnSubmit =
    !editingAccount ||
    Boolean(portalPassword) ||
    editingAccount.email.trim().toLowerCase() !== portalEmail.trim().toLowerCase();

  async function handleSaveCeilings() {
    try {
      const warnBani = parseRawDecimalToBani(warnRonInput.replace(',', '.'));
      const blockBani = parseRawDecimalToBani(blockRonInput.replace(',', '.'));
      if (warnBani <= 0n || blockBani <= 0n) return;
      await onUpdateSettings({
        amountWarningBani: baniToString(warnBani),
        amountHardBlockBani: baniToString(blockBani)
      });
    } catch {
      // Ignore malformed input
    }
  }

  async function handleSubmitReconnect(e: React.FormEvent, acc: PortalAccount) {
    e.preventDefault();
    if (!onReconnectPortalAccount) return;
    if (!reconnectLabel.trim() || !reconnectEmail.trim() || !reconnectPassword) return;
    if (reconnectEmail.trim().toLowerCase() === 'importat@local.invalid') {
      setReconnectError('Introdu adresa ta reală de email de pe muntenia.e-utilitati.ro.');
      return;
    }
    setReconnectBusy(true);
    setReconnectError(null);
    try {
      await onReconnectPortalAccount({
        portalAccountId: acc.id,
        label: reconnectLabel.trim(),
        email: reconnectEmail.trim(),
        password: reconnectPassword
      });
      setReconnectAccountId(null);
      setReconnectLabel('');
      setReconnectEmail('');
      setReconnectPassword('');
    } catch (err) {
      setReconnectError(splitFriendlyError(err, 'Nu am putut reconecta contul importat.').messageRo);
    } finally {
      setReconnectBusy(false);
    }
  }

  const liveTemplatePreview = renderTemplate(templateText, {
    casier: 'Fr. Mihai',
    biserica: 'Biserica Adventistă Centru',
    furnizor: 'ELECTRICA FURNIZARE SA',
    nrFactura: 'EF260048192',
    suma: '248,50 RON',
    dataPlata: '24.12.2026',
    dataScadenta: '30.12.2026',
    referinta: 'ELECTRICA FURNIZARE SA/1042/EF260048192'
  });

  return (
    <div className="screen-scroll">
      <div className="screen-container">
        <div className="page-header">
          <div>
            <h1 className="page-title">Setări</h1>
            <p className="page-subtitle">
              Conturi, biserici, casieri, BCR George, WhatsApp și backup local criptat.
            </p>
          </div>
        </div>

        {/* Keychain Re-Auth Alert */}
        {needsKeychainReauth ? (
          <div className="callout callout-amber">
            <KeyRound size={19} color="var(--amber)" style={{ marginTop: 2, flexShrink: 0 }} />
            <div className="callout-body">
              <div className="callout-title">
                Reintrodu parola e-utilitati și codul George
              </div>
              <div className="callout-text">
                Sistemul de operare solicită reconfirmarea parolelor după actualizarea aplicației.
                Bisericile, casierii și istoricul tău au rămas intacte.
              </div>
            </div>
          </div>
        ) : null}

        {/* 1. CONT E-UTILITATI */}
        <section>
          <div className="row-between" style={{ marginBottom: 8 }}>
            <h2 className="section-heading" style={{ margin: 0 }}>
              Cont portal muntenia.e-utilitati.ro
            </h2>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => {
                setEditingPortalId(null);
                setPortalLabel(defaultNewPortalKind === 'personal' ? 'Casa Parohială' : '');
                setPortalEmail('');
                setPortalPassword('');
                setPortalError(null);
                setPortalKind(defaultNewPortalKind);
                setShowAddPortal(true);
              }}
            >
              <Plus size={14} /> Adaugă cont
            </button>
          </div>

          {placeholderAccounts.length > 0 && onReconnectPortalAccount ? (
            <div className="callout callout-amber" style={{ marginBottom: 10 }}>
              <KeyRound size={18} color="var(--amber)" style={{ marginTop: 2, flexShrink: 0 }} />
              <div className="callout-body">
                <div className="callout-title">Reconectează contul importat din backup</div>
                <div className="callout-text">
                  Introdu datele tale de conectare pe muntenia.e-utilitati.ro pentru a reconecta
                  contul restaurat. Toate bisericile, istoricul și dovezile PDF rămân intacte.
                </div>

                {placeholderAccounts.map((acc) => {
                  const isOpen = reconnectAccountId === acc.id;
                  return (
                    <div key={acc.id} style={{ marginTop: 10 }}>
                      {!isOpen ? (
                        <button
                          type="button"
                          className="btn btn-amber btn-sm"
                          onClick={() => {
                            setReconnectAccountId(acc.id);
                            setReconnectLabel(acc.label);
                            setReconnectEmail('');
                            setReconnectPassword('');
                            setReconnectError(null);
                          }}
                        >
                          Reconectează „{acc.label}”
                        </button>
                      ) : (
                        <form
                          onSubmit={(e) => void handleSubmitReconnect(e, acc)}
                          className="card card-padded col"
                          style={{ gap: 10, marginTop: 6 }}
                        >
                          <div className="grid-2">
                            <div className="field">
                              <label className="field-label">Etichetă cont</label>
                              <input
                                type="text"
                                className="input"
                                value={reconnectLabel}
                                onChange={(e) => setReconnectLabel(e.target.value)}
                                required
                              />
                            </div>
                            <div className="field">
                              <label className="field-label">Email real e-utilitati</label>
                              <input
                                type="email"
                                className="input"
                                value={reconnectEmail}
                                onChange={(e) => setReconnectEmail(e.target.value)}
                                placeholder="pastor@muntenia.ro"
                                required
                              />
                            </div>
                          </div>
                          <div className="field">
                            <label className="field-label">Parolă portal</label>
                            <input
                              type="password"
                              className="input"
                              value={reconnectPassword}
                              onChange={(e) => setReconnectPassword(e.target.value)}
                              required
                            />
                          </div>
                          {reconnectError ? (
                            <div style={{ fontSize: 12.5, color: 'var(--red)' }}>
                              {reconnectError}
                            </div>
                          ) : null}
                          <div className="row" style={{ justifyContent: 'flex-end', gap: 8 }}>
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              disabled={reconnectBusy}
                              onClick={() => setReconnectAccountId(null)}
                            >
                              Anulează
                            </button>
                            <button
                              type="submit"
                              className="btn btn-primary btn-sm"
                              disabled={reconnectBusy}
                            >
                              {reconnectBusy ? 'Se reconectează…' : 'Salvează și reconectează'}
                            </button>
                          </div>
                        </form>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}

          <div className="card" style={{ overflow: 'hidden' }}>
            {portalAccounts.length === 0 ? (
              <div className="settings-row">
                <div className="settings-row-info">
                  <div className="settings-row-title">Niciun cont configurat</div>
                  <div className="settings-row-desc">
                    Adaugă contul tău de pe muntenia.e-utilitati.ro (poți adăuga atât contul
                    bisericilor, cât și unul personal).
                  </div>
                </div>
              </div>
            ) : (
              portalAccounts.map((acc, idx) => {
                const isUnsynced = acc.hasStoredPassword && !acc.lastSyncAt;
                const isConnectingThis = connectingAccountId === acc.id;
                const connectError = connectErrorByAccountId[acc.id];
                return (
                  <div
                    key={acc.id}
                    className="col"
                    style={{
                      borderBottom:
                        idx < portalAccounts.length - 1
                          ? '1px solid var(--border-hairline)'
                          : 'none',
                      gap: 0
                    }}
                  >
                    <div className="settings-row" style={{ borderBottom: 'none' }}>
                      <div className="settings-row-info">
                        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                          <span className="settings-row-title">{acc.label}</span>
                          <span className="pill pill-neutral">
                            {acc.kind === 'biserici' ? 'Biserici' : 'Personal'}
                          </span>
                          {acc.hasStoredPassword ? (
                            <span className="pill pill-green">
                              <Lock size={11} /> Parolă salvată
                            </span>
                          ) : (
                            <span className="pill pill-amber">Necesită parolă</span>
                          )}
                          {isUnsynced ? (
                            <span className="pill pill-amber">Neconectat încă</span>
                          ) : null}
                        </div>
                        <div className="settings-row-desc">{acc.email}</div>
                      </div>
                      <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                        {isUnsynced && onConnectPortalAccount ? (
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            disabled={isConnectingThis || portalBusy}
                            onClick={() => void handleConnectExistingAccount(acc)}
                          >
                            <RefreshCw
                              size={13}
                              className={isConnectingThis ? 'spin' : undefined}
                            />
                            {isConnectingThis ? 'Se conectează…' : 'Conectează acum'}
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={portalBusy || isConnectingThis}
                          onClick={() => {
                            setEditingPortalId(acc.id);
                            setPortalLabel(acc.label);
                            setPortalEmail(acc.email);
                            setPortalPassword('');
                            setPortalError(null);
                            setPortalKind(acc.kind);
                            setShowAddPortal(true);
                          }}
                        >
                          Modifică
                        </button>
                        <button
                          type="button"
                          className="icon-btn"
                          aria-label="Șterge cont"
                          disabled={portalBusy || isConnectingThis}
                          onClick={() => void onDeletePortalAccount(acc.id)}
                        >
                          <Trash2 size={15} color="var(--red)" />
                        </button>
                      </div>
                    </div>

                    {isConnectingThis ? (
                      <div style={{ padding: '0 20px 14px' }} className="col">
                        <div className="callout callout-blue" role="status" aria-live="polite">
                          <RefreshCw
                            size={16}
                            color="var(--accent)"
                            className="spin"
                            style={{ marginTop: 2, flexShrink: 0 }}
                          />
                          <div className="callout-body">
                            <div className="callout-title">
                              {syncProgress?.messageRo ||
                                'Se deschide Chrome pentru conectare și sincronizare…'}
                            </div>
                            <div className="callout-text">
                              Așteaptă bifa verde de securitate, lasă bifat «Păstrează-mă
                              conectat» și apasă «Intră în cont».
                            </div>
                          </div>
                        </div>
                        <PortalLoginHelpDisclosure defaultOpen />
                      </div>
                    ) : null}

                    {connectError && !isConnectingThis ? (
                      <div
                        style={{
                          padding: '0 20px 14px',
                          fontSize: 12.5,
                          color: 'var(--red)',
                          lineHeight: 1.45
                        }}
                      >
                        {connectError}
                      </div>
                    ) : null}
                  </div>
                );
              })
            )}

            {showAddPortal ? (
              <form
                onSubmit={handleSubmitPortalForm}
                style={{
                  padding: '16px 20px',
                  background: 'var(--bg-subtle)',
                  borderTop: '1px solid var(--border-hairline)'
                }}
                className="col"
              >
                <div className="grid-2">
                  <div className="field">
                    <label className="field-label">Etichetă cont</label>
                    <input
                      type="text"
                      className="input"
                      value={portalLabel}
                      onChange={(e) => setPortalLabel(e.target.value)}
                      placeholder={
                        portalKind === 'personal' ? 'Ex: Casa Parohială' : 'Ex: Biserici District'
                      }
                      disabled={portalBusy}
                      required
                    />
                  </div>
                  <div className="field">
                    <label className="field-label">Tip cont</label>
                    <select
                      className="select"
                      value={portalKind}
                      onChange={(e) => setPortalKind(e.target.value as PortalAccountKind)}
                      disabled={portalBusy}
                    >
                      <option value="biserici">Biserici / District</option>
                      <option value="personal">Personal</option>
                    </select>
                  </div>
                </div>
                <div className="grid-2">
                  <div className="field">
                    <label className="field-label">Email portal</label>
                    <input
                      type="email"
                      className="input"
                      value={portalEmail}
                      onChange={(e) => setPortalEmail(e.target.value)}
                      disabled={portalBusy}
                      required
                    />
                  </div>
                  <div className="field">
                    <label className="field-label">
                      {editingPortalId
                        ? 'Parolă nouă (lasă gol pentru a păstra)'
                        : 'Parolă portal'}
                    </label>
                    <input
                      type="password"
                      className="input"
                      value={portalPassword}
                      onChange={(e) => setPortalPassword(e.target.value)}
                      disabled={portalBusy}
                      required={!editingPortalId}
                    />
                  </div>
                </div>
                {portalWillSyncOnSubmit ? (
                  <PortalLoginHelpDisclosure
                    key={portalBusy ? 'portal-guide-busy' : 'portal-guide-idle'}
                    defaultOpen={portalBusy}
                  />
                ) : null}
                {portalBusy ? (
                  <div className="callout callout-blue" role="status" aria-live="polite">
                    <RefreshCw
                      size={16}
                      color="var(--accent)"
                      className="spin"
                      style={{ marginTop: 2, flexShrink: 0 }}
                    />
                    <div className="callout-body">
                      <div className="callout-title">
                        {syncProgress?.messageRo ||
                          'Se conectează la muntenia.e-utilitati.ro și se citesc locațiile…'}
                        {syncProgress?.total && syncProgress.total > 0 && syncProgress.current ? (
                          <span className="num" style={{ marginLeft: 6, fontWeight: 500 }}>
                            ({syncProgress.current}/{syncProgress.total})
                          </span>
                        ) : null}
                      </div>
                      <div className="callout-text">
                        S-a deschis fereastra Chrome cu datele precompletate: așteaptă bifa verde
                        de securitate, lasă bifat «Păstrează-mă conectat» și apasă «Intră în
                        cont».
                      </div>
                    </div>
                  </div>
                ) : null}
                {portalError ? (
                  <div style={{ fontSize: 12.5, color: 'var(--red)', lineHeight: 1.45 }}>
                    {portalError}
                  </div>
                ) : null}
                <div className="row" style={{ justifyContent: 'flex-end', gap: 8 }}>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={portalBusy}
                    onClick={() => {
                      setShowAddPortal(false);
                      setEditingPortalId(null);
                      setPortalLabel('');
                      setPortalEmail('');
                      setPortalPassword('');
                      setPortalError(null);
                    }}
                  >
                    Anulează
                  </button>
                  <button type="submit" className="btn btn-primary btn-sm" disabled={portalBusy}>
                    {portalBusy
                      ? portalWillSyncOnSubmit
                        ? 'Se conectează…'
                        : 'Se salvează…'
                      : portalWillSyncOnSubmit
                        ? 'Conectează și sincronizează'
                        : 'Salvează modificările'}
                  </button>
                </div>
              </form>
            ) : null}
          </div>
        </section>

        {/* 2. BISERICI SI CASIERI */}
        <section>
          <h2 className="section-heading">Biserici, Casieri și Șabloane WhatsApp</h2>
          <div className="card" style={{ overflow: 'hidden', marginBottom: 12 }}>
            {locations.length === 0 ? (
              <div className="settings-row">
                <div className="settings-row-info">
                  <div className="settings-row-title">Nicio biserică descoperită încă</div>
                  <div className="settings-row-desc">
                    Locațiile apar automat după prima apăsare pe „Actualizează facturi”.
                  </div>
                </div>
              </div>
            ) : (
              [...locations]
                .sort((a, b) => {
                  if (portalAccounts.length >= 2 && a.portalAccountId !== b.portalAccountId) {
                    return a.portalAccountId.localeCompare(b.portalAccountId);
                  }
                  return a.name.localeCompare(b.name, 'ro');
                })
                .map((loc, idx, arr) => {
                const key = `${loc.portalAccountId}:${loc.consumptionId}`;
                const isOpen = expandedLocKey === key && locDraft !== null;
                const ownerAccount = portalAccounts.find((a) => a.id === loc.portalAccountId);
                const isPersonalAccount = ownerAccount?.kind === 'personal';
                const isPersonalRow = isPersonalAccount || loc.rule === 'PERSONAL_NO_CASHIER';
                const isExternalFundRow = loc.rule === 'SKIP_EXTERNAL_FUND';
                const showAccountHeader =
                  portalAccounts.length >= 2 &&
                  (idx === 0 || arr[idx - 1]!.portalAccountId !== loc.portalAccountId);

                return (
                  <div
                    key={key}
                    style={{
                      borderBottom:
                        idx < arr.length - 1 ? '1px solid var(--border-hairline)' : 'none'
                    }}
                  >
                    {showAccountHeader && ownerAccount ? (
                      <div
                        style={{
                          padding: '7px 20px',
                          background: 'var(--bg-subtle)',
                          borderBottom: '1px solid var(--border-hairline)',
                          fontSize: 11.5,
                          fontWeight: 600,
                          color: 'var(--text-secondary)',
                          letterSpacing: '0.02em',
                          textTransform: 'uppercase'
                        }}
                      >
                        {ownerAccount.kind === 'personal' ? 'Personal · ' : 'Biserici · '}
                        {ownerAccount.label}
                      </div>
                    ) : null}
                    <div
                      className="settings-row"
                      style={{ borderBottom: 'none', cursor: 'pointer' }}
                      onClick={() => openLocationEditor(loc)}
                    >
                      <div className="row" style={{ gap: 9, minWidth: 0, flex: 1 }}>
                        {isOpen ? (
                          <ChevronDown size={15} color="var(--text-tertiary)" />
                        ) : (
                          <ChevronRight size={15} color="var(--text-tertiary)" />
                        )}
                        <div style={{ minWidth: 0 }}>
                          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                            <span className="settings-row-title">{loc.name}</span>
                            {isExternalFundRow ? (
                              <span className="pill pill-neutral">Alt fond</span>
                            ) : isPersonalRow ? (
                              <span className="pill pill-neutral">Personal</span>
                            ) : null}
                          </div>
                          <div className="settings-row-desc">
                            {isExternalFundRow
                              ? 'Exclusă din totalul „De plată”'
                              : isPersonalRow
                                ? 'Fără trimitere către casier'
                                : loc.cashierName
                                  ? `${loc.cashierName}${
                                      loc.cashierPhoneE164
                                        ? ` · ${formatRoPhone(loc.cashierPhoneE164)}`
                                        : ' · telefon lipsă'
                                    }`
                                  : 'Apasă pentru a completa datele casierului'}
                          </div>
                        </div>
                      </div>
                      <span style={{ fontSize: 12.5, color: 'var(--accent)', fontWeight: 500 }}>
                        {isOpen ? 'Închide' : 'Editează'}
                      </span>
                    </div>

                    {isOpen && locDraft ? (
                      <div
                        style={{
                          padding: '14px 20px 18px 44px',
                          background: 'var(--bg-subtle)',
                          borderTop: '1px solid var(--border-hairline)'
                        }}
                        className="col"
                      >
                        {isPersonalAccount ? (
                          <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', lineHeight: 1.45 }}>
                            Cont personal — facturile se achită direct din contul tău, fără
                            trimitere către casier.
                          </div>
                        ) : locDraft.rule === 'SKIP_EXTERNAL_FUND' ? (
                          <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', lineHeight: 1.45 }}>
                            Facturile acestei locații rămân vizibile pentru informare, dar sunt
                            excluse din totalul „De plată” și din plățile prin BCR George.
                          </div>
                        ) : (
                          <>
                            <div className="grid-2">
                              <div className="field">
                                <label className="field-label">Nume casier</label>
                                <input
                                  type="text"
                                  className="input"
                                  value={locDraft.cashierName}
                                  onChange={(e) =>
                                    setLocDraft({ ...locDraft, cashierName: e.target.value })
                                  }
                                />
                              </div>
                              <div className="field">
                                <label className="field-label">Telefon WhatsApp</label>
                                <input
                                  type="tel"
                                  className="input num"
                                  value={locDraft.cashierPhone}
                                  onChange={(e) =>
                                    setLocDraft({ ...locDraft, cashierPhone: e.target.value })
                                  }
                                  placeholder="0740 123 456"
                                />
                              </div>
                            </div>

                            <div className="row-between" style={{ flexWrap: 'wrap', gap: 10 }}>
                              <div className="segmented">
                                <button
                                  type="button"
                                  className={`segmented-btn ${
                                    locDraft.formality === 'tu' ? 'active' : ''
                                  }`}
                                  onClick={() => setLocDraft({ ...locDraft, formality: 'tu' })}
                                >
                                  Per-tu
                                </button>
                                <button
                                  type="button"
                                  className={`segmented-btn ${
                                    locDraft.formality === 'dumneavoastra' ? 'active' : ''
                                  }`}
                                  onClick={() =>
                                    setLocDraft({ ...locDraft, formality: 'dumneavoastra' })
                                  }
                                >
                                  Politețe
                                </button>
                              </div>

                              <label className="row" style={{ cursor: 'pointer', gap: 8 }}>
                                <input
                                  type="checkbox"
                                  className="checkbox"
                                  checked={locDraft.sendReimbursementTemplate}
                                  onChange={(e) =>
                                    setLocDraft({
                                      ...locDraft,
                                      sendReimbursementTemplate: e.target.checked
                                    })
                                  }
                                />
                                <span style={{ fontSize: 12.5 }}>
                                  Folosește șablonul cu cerere de decontare
                                </span>
                              </label>
                            </div>
                          </>
                        )}

                        <div
                          style={{
                            paddingTop: 10,
                            borderTop: '1px solid var(--border-hairline)'
                          }}
                        >
                          <label className="row" style={{ cursor: 'pointer', gap: 8 }}>
                            <input
                              type="checkbox"
                              className="checkbox"
                              checked={locDraft.rule === 'SKIP_EXTERNAL_FUND'}
                              onChange={(e) =>
                                setLocDraft({
                                  ...locDraft,
                                  rule: e.target.checked
                                    ? 'SKIP_EXTERNAL_FUND'
                                    : isPersonalAccount
                                      ? 'PERSONAL_NO_CASHIER'
                                      : 'BANK_TRANSFER'
                                })
                              }
                            />
                            <span style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                              Plătită din alt fond (exclude întreaga locație din „De plată”)
                            </span>
                          </label>
                        </div>

                        {locError ? (
                          <div style={{ fontSize: 12.5, color: 'var(--red)' }}>{locError}</div>
                        ) : null}

                        <div className="row" style={{ justifyContent: 'flex-end', gap: 8 }}>
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => {
                              setExpandedLocKey(null);
                              setLocDraft(null);
                            }}
                          >
                            Anulează
                          </button>
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            disabled={locSaving}
                            onClick={() => void saveLocation(loc)}
                          >
                            {locSaving ? 'Se salvează…' : 'Salvează modificările'}
                          </button>
                        </div>
                      </div>
                    ) : null}
                  </div>
                );
              })
            )}
          </div>

          {/* Message Templates Card with Live Preview */}
          <div className="card card-padded col" style={{ gap: 12 }}>
            <div className="row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
              <span style={{ fontWeight: 600, fontSize: 14 }}>Șabloane mesaje către casieri</span>
              <div className="segmented" style={{ flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className={`segmented-btn ${templateTab === 'proof_tu' ? 'active' : ''}`}
                  onClick={() => selectTemplateTab('proof_tu')}
                >
                  Dovadă · Per-tu
                </button>
                <button
                  type="button"
                  className={`segmented-btn ${templateTab === 'proof_polite' ? 'active' : ''}`}
                  onClick={() => selectTemplateTab('proof_polite')}
                >
                  Dovadă · Politețe
                </button>
                <button
                  type="button"
                  className={`segmented-btn ${templateTab === 'reimb_tu' ? 'active' : ''}`}
                  onClick={() => selectTemplateTab('reimb_tu')}
                >
                  Decontare · Per-tu
                </button>
                <button
                  type="button"
                  className={`segmented-btn ${templateTab === 'reimb_polite' ? 'active' : ''}`}
                  onClick={() => selectTemplateTab('reimb_polite')}
                >
                  Decontare · Politețe
                </button>
              </div>
            </div>

            <div className="grid-2">
              <div className="field">
                <label className="field-label">Text șablon</label>
                <textarea
                  className="textarea"
                  style={{ minHeight: 130 }}
                  value={templateText}
                  onChange={(e) => {
                    setTemplateText(e.target.value);
                    setTemplateSaved(false);
                  }}
                />
                <span className="field-hint">
                  Câmpuri automate: {'{{casier}}'}, {'{{biserica}}'}, {'{{furnizor}}'},{' '}
                  {'{{nrFactura}}'}, {'{{suma}}'}, {'{{dataPlata}}'}, {'{{referinta}}'}
                </span>
              </div>

              <div className="field">
                <label className="field-label">Previzualizare live</label>
                <div className="whatsapp-preview-bubble" style={{ minHeight: 130 }}>
                  {liveTemplatePreview}
                </div>
              </div>
            </div>

            <div className="row" style={{ justifyContent: 'flex-end' }}>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => void saveCurrentTemplate()}
              >
                {templateSaved ? <Check size={14} /> : null}
                {templateSaved ? 'Șablon salvat' : 'Salvează șablonul'}
              </button>
            </div>
          </div>
        </section>

        {/* 3. BCR GEORGE */}
        <section>
          <h2 className="section-heading">BCR George și Limite de Siguranță</h2>
          <div className="card card-padded col" style={{ gap: 16 }}>
            <div className="row-between" style={{ flexWrap: 'wrap', gap: 10 }}>
              <div className="row" style={{ gap: 8 }}>
                <Building2 size={17} color="var(--accent)" />
                <span style={{ fontWeight: 600 }}>Autentificare BCR George</span>
              </div>
              <span className={`pill ${settings.manifestGeorgeReady ? 'pill-green' : 'pill-amber'}`}>
                {settings.manifestGeorgeReady
                  ? 'Compatibilitate George activă'
                  : 'Calibrare George în pregătire (folosește atașare dovadă)'}
              </span>
            </div>

            <div className="col" style={{ gap: 10 }}>
              <div className="row" style={{ alignItems: 'flex-end', gap: 10 }}>
                <div className="field" style={{ flex: 1 }}>
                  <label className="field-label">ID utilizator George (sau Alias)</label>
                  <input
                    type="text"
                    className="input mono"
                    value={georgeIdInput}
                    onChange={(e) =>
                      setGeorgeIdInput(
                        e.target.value.replace(/[\s\u00A0\u200B-\u200D\uFEFF]+/g, '')
                      )
                    }
                    placeholder={
                      settings.hasStoredGeorgeUserId
                        ? 'Cod salvat criptat (introdu alt cod pentru actualizare)'
                        : 'Introdu ID-ul de utilizator George sau Alias-ul'
                    }
                  />
                </div>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={georgeSaving || georgeIdInput.length < 3}
                  onClick={async () => {
                    setGeorgeSaving(true);
                    try {
                      await onSaveGeorgeUserId(georgeIdInput);
                      setGeorgeIdInput('');
                    } finally {
                      setGeorgeSaving(false);
                    }
                  }}
                >
                  {georgeSaving ? 'Se salvează…' : 'Salvează codul'}
                </button>
              </div>

              <GeorgeIdHelpDisclosure defaultOpen={false} />

              <div className="callout callout-amber" style={{ padding: '10px 13px' }}>
                <AlertTriangle
                  size={15}
                  color="var(--amber)"
                  style={{ marginTop: 2, flexShrink: 0 }}
                />
                <div className="callout-text" style={{ color: 'var(--text-primary)', fontSize: 12.5 }}>
                  <strong>Atenție la introducerea codului George:</strong> verifică atent fiecare
                  cifră/caracter (eliminăm automat eventualele spații). Dacă codul este greșit, BCR
                  nu afișează eroare — pur și simplu nu va veni notificarea în George ID și nu te
                  vei putea loga.
                </div>
              </div>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {portalAccounts.length >= 2 ? (
                <div
                  style={{
                    fontSize: 12.5,
                    color: 'var(--text-secondary)',
                    display: 'flex',
                    alignItems: 'center',
                    gap: 6,
                    flexWrap: 'wrap'
                  }}
                >
                  <span>
                    Cont activ pentru contul sursă BCR:{' '}
                    <strong style={{ color: 'var(--text-primary)' }}>
                      {portalAccounts.find((a) => a.id === activePortalAccountId)?.label ??
                        portalAccounts[0]?.label}
                    </strong>
                  </span>
                  {activePortalAccountId &&
                  settings.sourceIbanByAccountId?.[activePortalAccountId]?.iban ? (
                    <span className="mono" style={{ fontSize: 12 }}>
                      ·{' '}
                      {formatIban(
                        settings.sourceIbanByAccountId[activePortalAccountId]!.iban
                      )}
                    </span>
                  ) : null}
                </div>
              ) : settings.defaultSourceLabel || settings.defaultSourceIban ? (
                <div
                  style={{
                    fontSize: 12.5,
                    color: 'var(--text-secondary)',
                    display: 'flex',
                    alignItems: 'center',
                    gap: 6,
                    flexWrap: 'wrap'
                  }}
                >
                  <span>
                    Cont BCR folosit automat:{' '}
                    <strong style={{ color: 'var(--text-primary)' }}>
                      {settings.defaultSourceLabel || 'Contul meu'}
                    </strong>
                  </span>
                  {settings.defaultSourceIban ? (
                    <span className="mono" style={{ fontSize: 12 }}>
                      · {formatIban(settings.defaultSourceIban)}
                    </span>
                  ) : null}
                </div>
              ) : null}
            </div>

            {/* Amount safety ceilings */}
            <div
              style={{
                paddingTop: 14,
                borderTop: '1px solid var(--border-hairline)'
              }}
              className="col"
            >
              <div style={{ fontWeight: 600, fontSize: 13.5 }}>Praguri de protecție sumă</div>
              <div className="row" style={{ alignItems: 'flex-end', gap: 10, flexWrap: 'wrap' }}>
                <div className="field" style={{ flex: '1 1 180px' }}>
                  <label className="field-label">Atenționare suplimentară peste (RON)</label>
                  <input
                    type="text"
                    className="input num"
                    value={warnRonInput}
                    onChange={(e) => setWarnRonInput(e.target.value)}
                  />
                </div>
                <div className="field" style={{ flex: '1 1 180px' }}>
                  <label className="field-label">Blocare automată peste (RON)</label>
                  <input
                    type="text"
                    className="input num"
                    value={blockRonInput}
                    onChange={(e) => setBlockRonInput(e.target.value)}
                  />
                </div>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => void handleSaveCeilings()}
                >
                  Salvează praguri
                </button>
              </div>
              <span className="field-hint">
                Actual: atenționare peste{' '}
                <strong className="num">{formatRon(settings.amountWarningBani)}</strong> · blocare
                peste <strong className="num">{formatRon(settings.amountHardBlockBani)}</strong>.
              </span>
            </div>

            {/* Verified Conference IBAN allowlist */}
            <div
              style={{
                paddingTop: 14,
                borderTop: '1px solid var(--border-hairline)'
              }}
              className="col"
            >
              <div className="row" style={{ gap: 6 }}>
                <ShieldCheck size={15} color="var(--green)" />
                <span style={{ fontWeight: 600, fontSize: 13.5 }}>
                  Conturi IBAN aprobate ale Conferinței Muntenia
                </span>
              </div>
              <div className="col" style={{ gap: 6 }}>
                {settings.allowedConferenceIbans.map((iban) => (
                  <div
                    key={iban}
                    className="row-between"
                    style={{
                      padding: '8px 12px',
                      borderRadius: 'var(--radius-md)',
                      background: 'var(--bg-subtle)'
                    }}
                  >
                    <span className="mono" style={{ fontSize: 13 }}>
                      {formatIban(iban)}
                    </span>
                    {settings.allowedConferenceIbans.length > 1 ? (
                      <button
                        type="button"
                        className="icon-btn"
                        aria-label="Elimină IBAN"
                        onClick={() =>
                          void onUpdateSettings({
                            allowedConferenceIbans: settings.allowedConferenceIbans.filter(
                              (x) => x !== iban
                            )
                          })
                        }
                      >
                        <Trash2 size={14} color="var(--red)" />
                      </button>
                    ) : (
                      <span className="pill pill-green">Implicit</span>
                    )}
                  </div>
                ))}
              </div>
              <div className="row" style={{ gap: 8 }}>
                <input
                  type="text"
                  className="input mono"
                  placeholder="Adaugă alt IBAN oficial verificat…"
                  value={newAllowedIban}
                  onChange={(e) => setNewAllowedIban(e.target.value)}
                />
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={!isValidIban(newAllowedIban)}
                  onClick={() => {
                    const norm = normalizeIban(newAllowedIban);
                    if (settings.allowedConferenceIbans.includes(norm)) return;
                    void onUpdateSettings({
                      allowedConferenceIbans: [...settings.allowedConferenceIbans, norm]
                    });
                    setNewAllowedIban('');
                  }}
                >
                  Adaugă
                </button>
              </div>
            </div>
          </div>
        </section>

        {/* 4. WHATSAPP */}
        <section>
          <h2 className="section-heading">Trimitere dovadă pe WhatsApp</h2>
          <div className="card card-padded col" style={{ gap: 12 }}>
            <label
              className="card"
              style={{
                padding: '13px 15px',
                display: 'flex',
                gap: 10,
                cursor: 'pointer',
                borderColor:
                  settings.whatsappMode === 'wa_me_manual'
                    ? 'var(--accent)'
                    : 'var(--border-hairline)'
              }}
            >
              <input
                type="radio"
                name="settings-wa-mode"
                checked={settings.whatsappMode === 'wa_me_manual'}
                onChange={() => void onUpdateSettings({ whatsappMode: 'wa_me_manual' })}
                style={{ marginTop: 2 }}
              />
              <div>
                <div className="row" style={{ gap: 8 }}>
                  <span style={{ fontWeight: 600 }}>Mod Sigur (implicit)</span>
                  <span className="pill pill-green">0% risc blocare</span>
                </div>
                <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', marginTop: 2 }}>
                  Deschide WhatsApp cu mesajul pregătit și evidențiază dovada PDF exactă în folder.
                </div>
              </div>
            </label>

            <label
              className="card"
              style={{
                padding: '13px 15px',
                display: 'flex',
                gap: 10,
                cursor: 'pointer',
                borderColor:
                  settings.whatsappMode === 'web_cdp_auto'
                    ? 'var(--accent)'
                    : 'var(--border-hairline)'
              }}
            >
              <input
                type="radio"
                name="settings-wa-mode"
                checked={settings.whatsappMode === 'web_cdp_auto'}
                onChange={() => void onUpdateSettings({ whatsappMode: 'web_cdp_auto' })}
                style={{ marginTop: 2 }}
              />
              <div style={{ flex: 1 }}>
                <div className="row" style={{ gap: 8 }}>
                  <span style={{ fontWeight: 600 }}>Mod Automat prin WhatsApp Web (opțional)</span>
                  <span className="pill pill-amber">Neoficial · Cod QR</span>
                </div>
                <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', marginTop: 2 }}>
                  Trimite automat PDF-ul și mesajul într-un profil de browser separat. Deoarece
                  WhatsApp nu oferă o metodă oficială de automatizare pentru conturi personale,
                  există un risc mic de deconectare sau restricționare; poți reveni oricând la Modul
                  sigur.
                </div>

                {settings.whatsappMode === 'web_cdp_auto' ? (
                  <div className="col" style={{ marginTop: 10, gap: 10 }}>
                    <label className="row" style={{ cursor: 'pointer', gap: 8 }}>
                      <input
                        type="checkbox"
                        className="checkbox"
                        checked={settings.whatsappAutoSendTosAccepted}
                        onChange={(e) =>
                          void onUpdateSettings({
                            whatsappAutoSendTosAccepted: e.target.checked
                          })
                        }
                      />
                      <span style={{ fontSize: 12.5 }}>
                        Accept utilizarea modului automat pe propria răspundere.
                      </span>
                    </label>

                    <div className="row" style={{ gap: 10 }}>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={checkingWa}
                        onClick={async () => {
                          setCheckingWa(true);
                          try {
                            await onCheckWhatsApp();
                          } finally {
                            setCheckingWa(false);
                          }
                        }}
                      >
                        <MessageSquare size={13} />
                        {checkingWa ? 'Se verifică…' : 'Verifică conectarea WhatsApp Web'}
                      </button>
                      {whatsappStatus ? (
                        <span style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                          {whatsappStatus.messageRo}
                        </span>
                      ) : null}
                    </div>
                  </div>
                ) : null}
              </div>
            </label>
          </div>
        </section>

        {/* 5. SIGURANTA, ASPECT SI BACKUP */}
        <section>
          <h2 className="section-heading">Aspect, Siguranță și Backup</h2>
          <div className="card" style={{ overflow: 'hidden' }}>
            {/* Theme */}
            <div className="settings-row">
              <div className="settings-row-info">
                <div className="settings-row-title">Aspect aplicație</div>
                <div className="settings-row-desc">
                  Urmează automat tema macOS / Windows sau alege preferința ta.
                </div>
              </div>
              <div className="segmented">
                {(
                  [
                    ['system', 'Sistem'],
                    ['light', 'Luminos'],
                    ['dark', 'Întunecat']
                  ] as const
                ).map(([val, lbl]) => (
                  <button
                    key={val}
                    type="button"
                    className={`segmented-btn ${theme === val ? 'active' : ''}`}
                    onClick={() => onChangeTheme(val)}
                  >
                    {lbl}
                  </button>
                ))}
              </div>
            </div>

            {/* Encrypted Backup */}
            <div className="settings-row">
              <div className="settings-row-info">
                <div className="settings-row-title">Copie de siguranță criptată</div>
                <div className="settings-row-desc">
                  Mută ușor bisericile, casierii, șabloanele și istoricul pe alt calculator (fără
                  parole bancare).
                </div>
              </div>
              <div className="row" style={{ gap: 8 }}>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => onOpenBackupModal('export')}
                >
                  <Download size={13} /> Exportă
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => onOpenBackupModal('import')}
                >
                  <Upload size={13} /> Importă
                </button>
              </div>
            </div>

            {/* Compatibility updates */}
            <div className="settings-row">
              <div className="settings-row-info">
                <div className="settings-row-title">Actualizări semnate de compatibilitate</div>
                <div className="settings-row-desc">
                  Permite actualizarea rapidă a compatibilității cu portalul și BCR George fără
                  reinstalare (versiune curentă: {settings.manifestVersion}).
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={settings.remoteManifestEnabled}
                className="switch"
                onClick={() =>
                  void onUpdateSettings({
                    remoteManifestEnabled: !settings.remoteManifestEnabled
                  })
                }
              >
                <span className="switch-thumb" />
              </button>
            </div>

            {/* Browser check */}
            <div className="settings-row">
              <div className="settings-row-info">
                <div className="settings-row-title">Browser pentru portal și George</div>
                <div className="settings-row-desc">
                  {browserStatus?.found
                    ? `Detectat: ${
                        browserStatus.browser === 'msedge'
                          ? 'Microsoft Edge'
                          : browserStatus.browser === 'chrome'
                            ? 'Google Chrome'
                            : 'Browser personalizat'
                      } (profil izolat — nu afectează filele tale deschise)`
                    : 'Nu a fost găsit Google Chrome sau Microsoft Edge.'}
                </div>
              </div>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={checkingBrowser}
                onClick={async () => {
                  setCheckingBrowser(true);
                  try {
                    await onCheckBrowser();
                  } finally {
                    setCheckingBrowser(false);
                  }
                }}
              >
                <RefreshCw size={13} className={checkingBrowser ? 'spin' : undefined} />
                Verifică din nou
              </button>
            </div>

            {/* Diagnostics & Demo Mode */}
            <div className="settings-row">
              <div className="settings-row-info">
                <div className="settings-row-title">Raport diagnostic pentru asistență</div>
                <div className="settings-row-desc">
                  Elimină automat toate datele personale, IBAN-urile, numerele de telefon și
                  parolele înainte de copiere.
                </div>
              </div>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={async () => {
                  await onCopyDiagnostics();
                  setDiagCopied(true);
                  window.setTimeout(() => setDiagCopied(false), 2500);
                }}
              >
                {diagCopied ? <Check size={13} color="var(--green)" /> : <Copy size={13} />}
                {diagCopied ? 'Copiat' : 'Copiază raport'}
              </button>
            </div>

            {/* Demo Mode toggle */}
            <div className="settings-row">
              <div className="settings-row-info">
                <div className="settings-row-title">Mod demonstrativ</div>
                <div className="settings-row-desc">
                  Testează toate ecranele cu date fictive, fără a accesa portalul real sau contul
                  bancar.
                </div>
              </div>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => onToggleDemoMode(!isDemoMode)}
              >
                <Sparkles size={13} />
                {isDemoMode ? 'Ieși din modul demonstrativ' : 'Deschide modul demonstrativ'}
              </button>
            </div>
          </div>

          {/* Local PDF proof retention & smart cleanup card */}
          <div className="card card-padded col" style={{ gap: 12, marginTop: 12 }}>
            <div className="row-between" style={{ flexWrap: 'wrap', gap: 10 }}>
              <div className="row" style={{ gap: 8 }}>
                <HardDrive size={15} color="var(--accent)" />
                <span style={{ fontWeight: 600, fontSize: 13.5 }}>
                  Stocare locală dovezi PDF
                </span>
              </div>
              <div className="segmented" role="radiogroup" aria-label="Păstrare locală dovezi PDF">
                {(
                  [
                    [7, '7 zile'],
                    [30, '30 zile'],
                    [90, '90 zile'],
                    [0, 'Permanent']
                  ] as const
                ).map(([days, label]) => (
                  <button
                    key={days}
                    type="button"
                    className={`segmented-btn ${
                      settings.localProofRetentionDays === days ? 'active' : ''
                    }`}
                    onClick={async () => {
                      setCleanupFeedback(null);
                      await onUpdateSettings({ localProofRetentionDays: days });
                      await refreshProofStats();
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', lineHeight: 1.45 }}>
              Dovezile confirmate pe portalul e-utilitati se curăță automat local după perioada
              aleasă; orice dovadă veche se descarcă pe loc din portal când ai nevoie de ea.
            </div>

            <div className="row-between" style={{ flexWrap: 'wrap', gap: 10 }}>
              <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                {proofStats ? (
                  <>
                    <strong className="num" style={{ color: 'var(--text-primary)' }}>
                      {proofStats.fileCount} {proofStats.fileCount === 1 ? 'fișier' : 'fișiere'}
                    </strong>{' '}
                    ·{' '}
                    <span className="num">{formatBytesRo(proofStats.totalBytes)}</span> local
                    {proofStats.eligibleForCleanupCount > 0 ? (
                      <>
                        {' '}
                        ·{' '}
                        <span style={{ color: 'var(--amber)', fontWeight: 500 }}>
                          {proofStats.eligibleForCleanupCount} eligibile de curățat
                        </span>
                      </>
                    ) : null}
                  </>
                ) : (
                  <span>Statistici locale indisponibile momentan.</span>
                )}
              </div>
              <div className="row" style={{ gap: 8 }}>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={async () => {
                    if (isDemoMode || !window.api?.openLocalProofFolder) {
                      setCleanupFeedback(
                        'În modul demonstrativ folderul local de dovezi nu se deschide.'
                      );
                      return;
                    }
                    try {
                      await window.api.openLocalProofFolder();
                    } catch (err) {
                      setCleanupFeedback(
                        err instanceof Error
                          ? err.message
                          : 'Nu am putut deschide folderul local de dovezi.'
                      );
                    }
                  }}
                >
                  <FolderOpen size={13} />
                  Deschide folder
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={
                    cleaningProofs || !proofStats || proofStats.eligibleForCleanupCount === 0
                  }
                  onClick={() => void handleCleanupProofsNow()}
                >
                  <Trash2 size={13} />
                  {cleaningProofs ? 'Se curăță…' : 'Curăță acum'}
                </button>
              </div>
            </div>

            {cleanupFeedback ? (
              <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                {cleanupFeedback}
              </div>
            ) : null}
          </div>

          {/* Advanced collapsed browser path disclosure */}
          <details className="tech-disclosure" style={{ marginTop: 10 }}>
            <summary>
              <span>Opțiuni avansate browser (doar dacă detectarea automată eșuează)</span>
              <ChevronDown size={14} />
            </summary>
            <div className="tech-disclosure-body" style={{ paddingTop: 8 }}>
              <div className="row" style={{ gap: 8 }}>
                <input
                  type="text"
                  className="input mono"
                  placeholder="Cale executabil Chrome sau Edge (opțional)"
                  value={customBrowserPath}
                  onChange={(e) => setCustomBrowserPath(e.target.value)}
                />
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => void onUpdateSettings({ customBrowserPath })}
                >
                  Salvează calea
                </button>
              </div>
            </div>
          </details>
        </section>

        {/* Honest calm compliance footer note */}
        <p style={{ fontSize: 12, color: 'var(--text-tertiary)', margin: '0 4px', lineHeight: 1.5 }}>
          Notă de transparență: Toate plățile sunt inițiate exclusiv manual de tine și aprobate
          biometric pe telefon în BCR George ID. Aplicația rulează 100% local, fără costuri, fără
          inteligență artificială și fără servere externe.
        </p>
      </div>
    </div>
  );
};
