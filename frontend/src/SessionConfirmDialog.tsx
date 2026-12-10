import { localizeText, t } from './i18n';
import { Icon } from './icons';
import { useAdminDialog } from './useAdminDialog';

export function SessionConfirmDialog({ title, detail, action, danger, busy, context, error, onClose, onConfirm }: { title: string; detail: string; action: string; danger?: boolean; busy: boolean; context: { id: string; profile: string; owner?: string; host?: string }; error: string; onClose: () => void; onConfirm: () => void }) {
  const dialogRef = useAdminDialog(true, busy, onClose);
  return <div className="modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget && !busy) onClose(); }}>
    <div ref={dialogRef} tabIndex={-1} className="modal confirm-modal session-confirm-modal" role="alertdialog" aria-modal="true" aria-labelledby="session-confirm-heading" aria-describedby="session-confirm-detail">
      <div className="confirm-heading">
        <div className={`confirm-icon ${danger ? 'danger' : ''}`} aria-hidden="true"><Icon name="alert" size={22} /></div>
        <h2 id="session-confirm-heading">{title}</h2>
      </div>
      <dl className="session-confirm-context">
        <div><dt>{t('ui.dba20ab53801')}</dt><dd>{context.profile}</dd></div>
        {context.owner && <div><dt>{t('ui.e26fad285382')}</dt><dd>{context.owner}</dd></div>}
        {context.host && <div><dt>{t('ui.e77a383ee52d')}</dt><dd>{context.host}</dd></div>}
        <div><dt>{t('ui.f7aa03484689')}</dt><dd><code>{context.id}</code></dd></div>
      </dl>
      <p id="session-confirm-detail">{detail}</p>
      {error && <div className="inline-error" role="alert">{localizeText(error)}</div>}
      <div className="modal-actions">
        <button className="button outline" onClick={onClose} disabled={busy}>{t('ui.8fbe9b75cbdf')}</button>
        <button className={`button ${danger ? 'danger' : 'primary'}`} onClick={onConfirm} disabled={busy}>{busy ? t('ui.7e4f3baf839f') : action}</button>
      </div>
    </div>
  </div>;
}
