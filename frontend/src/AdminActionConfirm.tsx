import { useId, type ReactNode } from 'react';
import { Icon, type IconName } from './icons';
import { localizeText, t } from './i18n';
import { useAdminDialog } from './useAdminDialog';
import './AdminActionConfirm.css';

interface Props {
  heading: string;
  description: string;
  confirm: string;
  busy: boolean;
  onClose: () => void;
  onConfirm: (dialog: HTMLDivElement | null) => void;
  icon: IconName;
  danger?: boolean;
  target?: ReactNode;
  children?: ReactNode;
  error?: string;
  disabled?: boolean;
}

export function AdminActionConfirm({ heading, description, confirm, busy, onClose, onConfirm,
  icon, danger, target, children, error, disabled }: Props) {
  const id = useId();
  const dialog = useAdminDialog(true, busy, onClose);
  const titleId = id + '-heading', descriptionId = id + '-description', targetId = id + '-target';
  return <div className="modal-backdrop" onMouseDown={event => {
    if (!busy && event.target === event.currentTarget) onClose();
  }}>
    <div ref={dialog} tabIndex={-1} className="modal confirm-modal admin-action-confirm"
      role="alertdialog" aria-modal="true" aria-labelledby={titleId} aria-busy={busy}
      aria-describedby={target ? targetId + ' ' + descriptionId : descriptionId}>
      <header className="admin-action-heading">
        <span className={'confirm-icon' + (danger ? ' danger' : '')} aria-hidden="true"><Icon name={icon} size={22} /></span>
        <h2 id={titleId}>{heading}</h2>
      </header>
      {target && <div className="admin-action-target" id={targetId}>{target}</div>}
      <p id={descriptionId}>{description}</p>
      {children}
      {error && <div className="inline-error" role="alert">{localizeText(error)}</div>}
      <div className="modal-actions">
        <button type="button" className="button outline" onClick={onClose} disabled={busy}>{t('ui.8fbe9b75cbdf')}</button>
        <button type="button" className={'button ' + (danger ? 'danger' : 'primary')} onClick={() => onConfirm(dialog.current)}
          disabled={busy || disabled}>{busy ? t('ui.7e4f3baf839f') : confirm}</button>
      </div>
    </div>
  </div>;
}
