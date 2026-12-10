import { useEffect, useRef, useState } from 'react';
import { browserDevToolsApi, type BrowserDevToolsTarget } from './browser-devtools-api';

type Options = { sessionId: string; driverId: string; scope: string; enabled: boolean; visible: boolean; deskActive: boolean };
type View = { key: string; targets: BrowserDevToolsTarget[]; selectedTarget: string; frameUrl: string | null; loading: boolean; opening: boolean; error: boolean };
type Context = { key: string; closed: boolean; controller: AbortController; operation: AbortController | null; busy: boolean;
  targets: BrowserDevToolsTarget[]; selected: string; frameUrl: string | null };
const empty = (key: string): View => ({ key, targets: [], selectedTarget: '', frameUrl: null, loading: false, opening: false, error: false });

export function useBrowserDevTools(options: Options) {
  const key = JSON.stringify([options.scope, options.sessionId, options.driverId, options.enabled, options.visible, options.deskActive]);
  const latest = useRef({ ...options, key }); latest.current = { ...options, key };
  const current = useRef<Context | null>(null);
  const [state, setState] = useState<View>(empty(key));
  const alive = (context: Context) => current.current === context && !context.closed && !context.controller.signal.aborted
    && latest.current.key === context.key && latest.current.enabled && latest.current.visible && Boolean(latest.current.driverId);
  const cancel = (context: Context) => { context.operation?.abort(); context.operation = null; context.busy = false; };

  async function refreshFor(context: Context) {
    if (!alive(context) || context.busy) return;
    const snapshot = latest.current, operation = new AbortController(); context.operation = operation; context.busy = true; context.frameUrl = null;
    const signal = AbortSignal.any([operation.signal, context.controller.signal]);
    setState(value => ({ ...value, frameUrl: null, loading: true, opening: false, error: false }));
    try {
      const targets = await browserDevToolsApi.targets(snapshot.sessionId, snapshot.driverId, signal);
      if (!alive(context) || signal.aborted || context.operation !== operation) return;
      context.targets = targets;
      if (!targets.some(target => target.id === context.selected)) context.selected = '';
      setState({ ...empty(context.key), targets, selectedTarget: context.selected });
    } catch {
      if (alive(context) && !signal.aborted && context.operation === operation) setState({ ...empty(context.key), error: true });
    } finally { if (context.operation === operation) { context.operation = null; context.busy = false; } }
  }

  useEffect(() => {
    const context: Context = { key, closed: false, controller: new AbortController(), operation: null, busy: false, targets: [], selected: '', frameUrl: null };
    current.current = context; setState(empty(key));
    const clear = () => { context.closed = true; context.controller.abort(); cancel(context); if (current.current === context) setState(empty(key)); };
    window.addEventListener('rdf:unauthorized', clear);
    if (alive(context)) void refreshFor(context);
    return () => { context.closed = true; context.controller.abort(); cancel(context); window.removeEventListener('rdf:unauthorized', clear); };
  }, [key]);

  function select(targetId: string) {
    const context = current.current;
    if (!context || !alive(context) || !context.targets.some(target => target.id === targetId)) return;
    cancel(context); context.selected = targetId; context.frameUrl = null;
    setState({ ...empty(key), targets: context.targets, selectedTarget: targetId });
  }
  async function open() {
    const context = current.current;
    if (!context || !alive(context) || context.busy || !context.targets.some(target => target.id === context.selected)) return;
    const snapshot = latest.current, targetId = context.selected, operation = new AbortController(); context.operation = operation; context.busy = true; context.frameUrl = null;
    const signal = AbortSignal.any([operation.signal, context.controller.signal]);
    setState(value => ({ ...value, frameUrl: null, opening: true, error: false }));
    try {
      const frameUrl = await browserDevToolsApi.open(snapshot.sessionId, snapshot.driverId, targetId, signal, window.location.origin);
      if (!alive(context) || signal.aborted || context.operation !== operation || context.selected !== targetId) return;
      context.frameUrl = frameUrl; setState(value => ({ ...value, frameUrl, opening: false }));
    } catch {
      if (alive(context) && !signal.aborted && context.operation === operation) setState(value => ({ ...value, frameUrl: null, opening: false, error: true }));
    } finally { if (context.operation === operation) { context.operation = null; context.busy = false; } }
  }
  function closeFrame() {
    const context = current.current;
    if (!context) return;
    cancel(context); context.selected = ''; context.frameUrl = null;
    if (current.current === context) setState({ ...empty(key), targets: context.targets });
  }
  function frameFailed(frameUrl: string) {
    const context = current.current;
    if (!context || !alive(context) || context.frameUrl !== frameUrl) return;
    closeFrame(); setState(value => ({ ...value, error: true }));
  }
  return { ...(state.key === key && options.enabled && options.visible ? state : empty(key)), select, open, closeFrame, frameFailed,
    refresh: () => { const context = current.current; if (context) return refreshFor(context); } };
}
