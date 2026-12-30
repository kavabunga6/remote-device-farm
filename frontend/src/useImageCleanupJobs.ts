import { useCallback, useEffect, useRef, useState } from 'react';
import type { Host } from './api';
import { t } from './i18n';
import { cleanupError } from './ImageCleanupDetails';
import { imageManagementApi as api, type CleanupJob, type CleanupPlan } from './image-management-api';
import { useNotifications } from './notifications';

export type AcceptedCleanup = { id: string; plan: CleanupPlan };
const pending = (job: CleanupJob) => job.state === 'queued' || job.state === 'running';

export function useImageCleanupJobs(hosts: Host[], onSettled: (reloadNeeded: boolean) => void) {
  const { notify } = useNotifications();
  const [jobs, setJobs] = useState<CleanupJob[]>([]);
  const [show, setShow] = useState(false);
  const [disconnected, setDisconnected] = useState(false);
  const submitted = useRef(new Set<string>());
  const generation = useRef(0);
  const settled = useRef(onSettled);
  settled.current = onSettled;
  const running = jobs.filter(pending);
  const active = running.length > 0;
  const hadWork = useRef(false);
  const includesInventory = useRef(false);

  const refresh = useCallback(async (signal?: AbortSignal, withInventory = false) => {
    const current = ++generation.current;
    try {
      const result = await api.jobs(signal);
      if (current !== generation.current || signal?.aborted) return;
      includesInventory.current = withInventory;
      setDisconnected(false);
      setJobs(result.items);
    } catch (error) {
      if (current === generation.current && !signal?.aborted) setDisconnected(true);
      throw error;
    }
  }, []);

  function follow(accepted: AcceptedCleanup[]) {
    generation.current++;
    const queued: CleanupJob[] = accepted.map(({ id, plan }) => {
      submitted.current.add(id);
      return {
        id, tag: plan.tag, hostId: plan.hostId ?? null, scope: plan.scope,
        totalItems: plan.scope === 'cache' && !plan.tag ? plan.items.length : null,
        state: 'queued', stage: 'queued', automatic: false, errorCode: null,
        result: null, createdAt: new Date().toISOString(),
      };
    });
    setJobs(old => [...queued, ...old.filter(row => !queued.some(item => item.id === row.id))]);
    setShow(true);
    setDisconnected(false);
  }

  useEffect(() => {
    for (const job of jobs) {
      if (pending(job) || !submitted.current.delete(job.id)) continue;
      const name = hosts.find(host => host.id === job.hostId)?.name ?? job.hostId;
      notify({
        kind: job.state === 'failed' ? 'error' : 'success',
        title: job.state === 'failed' ? t('images.jobError') : job.result?.untagged
          ? t('images.tag.removed') : t('images.removedCount', { p0: job.result?.removed?.length ?? job.result?.deleted?.length ?? 0 }),
        message: [name, job.tag, '#' + job.id.slice(0, 8)].filter(Boolean).join(' · '),
        details: job.state === 'failed' ? cleanupError(job) : undefined,
      });
    }
  }, [jobs, hosts, notify]);

  // A checkpoint is tiny compared with Docker's image list. Poll it on its own
  // and read inventory once, strictly after the last operation has finished.
  useEffect(() => {
    if (!active) {
      if (hadWork.current) {
        hadWork.current = false;
        submitted.current.clear();
        setShow(false);
        settled.current(!includesInventory.current);
      }
      return;
    }
    hadWork.current = true;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      let delay = 1000;
      try { await refresh(controller.signal); }
      catch { delay = 3000; }
      if (!controller.signal.aborted) timer = setTimeout(poll, delay);
    };
    timer = setTimeout(poll, 350);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [active, refresh]);

  return { jobs, active, running, refresh, follow, show: show && active, setShow, disconnected };
}
