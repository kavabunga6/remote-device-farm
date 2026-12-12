import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { createWorkspace } from './deskWindowController';
import type { WidgetOptions, WidgetRegistration } from './deskWindowModel';
import { constrainWidgetBounds, type WidgetName, type WidgetBounds, type WorkspaceWindowName } from './deskWindowGeometry';
import { retireSerialLayouts } from './deskLayoutStorage';
import type { DeskLayoutTemplate } from './deskLayoutTemplate';

type WorkspaceOptions = {
  active: boolean;
  userId: string;
  sessionId: string;
  layoutId?: string;
  layoutTemplate?: DeskLayoutTemplate | null;
  legacyDeviceId?: string;
  aspect?: number;
  viewportRef: RefObject<HTMLDivElement | null>;
  canvasRef: RefObject<HTMLDivElement | null>;
  deskGridRef: RefObject<HTMLDivElement | null>;
  deviceRef: RefObject<HTMLElement | null>;
  toolsRef: RefObject<HTMLElement | null>;
};

/** Owns free window geometry and active gestures without remounting the session media. */
export function useFloatingSessionWorkspace({ active, userId, sessionId, layoutId, layoutTemplate, legacyDeviceId, aspect, viewportRef, canvasRef, deskGridRef, deviceRef, toolsRef }: WorkspaceOptions) {
  const workspace = useRef<ReturnType<typeof createWorkspace> | null>(null);
  const widgets = useRef(new Map<WidgetName, WidgetRegistration>());
  const [deskZoom, setDeskZoom] = useState(1);
  const cameraKey = `rdf-session-desk-camera:${encodeURIComponent(userId)}:${encodeURIComponent(sessionId)}`;
  const ratio = aspect !== undefined && Number.isFinite(aspect) && aspect > 0 ? Math.max(.0001, Math.round(aspect * 10_000) / 10_000) : undefined;
  const currentRatio = useRef(ratio);
  useLayoutEffect(() => {
    if (layoutId) retireSerialLayouts(userId, layoutId, legacyDeviceId);
  }, [userId, layoutId, legacyDeviceId]);
  useLayoutEffect(() => {
    currentRatio.current = ratio;
    workspace.current?.setAspect(ratio);
  }, [ratio]);

  useLayoutEffect(() => {
    if (!active || !layoutId) return;
    const viewport = viewportRef.current;
    const canvas = canvasRef.current;
    const plane = canvas?.parentElement;
    const deskGrid = deskGridRef.current;
    const device = deviceRef.current;
    const tools = toolsRef.current;
    if (!viewport || !plane || !canvas || !deskGrid || !device || !tools) return;
    const controller = createWorkspace({
      viewport, plane, canvas, deskGrid, panels: { device, tools }, widgets: widgets.current,
      initialAspect: currentRatio.current, userId, layoutId, template: layoutTemplate, cameraKey, onDeskZoom: setDeskZoom,
    });
    workspace.current = controller;
    return () => {
      controller.dispose();
      workspace.current = null;
    };
  }, [active, userId, layoutId, layoutTemplate, cameraKey, viewportRef, canvasRef, deskGridRef, deviceRef, toolsRef]);

  const actions = useMemo(() => ({
    jump: (name: WorkspaceWindowName) => workspace.current?.jump(name),
    previewWindows: (targets: ReadonlyMap<WorkspaceWindowName, DOMRectReadOnly>) => workspace.current?.previewWindows(targets),
    clearWindowPreviews: () => workspace.current?.clearWindowPreviews(),
    snapWidgetPlacement: (bounds: WidgetBounds, showGuides = false) => workspace.current?.snapWidgetPlacement(bounds, showGuides) ?? bounds,
    clearAlignmentGuides: () => workspace.current?.clearAlignmentGuides(),
    snapshotLayout: () => workspace.current?.snapshotLayout(),
    changeDeskZoom: (action: -1 | 0 | 1) => workspace.current?.changeDeskZoom(action),
    saveCamera: () => workspace.current?.saveCamera(),
    registerWidget(name: WidgetName, element: HTMLElement, bounds: WidgetBounds, options?: WidgetOptions) {
      const previous = widgets.current.get(name);
      if (previous) workspace.current?.removeWidget(name, previous.element);
      const registration = { ...options, element, bounds: constrainWidgetBounds(bounds) };
      widgets.current.set(name, registration);
      workspace.current?.addWidget(name);
      return () => {
        if (widgets.current.get(name) !== registration) return;
        widgets.current.delete(name);
        workspace.current?.removeWidget(name, element);
      };
    },
    reset: () => workspace.current?.reset(),
  }), []);
  return { ...actions, deskZoom };
}
