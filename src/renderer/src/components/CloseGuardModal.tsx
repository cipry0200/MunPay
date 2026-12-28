import React from 'react';
import { AlertTriangle } from 'lucide-react';

interface CloseGuardModalProps {
  reasonRo: string;
  onRespond: (allowClose: boolean) => void;
}

export const CloseGuardModal: React.FC<CloseGuardModalProps> = ({ reasonRo, onRespond }) => {
  return (
    <div
      className="sheet-backdrop"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="close-guard-title"
    >
      <div className="sheet sheet-sm">
        <div className="sheet-header">
          <div className="row" style={{ gap: 10 }}>
            <AlertTriangle size={20} color="var(--amber)" />
            <h2 id="close-guard-title" className="sheet-title">
              Există o plată în desfășurare
            </h2>
          </div>
        </div>
        <div className="sheet-body">
          <p style={{ margin: 0, fontSize: 14, color: 'var(--text-primary)' }}>{reasonRo}</p>
          <p style={{ margin: 0, fontSize: 13, color: 'var(--text-secondary)' }}>
            Recomandăm să rămâi în aplicație până se finalizează pasul curent, ca dovada de plată
            să poată fi salvată imediat.
          </p>
        </div>
        <div className="sheet-footer">
          <button
            type="button"
            className="btn btn-danger"
            onClick={() => onRespond(true)}
          >
            Închide oricum
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => onRespond(false)}
          >
            Rămâi în aplicație
          </button>
        </div>
      </div>
    </div>
  );
};
