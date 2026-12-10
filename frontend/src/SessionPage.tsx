import { lazy, Suspense, useEffect, useState, type ComponentProps } from 'react';
import type { SessionView } from './SessionView';
import { api, ApiError, type DeviceSession } from './api';
import { t } from './i18n';

export type SessionPageProps = ComponentProps<typeof SessionView>;
const AndroidSessionView = lazy(() => import('./SessionView').then(module => ({ default: module.SessionView })));
const BrowserSessionView = lazy(() => import('./BrowserSessionView').then(module => ({ default: module.BrowserSessionView })));

const IosSessionView = lazy(() => import('./IosSessionView').then(module => ({ default: module.IosSessionView })));

export function SessionPage(props: SessionPageProps & { freshLaunch?: boolean; onFreshLaunch?: () => void }) {
  const { freshLaunch, onFreshLaunch, ...viewProps } = props;
  const { sessionId, user, onNotFound } = props;
  const [session, setSession] = useState<DeviceSession | null>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    setSession(null); setError(false);
    void api.session(sessionId, controller.signal).then(value => {
      if (!controller.signal.aborted) setSession(value);
    }).catch(cause => {
      if (controller.signal.aborted) return;
      setSession(null); setError(true);
      if (cause instanceof ApiError && cause.status === 404) onNotFound(sessionId, cause.sessionEndReason);
    });
    return () => controller.abort();
  }, [sessionId, user.id, onNotFound]);
  const loading = <div className="loading-box" role="status">{t('ui.f416ed081b69')}</div>;
  if (error) return <div className="banner-error" role="alert">{t('browser.unavailable')}</div>;
  if (!session || session.id !== sessionId) return loading;
  return <Suspense fallback={loading}>{session.deviceKind === 'browser'
    ? <BrowserSessionView {...viewProps} initialSession={session} freshBrowserLaunch={freshLaunch} onFreshBrowserLaunch={onFreshLaunch} />
    : session.deviceKind === 'ios-simulator'
      ? <IosSessionView {...viewProps} initialSession={session} freshLaunch={freshLaunch} onFreshLaunch={onFreshLaunch} />
    : !session.deviceKind || session.deviceKind === 'emulator' || session.deviceKind === 'usb-android'
      ? <AndroidSessionView {...viewProps} />
      : <section><p role="status">{t('browser.unsupported')}</p><button className="button" onClick={props.onBack}>{t('ui.8fbe9b75cbdf')}</button></section>}</Suspense>;
}
