import { useEffect, useState } from 'react';
import { ActivityIndicator } from './ActivityIndicator';
import { Icon } from './icons';
import { t } from './i18n';
import type { Host } from './api';
import type { CleanupJob } from './image-management-api';
import { useAdminDialog } from './useAdminDialog';
import './ImageCleanupProgress.css';

export type CleanupWait = {
  phase: 'preview' | 'submit';
  target: string;
  started: number;
  selected?: number;
};

type Props = {
  wait: CleanupWait | null;
  hosts: Host[];
  jobs: CleanupJob[];
  disconnected: boolean;
  onClose: () => void;
};

function elapsed(started: number, now: number) {
  const secs = Math.max(0, Math.floor((now - started) / 1000));
  return Math.floor(secs / 60) + ':' + String(secs % 60).padStart(2, '0');
}

export function cleanupStage(job: CleanupJob) {
  if (job.state === 'queued') return t('images.job.queued');
  if (job.tag) return t('images.progress.untag');
  if (job.scope === 'cache') return t('images.progress.delete');
  switch (job.stage) {
    case 'draining': return t('images.stage.draining');
    case 'deleting': return t('images.stage.deleting');
    case 'collecting': return t('images.stage.collecting');
    default: return t('images.stage.queued');
  }
}

function ProgressRow({ name, stage, now, started, job, selected }: {
  name: string; stage: string; now: number; started: number; job?: CleanupJob; selected?: number;
}) {
  const total = job?.totalItems ?? 0;
  const count = job?.result?.removed?.length ?? 0;
  const measured = total > 0 && count <= total && job?.scope === 'cache' && !job.tag;
  return <div className="image-progress-row">
    <div className="image-progress-meta">
      <strong>{name}</strong>
      {job && <code dir="ltr">#{job.id.slice(0, 8)}</code>}
      {Number.isFinite(started) && <span className="image-progress-time" dir="ltr" role="timer">{elapsed(started, now)}</span>}
    </div>
    {job?.tag && <code dir="ltr">{job.tag}</code>}
    <div className="image-progress-stage" role="status">
      <ActivityIndicator /><span>{stage}</span>
      {measured ? <strong>{t('images.progress.count', { p0: count, p1: total })}</strong>
        : selected ? <strong>{t('images.progress.selected', { p0: selected })}</strong> : null}
    </div>
    <progress aria-label={stage} value={measured ? count : undefined} max={measured ? total : 1} />
  </div>;
}

export function ImageCleanupProgress({ wait, hosts, jobs, disconnected, onClose }: Props) {
  const sending = wait?.phase === 'submit';
  const ref = useAdminDialog(true, sending, onClose);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return <div className="modal-backdrop" onMouseDown={event => {
    if (!sending && event.target === event.currentTarget) onClose();
  }}>
    <div className="modal image-cleanup-dialog image-progress-dialog" ref={ref} tabIndex={-1}
      role="dialog" aria-modal="true" aria-labelledby="image-progress-title">
      <header>
        <h2 id="image-progress-title">{t('images.progress.title')}</h2>
        <button type="button" className="icon-button" disabled={sending} onClick={onClose} aria-label={t('images.close')}>
          <Icon name="close" size={18} />
        </button>
      </header>
      <div className="image-dialog-body">
        {wait ? <ProgressRow name={wait.target} stage={t(sending ? 'images.progress.submit' : 'images.progress.check')}
          started={wait.started} now={now} selected={wait.selected} />
          : jobs.map(job => <ProgressRow key={job.id} name={job.scope === 'registry' ? t('images.tab.registry')
            : hosts.find(h => h.id === job.hostId)?.name ?? job.hostId ?? t('images.tab.cache')}
            job={job} stage={cleanupStage(job)} started={Date.parse(job.createdAt)} now={now} />)}
        {!wait && disconnected && <div role="alert" className="inline-error">{t('images.progress.retry')}</div>}
        {!sending && <p>{t(wait ? 'images.progress.review' : 'images.progress.continue')}</p>}
      </div>
      {!sending && <footer><button type="button" className="button outline" onClick={onClose}>
        {t(wait ? 'images.cancel' : 'images.progress.hide')}
      </button></footer>}
    </div>
  </div>;
}
