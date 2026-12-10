import { lazy, useEffect, useRef, useState } from 'react';
import { api, apiRequest, ApiError, type DeviceSession } from './api';
import { can } from './permissions';
import { t } from './i18n';
import { Icon } from './icons';
import { DeviceControl, DeviceControlRail, useDeviceControlsPosition } from './DeviceControls';
import { DeviceTextInput } from './DeviceTextInput';
import type { SessionPageProps } from './SessionPage';
import { ResourceWorkspace } from './ResourceWorkspace';
import { useSessionWorkspaceMode } from './useSessionWorkspace';
import { IosSimulatorScreen } from './IosSimulatorScreen';
import { StreamFpsToggle } from './StreamFps';
import { IosAppsPanel } from './IosAppsPanel';
import { IosInspector } from './IosInspector';
import { IosCrashes } from './IosCrashes';
import { IosDeviceLog } from './IosDeviceLog';
import './IosSession.css';

const Artifacts = lazy(() => import('./SessionArtifactsPanel').then(m => ({ default: m.SessionArtifactsPanel })));
const toolIds = ['ios-apps', 'ios-information', 'ios-logs', 'ios-inspector', 'ios-crashes', 'ios-artifacts'] as const;
type Control = { action: 'connect' | 'home' | 'settings' | 'rotate' } | { action: 'text'; text: string }
  | { action: 'tap'; x: number; y: number } | { action: 'swipe'; direction: string };

function active(session: DeviceSession) {
  return session.status === 'running' && [session.expiresAt, session.idleExpiresAt, session.leaseExpiresAt]
    .every(value => !value || Date.parse(value) > Date.now());
}

