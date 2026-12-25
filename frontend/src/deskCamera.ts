import { clamp, scaleFor, MARGIN, MAX_SCENE_COORDINATE, MAX_WINDOW_SIZE, type Position, type Size } from './deskWindowGeometry';

type DeskCamera = Position & { zoom: number };
export type PanState = { startScroll: Position; startClient: Position; client: Position; scale: Size; nativeScroll: Position };
export const DESK_MIN_ZOOM = .5;
export const DESK_MAX_ZOOM = 2;
const DESK_GRID_CELL = 32;

type CameraOptions = {
  viewport: HTMLElement; plane: HTMLElement; canvas: HTMLElement; deskGrid: HTMLElement;
  cameraKey: string; onDeskZoom: (value: number) => void; cameraAvailable: () => boolean;
  currentPan: () => PanState | null;
  contentBounds: () => Position & { right: number; bottom: number };
};

export function createDeskCamera({ viewport, plane, canvas, deskGrid, cameraKey, onDeskZoom,
  cameraAvailable, currentPan, contentBounds }: CameraOptions) {
  let zoom = 1;
  let origin: Position = { left: 0, top: 0 };
  let scrollRange = { left: 0, top: 0, right: 0, bottom: 0 };
  function sizeCanvas(point = currentScroll()) {
    const content = contentBounds();
    const width = viewport.clientWidth;
    const height = viewport.clientHeight;
    const paddingX = Math.round(width / 2);
    const paddingY = Math.round(height / 2);
    const left = Math.min(0, (content.left - MARGIN) * zoom);
    const top = Math.min(0, (content.top - MARGIN) * zoom);
    const right = Math.max(width, (content.right + MARGIN) * zoom);
    const bottom = Math.max(height, (content.bottom + MARGIN) * zoom);
    // Native scroll coordinates stay positive. The scene origin moves when the visible area expands.
    const minX = Math.floor(Math.min(left, point.left) - paddingX);
    const minY = Math.floor(Math.min(top, point.top) - paddingY);
    const maxX = Math.ceil(Math.max(right, point.left + width) + paddingX);
    const maxY = Math.ceil(Math.max(bottom, point.top + height) + paddingY);
    origin = { left: -minX, top: -minY };
    scrollRange = { left: minX, top: minY, right: maxX - width, bottom: maxY - height };
    canvas.style.width = `${right / zoom}px`;
    canvas.style.height = `${bottom / zoom}px`;
    plane.style.setProperty('--scene-origin-x', `${origin.left}px`);
    plane.style.setProperty('--scene-origin-y', `${origin.top}px`);
    viewport.dataset.deskZoom = String(zoom);
    plane.style.setProperty('--desk-zoom', String(zoom));
    deskGrid.style.setProperty('--desk-grid-cell', `${DESK_GRID_CELL * zoom}px`);
    plane.style.width = `${maxX - minX}px`;
    plane.style.height = `${maxY - minY}px`;
    setNativeScroll(point);
  }

  function clearDeskZoom() {
    delete viewport.dataset.deskZoom;
    plane.style.removeProperty('--desk-zoom');
    deskGrid.style.removeProperty('--desk-grid-cell');
    deskGrid.style.removeProperty('transform');
    for (const property of ['--scene-origin-x', '--scene-origin-y', 'width', 'height']) plane.style.removeProperty(property);
    canvas.style.removeProperty('width');
    canvas.style.removeProperty('height');
  }

  function currentScroll(): Position {
    return { left: viewport.scrollLeft - origin.left, top: viewport.scrollTop - origin.top };
  }

  function setNativeScroll(point: Position) {
    viewport.scrollTo({ left: point.left + origin.left, top: point.top + origin.top, behavior: 'instant' });
    if (!currentPan()) paintDeskGrid(point);
  }

  function constrainDeskScroll(point: Position): Position {
    const extent = (MAX_SCENE_COORDINATE + MAX_WINDOW_SIZE) * zoom;
    return { left: clamp(point.left, -extent, extent), top: clamp(point.top, -extent, extent) };
  }

  function paintDeskGrid(point: Position) {
    const cell = DESK_GRID_CELL * zoom;
    const phase = (offset: number) => ((-offset % cell) + cell) % cell;
    const transform = `translate3d(${phase(point.left)}px, ${phase(point.top)}px, 0px)`;
    if (deskGrid.style.transform !== transform) deskGrid.style.transform = transform;
  }

  function panPoint(active: PanState): Position {
    return constrainDeskScroll({
      left: active.startScroll.left - (active.client.left - active.startClient.left) / active.scale.width,
      top: active.startScroll.top - (active.client.top - active.startClient.top) / active.scale.height,
    });
  }

  function paintPan(active: PanState) {
    const point = panPoint(active);
    // Translate in viewport pixels so the canvas' existing zoom does not amplify the gesture.
    canvas.style.translate = `${active.nativeScroll.left - point.left}px ${active.nativeScroll.top - point.top}px 0px`;
    paintDeskGrid(point);
  }

  function scrollTo(point: Position, geometryChanged = false) {
    const { left, top } = constrainDeskScroll(point);
    if (geometryChanged || left < scrollRange.left || left > scrollRange.right || top < scrollRange.top || top > scrollRange.bottom) {
      sizeCanvas({ left, top });
      return;
    }
    setNativeScroll({ left, top });
  }

  function sceneStart() {
    const content = contentBounds();
    return { left: Math.min(0, (content.left - MARGIN) * zoom), top: Math.min(0, (content.top - MARGIN) * zoom) };
  }

  function readDeskCamera(): DeskCamera | undefined {
    try {
      const saved = JSON.parse(window.sessionStorage.getItem(cameraKey) ?? 'null') as DeskCamera | null;
      if (saved && Number.isFinite(saved.zoom) && saved.zoom >= DESK_MIN_ZOOM && saved.zoom <= DESK_MAX_ZOOM &&
        Number.isFinite(saved.left) && Number.isFinite(saved.top)) return saved;
    } catch { /* Storage may be unavailable or contain an invalid value. */ }
    return undefined;
  }

  function saveDeskCamera() {
    try {
      const gesture = currentPan();
      const point = gesture ? panPoint(gesture) : currentScroll();
      window.sessionStorage.setItem(cameraKey, JSON.stringify({ zoom, ...point }));
    } catch { /* Storage may be unavailable. */ }
  }

  function zoomAt(requested: number, anchor: Position) {
    const next = Math.min(DESK_MAX_ZOOM, Math.max(DESK_MIN_ZOOM, requested));
    if (zoom === next) return;
    const offset = currentScroll();
    const factor = next / zoom;
    zoom = next;
    scrollTo({
      left: (offset.left + anchor.left) * factor - anchor.left,
      top: (offset.top + anchor.top) * factor - anchor.top,
    }, true);
    onDeskZoom(zoom);
    saveDeskCamera();
  }

  function changeDeskZoom(action: -1 | 0 | 1) {
    if (!cameraAvailable()) return;
    if (action === 0) {
      zoom = 1;
      scrollTo(sceneStart(), true);
      onDeskZoom(zoom);
      saveDeskCamera();
      return;
    }
    zoomAt(Math.round(zoom * 100 + action * 10) / 100, { left: viewport.clientWidth / 2, top: viewport.clientHeight / 2 });
  }

  function scaleForWindows(scale = scaleFor(viewport, viewport.getBoundingClientRect())): Size {
    return { width: scale.width * zoom, height: scale.height * zoom };
  }

  function revealHandle(element: HTMLElement) {
    const outer = viewport.getBoundingClientRect();
    const inner = element.getBoundingClientRect();
    const scale = scaleFor(viewport, outer);
    const startX = outer.left + viewport.clientLeft * scale.width;
    const startY = outer.top + viewport.clientTop * scale.height;
    const left = inner.left < startX ? inner.left - startX : Math.max(0, inner.right - startX - viewport.clientWidth * scale.width);
    const top = inner.top < startY ? inner.top - startY : Math.max(0, inner.bottom - startY - viewport.clientHeight * scale.height);
    if (!left && !top) return;
    const offset = currentScroll();
    scrollTo({ left: offset.left + left / scale.width, top: offset.top + top / scale.height });
  }

  const saved = readDeskCamera();
  zoom = saved?.zoom ?? 1;
  return {
    get zoom() { return zoom; },
    restore() { onDeskZoom(zoom); scrollTo(saved ?? sceneStart()); },
    currentScroll, sizeCanvas, scrollTo, sceneStart, panPoint, paintPan, paintDeskGrid, zoomAt,
    changeDeskZoom, saveDeskCamera, revealHandle, scaleForWindows, dispose: clearDeskZoom,
  };
}
