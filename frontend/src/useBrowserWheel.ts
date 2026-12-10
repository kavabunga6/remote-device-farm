import { useEffect, useRef, type RefObject } from 'react';
import { browserPoint, type BrowserScreenPoint } from './browser-api';

export function browserWheelDelta(event: Pick<WheelEvent, 'deltaY' | 'deltaMode'>, pageHeight: number): number {
  if (!Number.isFinite(event.deltaY) || ![0, 1, 2].includes(event.deltaMode)) return 0;
  const pixels = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? pageHeight : 1);
  return Math.round(Math.max(-1000, Math.min(1000, pixels)));
}

export function useBrowserWheel(canvas: RefObject<HTMLCanvasElement | null>, enabled: boolean,
  healthy: () => boolean, scroll: (deltaY: number, point?: BrowserScreenPoint) => Promise<void>, scope: string) {
  const latest = useRef({ enabled, healthy, scroll, epoch: 0 });
  latest.current = { enabled, healthy, scroll, epoch: latest.current.epoch + (enabled !== latest.current.enabled ? 1 : 0) };
  useEffect(() => {
    const node = canvas.current;
    if (!node) return;
    let disposed = false, inFlight = false;
    let pending: { delta: number; point: BrowserScreenPoint; epoch: number } | null = null;
    const drain = () => {
      if (disposed || inFlight || !pending) return;
      const state = latest.current, next = pending; pending = null;
      if (!state.enabled || next.epoch !== state.epoch || document.visibilityState !== 'visible' || !state.healthy()) return;
      inFlight = true;
      void Promise.resolve().then(() => {
        const fresh = latest.current;
        if (disposed || !fresh.enabled || next.epoch !== fresh.epoch || document.visibilityState !== 'visible' || !fresh.healthy()) return;
        return fresh.scroll(next.delta, next.point);
      }).catch(() => { pending = null; })
        .finally(() => { inFlight = false; drain(); });
    };
    const wheel = (event: WheelEvent) => {
      const state = latest.current;
      if (disposed || !state.enabled || document.visibilityState !== 'visible' || !state.healthy()
        || event.ctrlKey || event.metaKey || !event.cancelable) return;
      const delta = browserWheelDelta(event, node.height);
      if (!delta || !Number.isFinite(event.clientX) || !Number.isFinite(event.clientY)) return;
      const position = browserPoint(event.clientX, event.clientY, node.getBoundingClientRect(), node.width, node.height);
      if (!position) return;
      const point = { ...position, width: node.width, height: node.height };
      event.preventDefault(); event.stopPropagation();
      const same = pending && pending.epoch === state.epoch && pending.point.x === point.x && pending.point.y === point.y;
      pending = { delta: Math.max(-1000, Math.min(1000, delta + (same ? pending!.delta : 0))), point, epoch: state.epoch };
      if (!pending.delta) pending = null;
      drain();
    };
    node.addEventListener('wheel', wheel, { passive: false });
    return () => { disposed = true; pending = null; node.removeEventListener('wheel', wheel); };
  }, [canvas, scope]);
}
