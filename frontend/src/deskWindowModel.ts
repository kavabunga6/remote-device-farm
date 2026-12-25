import { constrain, initialArrangement, floatingWindowLimits, MARGIN, SCENE_LIMITS, windowName, workspaceWindowName,
  type Arrangement, type Bounds, type FloatingWindowName, type Handle, type Size, type WidgetBounds, type WidgetName,
  type WorkspaceWindowName } from './deskWindowGeometry';
import { layoutStorage } from './deskLayoutStorage';
import { snapFloatingWindow } from './floatingWindowSnap';
import type { DeskLayoutTemplate } from './deskLayoutTemplate';

const DEFAULT_ASPECT = 9 / 19.5;
const WINDOW_SNAP_DISTANCE = 16;
export type Panels = Record<FloatingWindowName, HTMLElement>;
export type WidgetOptions = {
  onChange?: (bounds: WidgetBounds) => void;
  onDock?: () => void;
};
export type WidgetRegistration = WidgetOptions & { element: HTMLElement; bounds: WidgetBounds };

type ModelOptions = {
  userId: string; layoutId: string; template?: DeskLayoutTemplate | null; initialAspect?: number;
  viewport: HTMLElement; panels: Panels; widgets: Map<WidgetName, WidgetRegistration>;
};

export function createDeskWindowModel({ userId, layoutId, template, initialAspect, viewport, panels, widgets }: ModelOptions) {
  const storage = layoutStorage(userId, layoutId, Boolean(template));
  let generation = storage.generation();
  const stored = storage.read(generation);
  const saved = stored === undefined ? fromTemplate() : stored;
  let aspect = initialAspect;
  let arrangement = saved ?? initialArrangement(viewport, panels.device, aspect ?? DEFAULT_ASPECT);
  let customized = Boolean(saved);
  let canMigrate = stored === undefined && !template;
  let layerOrder: WorkspaceWindowName[] = [...widgets.keys()];
  resetBaseLayerOrder();

  function fromTemplate(): Arrangement | undefined {
    if (!template) return;
    return {
      windows: { device: constrain('device', template.windows.device), tools: constrain('tools', template.windows.tools) },
      front: template.front,
    };
  }

  function getPanel(name: WorkspaceWindowName) {
    return windowName(name) ? panels[name] : widgets.get(name)?.element;
  }

  function getBounds(name: WorkspaceWindowName) {
    return windowName(name) ? arrangement.windows[name] : widgets.get(name)?.bounds;
  }

  function setBounds(name: WorkspaceWindowName, bounds: Bounds) {
    if (windowName(name)) arrangement.windows[name] = bounds;
    else {
      const widget = widgets.get(name);
      if (widget) widget.bounds = bounds;
    }
  }

  function visible(name: WorkspaceWindowName) {
    const panel = getPanel(name);
    return Boolean(panel && !panel.hidden && getComputedStyle(panel).display !== 'none');
  }

  function ownerOf(target: Element): WorkspaceWindowName | undefined {
    const owner = target.closest<HTMLElement>('[data-window]');
    const name = owner?.dataset.window;
    return workspaceWindowName(name) && getPanel(name) === owner ? name : undefined;
  }

  function snapBounds(bounds: Bounds, scale: Size, handle?: Handle, shown = layerOrder.filter(visible)) {
    const neighbors: Bounds[] = [];
    for (const name of shown) {
      if (name === handle?.name) continue;
      const other = getBounds(name);
      if (other) neighbors.push(other);
    }
    const resize = handle?.kind === 'resize'
      ? { direction: handle.direction, ...floatingWindowLimits[windowName(handle.name) ? handle.name : 'tools'] }
      : undefined;
    return snapFloatingWindow(bounds, neighbors, {
      x: WINDOW_SNAP_DISTANCE / scale.width,
      y: WINDOW_SNAP_DISTANCE / scale.height,
    }, SCENE_LIMITS, resize);
  }

  function measureContent(shown: readonly WorkspaceWindowName[]) {
    const edges = { left: MARGIN, top: MARGIN, right: 0, bottom: 0 };
    for (const name of shown) {
      const bounds = getBounds(name);
      if (!bounds) continue;
      edges.left = Math.min(edges.left, bounds.left);
      edges.top = Math.min(edges.top, bounds.top);
      edges.right = Math.max(edges.right, bounds.left + bounds.width);
      edges.bottom = Math.max(edges.bottom, bounds.top + bounds.height);
    }
    return edges;
  }

  function save(name: FloatingWindowName | 'base') {
    customized = true;
    canMigrate = false;
    storage.write(generation, name, arrangement);
  }

  function saveWindow(name: WorkspaceWindowName) {
    if (windowName(name)) {
      save(name);
    } else {
      const widget = widgets.get(name);
      if (widget) widget.onChange?.(widget.bounds);
    }
  }

  function setLayerFront(name: WorkspaceWindowName) {
    if (windowName(name)) arrangement.front = name;
    layerOrder = [...layerOrder.filter(layer => layer !== name), name];
  }

  function resetBaseLayerOrder() {
    const front = arrangement.front;
    layerOrder = [front === 'device' ? 'tools' : 'device', front, ...layerOrder.filter(name => !windowName(name))];
  }

  function fit() {
    if (!customized) {
      const legacy = canMigrate && aspect !== undefined && storage.readLegacy(aspect);
      if (legacy) {
        arrangement = legacy;
        resetBaseLayerOrder();
        save('base');
      } else {
        arrangement.windows = initialArrangement(viewport, panels.device, aspect ?? DEFAULT_ASPECT).windows;
      }
    }
  }

  return {
    get layers(): readonly WorkspaceWindowName[] { return layerOrder; },
    get customized() { return customized; },
    getPanel, getBounds, setBounds, visible, ownerOf, snapBounds, measureContent, saveWindow, setLayerFront, fit,
    removeLayer(name: WidgetName) { layerOrder = layerOrder.filter(layer => layer !== name); },
    updateAspect(next: number | undefined) {
      if (next === undefined || next === aspect) return false;
      aspect = next;
      return !customized;
    },
    reset() { generation = storage.reset(); },
    syncReset(event: StorageEvent, apply: (saved?: Arrangement | null) => void) {
      if (template || event.key !== storage.resetKey || event.storageArea !== window.localStorage) return;
      const next = storage.generation();
      if (next === generation) return;
      generation = next;
      apply(storage.read(generation));
    },
    restore(saved?: Arrangement | null) {
      customized = Boolean(saved);
      canMigrate = false;
      arrangement = saved ?? initialArrangement(viewport, panels.device, aspect ?? DEFAULT_ASPECT);
      resetBaseLayerOrder();
    },
    snapshotLayout(): DeskLayoutTemplate {
      const { windows, front } = arrangement;
      return {
        windows: { device: { ...windows.device }, tools: { ...windows.tools } },
        front,
        widgets: Object.fromEntries(Array.from(widgets, ([name, widget]) => [name.slice('widget:'.length), { ...widget.bounds }])),
      };
    },
  };
}
