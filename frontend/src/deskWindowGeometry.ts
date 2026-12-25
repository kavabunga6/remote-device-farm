export type FloatingWindowName = 'device' | 'tools';
export type WidgetName = `widget:${string}`;
export type WorkspaceWindowName = FloatingWindowName | WidgetName;

export const MAX_WINDOW_SIZE = 16_000;
// Stay below browser layout overflow limits, even at maximum zoom.
export const MAX_SCENE_COORDINATE = 1_000_000;
export const SCENE_LIMITS = { min: -MAX_SCENE_COORDINATE, max: MAX_SCENE_COORDINATE };
export const floatingWindowLimits = {
  device: { minWidth: 240, minHeight: 260, maxWidth: MAX_WINDOW_SIZE, maxHeight: MAX_WINDOW_SIZE },
  tools: { minWidth: 400, minHeight: 360, maxWidth: MAX_WINDOW_SIZE, maxHeight: MAX_WINDOW_SIZE },
} as const;

export type Size = { width: number; height: number };
export type Position = { left: number; top: number };
export type Bounds = Size & Position;
export type WidgetBounds = Bounds;
type Direction = 'n' | 'e' | 's' | 'w' | 'nw' | 'ne' | 'sw' | 'se';
export type Arrangement = { windows: Record<FloatingWindowName, Bounds>; front: FloatingWindowName };
export type Handle = { element: HTMLElement; name: WorkspaceWindowName } & (
  { kind: 'move' } | { kind: 'resize'; direction: Direction }
);

export const MARGIN = 12;
const RESIZE_DIRECTIONS: readonly string[] = ['n', 'e', 's', 'w', 'nw', 'ne', 'sw', 'se'];

export function windowName(value: string | undefined): value is FloatingWindowName {
  return value === 'device' || value === 'tools';
}

export function workspaceWindowName(value: string | undefined): value is WorkspaceWindowName {
  return windowName(value) || Boolean(value?.startsWith('widget:') && value.length > 'widget:'.length);
}

export function resizeDirection(value: string | undefined): value is Direction {
  return value !== undefined && RESIZE_DIRECTIONS.includes(value);
}

export function clamp(value: number, min: number, max: number) {
  return Math.round(Math.max(min, Math.min(max, value)));
}

export function constrain(name: WorkspaceWindowName, bounds: Bounds): Bounds {
  const limits = floatingWindowLimits[windowName(name) ? name : 'tools'];
  return {
    left: clamp(Number.isFinite(bounds.left) ? bounds.left : MARGIN, SCENE_LIMITS.min, SCENE_LIMITS.max),
    top: clamp(Number.isFinite(bounds.top) ? bounds.top : MARGIN, SCENE_LIMITS.min, SCENE_LIMITS.max),
    width: clamp(Number.isFinite(bounds.width) ? bounds.width : limits.minWidth, limits.minWidth, limits.maxWidth),
    height: clamp(Number.isFinite(bounds.height) ? bounds.height : limits.minHeight, limits.minHeight, limits.maxHeight),
  };
}

export function constrainWidgetBounds(bounds: WidgetBounds): WidgetBounds {
  return constrain('tools', bounds);
}

export function constrainedDelta(handle: Handle, delta: Position): Position {
  if (handle.kind === 'move') return delta;
  return {
    left: /[ew]/.test(handle.direction) ? delta.left : 0,
    top: /[ns]/.test(handle.direction) ? delta.top : 0,
  };
}

export function adjust(handle: Handle, bounds: Bounds, { left: dx, top: dy }: Position): Bounds {
  if (handle.kind === 'move') {
    return constrain(handle.name, { ...bounds, left: bounds.left + dx, top: bounds.top + dy });
  }

  const limits = floatingWindowLimits[windowName(handle.name) ? handle.name : 'tools'];
  const west = handle.direction.endsWith('w');
  const north = handle.direction.startsWith('n');
  const right = bounds.left + bounds.width;
  const bottom = bounds.top + bounds.height;
  const left = west ? clamp(bounds.left + dx, Math.max(SCENE_LIMITS.min, right - limits.maxWidth), Math.min(SCENE_LIMITS.max, right - limits.minWidth)) : bounds.left;
  const top = north ? clamp(bounds.top + dy, Math.max(SCENE_LIMITS.min, bottom - limits.maxHeight), Math.min(SCENE_LIMITS.max, bottom - limits.minHeight)) : bounds.top;
  return constrain(handle.name, {
    left, top,
    width: west ? right - left : bounds.width + dx,
    height: north ? bottom - top : bounds.height + dy,
  });
}

export function initialArrangement(viewport: HTMLElement, device: HTMLElement, aspect: number): Arrangement {
  const width = viewport.clientWidth || 1200;
  const height = viewport.clientHeight || 680;
  const horizontal = device.dataset.controlsEdge === 'top' || device.dataset.controlsEdge === 'bottom';
  const style = getComputedStyle(device);
  const toolbarWidth = Number.parseFloat(style.getPropertyValue('--device-controls-width')) || 70;
  const toolbarHeight = Number.parseFloat(style.getPropertyValue('--device-controls-height')) || 66;
  const frameInsets = 2 + 2 * (Number.parseFloat(style.getPropertyValue('--viewer-stage-padding')) || 12);
  const chromeWidth = frameInsets + (horizontal ? 0 : toolbarWidth);
  const statusHeight = device.querySelector<HTMLElement>('.device-status')?.offsetHeight ?? 0;
  const chromeHeight = frameInsets + statusHeight + (horizontal ? toolbarHeight : 0);
  // Only the initial layout reserves space for the desk controls. Saved windows stay put.
  const top = Number.parseFloat(style.getPropertyValue('--desk-initial-top')) || MARGIN;
  const preferredWidth = Number.parseFloat(style.getPropertyValue('--desk-initial-device-width')) || 0;
  const deviceHeight = Math.max(floatingWindowLimits.device.minHeight, height - top - MARGIN);
  const naturalWidth = (deviceHeight - chromeHeight) * aspect + chromeWidth;
  const deviceWidth = Math.min(Math.max(preferredWidth, naturalWidth), width - floatingWindowLimits.tools.minWidth - 3 * MARGIN);
  const deviceWindow = constrain('device', { left: MARGIN, top, width: deviceWidth, height: deviceHeight });
  const toolLeft = deviceWindow.left + deviceWindow.width + MARGIN;
  const toolsWindow = constrain('tools', { left: toolLeft, top, width: width - toolLeft - MARGIN, height: height - top - MARGIN });
  return { windows: { device: deviceWindow, tools: toolsWindow }, front: 'tools' };
}

export function scaleFor(viewport: HTMLElement, rect: DOMRect): Size {
  return { width: rect.width / viewport.offsetWidth || 1, height: rect.height / viewport.offsetHeight || 1 };
}
