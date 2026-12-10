import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, KNOWN_ERRORS, type DeviceSession, type SessionEndReason, type User } from './api';
import { t } from './i18n';
import { lastLaunch } from './launch-preferences';
import { useNotifications } from './notifications';
import { can } from './permissions';
import { accessOf } from './share-api';

export function useSessionDeviceActions({ sessionId, user, onNotFound, onObserved, onUpdated }: {
  sessionId: string;
  user: User;
  onNotFound: (id: string, reason?: SessionEndReason) => void;
  onObserved: (session: DeviceSession) => void;
  onUpdated: () => void;
}) {
  const [session, setSession] = useState<DeviceSession | null>(null);
  const [sessionError, setSessionError] = useState('');
  const [busy, setBusy] = useState('');
  const [recreate, setRecreate] = useState<'idle' | 'ask' | 'busy'>('idle');
  const [renaming, setRenaming] = useState(false);
  const [labelDraft, setLabelDraft] = useState('');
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
    setBusy(''); setRenaming(false); setLabelDraft('');
  }, [sessionId]);
  const refresh = useCallback(async () => {
    const request = sessionRequest.current;
    if (!request.active || request.pending || request.missing) return;
    request.pending = true;
    try {
      const next = await api.session(sessionId);
      if (!request.active) return;
      onObserved(next);
      setSession(next); setSessionError('');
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
    setSession(null); setSessionError(''); void refresh();
    const timer = window.setInterval(() => void refresh(), 5000);
    return () => { request.active = false; window.clearInterval(timer); };
  }, [refresh]);

  const access = accessOf(session);
  const shared = access === 'view' || access === 'control';
  const canRecreate = Boolean(session && !shared && recreatePermission && session.ownerId === user.id && session.status === 'running' && (!session.deviceKind || session.deviceKind === 'emulator'));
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
        try { created = await api.createSession(session.hostId, session.profileId, session.adbKeyId ?? null, gpuMode, {}, session.launchOptions); }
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
    if (!session) return;
    const request = sessionRequest.current;
    setBusy('rotate');
    try {
      const next = await api.rotate(sessionId, currentLandscape ? 'portrait' : 'landscape');
      if (request.active) { setSession(next); onUpdated(); }
    } catch (error) { if (request.active) notifyError(t('ui.3b3e6c347bba'), error); }
    finally { if (request.active) setBusy(''); }
  };
  const toggleAudio = async (unlockAudio: () => void) => {
    if (!session) return;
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
    if (!session) return;
    const request = sessionRequest.current;
    setBusy('network');
    try {
      const next = await api.setNetwork(sessionId, session.networkEnabled === false);
      if (request.active) { setSession(next); onUpdated(); }
    } catch (error) { if (request.active) notifyError(t('ui.eea79795f97a'), error); }
    finally { if (request.active) setBusy(''); }
  };
  const saveLabel = async () => {
    const request = sessionRequest.current;
    try {
      const next = await api.renameSession(sessionId, labelDraft.trim() || null);
      if (request.active) { setSession(next); setRenaming(false); onUpdated(); }
    } catch (error) { if (request.active) notifyError(t('ui.95a4589c92b0'), error); }
  };
  const extendSession = async () => {
    const request = sessionRequest.current;
    try {
      const next = await api.keepAlive(sessionId);
      if (request.active) setSession(next);
    } catch (error) { if (request.active) notifyError(t('ui.21178b2965ec'), error); }
  };
  return { session, sessionError, refresh, busy, recreate, setRecreate, canRecreate, recreateSession,
    toggleRotate, toggleAudio, toggleNetwork, renaming, setRenaming, labelDraft, setLabelDraft, saveLabel, extendSession };
}
