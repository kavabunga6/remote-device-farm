import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { FeatureBoundary } from '../FeatureBoundary';
import { t } from '../i18n';

export const LogcatPanel = lazy(() => import('../LogcatPanel').then(module => ({ default: module.LogcatPanel })));
export const DeviceInfoPanel = lazy(() => import('../DeviceInfoPanel').then(module => ({ default: module.DeviceInfoPanel })));
export const EnvPanel = lazy(() => import('./EnvPanel').then(module => ({ default: module.EnvPanel })));
export const NetworkPanel = lazy(() => import('./NetworkPanel').then(module => ({ default: module.NetworkPanel })));
export const PerformancePanel = lazy(() => import('./PerformancePanel').then(module => ({ default: module.PerformancePanel })));
export const WebViewsPanel = lazy(() => import('./WebViewsPanel').then(module => ({ default: module.WebViewsPanel })));
export const AppsPanel = lazy(() => import('./AppsPanel').then(module => ({ default: module.AppsPanel })));

export const SessionArtifactsPanel = lazy(() => import('../SessionArtifactsPanel').then(module => ({ default: module.SessionArtifactsPanel })));

/** Keep visited tools mounted inside their stable Desk portal, even while hidden. */
export function SessionToolPanel({ id, active, children }: { id: string; active: boolean; children: ReactNode }) {
  const [visited, setVisited] = useState(active);
  if (active && !visited) setVisited(true);
  const placeholder = <div className="tool-content" id={'tool-panel-' + id} role="tabpanel" aria-labelledby={'tool-tab-' + id} hidden={!active}>
    {active && <div role="status" aria-live="polite" aria-busy="true">{t('ui.db491ef5033f')}</div>}
  </div>;
  return active || visited ? <FeatureBoundary><Suspense fallback={placeholder}>{children}</Suspense></FeatureBoundary> : placeholder;
}

/** The viewer needs this preference even before the environment UI is visited. */
export function useSessionTouchPreference(sessionId: string, enabled: boolean, onEnabled: (enabled: boolean) => void) {
  const cancelRead = useRef<(() => void) | null>(null);
  const invalidate = useCallback(() => cancelRead.current?.(), []);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let timer: number | undefined;
    let attempts = 0;
    const cancel = () => { cancelled = true; if (timer !== undefined) window.clearTimeout(timer); };
    cancelRead.current = cancel;
    const read = async () => {
      if (cancelled) return;
      try {
        const { loadEnv } = await import('../env-api');
        if (cancelled) return;
        const env = await loadEnv(sessionId);
        if (cancelled) return;
        if (env.showTouches != null) onEnabled(env.showTouches);
      } catch {
        if (!cancelled && ++attempts < 3) timer = window.setTimeout(() => void read(), attempts === 1 ? 1000 : 3000);
      }
    };
    queueMicrotask(() => void read());
    return cancel;
  }, [sessionId, enabled, onEnabled]);
  return invalidate;
}
