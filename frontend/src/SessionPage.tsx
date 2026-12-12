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
const BrowserSessionView = lazy(() => import('./BrowserSessionView').then(module => ({ default: module.BrowserSessionView })));

const IosSessionView = lazy(() => import('./IosSessionView').then(module => ({ default: module.IosSessionView })));

export function SessionPage(props: SessionPageProps & { freshLaunch?: boolean; onFreshLaunch?: () => void }) {
  const { freshLaunch, onFreshLaunch, ...viewProps } = props;
  const { sessionId, user, onNotFound } = props;
  const [session, setSession] = useState<DeviceSession | null>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setSession(null); setError('');
    void api.session(sessionId, controller.signal).then(value => {
      if (!controller.signal.aborted) setSession(value);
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
  return <Suspense fallback={loading}>{session.deviceKind === 'browser'
    ? <BrowserSessionView {...viewProps} initialSession={session} freshBrowserLaunch={freshLaunch} onFreshBrowserLaunch={onFreshLaunch} />
    : session.deviceKind === 'ios-simulator'
      ? <IosSessionView {...viewProps} initialSession={session} freshLaunch={freshLaunch} onFreshLaunch={onFreshLaunch} />
    : !session.deviceKind || session.deviceKind === 'emulator' || session.deviceKind === 'usb-android'
      ? <AndroidSessionView {...viewProps} />
      : <section><p role="status">{t('browser.unsupported')}</p><button className="button" onClick={props.onBack}>{t('ui.8fbe9b75cbdf')}</button></section>}</Suspense>;
}
