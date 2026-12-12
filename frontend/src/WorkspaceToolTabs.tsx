import { Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, type DragEvent, type ReactNode, type RefObject } from 'react';
import { DeskToolWidget, DESK_TOOL_DRAG_TYPE, deskWidgetPlacement, useDeskWidgetLayout } from './DeskToolWidget';
import { FloatingWindowMove, WorkspaceDefaultButton } from './FloatingWorkspaceControls';
import { DeskWindowMinimize, type useDeskMinimizedWindows } from './DeskMinimizedWindows';
import type { DeskLayoutTemplate } from './deskLayoutTemplate';
import { FeatureBoundary } from './FeatureBoundary';
import { ToolTabOverflow } from './ToolTabOverflow';
import { bindHorizontalWheel } from './horizontal-wheel';
import { getDirection, t } from './i18n';
import type { useFloatingSessionWorkspace } from './useFloatingSessionWorkspace';

type WorkspaceToolId = string;
export type WorkspaceToolTab = { id: WorkspaceToolId; label: string };

// Scroll the strip alone. scrollIntoView would also move the zoomed Desk.
function revealTab(tab: HTMLButtonElement) {
  const strip = tab.parentElement;
  if (!strip?.clientWidth || strip.scrollWidth <= strip.clientWidth) return;
  const outer = strip.getBoundingClientRect(), bounds = tab.getBoundingClientRect();
  const scale = outer.width / strip.offsetWidth || 1;
  // Allow for subpixel scroll rounding when the Desk is zoomed.
  const inset = 3;
  const start = outer.left + (strip.clientLeft + inset) * scale;
  const end = start + (strip.clientWidth - 2 * inset) * scale;
  const offset = bounds.width > end - start
    ? (getDirection() === 'rtl' ? bounds.right - end : bounds.left - start)
    : Math.min(0, bounds.left - start) + Math.max(0, bounds.right - end);
  if (offset) strip.scrollBy({ left: offset / scale, behavior: 'instant' });
}

function focusTab(tab: HTMLButtonElement) {
  tab.focus({ preventScroll: true });
  revealTab(tab);
}

function bindToolTabs(strip: HTMLDivElement | null) {
  if (!strip) return;
  const unbindWheel = bindHorizontalWheel(strip);
  const resize = new ResizeObserver(() => {
    const active = strip.querySelector<HTMLButtonElement>('[role=tab][aria-selected=true]');
    if (active) revealTab(active);
  });
  resize.observe(strip);
  return () => { resize.disconnect(); unbindWheel?.(); };
}

