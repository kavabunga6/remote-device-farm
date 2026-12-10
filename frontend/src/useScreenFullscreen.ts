import { useEffect, useRef, useState } from 'react';

export function useScreenFullscreen(enabled: boolean, scope: string) {
  const screenRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const [active, setActive] = useState(false);
  const [failed, setFailed] = useState(false);
  const [pending, setPending] = useState(false);
  const supported = Boolean(document.fullscreenEnabled && document.documentElement.requestFullscreen);
  const request = useRef<symbol | null>(null);
  useEffect(() => {
    let owned = false;
    const changed = () => {
      const next = screenRef.current !== null && document.fullscreenElement === screenRef.current;
      setActive(next);
      if (owned && !next) buttonRef.current?.focus({ preventScroll: true });
      owned = next;
    };
    changed();
    document.addEventListener('fullscreenchange', changed);
    return () => {
      request.current = null;
      document.removeEventListener('fullscreenchange', changed);
      if (owned) void document.exitFullscreen().catch(() => {});
    };
  }, [enabled, scope]);
  useEffect(() => { setFailed(false); setPending(false); }, [enabled, scope]);
  const toggle = async () => {
    if (!enabled || !supported || request.current) return;
    const node = screenRef.current;
    if (!node) return;
    const token = Symbol(); request.current = token;
    setPending(true); setFailed(false);
    try {
      if (document.fullscreenElement === node) await document.exitFullscreen();
      else await node.requestFullscreen();
      if (request.current !== token && document.fullscreenElement === node) await document.exitFullscreen();
    } catch { if (request.current === token) setFailed(true); }
    finally { if (request.current === token) { request.current = null; setPending(false); } }
  };
  return { screenRef, buttonRef, active, failed, pending, supported, toggle };
}
