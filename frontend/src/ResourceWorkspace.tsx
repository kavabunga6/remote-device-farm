import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { getDirection, t } from './i18n';
import { Icon } from './icons';
import { SessionStatusBadge } from './SessionStatusBadge';
import type { DeviceSession } from './api';
import { useSessionWorkspaceMode } from './useSessionWorkspace';
import { useFloatingSessionWorkspace, type WorkspaceWindowName } from './useFloatingSessionWorkspace';
import { FloatingWindowMove, FloatingWindowResizeHandles, WorkspaceDefaultButton } from './FloatingWorkspaceControls';
import { DeskWindowOverview, type DeskOverviewWindow } from './DeskWindowOverview';
import { DeskMinimizedWindows, DeskWindowMinimize, useDeskMinimizedWindows } from './DeskMinimizedWindows';
import { WorkspaceToolTabs, useWorkspaceToolWindows, type WorkspaceToolTab } from './WorkspaceToolTabs';
import { useScreenFullscreen } from './useScreenFullscreen';
import './FloatingWorkspace.css';
import './SessionTools.css';
import './BrowserSession.css';

export function ResourceWorkspace(props: {
  userId: string; sessionId: string; session: DeviceSession | null; allowed: boolean; scope: string;
  layoutId: string; aspect: number; deviceLabel: string; title: string; className?: string; screenBusy?: boolean;
  onBack: () => void; onRelease?: () => void; mode: ReturnType<typeof useSessionWorkspaceMode>;
  toolbar: ReactNode; notices: ReactNode; renderScreen: (visible: boolean) => ReactNode;
  toolTabs: WorkspaceToolTab[]; toolIds: readonly string[]; contextLossTab?: string; onContextLoss?: (host: HTMLElement) => void;
  renderTools: (tools: ReturnType<typeof useWorkspaceToolWindows>, desk: boolean) => ReactNode;
}) {
  const { allowed, session, layoutId, deviceLabel, mode, toolTabs } = props;
  const fullscreen = useScreenFullscreen(allowed, props.scope);
  const deskActive = allowed && mode.deskActive;
  const viewportRef = useRef<HTMLDivElement>(null);
  const planeRef = useRef<HTMLDivElement>(null);
  const deskGridRef = useRef<HTMLDivElement>(null);
  const toolsRef = useRef<HTMLElement>(null);
  const headingRef = useRef<HTMLElement>(null);
  const deskTrigger = useRef<HTMLButtonElement>(null);
  const minimized = useDeskMinimizedWindows({ userId: props.userId, layoutId, active: deskActive });
  const [overviewOpen, setOverviewOpen] = useState(false);
  const floating = useFloatingSessionWorkspace({ active: deskActive, userId: props.userId, sessionId: props.sessionId,
    layoutId, aspect: props.aspect, viewportRef, canvasRef: planeRef, deskGridRef,
    deviceRef: fullscreen.screenRef, toolsRef });
  const tools = useWorkspaceToolWindows({ userId: props.userId, layoutId, deskActive, availableTabs: toolTabs,
    toolIds: props.toolIds, viewport: viewportRef, canvas: planeRef, dock: toolsRef, floating, minimized,
    onContextLoss: props.onContextLoss, contextLossTab: props.contextLossTab });
  const leaveDesk = useCallback(() => {
    floating.saveCamera(); setOverviewOpen(false); mode.changeWorkspaceMode('split');
  }, [floating.saveCamera, mode.changeWorkspaceMode]);
  const selectWindow = (name: WorkspaceWindowName) => {
    flushSync(() => minimized.restore(name));
    floating.jump(name);
    planeRef.current?.querySelector<HTMLButtonElement>(`[data-window-move="${name}"]`)?.focus({ preventScroll: true });
  };
  const deskWindows: DeskOverviewWindow[] = [
    { name: 'device', label: deviceLabel, minimized: minimized.isMinimized('device') },
    { name: 'tools', label: t('ui.4e90074f740b'), minimized: minimized.isMinimized('tools') },
    ...toolTabs.flatMap(({ id, label }): DeskOverviewWindow[] => tools.placement(id)
      ? [{ name: `widget:${id}`, label, minimized: minimized.isMinimized(`widget:${id}`), returnToTabs: () => tools.returnToTabs(id, false) }] : []),
  ];
  useEffect(() => {
    if (!deskActive) return;
    const key = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat || document.fullscreenElement) return;
      if (event.key === 'Escape' && !Array.from(document.querySelectorAll('dialog[open],[popover]:popover-open,[aria-modal=true]')).some(element => element.getClientRects().length > 0)) {
        event.preventDefault(); leaveDesk(); deskTrigger.current?.focus({ preventScroll: true });
      } else if (event.code === 'KeyW' && event.altKey && event.shiftKey && !event.ctrlKey && !event.metaKey &&
        !(event.target instanceof Element && event.target.closest('input,textarea,select,[contenteditable=true]'))) {
        event.preventDefault(); setOverviewOpen(value => !value);
      }
    };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [deskActive, leaveDesk]);
  useLayoutEffect(() => {
    if (deskActive) viewportRef.current?.focus({ preventScroll: true });
    const element = viewportRef.current;
    if (!element) return;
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
  }, [deskActive, allowed]);
  return <section className={['browser-session session-layout', props.className].filter(Boolean).join(' ')} data-desk={deskActive || undefined}
    data-workspace-mode={deskActive ? 'desk' : 'split'} data-overview={deskActive && overviewOpen || undefined} aria-labelledby="browser-heading">
    <header className="browser-heading" ref={headingRef}>
      <button type="button" className="button outline" onClick={props.onBack}><Icon name="chevronLeft" size={17}/>{t('browser.backToSessions')}</button>
      <div className="browser-heading-copy"><div className="browser-heading-title"><h1 id="browser-heading">{props.title}</h1>{allowed && session && <SessionStatusBadge status={session.status} />}</div></div>
      {allowed && <div className="browser-workspace-modes" role="group" aria-label={t('ui.7920d43e70db')}>
        <button type="button" className="button outline" data-workspace-choice="split" aria-pressed={!deskActive} onClick={leaveDesk}><Icon name="grid" size={16}/>{t('ui.de5c415b1d45')}</button>
        <button ref={deskTrigger} type="button" className="button outline" data-workspace-choice="desk" aria-pressed={deskActive} onClick={() => mode.changeWorkspaceMode('desk')}><Icon name="expand" size={16}/>{t('session.workspace.desk')}</button>
        <WorkspaceDefaultButton className="button outline browser-default-view" selected={mode.defaultView} disabled={!mode.canSaveDefaultLayout} onSelect={mode.saveDefaultWorkspaceMode}/>
      </div>}
      {props.onRelease && <button type="button" className="button danger" onClick={props.onRelease}>{t('ui.73cf3a18cd74')}</button>}
    </header>
    {!allowed ? <p className="banner-error" role="alert">{t('browser.unavailable')}</p> : <>
      {deskActive && <DeskWindowOverview open={overviewOpen} windows={deskWindows}
        workspace={floating} zoom={floating.deskZoom} onZoom={floating.changeDeskZoom} onResetLayout={() => { minimized.clear(); floating.reset(); }}
        onOpenChange={setOverviewOpen} onSelect={selectWindow} onExitDesk={leaveDesk}/>}
      {deskActive && <DeskMinimizedWindows windows={deskWindows} minimized={minimized} onRestore={selectWindow}/>}
      {deskActive && <div className="desk-grid" aria-hidden="true"><div className="desk-grid-pattern" ref={deskGridRef}/></div>}
      <div className="workspace-grid browser-workspace" ref={viewportRef} data-desk={deskActive || undefined}
        dir={deskActive ? 'ltr' : undefined} role={deskActive ? 'region' : undefined} tabIndex={deskActive ? 0 : undefined}
        aria-label={deskActive ? t('session.workspace.desk') : undefined} aria-describedby={deskActive ? 'desk-exit-hint' : undefined}
        onDoubleClick={event => { if (deskActive && [event.currentTarget, planeRef.current, planeRef.current?.parentElement].includes(event.target as HTMLDivElement)) setOverviewOpen(true); }}
        {...tools.dragHandlers}>
        <div className="session-floating-plane"><div className="session-floating-canvas" ref={planeRef}>
          {deskActive && <div className="desk-drag-surface" ref={tools.dragSurfaceRef} hidden inert aria-hidden="true"/>}
          <div ref={fullscreen.screenRef} className="browser-screen" data-window={deskActive ? 'device' : undefined} data-controls-edge="top" aria-busy={props.screenBusy} hidden={deskActive && minimized.isMinimized('device')}>
            <div className="browser-toolbar">
              {deskActive && <FloatingWindowMove name="device"/>}
              {props.toolbar}
              {fullscreen.supported && <button ref={fullscreen.buttonRef} type="button" className="button outline browser-fullscreen" aria-label={t(fullscreen.active ? 'browser.fullscreen.exit' : 'browser.fullscreen.enter')} title={t(fullscreen.active ? 'browser.fullscreen.exit' : 'browser.fullscreen.enter')} aria-pressed={fullscreen.active} disabled={fullscreen.pending} onClick={() => void fullscreen.toggle()}><Icon name={fullscreen.active ? 'collapse' : 'expand'} size={16}/></button>}
              {deskActive && <DeskWindowMinimize name="device" label={deviceLabel} onMinimize={() => minimized.minimize('device')}/>}
            </div>
            <div className="browser-viewer-toolbar">
              {props.notices}
              {fullscreen.failed && <p className="banner-error" role="alert">{t('browser.fullscreen.failed')}</p>}
            </div>
            <div className="browser-video-area">{props.renderScreen(!deskActive || !minimized.isMinimized('device'))}</div>
            {deskActive && <FloatingWindowResizeHandles name="device"/>}
          </div>
          <section className="browser-tools tool-panel terminal-panel" ref={toolsRef} data-window={deskActive ? 'tools' : undefined}
            data-active-tool={tools.selectedId} dir={getDirection()} aria-label={t('ui.fecfbc6e1053')} hidden={deskActive && minimized.isMinimized('tools')}>
            <WorkspaceToolTabs model={tools} deskActive={deskActive} defaultView={mode.defaultView} onDefaultView={mode.saveDefaultWorkspaceMode}
              onMinimize={() => minimized.minimize('tools')}/>
            {!toolTabs.length && <p className="browser-tools-empty">{t('browser.readOnly')}</p>}
            {deskActive && <FloatingWindowResizeHandles name="tools"/>}
          </section>
          {props.renderTools(tools, deskActive)}
        </div></div>
      </div>
    </>}
  </section>;
}
