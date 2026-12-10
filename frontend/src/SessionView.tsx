import { TranslatedText } from './TranslatedText';
import { SessionAdbControl, type SessionAdbControlHandle } from './SessionAdbControl';
import { SessionConsolePanel } from './SessionConsolePanel';
import { useSessionWorkspace, useWorkspaceDimension } from './useSessionWorkspace';
import { useFloatingSessionWorkspace, type WorkspaceWindowName } from './useFloatingSessionWorkspace';
import { FloatingWindowMove, FloatingWindowResizeHandles, WorkspaceDefaultButton } from './FloatingWorkspaceControls';
import { DESK_TOOL_DRAG_TYPE, DeskToolWidget, deskWidgetPlacement, useDeskWidgetLayout } from './DeskToolWidget';
import { DeskWindowOverview, type DeskOverviewWindow } from './DeskWindowOverview';
import { DeskMinimizedWindows, DeskWindowMinimize, useDeskMinimizedWindows } from './DeskMinimizedWindows';
import { readDeskLayoutTemplateForSession, saveDeskLayoutTemplate } from './deskLayoutTemplate';
import { bindHorizontalWheel } from './horizontal-wheel';
import { can } from './permissions';
import { localizeText, getDirection, getLocale, t } from './i18n';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type DragEvent, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import type { DeviceSession, Profile, SessionEndReason, User } from './api';
import { Icon } from './icons';
import { useNotifications } from './notifications';
import { useSessionInput } from './useSessionInput';
import { useSessionUploads } from './useSessionUploads';
import { useSessionDeviceActions } from './useSessionDeviceActions';
import { SessionStartupProgress } from './SessionStartupProgress';
import { SessionStatusBadge } from './SessionStatusBadge';
import { SessionArtifacts } from './SessionArtifacts';
import { SessionToolPanel, useSessionTouchPreference, LogcatPanel, DeviceInfoPanel, EnvPanel, NetworkPanel, PerformancePanel, WebViewsPanel, AppsPanel } from './tools/SessionToolPanels';
import { ShareControl, SharedBanner } from './ShareControl';
import { accessOf } from './share-api';
import { useSessionAudience } from './useSessionAudience';
import { audienceDescription } from './session-audience';
import { useSessionConsole } from './useSessionConsole';
import { useSessionCapture } from './useSessionCapture';
import { useSessionStream, type ConnectionMode } from './useSessionStream';
import { SessionAudioControl, SessionMediaStatus } from './SessionMediaStatus';
import { StreamFps, StreamFpsToggle } from './StreamFps';
import { DeviceControls, useDeviceControlsPosition } from './DeviceControls';
import { DeviceTextInput } from './DeviceTextInput';
import { hasCapability, type Capability } from './devices';
import './ConsoleResize.css';
import './FloatingWorkspace.css';
import { useTouchIndicator } from './useTouchIndicator';
import './TouchIndicator.css';

const TOOL_TAB_IDS = ['console', 'logs', 'info', 'env', 'apps', 'traffic', 'webviews', 'performance'] as const;
type ToolTabId = typeof TOOL_TAB_IDS[number];
// Each tool needs a device capability; physical phones may offer fewer than emulators.
function toolTabs(): ReadonlyArray<readonly [ToolTabId, string, Capability]> { return [
  ['console', t('ui.a58f47dbc474'), 'shell'], ['logs', t('ui.1ebab145dea4'), 'logs'], ['info', t('ui.bd38d43cf415'), 'device-info'], ['env', t('ui.d606a9df2b84'), 'env'], ['apps', t('ui.39c4b42c8d11'), 'install'], ['traffic', t('networkInspector.title'), 'network'], ['webviews', t('webviews.title'), 'shell'],
  ['performance', t('performance.title'), 'shell'],
]; }

function focusToolTab(tab: HTMLButtonElement) {
  const tabs = tab.parentElement;
  tab.focus({ preventScroll: true });
  if (!tabs || tabs.scrollWidth <= tabs.clientWidth) return;
  const strip = tabs.getBoundingClientRect();
  const scale = strip.width / tabs.offsetWidth || 1;
  const start = strip.left + tabs.clientLeft * scale;
  const end = start + tabs.clientWidth * scale;
  const bounds = tab.getBoundingClientRect();
  const offset = bounds.left < start ? bounds.left - start : Math.max(0, bounds.right - end);
  if (offset) tabs.scrollBy({ left: offset / scale, behavior: 'instant' });
}

