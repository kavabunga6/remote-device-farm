import { useMemo, useRef, useState } from 'react';
import { applyBuildUpdate, buildQueue, newlyRecordedBuild } from './build-jobs';
import { BuildCancelButton, BuildConnectionWarning, BuildProgress, BuildStatus } from './BuildJobControls';
import { BuildJobDetails } from './BuildJobDetails';
import { Icon } from './icons';
import { t } from './i18n';
import type { BuildSnapshot } from './images-api';
import { imageDisplay } from './ManagedImageDetails';
import { useBuildCancellation } from './useBuildCancellation';
import { useBuildMonitor } from './useBuildMonitor';
import './ImageBuildList.css';

export function ImageBuildList({ paused, refresh, onPublished }: {
  paused: boolean; refresh: number; onPublished: () => void;
}) {
  const [snapshot, setSnapshot] = useState<BuildSnapshot | null>(null);
  const builder = snapshot?.builder;
  const [expanded, setExpanded] = useState<string | null>(null);
  const revision = useRef(0);
  const queue = useMemo(() => buildQueue(snapshot?.jobs ?? []), [snapshot]);
  const monitor = useBuildMonitor(paused ? undefined : { refresh }, queue.jobs.length > 0, revision, next => {
    if (newlyRecordedBuild(snapshot, next)) onPublished();
    if (builder?.id !== next.builder?.id) setExpanded(null);
    setSnapshot(next);
  });
  const cancellation = useBuildCancellation(builder?.id, updated => {
    revision.current++;
    monitor.confirmed();
    setSnapshot(previous => previous && { ...previous, jobs: applyBuildUpdate(previous.jobs, updated) });
  });

  if (paused) return null;
  if (!builder || !queue.jobs.length) return monitor.failed ? <div className="image-builds-unavailable" role="status">
    <Icon name="alert" size={16}/><span>{t('build.statusUnavailable')}</span>
  </div> : null;

  return <section className="image-builds" aria-labelledby="image-builds-title">
    <header>
      <h2 id="image-builds-title">{t('build.active')} <span>{queue.jobs.length}</span></h2>
      <span className="image-builder"><Icon name="server" size={15}/>{builder.name}</span>
    </header>
    {monitor.unconfirmed && <BuildConnectionWarning contact={monitor.contact} now={monitor.now}/>}
    <ul key={builder.id}>{queue.jobs.map(job => {
      const { name, metadata } = imageDisplay(job);
      const pending = cancellation.pending.has(job.id);
      const position = queue.positions.get(job.id);
      return <li key={job.id} data-state={job.state}>
        <div className="image-build-name" title={job.package}>
          <strong>{name}</strong>{metadata && <span>{metadata}</span>}
        </div>
        <div className="image-build-status">
          <BuildStatus job={job} pending={pending} unconfirmed={monitor.unconfirmed}/>
          {position && <span>{t('build.queuePosition', { position })}</span>}
        </div>
        <BuildCancelButton job={job} name={metadata ? name + ' · ' + metadata : name} pending={pending}
          disabled={monitor.unconfirmed} onCancel={() => void cancellation.cancel(job)}/>
        {!pending && !monitor.unconfirmed && <BuildProgress job={job}/>}
        {!position && <BuildJobDetails job={job} builderId={builder.id} now={monitor.now} unconfirmed={monitor.unconfirmed}
          expanded={expanded === job.id} onExpanded={open => setExpanded(open ? job.id : null)} queuePosition={0}/>}
      </li>;
    })}</ul>
  </section>;
}
