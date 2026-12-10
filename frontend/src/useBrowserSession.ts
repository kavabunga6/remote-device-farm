import { useEffect, useRef, useState } from 'react';
import { api, ApiError, type DeviceSession, type User } from './api';
import { BROWSER_KEYS, BROWSER_VIEWPORT_SCRIPT, BrowserDriverError, browserInput, browserRequest, browserUrl, browserViewportPoint, driverPath, type BrowserInput, type BrowserKey, type BrowserScreenPoint, type BrowserStatus } from './browser-api';
import { can } from './permissions';
import { t, type MessageKey } from './i18n';
import type { SessionPageProps } from './SessionPage';

export function browserOwner(session: DeviceSession, user: User): boolean {
  const access = (session as DeviceSession & { access?: string }).access;
  return session.deviceKind === 'browser' && access !== 'view' && access !== 'control'
    && (session.ownerId === user.id || can(user, 'sessions.manageAll'));
}
export function browserAccess(session: DeviceSession, user: User): boolean {
  return browserViewAccess(session, user) && session.capabilities?.includes('webdriver') === true
    && ['sessions.control', 'sessions.files', 'sessions.console'].every(permission => can(user, permission));
}

export function browserViewAccess(session: DeviceSession, user: User): boolean {
  return browserOwner(session, user) && can(user, 'sessions.view');
}

function deadline(session: DeviceSession): number {
  return Math.min(Infinity, ...[session.leaseExpiresAt, session.expiresAt, session.idleExpiresAt]
    .filter(value => value != null).map(value => Date.parse(value!) || -Infinity));
}
export function browserActive(session: DeviceSession | null): boolean {
  return session?.status === 'running' && deadline(session) > Date.now();
}

