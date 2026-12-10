import { lazy, useEffect, useState } from 'react';
import type { DeviceSession } from './api';
import type { SessionPageProps } from './SessionPage';
import { browserPoint, webdriverPath } from './browser-api';
import { browserAccess, browserOwner, browserViewAccess, useBrowserSession } from './useBrowserSession';
import { useBrowserStream } from './useBrowserStream';
import { useBrowserWheel } from './useBrowserWheel';
import { useBrowserKeyboard } from './useBrowserKeyboard';
import { browserLabel } from './browser-label';
import { can } from './permissions';
import { t } from './i18n';
import { Icon } from './icons';
import { useSessionWorkspaceMode } from './useSessionWorkspace';
import { BrowserDevTools } from './BrowserDevTools';

import { ResourceWorkspace } from './ResourceWorkspace';
import type { WorkspaceToolTab } from './WorkspaceToolTabs';

const BROWSER_TOOL_IDS = ['browser-devtools', 'browser-controls', 'browser-artifacts', 'browser-webdriver'] as const;
const ArtifactsPanel = lazy(() => import('./SessionArtifactsPanel').then(module => ({ default: module.SessionArtifactsPanel })));

export function BrowserSessionView(props: SessionPageProps & { initialSession: DeviceSession; freshBrowserLaunch?: boolean; onFreshBrowserLaunch?: () => void }) {
  const deviceLabel = t('devices.kind.browser');
  const layoutId = 'browser:desktop';
  const browser = useBrowserSession(props.initialSession, props, () => stream.isHealthy());
  const [text, setText] = useState('');
  const [copyError, setCopyError] = useState(false);
  const { session, driver, busy, error } = browser;
  const allowed = session && browserViewAccess(session, props.user);
  const manual = allowed && browserAccess(session, props.user);
  const scope = JSON.stringify([props.sessionId, props.user.id, props.user.role, props.user.roleId, props.user.permissions]);
  const videoAllowed = Boolean(allowed && browser.active && browser.viewReady && session?.capabilities?.includes('video'));
  const stream = useBrowserStream(props.sessionId, videoAllowed,
    JSON.stringify([props.user.id, props.user.role, props.user.roleId, props.user.permissions]), browser.videoEpoch);
  const canRelease = session && session.id === props.sessionId && browserOwner(session, props.user) && can(props.user, 'sessions.stop');
  const connected = Boolean(manual && browser.active && driver);
  useEffect(() => {
    if (!props.freshBrowserLaunch || !props.onFreshBrowserLaunch || !manual || !browser.active || !browser.viewReady || busy) return;
    let cancelled = false;
    // Strict Effects can clean up the first setup before this explicit launch
    // intent is consumed. Opening an existing lease never enters this path.
    queueMicrotask(() => {
      if (cancelled) return;
      props.onFreshBrowserLaunch?.();
      if (!driver) void browser.connect();
    });
    return () => { cancelled = true; };
  }, [props.freshBrowserLaunch, props.onFreshBrowserLaunch, manual, browser.active, browser.viewReady, busy, driver, browser.connect]);
  useEffect(() => {
    setText(''); setCopyError(false);
  }, [scope, manual, browser.active, connected]);
  const disabled = !connected || busy;
  const inputDisabled = disabled || stream.status !== 'live' || !stream.isHealthy();
  useBrowserWheel(stream.canvasRef, !inputDisabled, stream.isHealthy, browser.scroll, scope);
  const endpoint = new URL('/api' + webdriverPath(props.sessionId), window.location.origin).href;
  const mode = useSessionWorkspaceMode({ userId: props.user.id, sessionId: props.sessionId, shared: !allowed });
  const deskActive = Boolean(allowed && mode.deskActive);
  const keyboard = useBrowserKeyboard({ enabled: !inputDisabled, healthy: stream.isHealthy,
    text: browser.nativeText, key: browser.nativeKey, scope, deskActive });
  const devtoolsAvailable = Boolean(manual && session.capabilities?.includes('devtools'));
  const [devtoolsPortalEpoch, setDevtoolsPortalEpoch] = useState(0);
  const artifactAccess = Boolean(allowed && browserOwner(session, props.user) && can(props.user, 'sessions.view'));
  const toolTabs: WorkspaceToolTab[] = [
    ...(devtoolsAvailable ? [{ id: 'browser-devtools' as const, label: t('browser.devtools.title') }] : []),
    ...(manual ? [{ id: 'browser-controls' as const, label: t('browser.controls.title') }] : []),
    ...(artifactAccess ? [{ id: 'browser-artifacts' as const, label: t('artifacts.title') }] : []),
    ...(manual ? [{ id: 'browser-webdriver' as const, label: t('browser.endpoint') }] : []),
  ];

  return <ResourceWorkspace userId={props.user.id} sessionId={props.sessionId} session={session} allowed={!!allowed}
    scope={scope} layoutId={layoutId} aspect={16 / 9} deviceLabel={deviceLabel} mode={mode}
    title={session && browserOwner(session, props.user) ? browserLabel(session) : deviceLabel}
    onBack={props.onBack} onRelease={canRelease ? () => props.onRelease(session!) : undefined}
    screenBusy={stream.status === 'connecting'} toolTabs={toolTabs} toolIds={BROWSER_TOOL_IDS}
    contextLossTab="browser-devtools" onContextLoss={host => {
      const frame = host.querySelector('iframe');
      if (frame) { frame.setAttribute('src', 'about:blank'); setDevtoolsPortalEpoch(epoch => epoch + 1); }
    }}
    toolbar={<>
              <div className="browser-viewer-status"><span className="browser-mode" role="status">{t(connected ? 'browser.connected' : 'browser.readOnly')}</span><p className="browser-stream-status" role={stream.status === 'failed' || stream.status === 'unsupported' ? 'alert' : 'status'}>{t(`browser.stream.${stream.status}`)} {stream.status === 'live' && t('browser.stream.fps', { fps: stream.fps })}</p></div>
              {manual && !connected && !browser.closed && <button type="button" className="button primary browser-connect" aria-describedby="browser-connection-help" disabled={busy || !browser.active} onClick={() => void browser.connect()}><Icon name="play" size={16}/>{t('browser.connect')}</button>}
    </>}
    notices={<>
              {manual && !connected && !browser.closed && <p className="browser-connection" id="browser-connection-help">{t('browser.disconnected')} {t('browser.observation')}</p>}
              {error && <p className="banner-error" role="alert">{error}</p>}
              {videoAllowed && (stream.status === 'disconnected' || stream.status === 'failed') && <button type="button" className="button outline browser-reconnect" onClick={() => void browser.reconnectVideo()}>{t('ui.2de34a1774f6')}</button>}
    </>}
    renderScreen={() => <>
      <button type="button" className="browser-video" disabled={inputDisabled} aria-label={t('browser.screen')} {...keyboard} onClick={event => {
              if (event.detail === 0) return;
              event.currentTarget.focus({ preventScroll: true });
              const canvas = stream.canvasRef.current!;
              const point = browserPoint(event.clientX, event.clientY, canvas.getBoundingClientRect(), canvas.width, canvas.height);
              if (point) void browser.nativeClick(point);
            }}><canvas ref={stream.canvasRef} width={1280} height={720} aria-label={t('browser.screen')} /></button>
              {browser.closed && <div className="browser-closed" role="status" aria-labelledby="browser-closed-title">
                <h2 id="browser-closed-title">{t('browser.closed.title')}</h2><p>{t('browser.closed.body')}</p>
                {manual && <button type="button" className="button primary browser-reopen" disabled={busy || !browser.active} onClick={() => void browser.connect()}><Icon name="play" size={16}/>{t('browser.closed.open')}</button>}
              </div>}
    </>}
    renderTools={(tools, deskActive) => <>
          {tools.render('browser-devtools', <BrowserDevTools sessionId={props.sessionId} driverId={driver} scope={JSON.stringify([scope, devtoolsPortalEpoch])}
            enabled={Boolean(devtoolsAvailable && connected && browser.viewReady && !browser.closed)} visible={devtoolsAvailable} deskActive={deskActive}
            onClose={() => tools.returnToTabs('browser-devtools')}/>) }
          {tools.render('browser-controls', <div className="browser-tools-content">
              <form className="browser-text" autoComplete="off" onSubmit={event => { event.preventDefault(); const value = text; setText(''); void browser.typeText(value); }}>
                <label><span>{t('browser.text')}</span><input type="text" value={text} maxLength={1000} autoComplete="off" disabled={inputDisabled} onChange={event => setText(event.target.value)} /></label>
                <button type="submit" className="button outline" disabled={(inputDisabled) || !text}>{t('browser.send')}<Icon name="arrowRight" size={16}/></button>
              </form><div className="browser-screen-controls">
                {(['Enter','Tab','Backspace','Escape'] as const).map(key => <button key={key} type="button" className="button outline" disabled={inputDisabled} onClick={() => void browser.pressKey(key)}>{t(({ Enter:'browser.enter',Tab:'browser.tab',Backspace:'browser.backspace',Escape:'browser.escape' } as const)[key])}</button>)}
              </div></div>)}
          {tools.render('browser-artifacts', <ArtifactsPanel sessionId={props.sessionId} ownerId={session!.ownerId} user={props.user}
            activeVideo={browser.active && session?.capabilities?.includes('video')}/>)}
          {tools.render('browser-webdriver', <div className="browser-tools-content"><footer className="browser-endpoint"><label><span>{t('browser.endpoint')}</span><input readOnly dir="ltr" value={endpoint} onFocus={event => event.target.select()} /></label>
                <button type="button" className="button outline" onClick={() => { void Promise.resolve().then(() => navigator.clipboard.writeText(endpoint)).then(() => setCopyError(false)).catch(() => setCopyError(true)); }}><Icon name="copy" size={16}/>{t('browser.copy')}</button>
                <p>{t('browser.exclusive')}</p><p>{t('browser.token')}</p>{copyError && <p role="alert">{t('browser.failed')}</p>}
              </footer></div>)}
    </>}/>;
}
