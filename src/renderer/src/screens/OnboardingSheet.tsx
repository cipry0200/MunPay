import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Building2,
  CheckCircle2,
  Home,
  Info,
  Lock,
  MessageSquare,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Users
} from 'lucide-react';
import munpayIcon from '../assets/munpay-icon.png';
import { GeorgeIdHelpDisclosure } from '../components/GeorgeIdHelpDisclosure';
import { PortalLoginHelpDisclosure } from '../components/PortalLoginHelpDisclosure';
import { formatRoPhone, isValidRoPhone } from '@shared/phone';
import type {
  AppSettings,
  ChurchLocation,
  FormalityRegister,
  LocationRule,
  SyncProgressEvent,
  WhatsAppMode
} from '@shared/types';
import { getLocationRuleMeta, splitFriendlyError } from '@renderer/src/utils/formatters';

interface OnboardingSheetProps {
  locations: ChurchLocation[];
  settings: AppSettings;
  syncProgress: SyncProgressEvent | null;
  onSavePortalAndSync: (input: {
    label: string;
    email: string;
    password: string;
  }) => Promise<void>;
  onUpdateLocation: (input: {
    portalAccountId: string;
    consumptionId: string;
    rule: LocationRule;
    cashierName: string;
    cashierPhone: string;
    formality: FormalityRegister;
    sendReimbursementTemplate: boolean;
  }) => Promise<void>;
  onSaveBankAndWhatsApp: (input: {
    georgeUserId: string;
    whatsappMode: WhatsAppMode;
    whatsappTosAccepted: boolean;
  }) => Promise<void>;
  onComplete: () => Promise<void>;
  onEnterDemoMode: () => void;
  initialStep?: 1 | 2 | 3 | 4;
}

