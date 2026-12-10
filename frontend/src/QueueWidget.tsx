import { createPollingTask } from './polling-task';
import { localizeText, t } from './i18n';
import { useEffect, useRef, useState } from 'react';
import { QUEUE_CHANGED_EVENT, QUEUE_SNAPSHOT_EVENT, expiresIn, notifyQueueChanged, queueApi, type QueueEntry } from './queue-api';
import { resourceApi, type ResourceRequest } from './resource-api';
import { resourceKindLabel } from './resource-label';
import { selectorLabel } from './resource-label';
import { api, ApiError } from './api';
import { useAccess } from './permissions';
import './Queue.css';

// Waiting list for a free slot, shown on the overview page. Hidden when the user waits for nothing.
export function QueueWidget() {
  const allowed = useAccess();
  const [entries, setEntries] = useState<QueueEntry[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [assigned, setAssigned] = useState<ResourceRequest[]>([]);
  const scope = useRef<AbortController | null>(null);
  const watched = useRef(new Set<string>());

  useEffect(() => {
    const controller = new AbortController(); scope.current = controller;
    const task = createPollingTask(async signal => {
      const legacy = await queueApi.list(signal);
      const common = await resourceApi.list(signal).catch(cause => {
        if (cause instanceof ApiError && cause.status === 404) return { requests: [] };
        throw cause;
      });
      return { ...legacy, requests: common.requests };
    }, result => {
      if (controller.signal.aborted) return;
      const rows = new Map(result.entries.map(entry => [entry.id, entry]));
      for (const request of result.requests) {
        if (['waiting', 'assigning'].includes(request.state)) {
          watched.current.add(request.id);
          rows.set(request.id, { hostId: null, hostName: null, label: null, position: 0, ...request });
        } else rows.delete(request.id);
        if (request.state === 'assigned' && request.sessionId && watched.current.has(request.id) && !['stopped', 'released', 'error'].includes(request.sessionState || '')) {
          setAssigned(current => [...current.filter(item => item.id !== request.id), request]);
        } else if (['stopped', 'released', 'error'].includes(request.sessionState || '')) {
          watched.current.delete(request.id); setAssigned(current => current.filter(item => item.id !== request.id));
        }
      }
      setEntries([...rows.values()]);
      window.dispatchEvent(new CustomEvent(QUEUE_SNAPSHOT_EVENT, { detail: result.requests }));
    });
    const unauthorized = () => { controller.abort(); task.dispose(); setEntries([]); setAssigned([]); };
    window.addEventListener('rdf:unauthorized', unauthorized);
    const changed = () => { void task.refresh(); };
    void task.run();
    const timer = window.setInterval(() => void task.run(), 5000);
    window.addEventListener(QUEUE_CHANGED_EVENT, changed);
    return () => { controller.abort(); task.dispose(); window.clearInterval(timer); window.removeEventListener(QUEUE_CHANGED_EVENT, changed); window.removeEventListener('rdf:unauthorized', unauthorized); };
  }, []);

  const cancel = async (entry: QueueEntry) => {
    const id = entry.id, signal = scope.current!.signal;
    setBusy(id); setError('');
    try {
      if (entry.resourceKind || entry.selector) {
        const result = await resourceApi.cancel(id, signal);
        if (signal.aborted) return;
        if (result.state === 'assigned') setAssigned(current => [...current.filter(item => item.id !== result.id), result]);
        if (result.state === 'assigning') { watched.current.add(id); notifyQueueChanged(); return; }
      } else await queueApi.leave(id);
      if (!signal.aborted) { setEntries(current => current.filter(item => item.id !== id)); notifyQueueChanged(); }
    }
    catch { if (!signal.aborted) setError(t('resources.failed')); }
    finally { if (!signal.aborted) setBusy(''); }
  };

  const release = async (request: ResourceRequest) => {
    if (!request.sessionId || !allowed('sessions.stop') || busy) return;
    const signal = scope.current!.signal;
    setBusy(request.id); setError('');
    try { await api.releaseSession(request.sessionId); if (!signal.aborted) { watched.current.delete(request.id); setAssigned(current => current.filter(item => item.id !== request.id)); notifyQueueChanged(); } }
    catch { if (!signal.aborted) setError(t('resources.failed')); }
    finally { if (!signal.aborted) setBusy(''); }
  };
  if (!entries.length && !assigned.length && !error) return null;
  return <section className="queue-widget" aria-label={t('ui.b3fbd787797b')}>
    <div className="queue-widget-head"><h2>{t('ui.e85aa58ee835')}</h2><small>{t('ui.94c70001e686')}</small></div>
    <div className="queue-body">
    {error && <div className="banner-error queue-error" role="alert"><span>{localizeText(error)}</span></div>}
    {assigned.map(request => <div className="queue-assignment" role="status" key={request.id}><span>{t('resources.assigned')} {selectorLabel(request.selector)}</span>{request.sessionId && <> <a className="button outline" href={'#/session/' + encodeURIComponent(request.sessionId)}>{t('ui.76e6c474e686')}</a>{allowed('sessions.stop') && <button type="button" className="button danger" disabled={!!busy} onClick={() => void release(request)}>{t('ui.73cf3a18cd74')}</button>}</>}</div>)}
    <ul className="queue-list">
      {entries.map(entry => {
        const left = expiresIn(entry.expiresAt);
        return <li className="queue-item" key={entry.id}>
          <span className="queue-pos" title={t('ui.8215229c1aae')}>{entry.position}</span>
          <div className="queue-info">
            <strong>{entry.selector ? selectorLabel(entry.selector) : entry.profileName || (entry.resourceKind ? resourceKindLabel(entry.resourceKind) : t('resources.title'))}{entry.label ? ` · ${entry.label}` : ''}</strong>
            <small>{entry.hostName ? t('ui.66bda389f3a5', { p0: entry.hostName }) : t('ui.604edea0f97c')}{left ? t('ui.24021e128fea', { p0: left }) : ''}</small>
          </div>
          <button type="button" className="button outline" disabled={busy === entry.id} onClick={() => void cancel(entry)}>{busy === entry.id ? t('ui.4ba8a8d87b3e') : t('ui.7c47f7292ba4')}</button>
        </li>;
      })}
    </ul>
    </div>
  </section>;
}
