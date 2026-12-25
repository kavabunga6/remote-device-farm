import type { DeviceSession } from './api';
import { t } from './i18n';
import { Icon } from './icons';
import type { StreamStatus } from './useSessionStream';

type Props = {
  session: DeviceSession | null;
  status: StreamStatus;
  error?: string;
  reconnect: () => void;
};

export function AndroidStreamPlaceholder({ session, status, error, reconnect }: Props) {
  const failed = session && (session.status === 'error' ||
    (session.error && (session.status === 'stopping' || session.status === 'stopped')));
  if (failed) {
    return <div className="stream-placeholder">
      <div className="placeholder-device"><Icon name="alert" size={34}/></div>
      <h3>{t('ui.f70ff6228697')}</h3>
      <p>{session.error || t('ui.2a05b00bc38f')}</p>
    </div>;
  }
  if (status === 'live') return null;
  const connecting = status === 'connecting';
  const title = connecting ? t('ui.bd77b9fa4fd6') : status === 'unsupported' ? t('ui.3a6ec360f375') : t('ui.fb3ce9cae1e8');
  return <div className="stream-placeholder">
    <div className="placeholder-device"><Icon name="phone" size={38}/></div>
    <h3>{title}</h3>
    <p>{error || t('ui.ebcb4d3177c6')}</p>
    {!connecting && <button className="button ghost-light" onClick={reconnect}>
      <Icon name="refresh" size={16}/>{t('ui.2de34a1774f6')}
    </button>}
  </div>;
}
