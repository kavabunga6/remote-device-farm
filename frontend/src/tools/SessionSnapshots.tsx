import { useEffect, useState } from 'react';
import { api, type SnapshotInventory } from '../api';
import { storageSize } from '../SavedSessionUsage';
import { t } from '../i18n';
import { Icon } from '../icons';
import { SnapshotName, validSnapshotName } from '../SnapshotName';
import './SessionSnapshots.css';

export function SessionSnapshots({ sessionId, active }: { sessionId: string; active: boolean }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [inventory, setInventory] = useState<SnapshotInventory>();
  const entries = inventory?.snapshots;
  const [error, setError] = useState('');
  const [reading, setReading] = useState(false);
  const [writing, setWriting] = useState(false);
  const [revision, setRevision] = useState(0);
  const busy = reading || writing;
  const full = (entries?.length ?? 0) >= 5;
  const duplicate = entries?.includes(name);

  useEffect(() => {
    if (!active || !open || writing) return;
    const controller = new AbortController();
    const { signal } = controller;
    setReading(true);
    api.snapshots(sessionId, signal).then(result => {
      if (!signal.aborted) setInventory(result);
    }, cause => {
      if (signal.aborted) return;
      setInventory(undefined);
      setError(cause.message);
    }).finally(() => { if (!signal.aborted) setReading(false); });
    return () => controller.abort();
  }, [sessionId, active, open, revision, writing]);

  async function change(action: 'save' | 'delete', target: string) {
    if (!entries || busy || !validSnapshotName(target)) return;
    if (action === 'save' && (full || entries.includes(target))) return;
    if (action === 'delete' && !window.confirm(t('boot.deleteConfirm', { name: target }))) return;
    setWriting(true);
    setError('');
    try {
      await api.updateSnapshot(sessionId, action, target);
      if (action === 'save') setName('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      // Refresh even after an ambiguous failure. Never retry a write automatically.
      setWriting(false);
    }
  }

  return <details className="session-snapshots" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary><Icon name="layers" size={18}/>{t('boot.snapshots')}<Icon name="arrowDown" size={16}/></summary>
    <div aria-busy={busy}>
      <p>{t('boot.keep')}</p>
      <form onSubmit={event => { event.preventDefault(); void change('save', name); }}>
        <SnapshotName value={name} onChange={setName} disabled={!entries || busy || full} />
        <button className="button outline small" type="submit"
          disabled={!entries || busy || full || !validSnapshotName(name) || duplicate}>{t('ui.b4d30cae5289')}</button>
      </form>
      {duplicate && <p role="status">{t('boot.duplicate')}</p>}
      {busy && <p role="status">{t('ui.db491ef5033f')}</p>}
      {error && <div className="snapshot-row" role="alert"><span>{error}</span>
        <button type="button" className="button outline small" disabled={busy}
          onClick={() => { setError(''); setRevision(value => value + 1); }}>{t('ui.603e460bf59c')}</button>
      </div>}
      {entries?.map(entry => <div key={entry} className="snapshot-row">
        <div className="snapshot-entry">
          <bdi dir="ltr">{entry}</bdi>
          <small>{storageSize(inventory?.snapshotSizes?.[entry])}</small>
        </div>
        <button type="button" className="icon-button danger-icon" aria-label={t('ui.be99b1361201') + ' ' + entry}
          title={t('ui.be99b1361201')} disabled={busy} onClick={() => void change('delete', entry)}><Icon name="trash" size={17}/></button>
      </div>)}
    </div>
  </details>;
}
