import { useState } from 'react';
import { AdminActionConfirm } from './AdminActionConfirm';
import { api, type Host } from './api';
import { t } from './i18n';
import { useAccess } from './permissions';

export function NodeRemovalDialog({ host, onClose, onRemoved }: {
  host: Host; onClose: () => void; onRemoved: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const can = useAccess();
  const [unassign, setUnassign] = useState(false);
  const allowUnassign = host.imageBuilder && can('images.settings');
  const blocked = host.activeSessions > 0 ? t('ui.634ba71e7234') :
    host.imageBuilder && !allowUnassign ? t('node.remove.builder') : '';
  const disabled = !!blocked || !!host.imageBuilder && !unassign;

  async function remove() {
    if (busy || disabled) return;
    setBusy(true);
    setError('');
    try {
      await api.removeHost(host.id, allowUnassign && unassign);
      onRemoved();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('ui.8f9c4884b8f9'));
    } finally { setBusy(false); }
  }

  return <AdminActionConfirm danger icon="trash" heading={t('node.remove.title', { name: host.name })}
    target={<bdi dir="ltr">{host.id}</bdi>} description={t('node.remove.description')}
    confirm={t('ui.be99b1361201')} disabled={disabled} error={blocked || error}
    busy={busy} onClose={onClose} onConfirm={() => void remove()}>
    {allowUnassign && !blocked && <label className="node-remove-builder">
      <input type="checkbox" checked={unassign} disabled={busy} onChange={event => setUnassign(event.target.checked)}/>
      <span>{t('node.remove.unassign')}</span>
    </label>}
  </AdminActionConfirm>;
}
