import { useCallback, useEffect, useRef, type KeyboardEvent, type PointerEvent } from 'react';
import type { DeviceSession } from './api';
import type { useSessionStream } from './useSessionStream';
import type { useTouchIndicator } from './useTouchIndicator';

type InputStream = Pick<ReturnType<typeof useSessionStream>, 'send' | 'size' | 'format' | 'nativeTouches' | 'connectionGeneration'>;
type PointerStart = { x: number; y: number; time: number; pointerId: number; live: boolean; lastMoveAt: number; lastX: number; lastY: number };

export function useSessionInput({ sessionId, canControl, deskActive, deviceType, stream, touchIndicator }: {
  sessionId: string;
  canControl: boolean;
  deskActive: boolean;
  deviceType: DeviceSession['deviceType'];
  stream: InputStream;
  touchIndicator: ReturnType<typeof useTouchIndicator>;
}) {
  const pointerStartRef = useRef<PointerStart | null>(null);
  const resetPointer = useCallback(() => {
    pointerStartRef.current = null;
    touchIndicator.clear();
  }, [touchIndicator.clear]);
  useEffect(resetPointer, [canControl, stream.connectionGeneration, sessionId, resetPointer]);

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
  const point = (event: PointerEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return {
      x: Math.max(0, Math.min(stream.size.width - 1, Math.round((event.clientX - rect.left) / rect.width * stream.size.width))),
      y: Math.max(0, Math.min(stream.size.height - 1, Math.round((event.clientY - rect.top) / rect.height * stream.size.height))),
    };
  };
  const pointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!canControl || !event.isPrimary || event.button !== 0 || pointerStartRef.current) return;
    const position = point(event);
    if (!position) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    touchIndicator.down(event);
    const live = (stream.format === 'video' || stream.nativeTouches) && sendInput({ kind: 'touch', action: 'down', pointerId: 0, ...position });
    pointerStartRef.current = { ...position, time: Date.now(), pointerId: event.pointerId, live, lastMoveAt: 0, lastX: position.x, lastY: position.y };
    event.currentTarget.focus({ preventScroll: true });
  };
  const pointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const start = pointerStartRef.current;
    if (!start || start.pointerId !== event.pointerId || !canControl) return;
    touchIndicator.move(event);
    if (!start.live) return;
    const now = performance.now();
    if (now - start.lastMoveAt < 20) return;
    const position = point(event);
    if (!position || (position.x === start.lastX && position.y === start.lastY)) return;
    if (sendInput({ kind: 'touch', action: 'move', pointerId: 0, ...position })) {
      start.lastMoveAt = now; start.lastX = position.x; start.lastY = position.y;
    }
  };
  const pointerUp = (event: PointerEvent<HTMLDivElement>) => {
    touchIndicator.end(event);
    const start = pointerStartRef.current;
    if (!start || start.pointerId !== event.pointerId) return;
    pointerStartRef.current = null;
    if (!canControl) return;
    const end = point(event);
    if (start.live) {
      if (end && (end.x !== start.lastX || end.y !== start.lastY)) sendInput({ kind: 'touch', action: 'move', pointerId: 0, ...end });
      sendInput({ kind: 'touch', action: 'up', pointerId: 0, x: end?.x ?? start.lastX, y: end?.y ?? start.lastY });
    } else if (end) {
      const distance = Math.hypot(end.x - start.x, end.y - start.y);
      if (distance < Math.max(12, stream.size.width * 0.012)) sendInput({ kind: 'tap', x: end.x, y: end.y });
      else sendInput({ kind: 'swipe', x1: start.x, y1: start.y, x2: end.x, y2: end.y, durationMs: Math.max(80, Math.min(3000, Date.now() - start.time)) });
    }
  };
  const pointerCancel = (event: PointerEvent<HTMLDivElement>) => {
    touchIndicator.cancel(event);
    const start = pointerStartRef.current;
    if (start?.pointerId === event.pointerId) {
      pointerStartRef.current = null;
      if (start.live) sendInput({ kind: 'touch', action: 'up', pointerId: 0, x: start.lastX, y: start.lastY });
    }
  };
  return { sendInput, navKey, deviceKeyDown, pointerDown, pointerMove, pointerUp, pointerCancel, resetPointer };
}
