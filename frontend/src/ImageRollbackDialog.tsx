import { imageDisplay } from './registry-images';
import { useState } from 'react';
import { AdminActionConfirm } from './AdminActionConfirm';
import { getLocale, t } from './i18n';
import { imageManagementApi, type ManagedImage } from './image-management-api';
import { ImageProfileDisclosure } from './ManagedImageDetails';

export function ImageRollbackDialog({ item, onClose, onDone }: {
  item: ManagedImage;
  onClose: () => void;
  onDone: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const { rollback, digest } = item;
  if (!rollback || !digest) return null;
  const display = imageDisplay(item);
  const builtAt = new Intl.DateTimeFormat(getLocale(), { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(rollback.builtAt));
  const profiles = item.uses.filter(use => use.kind === 'profile' && rollback.profiles.includes(use.id));
  const apply = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await imageManagementApi.rollback(digest, rollback.token);
      onDone();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('images.error.unavailable'));
      setBusy(false);
    }
  };

  return <AdminActionConfirm heading={t('images.rollbackTitle')} icon="back"
    description={t('images.rollbackHint')} confirm={t('images.rollback')} onConfirm={apply}
    onClose={onClose} busy={busy} error={error} disabled={Boolean(error)}
    target={<>
      <strong>{display.name}{display.metadata && ' · ' + display.metadata}</strong>
      <code dir="ltr">{digest}</code>
      <strong>{t('images.rollbackBuild', { p0: builtAt })}</strong>
      <code dir="ltr">{rollback.digest}</code>
    </>}>
    <ImageProfileDisclosure count={profiles.length} open>
      <ul>{profiles.map(p => <li key={p.id}>{p.name}</li>)}</ul>
    </ImageProfileDisclosure>
  </AdminActionConfirm>;
}
