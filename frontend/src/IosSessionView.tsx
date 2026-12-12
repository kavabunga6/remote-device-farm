import { useCallback, useState } from 'react';
import { useIosSessionController, type IosSessionProps } from './useIosSessionController';
import { can } from './permissions';
import { t } from './i18n';
import { Icon } from './icons';
import { DeviceControl, DeviceControls, useDeviceControlsPosition } from './DeviceControls';
import { DeviceInformation } from './DeviceInformation';
import { DeviceTextInput } from './DeviceTextInput';
import { SessionArtifactsPanel } from './tools/SessionToolPanels';
import './BrowserSession.css';
import { ResourceWorkspace } from './ResourceWorkspace';
import { useSessionWorkspace } from './useSessionWorkspace';
import { SessionStartupCard } from './SessionStartupProgress';
import { IosSimulatorScreen } from './IosSimulatorScreen';
import { IosAppsPanel } from './IosAppsPanel';
import { IosInspector } from './IosInspector';
import { IosCrashes } from './IosCrashes';
import { IosDeviceLog } from './IosDeviceLog';
import './IosSession.css';

const toolIds = ['ios-apps', 'ios-information', 'ios-logs', 'ios-inspector', 'ios-crashes', 'ios-artifacts'] as const;
export function IosSessionView(props: IosSessionProps) {
  const { sessionId, user } = props;
  const { session, setSession, scope, allowed, running, visible, connected, manual, disabled, connectionError, error,
    rotationHint, preciseSwipe, send, fingerTransport } = useIosSessionController(props);
  const [fps, setFps] = useState<number | null>(null);
  const [muted, setMuted] = useState(true);
  const [size, setSize] = useState({ width: 402, height: 874 });
  const onSize = useCallback((width: number, height: number) => {
    if (width > 0 && height > 0) setSize(prev => prev.width === width && prev.height === height ? prev : { width, height });
  }, []);
  const placement = useDeviceControlsPosition(user.id, 'ios:simulator', 'left');
  const video = Boolean(running && session.capabilities?.includes('video'));
  const [firstFrame, setFirstFrame] = useState(false);
  const [videoFailed, setVideoFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const onFrame = useCallback(() => setFirstFrame(true), []);
  const preparing = allowed && (session.status === 'starting' || video && !firstFrame);
  const mode = useSessionWorkspace({ userId: user.id, sessionId, shared: !allowed, isPreparing: preparing,
    horizontalControls: placement.edge === 'top' || placement.edge === 'bottom', size, toolTab: 'ios' });

  const label = t('devices.kind.iosSimulator');
  const apps = manual && can(user, 'sessions.files') && session.capabilities?.includes('install');
  const inspect = manual && can(user, 'sessions.console') && session.capabilities?.includes('ui');
  const crashes = running && can(user, 'sessions.files') && can(user, 'sessions.console') && session.capabilities?.includes('crash-reports');
  const toolTabs = [
    ...(apps ? [{ id: 'ios-apps', label: t('ui.39c4b42c8d11') }] : []),
    { id: 'ios-information', label: t('ui.bd38d43cf415') },
    ...(running && session.capabilities?.includes('logs') && can(user, 'sessions.console') ? [{ id: 'ios-logs', label: t('artifacts.kind.log') }] : []),
    ...(inspect ? [{ id: 'ios-inspector', label: t('ios.inspector') }] : []),
    ...(crashes ? [{ id: 'ios-crashes', label: t('ios.crashes') }] : []),
    ...(allowed && !preparing ? [{ id: 'ios-artifacts', label: t('artifacts.title') }] : []),
  ];
  return <ResourceWorkspace allowed={allowed}
    layoutId="ios:simulator" className="ios-session" aspect={size.width / size.height} deviceLabel={label} mode={mode}
    heading={{ user, session: allowed ? session : null, sessionId, profileName: session.profileName || label,
        isPreparing: preparing, shared: !allowed, deskActive: mode.deskActive, onBack: props.onBack,
        onRelease: allowed && can(user, 'sessions.stop') ? props.onRelease : undefined, onKill: allowed ? props.onKill : undefined,
        onChange: setSession, onUpdated: props.onUpdated,
        statusItems: allowed && !preparing && <span className="session-badge" role="status" data-state={connected ? 'live' : undefined}>
          {manual && connected ? <><Icon name="check" size={15}/><span title={t('browser.connected')}>{t('browser.controls.title')}</span></>
            : t(manual ? connectionError ?? 'ui.752829a478a6' : 'browser.readOnly')}</span> }}
    mobile={{ workspace: mode, preloadScreen: true, placement, size, fps, hasFrame: firstFrame && !videoFailed,
      platform: session.osVersion ? 'iOS ' + session.osVersion : 'iOS',
      renderControls: shown => <DeviceControls
        disabled={disabled}
        onHome={manual ? () => void send({ action: 'home' }) : undefined}
        afterHome={<DeviceControl icon="gear" label={t('ui.985b5e0f2ccf')} disabled={disabled} onClick={() => void send({ action: 'settings' })}/>}
        rotate={session.capabilities?.includes('rotate') ? { busy: disabled, landscape: size.width > size.height, onClick: () => void send({ action: 'rotate' }) } : undefined}
        textInput={session.capabilities?.includes('keys') && <DeviceTextInput key={scope + connected} active={shown && visible && connected}
          canSend={!disabled} onSend={text => send({ action: 'text', text })}/>}
        audio={video && session.capabilities?.includes('audio') && <DeviceControl icon={muted ? 'headphonesOff' : 'headphones'}
          label={t(muted ? 'ui.e94b876c3606' : 'ui.3a8735ac215d')} aria-pressed={!muted} onClick={() => setMuted(value => !value)}/>}
        screenshot={running && session.capabilities?.includes('screenshot')
          ? { href: '/api/sessions/' + encodeURIComponent(sessionId) + '/screenshot', download: 'simulator.png' } : undefined}/> }}
    startup={preparing && <SessionStartupCard steps={[
      { label: t('ios.start.reservation') }, { label: t('ios.start.boot') }, { label: t('ios.start.firstFrame') },
    ]} currentStep={running ? 2 : 1} stage={running ? 'connecting' : 'booting'}
      title={t(videoFailed ? 'browser.stream.failed' : running ? 'ui.7e777de00138' : 'ui.b2b1ed0062b5')}
      recovery={videoFailed && <button className="button outline" onClick={() => { setVideoFailed(false); setAttempt(n => n + 1); }}>{t('ui.5189135a6110')}</button>}/>}
    toolIds={toolIds} toolTabs={toolTabs} notices={error && <p className="banner-error" role="alert">{t('api.provider_unavailable')}</p>}
    renderScreen={shown => <IosSimulatorScreen key={attempt} onFpsChange={setFps} onSize={onSize} onFrame={onFrame} onFailure={setVideoFailed} snapshots={Boolean(session.capabilities?.includes('screenshot'))} sessionId={sessionId} muted={muted} live={video}
        onLiveTouch={fingerTransport} rotationHint={rotationHint}
        active={Boolean(shown && visible && running && (video || session.capabilities?.includes('screenshot')))}
        connected={Boolean(connected && manual)} connecting={Boolean(manual && visible && !connected && !connectionError)}
        onGesture={g => void send('action' in g ? g : 'direction' in g ? { action: 'swipe', ...(preciseSwipe.current ? g : { direction: g.direction }) } : { action: 'tap', ...g })}/>
    }
    renderTools={tools => <>
      {tools.render('ios-apps', <IosAppsPanel key={scope} sessionId={sessionId} enabled={Boolean(apps && connected)}/>)}
      {tools.render('ios-information', <DeviceInformation groups={[{ title: t('ui.dba20ab53801'), rows: [
        [t('ui.f3bdf7cce355'), session.profileName],
        [t('ui.c39948923340'), session.osVersion],
        [t('ui.18f132164568'), label],
        [t('images.node'), session.hostName || session.hostId],
        [t('ui.cf97a1c54988'), session.deviceId, true],
      ] }]}/>)}
      {tools.render('ios-logs', <IosDeviceLog key={scope} sessionId={sessionId}/>)}
      {tools.render('ios-inspector', <IosInspector key={scope + connected} connected={connected} sessionId={sessionId}/>)}
      {tools.render('ios-crashes', <IosCrashes key={scope} canUpload={Boolean(manual && connected)} sessionId={sessionId}/>)}
      {tools.render('ios-artifacts', <SessionArtifactsPanel sessionId={sessionId} ownerId={session.ownerId} user={user} activeVideo={video}/>)}
    </>}/>;
}
