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

export function SessionProxyStatus({ sessionId, active, onEdit }: {
  sessionId: string; active: boolean; onEdit?: () => void;
}) {
  const [status, setStatus] = useState<ProxyStatus>();
  const [reading, setReading] = useState(true);
  const canRead = active && !!onEdit;
  useEffect(() => {
    if (!canRead) return;
    const controller = new AbortController();
    setReading(true);
    void proxyApi.read(sessionId, controller.signal).then(result => {
      if (!controller.signal.aborted) setStatus(result);
    }).catch(() => {
      if (!controller.signal.aborted) setStatus(undefined);
    }).finally(() => { if (!controller.signal.aborted) setReading(false); });
    return () => controller.abort();
  }, [sessionId, canRead]);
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
