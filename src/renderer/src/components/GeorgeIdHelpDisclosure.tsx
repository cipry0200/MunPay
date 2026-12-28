import React, { useEffect, useState } from 'react';
import {
  ArrowLeft,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  Fingerprint,
  HelpCircle,
  Lock,
  Pause,
  Play,
  Search,
  ShieldCheck,
  User
} from 'lucide-react';

interface GeorgeIdHelpDisclosureProps {
  defaultOpen?: boolean;
}

interface GeorgeGuideStep {
  title: string;
  body: React.ReactNode;
  note?: string;
}

const GEORGE_GUIDE_STEPS: GeorgeGuideStep[] = [
  {
    title: 'Acasă → Profil',
    body: (
      <>
        Deschide aplicația <strong>George</strong> și apasă pe iconița <strong>Profil</strong>{' '}
        (colțul din dreapta sus).
      </>
    )
  },
  {
    title: 'Profil → Autentificare și Semnare',
    body: (
      <>
        Derulează la secțiunea <strong>Profil</strong> și apasă pe{' '}
        <strong>Autentificare și Semnare</strong>.
      </>
    ),
    note: 'Pe Android, ID-ul apare deja și pe cardul de sus din Profil.'
  },
  {
    title: 'Setări → ID utilizator și alias',
    body: (
      <>
        Apasă pe prima rubrică de sus, <strong>ID utilizator și alias</strong>.
      </>
    )
  },
  {
    title: 'Copiază ID-ul de utilizator',
    body: (
      <>
        Apasă butonul de copiere de lângă <strong>ID utilizator</strong> (sau folosește{' '}
        <strong>Aliasul tău</strong>, dacă ai configurat unul).
      </>
    )
  }
];

function getInitialReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