export const OnboardingSheet: React.FC<OnboardingSheetProps> = ({
  locations,
  settings,
  syncProgress,
  onSavePortalAndSync,
  onUpdateLocation,
  onSaveBankAndWhatsApp,
  onComplete,
  onEnterDemoMode,
  initialStep = 1
}) => {
  const [step, setStep] = useState<1 | 2 | 3 | 4>(initialStep);
  const sheetBodyRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (sheetBodyRef.current) {
      sheetBodyRef.current.scrollTop = 0;
    }
  }, [step]);

  // Step 1: Portal
  const [label, setLabel] = useState('Districtul meu');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [portalBusy, setPortalBusy] = useState(false);
  const [portalConnected, setPortalConnected] = useState(locations.length > 0);
  const [stepError, setStepError] = useState<string | null>(null);

  // Step 2: Inline location edits
  const [locDrafts, setLocDrafts] = useState<
    Record<
      string,
      {
        cashierName: string;
        cashierPhone: string;
        formality: FormalityRegister;
        rule: LocationRule;
      }
    >
  >({});
  const [savingLocs, setSavingLocs] = useState(false);

  // Step 3: Bank & WhatsApp (no manual IBAN input during onboarding)
  const [georgeUserId, setGeorgeUserId] = useState('');
  const [waMode, setWaMode] = useState<WhatsAppMode>(settings.whatsappMode);
  const [waTosAccepted, setWaTosAccepted] = useState(settings.whatsappAutoSendTosAccepted);
  const [savingStep3, setSavingStep3] = useState(false);
  const [completing, setCompleting] = useState(false);

  function getLocDraft(loc: ChurchLocation) {
    const key = `${loc.portalAccountId}:${loc.consumptionId}`;
    return (
      locDrafts[key] ?? {
        cashierName: loc.cashierName,
        cashierPhone: loc.cashierPhoneE164 ? formatRoPhone(loc.cashierPhoneE164) : '',
        formality: loc.formality,
        rule: loc.rule
      }
    );
  }

  function patchLocDraft(
    loc: ChurchLocation,
    patch: Partial<{
      cashierName: string;
      cashierPhone: string;
      formality: FormalityRegister;
      rule: LocationRule;
    }>
  ) {
    const key = `${loc.portalAccountId}:${loc.consumptionId}`;
    const current = getLocDraft(loc);
    setLocDrafts((prev) => ({
      ...prev,
      [key]: { ...current, ...patch }
    }));
  }

  async function handleConnectPortal(e: React.FormEvent) {
    e.preventDefault();
    if (!email.trim() || !password) return;
    setPortalBusy(true);
    setStepError(null);
    try {
      await onSavePortalAndSync({
        label: label.trim() || 'Districtul meu',
        email: email.trim(),
        password
      });
      setPortalConnected(true);
      setStep(2);
    } catch (err) {
      setStepError(
        splitFriendlyError(
          err,
          'Nu am reușit conectarea la muntenia.e-utilitati.ro. Verifică emailul și parola.'
        ).messageRo
      );
    } finally {
      setPortalBusy(false);
    }
  }

  async function handleSaveLocationsAndNext() {
    setSavingLocs(true);
    setStepError(null);
    try {
      for (const loc of locations) {
        const draft = getLocDraft(loc);
        if (draft.cashierPhone.trim() && !isValidRoPhone(draft.cashierPhone)) {
          setStepError(
            `Numărul de telefon pentru „${loc.name}” nu are un format românesc valid (ex: 0740 123 456).`
          );
          setSavingLocs(false);
          return;
        }
        await onUpdateLocation({
          portalAccountId: loc.portalAccountId,
          consumptionId: loc.consumptionId,
          rule: draft.rule,
          cashierName: draft.cashierName.trim(),
          cashierPhone: draft.cashierPhone.trim(),
          formality: draft.formality,
          sendReimbursementTemplate: loc.sendReimbursementTemplate
        });
      }
      setStep(3);
    } catch (err) {
      setStepError(splitFriendlyError(err, 'Nu am putut salva datele bisericilor.').messageRo);
    } finally {
      setSavingLocs(false);
    }
  }

  async function handleSaveStep3AndNext() {
    if (waMode === 'web_cdp_auto' && !waTosAccepted) {
      setStepError('Bifează confirmarea pentru modul automat WhatsApp sau păstrează Modul sigur.');
      return;
    }
    setSavingStep3(true);
    setStepError(null);
    try {
      await onSaveBankAndWhatsApp({
        georgeUserId: georgeUserId.trim(),
        whatsappMode: waMode,
        whatsappTosAccepted: waTosAccepted
      });
      setStep(4);
    } catch (err) {
      setStepError(
        splitFriendlyError(err, 'Nu am putut salva setările BCR George și WhatsApp.').messageRo
      );
    } finally {
      setSavingStep3(false);
    }
  }

  return (
    <div className="sheet-backdrop" role="dialog" aria-modal="true" aria-label="Configurare inițială">
      <div className="sheet sheet-lg">
        {/* Header with step indicator */}
        <div className="sheet-header sheet-header-plain">
          <div className="row" style={{ gap: 12 }}>
            <div className="sidebar-brand-mark">
              <img src={munpayIcon} alt="" className="sidebar-brand-icon" />
            </div>
            <div>
              <h1 className="sheet-title">Bun venit în MunPay</h1>
              <p className="sheet-subtitle">
                Utilități Conferința Muntenia · Pasul {step} din 4
              </p>
            </div>
          </div>

          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={onEnterDemoMode}
            title="Vezi toate ecranele cu date demonstrative, fără cont real"
          >
            <Sparkles size={14} color="var(--accent)" />
            Explorează cu date demonstrative
          </button>
        </div>

        {/* Calm progress strip */}
        <div className="sheet-progress-strip">
          {[1, 2, 3, 4].map((s) => (
            <div
              key={s}
              style={{
                height: 3.5,
                borderRadius: 99,
                background: s <= step ? 'var(--accent)' : 'var(--border-hairline)',
                transition: 'background 200ms var(--ease-apple)'
              }}
            />
          ))}
        </div>

        <div ref={sheetBodyRef} className="sheet-body">
          {/* STEP 1: Portal Muntenia */}
          {step === 1 ? (
            <form id="onboard-step-1" onSubmit={handleConnectPortal} className="col" style={{ gap: 16 }}>
              <div>
                <h2 style={{ margin: 0, fontSize: 19, fontWeight: 600 }}>
                  1. Conectare la muntenia.e-utilitati.ro
                </h2>
                <p style={{ margin: '4px 0 0', fontSize: 13.5, color: 'var(--text-secondary)' }}>
                  Descoperim automat bisericile și facturile neachitate din districtul tău.
                </p>
              </div>

              <div className="callout callout-blue">
                <Lock size={17} color="var(--accent)" style={{ marginTop: 2, flexShrink: 0 }} />
                <div className="callout-body">
                  <div className="callout-title">100% local pe calculatorul tău</div>
                  <div className="callout-text">
                    Parola este criptată direct de sistemul de operare și nu pleacă niciodată către
                    niciun server extern.
                  </div>
                </div>
              </div>

              <div className="card card-padded col" style={{ gap: 13 }}>
                <div className="field">
                  <label className="field-label">Denumire cont (pentru tine)</label>
                  <input
                    type="text"
                    className="input"
                    value={label}
                    onChange={(e) => setLabel(e.target.value)}
                    placeholder="Ex: Districtul Centru"
                  />
                </div>
                <div className="grid-2">
                  <div className="field">
                    <label className="field-label">Email portal e-utilitati</label>
                    <input
                      type="email"
                      className="input"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      placeholder="nume@exemplu.ro"
                      required
                    />
                  </div>
                  <div className="field">
                    <label className="field-label">Parolă portal e-utilitati</label>
                    <input
                      type="password"
                      className="input"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="••••••••"
                      disabled={portalBusy}
                      required
                    />
                  </div>
                </div>
              </div>

              <PortalLoginHelpDisclosure defaultOpen={!portalConnected} />

              {portalBusy ? (
                <div className="callout callout-blue" role="status" aria-live="polite">
                  <RefreshCw
                    size={17}
                    color="var(--accent)"
                    className="spin"
                    style={{ marginTop: 2, flexShrink: 0 }}
                  />
                  <div className="callout-body">
                    <div className="callout-title">
                      {syncProgress?.messageRo ||
                        'Se conectează la muntenia.e-utilitati.ro și se citesc bisericile…'}
                      {syncProgress?.total && syncProgress.total > 0 && syncProgress.current ? (
                        <span className="num" style={{ marginLeft: 6, fontWeight: 500 }}>
                          ({syncProgress.current}/{syncProgress.total})
                        </span>
                      ) : null}
                    </div>
                    <div className="callout-text">
                      S-a deschis fereastra Chrome cu datele precompletate: 1) confirmă verificarea
                      de securitate, 2) lasă bifat «Păstrează-mă conectat» (deja bifat), 3) apasă
                      «Intră în cont». Apoi MunPay păstrează sesiunea activă automat în fundal.
                    </div>
                  </div>
                </div>
              ) : null}

              {/* Prominent demo invite card */}
              <div className="card" style={{ padding: '14px 18px', background: 'var(--bg-subtle)' }}>
                <div className="row-between" style={{ gap: 12, flexWrap: 'wrap' }}>
                  <div className="row" style={{ gap: 10 }}>
                    <Sparkles size={18} color="var(--accent)" />
                    <div>
                      <div style={{ fontWeight: 600, fontSize: 13.5 }}>
                        Vrei să testezi aplicația înainte să introduci date reale?
                      </div>
                      <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                        Poți parcurge toate ecranele, verificarea plății și istoricul cu date
                        fictive.
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={onEnterDemoMode}
                  >
                    Explorează interfața cu date demonstrative
                  </button>
                </div>
              </div>
            </form>
          ) : null}

          {/* STEP 2: Churches & Cashiers */}
          {step === 2 ? (
            <div className="col" style={{ gap: 14 }}>
              <div className="onboard-step-header">
                <div>
                  <h2 style={{ margin: 0, fontSize: 19, fontWeight: 600 }}>
                    2. Biserici și Casieri
                  </h2>
                  <p style={{ margin: '4px 0 0', fontSize: 13.5, color: 'var(--text-secondary)' }}>
                    Asociază fiecărei biserici numele casierului și numărul WhatsApp. Poți modifica
                    oricând aceste date din Setări.
                  </p>
                </div>
                {locations.length > 0 ? (
                  <span className="onboard-count-pill num">
                    {locations.length} {locations.length === 1 ? 'locație' : 'locații'}
                  </span>
                ) : null}
              </div>

              {locations.length === 0 ? (
                <div className="card empty-state">
                  <div className="empty-icon">
                    <Users size={22} />
                  </div>
                  <h3 className="empty-title">Nicio biserică sincronizată încă</h3>
                  <p className="empty-desc">
                    Poți continua configurarea și vei putea completa casierii imediat după prima
                    actualizare a facturilor din portal.
                  </p>
                </div>
              ) : (
                <div className="onboard-loc-list">
                  {locations.map((loc) => {
                    const draft = getLocDraft(loc);
                    const ruleMeta = getLocationRuleMeta(draft.rule);
                    const isPersonal = draft.rule === 'PERSONAL_NO_CASHIER';
                    const isSpecialNonPersonal = !isPersonal && draft.rule !== 'BANK_TRANSFER';
                    return (
                      <div
                        key={`${loc.portalAccountId}:${loc.consumptionId}`}
                        className="onboard-loc-card"
                      >
                        <div className="onboard-loc-header">
                          <div className="onboard-loc-identity">
                            <div
                              className={`onboard-loc-icon ${isPersonal ? 'personal' : ''}`}
                              aria-hidden="true"
                            >
                              {isPersonal ? (
                                <Home size={16} strokeWidth={1.8} />
                              ) : (
                                <Building2 size={16} strokeWidth={1.8} />
                              )}
                            </div>
                            <div style={{ minWidth: 0 }}>
                              <div className="onboard-loc-title">{loc.name}</div>
                              <div className="onboard-loc-subtitle">
                                {draft.rule === 'BANK_TRANSFER'
                                  ? 'Plată bancară și mesaj casier'
                                  : ruleMeta.shortLabel}
                              </div>
                            </div>
                          </div>

                          <select
                            className="select onboard-loc-select"
                            aria-label={`Regulă de plată pentru ${loc.name}`}
                            value={draft.rule}
                            onChange={(e) =>
                              patchLocDraft(loc, { rule: e.target.value as LocationRule })
                            }
                          >
                            <option value="BANK_TRANSFER">Transfer bancar normal</option>
                            <option value="SKIP_EXTERNAL_FUND">Fond separat (fără transfer)</option>
                            <option value="TRACK_ADVANCE">Evidență avans</option>
                            <option value="PERSONAL_NO_CASHIER">Personal (fără casier)</option>
                          </select>
                        </div>

                        {isPersonal ? (
                          <div className="onboard-loc-note">
                            <Info
                              size={15}
                              color="var(--text-tertiary)"
                              style={{ marginTop: 2, flexShrink: 0 }}
                            />
                            <span>{ruleMeta.description}</span>
                          </div>
                        ) : (
                          <div className="onboard-loc-body">
                            {isSpecialNonPersonal ? (
                              <div className="onboard-loc-note-inline">
                                <Info
                                  size={14}
                                  color="var(--text-tertiary)"
                                  style={{ marginTop: 2, flexShrink: 0 }}
                                />
                                <span>{ruleMeta.description}</span>
                              </div>
                            ) : null}

                            <div className="onboard-loc-grid">
                              <div className="field">
                                <label className="field-label">Nume casier</label>
                                <input
                                  type="text"
                                  className="input"
                                  value={draft.cashierName}
                                  onChange={(e) =>
                                    patchLocDraft(loc, { cashierName: e.target.value })
                                  }
                                  placeholder="Ex: Fr. Mihai"
                                />
                              </div>
                              <div className="field">
                                <label className="field-label">Telefon WhatsApp</label>
                                <input
                                  type="tel"
                                  className="input num"
                                  value={draft.cashierPhone}
                                  onChange={(e) =>
                                    patchLocDraft(loc, { cashierPhone: e.target.value })
                                  }
                                  placeholder="0740 123 456"
                                />
                              </div>
                            </div>

                            <div className="onboard-loc-addressing">
                              <span className="onboard-loc-addressing-label">
                                Adresare în mesaj
                              </span>
                              <div className="segmented" role="group" aria-label={`Adresare pentru ${loc.name}`}>
                                <button
                                  type="button"
                                  className={`segmented-btn ${draft.formality === 'tu' ? 'active' : ''}`}
                                  onClick={() => patchLocDraft(loc, { formality: 'tu' })}
                                >
                                  Per-tu (Salut!)
                                </button>
                                <button
                                  type="button"
                                  className={`segmented-btn ${
                                    draft.formality === 'dumneavoastra' ? 'active' : ''
                                  }`}
                                  onClick={() => patchLocDraft(loc, { formality: 'dumneavoastra' })}
                                >
                                  Politețe (Bună ziua!)
                                </button>
                              </div>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          ) : null}

          {/* STEP 3: BCR George & WhatsApp */}
          {step === 3 ? (
            <div className="col" style={{ gap: 16 }}>
              <div>
                <h2 style={{ margin: 0, fontSize: 19, fontWeight: 600 }}>
                  3. BCR George și WhatsApp
                </h2>
                <p style={{ margin: '4px 0 0', fontSize: 13.5, color: 'var(--text-secondary)' }}>
                  Configurează codul tău George și modul preferat de trimitere către casieri.
                </p>
              </div>

              <div className="card card-padded col" style={{ gap: 14 }}>
                <div className="row" style={{ gap: 8 }}>
                  <Building2 size={17} color="var(--accent)" />
                  <span style={{ fontWeight: 600, fontSize: 14.5 }}>BCR George Web</span>
                </div>

                <div className="field">
                  <label className="field-label">ID utilizator George (sau Alias)</label>
                  <input
                    type="text"
                    className="input mono"
                    value={georgeUserId}
                    onChange={(e) =>
                      setGeorgeUserId(e.target.value.replace(/[\s\u00A0\u200B-\u200D\uFEFF]+/g, ''))
                    }
                    placeholder={
                      settings.hasStoredGeorgeUserId
                        ? 'Deja salvat local (lasă gol pentru a păstra)'
                        : 'Introdu ID-ul de utilizator George sau Alias-ul'
                    }
                  />
                  <span className="field-hint">
                    Nu stocăm niciodată parole bancare — aprobi mereu autentificarea și fiecare
                    plată cu amprenta / Face ID direct pe telefon în George ID.
                  </span>
                </div>

                <GeorgeIdHelpDisclosure defaultOpen={!settings.hasStoredGeorgeUserId} />

                <div className="callout callout-amber" style={{ padding: '11px 14px' }}>
                  <AlertTriangle
                    size={16}
                    color="var(--amber)"
                    style={{ marginTop: 2, flexShrink: 0 }}
                  />
                  <div className="callout-text" style={{ color: 'var(--text-primary)' }}>
                    <strong>Atenție la introducerea codului George:</strong> verifică atent fiecare
                    cifră/caracter (eliminăm automat eventualele spații). Dacă codul este greșit,
                    BCR nu afișează eroare — pur și simplu nu va veni notificarea în George ID și
                    nu te vei putea loga.
                  </div>
                </div>

                <div className="callout callout-blue" style={{ padding: '11px 14px' }}>
                  <ShieldCheck
                    size={16}
                    color="var(--accent)"
                    style={{ marginTop: 2, flexShrink: 0 }}
                  />
                  <div className="callout-text" style={{ color: 'var(--text-primary)' }}>
                    IBAN-ul Conferinței Muntenia se preia automat de pe platforma e-utilități, iar
                    contul tău BCR în RON va fi citit automat din George la prima plată (îl poți
                    schimba oricând din Setări).
                  </div>
                </div>
              </div>

              <div className="card card-padded col" style={{ gap: 12 }}>
                <div className="row" style={{ gap: 8 }}>
                  <MessageSquare size={17} color="var(--green)" />
                  <span style={{ fontWeight: 600, fontSize: 14.5 }}>
                    Mod trimitere dovadă pe WhatsApp
                  </span>
                </div>

                <label
                  className="card"
                  style={{
                    padding: '12px 14px',
                    display: 'flex',
                    gap: 10,
                    cursor: 'pointer',
                    borderColor:
                      waMode === 'wa_me_manual' ? 'var(--accent)' : 'var(--border-hairline)'
                  }}
                >
                  <input
                    type="radio"
                    name="onboard-wa"
                    checked={waMode === 'wa_me_manual'}
                    onChange={() => setWaMode('wa_me_manual')}
                    style={{ marginTop: 2 }}
                  />
                  <div>
                    <div className="row" style={{ gap: 8 }}>
                      <span style={{ fontWeight: 600 }}>Mod Sigur (recomandat)</span>
                      <span className="pill pill-green">0% risc blocare cont</span>
                    </div>
                    <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', marginTop: 2 }}>
                      Deschide conversația casierului cu mesajul completat și evidențiază fișierul
                      PDF în folder — tragi fișierul și apeși Trimite.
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
                      waMode === 'web_cdp_auto' ? 'var(--accent)' : 'var(--border-hairline)'
                  }}
                >
                  <input
                    type="radio"
                    name="onboard-wa"
                    checked={waMode === 'web_cdp_auto'}
                    onChange={() => setWaMode('web_cdp_auto')}
                    style={{ marginTop: 2 }}
                  />
                  <div style={{ flex: 1 }}>
                    <div className="row" style={{ gap: 8 }}>
                      <span style={{ fontWeight: 600 }}>Mod Automat prin WhatsApp Web (opțional)</span>
                      <span className="pill pill-amber">Scanare cod QR</span>
                    </div>
                    <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', marginTop: 2 }}>
                      Trimite automat PDF-ul și mesajul prin WhatsApp Web într-un profil separat.
                      Notă: automatizarea WhatsApp Web este neoficială și necesită rescanarea
                      ocazională a codului QR.
                    </div>
                    {waMode === 'web_cdp_auto' ? (
                      <label className="row" style={{ marginTop: 9, cursor: 'pointer', gap: 8 }}>
                        <input
                          type="checkbox"
                          className="checkbox"
                          checked={waTosAccepted}
                          onChange={(e) => setWaTosAccepted(e.target.checked)}
                        />
                        <span style={{ fontSize: 12.5 }}>
                          Înțeleg că modul automat este neoficial și pot reveni oricând la Modul
                          sigur.
                        </span>
                      </label>
                    ) : null}
                  </div>
                </label>
              </div>
            </div>
          ) : null}

          {/* STEP 4: Ready */}
          {step === 4 ? (
            <div className="empty-state" style={{ padding: '26px 16px' }}>
              <div
                style={{
                  width: 58,
                  height: 58,
                  borderRadius: 16,
                  background: 'var(--green-soft)',
                  color: 'var(--green)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center'
                }}
              >
                <CheckCircle2 size={30} strokeWidth={1.75} />
              </div>
              <h2 style={{ margin: '6px 0 0', fontSize: 22, fontWeight: 700 }}>
                Totul este pregătit!
              </h2>
              <p className="empty-desc">
                Poți verifica oricând facturile din district, achita asistat cu aprobare George ID și
                păstra toate dovezile organizate automat pe ani și biserici.
              </p>

              <div className="card card-padded" style={{ width: '100%', maxWidth: 460, marginTop: 10, textAlign: 'left' }}>
                <div className="col" style={{ gap: 8, fontSize: 13 }}>
                  <div className="row-between">
                    <span style={{ color: 'var(--text-secondary)' }}>Portal configurat</span>
                    <strong>muntenia.e-utilitati.ro</strong>
                  </div>
                  <div className="row-between">
                    <span style={{ color: 'var(--text-secondary)' }}>Biserici / locații</span>
                    <strong className="num">{locations.length}</strong>
                  </div>
                  <div className="row-between">
                    <span style={{ color: 'var(--text-secondary)' }}>WhatsApp</span>
                    <strong>{waMode === 'wa_me_manual' ? 'Mod Sigur' : 'Mod Automat (QR)'}</strong>
                  </div>
                </div>
              </div>
            </div>
          ) : null}

          {stepError ? (
            <div className="callout callout-red">
              <div className="callout-text" style={{ color: 'var(--red)' }}>
                {stepError}
              </div>
            </div>
          ) : null}
        </div>

        {/* Footer */}
        <div className="sheet-footer">
          <div>
            {step > 1 ? (
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => {
                  setStepError(null);
                  setStep((s) => (s > 1 ? ((s - 1) as 1 | 2 | 3 | 4) : 1));
                }}
              >
                <ArrowLeft size={14} />
                Înapoi
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => {
                  setStepError(null);
                  setStep(2);
                }}
              >
                Configurez mai târziu
              </button>
            )}
          </div>

          <div className="row" style={{ gap: 8 }}>
            {step === 1 ? (
              <>
                {portalConnected ? (
                  <button
                    type="button"
                    className="btn btn-secondary"
                    title="Contul de portal este deja conectat — poți merge direct la lista bisericilor fără reconectare"
                    onClick={() => setStep(2)}
                  >
                    Continuă la biserici
                  </button>
                ) : null}
                <button
                  type="submit"
                  form="onboard-step-1"
                  className="btn btn-primary"
                  disabled={portalBusy || !email.trim() || !password}
                >
                  {portalBusy ? (
                    <>
                      <RefreshCw size={14} className="spin" />
                      Se conectează și sincronizează…
                    </>
                  ) : (
                    <>
                      Conectează și continuă
                      <ArrowRight size={14} />
                    </>
                  )}
                </button>
              </>
            ) : null}

            {step === 2 ? (
              <button
                type="button"
                className="btn btn-primary"
                disabled={savingLocs}
                onClick={handleSaveLocationsAndNext}
              >
                {savingLocs ? 'Se salvează…' : 'Continuă'}
                <ArrowRight size={14} />
              </button>
            ) : null}

            {step === 3 ? (
              <button
                type="button"
                className="btn btn-primary"
                disabled={savingStep3}
                onClick={handleSaveStep3AndNext}
              >
                {savingStep3 ? 'Se salvează…' : 'Continuă'}
                <ArrowRight size={14} />
              </button>
            ) : null}

            {step === 4 ? (
              <button
                type="button"
                className="btn btn-primary btn-lg"
                disabled={completing}
                onClick={async () => {
                  setCompleting(true);
                  try {
                    await onComplete();
                  } finally {
                    setCompleting(false);
                  }
                }}
              >
                {completing ? 'Se deschide…' : 'Deschide lista de facturi'}
              </button>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
};
