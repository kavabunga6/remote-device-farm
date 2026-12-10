import { useEffect, useRef, useState } from 'react';
import { resourceApi, requestIdentity, type Resource, type ResourceRequest, type ResourceSelector } from './resource-api';
import { notifyQueueChanged, QUEUE_SNAPSHOT_EVENT } from './queue-api';
import { t } from './i18n';

type RequestContext = { controller: AbortController; busy: boolean; cataloguePending: boolean; request: ResourceRequest | null };

export function useResourceRequest(onOpen: (id: string) => void, { enabled = true }: { enabled?: boolean } = {}) {
  const [resources, setResources] = useState<Resource[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [request, setRequest] = useState<ResourceRequest | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const scope = useRef<RequestContext | null>(null);
  const latestEnabled = useRef(enabled); latestEnabled.current = enabled;
  const identity = useRef(requestIdentity());
  const opening = useRef(onOpen); opening.current = onOpen;
  const cancelled = useRef(false);
  const opened = useRef('');
  const alive = (context: RequestContext) => scope.current === context && !context.controller.signal.aborted && latestEnabled.current;
  const accept = (context: RequestContext, next: ResourceRequest) => {
    if (!alive(context)) return;
    context.request = next;
    setRequest(next);
    if (!cancelled.current && next.state === 'assigned' && next.sessionId && opened.current !== next.sessionId) {
      opened.current = next.sessionId; opening.current(next.sessionId);
    }
  };
  const submitFor = async (context: RequestContext, selector: ResourceSelector) => {
    if (!alive(context) || context.busy || context.request) return;
    context.busy = true;
    setBusy(true); setError('');
    try { const next = await resourceApi.create({ selector }, identity.current(selector), context.controller.signal); if (alive(context)) { accept(context, next); notifyQueueChanged(); } }
    catch { if (alive(context)) setError(t('resources.failed')); }
    finally { context.busy = false; if (alive(context)) setBusy(false); }
  };
  const loadCatalogue = async (context: RequestContext) => {
    if (!alive(context) || context.cataloguePending || context.busy) return;
    context.cataloguePending = true; setLoading(true); setError('');
    try {
      const value = await resourceApi.catalogue(context.controller.signal);
      if (!alive(context)) return;
      setResources(value);
    } catch { if (alive(context)) setError(t('resources.failed')); }
    finally { context.cataloguePending = false; if (alive(context)) setLoading(false); }
  };
  useEffect(() => {
    const context: RequestContext = { controller: new AbortController(), busy: false, cataloguePending: false, request: null };
    scope.current = context;
    if (enabled) void loadCatalogue(context);
    const unauthorized = () => context.controller.abort();
    window.addEventListener('rdf:unauthorized', unauthorized);
    return () => { context.controller.abort(); window.removeEventListener('rdf:unauthorized', unauthorized); };
  }, [enabled]);
  useEffect(() => {
    const refresh = (event: Event) => {
      const context = scope.current;
      const current = context?.request;
      if (!current || !['waiting', 'assigning'].includes(current.state)) return;
      const next = (event as CustomEvent<ResourceRequest[]>).detail?.find(item => item.id === current.id);
      if (next && context && alive(context)) accept(context, next);
    };
    window.addEventListener(QUEUE_SNAPSHOT_EVENT, refresh);
    return () => window.removeEventListener(QUEUE_SNAPSHOT_EVENT, refresh);
  }, []);
  const submit = async (selector: ResourceSelector) => {
    if (scope.current) await submitFor(scope.current, selector);
  };
  const cancel = async () => {
    const context = scope.current;
    if (!context || !alive(context) || context.busy || !context.request) return;
    context.busy = true;
    const signal = context.controller.signal;
    cancelled.current = true; setCancelling(true); setBusy(true); setError('');
    try { const next = await resourceApi.cancel(context.request.id, signal); if (alive(context)) { accept(context, next); notifyQueueChanged(); } }
    catch { if (alive(context)) setError(t('resources.failed')); }
    finally { context.busy = false; if (alive(context)) setBusy(false); }
  };
  const retryCatalogue = () => {
    const context = scope.current;
    if (context && !context.request) void loadCatalogue(context);
  };
  return { resources, loading, busy, error, request, submit, cancel, cancelling, retryCatalogue, selectionChanged: (selector: ResourceSelector) => { identity.current(selector); } };
}