/** Owns tab selection, placement and the stable portal for each permitted tool. */
export function useWorkspaceToolWindows({ userId, layoutId, layoutTemplate, toolsVisible, deskActive, availableTabs, toolIds, contextLossTab, viewport, canvas, dock, floating, minimized, onContextLoss }: {
  userId: string; layoutId?: string; layoutTemplate?: DeskLayoutTemplate | null; toolsVisible: boolean; deskActive: boolean; availableTabs: readonly WorkspaceToolTab[]; toolIds: readonly string[]; contextLossTab?: string;
  viewport: RefObject<HTMLDivElement | null>; canvas: RefObject<HTMLDivElement | null>; dock: RefObject<HTMLElement | null>;
  floating: ReturnType<typeof useFloatingSessionWorkspace>; minimized: ReturnType<typeof useDeskMinimizedWindows>;
  onContextLoss?: (host: HTMLElement) => void;
}) {
  const layout = useDeskWidgetLayout(userId, layoutId, toolIds, layoutTemplate);
  const [selected, setSelected] = useState<WorkspaceToolId>(toolIds[0] ?? '');
  const stripRef = useRef<HTMLDivElement>(null), dragSurfaceRef = useRef<HTMLDivElement>(null);
  const dragged = useRef<WorkspaceToolId | null>(null), pendingFocus = useRef<WorkspaceToolId | null>(null);
  const [preview, setPreview] = useState<WorkspaceToolId | null>(null);
  const [dragImage] = useState(() => {
    const image = new Image(1, 1);
    image.src = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
    return image;
  });
  const docked = availableTabs.filter(({ id }) => !deskActive || !layout.placements[id]);
  const selectedId = docked.some(({ id }) => id === selected) ? selected : docked[0]?.id;
  const placement = (id: WorkspaceToolId) => deskActive && availableTabs.some(tab => tab.id === id) ? layout.placements[id] : undefined;
  const previewed = deskActive && docked.some(({ id }) => id === preview) ? preview : null;
  const active = (id: WorkspaceToolId) => toolsVisible && (selectedId === id || Boolean(placement(id)) || previewed === id);

  // Selection can originate in another tool or the overview. Keep focus there.
  const dockedIds = docked.map(tab => tab.id).join(',');
  useLayoutEffect(() => {
    const tab = stripRef.current?.querySelector<HTMLButtonElement>('[role=tab][aria-selected=true]');
    if (tab) revealTab(tab);
  }, [selectedId, dockedIds]);

  useLayoutEffect(() => {
    const id = pendingFocus.current;
    if (!id) return;
    pendingFocus.current = null;
    const control = layout.placements[id]
      ? canvas.current?.querySelector<HTMLButtonElement>(`[data-window-move="widget:${id}"].floating-window-move`)
      : stripRef.current?.querySelector<HTMLButtonElement>(`#tool-tab-${id}`);
    if (control?.getAttribute('role') === 'tab') focusTab(control);
    else control?.focus({ preventScroll: true });
  }, [canvas, layout.placements]);

  function detach(id: WorkspaceToolId, x?: number, y?: number) {
    if (!deskActive || !viewport.current || !canvas.current || !docked.some(tab => tab.id === id)) return;
    minimized.restore(`widget:${id}`); pendingFocus.current = id;
    const bounds = deskWidgetPlacement(viewport.current, canvas.current, x, y);
    layout.setPlacement(id, x !== undefined && y !== undefined ? floating.snapWidgetPlacement(bounds) : bounds);
  }
  function returnToTabs(id: WorkspaceToolId, focus = true) {
    minimized.restore(`widget:${id}`); minimized.restore('tools');
    if (focus) pendingFocus.current = id;
    setSelected(id); layout.setPlacement(id);
  }
  const hidePreview = useCallback(() => {
    setPreview(null); if (dragSurfaceRef.current) dragSurfaceRef.current.hidden = true;
    floating.clearAlignmentGuides();
  }, [floating.clearAlignmentGuides]);
  const endDrag = useCallback(() => {
    dragged.current = null; hidePreview();
    if (viewport.current) delete viewport.current.dataset.tabDrag;
  }, [hidePreview, viewport]);
  useEffect(() => {
    if (dragged.current && (!deskActive || !docked.some(tab => tab.id === dragged.current))) endDrag();
  }, [deskActive, docked, endDrag]);
  useEffect(() => () => { if (viewport.current) delete viewport.current.dataset.tabDrag; floating.clearAlignmentGuides(); }, [viewport, floating.clearAlignmentGuides]);

  function showPreview(x: number, y: number) {
    const surface = dragSurfaceRef.current;
    if (!surface || !viewport.current || !canvas.current) return;
    const bounds = floating.snapWidgetPlacement(deskWidgetPlacement(viewport.current, canvas.current, x, y), true);
    surface.style.transform = `translate(${bounds.left}px, ${bounds.top}px)`;
    surface.style.width = `${bounds.width}px`; surface.style.height = `${bounds.height}px`;
    if (surface.hidden) { surface.hidden = false; setPreview(dragged.current); }
  }
  function beginDrag(event: DragEvent<HTMLButtonElement>, id: WorkspaceToolId) {
    if (!deskActive || !viewport.current) { event.preventDefault(); return; }
    dragged.current = id; event.dataTransfer.setData(DESK_TOOL_DRAG_TYPE, id);
    event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setDragImage(dragImage, 0, 0);
    viewport.current.dataset.tabDrag = ''; showPreview(event.clientX, event.clientY);
  }
  const dragHandlers = {
    onDragOver(event: DragEvent<HTMLDivElement>) {
      if (!deskActive || !dragged.current || !event.dataTransfer.types.includes(DESK_TOOL_DRAG_TYPE)) return;
      event.preventDefault(); const overDock = stripRef.current?.contains(event.target as Node);
      event.dataTransfer.dropEffect = overDock ? 'none' : 'move';
      if (overDock) hidePreview(); else showPreview(event.clientX, event.clientY);
    },
    onDragLeave(event: DragEvent<HTMLDivElement>) {
      if (dragged.current && !(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) hidePreview();
    },
    onDrop(event: DragEvent<HTMLDivElement>) {
      const id = dragged.current;
      if (!id || event.dataTransfer.getData(DESK_TOOL_DRAG_TYPE) !== id) return;
      event.preventDefault(); endDrag();
      if (!stripRef.current?.contains(event.target as Node)) detach(id, event.clientX, event.clientY);
    },
  };
  return { hasTools: availableTabs.length > 0, docked, selectedId, placement, active, detach, returnToTabs, select: setSelected, stripRef, dragSurfaceRef, dragHandlers, beginDrag, endDrag,
    render(id: WorkspaceToolId, body: ReactNode, panel: 'content' | 'tabpanel' = 'content') {
      const tab = availableTabs.find(tab => tab.id === id);
      if (!tab) return null;
      return <DeskToolWidget key={id} id={id} label={tab.label} active={active(id)} placement={placement(id)}
        minimized={deskActive && minimized.isMinimized(`widget:${id}`)} onMinimize={deskActive ? () => minimized.minimize(`widget:${id}`) : undefined}
        preview={previewed === id ? dragSurfaceRef : undefined} dock={dock} canvas={canvas} registerWidget={floating.registerWidget}
        onContextLoss={id === contextLossTab ? onContextLoss : undefined}
        onDock={() => returnToTabs(id)} onBoundsChange={bounds => layout.saveBounds(id, bounds)}>
        {panel === 'tabpanel' ? body : <WorkspaceToolPanel id={id} active={active(id)}>{body}</WorkspaceToolPanel>}
      </DeskToolWidget>;
    },
  };
}

function WorkspaceToolPanel({ id, active, children }: { id: WorkspaceToolId; active: boolean; children: ReactNode }) {
  const [visited, setVisited] = useState(active);
  if (active && !visited) setVisited(true);
  return <section className="browser-tool-panel" id={'tool-panel-' + id} role="tabpanel" aria-labelledby={'tool-tab-' + id} hidden={!active}>
    {(active || visited) && <FeatureBoundary><Suspense fallback={<p role="status">{t('ui.f416ed081b69')}</p>}>{children}</Suspense></FeatureBoundary>}
  </section>;
}

export function WorkspaceToolTabs({ model, device, deskActive, defaultView, onDefaultView, onMinimize }: {
  device: boolean; model: ReturnType<typeof useWorkspaceToolWindows>; deskActive: boolean; defaultView: boolean; onDefaultView: () => void; onMinimize: () => void;
}) {
  function selectAndFocus(id: string) {
    model.select(id);
    const tab = model.stripRef.current?.querySelector<HTMLButtonElement>('#tool-tab-' + id);
    if (tab) focusTab(tab);
  }
  return <div className="session-tool-tabs-strip" ref={model.stripRef} data-window-move={deskActive ? 'tools' : undefined} data-widget-dock={deskActive || undefined}>
    {deskActive && <FloatingWindowMove name="tools"/>}
    {deskActive && model.hasTools && !model.docked.length ? <span className="desk-empty-tabs">{t('session.workspace.dockHere')}</span>
      : <div className="tool-tabs" ref={bindToolTabs} role="tablist" aria-label={t('ui.fecfbc6e1053')} onKeyDown={event => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key) || !model.docked.length) return;
        event.preventDefault();
        const index = model.docked.findIndex(tab => tab.id === model.selectedId);
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? model.docked.length - 1
          : (index + (event.key === (getDirection() === 'rtl' ? 'ArrowRight' : 'ArrowLeft') ? -1 : 1) + model.docked.length) % model.docked.length;
        selectAndFocus(model.docked[next].id);
      }}>
        {model.docked.map(({ id, label }) => <button key={id} type="button" role="tab" id={'tool-tab-' + id} aria-controls={'tool-panel-' + id}
          aria-selected={model.selectedId === id} tabIndex={model.selectedId === id ? 0 : -1} className={model.selectedId === id ? 'active' : ''}
          onClick={event => { revealTab(event.currentTarget); model.select(id); }} draggable={deskActive} title={deskActive ? t('session.workspace.detachTool') : undefined}
          aria-keyshortcuts={deskActive ? 'Alt+Enter' : undefined}
          onKeyDown={event => { if (deskActive && event.altKey && event.key === 'Enter') { event.preventDefault(); model.detach(id); } }}
          onDragStart={event => model.beginDrag(event, id)} onDragEnd={model.endDrag}>{label}</button>)}
      </div>}
    {device && model.docked.length > 0 && <ToolTabOverflow strip={model.stripRef} tabs={model.docked}
      onSelect={selectAndFocus}/>}
    {deskActive && <div className="floating-desk-actions">
      <DeskWindowMinimize name="tools" label={t('ui.fecfbc6e1053')} onMinimize={onMinimize}/>
      <WorkspaceDefaultButton className="floating-desk-default" selected={defaultView} onSelect={onDefaultView} size={18}/>
    </div>}
  </div>;
}
