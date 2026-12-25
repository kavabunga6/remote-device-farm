import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { WorkspaceMode } from './useSessionWorkspaceMode';

type Options = {
  size: { width: number; height: number };
  horizontalControls: boolean;
  activeWorkspaceMode: WorkspaceMode;
  toolTab: string;
  isPreparing: boolean;
  shared: boolean;
  terminalOutputRef?: RefObject<HTMLDivElement | null>;
};

export const MIN_PANE_WIDTH = 320;
export const MIN_CONSOLE_HEIGHT = 180;

function maxConsoleHeight(fittedHeight: number) {
  const { innerWidth, innerHeight } = window;
  if (innerWidth <= 1200) return Math.max(MIN_CONSOLE_HEIGHT, Math.min(420, Math.floor(innerHeight * 0.44)));
  if (Number.isFinite(fittedHeight)) return Math.max(MIN_CONSOLE_HEIGHT, Math.min(1000, fittedHeight));
  return Math.min(1000, innerHeight <= 800 ? Math.max(MIN_CONSOLE_HEIGHT, innerHeight - 430) : Math.max(200, innerHeight - 400));
}

function defaultConsoleWidth() {
  return window.innerWidth >= 1800 ? 600 : window.innerWidth >= 1200 ? 460 : 470;
}

export function useWorkspaceMeasurements({ size, horizontalControls, activeWorkspaceMode, toolTab, isPreparing, shared, terminalOutputRef }: Options) {
  const workspaceRef = useRef<HTMLDivElement>(null);
  const screenRef = useRef<HTMLDivElement>(null);
  const [stageSize, setStageSize] = useState({ width: 900, height: 650, insets: 0 });
  const [availableStageHeight, setAvailableStageHeight] = useState(650);
  const [pane, setPane] = useState(() => ({
    width: 0, height: 0, maxWidth: Math.max(MIN_PANE_WIDTH, window.innerWidth - MIN_PANE_WIDTH), maxHeight: maxConsoleHeight(NaN), defaultWidth: defaultConsoleWidth(),
  }));

  useEffect(() => {
    const stage = screenRef.current;
    if (!stage) return;
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      if (!width || !height) return;
      const insets = Math.round((stage.parentElement?.clientWidth ?? width) - width);
      setStageSize(prev => prev.width === width && prev.height === height && prev.insets === insets ? prev : { width, height, insets });
    });
    observer.observe(stage);
    return () => observer.disconnect();
  }, [isPreparing]);

  useLayoutEffect(() => {
    const workspace = workspaceRef.current;
    if (!workspace) return;
    const layout = workspace.closest<HTMLElement>('.session-layout');
    const page = workspace.closest<HTMLElement>('.session-main');
    const viewer = workspace.querySelector<HTMLElement>('.viewer-panel');
    const terminal = workspace.querySelector<HTMLElement>('.terminal-panel');
    const stage = screenRef.current;
    let frame = 0;
    const setPx = (name: string, value: number) => {
      const pixels = Math.floor(value) + 'px';
      if (workspace.style.getPropertyValue(name) !== pixels) workspace.style.setProperty(name, pixels);
    };
    const measure = () => {
      frame = 0;
      const top = workspace.getBoundingClientRect().top + window.scrollY;
      // DOM rectangles include CSS zoom. Layout sizes and CSS properties use unscaled pixels.
      const scale = Number.parseFloat(getComputedStyle(document.getElementById('root') ?? workspace).zoom) || 1;
      const bottomPadding = page ? Number.parseFloat(getComputedStyle(page).paddingBottom) : 16;
      const available = Math.max(300, ((window.visualViewport?.height ?? window.innerHeight) - top) / scale - bottomPadding);
      const gap = Number.parseFloat(getComputedStyle(workspace).columnGap) || 0;
      const maxWidth = Math.max(MIN_PANE_WIDTH, Math.floor(workspace.clientWidth - MIN_PANE_WIDTH - gap));
      const terminalBox = terminal?.getBoundingClientRect();
      const outputBox = terminalBox?.width ? terminalOutputRef?.current?.getBoundingClientRect() : undefined;
      const width = terminalBox?.width ? Math.round(terminalBox.width / scale) : undefined;
      const height = outputBox?.height ? Math.round(outputBox.height / scale) : undefined;
      const fittedHeight = terminalBox && outputBox?.height
        ? Math.max(MIN_CONSOLE_HEIGHT, Math.round(available - (terminalBox.height - outputBox.height) / scale))
        : undefined;
      const maxHeight = maxConsoleHeight(fittedHeight ?? Number.parseFloat(workspace.style.getPropertyValue('--session-console-output-fit')));
      const defaultWidth = defaultConsoleWidth();
      if (stage && viewer) {
        // Only surrounding rows count as chrome. A taller console can stretch the viewer.
        let chrome = 2;
        for (const child of viewer.children) {
          if (child === stage || child.classList.contains('floating-window-resize-handle') ||
            (!horizontalControls && child.classList.contains('device-controls'))) continue;
          if (child instanceof HTMLElement) chrome += child.offsetHeight;
        }
        const style = getComputedStyle(stage);
        const padding = Number.parseFloat(style.paddingTop) + Number.parseFloat(style.paddingBottom);
        setAvailableStageHeight(Math.max(0, available - chrome - padding));
        setPx('--session-viewer-chrome', chrome);
      }
      setPx('--session-fit-height', available);
      if (fittedHeight !== undefined) setPx('--session-console-output-fit', fittedHeight);
      setPane(prev => {
        const nextWidth = width ?? prev.width;
        const nextHeight = height ?? prev.height;
        if (nextWidth === prev.width && nextHeight === prev.height && maxWidth === prev.maxWidth &&
          maxHeight === prev.maxHeight && defaultWidth === prev.defaultWidth) return prev;
        return { width: nextWidth, height: nextHeight, maxWidth, maxHeight, defaultWidth };
      });
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(measure); };
    const observer = new ResizeObserver(schedule);
    for (const element of [layout, layout?.querySelector('.session-heading'), workspace, viewer, terminal, terminalOutputRef?.current]) {
      if (element) observer.observe(element);
    }
    window.addEventListener('resize', schedule);
    window.visualViewport?.addEventListener('resize', schedule);
    schedule();
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener('resize', schedule);
      window.visualViewport?.removeEventListener('resize', schedule);
    };
  }, [toolTab, activeWorkspaceMode, isPreparing, shared, horizontalControls, terminalOutputRef]);

  const width = Math.max(1, size.width);
  const height = Math.max(1, size.height);
  const viewerHeight = size.width > size.height ? availableStageHeight : stageSize.height;
  const viewerWidth = Math.max(MIN_PANE_WIDTH, Math.ceil(viewerHeight * width / height + stageSize.insets + 2));
  const displayScale = Math.min(stageSize.width / width, stageSize.height / height);
  return { workspaceRef, screenRef, viewerWidth, displayScale, pane };
}
