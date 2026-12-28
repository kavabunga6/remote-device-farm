import { useLayoutEffect, useRef, useState } from 'react';
import { t } from './i18n';
import { imagesApi, type BuildJob } from './images-api';
import { canCancelBuild } from './build-jobs';
import { useNotifications } from './notifications';
import { useAccess } from './permissions';
import { jobLabel } from './build-labels';

/** Keep each cancellation bound to the builder and job the operator saw. */
export function useBuildCancellation(builderId: string | undefined, onResult: (updated: BuildJob) => void) {
  const can = useAccess();
  const { notify, notifyError } = useNotifications();
  const inFlight = useRef(new Set<string>());
  const [pending, setPending] = useState(new Set<string>());
  useLayoutEffect(() => {
    const requests = new Set<string>();
    inFlight.current = requests;
    setPending(new Set());
    return () => { inFlight.current = new Set(); };
  }, [builderId]);

  const cancel = async (job: BuildJob, dialog?: HTMLElement | null) => {
    const requests = inFlight.current;
    if (!builderId || !can('images.build') || !canCancelBuild(job) || requests.has(job.id)) return;
    requests.add(job.id);
    setPending(new Set(requests));
    try {
      const { jobs } = await imagesApi.cancelBuild(job.id, builderId);
      if (inFlight.current !== requests) return;
      const updated = jobs.find(item => item.id === job.id);
      if (!updated) throw new Error(t('ui.5d1c2fcc73d8'));
      onResult(updated);
      notify({ kind: updated.state === 'cancelled' ? 'success' : 'info',
        title: updated.state === 'cancelled' ? t('ui.0823a590adb7') : updated.state === 'cancelling' ? t('ui.1baaacca93fa') : t('ui.2d863a886dbd'),
        message: updated.state === 'cancelling' ? t('ui.cea38c50910b') : jobLabel(updated),
        key: `image-cancel:${builderId}:${job.id}`, dialog });
    } catch (cause) {
      if (inFlight.current === requests) notifyError(t('ui.7b07a6c5a322'), cause, dialog);
    } finally {
      requests.delete(job.id);
      if (inFlight.current === requests) setPending(new Set(requests));
    }
  };
  return { pending, cancel };
}
