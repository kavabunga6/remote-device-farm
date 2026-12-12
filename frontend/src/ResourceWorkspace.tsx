import { useCallback, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import type { DeskLayoutTemplate } from './deskLayoutTemplate';
import { useWorkspaceDeskShortcuts } from './useWorkspaceDeskShortcuts';
import { getDirection, t } from './i18n';
import { SessionHeading, SessionWarnings, type SessionHeadingProps } from './SessionHeading';
import { DeviceWorkspaceModes } from './DeviceWorkspaceModes';
import { DevicePaneDivider } from './DeviceFrame';
import type { useSessionWorkspaceMode } from './useSessionWorkspaceMode';
import { DeviceWorkspacePanel, type DevicePanelModel } from './DeviceWorkspacePanel';
import type { WorkspaceWindowName } from './deskWindowGeometry';
import { useFloatingSessionWorkspace } from './useFloatingSessionWorkspace';
import { FloatingWindowMove, FloatingWindowResizeHandles } from './FloatingWorkspaceControls';
import { DeskWindowOverview, type DeskOverviewWindow } from './DeskWindowOverview';
import { DeskMinimizedWindows, DeskWindowMinimize, useDeskMinimizedWindows } from './DeskMinimizedWindows';
import { WorkspaceToolTabs, useWorkspaceToolWindows, type WorkspaceToolTab } from './WorkspaceToolTabs';
import './FloatingWorkspace.css';
import './SessionTools.css';
import './DeviceWorkspace.css';
import './SessionMenu.css';

type WorkspaceProps = {
  allowed: boolean;
  layoutId?: string; legacyDeviceId?: string; layoutTemplate?: DeskLayoutTemplate | null; onSaveLayout?: (layout: DeskLayoutTemplate) => boolean;
  aspect: number; aspectPending?: boolean; deviceLabel: string; className?: string; screenBusy?: boolean; screenRef?: RefObject<HTMLDivElement | null>;
  heading: Omit<SessionHeadingProps, 'modes' | 'headingRef'>; mode: ReturnType<typeof useSessionWorkspaceMode>;
  mobile?: DevicePanelModel & { sharedAccess?: 'view' | 'control';
    onEnterDesk?: () => void; consoleHeightResized?: boolean;
    onSelectedTab?: (id: string) => void; preloadScreen?: boolean;
    beforeWorkspace?: ReactNode };
  notices?: ReactNode; startup?: ReactNode;
  renderScreen: (visible: boolean, move: ReactNode, minimize: ReactNode) => ReactNode;
  toolTabs: WorkspaceToolTab[]; toolIds: readonly string[]; contextLossTab?: string; onContextLoss?: (host: HTMLElement) => void;
  renderTools: (tools: ReturnType<typeof useWorkspaceToolWindows>, desk: boolean, actions: { openTool: (id: string) => void; revealDevice: () => void }) => ReactNode;
};

export function ResourceWorkspace(props: WorkspaceProps) {
  const { allowed, layoutId, deviceLabel, mode, toolTabs, onSaveLayout } = props;
  const { sessionId, user, session, onChange } = props.heading;
  const starting = Boolean(props.startup);
  const defaultScreenRef = useRef<HTMLDivElement>(null);
  const deviceRef = props.screenRef ?? defaultScreenRef;
  const deskActive = allowed && mode.deskActive;
  const mobile = props.mobile;
  const sharedAccess = mobile?.sharedAccess;
  const isMobileDevice = Boolean(mobile);
  const browserViewport = useRef<HTMLDivElement>(null);
  const viewportRef = mobile?.workspace.workspaceRef ?? browserViewport;
  const planeRef = useRef<HTMLDivElement>(null);
  const deskGridRef = useRef<HTMLDivElement>(null);
  const toolsRef = useRef<HTMLElement>(null);
  const headingRef = useRef<HTMLElement>(null);
  const deskTrigger = useRef<HTMLButtonElement>(null);
  const minimized = useDeskMinimizedWindows({ userId: user.id, layoutId, active: deskActive });
  const [overviewOpen, setOverviewOpen] = useState(false);
  const floating = useFloatingSessionWorkspace({ active: deskActive, userId: user.id, sessionId,
    layoutId, layoutTemplate: props.layoutTemplate, legacyDeviceId: props.legacyDeviceId,
    aspect: props.aspectPending ? undefined : props.aspect, viewportRef, canvasRef: planeRef, deskGridRef,
    deviceRef, toolsRef });
  const tools = useWorkspaceToolWindows({ userId: user.id, layoutId, layoutTemplate: props.layoutTemplate,
    toolsVisible: mode.activeWorkspaceMode !== 'screen', deskActive, availableTabs: toolTabs,
    toolIds: props.toolIds, viewport: viewportRef, canvas: planeRef, dock: toolsRef, floating, minimized,
    onContextLoss: props.onContextLoss, contextLossTab: props.contextLossTab });
  const leaveDesk = useCallback(() => {
    floating.saveCamera(); setOverviewOpen(false); mode.changeWorkspaceMode('split');
  }, [floating.saveCamera, mode.changeWorkspaceMode]);
  const selectWindow = (name: WorkspaceWindowName) => {
    if (minimized.isMinimized(name)) flushSync(() => minimized.restore(name));
    floating.jump(name);
    planeRef.current?.querySelector<HTMLButtonElement>(`button[data-window-move="${name}"]`)?.focus({ preventScroll: true });
  };
  const revealDevice = () => {
    if (deskActive) selectWindow('device');
  };
  const openTool = (id: string) => {
    if (!toolTabs.some(tab => tab.id === id)) return;
    tools.select(id);
    if (!deskActive) mode.changeWorkspaceMode('tools');
    else if (tools.placement(id)) selectWindow(`widget:${id}`);
    else minimized.restore('tools');
  };
  const onSelectedTab = mobile?.onSelectedTab;
  useLayoutEffect(() => {
    if (tools.selectedId) onSelectedTab?.(tools.selectedId);
  }, [tools.selectedId, onSelectedTab]);
  const deskWindows: DeskOverviewWindow[] = [
    { name: 'device', label: deviceLabel, minimized: minimized.isMinimized('device') },
    { name: 'tools', label: t('ui.fecfbc6e1053'), minimized: minimized.isMinimized('tools') },
    ...toolTabs.flatMap(({ id, label }): DeskOverviewWindow[] => tools.placement(id)
      ? [{ name: `widget:${id}`, label, minimized: minimized.isMinimized(`widget:${id}`), returnToTabs: () => tools.returnToTabs(id, false) }] : []),
  ];
  useWorkspaceDeskShortcuts(deskActive, viewportRef, deskTrigger, overviewOpen, setOverviewOpen, leaveDesk);
  useLayoutEffect(() => {
    const element = viewportRef.current;
    if (!element || isMobileDevice) return;
    let frame = 0;
    const measure = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const top = element.getBoundingClientRect().top + window.scrollY;
        const height = Math.max(240, (window.visualViewport?.height ?? innerHeight) - top - 16);
        element.style.setProperty('--browser-viewport-height', Math.floor(height) + 'px');
      });
    };
    const observer = new ResizeObserver(measure);
    if (headingRef.current) observer.observe(headingRef.current);
    window.addEventListener('resize', measure);
    window.visualViewport?.addEventListener('resize', measure);
    measure();
    return () => { observer.disconnect(); cancelAnimationFrame(frame); window.removeEventListener('resize', measure); window.visualViewport?.removeEventListener('resize', measure); };
  }, [deskActive, allowed, starting, isMobileDevice]);
  const shown = starting || (mode.activeWorkspaceMode !== 'tools' && (!deskActive || !minimized.isMinimized('device')));
  const move = deskActive && <FloatingWindowMove name="device"/>;
  const minimize = deskActive && <DeskWindowMinimize name="device" label={deviceLabel} onMinimize={() => minimized.minimize('device')}/>;
  return <section className={['session-layout', mobile && 'device-workspace', !mobile && 'browser-session', props.className].filter(Boolean).join(' ')} data-desk={deskActive || undefined}
    data-shared={sharedAccess} data-workspace-mode={mobile ? mode.activeWorkspaceMode : deskActive ? 'desk' : 'split'} data-overview={deskActive && overviewOpen || undefined} aria-labelledby="device-session-heading">
    <SessionHeading {...props.heading} compact={isMobileDevice && !starting && allowed} headingRef={headingRef} modes={allowed && !sharedAccess && !starting &&
      <DeviceWorkspaceModes mode={mode} deskTrigger={deskTrigger} standaloneViews={isMobileDevice}
        openDesk={() => { mobile?.onEnterDesk?.(); mode.changeWorkspaceMode('desk'); }}/>}/>
    {!allowed ? <p className="banner-error" role="alert">{t('browser.unavailable')}</p> : <>
      {deskActive && <DeskWindowOverview open={overviewOpen} windows={deskWindows}
        workspace={floating} zoom={floating.deskZoom} onZoom={floating.changeDeskZoom} onResetLayout={() => { minimized.clear(); floating.reset(); }}
        onSaveLayout={onSaveLayout && (() => {
          const snapshot = floating.snapshotLayout();
          return snapshot ? onSaveLayout(snapshot) : false;
        })}
        onOpenChange={setOverviewOpen} onSelect={selectWindow} onExitDesk={leaveDesk}/>}
      {deskActive && <DeskMinimizedWindows windows={deskWindows} minimized={minimized} onRestore={selectWindow}/>}
      {deskActive && <div className="desk-grid" aria-hidden="true"><div className="desk-grid-pattern" ref={deskGridRef}/></div>}
      {props.notices}
      {mobile && onChange && <SessionWarnings user={user} session={session} sessionId={sessionId} onChange={onChange}/>}
      {mobile?.beforeWorkspace}
      {props.startup}
      {(!starting || mobile?.preloadScreen) && <div hidden={starting} inert={starting} className={mobile ? 'workspace-grid' : 'workspace-grid browser-workspace'} ref={viewportRef}
        data-landscape={mobile && props.aspect > 1 || undefined} data-console-resized={mobile?.workspace.consoleResized || undefined}
        style={mobile ? { '--console-width': mobile.workspace.consoleWidth + 'px', '--viewer-width': mobile.workspace.viewerWidth + 'px', '--device-aspect': props.aspect } as CSSProperties : undefined} data-desk={deskActive || undefined}
        dir={deskActive ? 'ltr' : undefined} role={deskActive ? 'region' : undefined} tabIndex={deskActive ? 0 : undefined}
        aria-label={deskActive ? t('session.workspace.desk') : undefined} aria-describedby={deskActive ? 'desk-exit-hint' : undefined}
        onDoubleClick={event => { if (deskActive && [event.currentTarget, planeRef.current, planeRef.current?.parentElement].includes(event.target as HTMLDivElement)) setOverviewOpen(true); }}
        {...tools.dragHandlers}>
        <div className="session-floating-plane"><div className="session-floating-canvas" ref={planeRef}>
          {deskActive && <div className="desk-drag-surface" ref={tools.dragSurfaceRef} hidden inert aria-hidden="true"/>}
          <section ref={deviceRef} className={mobile ? 'viewer-panel' : 'browser-screen'} dir={mobile ? 'ltr' : undefined}
            aria-label={deviceLabel} data-window={deskActive ? 'device' : undefined} aria-busy={props.screenBusy}
            data-controls-edge={mobile?.placement.edge ?? 'top'} hidden={deskActive && minimized.isMinimized('device')}>
            {deskActive && <FloatingWindowResizeHandles name="device"/>}
            {mobile ? <DeviceWorkspacePanel model={mobile} userId={user.id} shown={shown}
              resizable={!starting && !sharedAccess && !deskActive && mode.activeWorkspaceMode !== 'tools'}
              status={props.heading.statusItems} move={move} minimize={minimize}>
              {props.renderScreen(shown, null, null)}
            </DeviceWorkspacePanel> : props.renderScreen(shown, move, minimize)}
          </section>
          {!sharedAccess && !starting && <section className={mobile ? 'tool-panel terminal-panel' : 'browser-tools tool-panel terminal-panel'} ref={toolsRef} data-window={deskActive ? 'tools' : undefined}
            data-console-height-resized={!deskActive && mobile?.consoleHeightResized && tools.selectedId === 'console' || undefined}
            data-active-tool={tools.selectedId} dir={getDirection()} aria-label={t('ui.fecfbc6e1053')} hidden={deskActive && minimized.isMinimized('tools')}>
            {mobile && mode.activeWorkspaceMode === 'split' && <DevicePaneDivider workspace={mobile.workspace}/>}
            <WorkspaceToolTabs device={isMobileDevice} model={tools} deskActive={deskActive} defaultView={mode.defaultView} onDefaultView={mode.saveDefaultWorkspaceMode}
              onMinimize={() => minimized.minimize('tools')}/>
            {!mobile && !toolTabs.length && <p className="browser-tools-empty">{t('browser.readOnly')}</p>}
            {deskActive && <FloatingWindowResizeHandles name="tools"/>}
          </section>}
          {!sharedAccess && !starting && props.renderTools(tools, deskActive, { openTool, revealDevice })}
        </div></div>
      </div>}
    </>}
  </section>;
}
