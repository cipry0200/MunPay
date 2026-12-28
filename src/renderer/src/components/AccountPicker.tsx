import React, { useState } from 'react';
import { Building2, Check, RefreshCw } from 'lucide-react';
import { formatIban, isValidIban, normalizeIban } from '@shared/iban';
import { formatRon } from '@shared/money';
import type { SourceAccountInfo } from '@shared/types';

interface AccountPickerProps {
  accounts: SourceAccountInfo[];
  selectedIban: string;
  onSelectIban: (iban: string, label?: string) => void;
  onDiscoverAccounts?: () => Promise<void>;
  discovering?: boolean;
  allowManualInput?: boolean;
}

export const AccountPicker: React.FC<AccountPickerProps> = ({
  accounts,
  selectedIban,
  onSelectIban,
  onDiscoverAccounts,
  discovering = false,
  allowManualInput = true
}) => {
  const [manualInput, setManualInput] = useState(selectedIban ? formatIban(selectedIban) : '');
  const normalizedSelected = selectedIban ? normalizeIban(selectedIban) : '';

  const ronAccounts = accounts.filter((a) => a.currency.toUpperCase() === 'RON');
  const nonRonAccounts = accounts.filter((a) => a.currency.toUpperCase() !== 'RON');

  const manualNormalized = normalizeIban(manualInput);
  const manualValid = manualNormalized.length > 0 && isValidIban(manualNormalized);

  return (
    <div className="col" style={{ gap: 10 }}>
      {accounts.length > 0 ? (
        <div className="card" style={{ overflow: 'hidden' }}>
          {ronAccounts.map((acc) => {
            const norm = normalizeIban(acc.iban);
            const active = norm === normalizedSelected;
            return (
              <button
                key={acc.iban}
                type="button"
                className="settings-row"
                style={{
                  width: '100%',
                  border: 'none',
                  borderBottom: '1px solid var(--border-hairline)',
                  background: active ? 'var(--accent-soft)' : 'transparent',
                  cursor: 'pointer',
                  textAlign: 'left'
                }}
                onClick={() => {
                  setManualInput(formatIban(acc.iban));
                  onSelectIban(norm, acc.label);
                }}
              >
                <div className="row" style={{ minWidth: 0, flex: 1 }}>
                  <div
                    style={{
                      width: 32,
                      height: 32,
                      borderRadius: 8,
                      background: active ? 'var(--accent)' : 'var(--bg-subtle)',
                      color: active ? '#fff' : 'var(--text-secondary)',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      flexShrink: 0
                    }}
                  >
                    {active ? <Check size={16} strokeWidth={2} /> : <Building2 size={15} />}
                  </div>
                  <div style={{ minWidth: 0 }}>
                    <div className="settings-row-title">{acc.label || 'Cont curent RON'}</div>
                    <div className="settings-row-desc mono" style={{ fontSize: 12 }}>
                      {formatIban(acc.iban)}
                    </div>
                  </div>
                </div>
                <div style={{ textAlign: 'right', flexShrink: 0 }}>
                  {acc.availableBalanceBani ? (
                    <div className="num" style={{ fontWeight: 600, fontSize: 13.5 }}>
                      {formatRon(acc.availableBalanceBani)}
                    </div>
                  ) : null}
                  <span className="pill pill-green" style={{ marginTop: 2 }}>
                    RON
                  </span>
                </div>
              </button>
            );
          })}

          {nonRonAccounts.map((acc) => (
            <div
              key={acc.iban}
              className="settings-row"
              style={{ opacity: 0.52, background: 'var(--bg-subtle)' }}
            >
              <div className="settings-row-info">
                <div className="settings-row-title">{acc.label || `Cont ${acc.currency}`}</div>
                <div className="settings-row-desc mono" style={{ fontSize: 12 }}>
                  {formatIban(acc.iban)} · Neeligibil pentru transferuri în RON
                </div>
              </div>
              <span className="pill pill-neutral">{acc.currency}</span>
            </div>
          ))}
        </div>
      ) : null}

      {allowManualInput ? (
        <div className="row" style={{ alignItems: 'flex-end', gap: 10 }}>
          <div className="field" style={{ flex: 1 }}>
            <label className="field-label">IBAN cont sursă BCR (în RON)</label>
            <input
              type="text"
              className="input mono"
              placeholder="RO49 RNCB 0082 0000 ..."
              value={manualInput}
              onChange={(e) => {
                setManualInput(e.target.value);
                const norm = normalizeIban(e.target.value);
                if (isValidIban(norm)) {
                  onSelectIban(norm);
                }
              }}
            />
            {manualInput.trim().length > 0 && !manualValid ? (
              <span className="field-hint" style={{ color: 'var(--red)' }}>
                Verifică formatul IBAN (24 caractere pentru România, de forma RO.. RNCB …).
              </span>
            ) : null}
          </div>

          {onDiscoverAccounts ? (
            <button
              type="button"
              className="btn btn-secondary"
              disabled={discovering}
              onClick={onDiscoverAccounts}
            >
              <RefreshCw size={14} className={discovering ? 'spin' : undefined} />
              {discovering ? 'Se citește…' : 'Citește din George'}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
};