export function IosSessionView(props: SessionPageProps & { initialSession: DeviceSession; freshLaunch?: boolean; onFreshLaunch?: () => void }) {
  const { sessionId, user } = props;
  const scope = JSON.stringify([sessionId, user.id, user.role, user.roleId, user.permissions]);
  const [session, setSession] = useState(props.initialSession);
  const [connected, setConnected] = useState(false);
  const [muted, setMuted] = useState(true);
  const [showFps, setShowFps] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [visible, setVisible] = useState(document.visibilityState === 'visible');
  const [verified, setVerified] = useState(true);
  const placement = useDeviceControlsPosition(user.id, 'ios:simulator', 'left');
  const command = useRef<AbortController | null>(null);
  const callbacks = useRef(props); callbacks.current = props;
  const owner = session.ownerId === user.id || can(user, 'sessions.manageAll');
  const allowed = verified && owner && session.deviceKind === 'ios-simulator' && session.id === sessionId &&
    !['view', 'control'].includes(session.access ?? '') && can(user, 'sessions.view');
  const running = allowed && active(session);
  const manual = running && session.capabilities?.includes('touch') && can(user, 'sessions.control');
  const disabled = !manual || !visible || !connected || busy;
  const mode = useSessionWorkspaceMode({ userId: user.id, sessionId, shared: !allowed });

  useEffect(() => {
    const lifetime = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    function clear() { setConnected(false); setVerified(false); command.current?.abort(); }
    async function refresh() {
      try {
        const fresh = await api.session(sessionId, lifetime.signal);
        if (lifetime.signal.aborted) return;
        if (fresh.id !== sessionId || fresh.deviceKind !== 'ios-simulator') { clear(); return; }
        setSession(fresh); setVerified(true); callbacks.current.onObserved(fresh);
        if (!active(fresh)) { setConnected(false); command.current?.abort(); }
      } catch (cause) {
        if (lifetime.signal.aborted) return;
        clear();
        if (cause instanceof ApiError && cause.status === 404) callbacks.current.onNotFound(sessionId, cause.sessionEndReason);
      } finally { if (!lifetime.signal.aborted) timer = setTimeout(refresh, 3000); }
    }
    setConnected(false); setError(false);
    timer = setTimeout(refresh, 3000);
    const visibility = () => setVisible(document.visibilityState === 'visible');
    window.addEventListener('rdf:unauthorized', clear);
    document.addEventListener('visibilitychange', visibility);
    return () => { lifetime.abort(); clearTimeout(timer); command.current?.abort();
      document.removeEventListener('visibilitychange', visibility); window.removeEventListener('rdf:unauthorized', clear); };
  }, [scope]);

  async function send(input: Control) {
    if (!manual || !visible || !active(session) || command.current || (input.action !== 'connect' && !connected)) return false;
    const controller = new AbortController(); command.current = controller; setError(false); setBusy(true);
    try {
      const result = await apiRequest<{ available: boolean }>('/sessions/' + encodeURIComponent(sessionId) + '/ios/control',
        { method: 'POST', body: JSON.stringify(input), signal: controller.signal, timeoutMs: input.action === 'connect' ? 245_000 : 18_000 });
      if (controller.signal.aborted) return false;
      setConnected(result.available);
      return result.available;
    } catch (cause) {
      if (!controller.signal.aborted) {
        setError(true);
        if (cause instanceof ApiError && [401, 403, 404, 409].includes(cause.status)) setConnected(false);
      }
      return false;
    } finally { if (command.current === controller) { command.current = null; setBusy(false); } }
  }
  useEffect(() => {
    if (!props.freshLaunch || !manual || !visible) return;
    let cancelled = false;
    queueMicrotask(() => { if (!cancelled) { props.onFreshLaunch?.(); void send({ action: 'connect' }); } });
    return () => { cancelled = true; };
  }, [props.freshLaunch, manual, visible, scope]);

  const label = t('devices.kind.iosSimulator');
  const video = Boolean(running && session.capabilities?.includes('video'));
  const apps = manual && can(user, 'sessions.files') && session.capabilities?.includes('install');
  const inspect = manual && can(user, 'sessions.console') && session.capabilities?.includes('ui');
  const crashes = running && can(user, 'sessions.files') && can(user, 'sessions.console') && session.capabilities?.includes('crash-reports');
  const toolTabs = [
    ...(apps ? [{ id: 'ios-apps', label: t('ui.39c4b42c8d11') }] : []),
    { id: 'ios-information', label: t('ui.1ad70005bb4e') },
    ...(running && session.capabilities?.includes('logs') && can(user, 'sessions.console') ? [{ id: 'ios-logs', label: t('artifacts.kind.log') }] : []),
    ...(inspect ? [{ id: 'ios-inspector', label: t('ios.inspector') }] : []),
    ...(crashes ? [{ id: 'ios-crashes', label: t('ios.crashes') }] : []),
    { id: 'ios-artifacts', label: t('artifacts.title') },
  ];
  return <ResourceWorkspace userId={user.id} sessionId={sessionId} session={session} allowed={allowed} scope={scope}
    layoutId="ios:simulator" className="ios-session" aspect={9 / 19.5} deviceLabel={label} title={label} mode={mode}
    onBack={props.onBack} onRelease={allowed && can(user, 'sessions.stop') ? () => props.onRelease(session) : undefined}
    toolIds={toolIds} toolTabs={toolTabs} toolbar={<>
      <div className="browser-viewer-status" role="status">{t(connected && manual ? 'browser.connected' : manual && busy ? 'ui.752829a478a6' : 'browser.readOnly')}</div>
      {video && <StreamFpsToggle enabled={showFps} onToggle={() => setShowFps(value => !value)}/>}
      {manual && !connected && <button className="button primary ios-connect" disabled={busy} onClick={() => void send({ action: 'connect' })}>{t('browser.connect')}</button>}
    </>} notices={error && <p className="banner-error" role="alert">{t('api.provider_unavailable')}</p>}
    renderScreen={shown => <div className="ios-device-view viewer-panel" data-controls-edge={placement.edge}>
      <DeviceControlRail placement={placement}>
        {manual && <div className="control-group">
          <DeviceControl icon="home" label={t('ui.f6e01d413ff6')} disabled={disabled} onClick={() => void send({ action: 'home' })}/>
          <DeviceControl icon="gear" label={t('ui.985b5e0f2ccf')} disabled={disabled} onClick={() => void send({ action: 'settings' })}/>
          {session.capabilities?.includes('rotate') && <DeviceControl icon="rotate" label={t('ui.4bfe24c8f020')} disabled={disabled} onClick={() => void send({ action: 'rotate' })}/>}
          {session.capabilities?.includes('keys') && <DeviceTextInput key={scope + connected} active={shown && visible && connected}
            canSend={!disabled} onSend={text => send({ action: 'text', text })}/>}
        </div>}
        {running && <div className="control-group">
          {video && session.capabilities?.includes('audio') && <DeviceControl icon={muted ? 'volumeOff' : 'volume'}
            label={t(muted ? 'ui.e94b876c3606' : 'ui.3a8735ac215d')} aria-pressed={!muted} onClick={() => setMuted(value => !value)}/>}
          {session.capabilities?.includes('screenshot') && <a className="device-control" aria-label={t('mcp.screenshot.title')} title={t('mcp.screenshot.title')}
            href={'/api/sessions/' + encodeURIComponent(sessionId) + '/screenshot'} download="simulator.png"><Icon name="camera"/></a>}
        </div>}
      </DeviceControlRail>
      <IosSimulatorScreen sessionId={sessionId} muted={muted} live={video} showFps={showFps}
        active={Boolean(shown && visible && running && (video || session.capabilities?.includes('screenshot')))}
        connected={Boolean(connected && manual)} onGesture={g => void send('direction' in g ? { action: 'swipe', ...g } : { action: 'tap', ...g })}/>
    </div>}
    renderTools={tools => <>
      {tools.render('ios-apps', <IosAppsPanel key={scope} sessionId={sessionId} enabled={Boolean(apps && connected)}/>)}
      {tools.render('ios-information', <dl className="browser-tools-content ios-session-info">
        <dt>{t('ui.18f132164568')}</dt><dd>{label}</dd>
        {session.osVersion && <><dt>{t('browser.version')}</dt><dd>{session.osVersion}</dd></>}
        <dt>{t('images.node')}</dt><dd>{session.hostName || session.hostId}</dd>
        <dt>{t('ui.cf97a1c54988')}</dt><dd dir="ltr">{session.deviceId}</dd>
      </dl>)}
      {tools.render('ios-logs', <IosDeviceLog key={scope} sessionId={sessionId}/>)}
      {inspect && tools.render('ios-inspector', <IosInspector key={scope + connected} connected={connected} sessionId={sessionId}/>)}
      {crashes && tools.render('ios-crashes', <IosCrashes key={scope} canUpload={Boolean(manual && connected)} sessionId={sessionId}/>)}
      {tools.render('ios-artifacts', <Artifacts sessionId={sessionId} ownerId={session.ownerId} user={user} activeVideo={video}/>)}
    </>}/>;
}
