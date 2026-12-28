import React from 'react';
import {
  CheckCircle2,
  Clock,
  FileText,
  History,
  Settings,
  Sparkles
} from 'lucide-react';
import munpayIcon from '../assets/munpay-icon.png';
import type { BatchRunProgress, BrowserDiscoveryResult, WhatsAppMode } from '@shared/types';

export type NavTab = 'facturi' | 'istoric' | 'setari';

interface SidebarProps {
  activeTab: NavTab;
  onSelectTab: (tab: NavTab) => void;
  payableCount: number;
  attentionCount: number;
  placeholderAccountsCount?: number;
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
  activeBatch,
  onOpenActiveBatch,
  browserStatus,
  whatsappMode,
  isDemoMode
}) => {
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
          <div className="sidebar-brand-sub">Plată utilități biserici</div>
          <div className="sidebar-brand-caption">
            {isDemoMode ? 'Mod demonstrativ' : 'Conferința Muntenia'}
          </div>
        </div>
      </div>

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
