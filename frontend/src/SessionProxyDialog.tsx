import { useEffect, useRef, useState } from 'react';
import { blankProxy, proxyApi, proxyChoice, type ProxyStatus } from './android-proxy';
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
  const choice = proxyChoice(value);
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    setReading(true);
    setError('');
    void proxyApi.read(sessionId, controller.signal).then(result => {
      if (!controller.signal.aborted) setStatus(result);
    }).catch(() => { if (!controller.signal.aborted) setError(t('androidProxy.unconfirmed')); })
      .finally(() => { if (!controller.signal.aborted) setReading(false); });
    return () => controller.abort();
  }, [sessionId, attempt]);

  async function apply(clear: boolean) {
    if (busy || reading || (!clear && !choice)) return;
    setBusy(true); setError('');
    try {
      const result = await (clear ? proxyApi.clear(sessionId) : proxyApi.set(sessionId, choice!));
      setStatus(result);
      setValue(blankProxy());
      onChanged();
    } catch (e) {
      setStatus(undefined);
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
        {status?.configured ? t('androidProxy.configured', { protocol: status.protocol.toUpperCase() })
          : status ? t('androidProxy.offline') : t('androidProxy.only')}
      </div>
      <small>{t('androidProxy.changeHelp')}</small>
      <ProxySelector value={value} disabled={busy || reading} onChange={setValue}/>
      {error && <div className="inline-error" role="alert">{error} <button type="button" className="text-button" disabled={busy || reading} onClick={() => setAttempt(n => n + 1)}>{t('ui.5189135a6110')}</button></div>}
      <footer>
        <button type="button" className="button outline danger-text" disabled={busy || reading || status?.configured === false}
          onClick={() => void apply(true)}>{t('androidProxy.clear')}</button>
        <button type="submit" className="button primary" disabled={busy || reading || !choice}>{t('ui.e15f960d93eb')}</button>
      </footer>
    </form>
  </dialog>;
}
