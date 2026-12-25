import { lazy, Suspense, useEffect, useState } from 'react';
import { api, ApiError, type DeviceSession, type Profile, type SessionEndReason, type User } from './api';
import { t } from './i18n';

export type SessionPageProps = {
  sessionId: string;
  user: User;
  profiles: Profile[];
  onBack: () => void;
  onNotFound: (id: string, reason?: SessionEndReason) => void;
  onRelease: (session: DeviceSession) => void;
  onKill?: (session: DeviceSession) => void;
  onObserved: (session: DeviceSession) => void;
  onUpdated: () => void;
};
const AndroidSessionView = lazy(() => import('./SessionView').then(module => ({ default: module.SessionView })));
export function SessionPage(props: SessionPageProps) {
  const { sessionId, user, onNotFound } = props;
  const [session, setSession] = useState<DeviceSession | null>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setSession(null); setError('');
    void api.session(sessionId, controller.signal).then(value => {
      if (controller.signal.aborted) return;
      if (value?.id !== sessionId) setError(t('ui.b9f61453dd3f'));
      else setSession(value);
    }).catch(cause => {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 404) onNotFound(sessionId, cause.sessionEndReason);
      else setError(cause instanceof ApiError ? cause.message : t('ui.b9f61453dd3f'));
    });
    return () => controller.abort();
  }, [sessionId, user.id, onNotFound, attempt]);
  const loading = <div className="loading-box" role="status">{t('ui.f416ed081b69')}</div>;
  if (error) return <div className="banner-error" role="alert"><span>{error}</span>
    <button type="button" onClick={() => setAttempt(value => value + 1)}>{t('ui.5189135a6110')}</button></div>;
  if (!session || session.id !== sessionId) return loading;
  return <Suspense fallback={loading}><AndroidSessionView {...props} initialSession={session} /></Suspense>;
}
