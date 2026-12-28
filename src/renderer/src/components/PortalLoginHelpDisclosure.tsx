import React, { useEffect, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  HelpCircle,
  Lock,
  Pause,
  Play
} from 'lucide-react';

interface PortalLoginHelpDisclosureProps {
  defaultOpen?: boolean;
}

interface PortalGuideStep {
  title: string;
  body: React.ReactNode;
}

const PORTAL_GUIDE_STEPS: PortalGuideStep[] = [
  {
    title: 'Verificarea de securitate (bifa verde)',
    body: (
      <>
        După ce apeși <em>Conectează</em>, Chrome se deschide cu datele deja completate. Așteaptă
        sau bifează verificarea până apare bifa verde <strong>Success!</strong>.
      </>
    )
  },
  {
    title: 'Păstrează-mă conectat (deja bifat)',
    body: (
      <>
        Verifică să rămână bifată căsuța <strong>«Păstrează-mă conectat»</strong> (MunPay o bifează
        automat) — astfel nu va mai trebui să te loghezi data viitoare.
      </>
    )
  },
  {
    title: 'Apasă „Intră în cont”',
    body: (
      <>
        Apasă butonul <strong>«Intră în cont»</strong> — fereastra Chrome se închide automat, iar
        bisericile și facturile apar în MunPay.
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

export const PortalLoginHelpDisclosure: React.FC<PortalLoginHelpDisclosureProps> = ({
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
      setActiveStep((prev) => (prev + 1) % PORTAL_GUIDE_STEPS.length);
    }, 3200);
    return () => window.clearInterval(id);
  }, [isOpen, autoPlay, prefersReducedMotion]);

  const selectStep = (idx: number) => {
    setActiveStep(idx);
    setAutoPlay(false);
  };

  const handlePrev = () => {
    setActiveStep((prev) => (prev - 1 + PORTAL_GUIDE_STEPS.length) % PORTAL_GUIDE_STEPS.length);
    setAutoPlay(false);
  };

  const handleNext = () => {
    setActiveStep((prev) => (prev + 1) % PORTAL_GUIDE_STEPS.length);
    setAutoPlay(false);
  };

  const showArrow = activeStep === 1 || activeStep === 2;

  return (
    <details
      className="tech-disclosure george-guide-disclosure"
      open={defaultOpen}
      onToggle={(e) => setIsOpen(e.currentTarget.open)}
    >
      <summary>
        <span className="row" style={{ gap: 7, color: 'var(--text-primary)', fontWeight: 500 }}>
          <HelpCircle size={14} strokeWidth={1.75} color="var(--accent)" />
          <span>Cum decurge prima conectare la e-utilități? (3 pași simpli)</span>
        </span>
        <ChevronDown size={14} strokeWidth={1.75} color="var(--text-secondary)" />
      </summary>
      <div className="tech-disclosure-body george-guide-body">
        <div className="george-guide-grid portal-guide-grid">
          <div className="george-guide-steps-col">
            <div
              className="george-guide-steps"
              role="list"
              aria-label="Pași pentru prima conectare la portalul e-utilități"
            >
              {PORTAL_GUIDE_STEPS.map((step, idx) => {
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
                    </span>
                  </button>
                );
              })}
            </div>
            <p className="george-guide-footnote">
              Conectarea în Chrome se face o singură dată; ulterior, MunPay actualizează facturile
              automat în fundal.
            </p>
          </div>

          <div className="george-guide-stage">
            <div className="portal-mini-browser" aria-hidden="true">
              <div className="portal-browser-bar">
                <div className="portal-traffic-lights">
                  <span className="portal-dot red" />
                  <span className="portal-dot yellow" />
                  <span className="portal-dot green" />
                </div>
                <div className="portal-url-pill">
                  <Lock size={8} />
                  <span>muntenia.e-utilitati.ro</span>
                </div>
              </div>

              <div className="portal-mock-canvas">
                <div className="portal-mock-card">
                  <div className="portal-mock-brand">
                    <span className="portal-mock-logo">e.</span>
                    <span className="portal-mock-brand-name">e-utilitati</span>
                  </div>
                  <div className="portal-mock-title">Autentificare</div>

                  <div className="portal-mock-field">
                    <span className="portal-mock-label">E-mail</span>
                    <div className="portal-mock-input">exemplu@muntenia.ro</div>
                  </div>
                  <div className="portal-mock-field">
                    <span className="portal-mock-label">Parolă</span>
                    <div className="portal-mock-input">••••••••</div>
                  </div>

                  <div
                    className={`portal-mock-turnstile${activeStep === 0 ? ' portal-target-ring' : ''}`}
                  >
                    <span className="portal-turnstile-check">
                      <Check size={9} strokeWidth={3} />
                    </span>
                    <span className="portal-turnstile-text">Success!</span>
                    <span className="portal-turnstile-meta">CLOUDFLARE</span>
                  </div>

                  <div className="portal-action-cluster">
                    <div
                      className={`portal-mock-remember${activeStep === 1 ? ' portal-remember-ring' : ''}`}
                    >
                      <span className="portal-checkbox-box">
                        <Check size={8} strokeWidth={3} />
                      </span>
                      <span className="portal-remember-text">Păstrează-mă conectat</span>
                    </div>

                    <div
                      className={`portal-mock-submit${activeStep === 2 ? ' portal-target-ring-blue' : ''}`}
                    >
                      Intră în cont
                    </div>

                    {showArrow ? (
                      <svg
                        className="portal-arrow-svg"
                        viewBox="0 0 38 46"
                        fill="none"
                        xmlns="http://www.w3.org/2000/svg"
                      >
                        <defs>
                          <marker
                            id="portal-arrow-head"
                            markerWidth="6"
                            markerHeight="6"
                            refX="5"
                            refY="3"
                            orient="auto"
                          >
                            <path d="M0 0.5 L5.5 3 L0 5.5 Z" fill="#0a84ff" />
                          </marker>
                        </defs>
                        <path
                          d="M6 7 C 31 7, 34 26, 20 38"
                          stroke="#0a84ff"
                          strokeWidth="2.4"
                          strokeLinecap="round"
                          markerEnd="url(#portal-arrow-head)"
                        />
                      </svg>
                    ) : null}
                  </div>
                </div>

                <div className="portal-hint-chip">Exemplu demonstrativ · date fictive</div>
              </div>
            </div>

            <div className="george-phone-controls portal-controls">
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
                  Pas {activeStep + 1}/{PORTAL_GUIDE_STEPS.length}
                </span>
                <span className="george-dot-row" aria-hidden="true">
                  {PORTAL_GUIDE_STEPS.map((_, idx) => (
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
