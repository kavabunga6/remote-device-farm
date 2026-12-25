import { useCallback, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';

type ResizePointer = PointerEvent<HTMLDivElement>;
type DragStart = { start: number; offset: (event: ResizePointer) => number };
type ActiveDrag = DragStart & { target: HTMLDivElement; id: number; key: string; lastValue: number | null };

export function readDimension(key: string, fallback: number, min: number, max: number) {
  try {
    const value = Number(window.localStorage.getItem(key));
    return Number.isFinite(value) && value >= min && value <= max ? value : fallback;
  } catch { return fallback; }
}

function saveDimension(key: string, value: number) {
  try { window.localStorage.setItem(key, String(value)); } catch { /* Storage may be unavailable. */ }
}

export function clampDimension(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, Math.round(value)));
}

/** Owns pointer capture and commits the last change when a handle disappears mid-drag. */
export function useResizeGesture() {
  const drag = useRef<ActiveDrag | null>(null);
  const finish = useCallback((event?: ResizePointer) => {
    const active = drag.current;
    if (!active || (event && (event.pointerId !== active.id || event.currentTarget !== active.target))) return;
    drag.current = null;
    if (active.target.hasPointerCapture(active.id)) active.target.releasePointerCapture(active.id);
    if (active.lastValue !== null) saveDimension(active.key, active.lastValue);
  }, []);
  const dragging = () => {
    const active = drag.current;
    if (!active) return false;
    if (active.target.isConnected && active.target.hasPointerCapture(active.id)) return true;
    finish();
    return false;
  };
  function bind(key: string, min: number, max: number, change: (value: number) => void, enabled = true) {
    return {
      pointerHandlers(begin: (event: ResizePointer) => DragStart) {
        return {
          onPointerDown(event: ResizePointer) {
            if (!enabled || event.button !== 0 || !event.isPrimary || dragging()) return;
            event.preventDefault();
            const target = event.currentTarget;
            const start = begin(event);
            target.setPointerCapture(event.pointerId);
            drag.current = { ...start, id: event.pointerId, target, key, lastValue: null };
            target.focus({ preventScroll: true });
          },
          onPointerMove(event: ResizePointer) {
            const active = drag.current;
            if (!active || active.id !== event.pointerId || active.target !== event.currentTarget) return;
            const value = clampDimension(active.start + active.offset(event), min, max);
            if (!Number.isFinite(value) || value === (active.lastValue ?? active.start)) return;
            active.lastValue = value;
            change(value);
          },
          onPointerUp: finish,
          onPointerCancel: finish,
          onLostPointerCapture: finish,
        };
      },
      keyDown(event: KeyboardEvent<HTMLDivElement>, current: number, step: number, increase: readonly string[], decrease: readonly string[]) {
        const pressed = event.key;
        if (pressed !== 'Home' && pressed !== 'End' && !increase.includes(pressed) && !decrease.includes(pressed)) return;
        event.preventDefault();
        if (!enabled || dragging()) return;
        const value = pressed === 'Home' ? min : pressed === 'End' ? max : clampDimension(current + (increase.includes(pressed) ? step : -step), min, max);
        change(value);
        saveDimension(key, value);
      },
    };
  }
  return { bind, finish };
}

export function useWorkspaceDimension(key: string, fallback: number, min: number, max: number, enabled: boolean) {
  const [value, setValue] = useState(() => readDimension(key, fallback, min, max));
  const { bind, finish } = useResizeGesture();
  useLayoutEffect(() => {
    setValue(readDimension(key, fallback, min, max));
  }, [key, fallback, min, max]);
  useLayoutEffect(() => finish, [key, enabled, finish]);
  return { value, min, max, ...bind(key, min, max, setValue, enabled) };
}
