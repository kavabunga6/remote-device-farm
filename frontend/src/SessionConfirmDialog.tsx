import { useState } from 'react';
import type { DataAction, DeviceSession } from './api';
import { localizeText, t } from './i18n';
import { Icon } from './icons';
import { useAdminDialog } from './useAdminDialog';

export function canChooseData(session: DeviceSession | undefined, userId: string) {
  return session?.ownerId === userId && session.status === 'running' &&
    (!session.deviceKind || session.deviceKind === 'emulator') && Boolean(session.diskMode);
}

type ConfirmProps = {
  error: string;
  busy: boolean;
  onClose: () => void;
  onConfirm: (action?: DataAction) => void;
} & ({
  context: { id: string; profile: string; owner?: string; host?: string };
  canSave: boolean;
  saved?: boolean;
  force?: boolean;
} | {
  bulk: { count: number; savable: number };
});

export function SessionConfirmDialog(props: ConfirmProps) {
  const { busy, error, onClose, onConfirm } = props;
  const dialogRef = useAdminDialog(true, busy, onClose);
  const [discard, setDiscard] = useState(false);
  const context = 'context' in props ? props.context : undefined;
  const bulk = 'bulk' in props ? props.bulk : undefined;
  const force = 'force' in props && props.force;
  const canSave = !force && ('canSave' in props ? props.canSave : props.bulk.savable > 0);
  const title = force ? t('ui.3daad319d271') : bulk ? t('vd.bulkTitle') : t('ui.8de2e3939c0b');
  const detail = discard ? t('vd.wipe') : bulk
    ? [t('vd.bulk', { p0: bulk.savable, p1: bulk.count }), bulk.savable < bulk.count && t('vd.bulkLoss')].filter(Boolean).join(' ')
    : canSave ? t('vd.hint') : 'saved' in props && props.saved ? t('vd.keep') : t('ui.a7303f8af6d3');
  return <div className="modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget && !busy) onClose(); }}>
    <div ref={dialogRef} tabIndex={-1} className="modal confirm-modal session-confirm-modal" role="alertdialog" aria-modal="true" aria-labelledby="session-confirm-heading" aria-describedby="session-confirm-detail">
      <div className="confirm-heading">
        <div className={canSave && !discard ? 'confirm-icon' : 'confirm-icon danger'} aria-hidden="true">
          <Icon name={canSave && !discard ? 'power' : 'alert'} size={22} />
        </div>
        <h2 id="session-confirm-heading">{title}</h2>
      </div>
      {context && <dl className="session-confirm-context">
        <div><dt>{t('ui.dba20ab53801')}</dt><dd>{context.profile}</dd></div>
        {context.owner && <div><dt>{t('ui.e26fad285382')}</dt><dd>{context.owner}</dd></div>}
        {context.host && <div><dt>{t('ui.e77a383ee52d')}</dt><dd>{context.host}</dd></div>}
        <div><dt>{t('ui.f7aa03484689')}</dt><dd><code>{context.id}</code></dd></div>
      </dl>}
      <p id="session-confirm-detail" aria-live="polite">{detail}</p>
      {error && <div className="inline-error" role="alert">{localizeText(error)}</div>}
      {canSave && !discard ? <div key="choose" className="modal-actions session-data-actions">
        <button type="button" className="button primary" disabled={busy} onClick={() => onConfirm('save')}>
          {busy ? t('ui.7e4f3baf839f') : bulk ? t('vd.saveAll') : t('vd.save')}
        </button>
        <button type="button" className="button danger-outline" disabled={busy} onClick={() => setDiscard(true)}>{t('vd.discard')}</button>
        <button type="button" className="button outline" disabled={busy} onClick={onClose}>{t('ui.8fbe9b75cbdf')}</button>
      </div> : <div key="confirm" className="modal-actions">
        <button type="button" className="button outline" autoFocus={discard} disabled={busy} onClick={onClose}>{t('ui.8fbe9b75cbdf')}</button>
        <button type="button" className="button danger" disabled={busy} onClick={() => onConfirm(discard ? 'discard' : undefined)}>
          {busy ? t('ui.7e4f3baf839f') : discard ? t('vd.erase') : force ? t('ui.064a949b1b2a') : t('ui.73cf3a18cd74')}
        </button>
      </div>}
    </div>
  </div>;
}
