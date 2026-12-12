import { useCallback, useEffect, useRef, useState } from 'react';
import { api, apiRequest, ApiError, type DeviceSession } from './api';
import { can } from './permissions';
import type { LiveTouch } from './ios-live-touch';
import type { SessionPageProps } from './SessionPage';
import { useIosTouchTransport } from './useIosTouchTransport';

const INPUT_MAX_QUEUE_AGE_MS = 1500;
type Control = LiveTouch | { action: 'home' | 'settings' | 'rotate' } | { action: 'text'; text: string }
  | { action: 'tap'; x: number; y: number } | { action: 'swipe'; direction: string };

function active(session: DeviceSession) {
  return session.status === 'running' && [session.expiresAt, session.idleExpiresAt, session.leaseExpiresAt]
    .every(value => !value || Date.parse(value) > Date.now());
}

export type IosSessionProps = SessionPageProps & { initialSession: DeviceSession; freshLaunch?: boolean; onFreshLaunch?: () => void };

export function useIosSessionController(props: IosSessionProps) {
  const { sessionId, user } = props;
  const scope = JSON.stringify([sessionId, user.id, user.role, user.roleId, user.permissions]);
  const [session, setSession] = useState(props.initialSession);
  const preciseSwipe = useRef(false);
  const rotationHint = useRef<{ landscape: boolean; expires: number } | null>(null);
  const [liveTouch, setLiveTouch] = useState(false);
  const [connected, setConnected] = useState(false);
  const [connectionError, setConnectionError] = useState<'browser.conflict' | 'api.provider_unavailable' | null>(null);
  const [error, setError] = useState(false);
  const [visible, setVisible] = useState(document.visibilityState === 'visible');
  const [verified, setVerified] = useState(true);
  const inputQueue = useRef({ lifetime: new AbortController(), tail: Promise.resolve(false), size: 0 });
  const visibleEpoch = useRef(0);
  const discardInput = useCallback(() => {
    inputQueue.current.lifetime.abort();
    inputQueue.current = { lifetime: new AbortController(), tail: Promise.resolve(false), size: 0 };
  }, []);
  const callbacks = useRef(props); callbacks.current = props;
  const owner = session.ownerId === user.id || can(user, 'sessions.manageAll');
  const allowed = verified && owner && session.deviceKind === 'ios-simulator' && session.id === sessionId &&
    !['view', 'control'].includes(session.access ?? '') && can(user, 'sessions.view');
  const running = allowed && active(session);
  const manual = running && session.capabilities?.includes('touch') && can(user, 'sessions.control');
  const disabled = !manual || !visible || !connected;
  // Start the video and the authorized manual channel independently. The Mac
  // arbitrates ownership with WebDriver before accepting any touch events.
  useEffect(() => {
    if (!manual || !visible || (connected && (liveTouch || !preciseSwipe.current))) return;
    const lifetime = new AbortController();
    const delays = [1000, 3000, 8000];
    let timer: number, attempt = connected ? 1 : 0;
    setConnectionError(null);
    async function recover() {
      if (lifetime.signal.aborted) return;
      try {
        const response = await apiRequest<{ available: boolean; liveTouch?: boolean; preciseSwipe?: boolean }>(
          '/sessions/' + encodeURIComponent(sessionId) + '/ios/control',
          { method: 'POST', body: JSON.stringify({ action: 'connect' }), signal: lifetime.signal, timeoutMs: 245000 });
        if (lifetime.signal.aborted) return;
        if (response.available) {
          setConnectionError(null);
          setError(false);
          preciseSwipe.current = response.preciseSwipe === true;
          setLiveTouch(response.liveTouch === true);
          setConnected(true);
          if (!connected || response.liveTouch || !preciseSwipe.current) return;
        }
      } catch (cause) {
        if (lifetime.signal.aborted) return;
        if (cause instanceof ApiError && [401, 403, 404, 409].includes(cause.status)) {
          setConnectionError(cause.status === 409 ? 'browser.conflict' : 'api.provider_unavailable');
          setConnected(false); discardInput(); return;
        }
      }
      if (attempt >= delays.length && !connected) setConnectionError('api.provider_unavailable');
      // Keep the slower HTTP gestures available while the pointer service recovers.
      const delay = delays[attempt++] ?? (connected ? 30_000 : 10_000);
      timer = window.setTimeout(recover, delay);
    }
    timer = window.setTimeout(recover, connected ? delays[0] : 0);
    return () => { window.clearTimeout(timer); lifetime.abort(); };
  }, [scope, sessionId, manual, visible, connected, liveTouch, discardInput]);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    function clear() { setConnected(false); setLiveTouch(false); setVerified(false); discardInput(); }
    let request: AbortController | undefined;
    async function refresh() {
      clearTimeout(timer);
      request?.abort();
      const current = request = new AbortController();
      try {
        const fresh = await api.session(sessionId, current.signal);
        if (current.signal.aborted) return;
        if (fresh.id !== sessionId || fresh.deviceKind !== 'ios-simulator') { clear(); return; }
        setSession(fresh); setVerified(true); callbacks.current.onObserved(fresh);
        if (!active(fresh) || (fresh.ownerId !== user.id && !can(user, 'sessions.manageAll')) ||
            ['view', 'control'].includes(fresh.access ?? '') || !fresh.capabilities?.includes('touch')) {
          setConnected(false); discardInput();
        }
      } catch (cause) {
        if (current.signal.aborted) return;
        clear();
        if (cause instanceof ApiError && cause.status === 404) callbacks.current.onNotFound(sessionId, cause.sessionEndReason);
      } finally { if (!current.signal.aborted) timer = setTimeout(refresh, 3000); }
    }
    setConnected(false); setError(false);
    timer = setTimeout(refresh, 3000);
    const visibility = () => {
      const shown = document.visibilityState === 'visible';
      setVisible(shown);
      if (!shown) {
        visibleEpoch.current++;
        clearTimeout(timer);
        request?.abort();
        clear();
      } else void refresh();
    };
    const invalidate = () => { request?.abort(); clearTimeout(timer); clear(); };
    window.addEventListener('rdf:unauthorized', invalidate);
    window.addEventListener('online', refresh);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      request?.abort(); clearTimeout(timer); discardInput();
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('rdf:unauthorized', invalidate);
      window.removeEventListener('online', refresh);
    };
  }, [scope]);

  async function send(input: Control) {
    const queue = inputQueue.current;
    if (!manual || !visible || !active(session) || !connected) return false;
    if (queue.size >= 12) { setError(true); return false; }
    queue.size++;
    setError(false);
    const queuedAt = performance.now();
    const epoch = visibleEpoch.current;
    const signal = queue.lifetime.signal;
    queue.tail = queue.tail.then(async () => {
      if (signal.aborted || epoch !== visibleEpoch.current || document.hidden || !active(session)) return false;
      // A delayed gesture could now hit a different control on the simulator.
      if (performance.now() - queuedAt > INPUT_MAX_QUEUE_AGE_MS) return false;
      try {
        const result = await apiRequest<{ available: boolean; preciseSwipe?: boolean; liveTouch?: boolean; landscape?: boolean }>('/sessions/' + encodeURIComponent(sessionId) + '/ios/control',
          { method: 'POST', body: JSON.stringify(input), signal, timeoutMs: 18_000 });
        if (signal.aborted) return false;
        if (input.action === 'rotate') {
          setLiveTouch(result.liveTouch === true);
          rotationHint.current = typeof result.landscape === 'boolean' ? { landscape: result.landscape, expires: performance.now() + 15_000 } : null;
        }
        return result.available;
      } catch (cause) {
        if (!signal.aborted) {
          discardInput();
          setError(true);
          if (cause instanceof ApiError && [401, 403, 404, 409].includes(cause.status)) setConnected(false);
        }
        return false;
      }
    }).finally(() => {
      queue.size--;
    });
    return queue.tail;
  }
  useEffect(() => {
    if (props.freshLaunch && running) callbacks.current.onFreshLaunch?.();
  }, [props.freshLaunch, running]);

  const disableLiveTouch = useCallback(() => {
    discardInput();
    setLiveTouch(false);
    setConnected(false);
  }, [discardInput]);
  const socketTransport = useIosTouchTransport(sessionId, !disabled && liveTouch, disableLiveTouch, send);
  // A socket may become ready while the previous finger is still lifting
  // over HTTP. Keep the next gesture in that queue until it drains.
  const fingerTransport = () => inputQueue.current.size ? send : socketTransport();
  return { session, setSession, scope, allowed, running, visible, connected, manual, disabled, connectionError, error,
    rotationHint, preciseSwipe, send, fingerTransport: liveTouch ? fingerTransport : undefined };
}
