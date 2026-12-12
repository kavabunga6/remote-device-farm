import { createDeskWindowPresentation, clearWindowStyles, paintWindow } from './deskWindowPresentation';
import { createDeskWindowModel, type Panels, type WidgetRegistration } from './deskWindowModel';
import { draggedBounds, edgeScrollPoint, findDockTarget, findHandle, type Gesture, type WindowGesture } from './deskWindowPointer';
import { adjust, constrainedDelta, MARGIN,
  scaleFor, windowName, workspaceWindowName, type Arrangement, type Bounds,
  type Handle, type Position, type Size, type WidgetName, type WorkspaceWindowName } from './deskWindowGeometry';
import { createDeskCamera } from './deskCamera';
import type { DeskLayoutTemplate } from './deskLayoutTemplate';

const OVERLAY = 'dialog[open],[popover]';
const ARROWS: Record<string, Position> = {
  ArrowLeft: { left: -1, top: 0 }, ArrowRight: { left: 1, top: 0 },
  ArrowUp: { left: 0, top: -1 }, ArrowDown: { left: 0, top: 1 },
};

type WorkspaceConfig = {
  viewport: HTMLDivElement; plane: HTMLElement; canvas: HTMLDivElement; deskGrid: HTMLDivElement;
  panels: Panels; widgets: Map<WidgetName, WidgetRegistration>; initialAspect?: number;
  userId: string; layoutId: string; template?: DeskLayoutTemplate | null;
  cameraKey: string; onDeskZoom: (value: number) => void;
};

