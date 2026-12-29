import { useEffect, useRef, useState } from 'react';
import { blankProxy, proxyApi, proxyChoice, sessionProxyDraft, type ProxyStatus } from './android-proxy';
import { proxySummary } from './SessionProxyStatus';
import { ProxySelector } from './ProxyFields';
import { t, localizeText } from './i18n';
import { Icon } from './icons';

export function SessionProxyDialog({ sessionId, onClose, onChanged }: {
  sessionId: string; onClose: () => void; onChanged: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [value, setValue] = useState(() => blankProxy());
  const [status, setStatus] = useState<ProxyStatus>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [reading, setReading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const [edited, setEdited] = useState(false);
  const choice = edited ? proxyChoice(value) : undefined;
  const selection = status?.configured ? status.selection : undefined;
  const current = !edited && status?.configured && selection && 'presetId' in selection
    ? { id: selection.presetId, name: selection.name, protocol: status.protocol } : undefined;
  const authHint = selection && 'hasCredentials' in selection && selection.hasCredentials ? t('androidProxy.reenter') : undefined;

  function accept(result: ProxyStatus) {
    setStatus(result);
    setValue(sessionProxyDraft(result));
    setEdited(false);
  }

  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    setReading(true);
    setStatus(undefined);
    setValue(blankProxy());
    setEdited(false);
    setError('');
    void proxyApi.read(sessionId, controller.signal).then(result => {
      if (!controller.signal.aborted) accept(result);
    }).catch(() => { if (!controller.signal.aborted) setError(t('androidProxy.unconfirmed')); })
      .finally(() => { if (!controller.signal.aborted) setReading(false); });
    return () => controller.abort();
  }, [sessionId, attempt]);

  async function apply(clear: boolean) {
    if (busy || reading || (!clear && !choice)) return;
    setBusy(true); setError('');
    try {
      const result = await (clear ? proxyApi.clear(sessionId) : proxyApi.set(sessionId, choice!));
      accept(result);
      onChanged();
    } catch (e) {
      setStatus(undefined);
      setValue(previous => ({ ...previous, username: '', password: '' }));
      setError(e instanceof Error ? localizeText(e.message) : t('androidProxy.unconfirmed'));
    } finally { setBusy(false); }
  }

  return <dialog className="android-proxy-dialog" ref={dialog} aria-labelledby="session-proxy-title"
    onKeyDown={event => event.stopPropagation()} onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}>
    <form onSubmit={event => { event.preventDefault(); void apply(false); }} aria-busy={busy || reading}>
      <header>
        <h2 id="session-proxy-title">{t('androidProxy.title')}</h2>
        <button type="button" className="icon-button" disabled={busy} onClick={onClose} aria-label={t('ui.a7a4033657e8')}><Icon name="close"/></button>
      </header>
      <div role="status" className="android-proxy-status">
        {reading ? t('ui.7808adc50f5f') : proxySummary(status)}
      </div>
      <small>{t('androidProxy.changeHelp')}</small>
      {!reading && <ProxySelector value={value} disabled={busy} current={current} authHint={authHint}
        offline={status?.configured === false} onChange={next => { setEdited(true); setValue(next); }}/>}
      {error && <div className="inline-error" role="alert">{error} <button type="button" className="text-button" disabled={busy || reading} onClick={() => setAttempt(n => n + 1)}>{t('ui.5189135a6110')}</button></div>}
      <footer>
        <button type="button" className="button outline danger-text" disabled={busy || reading || status?.configured === false}
          onClick={() => void apply(true)}>{t('androidProxy.clear')}</button>
        <button type="submit" className="button primary" disabled={busy || reading || !choice}>{t('ui.e15f960d93eb')}</button>
      </footer>
    </form>
  </dialog>;
}
