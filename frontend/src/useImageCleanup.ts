import { useEffect, useRef, useState } from 'react';
import { t } from './i18n';
import type { Host } from './api';
import { imageManagementApi as api, type CleanupPlan } from './image-management-api';
import { useNotifications } from './notifications';
import type { AcceptedCleanup } from './useImageCleanupJobs';
import type { CleanupWait } from './ImageCleanupProgress';

export function useImageCleanup(hosts: Host[], onAccepted: (jobs: AcceptedCleanup[]) => void) {
  const { notify } = useNotifications();
  const [plans, setPlans] = useState<CleanupPlan[] | null>(null);
  const [wait, setWait] = useState<CleanupWait | null>(null);
  const [dialogError, setDialogError] = useState('');
  const [previewError, setPreviewError] = useState('');
  const [changing, setChanging] = useState(false);
  const request = useRef<AbortController | null>(null);
  const sending = useRef(false);
  const busy = Boolean(wait || changing);
  const target = (hostId?: unknown) => hosts.find(h => h.id === hostId)?.name ?? String(hostId ?? '');
  const message = (error: unknown) => error instanceof Error ? error.message : t('images.error.unavailable');
  useEffect(() => () => request.current?.abort(), []);

  function close() {
    if (sending.current || changing) return;
    request.current?.abort();
    request.current = null;
    setWait(null);
    setPlans(null);
  }

  async function preview(input: Record<string, unknown>, all = false) {
    if (busy || request.current || sending.current) return;
    const controller = request.current = new AbortController();
    const selected = input.ids ?? input.digests;
    const name = input.scope === 'registry' ? t('images.tab.registry') : all ? t('images.allNodes') : target(input.hostId);
    setWait({ phase: 'preview', target: name, started: Date.now(), selected: Array.isArray(selected) ? selected.length : undefined });
    setPreviewError('');
    setDialogError('');
    try {
      const next: CleanupPlan[] = [];
      const queries = all ? hosts.filter(h => h.status === 'online').map(h => ({ ...input, hostId: h.id })) : [input];
      for (const query of queries) {
        controller.signal.throwIfAborted();
        next.push((await api.preview(query, controller.signal)).plan);
      }
      if (!controller.signal.aborted) setPlans(next);
    } catch (error) {
      if (!controller.signal.aborted) setPreviewError(message(error));
    } finally {
      if (request.current === controller) {
        request.current = null;
        setWait(null);
      }
    }
  }

  async function toggleProfiles(value: boolean) {
    if (!plans || busy) return;
    setPlans(plans.map(plan => ({ ...plan, removeProfiles: value })));
    setChanging(true);
    setDialogError('');
    try { setPlans(await Promise.all(plans.map(async plan => (await api.preview({ ...plan, removeProfiles: value })).plan))); }
    catch (error) { setDialogError(message(error)); }
    finally { setChanging(false); }
  }

  async function apply() {
    if (!plans || busy || sending.current || dialogError) return;
    const submitted: AcceptedCleanup[] = [];
    sending.current = true;
    try {
      const started = Date.now();
      for (const plan of plans.filter(plan => !plan.blocked && (plan.action === 'gc' || plan.items.length))) {
        setWait({ phase: 'submit', target: plan.scope === 'registry' ? t('images.tab.registry') : target(plan.hostId), started });
        const { id } = await api.enqueue(plan);
        submitted.push({ id, plan });
      }
      notify({ kind: 'info', title: t('images.requested') });
    } catch (error) {
      if (submitted.length) notify({ kind: 'error', title: t('images.partialSubmission') });
      else setDialogError(message(error));
    } finally {
      sending.current = false;
      setWait(null);
      if (submitted.length) {
        setPlans(null);
        onAccepted(submitted);
      }
    }
  }
  return { plans, wait, busy, close, preview, apply, toggleProfiles, dialogError, previewError, clearError: () => setPreviewError('') };
}
