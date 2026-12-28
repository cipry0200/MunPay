import React from 'react';
import {
  Building2,
  CheckCircle2,
  Clock,
  FileText,
  History,
  Home,
  Plus,
  Settings,
  Sparkles
} from 'lucide-react';
import munpayIcon from '../assets/munpay-icon.png';
import type {
  BatchRunProgress,
  BrowserDiscoveryResult,
  PortalAccount,
  WhatsAppMode
} from '@shared/types';

export type NavTab = 'facturi' | 'istoric' | 'setari';

interface SidebarProps {
  activeTab: NavTab;
  onSelectTab: (tab: NavTab) => void;
  payableCount: number;
  attentionCount: number;
  placeholderAccountsCount?: number;
  portalAccounts?: PortalAccount[];
  activePortalAccountId?: string | null;
  onSelectPortalAccount?: (accountId: string) => void;
  onAddPortalAccount?: () => void;
  attentionCountByAccountId?: Record<string, number>;
  activeBatch: BatchRunProgress | null;
  onOpenActiveBatch: () => void;
  browserStatus: BrowserDiscoveryResult | null;
  whatsappMode: WhatsAppMode;
  isDemoMode: boolean;
}

export const Sidebar: React.FC<SidebarProps> = ({
  activeTab,
  onSelectTab,
  payableCount,
  attentionCount,
  placeholderAccountsCount = 0,
  portalAccounts = [],
  activePortalAccountId = null,
  onSelectPortalAccount,
  onAddPortalAccount,
  attentionCountByAccountId = {},
  activeBatch,
  onOpenActiveBatch,
  browserStatus,
  whatsappMode,
  isDemoMode
}) => {
  const activeAccount =
    portalAccounts.find((a) => a.id === activePortalAccountId) ?? portalAccounts[0] ?? null;
  const churchAccounts = portalAccounts.filter((a) => a.kind === 'biserici');
  const personalAccounts = portalAccounts.filter((a) => a.kind === 'personal');
  const browserReady = browserStatus?.found ?? false;
  const isBatchRunning =
    activeBatch !== null &&
    (activeBatch.phase === 'preflight' ||
      activeBatch.phase === 'bank_phase_a' ||
      activeBatch.phase === 'post_phase_b');

  return (
    <aside className="sidebar">
      <div className="sidebar-drag-cap titlebar-drag" />

      <div className="sidebar-brand">
        <div className="sidebar-brand-mark" aria-hidden="true">
          <img src={munpayIcon} alt="" className="sidebar-brand-icon" />
        </div>
        <div style={{ minWidth: 0 }}>
          <div className="sidebar-brand-title">MunPay</div>
          <div className="sidebar-brand-sub">
            {activeAccount?.kind === 'personal'
              ? 'Utilități personale'
              : 'Plată utilități biserici'}
          </div>
          <div className="sidebar-brand-caption">
            {isDemoMode ? 'Mod demonstrativ' : 'Conferința Muntenia'}
          </div>
        </div>
      </div>

      {portalAccounts.length > 0 ? (
        <div className="sidebar-account-switcher no-drag" aria-label="Cont activ">
          {portalAccounts.length === 1 && activeAccount ? (
            <div className="sidebar-account-single-wrap">
              <div className="sidebar-account-single">
                <div
                  className={`sidebar-account-icon ${
                    activeAccount.kind === 'personal' ? 'personal' : ''
                  }`}
                  aria-hidden="true"
                >
                  {activeAccount.kind === 'personal' ? (
                    <Home size={13} strokeWidth={1.85} />
                  ) : (
                    <Building2 size={13} strokeWidth={1.85} />
                  )}
                </div>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div className="sidebar-account-label">{activeAccount.label}</div>
                  <div className="sidebar-account-kind">
                    {activeAccount.kind === 'personal' ? 'Personal' : 'Biserici / District'}
                  </div>
                </div>
              </div>
              {onAddPortalAccount ? (
                <button
                  type="button"
                  className="sidebar-account-add-row"
                  onClick={onAddPortalAccount}
                  title={
                    activeAccount.kind === 'personal'
                      ? 'Adaugă și contul bisericilor (district)'
                      : 'Adaugă și contul personal (Casă Parohială)'
                  }
                >
                  <Plus size={13} strokeWidth={2} />
                  <span>
                    {activeAccount.kind === 'personal'
                      ? 'Adaugă cont biserici'
                      : 'Adaugă cont personal'}
                  </span>
                </button>
              ) : null}
            </div>
          ) : portalAccounts.length === 2 ? (
            <div className="sidebar-account-seg" role="tablist" aria-label="Comută contul activ">
              {portalAccounts.map((acc) => {
                const isActive = acc.id === (activeAccount?.id ?? null);
                const otherAttention = !isActive && (attentionCountByAccountId[acc.id] ?? 0) > 0;
                const shortLabel =
                  acc.kind === 'personal' ? 'Personal' : 'Biserici';
                return (
                  <button
                    key={acc.id}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    className={`sidebar-account-seg-btn ${isActive ? 'active' : ''}`}
                    title={acc.label}
                    onClick={() => onSelectPortalAccount?.(acc.id)}
                  >
                    {acc.kind === 'personal' ? (
                      <Home size={12.5} strokeWidth={1.9} />
                    ) : (
                      <Building2 size={12.5} strokeWidth={1.9} />
                    )}
                    <span className="sidebar-account-seg-text">{shortLabel}</span>
                    {otherAttention ? (
                      <span
                        className="account-attention-dot"
                        title="Elemente care necesită atenție pe acest cont"
                        aria-label="Atenție necesară"
                      />
                    ) : null}
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="sidebar-account-multi">
              <select
                className="select sidebar-account-select"
                aria-label="Selectează contul activ"
                value={activeAccount?.id ?? ''}
                onChange={(e) => onSelectPortalAccount?.(e.target.value)}
              >
                {churchAccounts.length > 0 ? (
                  <optgroup label="Biserici / District">
                    {churchAccounts.map((acc) => (
                      <option key={acc.id} value={acc.id}>
                        {acc.label}
                      </option>
                    ))}
                  </optgroup>
                ) : null}
                {personalAccounts.length > 0 ? (
                  <optgroup label="Personal">
                    {personalAccounts.map((acc) => (
                      <option key={acc.id} value={acc.id}>
                        {acc.label}
                      </option>
                    ))}
                  </optgroup>
                ) : null}
              </select>
              {onAddPortalAccount ? (
                <button
                  type="button"
                  className="icon-btn sidebar-account-add-btn"
                  onClick={onAddPortalAccount}
                  title="Adaugă alt cont"
                  aria-label="Adaugă alt cont"
                >
                  <Plus size={14} strokeWidth={1.9} />
                </button>
              ) : null}
            </div>
          )}
        </div>
      ) : null}

      <nav className="sidebar-nav no-drag" aria-label="Navigare principală">
        <button
          type="button"
          className={`nav-item ${activeTab === 'facturi' ? 'active' : ''}`}
          onClick={() => onSelectTab('facturi')}
        >
          <FileText size={16} strokeWidth={1.6} className="nav-item-icon" />
          <span className="nav-item-label">Facturi</span>
          {attentionCount > 0 ? (
            <span className="nav-badge amber num" title="Necesită atenție">
              {attentionCount}
            </span>
          ) : payableCount > 0 ? (
            <span className="nav-badge blue num">{payableCount}</span>
          ) : null}
        </button>

        <button
          type="button"
          className={`nav-item ${activeTab === 'istoric' ? 'active' : ''}`}
          onClick={() => onSelectTab('istoric')}
        >
          <History size={16} strokeWidth={1.6} className="nav-item-icon" />
          <span className="nav-item-label">Istoric și Dovezi</span>
        </button>

        <button
          type="button"
          className={`nav-item ${activeTab === 'setari' ? 'active' : ''}`}
          onClick={() => onSelectTab('setari')}
        >
          <Settings size={16} strokeWidth={1.6} className="nav-item-icon" />
          <span className="nav-item-label">Setări</span>
          {placeholderAccountsCount > 0 ? (
            <span
              className="nav-badge amber num"
              title="Cont importat care necesită reconectare"
            >
              {placeholderAccountsCount}
            </span>
          ) : null}
        </button>

        {isBatchRunning && activeBatch ? (
          <button
            type="button"
            className="sidebar-active-pill"
            onClick={onOpenActiveBatch}
          >
            <Clock size={15} strokeWidth={1.75} className="spin" />
            <div style={{ minWidth: 0, flex: 1 }}>
              <div style={{ fontWeight: 600 }}>Plată în curs</div>
              <div
                style={{
                  fontSize: 11,
                  opacity: 0.85,
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis'
                }}
              >
                Factura {Math.min(activeBatch.activeIndex + 1, activeBatch.totalCount)} din{' '}
                {activeBatch.totalCount}
              </div>
            </div>
          </button>
        ) : null}
      </nav>

      <div className="sidebar-footer no-drag">
        <button
          type="button"
          className="readiness-btn"
          onClick={() => onSelectTab('setari')}
          title="Verifică starea browserului și a trimiterii WhatsApp"
        >
          <span className={`status-dot ${browserReady ? 'green' : 'amber'}`} />
          <span style={{ flex: 1, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
            {browserReady ? 'Browser pregătit' : 'Browser neconfigurat'}
          </span>
          {browserReady ? <CheckCircle2 size={13} strokeWidth={1.6} /> : null}
        </button>

        <button
          type="button"
          className="readiness-btn"
          onClick={() => onSelectTab('setari')}
          title="Mod trimitere WhatsApp"
        >
          <span className={`status-dot ${whatsappMode === 'wa_me_manual' ? 'green' : 'blue'}`} />
          <span style={{ flex: 1, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
            WhatsApp: {whatsappMode === 'wa_me_manual' ? 'Mod sigur' : 'Mod automat'}
          </span>
          {isDemoMode ? <Sparkles size={13} strokeWidth={1.6} /> : null}
        </button>
      </div>
    </aside>
  );
};
