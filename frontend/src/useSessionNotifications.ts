import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type DeviceSession, type SessionEndReason, type User } from './api';
import type { Route } from './app-routes';
import { t } from './i18n';
import { useNotifications } from './notifications';
import { can } from './permissions';
import { queueApi, type AppNotification as BackgroundNotification } from './queue-api';
import { useNotificationPoller } from './useNotificationPoller';

type SessionOutcome = Pick<BackgroundNotification, 'title' | 'body'> & { kind: 'session.failed' | 'session.released' };

const timeoutMessage = {
  idle: 'ui.6ea83344f1f4',
  max_lifetime: 'ui.e3a9a5793787',
  lease_expired: 'ui.971c9f65dca8',
} as const satisfies Record<SessionEndReason, Parameters<typeof t>[0]>;

async function savedSessionOutcome(owner: string, id: string, signal: AbortSignal): Promise<SessionOutcome | undefined> {
  const { ownerId, devices } = await api.savedSessions(signal);
  // A similar name, a prior run, or a replaced cookie is not evidence that this disk was kept.
  if (ownerId === owner && devices.some(item => item.state === 'off' && item.persistent === true &&
    item.sessionId === null && item.requestId === id)) {
    return { kind: 'session.released', title: t('ui.9e0fc6a80c8f'), body: t('session.savedAfterStop') };
  }
}

function isSessionOutcome(item: BackgroundNotification): item is BackgroundNotification & SessionOutcome {
  return item.kind === 'session.failed' || item.kind === 'session.released';
}

// Sign-out clears cached outcomes synchronously, before the next account can load.
export function useSessionNotificationState() {
  const [missingSession, setMissingSession] = useState<{ id: string; reason?: SessionEndReason } | null>(null);
  const sessionOutcomes = useRef(new Map<string, SessionOutcome>());
  const reset = useCallback(() => {
    sessionOutcomes.current.clear();
    setMissingSession(null);
  }, []);
  return { missingSession, setMissingSession, sessionOutcomes, reset };
}

export function useSessionNotifications(user: User | null, page: Route['page'], state: ReturnType<typeof useSessionNotificationState>) {
  const { missingSession, setMissingSession, sessionOutcomes } = state;
  const { notify } = useNotifications();
  const observedSessions = useRef(new Map<string, DeviceSession['status']>());
  const readyNotified = useRef(new Set<string>());
  const observeSession = useCallback((session: DeviceSession) => {
    // Keep an outstanding startup notification until the device is actually usable.
    if (session.recovering && session.status === 'running') return;
    const previous = observedSessions.current.get(session.id);
    observedSessions.current.set(session.id, session.status);
    if (previous !== 'starting' || session.status !== 'running' || session.ownerId !== user?.id || readyNotified.current.has(session.id)) return;
    readyNotified.current.add(session.id);
    notify({ kind: 'success', title: t('ui.ad0b444760b8'), message: t('ui.1f5dac083811', { p0: session.id.slice(0, 8), p1: session.label || session.profileName || t('ui.dba20ab53801') }), key: `session-ready:${session.id}` });
  }, [notify, user?.id]);
  useEffect(() => {
    observedSessions.current.clear();
    readyNotified.current.clear();
    sessionOutcomes.current.clear();
  }, [user?.id, sessionOutcomes]);

  const canOpenSessionLog = can(user, 'logs.view');
  const notifySessionOutcome = useCallback((id: string, outcome: SessionOutcome) => {
    const failed = outcome.kind === 'session.failed';
    const published = notify({
      kind: failed ? 'error' : 'info', title: outcome.title, message: outcome.body,
      messagePrefix: t('ui.71565c75af24', { p0: id.slice(0, 8) }), key: `session-outcome:${id}`,
      ...(failed && canOpenSessionLog ? { action: { href: '#/admin/journal?tab=logs&session=' + encodeURIComponent(id), label: t('ui.7c3975084b6a') } } : {}),
    });
    if (!published) return;
    sessionOutcomes.current.delete(id);
    sessionOutcomes.current.set(id, outcome);
    if (sessionOutcomes.current.size > 100) sessionOutcomes.current.delete(sessionOutcomes.current.keys().next().value!);
  }, [notify, canOpenSessionLog, sessionOutcomes]);
  const notifyBackground = useCallback((item: BackgroundNotification) => {
    if (item.kind === 'session.ready' && item.sessionId && readyNotified.current.has(item.sessionId)) return;
    if (item.sessionId && isSessionOutcome(item)) {
      if (item.kind !== 'session.released' || sessionOutcomes.current.get(item.sessionId)?.kind !== 'session.released') {
        notifySessionOutcome(item.sessionId, item);
      }
      return;
    }
    const published = notify({
      kind: item.kind === 'session.failed' || item.kind === 'device.quarantined' ? 'error'
        : item.kind === 'session.ready' || item.kind === 'queue.assigned' ? 'success' : 'info',
      title: item.title,
      messagePrefix: item.sessionId ? t('ui.71565c75af24', { p0: item.sessionId.slice(0, 8) }) : undefined,
      message: item.body,
      key: item.kind === 'session.ready' && item.sessionId ? `session-ready:${item.sessionId}` : `background:${item.id}`,
    });
    if (!published || !item.sessionId) return;
    if (item.kind === 'session.ready') readyNotified.current.add(item.sessionId);
  }, [notify, notifySessionOutcome, sessionOutcomes]);
  useNotificationPoller(user?.id, notifyBackground);

  useEffect(() => {
    if (page !== 'overview' || !missingSession) return;
    // Effects run after the Home page has committed; the toast survives SessionView unmounting.
    const { id, reason } = missingSession;
    const finish = (outcome?: SessionOutcome) => {
      if (outcome) notifySessionOutcome(id, outcome);
      else notify({ kind: 'error', title: t('ui.275e64a58684'), message: t('ui.71565c75af24', { p0: id.slice(0, 8) }), key: `session-outcome:${id}` });
      setMissingSession(null);
    };
    if (reason) {
      finish({ kind: 'session.released', title: t('ui.9e0fc6a80c8f'), body: t(timeoutMessage[reason]) });
      return;
    }
    const cached = sessionOutcomes.current.get(id);
    if (cached) { finish(cached); return; }
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]);
    const owner = user?.id;
    void (async () => {
      const feed = await queueApi.notifications(signal).catch(() => undefined);
      if (controller.signal.aborted) return;
      const outcome = sessionOutcomes.current.get(id) ?? feed?.notifications.filter(isSessionOutcome).find(item => item.sessionId === id);
      const saved = !outcome && owner && !signal.aborted
        ? await savedSessionOutcome(owner, id, signal).catch(() => undefined) : undefined;
      if (!controller.signal.aborted) finish(sessionOutcomes.current.get(id) ?? outcome ?? saved);
    })();
    return () => controller.abort();
  }, [page, missingSession, notify, notifySessionOutcome, sessionOutcomes, setMissingSession, user?.id]);

  function markStarting(id: string) {
    observedSessions.current.set(id, 'starting');
  }
  return { observeSession, markStarting };
}
