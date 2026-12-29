import { useEffect, useRef, useState, type MutableRefObject } from 'react';
import { activeBuild, validBuildSnapshot, waitingForReceipt } from './build-jobs';
import { imagesApi, type BuildSnapshot } from './images-api';

const activeInterval = 4000, idleInterval = 20_000;

/** The catalog watches known jobs. The Images page also discovers builds started elsewhere. */
export function useBuildMonitor(target: { builderId: string } | { refresh: number } | undefined, active: boolean,
  revision: MutableRefObject<number>, onSnapshot: (snapshot: BuildSnapshot) => void) {
  const hostId = target && 'builderId' in target ? target.builderId : undefined;
  const discoveryRefresh = target && 'refresh' in target ? target.refresh : undefined;
  const receive = useRef(onSnapshot); receive.current = onSnapshot;
  const [now, setNow] = useState(Date.now), [contact, setContact] = useState(Date.now), [failed, setFailed] = useState(false);
  const watching = Boolean(hostId && active) || discoveryRefresh !== undefined;
  const confirmed = () => { const at = Date.now(); setContact(at); setNow(at); setFailed(false); };

  useEffect(() => {
    if (!watching || !active) return;
    const clock = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(clock);
  }, [watching, active]);

  useEffect(() => {
    if (!watching) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let receiptChecks = 0;
    const poll = async () => {
      const sentAtRevision = revision.current;
      let interval = activeInterval;
      try {
        const next = await imagesApi.buildJobs(hostId, controller.signal);
        if (controller.signal.aborted) return;
        if (sentAtRevision === revision.current) {
          if (!validBuildSnapshot(next, hostId)) throw Error('invalid_build_snapshot');
          confirmed();
          receive.current(next);
          if (discoveryRefresh !== undefined) {
            const running = next.jobs.some(activeBuild);
            if (running || !waitingForReceipt(next)) receiptChecks = 0;
            else receiptChecks++;
            // An unimportable historical job must not keep an idle page polling rapidly.
            if (!running && (!receiptChecks || receiptChecks > 5)) interval = idleInterval;
          }
        }
      } catch {
        if (controller.signal.aborted) return;
        if (sentAtRevision === revision.current) setFailed(true);
      }
      // A cancellation supersedes any GET already in flight. Read again before trusting the queue.
      if (!controller.signal.aborted) timer = setTimeout(poll, sentAtRevision === revision.current ? interval : 0);
    };
    if (discoveryRefresh !== undefined) void poll();
    else timer = setTimeout(poll, activeInterval);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [hostId, watching, revision, discoveryRefresh]);

  return { now, contact, failed, unconfirmed: active && (failed || now - contact > idleInterval), confirmed };
}
