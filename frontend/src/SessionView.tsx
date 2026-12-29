import { SessionAdbControl, type SessionAdbControlHandle } from './SessionAdbControl';
import { AndroidSessionTools } from './AndroidSessionTools';
import { androidToolIds, androidToolTabs } from './android-session-tools';
import { ResourceWorkspace } from './ResourceWorkspace';
import { profileAndroidVersion } from './profile-catalog';
import type { SessionPageProps } from './SessionPage';
import type { DeviceSession } from './api';
import { useSessionWorkspace } from './useSessionWorkspace';
import { readDeskLayoutTemplateForSession, saveDeskLayoutTemplate } from './deskLayoutTemplate';
import { can } from './permissions';
import { localizeText, getDirection, t } from './i18n';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Icon } from './icons';
import { useNotifications } from './notifications';
import { useSessionInput } from './useSessionInput';
import { useSessionUploads } from './useSessionUploads';
import { useSessionDeviceActions } from './useSessionDeviceActions';
import { SessionRecoveryProgress, SessionStartupProgress } from './SessionStartupProgress';
import { useSessionTouchPreference } from './tools/SessionToolPanels';
import { ShareControl, SharedBanner } from './ShareControl';
import { accessOf } from './share-api';
import { useSessionAudience } from './useSessionAudience';
import { audienceDescription } from './session-audience';
import { useSessionConsole } from './useSessionConsole';
import { useSessionCapture } from './useSessionCapture';
import { useSessionStream } from './useSessionStream';
import { SessionAudioControl, SessionMediaStatus, sessionVideoDescription } from './SessionMediaStatus';
import { AndroidStreamPlaceholder } from './AndroidStreamPlaceholder';
import { SessionProxyDialog } from './SessionProxyDialog';
import { AndroidDeviceControls } from './AndroidDeviceControls';
import { useDeviceControlsPosition } from './DeviceControls';
import { DeviceTextInput } from './DeviceTextInput';
import { hasCapability } from './devices';
import { useTouchIndicator } from './useTouchIndicator';
import './TouchIndicator.css';

