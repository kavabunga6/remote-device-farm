import { useEffect, useRef } from 'react';
import type { LiveTouch } from './ios-live-touch';

export function useIosTouchTransport(sessionId: string, enabled: boolean, onUnavailable: () => void,
  fallback: (event: LiveTouch) => Promise<boolean>) {
  const touchSocket = useRef<WebSocket | null>(null);
  const lastTouch = useRef<LiveTouch | null>(null);
  const release = useRef(fallback);
  release.current = fallback;
  const reconnect = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const url = new URL('/api/sessions/' + encodeURIComponent(sessionId) + '/stream?transport=ios-touch&heartbeat=1', location.href);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    let socket: WebSocket | undefined;
    let timer: number | undefined;
    let failures = 0;
    let stopped = false;
    let legacy = false;

    function reset() {
      window.clearTimeout(timer);
      touchSocket.current = null;
      lastTouch.current = null;
      legacy = false;
      if (!socket) return;
      socket.onmessage = socket.onclose = socket.onerror = null;
      socket.close();
      socket = undefined;
    }
    function retry() {
      // Older servers cannot lift a lost finger on socket close. Issue only
      // its release through the same authenticated session, never a new down.
      const finger = legacy && lastTouch.current;
      reset();
      if (finger && !stopped) {
        const { gestureId, x, y } = finger;
        void release.current({ action: 'touch', phase: 'up', gestureId, x, y }).catch(() => {});
      }
      if (!stopped) timer = window.setTimeout(open, Math.min(5000, 250 * 2 ** Math.min(failures++, 5)));
    }
    function open() {
      if (stopped) return;
      try { socket = new WebSocket(url); } catch { retry(); return; }
      timer = window.setTimeout(retry, 4000);
      socket.onmessage = event => {
        if (!socket) return;
        if (event.data === 'ready' || event.data === 'ready:heartbeat') {
          legacy = event.data === 'ready';
          touchSocket.current = socket;
          failures = 0;
        } else if (event.data !== 'alive' || socket !== touchSocket.current) return;
        window.clearTimeout(timer);
        // Old servers only send "ready". Do not time them out on idle screens.
        if (event.data !== 'ready') timer = window.setTimeout(retry, 7500);
      };
      socket.onclose = event => {
        if ([1008, 1011, 4003].includes(event.code)) {
          reset();
          onUnavailable();
        } else retry();
      };
    }
    reconnect.current = retry;
    open();
    return () => { stopped = true; reconnect.current = null; reset(); };
  }, [sessionId, enabled, onUnavailable]);

  // A contact belongs to exactly one channel. Never replay a stale move on a
  // new socket. New gestures can still use the authenticated HTTP path.
  return function fingerTransport() {
    const socket = touchSocket.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) return fallback;
    return async (event: LiveTouch) => {
      if (socket !== touchSocket.current || socket.readyState !== WebSocket.OPEN) return false;
      if (socket.bufferedAmount > 8192) {
        reconnect.current?.();
        return false;
      }
      try { socket.send(JSON.stringify(event)); }
      catch { reconnect.current?.(); return false; }
      lastTouch.current = event.phase === 'up' ? null : event;
      return true;
    };
  };
}
