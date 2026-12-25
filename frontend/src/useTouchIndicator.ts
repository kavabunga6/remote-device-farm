import { useCallback, useLayoutEffect, useRef } from 'react';

type PointerPosition = { pointerId: number; clientX: number; clientY: number; currentTarget: HTMLElement };
export type TouchIndicatorSnapshot = { x: number; y: number; radiusX: number; radiusY: number };
const TAP_HOLD_MS = 180;

// A local fallback for transports that do not render Android's native touch indicator.
// The same snapshot is drawn in the viewer and composed into PNG/WebM captures.
export function useTouchIndicator(sessionId: string, active: boolean) {
  const markerRef = useRef<HTMLSpanElement>(null);
  const snapshot = useRef<TouchIndicatorSnapshot | null>(null);
  const hideTimer = useRef<number | undefined>(undefined);
  const paint = useRef<number | undefined>(undefined);
  const preference = useRef({ sessionId, enabled: false });
  const pointerId = useRef<number | null>(null);
  const activeRef = useRef(active);
  activeRef.current = active;
  if (preference.current.sessionId !== sessionId) preference.current = { sessionId, enabled: false };

  const clear = useCallback(() => {
    if (paint.current !== undefined) window.cancelAnimationFrame(paint.current);
    paint.current = undefined;
    if (hideTimer.current !== undefined) window.clearTimeout(hideTimer.current);
    hideTimer.current = undefined;
    pointerId.current = null;
    snapshot.current = null;
    if (markerRef.current) markerRef.current.hidden = true;
  }, []);
  useLayoutEffect(() => { clear(); return clear; }, [sessionId, active, clear]);

  const setEnabled = useCallback((enabled: boolean) => {
    // A completed environment request from another session must not affect this viewer.
    if (preference.current.sessionId !== sessionId) return;
    preference.current.enabled = enabled;
    if (!enabled) clear();
  }, [sessionId, clear]);

  const position = (event: PointerPosition, bounds: DOMRect, immediate = true) => {
    const marker = markerRef.current;
    if (!marker || !activeRef.current || !preference.current.enabled) return;
    const target = event.currentTarget;
    if (bounds.width <= 0 || bounds.height <= 0) return;
    const clamp = (value: number) => Math.max(0, Math.min(1, value));
    const x = clamp((event.clientX - bounds.left) / bounds.width);
    const y = clamp((event.clientY - bounds.top) / bounds.height);
    if (!snapshot.current) {
      const markerStyle = getComputedStyle(marker);
      snapshot.current = { x, y, radiusX: parseFloat(markerStyle.width) / (2 * target.clientWidth), radiusY: parseFloat(markerStyle.height) / (2 * target.clientHeight) };
    } else snapshot.current = { ...snapshot.current, x, y };
    const render = () => {
      paint.current = undefined;
      if (!snapshot.current || marker !== markerRef.current) return;
      marker.style.left = snapshot.current.x * 100 + '%';
      marker.style.top = snapshot.current.y * 100 + '%';
      marker.hidden = false;
    };
    if (immediate) {
      if (paint.current !== undefined) window.cancelAnimationFrame(paint.current);
      render();
    } else if (paint.current === undefined) paint.current = window.requestAnimationFrame(render);
  };
  const getSnapshot = useCallback(() => activeRef.current && preference.current.enabled ? snapshot.current : null, []);
  return {
    markerRef, setEnabled, clear, getSnapshot,
    down(event: PointerPosition, bounds: DOMRect) {
      if (!activeRef.current || !preference.current.enabled) return;
      clear();
      pointerId.current = event.pointerId;
      position(event, bounds);
    },
    move(event: PointerPosition, bounds: DOMRect) { if (pointerId.current === event.pointerId) position(event, bounds, false); },
    end(event: PointerPosition, bounds: DOMRect) {
      if (pointerId.current !== event.pointerId) return;
      position(event, bounds);
      pointerId.current = null;
      // Keep a quick tap visible for several capture frames; Android input is sent immediately.
      hideTimer.current = window.setTimeout(clear, TAP_HOLD_MS);
    },
    cancel(event: Pick<PointerPosition, 'pointerId'>) { if (pointerId.current === event.pointerId) clear(); },
  };
}
