import { useEffect, useState } from 'react';
import { proxyApi, type ProxyStatus } from './android-proxy';
import { t } from './i18n';
import { Icon } from './icons';

export function proxySummary(status?: ProxyStatus) {
  if (!status) return t('ui.fc3f0155261c');
  if (!status.configured) return t('androidProxy.offline');
  const { protocol, selection } = status;
  if (!selection) return t('androidProxy.configured', { protocol: protocol.toUpperCase() });
  const title = 'presetId' in selection ? selection.name : selection.host + ':' + selection.port;
  return title + ' · ' + protocol.toUpperCase();
}

export type ProxyState = 'enabled' | 'disabled' | 'unknown';

// The collapsed heading and expanded card must describe the same route.
// Never carry an endpoint across sessions, permission changes or a refresh.
export function useSessionProxyStatus(sessionId: string, canRead: boolean, state: ProxyState | undefined, revision: number) {
  const key = canRead ? JSON.stringify([sessionId, state, revision]) : null;
  const [result, setResult] = useState<{ key: string; status?: ProxyStatus; receivedAt: number }>();
  useEffect(() => {
    if (!key) { setResult(undefined); return; }
    const controller = new AbortController();
    void proxyApi.read(sessionId, controller.signal).then(status => {
      if (!controller.signal.aborted) setResult({ key, status, receivedAt: Date.now() });
    }).catch(() => {
      if (!controller.signal.aborted) setResult({ key, receivedAt: Date.now() });
    });
    return () => controller.abort();
  }, [sessionId, key]);
  const current = result?.key === key ? result : undefined;
  return {
    reading: !!key && !current,
    status: current?.status,
    // Another client can change the protocol without toggling networkEnabled.
    needsRefresh: () => !!current && (!current.status || Date.now() - current.receivedAt >= 5000),
  };
}

export function SessionProxyStatus({ status, reading, onEdit }: {
  status?: ProxyStatus; reading: boolean; onEdit?: () => void;
}) {
  const selection = status?.configured ? status.selection : undefined;
  return <section className="env-group env-proxy" aria-labelledby="env-proxy-title">
    <h3 id="env-proxy-title">{t('androidProxy.only')}</h3>
    {onEdit && <div className="env-proxy-state" data-state={!reading && status?.configured ? 'enabled' : 'unknown'}>
      <Icon name={reading ? 'wifi' : status?.configured ? 'check' : status ? 'wifi' : 'info'} size={20}/>
      <div role="status" aria-busy={reading}>
        <strong dir="auto">{reading ? t('ui.7808adc50f5f') : proxySummary(status)}</strong>
        {!reading && selection && 'hasCredentials' in selection && selection.hasCredentials && <span>{t('androidProxy.auth')}</span>}
      </div>
      <button type="button" className="button outline small" aria-haspopup="dialog" onClick={onEdit}>
        {t('androidProxy.editRoute')}
      </button>
    </div>}
    <p className="env-hint">{t('androidProxy.changeHelp')}</p>
  </section>;
}