function timeLabel(value: string | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : new Intl.DateTimeFormat(getLocale(), { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

function hasVisibleOverlay() {
  return Array.from(document.querySelectorAll('dialog[open], [popover]:popover-open, [aria-modal=true]'))
    .some(element => element.getClientRects().length > 0);
}

export function SessionView({ sessionId, user, profiles, onBack, onNotFound, onRelease, onKill, onObserved, onUpdated }: {
  sessionId: string; user: User; profiles: Profile[]; onBack: () => void; onNotFound: (id: string, reason?: SessionEndReason) => void; onRelease: (session: DeviceSession) => void; onKill?: (session: DeviceSession) => void; onObserved: (session: DeviceSession) => void; onUpdated: () => void;
}) {
  const { session, sessionError, refresh, busy, recreate, setRecreate, canRecreate, recreateSession,
    toggleRotate, toggleAudio, toggleNetwork, renaming, setRenaming, labelDraft, setLabelDraft, saveLabel, extendSession,
  } = useSessionDeviceActions({ sessionId, user, onNotFound, onObserved, onUpdated });
  const isPreparing = !session || session.status === 'starting';
  // Shared viewers (access view/control) get no owner tools; the server enforces this too.
  const access = accessOf(session);
  const shared = access === 'view' || access === 'control';
  const audience = useSessionAudience(session, user);
  const readOnly = access === 'view' || !can(user, 'sessions.control');
  const toolPermission: Record<ToolTabId, string> = { console: 'sessions.console', logs: 'sessions.logcat', info: 'sessions.view', env: 'sessions.env', apps: 'sessions.files', traffic: 'sessions.console', webviews: 'sessions.console', performance: 'sessions.console' };
  const toolAllowed = (id: ToolTabId) => can(user, toolPermission[id])
    && (id !== 'traffic' || (can(user, 'sessions.env') && session?.deviceKind !== 'usb-android'))
    && (id !== 'performance' || (!shared && (session?.deviceKind ?? 'emulator') === 'emulator'));
  const canReadEnvironment = session?.id === sessionId && session.status === 'running' && !shared && can(user, 'sessions.env') && hasCapability(session, 'env');
  const { notify, notifyError } = useNotifications();

  const sessionConsole = useSessionConsole(sessionId, session?.status === 'running', !shared && can(user, 'sessions.console') && hasCapability(session, 'shell'));
  const { catalogOpen, terminalOutputRef } = sessionConsole;

  const { dragging, uploading, fileInputRef, uploadFiles, chooseDeviceFiles, dragEnter, dragOver, dragLeave, dropFiles, resetDrag } = useSessionUploads(sessionId, session, user, shared);
  const adbControlRef = useRef<SessionAdbControlHandle>(null);
  const [sessionActionsOpen, setSessionActionsOpen] = useState(false);
  const sessionMetadataRef = useRef<HTMLDetailsElement>(null);
  const audioEnabled = session?.audioEnabled ?? false;
  const networkEnabled = session?.networkEnabled !== false;
  const [imageFrameReady, setImageFrameReady] = useState(false);
  const [connectionMode, setConnectionMode] = useState<ConnectionMode>('websocket');
  const [showFps, setShowFps] = useState(false);
  const stream = useSessionStream(sessionId, audioEnabled, connectionMode);
  const isRunning = session?.status === 'running';
  const canControl = isRunning && !readOnly && stream.inputReady;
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
  const [toolTab, setToolTab] = useState<ToolTabId>('console');
  const { activeWorkspaceMode, deskActive, changeWorkspaceMode, defaultView, canSaveDefaultLayout, saveDefaultWorkspaceMode,
    consoleWidth, consoleResized, consoleHeight, consoleHeightResized, visibleConsoleSize, workspaceRef, screenRef,
    viewerWidth, displayScale, minConsoleWidth, maxConsoleWidth, maxConsoleHeight, resetConsoleSize, resizeConsoleWithKeyboard,
    startWidthResize, moveWidthResize, endWidthResize, startHeightResize, moveHeightResize, endHeightResize,
  } = useSessionWorkspace({ size: stream.size, horizontalControls, toolTab, isPreparing, shared, userId: user.id, sessionId, terminalOutputRef });
  const deskTrigger = useRef<HTMLButtonElement>(null);
  const wasDeskActive = useRef(false);
  const [windowOverviewOpen, setWindowOverviewOpen] = useState(false);
  const floatingCanvasRef = useRef<HTMLDivElement>(null);
  const deskGridRef = useRef<HTMLDivElement>(null);
  const floatingDeviceRef = useRef<HTMLElement>(null);
  const floatingToolsRef = useRef<HTMLElement>(null);
  const widgetDockRef = useRef<HTMLDivElement>(null);
  const draggedTool = useRef<ToolTabId | null>(null);
  const [deskDragImage] = useState(() => {
    const image = new Image(1, 1);
    image.src = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
    return image;
  });
  const dragSurfaceRef = useRef<HTMLDivElement>(null);
  const [previewTool, setPreviewTool] = useState<ToolTabId | null>(null);
  const focusTool = useRef<ToolTabId | null>(null);
  const [savedDeskLayout] = useState(() => readDeskLayoutTemplateForSession(user.id, sessionId));
  const emulated = Boolean(session && session.deviceId == null && !shared);
  const layoutTemplate = emulated ? savedDeskLayout : null;
  const workspaceLayoutId = session
    ? (session.deviceId == null ? (layoutTemplate ? `session:${sessionId}` : `profile:${session.profileId}`) : `physical:${session.deviceType ?? 'mobile'}`)
    : undefined;
  const widgetLayout = useDeskWidgetLayout(user.id, workspaceLayoutId, TOOL_TAB_IDS, layoutTemplate);
  const minimized = useDeskMinimizedWindows({ userId: user.id, layoutId: workspaceLayoutId, active: deskActive });
  const floatingWorkspace = useFloatingSessionWorkspace({
    active: deskActive, userId: user.id, sessionId,
    layoutId: workspaceLayoutId, layoutTemplate,
    legacyDeviceId: session?.deviceId ?? undefined,
    aspect: stream.status === 'live' ? stream.size.width / Math.max(1, stream.size.height) : undefined,
    viewportRef: workspaceRef, canvasRef: floatingCanvasRef, deskGridRef, deviceRef: floatingDeviceRef, toolsRef: floatingToolsRef,
  });
  const { jump: jumpFloating, snapWidgetPlacement, clearAlignmentGuides, saveCamera } = floatingWorkspace;
  const leaveDesk = useCallback(() => {
    saveCamera();
    changeWorkspaceMode('split');
  }, [changeWorkspaceMode, saveCamera]);
  useEffect(() => {
    if (!deskActive) { setWindowOverviewOpen(false); return; }
    const handleOverviewShortcut = (event: KeyboardEvent) => {
      if (event.code !== 'KeyW' || !event.altKey || !event.shiftKey || event.ctrlKey || event.metaKey ||
        event.defaultPrevented || event.isComposing || event.repeat || document.fullscreenElement || draggedTool.current ||
        workspaceRef.current?.matches('[data-window-drag],[data-panning]')) return;
      if (!windowOverviewOpen && (hasVisibleOverlay() || (event.target instanceof Element &&
        event.target.closest('input, textarea, select, [contenteditable]:not([contenteditable=false])')))) return;
      event.preventDefault();
      event.stopPropagation();
      setWindowOverviewOpen(!windowOverviewOpen);
    };
    document.addEventListener('keydown', handleOverviewShortcut, true);
    return () => document.removeEventListener('keydown', handleOverviewShortcut, true);
  }, [deskActive, windowOverviewOpen, workspaceRef]);
  useLayoutEffect(() => {
    if (deskActive) workspaceRef.current?.focus({ preventScroll: true });
    else if (wasDeskActive.current) deskTrigger.current?.focus({ preventScroll: true });
    wasDeskActive.current = deskActive;
  }, [deskActive, workspaceRef]);
  useEffect(() => {
    if (!deskActive) return;
    const leaveOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.repeat || event.isComposing || document.fullscreenElement) return;
      if (hasVisibleOverlay()) return;
      event.preventDefault();
      leaveDesk();
    };
    document.addEventListener('keydown', leaveOnEscape);
    return () => document.removeEventListener('keydown', leaveOnEscape);
  }, [deskActive, leaveDesk]);
  const openDesk = () => {
    if (sessionMetadataRef.current) sessionMetadataRef.current.open = false;
    adbControlRef.current?.close();
    changeWorkspaceMode('desk');
  };
  const showFloatingWindow = (name: WorkspaceWindowName) => {
    if (minimized.isMinimized(name)) flushSync(() => minimized.restore(name));
    jumpFloating(name);
    const panel = floatingCanvasRef.current?.querySelector<HTMLElement>(`[data-window="${name}"]`);
    panel?.querySelector<HTMLButtonElement>('button[data-window-move]')?.focus({ preventScroll: true });
  };
  const canResizeDevice = !shared && !deskActive && !isPreparing && activeWorkspaceMode !== 'tools';
  const deviceSize = useWorkspaceDimension(`rdf-device-frame-percent:${encodeURIComponent(user.id)}`, 100, 35, 100, canResizeDevice);
  const frameScale = displayScale * (shared || deskActive ? 1 : deviceSize.value / 100);
  const dimensionLabel = new Intl.NumberFormat(getLocale(), { style: 'percent' }).format(deviceSize.value / 100);
  const touchIndicator = useTouchIndicator(sessionId, canReadEnvironment && !stream.nativeTouches);
  const invalidateTouchPreference = useSessionTouchPreference(sessionId, canReadEnvironment, touchIndicator.setEnabled);
  const onShowTouchesChange = useCallback((enabled: boolean) => {
    invalidateTouchPreference();
    touchIndicator.setEnabled(enabled);
  }, [invalidateTouchPreference, touchIndicator.setEnabled]);
  const { sendInput, navKey, deviceKeyDown, pointerDown, pointerMove, pointerUp, pointerCancel, resetPointer } =
    useSessionInput({ sessionId, canControl, deskActive, deviceType: session?.deviceType, stream, touchIndicator });
  const capture = useSessionCapture({ sessionId, status: stream.status, format: stream.format, imageRef: stream.imageRef, canvasRef: stream.canvasRef, getTouchIndicator: touchIndicator.getSnapshot });
  const captureReady = stream.status === 'live' && (stream.format === 'video'
    ? Boolean(stream.canvasRef.current?.width && stream.canvasRef.current.height)
    : imageFrameReady && Boolean(stream.imageRef.current?.complete && stream.imageRef.current.naturalWidth));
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

  useEffect(() => {
    if (sessionMetadataRef.current) sessionMetadataRef.current.open = false;
    const closeOnOutside = (event: PointerEvent) => {
      const details = sessionMetadataRef.current;
      if (details?.open && event.target instanceof Node && !details.contains(event.target)) details.open = false;
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      const details = sessionMetadataRef.current;
      if (event.key !== 'Escape' || !details?.open) return;
      event.preventDefault();
      event.stopPropagation();
      details.open = false;
      details.querySelector('summary')?.focus();
    };
    document.addEventListener('pointerdown', closeOnOutside, true);
    document.addEventListener('keydown', closeOnEscape, true);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutside, true);
      document.removeEventListener('keydown', closeOnEscape, true);
    };
  }, [sessionId]);

  const availableToolTabs = toolTabs().filter(([id, , capability]) => hasCapability(session, capability) && toolAllowed(id));
  const dockedToolTabs = availableToolTabs.filter(([id]) => !deskActive || !widgetLayout.placements[id]);
  const dockedTool = dockedToolTabs.some(([id]) => id === toolTab) ? toolTab : dockedToolTabs[0]?.[0];
  useEffect(() => {
    if (!deskActive && dockedTool && dockedTool !== toolTab) setToolTab(dockedTool);
  }, [deskActive, dockedTool, toolTab]);
  const toolPlacement = (id: ToolTabId) => deskActive && availableToolTabs.some(([availableId]) => availableId === id)
    ? widgetLayout.placements[id] : undefined;
  const previewedTool = deskActive && dockedToolTabs.some(([id]) => id === previewTool) ? previewTool : null;
  const toolActive = (id: ToolTabId) => activeWorkspaceMode !== 'screen' && (dockedTool === id || Boolean(toolPlacement(id)) || previewedTool === id);

  useLayoutEffect(() => {
    const id = focusTool.current;
    if (!id) return;
    focusTool.current = null;
    const control = widgetLayout.placements[id]
      ? floatingCanvasRef.current?.querySelector<HTMLButtonElement>(`.desk-widget [data-window-move="widget:${id}"].floating-window-move`)
      : widgetDockRef.current?.querySelector<HTMLButtonElement>(`#tool-tab-${id}`);
    if (control?.getAttribute('role') === 'tab') focusToolTab(control);
    else control?.focus({ preventScroll: true });
  }, [widgetLayout.placements]);

  function detachTool(id: ToolTabId, x?: number, y?: number) {
    if (!deskActive || !workspaceRef.current || !dockedToolTabs.some(([candidate]) => candidate === id)) return;
    focusTool.current = id;
    const canvas = floatingCanvasRef.current;
    if (!canvas) return;
    minimized.restore(`widget:${id}`);
    const bounds = deskWidgetPlacement(workspaceRef.current, canvas, x, y);
    widgetLayout.setPlacement(id, x !== undefined && y !== undefined ? snapWidgetPlacement(bounds) : bounds);
  }

  function dockTool(id: ToolTabId, focus = true) {
    minimized.restore(`widget:${id}`);
    minimized.restore('tools');
    if (focus) focusTool.current = id;
    setToolTab(id);
    widgetLayout.setPlacement(id);
  }

  const deskOverviewWindows: DeskOverviewWindow[] = [
    { name: 'device', label: t('ui.e6033cd72f50'), minimized: minimized.isMinimized('device') },
    { name: 'tools', label: t('ui.fecfbc6e1053'), minimized: minimized.isMinimized('tools') },
    ...availableToolTabs.flatMap(([id, label]): DeskOverviewWindow[] => toolPlacement(id)
      ? [{ name: `widget:${id}`, label, minimized: minimized.isMinimized(`widget:${id}`), returnToTabs: () => dockTool(id, false) }] : []),
  ];

  const hideToolPreview = useCallback(() => {
    setPreviewTool(null);
    if (dragSurfaceRef.current) dragSurfaceRef.current.hidden = true;
    clearAlignmentGuides();
  }, [clearAlignmentGuides]);

  const endToolDrag = useCallback(() => {
    draggedTool.current = null;
    hideToolPreview();
    if (workspaceRef.current) delete workspaceRef.current.dataset.tabDrag;
  }, [hideToolPreview, workspaceRef]);

  useEffect(() => {
    const id = draggedTool.current;
    if (id && (!deskActive || !dockedToolTabs.some(([candidate]) => candidate === id))) endToolDrag();
  }, [deskActive, dockedToolTabs, endToolDrag]);

  function showToolPreview(viewport: HTMLElement, x: number, y: number) {
    const surface = dragSurfaceRef.current;
    const canvas = floatingCanvasRef.current;
    if (!surface || !canvas) return;
    const { left, top, width, height } = snapWidgetPlacement(deskWidgetPlacement(viewport, canvas, x, y), true);
    surface.style.transform = `translate(${left}px, ${top}px)`;
    surface.style.width = `${width}px`;
    surface.style.height = `${height}px`;
    if (surface.hidden) {
      surface.hidden = false;
      setPreviewTool(draggedTool.current);
    }
  }

  function beginToolDrag(event: DragEvent<HTMLButtonElement>, id: ToolTabId) {
    const viewport = workspaceRef.current;
    if (!deskActive || !viewport) { event.preventDefault(); return; }
    draggedTool.current = id;
    event.dataTransfer.setData(DESK_TOOL_DRAG_TYPE, id);
    event.dataTransfer.effectAllowed = 'move';
    // A loaded image replaces the browser's tab thumbnail even when it is outside the DOM.
    event.dataTransfer.setDragImage(deskDragImage, 0, 0);
    viewport.dataset.tabDrag = '';
    showToolPreview(viewport, event.clientX, event.clientY);
  }

  function overWorkspace(event: DragEvent<HTMLDivElement>) {
    if (!deskActive || !draggedTool.current || !event.dataTransfer.types.includes(DESK_TOOL_DRAG_TYPE)) return;
    event.preventDefault();
    const overDock = widgetDockRef.current?.contains(event.target as Node);
    event.dataTransfer.dropEffect = overDock ? 'none' : 'move';
    if (overDock) hideToolPreview();
    else showToolPreview(event.currentTarget, event.clientX, event.clientY);
  }

  function leaveWorkspaceDrag(event: DragEvent<HTMLDivElement>) {
    const next = event.relatedTarget;
    if (draggedTool.current && !(next instanceof Node && event.currentTarget.contains(next))) hideToolPreview();
  }

  function dropTool(event: DragEvent<HTMLDivElement>) {
    const id = draggedTool.current;
    if (!id || event.dataTransfer.getData(DESK_TOOL_DRAG_TYPE) !== id) return;
    event.preventDefault();
    endToolDrag();
    if (!widgetDockRef.current?.contains(event.target as Node)) detachTool(id, event.clientX, event.clientY);
  }

  function renderTool(id: ToolTabId, body: ReactNode) {
    const label = availableToolTabs.find(([candidate]) => candidate === id)?.[1] ?? '';
    return <DeskToolWidget key={id} id={id} label={label} active={toolActive(id)} placement={toolPlacement(id)}
      minimized={deskActive && minimized.isMinimized(`widget:${id}`)} onMinimize={() => minimized.minimize(`widget:${id}`)}
      preview={previewedTool === id ? dragSurfaceRef : undefined}
      dock={floatingToolsRef} canvas={floatingCanvasRef} registerWidget={floatingWorkspace.registerWidget}
      onDock={() => dockTool(id)} onBoundsChange={bounds => widgetLayout.saveBounds(id, bounds)}>
      {id === 'console' ? body : <SessionToolPanel id={id} active={toolActive(id)}>{body}</SessionToolPanel>}
    </DeskToolWidget>;
  }
  const [clock, setClock] = useState(() => Date.now());
  useEffect(() => { const timer = window.setInterval(() => setClock(Date.now()), 15_000); return () => window.clearInterval(timer); }, []);
  const idleLeftMs = session?.idleExpiresAt ? new Date(session.idleExpiresAt).getTime() - clock : null;
  const hardLeftMs = session?.expiresAt ? new Date(session.expiresAt).getTime() - clock : null;
  const profileName = session?.profileName || t('ui.85e2179937ff');
  const audioControl = {
    mode: connectionMode, audioTransport: stream.audioTransport, audioEnabled, audioState: stream.audioState,
    audioNotice: stream.audioNotice, audioBusy: !isRunning || busy === 'audio', audioPending: busy === 'audio',
    onUnlockAudio: stream.unlockAudio,
    onToggleAudio: !shared && can(user, 'sessions.control') && hasCapability(session, 'audio') ? () => void toggleAudio(stream.unlockAudio) : undefined,
  };
  const audioStatus = ({ disabled: t('ui.5a577d905660'), connecting: t('ui.bd3e94ec1557'), waiting: t('ui.ce51f08bf71c'), unlock: t('ui.e8d306f3eaae'), receiving: t('ui.1b4deda45c35'), silent: t('sessionAudio.silenceDetail'), unavailable: t('ui.53ba89acf405') })[stream.audioState];
  const idleWarning = session?.status === 'running' && session.ownerId === user.id && idleLeftMs !== null && idleLeftMs <= 10 * 60_000 && <div className="banner-warning session-idle-warning" role="status">
      <Icon name="alert" size={17} /><span title={t('ui.e1a23d943344')}><TranslatedText message="copy.SessionView.34b0e063" values={{ p0: Math.max(1, Math.ceil(idleLeftMs / 60_000)) }} /></span>
      <button type="button" className="button primary small" onClick={() => void extendSession()}>{t('ui.659ad690ef24')}</button>
    </div>;
  return <div className="session-layout" data-shared={shared ? access : undefined} data-workspace-mode={activeWorkspaceMode} data-desk={deskActive || undefined}
    data-overview={deskActive && windowOverviewOpen || undefined}>
    <div className="session-heading">
      <div className="session-title-row">
        <div className="session-title-top">
          <button type="button" className="back-link" onClick={onBack} aria-label={t('ui.156552b7ff38')} title={t('ui.156552b7ff38')}><Icon name="chevronLeft" size={19} /></button>
            {renaming
              ? <form className="rename-form" onSubmit={event => { event.preventDefault(); void saveLabel(); }}>
                <input id="session-label" value={labelDraft} maxLength={60} autoFocus aria-label={t('ui.6b8f3a2815e3')} placeholder={t('ui.b7fcc36a24ca')} onChange={event => setLabelDraft(event.target.value)} onKeyDown={event => { if (event.key === 'Escape') setRenaming(false); }} />
                <button type="submit" className="button primary small">{t('ui.b4d30cae5289')}</button>
                <button type="button" className="button outline small" onClick={() => setRenaming(false)}>{t('ui.8fbe9b75cbdf')}</button>
              </form>
              : <div className="session-name"><h1 title={session?.label ? session.label + ' · ' + profileName : profileName}>{session?.label || profileName}</h1>
                {session && can(user, 'sessions.control') && session.ownerId === user.id && <button type="button" className="icon-button rename-button" data-tip={t('ui.89c8e0bb6537')} aria-label={t('ui.89c8e0bb6537')} onClick={() => { setLabelDraft(session.label || ''); setRenaming(true); }}><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M4 20h4L19 9l-4-4L4 16v4ZM13.5 6.5l4 4" /></svg></button>}</div>}
        </div>
        {!shared && <button type="button" className="session-actions-toggle" aria-expanded={sessionActionsOpen} aria-controls="session-owner-actions" onClick={() => setSessionActionsOpen(open => !open)}>{t('ui.7696309c4251')}<Icon name={sessionActionsOpen ? 'close' : 'more'} size={18} /></button>}
        <div className="session-top-actions" id="session-owner-actions" data-expanded={sessionActionsOpen || undefined} onKeyDown={event => { if (event.key === 'Escape') { setSessionActionsOpen(false); document.querySelector<HTMLButtonElement>('.session-actions-toggle')?.focus(); } }}>
          {can(user, 'sessions.share') && !isPreparing && <ShareControl session={session} user={user} audience={audience} />}
          {canRecreate && (recreate === 'ask' || recreate === 'busy'
            ? <span className="recreate-confirm owner-only"><span>{recreate === 'busy' ? t('ui.0b66e15bced5') : t('ui.79d85e39f362')}</span>{recreate === 'ask' && <><button type="button" className="button primary small" onClick={() => void recreateSession()}>{t('ui.93e6073f9005')}</button><button type="button" className="button outline small" onClick={() => setRecreate('idle')}>{t('ui.8fbe9b75cbdf')}</button></>}</span>
            : <button type="button" className="button outline owner-only" onClick={() => setRecreate('ask')} title={t('ui.370dad64b98b')}><Icon name="refresh" size={17} />{t('ui.669f46232d41')}</button>)}
          {can(user, 'sessions.stop') && <button className="button danger owner-only" onClick={() => { if (session) onRelease(session); }} disabled={!session || session.status === 'stopped'}><Icon name="power" size={17} />{isPreparing ? t('ui.b37fe0616b64') : t('ui.73cf3a18cd74')}</button>}
          {onKill && <details className="session-more-actions owner-only" onKeyDown={event => { if (event.key === 'Escape') { event.currentTarget.open = false; event.currentTarget.querySelector('summary')?.focus(); } }}>
            <summary aria-label={t('ui.7075085d9334')} title={t('ui.7075085d9334')}><Icon name="more" size={20} /></summary>
            <div className="session-more-menu">
              <strong>{t('ui.ec879a5a3e40')}</strong>
              <p>{t('ui.2fb16f9f1011')}</p>
              <button type="button" className="button danger-outline" onClick={event => { event.currentTarget.closest('details')?.removeAttribute('open'); if (session) onKill(session); }} disabled={!session || session.status === 'stopped'}>{t('ui.5a8d400fc1c1')}</button>
            </div>
          </details>}
        </div>
      </div>
      <div className="session-status-row">
        <div className="session-status-items">
            {session && <SessionStatusBadge status={session.status} />}
            {!isPreparing && <SessionMediaStatus status={stream.status} format={stream.format} transport={stream.transport} streamError={stream.streamError}
              onModeChange={mode => { resetPointer(); setConnectionMode(mode); }} onReconnect={stream.reconnect} metrics={stream.metrics}
              {...audioControl} onUnlockAudio={activeWorkspaceMode === 'tools' ? audioControl.onUnlockAudio : undefined}
              onToggleAudio={activeWorkspaceMode === 'tools' ? audioControl.onToggleAudio : undefined} />}
            {!isPreparing && <StreamFpsToggle enabled={showFps} onToggle={() => setShowFps(value => !value)} />}
            <SessionAdbControl ref={adbControlRef} sessionId={sessionId} session={session} user={user} isPreparing={isPreparing} />
            <details ref={sessionMetadataRef} className="session-metadata">
              <summary className="session-badge" aria-label={t('ui.a1ea04f1a70b')} title={t('ui.a1ea04f1a70b')}><Icon name="info" size={16} /><span>{t('ui.a1ea04f1a70b')}</span><Icon name="chevronDown" size={16} /></summary>
              <div className="session-metadata-body"><dl><div><dt>{t('ui.e77a383ee52d')}</dt><dd>{session?.hostName || '—'}</dd></div><div><dt>{t('ui.f7aa03484689')}</dt><dd>#{sessionId.slice(0, 8)}</dd></div><div><dt>{t('ui.0a39fbc65169')}</dt><dd>{timeLabel(session?.createdAt)}</dd></div>
                {!isPreparing && <><div><dt>{t('ui.c476ef70003f')}</dt><dd>{stream.status === 'live' ? stream.transport === 'webrtc' ? t('ui.cffd062854c1') : stream.format === 'video' ? t('technical.webSocketScrcpy') : t('ui.3dce224a18f5') : t('ui.bd3e94ec1557')}</dd></div><div><dt>{t('ui.6a40ca96136a')}</dt><dd>{audioStatus}{stream.audioNotice ? ': ' + stream.audioNotice : ''}</dd></div></>}
              </dl>
              {!shared && !isPreparing && <p>{session?.ownerId === user.id ? t('ui.bb561792253b') : t('ui.113a937fb02e')}{audienceDescription(audience)}</p>}
              {session?.adminAccess && session.ownerId === user.id && <p><TranslatedText message="copy.SessionView.f633173d" values={{ p0: session.adminAccess.username, p1: timeLabel(session.adminAccess.at) }} /></p>}</div>
            </details>
        </div>
        {!shared && !isPreparing && <div className="workspace-mode-bar" role="group" aria-label={t('ui.7920d43e70db')}>
          <div className="workspace-mode-buttons">
            <button type="button" className="workspace-positioned-view" data-workspace-choice="split" aria-pressed={activeWorkspaceMode === 'split'}
              aria-label={t('ui.de5c415b1d45')} title={t('ui.de5c415b1d45')} onClick={() => changeWorkspaceMode('split')}><Icon name="grid" size={16} /><span>{t('ui.de5c415b1d45')}</span></button>
            <button ref={deskTrigger} type="button" className="workspace-positioned-view workspace-enter-desk" data-workspace-choice="desk"
              aria-pressed={deskActive} aria-label={t('session.workspace.desk')} title={t('session.workspace.desk')} onClick={openDesk}>
              <Icon name="expand" size={16} /><span>{t('session.workspace.desk')}</span>
            </button>
            <WorkspaceDefaultButton className="workspace-default-view" selected={defaultView} disabled={!canSaveDefaultLayout} onSelect={saveDefaultWorkspaceMode} />
            <div className="workspace-quick-views">
              <button type="button" className="workspace-standalone-view" data-workspace-choice="screen" aria-pressed={activeWorkspaceMode === 'screen'}
                aria-label={t('ui.c062341615dc')} title={t('ui.c062341615dc')} onClick={() => changeWorkspaceMode('screen')}>
                <Icon name="phone" size={16} /><span>{t('ui.c062341615dc')}</span>
              </button>
              <button type="button" className="workspace-standalone-view" data-workspace-choice="tools" aria-pressed={activeWorkspaceMode === 'tools'}
                aria-label={t('ui.4e90074f740b')} title={t('ui.4e90074f740b')} onClick={() => changeWorkspaceMode('tools')}>
                <Icon name="terminal" size={16} /><span>{t('ui.4e90074f740b')}</span>
              </button>
            </div>
          </div>
        </div>}
      </div>
    </div>

    {idleWarning}
    {session?.status === 'running' && hardLeftMs !== null && hardLeftMs <= 30 * 60_000 && <div className="banner-warning" role="status">
      <Icon name="alert" size={17} /><span><TranslatedText message="copy.SessionView.a54f5c0c" values={{ p0: new Date(session.expiresAt!).toLocaleTimeString(getLocale(), { hour: '2-digit', minute: '2-digit' }) }} /></span>
    </div>}
    {shared && <SharedBanner ownerName={session?.ownerName} mode={access === 'view' ? 'view' : 'control'} />}
    {sessionError && <div className="banner-error" role="alert"><Icon name="alert" size={17} />{localizeText(sessionError)}<button onClick={() => void refresh()}>{t('ui.5189135a6110')}</button></div>}
    {session?.id === sessionId && <SessionArtifacts sessionId={sessionId} ownerId={session.ownerId} user={user} access={access} />}
    {isPreparing ? <SessionStartupProgress progress={session?.startupProgress}/> : <>
    {deskActive && <DeskWindowOverview open={windowOverviewOpen} windows={deskOverviewWindows} workspace={floatingWorkspace}
      zoom={floatingWorkspace.deskZoom} onZoom={floatingWorkspace.changeDeskZoom} onResetLayout={() => { minimized.clear(); floatingWorkspace.reset(); }}
      onSaveLayout={emulated ? () => {
        const snapshot = floatingWorkspace.snapshotLayout();
        return snapshot ? saveDeskLayoutTemplate(user.id, snapshot) : false;
      } : undefined}
      onOpenChange={setWindowOverviewOpen} onSelect={showFloatingWindow} onExitDesk={leaveDesk} />}
    {deskActive && <DeskMinimizedWindows windows={deskOverviewWindows} minimized={minimized} onRestore={showFloatingWindow} />}
    {deskActive && <div className="desk-grid" aria-hidden="true"><div className="desk-grid-pattern" ref={deskGridRef}/></div>}
    <div className="workspace-grid" data-console-resized={consoleResized || undefined} data-landscape={landscape || undefined} data-desk={deskActive || undefined} ref={workspaceRef}
      dir={deskActive ? 'ltr' : undefined} role={deskActive ? 'region' : undefined} tabIndex={deskActive ? 0 : undefined}
      aria-label={deskActive ? t('session.workspace.desk') : undefined}
      aria-describedby={deskActive ? 'desk-exit-hint' : undefined}
      onDragOver={overWorkspace} onDragLeave={leaveWorkspaceDrag} onDrop={dropTool}
      onDoubleClick={event => {
        if (deskActive && !draggedTool.current && (event.target === floatingCanvasRef.current ||
          event.target === floatingCanvasRef.current?.parentElement || event.target === event.currentTarget)) {
          setWindowOverviewOpen(true);
        }
      }}
      style={{ '--console-width': consoleWidth + 'px', '--viewer-width': viewerWidth + 'px', '--device-aspect': stream.size.width / Math.max(1, stream.size.height) } as CSSProperties}>
      <div className="session-floating-plane"><div className="session-floating-canvas" ref={floatingCanvasRef}>
      {deskActive && <div className="desk-drag-surface" ref={dragSurfaceRef} hidden inert aria-hidden="true" />}
      <section className="viewer-panel" dir="ltr" aria-label={t('ui.4547b46d3c0c')} ref={floatingDeviceRef}
        data-window={deskActive ? 'device' : undefined} data-controls-edge={controlsPlacement.edge} hidden={deskActive && minimized.isMinimized('device')}>
        {deskActive && <FloatingWindowResizeHandles name="device" />}
        <DeviceControls onKey={navKey} canControl={canControl} capture={capture} captureReady={captureReady} placement={controlsPlacement}
          workspaceMove={deskActive && <><FloatingWindowMove name="device" className="device-control" /><DeskWindowMinimize name="device" label={t('ui.e6033cd72f50')} onMinimize={() => minimized.minimize('device')} /></>}
          textInput={!readOnly && <DeviceTextInput key={sessionId} active={shared || activeWorkspaceMode !== 'tools'} canSend={canControl}
            onSend={text => sendInput({ kind: 'text', text })} />}
          audio={(audioEnabled || audioControl.onToggleAudio) && <SessionAudioControl rail {...audioControl} />}
          rotate={!shared && hasCapability(session, 'rotate') ? { landscape, busy: !isRunning || busy === 'rotate', onClick: () => void toggleRotate(stream.status === 'live' ? landscape : session?.orientation === 'landscape') } : undefined}
          network={!shared && hasCapability(session, 'network') ? { enabled: networkEnabled, busy: !isRunning || busy === 'network', onClick: () => void toggleNetwork() } : undefined}
          upload={!shared && can(user, 'sessions.files') ? { pending: uploading.length > 0, disabled: !isRunning || uploading.length > 0, onClick: () => chooseDeviceFiles() } : undefined} />
        <input ref={fileInputRef} type="file" multiple hidden onChange={event => { if (event.target.files) void uploadFiles(event.target.files); event.target.value = ''; }} />
        <div className="viewer-stage" dir={getDirection()} ref={screenRef} onDragEnter={dragEnter} onDragOver={dragOver} onDragLeave={dragLeave} onDragEnd={resetDrag} onDrop={dropFiles}>
          <div className="session-device-frame" style={{ width: stream.size.width * frameScale, height: stream.size.height * frameScale }}>
          <div className={'device-screen ' + (landscape ? 'landscape' : 'portrait')}>
            <img ref={stream.imageRef} alt={t('ui.b4a6c9bc414c')} className={stream.format === 'image' ? 'active-frame' : ''} draggable={false} onLoad={() => setImageFrameReady(true)} onError={() => setImageFrameReady(false)} />
            <canvas ref={stream.canvasRef} className={stream.format === 'video' ? 'active-frame' : ''} />
            {showFps && stream.status === 'live' && <StreamFps value={stream.metrics.fps} />}
            <div className="touch-layer" role="application" aria-label={t('ui.684de2e969ef')} tabIndex={readOnly ? -1 : 0} onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={pointerUp} onPointerCancel={pointerCancel} onLostPointerCapture={pointerCancel} onKeyDown={deviceKeyDown}><span ref={touchIndicator.markerRef} className="session-touch-marker" aria-hidden="true" hidden /></div>
            {(session && (session.status === 'error' || (session.error && (session.status === 'stopping' || session.status === 'stopped')))) ? <div className="stream-placeholder"><div className="placeholder-device"><Icon name="alert" size={34}/></div><h3>{t('ui.f70ff6228697')}</h3><p>{session.error || t('ui.2a05b00bc38f')}</p></div> : stream.status !== 'live' && <div className="stream-placeholder"><div className="placeholder-device"><Icon name="phone" size={38} /></div><h3>{stream.status === 'connecting' ? t('ui.bd77b9fa4fd6') : stream.status === 'unsupported' ? t('ui.3a6ec360f375') : t('ui.fb3ce9cae1e8')}</h3><p>{stream.streamError || t('ui.ebcb4d3177c6')}</p>{stream.status !== 'connecting' && <button className="button ghost-light" onClick={stream.reconnect}><Icon name="refresh" size={16} />{t('ui.2de34a1774f6')}</button>}</div>}
            {dragging && <div className="drop-overlay"><Icon name="upload" size={34} /><strong>{t('ui.9c12eed10791')}</strong><span>{t('ui.4b2f4b989bf1')}</span></div>}
          </div>
          {canResizeDevice && ['nw', 'ne', 'sw', 'se'].map(corner => <div key={corner} className="device-resize-handle" data-corner={corner}
            role="slider" tabIndex={corner === 'se' ? 0 : -1} aria-label={t('session.workspace.resizeDevice')}
            aria-valuemin={deviceSize.min} aria-valuemax={deviceSize.max} aria-valuenow={deviceSize.value} aria-valuetext={dimensionLabel}
            title={t('session.workspace.resizeDevice')}
            {...deviceSize.pointerHandlers(event => {
              const rect = event.currentTarget.parentElement!.getBoundingClientRect();
              const x = event.clientX, y = event.clientY;
              const dx = corner.endsWith('e') ? rect.width : -rect.width;
              const dy = corner.startsWith('s') ? rect.height : -rect.height;
              const factor = 2 * deviceSize.value / (dx * dx + dy * dy);
              return move => ((move.clientX - x) * dx + (move.clientY - y) * dy) * factor;
            })}
            onKeyDown={event => deviceSize.resizeWithKeyboard(event, 5, ['ArrowUp', 'ArrowRight'], ['ArrowDown', 'ArrowLeft'])}
          />)}
          </div>
        </div>
      </section>
      {!shared && <section className="tool-panel terminal-panel" aria-label={t('ui.fecfbc6e1053')} data-active-tool={dockedTool} data-console-height-resized={!deskActive && consoleHeightResized && dockedTool === 'console' && !catalogOpen || undefined}
        ref={floatingToolsRef} data-window={deskActive ? 'tools' : undefined} dir={deskActive ? getDirection() : undefined} hidden={deskActive && minimized.isMinimized('tools')}>
        {deskActive && <FloatingWindowResizeHandles name="tools" />}
        <div className="session-tool-tabs-strip" ref={widgetDockRef} data-window-move={deskActive ? 'tools' : undefined} data-widget-dock={deskActive || undefined}>
          {deskActive && <FloatingWindowMove name="tools" />}
          {deskActive && availableToolTabs.length > 0 && !dockedToolTabs.length ? <span className="desk-empty-tabs">{t('session.workspace.dockHere')}</span>
          : <div className="tool-tabs" ref={bindHorizontalWheel} role="tablist" aria-label={t('ui.fecfbc6e1053')} onKeyDown={event => {
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key) || !dockedToolTabs.length) return;
            event.preventDefault();
            const current = dockedToolTabs.findIndex(([id]) => id === dockedTool);
            const next = event.key === 'Home' ? 0 : event.key === 'End' ? dockedToolTabs.length - 1
              : (current + (event.key === (getDirection() === 'rtl' ? 'ArrowRight' : 'ArrowLeft') ? -1 : 1) + dockedToolTabs.length) % dockedToolTabs.length;
            const id = dockedToolTabs[next][0];
            setToolTab(id);
            const tab = event.currentTarget.querySelector<HTMLButtonElement>('#tool-tab-' + id);
            if (tab) focusToolTab(tab);
          }}>{dockedToolTabs.map(([id, label]) => <button key={id} type="button" role="tab" id={'tool-tab-' + id}
            aria-controls={'tool-panel-' + id} aria-selected={dockedTool === id} tabIndex={dockedTool === id ? 0 : -1}
            className={dockedTool === id ? 'active' : ''} onClick={() => setToolTab(id)}
            draggable={deskActive} title={deskActive ? t('session.workspace.detachTool') : undefined}
            aria-keyshortcuts={deskActive ? 'Alt+Enter' : undefined}
            onKeyDown={event => {
              if (deskActive && event.altKey && event.key === 'Enter') { event.preventDefault(); detachTool(id); }
            }}
            onDragStart={event => beginToolDrag(event, id)}
            onDragEnd={endToolDrag}>{label}</button>)}</div>}
          {deskActive && <div className="floating-desk-actions">
            <DeskWindowMinimize name="tools" label={t('ui.fecfbc6e1053')} onMinimize={() => minimized.minimize('tools')} />
            <WorkspaceDefaultButton className="floating-desk-default" selected={defaultView} onSelect={saveDefaultWorkspaceMode} size={18} />
          </div>}
        </div>
        {!deskActive && <div className="console-width-handle" role="separator" aria-orientation="vertical" aria-label={t('ui.aad9553c58e7')} aria-valuemin={minConsoleWidth()} aria-valuemax={maxConsoleWidth()} aria-valuenow={visibleConsoleSize.width || Math.min(consoleWidth, maxConsoleWidth())} tabIndex={0} onPointerDown={startWidthResize} onPointerMove={moveWidthResize} onPointerUp={endWidthResize} onPointerCancel={endWidthResize} onLostPointerCapture={endWidthResize} title={t('ui.84def31d6544')} onKeyDown={event => resizeConsoleWithKeyboard(event, 'width')}><span /></div>}
      </section>}
      </div></div>
      {!shared && <>
        {renderTool('console', <SessionConsolePanel console={sessionConsole} active={toolActive('console')} running={isRunning}
          height={consoleHeight} resized={consoleResized || consoleHeightResized} onResetSize={resetConsoleSize}
          heightHandle={!deskActive && <div className="console-height-handle" role="separator" aria-orientation="horizontal" aria-label={t('ui.61c0f7efe428')} aria-valuemin={180} aria-valuemax={maxConsoleHeight()} aria-valuenow={visibleConsoleSize.height || Math.min(consoleHeight, maxConsoleHeight())} tabIndex={0} onPointerDown={startHeightResize} onPointerMove={moveHeightResize} onPointerUp={endHeightResize} onPointerCancel={endHeightResize} onLostPointerCapture={endHeightResize} title={t('ui.828ce3497805')} onKeyDown={event => resizeConsoleWithKeyboard(event, 'height')}><span /></div>}
          canUpload={can(user, 'sessions.files')} canUseAdb={can(user, 'sessions.adb')} uploading={uploading.length > 0}
          onChooseFiles={chooseDeviceFiles}
          onOpenApps={() => { setToolTab('apps'); if (!deskActive) changeWorkspaceMode('tools'); else if (toolPlacement('apps')) showFloatingWindow('widget:apps'); else minimized.restore('tools'); }}
          onOpenAdb={() => { if (deskActive) leaveDesk(); adbControlRef.current?.open(); }} />)}
        {renderTool('logs', <LogcatPanel panelId="tool-panel-logs" sessionId={sessionId} active={toolActive('logs')} running={isRunning} />)}
        {renderTool('info', <DeviceInfoPanel panelId="tool-panel-info" sessionId={sessionId} active={toolActive('info')} running={isRunning} />)}
        {renderTool('env', <EnvPanel panelId="tool-panel-env" sessionId={sessionId} active={toolActive('env')} running={canReadEnvironment} readForViewer={canReadEnvironment} onShowTouchesChange={onShowTouchesChange} nativeTouches={stream.nativeTouches} />)}
        {renderTool('traffic', <NetworkPanel sessionId={sessionId} active={toolActive('traffic')} running={isRunning} canExport={can(user, 'sessions.files')} onExpand={!deskActive && activeWorkspaceMode !== 'tools' ? () => changeWorkspaceMode('tools') : undefined} />)}
        {renderTool('webviews', <WebViewsPanel sessionId={sessionId} active={toolActive('webviews')} running={isRunning} />)}
        {toolAllowed('performance') && renderTool('performance', <PerformancePanel key={sessionId} sessionId={sessionId}
          active={toolActive('performance')} running={isRunning}
          ended={session?.status === 'stopped' || session?.status === 'error'} />)}
        {renderTool('apps', <AppsPanel panelId="tool-panel-apps" sessionId={sessionId} active={toolActive('apps')} running={isRunning} />)}
      </>}
    </div>
    </>}
  </div>;
}
