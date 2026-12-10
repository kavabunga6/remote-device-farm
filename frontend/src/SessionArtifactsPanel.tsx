import { useEffect, useRef, useState } from 'react';
import { ApiError, type User } from './api';
import { artifactsApi, type SessionArtifact } from './artifacts-api';
import { downloadFile } from './browser-files';
import { getLocale, t } from './i18n';
import { can } from './permissions';
import { artifactDate, artifactKindLabel } from './artifact-label';
import { TranslatedText } from './TranslatedText';
import './SessionArtifacts.css';

type Props = { sessionId: string; ownerId?: string; user: User; access?: string; activeVideo?: boolean };

function ArtifactDate({ value }: { value: string }) {
  const date = artifactDate(value);
  return <time dateTime={date.iso} title={date.iso}>{date.label}</time>;
}

export function SessionArtifactsPanel(props: Props) {
  const owner = props.access !== 'view' && props.access !== 'control'
    && (props.ownerId === props.user.id || can(props.user, 'sessions.manageAll'));
  if (!owner || !can(props.user, 'sessions.view')) return null;
  return <Artifacts key={JSON.stringify([props.sessionId, props.user.id, props.user.role, props.user.roleId, props.user.permissions, props.access])} {...props} />;
}

function Artifacts({ sessionId, user, activeVideo }: Props) {
  const [items, setItems] = useState<SessionArtifact[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [unavailable, setUnavailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [kind, setKind] = useState('');
  const [confirm, setConfirm] = useState('');
  const [stopped, setStopped] = useState<string[]>([]);
  const context = useRef<{ controller: AbortController; locked: boolean } | null>(null);
  const files = can(user, 'sessions.files');
  const control = files && can(user, 'sessions.control');
  const pendingVideo = items.find(item => item.kind === 'video' && item.state === 'pending');
  const recorder = pendingVideo && !stopped.includes(pendingVideo.id);

  function fail(cause: unknown, signal: AbortSignal) {
    if (signal.aborted) return;
    if (cause instanceof ApiError && [401, 403].includes(cause.status)) {
      context.current?.controller.abort(); setItems([]); setUnavailable(true);
    } else if (cause instanceof ApiError && cause.status === 404) setUnavailable(true);
    else setError(t('artifacts.error'));
  }
  async function refresh(signal: AbortSignal) {
    const fresh = await artifactsApi.list(sessionId, signal);
    if (!signal.aborted) { setItems(fresh); setUnavailable(false); }
  }
  useEffect(() => {
    const state = { controller: new AbortController(), locked: false }; context.current = state;
    const signal = state.controller.signal;
    void refresh(signal).catch(cause => fail(cause, signal)).finally(() => { if (!signal.aborted) setLoading(false); });
    const unauthorized = () => { state.controller.abort(); setItems([]); setUnavailable(true); };
    window.addEventListener('rdf:unauthorized', unauthorized);
    return () => { state.controller.abort(); window.removeEventListener('rdf:unauthorized', unauthorized); };
  }, [sessionId]);
  useEffect(() => {
    if (!items.some(item => item.state === 'pending') || unavailable) return;
    const timer = window.setInterval(() => {
      const state = context.current;
      if (!state || state.locked || state.controller.signal.aborted) return;
      state.locked = true;
      void refresh(state.controller.signal).catch(cause => fail(cause, state.controller.signal)).finally(() => { state.locked = false; });
    }, 3000);
    return () => window.clearInterval(timer);
  }, [items, unavailable]);
  async function run(action: (signal: AbortSignal) => Promise<void>) {
    const state = context.current;
    if (!state || state.locked || state.controller.signal.aborted) return;
    state.locked = true; setBusy(true); setError('');
    const signal = state.controller.signal;
    try { await action(signal); }
    catch (cause) { fail(cause, signal); }
    finally { state.locked = false; if (!signal.aborted) setBusy(false); }
  }
  const kinds = [...new Set(items.map(item => item.kind))].sort();
  const visible = items.filter(item => !kind || item.kind === kind);
  return <section className="session-artifacts" aria-label={t('artifacts.title')}>
    <div className="session-artifacts-heading"><h2>{t('artifacts.title')}</h2>
      <button type="button" className="button outline" disabled={busy || loading} onClick={() => void run(refresh)}>{t('ui.603e460bf59c')}</button>
      {control && (activeVideo || recorder) && !unavailable && <button type="button" className="button" disabled={busy || loading || !!pendingVideo && !recorder} onClick={() => void run(async signal => {
        const id = await artifactsApi.video(sessionId, recorder ? 'stop' : 'start', signal);
        if (signal.aborted) return;
        const stoppedId = id ?? pendingVideo?.id;
        if (recorder && stoppedId) setStopped(current => [...current, stoppedId]);
        await refresh(signal);
      })}>{t(recorder ? 'artifacts.stop' : 'artifacts.start')}</button>}
    </div>
    {loading && <p role="status">{t('ui.f416ed081b69')}</p>}
    {unavailable ? <p role="status">{t('artifacts.unavailable')}</p> : <>
      {kinds.length > 0 && <label>{t('ui.d4a6795c199f')}<select value={kind} onChange={event => setKind(event.target.value)}><option value="">{t('ui.19161353d3bf')}</option>{kinds.map(value => <option key={value} value={value}>{artifactKindLabel(value)}</option>)}</select></label>}
      {!loading && !items.length && !error && <p>{t('artifacts.empty')}</p>}
      <ul className="session-artifacts-list">{visible.map(item => <li key={item.id}>
        <div><strong>{item.filename}</strong><p>{artifactKindLabel(item.kind)} · {new Intl.NumberFormat(getLocale(), { style: 'unit', unit: 'byte', unitDisplay: 'short' }).format(item.size)} · {t(`artifacts.${item.state}`)}</p>
          <small><TranslatedText message="artifacts.dates" values={{ created: <ArtifactDate value={item.createdAt}/>, expires: <ArtifactDate value={item.expiresAt}/> }}/></small>
          <details className="artifact-details"><summary>{t('ui.85dcf639a545')}</summary><p>{item.contentType}</p>{item.sha256 && <code dir="ltr">{item.sha256}</code>}</details></div>
        <div className="session-artifacts-actions">
          {files && item.state === 'ready' && <button type="button" className="button" disabled={busy} onClick={() => void run(async signal => {
            const blob = await artifactsApi.download(item.id, signal);
            if (!signal.aborted) downloadFile(item.filename.replace(/[\\/\u0000-\u001f\u007f]/g, '_'), blob);
          })}>{t('ui.535119bf3cc5')}</button>}
          {control && (confirm === item.id ? <><span>{t('artifacts.deleteConfirm')}</span><button type="button" className="button danger" disabled={busy || item.state === 'pending'} onClick={() => void run(async signal => {
            await artifactsApi.delete(item.id, signal);
            if (!signal.aborted) { setConfirm(''); setItems(current => current.filter(value => value.id !== item.id)); }
          })}>{t('ui.be99b1361201')}</button><button type="button" className="button" disabled={busy} onClick={() => setConfirm('')}>{t('ui.8fbe9b75cbdf')}</button></> : <button type="button" className="button" disabled={busy || item.state === 'pending'} onClick={() => setConfirm(item.id)}>{t('ui.be99b1361201')}</button>)}
        </div>
      </li>)}</ul>
    </>}
    {error && <p role="alert" className="banner-error">{error}</p>}
  </section>;
}
