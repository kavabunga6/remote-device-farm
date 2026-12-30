import type { Host } from './api';
import { getLocale, t } from './i18n';
import { Icon } from './icons';
import { hostState, HOST_STATE_LABEL } from './host-availability';
import { NodeFreshness } from './NodeHealth';

type Props = {
  host: Host;
  now: number;
  busy?: boolean;
  onClose: () => void;
  onDiagnostics?: (trigger: HTMLButtonElement) => void;
};

export function NodeDialogHeader({ host, now, busy, onClose, onDiagnostics }: Props) {
  const state = hostState(host, now);
  const sample = host.metricsSampledAt && new Date(host.metricsSampledAt);
  return <header className="modal-top node-dialog-header">
    <div className="node-dialog-identity">
      <span className="node-title-icon"><Icon name={onDiagnostics ? 'server' : 'chart'} size={23} /></span>
      <div>
        <div className="node-dialog-title">
          <h2 id={onDiagnostics ? 'node-dialog-title' : 'node-diagnostics-title'}>{onDiagnostics ? host.name : t('ui.6f30534b8e4f')}</h2>
          <span className={'node-state ' + state}>{HOST_STATE_LABEL[state]}</span>
        </div>
        <div className="node-dialog-subtitle">
          <bdi>{onDiagnostics ? t('ui.bd8ca542a9bc') : host.name}</bdi>
          <bdi>{host.hostIp || t('ui.d5c7cab0b14d')}</bdi>
          <code>{host.id}</code>
          {!onDiagnostics && sample && Number.isFinite(sample.getTime())
            ? <time dateTime={host.metricsSampledAt}>{t('copy.NodeHealth.651a4f37', { p0: sample.toLocaleString(getLocale()) })}</time>
            : <NodeFreshness lastSeenAt={host.lastSeenAt} now={now} />}
        </div>
      </div>
    </div>
    <div className="node-header-actions">
      {onDiagnostics && <button className="button outline" type="button" aria-haspopup="dialog" disabled={busy}
        onClick={event => onDiagnostics(event.currentTarget)}>
        <Icon name="chart" size={17} />{t('ui.6f30534b8e4f')}
      </button>}
      <button type="button" className="icon-button" autoFocus={!onDiagnostics} onClick={onClose}
        aria-label={t('ui.a7a4033657e8')} disabled={busy}><Icon name="close" size={19} /></button>
    </div>
  </header>;
}
