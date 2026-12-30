import { CacheTagPreview } from './CacheTag';
import { getLocale, t } from './i18n';
import type { CleanupJob, CleanupPlan, ManagedImage } from './image-management-api';
import { imageDisplay } from './registry-images';
import { imageKey, ImageProtection } from './ManagedImageDetails';

export function layerSize(value: number) {
  const units = ['byte', 'kilobyte', 'megabyte', 'gigabyte', 'terabyte'];
  const index = Math.min(units.length - 1, Math.floor(Math.log2(Math.max(1, value)) / 10));
  return new Intl.NumberFormat(getLocale(), { style: 'unit', unit: units[index], maximumFractionDigits: 1 }).format(value / 1024 ** index);
}

export function CleanupPlanDetails({ plan }: { plan: CleanupPlan }) {
  if (plan.action === 'untag' && plan.tag && plan.items[0]) return <CacheTagPreview item={plan.items[0]} tag={plan.tag} />;
  const selected = plan.items.filter(item => !item.intermediate);
  const parents = plan.items.filter(item => item.intermediate);
  const delta = plan.scope === 'cache' && plan.items.length && plan.items.every(item => item.addedBytes != null)
    ? plan.items.reduce((total, item) => total + item.addedBytes!, 0) : null;
  const row = (item: ManagedImage) => <div key={imageKey(item)}>
    <strong>{imageDisplay(item).name}</strong><code dir="ltr">{imageKey(item)}</code>
    {item.blockers.length > 0 && <ImageProtection item={item} />}
  </div>;
  return <>
    <span>{t('images.planCount', { p0: plan.items.length })}</span>
    {plan.blocked && <p className="inline-error">{t('images.blocked')}</p>}
    {delta != null && <p className="image-added-size">{t('images.addedLayers', { p0: layerSize(delta) })}</p>}
    {selected.map(row)}
    {!!parents.length && <details className="image-parent-list">
      <summary>{t('images.intermediateCount', { p0: parents.length })}</summary>
      {parents.map(row)}
    </details>}
  </>;
}

export function cleanupError(job: CleanupJob) {
  switch (job.errorCode) {
    case 'changed': case 'protected': case 'offline': case 'interrupted': case 'partial': case 'tagUnconfirmed':
      return t(`images.error.${job.errorCode}`);
    default: return t('images.error.cleanup_failed');
  }
}

function Receipt({ ids, label }: { ids: string[]; label: string }) {
  return <details className="image-job-receipt">
    <summary>{label}</summary>
    {ids.map(id => <code key={id} dir="ltr">{id}</code>)}
  </details>;
}

export function CleanupResult({ job }: { job: CleanupJob }) {
  const removed = job.result?.removed ?? job.result?.deleted ?? [];
  const failed = job.result?.failed ?? [];
  const pending = ['queued', 'running'].includes(job.state);
  const count = t('images.removedCount', { p0: removed.length });
  return <>
    {job.tag && <code dir="ltr" className="image-job-tag">{job.tag}</code>}
    {job.result?.untagged && <span>{t('images.tag.removed')}</span>}
    {job.errorCode && <><span>{t('images.jobError')}</span><small>{cleanupError(job)}</small></>}
    {pending && <span className="image-note">{t('images.resultPending')}</span>}
    {removed.length ? <Receipt ids={removed} label={count}/> : !pending && !job.errorCode && !job.result?.untagged && count}
    {!!failed.length && <Receipt ids={failed} label={t('images.unconfirmedCount', { p0: failed.length })}/>}
  </>;
}
