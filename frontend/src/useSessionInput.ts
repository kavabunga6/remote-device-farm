import { useCallback, useEffect, useRef, type KeyboardEvent, type PointerEvent } from 'react';
import type { DeviceSession } from './api';
import type { useSessionStream } from './useSessionStream';
import type { useTouchIndicator } from './useTouchIndicator';

type InputStream = Pick<ReturnType<typeof useSessionStream>, 'send' | 'size' | 'format' | 'nativeTouches' | 'connectionGeneration' | 'mode'>;
type Point = { x: number; y: number };
type PointerStart = Point & { time: number; pointerId: number; live: boolean; lastMoveAt: number; lastX: number; lastY: number;
  pending?: Point; timer?: number };
// Spend a few moves up front for short flicks, then pace long drags below
// the WebSocket (60/s) or DataChannel (90/s) limit. Keep credit across gestures.
const FAST_MOVE_MS = 8;
const MOVE_BURST = 5;
const LONG_PRESS_MS = 500;

function cancelMove(start: PointerStart) {
  if (start.timer !== undefined) window.clearTimeout(start.timer);
  start.timer = undefined;
  start.pending = undefined;
}

export function useSessionInput({ sessionId, canControl, pointerReady = canControl, deskActive, deviceType, stream, touchIndicator }: {
  sessionId: string;
  canControl: boolean;
  pointerReady?: boolean;
  deskActive: boolean;
  deviceType: DeviceSession['deviceType'];
  stream: InputStream;
  touchIndicator: ReturnType<typeof useTouchIndicator>;
}) {
  const pointerStartRef = useRef<PointerStart | null>(null);
  const moveClock = useRef(0);
  const moveInterval = stream.mode === 'webrtc' ? 14 : 20;
  const resetPointer = useCallback(() => {
    if (pointerStartRef.current) cancelMove(pointerStartRef.current);
    pointerStartRef.current = null;
    touchIndicator.clear();
  }, [touchIndicator.clear]);
  useEffect(() => {
    resetPointer();
    return resetPointer;
  }, [canControl, stream.connectionGeneration, sessionId, resetPointer]);

  const sendInput = (payload: Record<string, unknown>) => {
    // Interactive commands must never escape a disconnected stream through HTTP.
    return canControl && stream.send(payload);
  };
  const navKey = (keyCode: number) => sendInput({ kind: 'key', keyCode });
  const deviceKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!canControl || (deskActive && event.key === 'Escape')) return;
    const navigationKeys: Partial<Record<string, number>> = {
      Escape: 4, Backspace: 4, ArrowUp: 19, ArrowDown: 20, ArrowLeft: 21, ArrowRight: 22,
    };
    const keyCode = event.key === 'Enter' ? (deviceType === 'tv' ? 23 : 66) : navigationKeys[event.key];
    if (typeof keyCode !== 'number') return;
    event.preventDefault();
    navKey(keyCode);
  };
  useEffect(() => {
    if (pointerReady) return;
    const start = pointerStartRef.current;
    resetPointer();
    // The current stream can remain connected across minimization/rotation.
    if (start?.live) sendInput({ kind: 'touch', action: 'up', pointerId: 0, x: start.lastX, y: start.lastY });
  }, [pointerReady, resetPointer]);
  const point = (event: PointerEvent<HTMLDivElement>, rect: DOMRect) => {
    if (rect.width <= 0 || rect.height <= 0) return null;
    return {
      x: Math.max(0, Math.min(stream.size.width - 1, Math.round((event.clientX - rect.left) / rect.width * stream.size.width))),
      y: Math.max(0, Math.min(stream.size.height - 1, Math.round((event.clientY - rect.top) / rect.height * stream.size.height))),
    };
  };
  const pointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!canControl || !pointerReady || !event.isPrimary || event.button !== 0 || pointerStartRef.current) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const position = point(event, rect);
    if (!position) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    const live = stream.format === 'video' || stream.nativeTouches;
    // Never replay a rejected live down as a fallback tap on a later frame.
    if (live && !sendInput({ kind: 'touch', action: 'down', pointerId: 0, ...position })) return;
    touchIndicator.down(event, rect);
    pointerStartRef.current = { ...position, time: performance.now(), pointerId: event.pointerId, live, lastMoveAt: -Infinity, lastX: position.x, lastY: position.y };
    event.currentTarget.focus({ preventScroll: true });
  };
  const flushMove = (start: PointerStart) => {
    const position = start.pending;
    cancelMove(start);
    if (pointerStartRef.current !== start || !position || (position.x === start.lastX && position.y === start.lastY)) return;
    if (sendInput({ kind: 'touch', action: 'move', pointerId: 0, ...position })) {
      start.lastMoveAt = performance.now(); start.lastX = position.x; start.lastY = position.y;
      moveClock.current = Math.max(start.lastMoveAt, moveClock.current) + moveInterval;
    }
  };
  const pointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const start = pointerStartRef.current;
    if (!start || start.pointerId !== event.pointerId || !canControl || !pointerReady) return;
    const rect = event.currentTarget.getBoundingClientRect();
    touchIndicator.move(event, rect);
    if (!start.live) return;
    const position = point(event, rect);
    if (!position) return;
    start.pending = position;
    const remaining = Math.max(start.lastMoveAt + FAST_MOVE_MS, moveClock.current - MOVE_BURST * moveInterval) - performance.now();
    if (remaining <= 0) flushMove(start);
    else if (start.timer === undefined) start.timer = window.setTimeout(() => flushMove(start), Math.ceil(remaining));
  };
  const pointerUp = (event: PointerEvent<HTMLDivElement>) => {
    const start = pointerStartRef.current;
    if (!start || start.pointerId !== event.pointerId) return;
    const rect = event.currentTarget.getBoundingClientRect();
    touchIndicator.end(event, rect);
    const end = pointerReady ? point(event, rect) ?? start.pending : undefined;
    cancelMove(start);
    pointerStartRef.current = null;
    if (!canControl) return;
    if (start.live) {
      if (end && (end.x !== start.lastX || end.y !== start.lastY)) sendInput({ kind: 'touch', action: 'move', pointerId: 0, ...end });
      sendInput({ kind: 'touch', action: 'up', pointerId: 0, x: end?.x ?? start.lastX, y: end?.y ?? start.lastY });
    } else if (end) {
      const distance = Math.hypot(end.x - start.x, end.y - start.y);
      const durationMs = Math.max(80, Math.min(3000, Math.round(performance.now() - start.time)));
      const stationary = distance < Math.max(12, stream.size.width * 0.012);
      if (stationary && durationMs < LONG_PRESS_MS) sendInput({ kind: 'tap', x: end.x, y: end.y });
      else sendInput({ kind: 'swipe', x1: start.x, y1: start.y, x2: stationary ? start.x : end.x, y2: stationary ? start.y : end.y, durationMs });
    }
  };
  const pointerCancel = (event: PointerEvent<HTMLDivElement>) => {
    touchIndicator.cancel(event);
    const start = pointerStartRef.current;
    if (start?.pointerId === event.pointerId) {
      cancelMove(start);
      pointerStartRef.current = null;
      if (start.live) sendInput({ kind: 'touch', action: 'up', pointerId: 0, x: start.lastX, y: start.lastY });
    }
  };
  return { sendInput, navKey, deviceKeyDown, pointerDown, pointerMove, pointerUp, pointerCancel, resetPointer };
}
