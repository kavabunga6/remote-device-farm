import { ActivityIndicator } from './ActivityIndicator';
import { activeBuild } from './build-jobs';
import { jobLabel } from './build-labels';
import { Icon } from './icons';
import { t } from './i18n';
import type { BuildJob } from './images-api';
import { useAccess } from './permissions';

export function BuildStatus({ job, pending, unconfirmed, built, validated }: {
  job?: BuildJob; pending: boolean; unconfirmed: boolean; built?: boolean; validated?: boolean;
}) {
  const active = job && activeBuild(job);
  const unknown = active && unconfirmed;
  const label = pending ? t(job?.state === 'queued' ? 'ui.4ba8a8d87b3e' : 'ui.4046ae274af7')
    : unknown ? t('build.unknownStatus')
    : job && job.state !== 'done' ? jobLabel(job)
    : built || job ? t(validated ? 'ui.08f7f604ed9d' : 'ui.aebfbdcacbcf') : t('ui.7a6e3892843b');
  return <span className="emulator-catalog-state" data-unconfirmed={unknown || undefined} role="status" aria-live="polite">
    {(pending || active && job.state !== 'queued') && !unknown && <ActivityIndicator />}{label}
  </span>;
}

export function BuildCancelButton({ job, name, pending, disabled, onCancel }: {
  job: BuildJob; name: string; pending: boolean; disabled: boolean; onCancel: () => void;
}) {
  const can = useAccess();
  if (!can('images.build') || !activeBuild(job)) return null;
  const stopping = job.state === 'cancelling', queued = job.state === 'queued';
  const action = t(queued ? 'ui.7c47f7292ba4' : 'ui.3396400da0c4');
  return <button type="button" className="button outline small emulator-catalog-cancel" disabled={disabled || pending || stopping}
    aria-busy={pending || stopping} aria-label={t('copy.EmulatorCatalogDialog.470714fc', { p0: action, p1: name })} onClick={onCancel}>
    {pending || stopping ? <span className="mini-spinner" aria-hidden="true"/> : <Icon name={queued ? 'close' : 'stop'} size={14}/>}
    {stopping ? t('ui.5278f65bf45f') : action}
  </button>;
}

export function BuildProgress({ job }: { job: BuildJob }) {
  const percent = job.progress?.percent;
  if (job.state !== 'building' || percent == null || !Number.isFinite(percent) || percent < 0 || percent > 100) return null;
  return <div className="emulator-catalog-progress" role="progressbar" aria-label={t('catalog.downloadPercent', { p0: percent })}
    aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}><span style={{ width: percent + '%' }}/></div>;
}

export function BuildConnectionWarning({ now, contact }: { now: number; contact: number }) {
  return <div className="catalog-build-connection-warning" role="alert">
    <Icon name="alert" size={18}/><div><p>{t('build.connectionLost')}</p>
    <span>{t('catalog.lastContact', { p0: Math.max(0, Math.floor((now - contact) / 1000)) })}</span></div>
  </div>;
}
