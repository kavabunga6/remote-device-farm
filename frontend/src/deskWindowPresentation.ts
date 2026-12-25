import type { AlignmentGuide } from './floatingWindowSnap';
import { scaleFor, type Bounds, type WorkspaceWindowName } from './deskWindowGeometry';

export function clearWindowStyles(panel: HTMLElement) {
  for (const property of ['left', 'top', 'width', 'height', 'z-index']) panel.style.removeProperty(property);
  panel.removeAttribute('data-front');
}

function clearPreview(panel: HTMLElement) {
  panel.style.removeProperty('--workspace-window-preview');
  panel.removeAttribute('data-window-preview');
}

export function paintWindow(panel: HTMLElement, bounds: Bounds, previous?: Bounds) {
  for (const edge of ['left', 'top', 'width', 'height'] as const) {
    if (bounds[edge] !== previous?.[edge]) panel.style[edge] = `${bounds[edge]}px`;
  }
}

type Windows = {
  getPanel: (name: WorkspaceWindowName) => HTMLElement | undefined;
  getBounds: (name: WorkspaceWindowName) => Bounds | undefined;
  visible: (name: WorkspaceWindowName) => boolean;
};

export function createDeskWindowPresentation(canvas: HTMLElement, { getPanel, getBounds, visible }: Windows) {
  let previewTargets: ReadonlyMap<WorkspaceWindowName, DOMRectReadOnly> | null = null;
  let previewedPanels = new Set<HTMLElement>();
  const guideLines = new Map<AlignmentGuide['axis'], HTMLDivElement>();
  function paintLayerOrder(layers: readonly WorkspaceWindowName[], front: WorkspaceWindowName | undefined) {
    for (const [index, name] of layers.entries()) {
      const panel = getPanel(name);
      if (!panel) continue;
      const zIndex = String(index + 1);
      if (panel.style.zIndex !== zIndex) panel.style.zIndex = zIndex;
      panel.toggleAttribute('data-front', name === front);
    }
  }

  function showAlignmentGuides(guides: readonly AlignmentGuide[] = []) {
    for (const [axis, line] of guideLines) {
      if (guides.some(guide => guide.axis === axis)) continue;
      line.remove();
      guideLines.delete(axis);
    }
    for (const { axis, position, start, end } of guides) {
      let line = guideLines.get(axis);
      if (!line) {
        line = document.createElement('div');
        line.dataset.windowAlignmentGuide = axis;
        line.setAttribute('aria-hidden', 'true');
        guideLines.set(axis, line);
        canvas.append(line);
      }
      const vertical = axis === 'x';
      line.style.left = `${vertical ? position : start}px`;
      line.style.top = `${vertical ? start : position}px`;
      line.style[vertical ? 'height' : 'width'] = `${end - start}px`;
    }
  }

  function paintPreviews() {
    if (!previewTargets) return;
    const canvasRect = canvas.getBoundingClientRect();
    const zoom = scaleFor(canvas, canvasRect);
    const originX = canvasRect.left + canvas.clientLeft * zoom.width;
    const originY = canvasRect.top + canvas.clientTop * zoom.height;
    const transforms = new Map<HTMLElement, string>();
    for (const [name, target] of previewTargets) {
      const panel = getPanel(name);
      const bounds = getBounds(name);
      if (!panel || !bounds || !visible(name) || target.width <= 0 || target.height <= 0) continue;
      const width = bounds.width * zoom.width;
      const height = bounds.height * zoom.height;
      const scale = Math.min(target.width / width, target.height / height);
      const x = (target.left - originX + (target.width - width * scale) / 2) / zoom.width - bounds.left;
      const y = (target.top - originY + (target.height - height * scale) / 2) / zoom.height - bounds.top;
      if (![x, y, scale].every(Number.isFinite)) continue;
      transforms.set(panel, `translate(${x}px, ${y}px) scale(${scale})`);
    }
    for (const panel of previewedPanels) if (!transforms.has(panel)) clearPreview(panel);
    for (const [panel, transform] of transforms) {
      panel.style.setProperty('--workspace-window-preview', transform);
      panel.setAttribute('data-window-preview', '');
    }
    previewedPanels = new Set(transforms.keys());
  }

  function clearWindowPreviews() {
    previewTargets = null;
    for (const panel of previewedPanels) clearPreview(panel);
    previewedPanels.clear();
  }

  return {
    get previewing() { return previewTargets !== null; },
    preview(targets: ReadonlyMap<WorkspaceWindowName, DOMRectReadOnly>) {
      previewTargets = targets;
      paintPreviews();
    },
    paintPreviews, clearWindowPreviews, showAlignmentGuides, paintLayerOrder,
  };
}