export function SessionView({ sessionId, initialSession, user, profiles, onBack, onNotFound, onRelease, onKill, onObserved, onUpdated }: SessionPageProps & { initialSession: DeviceSession }) {
  const { session, sessionError, refresh, busy, recreate, setRecreate, canRecreate, recreateSession,
    toggleRotate, toggleAudio, toggleNetwork, setSession,
  } = useSessionDeviceActions({ sessionId, initialSession, user, onNotFound, onObserved, onUpdated });
  const recovering = !!session?.recovering;
  const isPreparing = !session || session.status === 'starting' || recovering;
  const isRunning = session?.status === 'running' && !recovering;
  const availableSession = recovering ? null : session;
  // Shared viewers (access view/control) get no owner tools; the server enforces this too.
  const access = accessOf(session);
  const shared = access === 'view' || access === 'control';
  const audience = useSessionAudience(availableSession, user);
  const readOnly = access === 'view' || !can(user, 'sessions.control');
  const canReadEnvironment = session?.id === sessionId && isRunning && !shared && can(user, 'sessions.env') && hasCapability(session, 'env');
  const { notify, notifyError } = useNotifications();

  const sessionConsole = useSessionConsole(sessionId, isRunning, !shared && can(user, 'sessions.console') && hasCapability(session, 'shell'));
  const { catalogOpen, terminalOutputRef } = sessionConsole;

  const { dragging, uploading, fileInputRef, uploadFiles, chooseDeviceFiles, dragEnter, dragOver, dragLeave, dropFiles, resetDrag } = useSessionUploads(sessionId, availableSession, user, shared);
  const adbControlRef = useRef<SessionAdbControlHandle>(null);
  const audioEnabled = Boolean(session?.audioEnabled);
  const networkEnabled = session?.networkEnabled !== false;
  const [proxySession, setProxySession] = useState<string | null>(null);
  const proxyOnly = session?.launchOptions?.proxyOnly === true;
  const canEditProxy = proxyOnly && session?.ownerId === user.id && !readOnly && !shared;
  const openProxy = canEditProxy && isRunning ? () => setProxySession(sessionId) : undefined;
  const [screenShown, setScreenShown] = useState(true);
  const [tabVisible, setTabVisible] = useState(() => !document.hidden);
  useEffect(() => {
    const update = () => setTabVisible(!document.hidden);
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, []);
  // A static emulator may only produce a single keyframe. Start decoding once
  // the workspace has mounted a canvas to receive it.
  const stream = useSessionStream(sessionId, audioEnabled, { preparing: !isRunning });
  useEffect(() => {
    // Revalidate promptly on a broken transport, before the next regular poll.
    if (isRunning && stream.status === 'disconnected') void refresh();
  }, [isRunning, stream.status, refresh]);
  const canControl = isRunning && !readOnly && stream.inputReady;
  const pointerReady = canControl && busy !== 'rotate' && stream.status === 'live' && screenShown && tabVisible;
  const landscape = stream.size.width > stream.size.height;
  const profile = profiles.find(candidate => candidate.id === session?.profileId);
  const deviceType = session?.deviceType ?? profile?.deviceType;
  const resolution = /^(\d+)\s*[xх×]\s*(\d+)$/i.exec(profile?.resolution?.trim() ?? '');
  const largeDevice = deviceType === 'tv' || deviceType === 'desktop' || deviceType === 'automotive';
  const wideControls = largeDevice || (resolution ? Number(resolution[1]) > Number(resolution[2]) : landscape);
  const controlsScope = session?.deviceId == null
    ? `profile:${session?.profileId ?? ''}` : `physical:${deviceType ?? 'mobile'}`;
  const controlsPlacement = useDeviceControlsPosition(user.id, controlsScope, wideControls ? 'top' : 'left');
  const horizontalControls = controlsPlacement.edge === 'top' || controlsPlacement.edge === 'bottom';
  const [toolTab, setToolTab] = useState('console');
  const workspace = useSessionWorkspace({ size: stream.size, horizontalControls, toolTab, isPreparing, shared, userId: user.id, sessionId, terminalOutputRef });
  const { activeWorkspaceMode, deskActive } = workspace;
  const [savedDeskLayout] = useState(() => readDeskLayoutTemplateForSession(user.id, sessionId));
  const emulated = Boolean(session && session.deviceId == null && !shared);
  const layoutTemplate = emulated ? savedDeskLayout : null;
  const workspaceLayoutId = session
    ? (session.deviceId == null ? (layoutTemplate ? `session:${sessionId}` : `profile:${session.profileId}`) : `physical:${session.deviceType ?? 'mobile'}`)
    : undefined;
  const androidVersion = session?.osVersion || (profile && profileAndroidVersion(profile));
  const touchIndicator = useTouchIndicator(sessionId, canReadEnvironment && !stream.nativeTouches);
  const invalidateTouchPreference = useSessionTouchPreference(sessionId, canReadEnvironment, touchIndicator.setEnabled);
  const onShowTouchesChange = useCallback((enabled: boolean) => {
    invalidateTouchPreference();
    touchIndicator.setEnabled(enabled);
  }, [invalidateTouchPreference, touchIndicator.setEnabled]);
  const { sendInput, navKey, deviceKeyDown, devicePaste, pointerDown, pointerMove, pointerUp, pointerCancel, resetPointer } =
    useSessionInput({ sessionId, canControl, pointerReady, deskActive, deviceType: session?.deviceType, stream, touchIndicator });
  const capture = useSessionCapture({ sessionId, status: stream.status, format: stream.format, imageRef: stream.imageRef, canvasRef: stream.canvasRef, getTouchIndicator: touchIndicator.getSnapshot });
  const captureReady = stream.status === 'live' && (stream.format === 'video'
    ? Boolean(stream.canvasRef.current?.width && stream.canvasRef.current.height)
    : Boolean(stream.imageRef.current?.complete && stream.imageRef.current.naturalWidth));
  const captureSupportNotice = !capture.screenshotSupported && !capture.recordingSupported
    ? t('ui.761ff0dc284c')
    : !capture.screenshotSupported ? t('ui.d43948061cab')
    : !capture.recordingSupported ? t('ui.dc2d2aeb3fe0') : '';
  useEffect(() => {
    if (!capture.error) return;
    notifyError(t('ui.dacc89aa60b5'), capture.error);
    capture.clearError();
  }, [capture.error, capture.clearError, notifyError]);
  const mediaNoticeSeen = useRef(new Set<string>());
  useEffect(() => {
    if (session?.status !== 'running' || stream.status !== 'live') return;
    const messages = [captureSupportNotice, audioEnabled ? stream.audioNotice : ''].filter(Boolean);
    for (const message of messages) {
      const key = `media:${sessionId}:${message}`;
      if (mediaNoticeSeen.current.has(key)) continue;
      mediaNoticeSeen.current.add(key);
      notify({ kind: 'info', title: message, key });
    }
  }, [session?.status, stream.status, stream.audioNotice, audioEnabled, captureSupportNotice, sessionId, notify]);

  useEffect(() => {
    if (stream.audioUnavailableCount > 0) {
      notifyError(t('ui.0c30ab349215'), t('ui.85049ec8e7fd'));
      void refresh();
    }
  }, [stream.audioUnavailableCount, refresh, notifyError]);

  const profileName = session?.profileName || t('ui.85e2179937ff');
  const canShare = !shared && !isPreparing && can(user, 'sessions.share');
  const audioControl = {
    mode: stream.mode, audioTransport: stream.audioTransport, audioEnabled, audioState: stream.audioState,
    audioNotice: stream.audioNotice, audioBusy: !isRunning || busy === 'audio', audioPending: busy === 'audio',
    onUnlockAudio: stream.unlockAudio,
    onToggleAudio: !shared && can(user, 'sessions.control') && hasCapability(session, 'audio') ? () => void toggleAudio(stream.unlockAudio) : undefined,
  };
  const audioStatus = ({ disabled: t('ui.5a577d905660'), connecting: t('ui.bd3e94ec1557'), waiting: t('ui.ce51f08bf71c'), unlock: t('ui.e8d306f3eaae'), receiving: t('ui.1b4deda45c35'), silent: t('sessionAudio.silenceDetail'), unavailable: t('ui.53ba89acf405') })[stream.audioState];
  return <><ResourceWorkspace onScreenVisibilityChange={setScreenShown}
    layoutId={workspaceLayoutId} legacyDeviceId={session?.deviceId ?? undefined} layoutTemplate={layoutTemplate}
    onSaveLayout={emulated ? layout => saveDeskLayoutTemplate(user.id, layout) : undefined}
    aspect={stream.size.width / Math.max(1, stream.size.height)} aspectPending={stream.status !== 'live'}
    deviceLabel={t('ui.e6033cd72f50')} mode={workspace}
    heading={{ user, session, sessionId, profileName, shared, deskActive, onBack, onKill: shared ? undefined : onKill,
      onRelease: !shared && can(user, 'sessions.stop') ? onRelease : undefined, onChange: recovering ? undefined : setSession, onUpdated,
      actions: (canShare || canRecreate) && <>
        {canShare && <ShareControl session={session} user={user} audience={audience} />}
        {canRecreate && (recreate === 'ask' || recreate === 'busy'
          ? <span className="recreate-confirm owner-only"><span>{recreate === 'busy' ? t('ui.0b66e15bced5') : session?.diskMode === 'saved' ? t('vd.recreate') : t('ui.79d85e39f362')}</span>{recreate === 'ask' && <><button type="button" className="button primary small" onClick={() => void recreateSession()}>{t('ui.93e6073f9005')}</button><button type="button" className="button outline small" onClick={() => setRecreate('idle')}>{t('ui.8fbe9b75cbdf')}</button></>}</span>
          : <button type="button" className="button outline owner-only" onClick={() => setRecreate('ask')} title={t('ui.370dad64b98b')}><Icon name="refresh" size={17} />{t('ui.669f46232d41')}</button>)}
      </>,
      statusItems: <>
        {!isPreparing && <SessionMediaStatus compact={deskActive} showAudio={activeWorkspaceMode === 'tools'} status={stream.status} format={stream.format} transport={stream.transport} streamError={stream.streamError}
          nativeVideo={stream.nativeVideo} canSelectScrcpy={stream.canSelectScrcpy}
          rtcUnavailable={stream.rtcUnavailable} onModeChange={mode => { resetPointer(); stream.changeMode(mode); }} onReconnect={stream.reconnect} metrics={stream.metrics}
          {...audioControl} />}
        {!shared && !recovering && <SessionAdbControl ref={adbControlRef} sessionId={sessionId} session={session} user={user} isPreparing={isPreparing} />}
      </>,
      metadataRows:
        !isPreparing && <>
          <div><dt>{t('ui.c476ef70003f')}</dt><dd>{sessionVideoDescription(stream)}</dd></div>
          <div><dt>{t('ui.6a40ca96136a')}</dt><dd>{audioStatus}{stream.audioNotice ? ': ' + stream.audioNotice : ''}</dd></div>
        </>,
      metadataNote:
        !shared && !isPreparing && <p>{session?.ownerId === user.id ? t('ui.bb561792253b') : t('ui.113a937fb02e')}{audienceDescription(audience)}</p> }}
    mobile={{ workspace, placement: controlsPlacement, size: stream.size, hasFrame: stream.status === 'live',
      platform: androidVersion ? 'Android ' + androidVersion : 'Android', fps: stream.metrics.fps,
      stageEvents: { dir: getDirection(), onDragEnter: dragEnter, onDragOver: dragOver, onDragLeave: dragLeave, onDragEnd: resetDrag, onDrop: dropFiles },
      renderControls: () => <>
        <AndroidDeviceControls onKey={navKey} canControl={canControl} capture={capture} captureReady={captureReady}
          textInput={!readOnly && <DeviceTextInput key={sessionId} active={shared || activeWorkspaceMode !== 'tools'} canSend={canControl}
            onSend={text => sendInput({ kind: 'text', text })} />}
          audio={activeWorkspaceMode !== 'tools' && (audioEnabled || audioControl.onToggleAudio) && <SessionAudioControl rail {...audioControl} />}
          rotate={!shared && hasCapability(session, 'rotate') ? { landscape, busy: !isRunning || busy === 'rotate', onClick: () => void toggleRotate(stream.status === 'live' ? landscape : session?.orientation === 'landscape') } : undefined}
          network={!shared && hasCapability(session, 'network') ? {
            enabled: networkEnabled, busy: !isRunning || busy === 'network' || (proxyOnly && !canEditProxy),
            proxyOnly, unknown: proxyOnly && session?.proxyStatusKnown === false, onClick: proxyOnly ? () => openProxy?.() : () => void toggleNetwork(),
          } : undefined}
          upload={!shared && can(user, 'sessions.files') ? { pending: uploading.length > 0, disabled: !isRunning || uploading.length > 0, onClick: () => chooseDeviceFiles() } : undefined} />
        <input ref={fileInputRef} type="file" multiple hidden onChange={event => { if (event.target.files) void uploadFiles(event.target.files); event.target.value = ''; }} />
      </>,
      sharedAccess: shared ? access : undefined,
      consoleHeightResized: workspace.consoleHeightResized && !catalogOpen, onSelectedTab: setToolTab,
      onEnterDesk: () => adbControlRef.current?.close(),
      beforeWorkspace: <>
        {shared && <SharedBanner ownerName={session?.ownerName} mode={access === 'view' ? 'view' : 'control'} />}
        {sessionError && <div className="banner-error" role="alert"><Icon name="alert" size={17} />{localizeText(sessionError)}<button onClick={() => void refresh()}>{t('ui.5189135a6110')}</button></div>}
      </> }}
    startup={recovering ? <SessionRecoveryProgress /> : isPreparing && <SessionStartupProgress progress={session?.startupProgress}/>}
    toolIds={androidToolIds} toolTabs={androidToolTabs(session, sessionId, user, shared)}
    renderScreen={() =>
          <div className={'device-screen ' + (landscape ? 'landscape' : 'portrait')}>
            <img ref={stream.imageRef} alt={t('ui.b4a6c9bc414c')} className={stream.format === 'image' ? 'active-frame' : ''} draggable={false}
              onLoad={event => stream.onImageResult(event.currentTarget)} onError={event => stream.onImageResult(event.currentTarget)} />
            <canvas ref={stream.canvasRef} className={stream.format === 'video' ? 'active-frame' : ''} />
            <div className="touch-layer" style={{ pointerEvents: pointerReady ? undefined : 'none' }}
              role="application" aria-label={t('ui.684de2e969ef')} tabIndex={canControl ? 0 : -1} onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={pointerUp} onPointerCancel={pointerCancel} onLostPointerCapture={pointerCancel} onKeyDown={deviceKeyDown} onPaste={devicePaste}><span ref={touchIndicator.markerRef} className="session-touch-marker" aria-hidden="true" hidden /></div>
            <AndroidStreamPlaceholder session={session} status={stream.status} error={stream.streamError} reconnect={stream.reconnect} />
            {dragging && <div className="drop-overlay"><Icon name="upload" size={34} /><strong>{t('ui.9c12eed10791')}</strong><span>{t('ui.4b2f4b989bf1')}</span></div>}
          </div>
    }
    renderTools={(tools, actions) => session && <AndroidSessionTools tools={tools} workspace={workspace} session={session} user={user}
      sessionConsole={sessionConsole} uploading={uploading.length > 0} chooseDeviceFiles={chooseDeviceFiles}
      canReadEnvironment={canReadEnvironment} nativeTouches={stream.nativeTouches} onShowTouchesChange={onShowTouchesChange}
      onOpenProxy={openProxy} proxyDialogOpen={proxySession === sessionId} onOpenApps={() => actions.openTool('apps')}
      onOpenAdb={() => { actions.revealDevice(); adbControlRef.current?.open(); }} />}
  />
  {canEditProxy && isRunning && proxySession === sessionId &&
    <SessionProxyDialog key={sessionId} sessionId={sessionId} onClose={() => setProxySession(null)} onChanged={() => void refresh()}/>}
  </>;
}
