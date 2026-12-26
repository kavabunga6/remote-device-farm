import { useLayoutEffect, useState, type KeyboardEvent, type RefObject } from 'react';
import { clampDimension, readDimension, useResizeGesture } from './useResizeGesture';
import { MIN_PANE_WIDTH, MIN_CONSOLE_HEIGHT, type useWorkspaceMeasurements } from './useWorkspaceMeasurements';
import type { WorkspaceMode } from './useSessionWorkspaceMode';

const WIDTH_KEY = 'rdf-console-width';
const LANDSCAPE_WIDTH_KEY = 'rdf-console-width-landscape';
const HEIGHT_KEY = 'rdf-console-height';
const DEFAULT_HEIGHT = 620;

type Options = {
  measurements: ReturnType<typeof useWorkspaceMeasurements>;
  landscape: boolean;
  mode: WorkspaceMode;
  toolTab: string;
  isPreparing: boolean;
  shared: boolean;
  terminalOutputRef?: RefObject<HTMLDivElement | null>;
};

export function useSessionPaneResize({ measurements, landscape, mode, toolTab, isPreparing, shared, terminalOutputRef }: Options) {
  const { workspaceRef, pane } = measurements;
  const widthKey = landscape ? LANDSCAPE_WIDTH_KEY : WIDTH_KEY;
  const [widths, setWidths] = useState<Record<string, number | null>>(() => ({
    [WIDTH_KEY]: readDimension(WIDTH_KEY, 0, MIN_PANE_WIDTH, 5000) || null,
    [LANDSCAPE_WIDTH_KEY]: readDimension(LANDSCAPE_WIDTH_KEY, 0, MIN_PANE_WIDTH, 5000) || null,
  }));
  const consoleWidth = widths[widthKey] ?? pane.defaultWidth;
  const [savedHeight, setHeight] = useState(() => readDimension(HEIGHT_KEY, 0, MIN_CONSOLE_HEIGHT, 1000) || null);
  const consoleHeight = savedHeight ?? DEFAULT_HEIGHT;
  const setWidth = (width: number | null) => setWidths(prev => ({ ...prev, [widthKey]: width }));
  const { bind, finish } = useResizeGesture();
  useLayoutEffect(() => finish, [widthKey, mode, toolTab, isPreparing, shared, finish]);

  function divider(dimension: 'width' | 'height') {
    const horizontalDrag = dimension === 'width';
    const key = horizontalDrag ? widthKey : HEIGHT_KEY;
    const min = horizontalDrag ? MIN_PANE_WIDTH : MIN_CONSOLE_HEIGHT;
    const max = horizontalDrag ? pane.maxWidth : pane.maxHeight;
    const preferred = horizontalDrag ? consoleWidth : consoleHeight;
    const resize = bind(key, min, max, horizontalDrag ? setWidth : setHeight);
    const currentSize = () => horizontalDrag
      ? workspaceRef.current?.querySelector<HTMLElement>('.terminal-panel')?.offsetWidth ?? preferred
      : terminalOutputRef?.current?.offsetHeight ?? preferred;
    const rtl = (element: HTMLElement) => horizontalDrag && getComputedStyle(element).direction === 'rtl';
    return {
      // Reset only the dragged axis and orientation, even on a non-console tab.
      onDoubleClick() {
        finish();
        if (horizontalDrag) setWidth(null);
        else setHeight(null);
        try { window.localStorage.removeItem(key); } catch { /* Reset the in-memory layout. */ }
      },
      'aria-valuemin': min,
      'aria-valuemax': max,
      'aria-valuenow': pane[dimension] || Math.min(preferred, max),
      ...resize.pointerHandlers(event => {
        const node = workspaceRef.current;
        const scale = (node?.offsetWidth && node.getBoundingClientRect().width / node.offsetWidth) || 1;
        const sign = rtl(event.currentTarget) ? 1 : -1;
        const x = event.clientX, y = event.clientY;
        return { start: clampDimension(currentSize(), min, max), offset: move =>
          (horizontalDrag ? sign * (move.clientX - x) : move.clientY - y) / scale };
      }),
      onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
        const reversed = rtl(event.currentTarget);
        const increase = horizontalDrag ? (reversed ? 'ArrowRight' : 'ArrowLeft') : 'ArrowDown';
        const decrease = horizontalDrag ? (reversed ? 'ArrowLeft' : 'ArrowRight') : 'ArrowUp';
        resize.keyDown(event, currentSize(), 24, [increase], [decrease]);
      },
    };
  }

  function resetConsoleSize() {
    finish();
    setWidth(null);
    setHeight(null);
    try {
      window.localStorage.removeItem(widthKey);
      window.localStorage.removeItem(HEIGHT_KEY);
    } catch { /* The current session can still use the reset size. */ }
  }

  return { consoleWidth, consoleHeight, consoleResized: widths[widthKey] !== null, consoleHeightResized: savedHeight !== null,
    divider, resetConsoleSize };
}