export function createWorkspace({ viewport, plane, canvas, deskGrid, panels, widgets,
  initialAspect, userId, layoutId, template, cameraKey, onDeskZoom }: WorkspaceConfig) {
  const listeners = new AbortController();
  const { signal } = listeners;
  const model = createDeskWindowModel({ userId, layoutId, template, initialAspect, viewport, panels, widgets });
  const { getPanel, getBounds, setBounds, visible, ownerOf, setLayerFront, saveWindow, measureContent } = model;
  let content = { left: 0, top: 0, right: 0, bottom: 0 };
  let gesture: Gesture | null = null;
  let frame = 0;
  let pendingMove = false;
  let preventClick = false;
  let dockTarget: HTMLElement | null = null;
  const presentation = createDeskWindowPresentation(canvas, { getPanel, getBounds, visible });
  const { paintPreviews, clearWindowPreviews, showAlignmentGuides } = presentation;
  const camera = createDeskCamera({ viewport, plane, canvas, deskGrid, cameraKey, onDeskZoom, cameraAvailable,
    contentBounds: () => content, currentPan: () => gesture?.kind === 'pan' ? gesture : null });
  function snapBounds(bounds: Bounds, scale: Size, handle?: Handle, shown?: WorkspaceWindowName[]) {
    return presentation.previewing ? { bounds, guides: [] } : model.snapBounds(bounds, scale, handle, shown);
  }

  function paint() {
    const shown = model.layers.filter(visible);
    for (const name of model.layers) {
      const panel = getPanel(name);
      const bounds = getBounds(name);
      if (panel && bounds) paintWindow(panel, bounds);
    }
    presentation.paintLayerOrder(model.layers, shown.at(-1));
    content = measureContent(shown);
    camera.sizeCanvas();
    paintPreviews();
  }

  function raise(name: WorkspaceWindowName) {
    if (model.layers.at(-1) === name) return;
    setLayerFront(name);
    presentation.paintLayerOrder(model.layers, model.layers.filter(visible).at(-1));
  }

  function restartSizing() {
    if (gesture && (viewport.clientWidth === 0 || viewport.clientHeight === 0 || gesture.kind !== 'pan' && !visible(gesture.name))) finishGesture();
    if (!gesture) model.fit();
    paint();
  }

  function cameraAvailable() {
    return !gesture && !presentation.previewing && !document.fullscreenElement && !viewport.hasAttribute('data-tab-drag');
  }

  function showDockTarget(target: HTMLElement | null) {
    if (target === dockTarget) return;
    dockTarget?.removeAttribute('data-dock-target');
    dockTarget = target;
    dockTarget?.setAttribute('data-dock-target', '');
  }

  function updateWindowGesture(active: WindowGesture, scroll = camera.currentScroll(), viewportRect?: DOMRect) {
    const panel = getPanel(active.name);
    const previous = getBounds(active.name);
    if (!panel || !previous) return false;
    const proposed = draggedBounds(active, scroll, camera.zoom);
    const target = active.kind === 'move' && !windowName(active.name) && active.moved
      ? findDockTarget(panels.tools, panel, viewportRect ?? viewport.getBoundingClientRect(), active.client)
      : null;
    const shown = model.layers.filter(visible);
    const { bounds: next, guides } = active.moved && !target ? snapBounds(proposed, camera.scaleForWindows(active.scale), active, shown) : { bounds: proposed, guides: [] };
    showDockTarget(target);
    showAlignmentGuides(guides);
    if (previous.left === next.left && previous.top === next.top && previous.width === next.width && previous.height === next.height) return false;
    setBounds(active.name, next);
    paintWindow(panel, next, previous);
    content = measureContent(shown);
    return true;
  }

  function gestureFrame() {
    frame = 0;
    pendingMove = false;
    const active = gesture;
    if (!active) return;
    if (active.kind === 'pan') { camera.paintPan(active); return; }

    const current = camera.currentScroll();
    const wasMoved = active.moved;
    const rect = wasMoved ? viewport.getBoundingClientRect() : undefined;
    const point = rect ? edgeScrollPoint(viewport, rect, active, current) : current;
    let changed = updateWindowGesture(active, point, rect);
    let scrolling = false;
    if (point.left !== current.left || point.top !== current.top) {
      camera.scrollTo(point);
      const actual = camera.currentScroll();
      if (actual.left !== point.left || actual.top !== point.top) changed = updateWindowGesture(active, actual, rect) || changed;
      scrolling = actual.left !== current.left || actual.top !== current.top;
    }
    if (changed) saveWindow(active.name);
    if (scrolling || (!wasMoved && active.moved)) frame = requestAnimationFrame(gestureFrame);
  }

  function finishGesture(event?: PointerEvent) {
    const active = gesture;
    if (!active || (event && event.pointerId !== active.id)) return;
    if (event?.type === 'pointerup') active.client = { left: event.clientX, top: event.clientY };
    if (active.kind !== 'pan' && event && (event.type === 'pointerup' || pendingMove)) {
      if (updateWindowGesture(active)) saveWindow(active.name);
    }
    const docking = event?.type === 'pointerup' && dockTarget !== null;
    gesture = null;
    cancelAnimationFrame(frame);
    frame = 0;
    pendingMove = false;
    if (active.kind === 'pan') {
      canvas.style.removeProperty('translate');
      if (viewport.hasAttribute('data-desk')) {
        camera.scrollTo(camera.panPoint(active));
        camera.saveDeskCamera();
      }
    } else if (active.moved && viewport.hasAttribute('data-desk')) camera.sizeCanvas();
    viewport.removeAttribute('data-panning');
    viewport.removeAttribute('data-window-drag');
    showDockTarget(null);
    showAlignmentGuides();
    if (viewport.hasPointerCapture(active.id)) viewport.releasePointerCapture(active.id);
    if (event && active.kind !== 'pan' && !model.customized) restartSizing();
    if (docking && active.kind === 'move' && !windowName(active.name)) widgets.get(active.name)?.onDock?.();
  }

  function applyReset(saved?: Arrangement | null) {
    finishGesture();
    showAlignmentGuides();
    model.restore(saved);
    paint();
    camera.scrollTo(camera.sceneStart());
    camera.saveDeskCamera();
  }

  function pointerDown(event: PointerEvent) {
    if (!(event.target instanceof Element) || event.target.closest(OVERLAY)) return;
    if (gesture || !event.isPrimary || event.defaultPrevented) return;
    const grabDesk = event.button === 2 && cameraAvailable();
    if (event.button !== 0 && !grabDesk) return;
    preventClick = false;
    const owner = grabDesk ? undefined : ownerOf(event.target);
    if (owner) raise(owner);
    const handle = owner ? findHandle(event.target) : null;
    const bounds = handle?.name === owner && owner ? getBounds(owner) : undefined;
    if (!(handle && bounds) && !grabDesk) return;
    event.preventDefault();
    if (grabDesk) event.stopPropagation();
    if (handle) {
      // Programmatic focus during a pointer gesture can inherit keyboard focus visibility.
      if (handle.kind === 'resize') handle.element.setAttribute('data-pointer-resize-focus', '');
      handle.element.focus({ preventScroll: true });
    }
    const client = { left: event.clientX, top: event.clientY };
    const base = { id: event.pointerId, startClient: client, client, startScroll: camera.currentScroll(), scale: scaleFor(viewport, viewport.getBoundingClientRect()), moved: false };
    gesture = handle && bounds ? { ...base, ...handle, startBounds: bounds } : { ...base, kind: 'pan', nativeScroll: base.startScroll };
    viewport.setPointerCapture(event.pointerId);
    if (handle) viewport.setAttribute('data-window-drag', handle.kind);
    else viewport.setAttribute('data-panning', '');
    preventClick = Boolean(handle);
  }

  viewport.addEventListener('pointerdown', pointerDown, { capture: true, signal });
  viewport.addEventListener('pointermove', event => {
    const active = gesture;
    if (!active || active.id !== event.pointerId) return;
    if (active.kind === 'pan' && !(event.buttons & 2)) { finishGesture(event); return; }
    active.client = { left: event.clientX, top: event.clientY };
    pendingMove = true;
    if (!frame) frame = requestAnimationFrame(gestureFrame);
  }, { signal });
  for (const event of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) viewport.addEventListener(event, finishGesture, { signal });
  viewport.addEventListener('contextmenu', event => {
    if (event.button === 2 && !document.fullscreenElement && event.target instanceof Element && !event.target.closest(OVERLAY)) event.preventDefault();
  }, { signal });
  const wheelArea = viewport.closest<HTMLElement>('.session-layout') ?? viewport;
  wheelArea.addEventListener('wheel', event => {
    if (!event.ctrlKey || !Number.isFinite(event.deltaY) || !event.deltaY ||
      document.fullscreenElement || !(event.target instanceof Element) || event.target.closest(OVERLAY)) return;
    event.preventDefault();
    event.stopPropagation();
    if (!cameraAvailable()) return;
    const rect = viewport.getBoundingClientRect();
    const scale = scaleFor(viewport, rect);
    const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewport.clientHeight : 1);
    camera.zoomAt(camera.zoom * 2 ** (-delta / 500), {
      left: (event.clientX - rect.left) / scale.width - viewport.clientLeft,
      top: (event.clientY - rect.top) / scale.height - viewport.clientTop,
    });
  }, { passive: false, signal });
  viewport.addEventListener('click', event => {
    if (event.target instanceof Element && event.target.closest(OVERLAY)) return;
    if (event.detail === 0 || !preventClick) return;
    preventClick = false;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, { capture: true, signal });
  viewport.addEventListener('focusin', event => {
    if (!(event.target instanceof Element) || event.target.closest(OVERLAY)) return;
    const owner = ownerOf(event.target);
    if (owner) raise(owner);
  }, { signal });
  viewport.addEventListener('focusout', event => {
    if (event.target instanceof HTMLElement) event.target.removeAttribute('data-pointer-resize-focus');
  }, { signal });
  viewport.addEventListener('scroll', () => {
    const point = camera.currentScroll();
    if (gesture?.kind !== 'pan') camera.paintDeskGrid(point);
    else if (point.left !== gesture.nativeScroll.left || point.top !== gesture.nativeScroll.top) {
      gesture.nativeScroll = point;
      camera.paintPan(gesture);
    }
    paintPreviews();
  }, { passive: true, signal });
  viewport.addEventListener('keydown', event => {
    const offset = ARROWS[event.key];
    if (!offset || event.defaultPrevented || gesture || !(event.target instanceof Element)) return;
    if (event.target.closest(OVERLAY)) return;
    const handle = findHandle(event.target);
    if (!handle || ownerOf(event.target) !== handle.name) return;
    const bounds = getBounds(handle.name);
    if (!bounds) return;
    event.preventDefault();
    event.stopPropagation();
    handle.element.removeAttribute('data-pointer-resize-focus');
    const step = event.shiftKey ? 32 : event.altKey ? 1 : 16;
    const delta = constrainedDelta(handle, { left: offset.left * step, top: offset.top * step });
    if (!delta.left && !delta.top) return;
    setBounds(handle.name, adjust(handle, bounds, delta));
    setLayerFront(handle.name);
    saveWindow(handle.name);
    paint();
    camera.revealHandle(handle.element);
  }, { signal });
  window.addEventListener('storage', event => model.syncReset(event, applyReset), { signal });
  window.addEventListener('pagehide', camera.saveDeskCamera, { signal });

  const observer = new ResizeObserver(restartSizing);
  observer.observe(viewport);
  // Visibility changes must update layers/snapping without reinitializing saved bounds.
  const visibilityObserver = new MutationObserver(records => {
    if (!records.some(({ target }) => target instanceof HTMLElement &&
      workspaceWindowName(target.dataset.window) && getPanel(target.dataset.window) === target)) return;
    if (gesture && gesture.kind !== 'pan' && !visible(gesture.name)) finishGesture();
    paint();
  });
  visibilityObserver.observe(canvas, { subtree: true, attributes: true, attributeFilter: ['hidden'] });
  restartSizing();
  camera.restore();

  return {
    jump(name: WorkspaceWindowName) {
      const panel = getPanel(name);
      const bounds = getBounds(name);
      if (!panel || !bounds || !visible(name)) return;
      raise(name);
      const revealRight = getComputedStyle(panel).direction === 'rtl' && bounds.width * camera.zoom > viewport.clientWidth;
      const left = revealRight ? (bounds.left + bounds.width + MARGIN) * camera.zoom - viewport.clientWidth : (bounds.left - MARGIN) * camera.zoom;
      const point = { left, top: (bounds.top - MARGIN) * camera.zoom };
      camera.scrollTo(point);
    },
    previewWindows(targets: ReadonlyMap<WorkspaceWindowName, DOMRectReadOnly>) {
      finishGesture();
      showAlignmentGuides();
      presentation.preview(targets);
    },
    clearWindowPreviews,
    snapWidgetPlacement(bounds: Bounds, showGuides: boolean) {
      const snapped = snapBounds(bounds, camera.scaleForWindows());
      if (showGuides) showAlignmentGuides(snapped.guides);
      return snapped.bounds;
    },
    clearAlignmentGuides: showAlignmentGuides,
    snapshotLayout: model.snapshotLayout,
    saveCamera: camera.saveDeskCamera,
    changeDeskZoom: camera.changeDeskZoom,
    reset() {
      model.reset();
      applyReset();
    },
    setAspect(next: number | undefined) {
      if (model.updateAspect(next)) restartSizing();
    },
    addWidget(name: WidgetName) {
      setLayerFront(name);
      paint();
    },
    removeWidget(name: WidgetName, element: HTMLElement) {
      if (gesture && gesture.kind !== 'pan' && gesture.name === name) finishGesture();
      model.removeLayer(name);
      clearWindowStyles(element);
      paint();
    },
    dispose() {
      listeners.abort();
      observer.disconnect();
      visibilityObserver.disconnect();
      finishGesture();
      if (viewport.isConnected && viewport.hasAttribute('data-desk')) camera.saveDeskCamera();
      showAlignmentGuides();
      clearWindowPreviews();
      viewport.querySelector('[data-pointer-resize-focus]')?.removeAttribute('data-pointer-resize-focus');
      for (const panel of Object.values(panels)) clearWindowStyles(panel);
      for (const widget of widgets.values()) clearWindowStyles(widget.element);
      camera.dispose();
    },
  };
}
