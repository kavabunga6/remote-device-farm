import { adjust, clamp, constrainedDelta, resizeDirection, windowName, workspaceWindowName,
  type Bounds, type Handle, type Position, type Size } from './deskWindowGeometry';

export type Gesture = {
  id: number;
  startClient: Position;
  client: Position;
  startScroll: Position;
  scale: Size;
  moved: boolean;
} & ({ kind: 'pan'; nativeScroll: Position } | (Handle & { startBounds: Bounds }));
export type WindowGesture = Exclude<Gesture, { kind: 'pan' }>;

const WIDGET_DRAG_THRESHOLD = 4;
const SCROLL_EDGE = 40;
const SCROLL_SPEED = 18;
export function findHandle(target: Element): Handle | null {
  const edge = target.closest<HTMLElement>('[data-window-resize][data-direction]');
  if (edge && workspaceWindowName(edge.dataset.windowResize) && resizeDirection(edge.dataset.direction)) {
    return { element: edge, name: edge.dataset.windowResize, kind: 'resize', direction: edge.dataset.direction };
  }
  const grip = target.closest<HTMLElement>('[data-window-move]');
  if (!grip || !workspaceWindowName(grip.dataset.windowMove)) return null;
  if (target.getAttribute('role') === 'tablist' && target.scrollWidth > target.clientWidth) return null;
  const control = target.closest('a[href],button,input,select,summary,textarea,[contenteditable]');
  if (control && control !== grip && grip.contains(control)) return null;
  return { element: grip, name: grip.dataset.windowMove, kind: 'move' };
}

function edgeSpeed(offset: number, length: number) {
  if (offset <= SCROLL_EDGE) return -clamp((SCROLL_EDGE - offset) / SCROLL_EDGE * SCROLL_SPEED, 0, SCROLL_SPEED);
  if (offset >= length - SCROLL_EDGE) return clamp((offset - length + SCROLL_EDGE) / SCROLL_EDGE * SCROLL_SPEED, 0, SCROLL_SPEED);
  return 0;
}

function containsPoint(rect: DOMRect, { left, top }: Position) {
  return left >= rect.left && left < rect.right && top >= rect.top && top < rect.bottom;
}

export function findDockTarget(tools: HTMLElement, moving: HTMLElement, rect: DOMRect, point: Position) {
  if (!containsPoint(rect, point)) return null;
  const target = tools.querySelector<HTMLElement>('[data-widget-dock]');
  if (!target || !containsPoint(target.getBoundingClientRect(), point)) return null;
  const hit = document.elementsFromPoint(point.left, point.top).find(element => !moving.contains(element));
  return hit && target.contains(hit) ? target : null;
}

export function draggedBounds(active: WindowGesture, scroll: Position, zoom: number) {
  const left = (active.client.left - active.startClient.left) / active.scale.width;
  const top = (active.client.top - active.startClient.top) / active.scale.height;
  const delta = constrainedDelta(active, {
    left: (left + scroll.left - active.startScroll.left) / zoom,
    top: (top + scroll.top - active.startScroll.top) / zoom,
  });
  active.moved ||= active.kind === 'move' && !windowName(active.name)
    ? Math.hypot(left, top) >= WIDGET_DRAG_THRESHOLD
    : Math.abs(delta.left) + Math.abs(delta.top) >= 1;
  return adjust(active, active.startBounds, delta);
}

export function edgeScrollPoint(viewport: HTMLElement, rect: DOMRect, active: WindowGesture, current: Position): Position {
  const offset = {
    left: (active.client.left - rect.left) / active.scale.width - viewport.clientLeft,
    top: (active.client.top - rect.top) / active.scale.height - viewport.clientTop,
  };
  const towardEdge = (speed: number, fromStart: number) => speed * fromStart > 0 ? speed : 0;
  const delta = constrainedDelta(active, {
    left: towardEdge(edgeSpeed(offset.left, viewport.clientWidth), active.client.left - active.startClient.left),
    top: towardEdge(edgeSpeed(offset.top, viewport.clientHeight), active.client.top - active.startClient.top),
  });
  return {
    left: current.left + delta.left,
    top: current.top + delta.top,
  };
}
