import { t, type MessageKey } from './i18n';
import type { BuildJob } from './images-api';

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
