import { useCallback, useEffect, useRef, type PointerEvent } from 'react';
import { sessionKeyboard } from './session-keyboard';
import type { DeviceSession } from './api';
import type { useSessionStream } from './useSessionStream';
import type { useTouchIndicator } from './useTouchIndicator';

type InputStream = Pick<ReturnType<typeof useSessionStream>, 'send' | 'size' | 'format' | 'nativeTouches' | 'touchViewport' | 'transport' | 'nativeVideo' | 'connectionGeneration' | 'mode'>;
type Point = { x: number; y: number; viewportWidth?: number; viewportHeight?: number };
type PointerStart = Point & { time: number; pointerId: number; live: boolean; lastMoveAt: number; last: Point;
  pending?: Point; timer?: number };
// Spend a few moves up front for short flicks, then pace long drags below
// the WebSocket (60/s) or DataChannel (90/s) limit. Keep credit across gestures.
const FAST_MOVE_MS = 8;
const MOVE_BURST = 5;
const LONG_PRESS_MS = 500;

function samePoint(a: Point, b: Point) {
  return a.x === b.x && a.y === b.y && a.viewportWidth === b.viewportWidth && a.viewportHeight === b.viewportHeight;
}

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
  const keyboard = sessionKeyboard(sendInput, canControl && pointerReady, deskActive, deviceType === 'tv');
  useEffect(() => {
    if (pointerReady) return;
    const start = pointerStartRef.current;
    resetPointer();
    // The current stream can remain connected across minimization/rotation.
    if (start?.live) sendInput({ kind: 'touch', action: 'up', pointerId: 0, ...start.last });
  }, [pointerReady, resetPointer]);
  const point = (event: PointerEvent<HTMLDivElement>, rect: DOMRect) => {
    if (rect.width <= 0 || rect.height <= 0) return null;
    const { width, height } = stream.size;
    const position: Point = {
      x: Math.max(0, Math.min(width - 1, Math.round((event.clientX - rect.left) / rect.width * width))),
      y: Math.max(0, Math.min(height - 1, Math.round((event.clientY - rect.top) / rect.height * height))),
    };
    // NVENC can resize between capture and delivery. Keep the coordinate
    // space with the sampled point, including delayed moves and releases.
    if ((stream.nativeTouches || stream.touchViewport) && stream.format === 'video' && (stream.transport === 'nvenc' || stream.nativeVideo === 'nvenc')) {
      position.viewportWidth = width;
      position.viewportHeight = height;
    }
    return position;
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
    pointerStartRef.current = { ...position, time: performance.now(), pointerId: event.pointerId, live, lastMoveAt: -Infinity, last: position };
    event.currentTarget.focus({ preventScroll: true });
  };
  const flushMove = (start: PointerStart) => {
    const position = start.pending;
    cancelMove(start);
    if (pointerStartRef.current !== start || !position || samePoint(position, start.last)) return;
    if (sendInput({ kind: 'touch', action: 'move', pointerId: 0, ...position })) {
      start.lastMoveAt = performance.now(); start.last = position;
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
      if (end && !samePoint(end, start.last)) sendInput({ kind: 'touch', action: 'move', pointerId: 0, ...end });
      sendInput({ kind: 'touch', action: 'up', pointerId: 0, ...(end ?? start.last) });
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
      if (start.live) sendInput({ kind: 'touch', action: 'up', pointerId: 0, ...start.last });
    }
  };
  return { sendInput, navKey, ...keyboard, pointerDown, pointerMove, pointerUp, pointerCancel, resetPointer };
}
