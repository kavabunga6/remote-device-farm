import { useCallback, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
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
  layoutId?: string; legacyDeviceId?: string; layoutTemplate?: DeskLayoutTemplate | null; onSaveLayout?: (layout: DeskLayoutTemplate) => boolean;
  aspect: number; aspectPending?: boolean; deviceLabel: string;
  heading: Omit<SessionHeadingProps, 'modes' | 'compact'>; mode: ReturnType<typeof useSessionWorkspaceMode>;
  mobile: DevicePanelModel & { sharedAccess?: 'view' | 'control';
    onEnterDesk?: () => void; consoleHeightResized?: boolean;
    onSelectedTab?: (id: string) => void;
    beforeWorkspace?: ReactNode };
  startup?: ReactNode;
  onScreenVisibilityChange?: (visible: boolean) => void;
  renderScreen: () => ReactNode;
  toolTabs: WorkspaceToolTab[]; toolIds: readonly string[];
  renderTools: (tools: ReturnType<typeof useWorkspaceToolWindows>, actions: { openTool: (id: string) => void; revealDevice: () => void }) => ReactNode;
};

export function ResourceWorkspace(props: WorkspaceProps) {
  const { layoutId, deviceLabel, mode, toolTabs, onSaveLayout } = props;
  const { sessionId, user, session, onChange } = props.heading;
  const starting = Boolean(props.startup);
  const deviceRef = useRef<HTMLDivElement>(null);
  const deskActive = mode.deskActive;
  const mobile = props.mobile;
  const sharedAccess = mobile.sharedAccess;
  const viewportRef = mobile.workspace.workspaceRef;
  const planeRef = useRef<HTMLDivElement>(null);
  const deskGridRef = useRef<HTMLDivElement>(null);
  const toolsRef = useRef<HTMLElement>(null);
  const deskTrigger = useRef<HTMLButtonElement>(null);
  const minimized = useDeskMinimizedWindows({ userId: user.id, layoutId, active: deskActive });
  const [overviewOpen, setOverviewOpen] = useState(false);
  const floating = useFloatingSessionWorkspace({ active: deskActive, userId: user.id, sessionId,
    layoutId, layoutTemplate: props.layoutTemplate, legacyDeviceId: props.legacyDeviceId,
    aspect: props.aspectPending ? undefined : props.aspect, viewportRef, canvasRef: planeRef, deskGridRef,
    deviceRef, toolsRef });
  const tools = useWorkspaceToolWindows({ userId: user.id, layoutId, layoutTemplate: props.layoutTemplate,
    toolsVisible: mode.activeWorkspaceMode !== 'screen', deskActive, availableTabs: toolTabs,
    toolIds: props.toolIds, viewport: viewportRef, canvas: planeRef, dock: toolsRef, floating, minimized });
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
  const onSelectedTab = mobile.onSelectedTab;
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
  const shown = starting || (mode.activeWorkspaceMode !== 'tools' && (!deskActive || !minimized.isMinimized('device')));
  const { onScreenVisibilityChange } = props;
  useLayoutEffect(() => { onScreenVisibilityChange?.(shown); }, [shown, onScreenVisibilityChange]);
  const move = deskActive && <FloatingWindowMove name="device"/>;
  const minimize = deskActive && <DeskWindowMinimize name="device" label={deviceLabel} onMinimize={() => minimized.minimize('device')}/>;
  return <section className="session-layout device-workspace" data-desk={deskActive || undefined}
    data-shared={sharedAccess} data-workspace-mode={mode.activeWorkspaceMode} data-overview={deskActive && overviewOpen || undefined} aria-labelledby="device-session-heading">
    <SessionHeading {...props.heading} compact={!starting} modes={!sharedAccess && !starting &&
      <DeviceWorkspaceModes mode={mode} deskTrigger={deskTrigger}
        openDesk={() => { mobile.onEnterDesk?.(); mode.changeWorkspaceMode('desk'); }}/>}/>
    {deskActive && <DeskWindowOverview open={overviewOpen} windows={deskWindows}
      workspace={floating} zoom={floating.deskZoom} onZoom={floating.changeDeskZoom} onResetLayout={() => { minimized.clear(); floating.reset(); }}
      onSaveLayout={onSaveLayout && (() => {
        const snapshot = floating.snapshotLayout();
        return snapshot ? onSaveLayout(snapshot) : false;
      })}
      onOpenChange={setOverviewOpen} onSelect={selectWindow} onExitDesk={leaveDesk}/>}
    {deskActive && <DeskMinimizedWindows windows={deskWindows} minimized={minimized} onRestore={selectWindow}/>}
    {deskActive && <div className="desk-grid" aria-hidden="true"><div className="desk-grid-pattern" ref={deskGridRef}/></div>}
    {onChange && <SessionWarnings user={user} session={session} sessionId={sessionId} onChange={onChange}/>}
    {mobile.beforeWorkspace}
    {props.startup}
    {!starting && <div className="workspace-grid" ref={viewportRef}
      data-landscape={props.aspect > 1 || undefined} data-console-resized={mobile.workspace.consoleResized || undefined}
      style={{ '--console-width': mobile.workspace.consoleWidth + 'px', '--viewer-width': mobile.workspace.viewerWidth + 'px', '--device-aspect': props.aspect } as CSSProperties} data-desk={deskActive || undefined}
      dir={deskActive ? 'ltr' : undefined} role={deskActive ? 'region' : undefined} tabIndex={deskActive ? 0 : undefined}
      aria-label={deskActive ? t('session.workspace.desk') : undefined} aria-describedby={deskActive ? 'desk-exit-hint' : undefined}
      onDoubleClick={event => { if (deskActive && [event.currentTarget, planeRef.current, planeRef.current?.parentElement].includes(event.target as HTMLDivElement)) setOverviewOpen(true); }}
      {...tools.dragHandlers}>
      <div className="session-floating-plane"><div className="session-floating-canvas" ref={planeRef}>
        {deskActive && <div className="desk-drag-surface" ref={tools.dragSurfaceRef} hidden inert aria-hidden="true"/>}
        <section ref={deviceRef} className="viewer-panel" dir="ltr"
          aria-label={deviceLabel} data-window={deskActive ? 'device' : undefined}
          data-controls-edge={mobile.placement.edge ?? 'top'} hidden={deskActive && minimized.isMinimized('device')}>
          {deskActive && <FloatingWindowResizeHandles name="device"/>}
          <DeviceWorkspacePanel model={mobile} userId={user.id} shown={shown}
            resizable={!sharedAccess && !deskActive && mode.activeWorkspaceMode !== 'tools'}
            status={props.heading.statusItems} move={move} minimize={minimize}>
            {props.renderScreen()}
          </DeviceWorkspacePanel>
        </section>
        {!sharedAccess && <section className="tool-panel terminal-panel" ref={toolsRef} data-window={deskActive ? 'tools' : undefined}
          data-console-height-resized={!deskActive && mobile.consoleHeightResized && tools.selectedId === 'console' || undefined}
          data-active-tool={tools.selectedId} dir={getDirection()} aria-label={t('ui.fecfbc6e1053')} hidden={deskActive && minimized.isMinimized('tools')}>
          {mode.activeWorkspaceMode === 'split' && <DevicePaneDivider workspace={mobile.workspace}/>}
          <WorkspaceToolTabs model={tools} deskActive={deskActive} defaultView={mode.defaultView} onDefaultView={mode.saveDefaultWorkspaceMode}
            onMinimize={() => minimized.minimize('tools')}/>
          {deskActive && <FloatingWindowResizeHandles name="tools"/>}
        </section>}
        {!sharedAccess && props.renderTools(tools, { openTool, revealDevice })}
      </div></div>
    </div>}
  </section>;
}
