import { useEffect, useRef, useState } from 'react';
import { api, type DeviceSession, type Host, type SavedSession } from './api';
import { t } from './i18n';
import { displayLabel } from './localized-format';
import { useAccess } from './permissions';
import { createPollingTask } from './polling-task';
import { SnapshotName, validSnapshotName } from './SnapshotName';
import { SavedSessionUsage } from './SavedSessionUsage';
import { SessionCardFrame } from './SessionCard';

const isPending = (item: SavedSession) => item.state === 'queued' || item.state === 'starting';

// A virtual device and its live lease share one place in the session grid.
// An off device still owns its ID and blocks profile removal even without a disk.
export function useSavedSessions(owner: string | null, sessions: DeviceSession[]) {
  const [snapshot, setSnapshot] = useState<{ owner: string; items: SavedSession[]; error?: string }>();
  const task = useRef<ReturnType<typeof createPollingTask> | null>(null);
  useEffect(() => {
    if (!owner) { setSnapshot(undefined); return; }
    const reader = createPollingTask(async signal => {
      try {
        // A cookie can be replaced in another tab while the grid stays open.
        const { ownerId, devices } = await api.savedSessions(signal);
        if (ownerId !== undefined && ownerId !== owner) {
          if (!signal.aborted) window.dispatchEvent(new Event('rdf:unauthorized'));
          return { owner, items: [] };
        }
        return { owner, items: devices };
      }
      catch (error) { return { owner, items: [], error: String(error) }; }
    }, setSnapshot);
    task.current = reader;
    const run = () => { if (!document.hidden) void reader.run(); };
    const timer = window.setInterval(run, 5000);
    return () => {
      reader.dispose();
      task.current = null;
      window.clearInterval(timer);
    };
  }, [owner]);
  const signature = sessions.map(session => session.id + ':' + session.status + ':' + !!session.recovering).join(',');
  // Pick up a just-released session without waiting for the next poll.
  useEffect(() => { void task.current?.refresh(); }, [owner, signature]);
  const current = owner && snapshot?.owner === owner ? snapshot : undefined;
  // Teardown can finish before the next /sessions poll. Only a saved
  // snapshot of this exact run supersedes a stale stopping or recovering card.
  const stopped = new Set(current?.items.filter(item => item.state === 'off' && item.persistent).map(item => item.requestId));
  const live = sessions.filter(session => !stopped.has(session.id) || (!session.recovering && session.status !== 'stopping'));
  const active = new Set(live.map(session => session.id));
  const items = (current?.items ?? []).filter(item =>
    !active.has(item.requestId ?? '') && !active.has(item.sessionId ?? '') &&
    (item.state === 'off' || item.state === 'deleting' || isPending(item)));
  return { live, items, loading: !!owner && !current, error: current?.error, refresh: () => task.current?.refresh() };
}

export function SavedSessionCard({ item, host, onChange, limitReached }: {
  item: SavedSession; host?: Host; onChange: () => void; limitReached: boolean;
}) {
  const allowed = useAccess();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState<{ id: string; requestId: string | null; persistent: boolean }>();
  const requestId = item.requestId ?? null;
  const [boot, setBoot] = useState<{ run: string | null; mode: string; name: string }>();
  const identity = item.state === 'off' && !item.persistent ? item.id : requestId ?? item.id;
  const pending = isPending(item);
  const canStart = item.state === 'off' && allowed('sessions.create');
  const disabled = busy || limitReached;
  const quick = item.persistent && item.quickBoot;
  const manual = item.persistent && item.snapshots && allowed('sessions.control');
  const selection = boot?.run === requestId ? boot : undefined;
  const mode = selection?.mode ?? 'cold';
  const snapshot = selection?.name ?? '';
  const valid = mode === 'cold' || (mode === 'quick' && quick) || (mode === 'snapshot' && manual && validSnapshotName(snapshot));
  const removing = !pending && confirm?.id === item.id && confirm.requestId === requestId &&
    confirm.persistent === item.persistent ? confirm : undefined;
  const failed = item.state === 'off' && (item.errorCode || item.queueState === 'expired');

  async function perform(action: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    setConfirm(undefined);
    setError('');
    try { await action(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { onChange(); setBusy(false); }
  }

  function start() {
    if (!valid || disabled || !canStart) return;
    if (mode === 'snapshot' && !window.confirm(t('boot.restoreConfirm', { name: snapshot }))) return;
    void perform(() => api.resumeSession(item.id, requestId,
      mode === 'snapshot' ? { snapshot } : mode === 'quick' ? { quickBoot: true } : undefined));
  }

  return <SessionCardFrame saved recovering={item.recovering} status={pending ? 'starting' : item.state === 'deleting' ? 'stopping' : 'stopped'}
    statusLabel={item.state === 'queued' ? t('ui.b22a2454bd69') : item.state === 'deleting' ? t('vd.deleting') : undefined}
    title={item.name} meta={[item.name !== item.profileName && item.profileName, item.display ? displayLabel(`${item.display.width} × ${item.display.height}`, item.display.dpi) : item.model, host?.name, item.proxyOnly && t('androidProxy.only')].filter(Boolean).join(' · ')}
    identity={<><bdi dir="ltr" title={identity}>#{identity.slice(0, 8)}</bdi>
      {item.state === 'off' && (item.persistent
        ? <SavedSessionUsage item={item} showNames={!!manual}/>
        : <span className="storage-summary"><strong>{t('vd.noSavedData')}</strong></span>)}
    </>}>
    {(error || failed || removing || (canStart && (quick || manual))) && <div className="saved-boot">
      {canStart && !removing && (quick || manual) && <>
        <label>{t('boot.mode')}
          <select value={mode} disabled={disabled} onChange={event => {
            setBoot({ run: requestId, mode: event.target.value, name: '' }); setError('');
          }}>
            <option value="cold">{t('boot.cold')}</option>
            {quick && <option value="quick">{t('boot.quick')}</option>}
            {manual && <option value="snapshot">{t('boot.restore')}</option>}
          </select>
        </label>
        {mode === 'snapshot' && <SnapshotName value={snapshot} disabled={disabled}
          onChange={name => { setBoot({ run: requestId, mode, name }); setError(''); }}/>}
      </>}
      {(error || failed || removing) && <span className="saved-session-notice" role="alert">
        {error || (removing ? (item.persistent ? t('vd.confirm') : t('vd.removeEmpty')) : t('vd.failed'))}
      </span>}
    </div>}
    <div className="session-card-actions">
      {canStart && !removing &&
        <button type="button" className="button outline small" disabled={disabled || !valid}
          onClick={start}>{t('ui.c9d2fdd1623c')}</button>}
      {pending && requestId && allowed('sessions.stop') &&
        <button type="button" className="button danger small" disabled={busy}
          onClick={() => void perform(() => api.cancelResume(item.id, requestId))}>{t('ui.3396400da0c4')}</button>}
      {!pending && allowed('sessions.stop') && <>
        {removing && <button type="button" className="button outline small" disabled={busy}
          onClick={() => setConfirm(undefined)}>{t('ui.8fbe9b75cbdf')}</button>}
        <button type="button" className="button danger small" disabled={busy} onClick={() => {
          if (removing) void perform(() => api.deleteSavedSession(removing.id, removing.requestId, removing.persistent));
          else { setBoot(undefined); setError(''); setConfirm({ id: item.id, requestId, persistent: item.persistent }); }
        }}>{t('ui.be99b1361201')}</button>
      </>}
    </div>
  </SessionCardFrame>;
}
