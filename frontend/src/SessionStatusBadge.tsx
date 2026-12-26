import { t } from './i18n';
import type { DeviceSession } from './api';
import { ActivityIndicator } from './ActivityIndicator';

const LABELS: Record<DeviceSession['status'], string> = {
  get starting() { return t('ui.a207dbeaf97a'); }, get running() { return t('ui.0232a305412b'); }, get stopping() { return t('ui.546ea337315e'); }, get stopped() { return t('vd.stopped'); }, get error() { return t('ui.bf22dfeeba8b'); },
};
export function SessionStatusBadge({ status, label, recovering }: { status: DeviceSession['status']; label?: string; recovering?: boolean }) {
  const displayStatus = recovering ? 'starting' : status;
  const active = displayStatus === 'starting' || displayStatus === 'stopping';
  return <span className={`session-badge status-badge status-${displayStatus}`} role="status">
    <span className="session-status-icon" aria-hidden="true">{active ? <ActivityIndicator /> : <span className="status-dot" />}</span>
    {recovering ? t('session.recovering') : label ?? LABELS[status]}
  </span>;
}
