import { useId, type ReactNode } from 'react';
import { t } from './i18n';
import { useAdminDialog } from './useAdminDialog';

export function LoadingDialog({ onClose, title = t('ui.db491ef5033f'), children }: {
  onClose: () => void; title?: string; children?: ReactNode;
}) {
  const headingId = useId();
  const ref = useAdminDialog(true, false, onClose);
  return <div className="modal-backdrop" onMouseDown={event => {
    if (event.target !== event.currentTarget) return;
    event.preventDefault(); // Do not let the backdrop steal the restored trigger focus.
    onClose();
  }}>
    <div ref={ref} tabIndex={-1} className="modal confirm-modal loading-dialog" role="dialog" aria-modal="true" aria-labelledby={headingId}>
      <h2 id={headingId}>{title}</h2>
      {children ?? <div className="loading-box" role="status">{t('ui.db491ef5033f')}</div>}
      <div className="modal-actions"><button type="button" className="button outline" onClick={onClose}>{t('ui.8fbe9b75cbdf')}</button></div>
    </div>
  </div>;
}
