import { localizeText, t, type MessageKey } from './i18n';
import type { BuildJob } from './images-api';

const BUILD_ERRORS = new Set([
  'build_disk_reserve', 'build_memory_reserve', 'build_host_pressure', 'build_metrics_unavailable',
  'build_worker_unavailable', 'build_cache_ownership', 'build_cleanup_failed', 'build_busy',
  'build_interrupted', 'build_cancelled',
]);

export function buildError(job: BuildJob) {
  return job.errorCode && BUILD_ERRORS.has(job.errorCode)
    ? t(('images.error.' + job.errorCode) as MessageKey)
    : localizeText(job.error ?? '');
}

export function jobLabel(job: BuildJob): string {
  if (job.state === 'queued') return t('ui.b22a2454bd69');
  if (job.state === 'validating') return t('ui.1cea37d373ed');
  if (job.state === 'pushing') return t('ui.cc1d788a5fae');
  if (job.state === 'cancelling') return t('ui.546ea337315e');
  if (job.state === 'cancelled') return t('ui.0823a590adb7');
  if (job.state === 'failed') return t('ui.9641c283e58a');
  if (job.state === 'done') return t('ui.aebfbdcacbcf');
  if (job.stage) return t(('build.stage.' + job.stage) as MessageKey);
  const step = job.progress?.steps ? t('ui.146ce47d22f0', { p0: job.progress.step, p1: job.progress.steps }) : t('ui.af2e97ea3bd5');
  return step + (job.progress?.percent != null ? t('ui.83b6a4e2fc3f', { p0: job.progress.percent }) : '');
}
