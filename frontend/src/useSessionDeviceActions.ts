import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, KNOWN_ERRORS, type DeviceSession, type SessionEndReason, type User } from './api';
import { t } from './i18n';
import { lastLaunch } from './launch-preferences';
import { useNotifications } from './notifications';
import { can } from './permissions';
import { accessOf } from './share-api';

/** A recreated session inherits resource settings, never a choice to restore or keep RAM. */
function coldLaunchOptions(options: DeviceSession['launchOptions']) {
  if (!options) return;
  const { quickBoot, snapshots, snapshot, ...resources } = options;
  return resources;
}

export function useSessionDeviceActions({ sessionId, initialSession, user, onNotFound, onObserved, onUpdated }: {
  sessionId: string;
  initialSession?: DeviceSession;
  user: User;
  onNotFound: (id: string, reason?: SessionEndReason) => void;
  onObserved: (session: DeviceSession) => void;
  onUpdated: () => void;
}) {
  const [session, setPolledSession] = useState<DeviceSession | null>(initialSession?.id === sessionId ? initialSession : null);
  // A delayed command result must never unlock a session being revalidated.
  const setSession = useCallback((next: DeviceSession) =>
    setPolledSession(current => current?.recovering || next.id !== sessionId ? current : next), [sessionId]);
  const [sessionError, setSessionError] = useState('');
  const [busy, setBusy] = useState('');
  const [recreate, setRecreate] = useState<'idle' | 'ask' | 'busy'>('idle');
  const { notifyError } = useNotifications();
  const sessionRequest = useRef({ active: false, pending: false, missing: false });
  const recreation = useRef<{ sessionId: string; active: boolean } | null>(null);
  const recreatePermission = can(user, 'sessions.create') && can(user, 'sessions.stop');
  useEffect(() => {
    setRecreate('idle');
    return () => {
      if (recreation.current) recreation.current.active = false;
      recreation.current = null;
    };
  }, [sessionId, user.id, recreatePermission]);
  useEffect(() => {
    setBusy('');
  }, [sessionId]);
  const refresh = useCallback(async () => {
    const request = sessionRequest.current;
    if (!request.active || request.pending || request.missing) return;
    request.pending = true;
    try {
      const next = await api.session(sessionId);
      if (!request.active) return;
      if (next?.id !== sessionId) { setSessionError(t('ui.b9f61453dd3f')); return; }
      onObserved(next);
      setPolledSession(next); setSessionError('');
    } catch (error) {
      if (!request.active) return;
      if (error instanceof ApiError && error.status === 404) {
        // Releasing the old device is expected to make it disappear before its replacement exists.
        if (recreation.current?.active && recreation.current.sessionId === sessionId) return;
        request.missing = true;
        onNotFound(sessionId, error.sessionEndReason);
      } else setSessionError(error instanceof Error ? error.message : t('ui.b9f61453dd3f'));
    } finally { request.pending = false; }
  }, [sessionId, onNotFound, onObserved]);
  useEffect(() => {
    const request = { active: true, pending: false, missing: false };
    sessionRequest.current = request;
    setSessionError('');
    if (initialSession?.id === sessionId) onObserved(initialSession);
    else { setPolledSession(null); void refresh(); }
    return () => { request.active = false; };
  }, [refresh, initialSession, sessionId, onObserved]);
  const preparing = session?.status === 'starting' || !!session?.recovering;
  useEffect(() => {
    const timer = window.setInterval(() => void refresh(), preparing ? 1000 : 5000);
    return () => window.clearInterval(timer);
  }, [refresh, preparing]);

  const access = accessOf(session);
  const shared = access === 'view' || access === 'control';
  const canRecreate = Boolean(session && !session.recovering && !shared && recreatePermission && session.ownerId === user.id && session.status === 'running' && (!session.deviceKind || session.deviceKind === 'emulator'));
  const recreateSession = async () => {
    if (!session || !canRecreate || recreation.current?.active) return;
    const operation = { sessionId, active: true };
    recreation.current = operation;
    setRecreate('busy');
    try {
      await api.releaseSession(session.id);
      if (!operation.active) return;
      const saved = lastLaunch();
      const gpuMode = session.gpuMode ?? (saved.profileId === session.profileId ? saved.gpuMode : undefined);
      let created: DeviceSession | null = null;
      for (let attempt = 0; operation.active && attempt < 20 && !created; attempt++) {
        try { created = await api.createSession(session.hostId, session.profileId, session.adbKeyId ?? null, gpuMode, {}, coldLaunchOptions(session.launchOptions)); }
        catch (cause) {
          if (!operation.active) return;
          // The freed slot is handed back asynchronously; wait for it instead of failing.
          if (!(cause instanceof ApiError && cause.status === 409 && cause.message === KNOWN_ERRORS.no_free_slots)) throw cause;
          await new Promise(resolve => window.setTimeout(resolve, 1500));
        }
      }
      if (!operation.active) return;
      if (!created) throw new Error(t('ui.c5dfd40e013e'));
      // Keep the duplicate guard and old-session suppression until navigation commits.
      window.location.hash = '/session/' + encodeURIComponent(created.id);
    } catch (cause) {
      if (!operation.active) return;
      operation.active = false;
      recreation.current = null;
      setRecreate('idle');
      notifyError(t('ui.cdf3a4a1e59e'), cause);
    }
  };
  const toggleRotate = async (currentLandscape: boolean) => {
    if (!session || session.recovering || session.status !== 'running') return;
    const request = sessionRequest.current;
    setBusy('rotate');
    try {
      const next = await api.rotate(sessionId, currentLandscape ? 'portrait' : 'landscape');
      if (request.active) { setSession(next); onUpdated(); }
    } catch (error) { if (request.active) notifyError(t('ui.3b3e6c347bba'), error); }
    finally { if (request.active) setBusy(''); }
  };
  const toggleAudio = async (unlockAudio: () => void) => {
    if (!session || session.recovering || session.status !== 'running') return;
    const request = sessionRequest.current;
    if (!session.audioEnabled) unlockAudio();
    setBusy('audio');
    try {
      const next = await api.setAudio(sessionId, !session.audioEnabled);
      if (request.active) { setSession(next); onUpdated(); }
    } catch (error) { if (request.active) notifyError(t('ui.d778cc5cd6cc'), error); }
    finally { if (request.active) setBusy(''); }
  };
  const toggleNetwork = async () => {
    if (!session || session.recovering || session.status !== 'running') return;
    const request = sessionRequest.current;
    setBusy('network');
    try {
      const next = await api.setNetwork(sessionId, session.networkEnabled === false);
      if (request.active) { setSession(next); onUpdated(); }
    } catch (error) { if (request.active) notifyError(t('ui.eea79795f97a'), error); }
    finally { if (request.active) setBusy(''); }
  };
  return { session, sessionError, refresh, busy, recreate, setRecreate, canRecreate, recreateSession,
    toggleRotate, toggleAudio, toggleNetwork, setSession };
}