const GeorgeMiniPhoneScreen: React.FC<{ stepIndex: number }> = ({ stepIndex }) => {
  if (stepIndex === 0) {
    return (
      <div className="george-screen" aria-hidden="true">
        <div className="george-topbar">
          <div className="george-screen-title-lg">Acasă</div>
          <div className="george-topbar-icons">
            <span className="george-icon-ghost">
              <Search size={11} />
            </span>
            <span className="george-icon-avatar george-target-ring">
              <User size={11} />
            </span>
          </div>
        </div>
        <div className="george-quick-row">
          <div className="george-quick-card">
            <span className="george-skel-line" style={{ width: '68%' }} />
            <span className="george-skel-line muted" style={{ width: '48%' }} />
          </div>
          <div className="george-quick-card">
            <span className="george-skel-line" style={{ width: '60%' }} />
            <span className="george-skel-line muted" style={{ width: '42%' }} />
          </div>
        </div>
        <div className="george-section-label">Produsele tale</div>
        <div className="george-card-mock">
          <span className="george-skel-line" style={{ width: '44%' }} />
          <span className="george-skel-bar" style={{ width: '62%' }} />
          <span className="george-skel-pill" />
        </div>
        <div className="george-card-mock">
          <span className="george-skel-line" style={{ width: '54%' }} />
          <span className="george-skel-bar muted" style={{ width: '52%' }} />
        </div>
      </div>
    );
  }

  if (stepIndex === 1) {
    return (
      <div className="george-screen" aria-hidden="true">
        <div className="george-topbar">
          <span className="george-back-icon">
            <ArrowLeft size={12} />
          </span>
          <span className="george-link-muted">Deconectare</span>
        </div>
        <div className="george-screen-title">Profil</div>
        <div className="george-profile-card">
          <div style={{ minWidth: 0 }}>
            <div className="george-profile-name">Nume Prenume</div>
            <div className="george-profile-meta">ID utilizator: 12345678</div>
          </div>
          <span className="george-profile-avatar">
            <User size={12} />
          </span>
        </div>
        <div className="george-section-label">Extraopțiuni</div>
        <div className="george-list-group">
          <div className="george-list-row muted">
            <span className="george-skel-line" style={{ width: '58%' }} />
          </div>
        </div>
        <div className="george-section-label">Profil</div>
        <div className="george-list-group">
          <div className="george-list-row george-target-ring">
            <ShieldCheck size={11} className="george-row-icon" />
            <span className="george-row-text">Autentificare și Semnare</span>
          </div>
          <div className="george-list-row muted">
            <span className="george-skel-line" style={{ width: '66%' }} />
          </div>
        </div>
      </div>
    );
  }

  if (stepIndex === 2) {
    return (
      <div className="george-screen" aria-hidden="true">
        <div className="george-topbar">
          <span className="george-back-icon">
            <ArrowLeft size={12} />
          </span>
        </div>
        <div className="george-screen-title">Autentificare și Semnare</div>
        <div className="george-section-label">Operațiuni de autorizat</div>
        <div className="george-card-mock compact">
          <span className="george-skel-line muted" style={{ width: '74%' }} />
        </div>
        <div className="george-section-label">Setări</div>
        <div className="george-list-group">
          <div className="george-list-row george-target-ring">
            <User size={11} className="george-row-icon" />
            <span className="george-row-text">ID utilizator și alias</span>
          </div>
          <div className="george-list-row muted">
            <Lock size={10} className="george-row-icon-muted" />
            <span className="george-row-text-muted">Schimbă PIN</span>
          </div>
        </div>
        <div className="george-section-label">Biometrie</div>
        <div className="george-list-group">
          <div className="george-list-row muted" style={{ justifyContent: 'space-between' }}>
            <span className="george-row-inline">
              <Fingerprint size={10} className="george-row-icon-muted" />
              <span className="george-row-text-muted">Conectare cu biometrie</span>
            </span>
            <span className="george-mini-toggle" />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="george-screen" aria-hidden="true">
      <div className="george-topbar">
        <span className="george-back-icon">
          <ArrowLeft size={12} />
        </span>
      </div>
      <div className="george-screen-title">ID utilizator și alias</div>
      <div className="george-list-group" style={{ marginTop: 8 }}>
        <div className="george-id-row george-target-ring">
          <div className="george-id-left">
            <User size={11} className="george-row-icon" />
            <div>
              <div className="george-id-label">ID utilizator</div>
              <div className="george-id-value">12345678</div>
            </div>
          </div>
          <span className="george-copy-btn">
            <Copy size={10} />
            <span>Copiază</span>
          </span>
        </div>
        <div className="george-id-row muted">
          <div className="george-id-left">
            <User size={11} className="george-row-icon-muted" />
            <div>
              <div className="george-id-label muted">Aliasul tău</div>
              <div className="george-id-value muted">exemplu</div>
            </div>
          </div>
        </div>
      </div>
      <div className="george-hint-chip">Exemplu demonstrativ · date fictive</div>
    </div>
  );
};

export const GeorgeIdHelpDisclosure: React.FC<GeorgeIdHelpDisclosureProps> = ({
  defaultOpen = false
}) => {
  const [isOpen, setIsOpen] = useState(defaultOpen);
  const [activeStep, setActiveStep] = useState(0);
  const [autoPlay, setAutoPlay] = useState(true);
  const [prefersReducedMotion, setPrefersReducedMotion] = useState(getInitialReducedMotion);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onChange = (event: MediaQueryListEvent) => setPrefersReducedMotion(event.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  useEffect(() => {
    if (!isOpen || !autoPlay || prefersReducedMotion) {
      return;
    }
    const id = window.setInterval(() => {
      setActiveStep((prev) => (prev + 1) % GEORGE_GUIDE_STEPS.length);
    }, 3200);
    return () => window.clearInterval(id);
  }, [isOpen, autoPlay, prefersReducedMotion]);

  const selectStep = (idx: number) => {
    setActiveStep(idx);
    setAutoPlay(false);
  };

  const handlePrev = () => {
    setActiveStep((prev) => (prev - 1 + GEORGE_GUIDE_STEPS.length) % GEORGE_GUIDE_STEPS.length);
    setAutoPlay(false);
  };

  const handleNext = () => {
    setActiveStep((prev) => (prev + 1) % GEORGE_GUIDE_STEPS.length);
    setAutoPlay(false);
  };

  return (
    <details
      className="tech-disclosure george-guide-disclosure"
      open={defaultOpen}
      onToggle={(e) => setIsOpen(e.currentTarget.open)}
    >
      <summary>
        <span className="row" style={{ gap: 7, color: 'var(--text-primary)', fontWeight: 500 }}>
          <HelpCircle size={14} strokeWidth={1.75} color="var(--accent)" />
          <span>Unde găsesc ID-ul de utilizator George? (Android &amp; iOS)</span>
        </span>
        <ChevronDown size={14} strokeWidth={1.75} color="var(--text-secondary)" />
      </summary>
      <div className="tech-disclosure-body george-guide-body">
        <div className="george-guide-grid">
          <div className="george-guide-steps-col">
            <div className="george-guide-steps" role="list" aria-label="Pași pentru găsirea ID-ului George">
              {GEORGE_GUIDE_STEPS.map((step, idx) => {
                const isActive = idx === activeStep;
                return (
                  <button
                    key={step.title}
                    type="button"
                    role="listitem"
                    className={`george-step-btn${isActive ? ' active' : ''}`}
                    aria-current={isActive ? 'step' : undefined}
                    onClick={() => selectStep(idx)}
                  >
                    <span className="george-step-num num">{idx + 1}</span>
                    <span className="george-step-content">
                      <span className="george-step-title">{step.title}</span>
                      <span className="george-step-desc">{step.body}</span>
                      {step.note ? <span className="george-step-note">{step.note}</span> : null}
                    </span>
                  </button>
                );
              })}
            </div>
            <p className="george-guide-footnote">
              ID-ul de utilizator există la orice cont BCR; alias-ul este opțional — MunPay acceptă
              oricare dintre ele.
            </p>
          </div>

          <div className="george-guide-stage">
            <div className="george-phone">
              <div className="george-phone-notch" aria-hidden="true" />
              <GeorgeMiniPhoneScreen stepIndex={activeStep} />
            </div>

            <div className="george-phone-controls">
              <button
                type="button"
                className="george-ctrl-btn"
                onClick={handlePrev}
                aria-label="Pasul anterior"
                title="Pasul anterior"
              >
                <ChevronLeft size={13} />
              </button>

              <div className="george-ctrl-dots" aria-live="polite">
                <span className="george-ctrl-label num">
                  Pas {activeStep + 1}/{GEORGE_GUIDE_STEPS.length}
                </span>
                <span className="george-dot-row" aria-hidden="true">
                  {GEORGE_GUIDE_STEPS.map((_, idx) => (
                    <span
                      key={idx}
                      className={`george-dot${idx === activeStep ? ' active' : ''}`}
                    />
                  ))}
                </span>
              </div>

              <button
                type="button"
                className="george-ctrl-btn"
                onClick={handleNext}
                aria-label="Pasul următor"
                title="Pasul următor"
              >
                <ChevronRight size={13} />
              </button>

              <button
                type="button"
                className="george-ctrl-play"
                onClick={() => setAutoPlay((prev) => !prev)}
                aria-pressed={autoPlay && !prefersReducedMotion}
                disabled={prefersReducedMotion}
                title={autoPlay ? 'Pune pe pauză' : 'Rulează automat'}
              >
                {autoPlay && !prefersReducedMotion ? (
                  <>
                    <Pause size={10} />
                    <span>Pauză</span>
                  </>
                ) : (
                  <>
                    <Play size={10} />
                    <span>Auto</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      </div>
    </details>
  );
};