export function useBrowserSession(initialSession: DeviceSession, props: SessionPageProps, canInput: () => boolean = () => false) {
  const { sessionId, user } = props;
  const [session, setSession] = useState<DeviceSession | null>(initialSession);
  const [driver, setDriver] = useState('');
  const [closed, setClosed] = useState(false);
  const [currentUrl, setCurrentUrl] = useState('about:blank');
  const [viewReady, setViewReady] = useState(document.visibilityState === 'visible');
  const [videoEpoch, setVideoEpoch] = useState(0);
  const inputHealth = useRef(canInput); inputHealth.current = canInput;
  const [error, setError] = useState<MessageKey | null>(null);
  const [busy, setBusy] = useState(false);
  const [expired, setExpired] = useState(false);
  const callbacks = useRef(props); callbacks.current = props;
  const scope = JSON.stringify([sessionId, user.id, user.role, user.roleId, user.permissions]);
  const context = useRef({ scope, controller: new AbortController(), operation: null as AbortController | null,
    locked: false, pending: Promise.resolve(), driver: '', session: initialSession, visibleReady: true, visibility: 0 });

  function disconnect() { context.current.driver = ''; setDriver(''); setCurrentUrl('about:blank'); }
  function browserClosed() { disconnect(); setClosed(true); setError(null); }
  function fail(cause: unknown) {
    const state = context.current;
    if (((cause instanceof ApiError || cause instanceof BrowserDriverError) && [401, 403].includes(cause.status))
      || (cause instanceof ApiError && cause.status === 404)) {
      state.controller.abort(); disconnect(); setSession(null); setViewReady(false); setError('browser.unavailable');
      if (cause instanceof ApiError && cause.status === 404) callbacks.current.onNotFound(sessionId, cause.sessionEndReason);
    } else if (cause instanceof BrowserDriverError && cause.status === 404 && cause.code === 'invalid session id') {
      browserClosed();
    } else if (cause instanceof BrowserDriverError && (cause.status === 409 || cause.code === 'invalid session id')) {
      disconnect(); setError(cause.status === 409 ? 'browser.conflict' : 'browser.failed');
    } else setError('browser.failed');
  }
  function storeSession(fresh: DeviceSession) {
    const state = context.current;
    if (state.controller.signal.aborted) return false;
    if (fresh.id !== sessionId || fresh.deviceKind !== initialSession.deviceKind || !browserOwner(fresh, user)) throw new ApiError('', 403);
    state.session = fresh; setSession(fresh); setExpired(deadline(fresh) <= Date.now()); callbacks.current.onObserved(fresh);
    if (!browserActive(fresh) || !browserAccess(fresh, user)) { disconnect(); state.operation?.abort(); }
    return browserActive(fresh);
  }
  async function run(operation: (signal: AbortSignal, state: typeof context.current) => Promise<void>, foreground = true, queued = foreground): Promise<void> {
    const state = context.current;
    if (state.scope !== scope || state.controller.signal.aborted || !browserAccess(state.session, user)) return;
    if (!browserActive(state.session)) { disconnect(); return; }
    if (state.locked) {
      if (!queued) return;
      const visibility = state.visibility;
      if (foreground) setBusy(true);
      await state.pending;
      if (context.current !== state || state.controller.signal.aborted || state.visibility !== visibility) {
        if (foreground && context.current === state) setBusy(false);
        return;
      }
      return run(operation, foreground, queued);
    }
    state.locked = true;
    const controller = new AbortController(); state.operation = controller;
    const signal = AbortSignal.any([state.controller.signal, controller.signal]);
    let release!: () => void; state.pending = new Promise(resolve => { release = resolve; });
    if (foreground) { setBusy(true); setError(null); }
    try { await operation(signal, state); }
    catch (cause) { if (!signal.aborted && context.current === state) fail(cause); }
    finally {
      state.locked = false; state.operation = null; release();
      if (foreground && context.current === state && !state.controller.signal.aborted) setBusy(false);
    }
  }
  async function metadata(signal: AbortSignal, state: typeof context.current) {
    const visibility = state.visibility;
    const fresh = await api.session(sessionId, signal);
    if (signal.aborted) return false;
    const active = storeSession(fresh);
    if (visibility === state.visibility && document.visibilityState === 'visible') { state.visibleReady = true; setViewReady(true); }
    return active;
  }

  useEffect(() => {
    const state = { scope, controller: new AbortController(), operation: null as AbortController | null, locked: false,
      pending: Promise.resolve(), driver: '', session: initialSession, visibleReady: document.visibilityState === 'visible', visibility: 0 };
    context.current = state;
    setSession(initialSession); setDriver(''); setClosed(false); setCurrentUrl('about:blank'); setViewReady(state.visibleReady); setError(null); setBusy(false); setExpired(false);
    const clear = () => { state.controller.abort(); disconnect(); setSession(null); setViewReady(false); };
    window.addEventListener('rdf:unauthorized', clear);
    return () => { state.controller.abort(); window.removeEventListener('rdf:unauthorized', clear); };
  }, [scope]);
  useEffect(() => {
    try { storeSession(initialSession); } catch (cause) { fail(cause); }
  }, [scope, initialSession]);
  useEffect(() => {
    const state = context.current;
    if (!session || !browserOwner(session, user)) return;
    let timer: ReturnType<typeof setTimeout>;
    const expire = () => {
      if (context.current !== state || state.controller.signal.aborted) return;
      const remaining = deadline(state.session) - Date.now();
      if (remaining <= 0) { disconnect(); state.operation?.abort(); setBusy(false); setExpired(true); setError('browser.conflict'); }
      else if (Number.isFinite(remaining)) timer = setTimeout(expire, Math.min(remaining, 2_147_483_647));
    };
    expire();
    return () => clearTimeout(timer);
  }, [scope, session]);
  useEffect(() => {
    const state = context.current;
    let stopped = false, reading = false, timer: ReturnType<typeof setTimeout>;
    // Metadata must not wait for a stalled manual command.
    const refreshMetadata = async () => {
      if (reading || state.controller.signal.aborted || !browserOwner(state.session, user)) return;
      reading = true;
      try { await metadata(state.controller.signal, state); }
      catch (cause) { if (!stopped && !state.controller.signal.aborted) fail(cause); }
      finally { reading = false; }
    };
    const tick = async () => {
      if (document.visibilityState === 'visible') {
        await refreshMetadata();
        // A liveness probe must not delay authorization refreshes or create a driver.
        if (!stopped && state.driver) void run(async (signal, current) => {
          if (!controllable(current)) return;
          const id = current.driver;
          const status = await browserRequest<BrowserStatus>(sessionId, '/status', signal, 'GET', undefined, 3000);
          if (signal.aborted || current.driver !== id || !controllable(current)) return;
          if (status.farmBrowserClosed === true && status.farmController === 'manual') browserClosed();
          else if (status.farmController !== 'manual' || status.farmSessionId !== id) throw new BrowserDriverError(409);
        }, false);
      }
      if (!stopped) timer = setTimeout(() => void tick(), 3000);
    };
    const visibilityChanged = () => {
      state.visibility++; state.visibleReady = false; setViewReady(false); state.operation?.abort();
      if (!browserActive(state.session)) { disconnect(); state.operation?.abort(); }
      if (document.visibilityState === 'visible') void refreshMetadata();
    };
    timer = setTimeout(() => void tick(), 3000);
    document.addEventListener('visibilitychange', visibilityChanged);
    return () => { stopped = true; clearTimeout(timer); document.removeEventListener('visibilitychange', visibilityChanged); };
  }, [scope]);

  const connect = () => run(async (signal, state) => {
    if (state.driver || !await metadata(signal, state) || signal.aborted) return;
    const status = await browserRequest<BrowserStatus>(sessionId, '/status', signal);
    if (signal.aborted || !browserActive(state.session)) return;
    if (status.farmController === 'automation') throw new BrowserDriverError(409);
    let id: string;
    if (status.farmController === 'manual' && status.farmBrowserClosed !== true) {
      if (!status.farmSessionId) throw new Error();
      id = status.farmSessionId;
    } else {
      if ((status.farmController !== null && !(status.farmController === 'manual' && status.farmBrowserClosed === true)) || !status.ready) throw new Error();
      const created = await browserRequest<{ sessionId: string }>(sessionId, '/session', signal, 'POST', { capabilities: { alwaysMatch: {} } });
      id = created.sessionId;
    }
    driverPath(id, '');
    if (!signal.aborted && browserActive(state.session)) { state.driver = id; setDriver(id); await readUrl(signal, state); if (!signal.aborted) setClosed(false); }
  });
  const reconnectVideo = async () => {
    const state = context.current;
    if (state.scope !== scope || state.controller.signal.aborted || !browserViewAccess(state.session, user)) return;
    try {
      const active = await metadata(state.controller.signal, state);
      if (context.current === state && !state.controller.signal.aborted && active && state.visibleReady
        && document.visibilityState === 'visible' && browserViewAccess(state.session, user) && state.session.capabilities?.includes('video')) {
        setVideoEpoch(value => value + 1);
      }
    } catch (cause) { if (context.current === state && !state.controller.signal.aborted) fail(cause); }
  };
  const controllable = (state: typeof context.current) => state.driver && state.visibleReady && document.visibilityState === 'visible' && browserActive(state.session);

  async function readUrl(signal: AbortSignal, state: typeof context.current) {
    const value = await browserRequest<unknown>(sessionId, driverPath(state.driver, '/url'), signal);
    if (!signal.aborted && context.current === state && typeof value === 'string') {
      try { setCurrentUrl(browserUrl(value, false)); } catch { /* Do not expose credentials or non-web URLs. */ }
    }
  }

  const command = (path: string, body?: unknown) => run(async (signal, state) => {
    if (controllable(state)) {
      await browserRequest(sessionId, driverPath(state.driver, path), signal, 'POST', body);
      if (!signal.aborted && controllable(state)) await readUrl(signal, state);
    }
  });
  const navigate = (input: string) => {
    let url: string;
    try { url = browserUrl(input); } catch { setError('browser.invalidUrl'); return Promise.resolve(); }
    return command('/url', { url });
  };
  const input = (payload: BrowserInput, foreground = true, eligible: () => boolean = () => true) => run(async (signal, state) => {
    if (eligible() && controllable(state) && state.session.capabilities?.includes('video') && inputHealth.current()) await browserInput(sessionId, state.driver, payload, signal);
  }, foreground, true);
  const click = (point: { x: number; y: number }) => input({ kind: 'click', ...point });
  const nativeClick = (point: { x: number; y: number }) => input({ kind: 'click', ...point }, false);
  const scroll = (deltaY: number, desktop: BrowserScreenPoint = { x: 640, y: 360 }) => run(async (signal, state) => {
    if (!controllable(state) || !state.session.capabilities?.includes('video') || !inputHealth.current()) return;
    if (!Number.isInteger(deltaY) || Math.abs(deltaY) > 1000 || !deltaY || !Number.isInteger(desktop.x) || !Number.isInteger(desktop.y) ||
        desktop.x < 0 || desktop.x >= (desktop.width ?? 1280) || desktop.y < 0 || desktop.y >= (desktop.height ?? 720)) return;
    const visibility = state.visibility, end = Date.now() + 15_000;
    const metrics = await browserRequest<unknown>(sessionId, driverPath(state.driver, '/execute/sync'), signal, 'POST',
      { script: BROWSER_VIEWPORT_SCRIPT, args: [] }, 15_000);
    const point = browserViewportPoint(desktop, metrics), remaining = end - Date.now();
    if (!point || remaining < 1 || signal.aborted || visibility !== state.visibility || !controllable(state) || !inputHealth.current()) return;
    await browserRequest(sessionId, driverPath(state.driver, '/actions'), signal, 'POST', {
      actions: [{ type: 'wheel', id: 'manual-wheel', actions: [{ type: 'scroll', origin: 'viewport', ...point, deltaX: 0, deltaY, duration: 0 }] }],
    }, Math.min(15_000, remaining));
  }, false);
  const typeText = (text: string) => text ? input({ kind: 'text', text }) : Promise.resolve();
  const nativeText = (text: string, eligible?: () => boolean) => text ? input({ kind: 'text', text }, false, eligible) : Promise.resolve();
  const nativeKey = (key: BrowserKey, eligible?: () => boolean) => BROWSER_KEYS.includes(key) ? input({ kind: 'key', key }, false, eligible) : Promise.resolve();
  const page = (down: boolean) => input({ kind: 'key', key: down ? 'PageDown' : 'PageUp' });
  const pressKey = (key: BrowserKey) => BROWSER_KEYS.includes(key) ? input({ kind: 'key', key }) : Promise.resolve();
  return { session, active: !expired && browserActive(session), viewReady, videoEpoch, driver, closed, currentUrl, error: error ? t(error) : '', busy, connect, reconnectVideo, command, navigate, click, nativeClick, scroll, typeText, pressKey, nativeText, nativeKey, page };
}
