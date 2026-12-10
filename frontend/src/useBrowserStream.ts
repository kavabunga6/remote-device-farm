import { useEffect, useRef, useState } from 'react';
import { sessionSocketUrl } from './api';
import { SessionVideo } from './session-video';
import type { StreamMessage } from './session-media';
import { HEARTBEAT_INTERVAL_MS, HEARTBEAT_TIMEOUT_MS, reconnectDelay, StreamControl } from './stream-control';

export type BrowserStreamStatus = 'connecting' | 'live' | 'disconnected' | 'unsupported' | 'failed';
const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const PAYLOAD_LIMIT = 4 * 1024 * 1024;
const FRAME_STALL_MS = 4000;
const FRAME_TIMEOUT_MS = 8000;
const MAX_RETRIES = 3;

/** A read-only desktop subscription. It never acquires a driver or opens input. */
export function useBrowserStream(id: string, enabled: boolean, scope: string, authorizedEpoch = 0) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const key = JSON.stringify([id, scope, authorizedEpoch]);
  const subscription = useRef({ key, attempts: 0, terminal: false, renderedAt: null as number | null });
  const [status, setStatus] = useState<BrowserStreamStatus>('connecting');
  const [fps, setFps] = useState(0);
  useEffect(() => {
    if (subscription.current.key !== key) subscription.current = { key, attempts: 0, terminal: false, renderedAt: null };
    const state = subscription.current;
    let disposed = false;
    let socket: WebSocket | null = null, video: SessionVideo | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined, heartbeat: ReturnType<typeof setInterval> | undefined;
    const clear = () => {
      state.renderedAt = null;
      clearTimeout(retry); clearInterval(heartbeat);
      const previous = socket; socket = null;
      if (previous) { previous.onopen = previous.onmessage = previous.onclose = previous.onerror = null; previous.close(); }
      video?.reset(); video = null;
      const canvas = canvasRef.current;
      canvas?.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);
    };
    const connect = () => {
      clear(); setFps(0);
      if (disposed || state.terminal || !enabled || document.visibilityState !== 'visible' || !UUID.test(id)) { setStatus('disconnected'); return; }
      if (!('VideoDecoder' in window) || !globalThis.isSecureContext) { state.terminal = true; setStatus('unsupported'); return; }
      setStatus('connecting');
      const peer = new WebSocket(sessionSocketUrl(id)); socket = peer;
      const control = new StreamControl();
      let openedAt = performance.now(), metricsAt = openedAt, frames = 0, configured = false, lastKeyframeAt = -Infinity, recoveryRequested = false;
      let generation: string | undefined, mediaStartedAt = openedAt;
      let frameWidth = 0, frameHeight = 0;
      const retired = new Set<string>();
      const current = () => !disposed && socket === peer;
      const send = (message: object) => { if (current() && peer.readyState === WebSocket.OPEN) peer.send(JSON.stringify(message)); };
      const finish = (status: BrowserStreamStatus, reconnect = true) => {
        if (!current()) return;
        clear(); setStatus(status); setFps(0);
        if (reconnect && !state.terminal && state.attempts < MAX_RETRIES) retry = setTimeout(connect, reconnectDelay(state.attempts++));
        else state.terminal = true;
      };
      const requestKeyframe = () => {
        const now = performance.now();
        if (now - lastKeyframeAt < 1000) return;
        lastKeyframeAt = now; send({ type: 'request-keyframe' });
      };
      const decoder = new SessionVideo({
        closed: () => !current(), canvas: () => canvasRef.current, image: () => null, latestImage: { current: null },
        connecting: () => {},
        frame: () => { if (current()) { frames++; state.renderedAt = performance.now(); recoveryRequested = false; setStatus('live'); } },
        fail: (_message, unsupported) => finish(unsupported ? 'unsupported' : 'failed', !unsupported),
        requestKeyframe,
        acceptFrame: (width, height) => width === frameWidth && height === frameHeight,
      });
      video = decoder;
      peer.onopen = () => { mediaStartedAt = openedAt = performance.now(); send(control.ping(openedAt)); requestKeyframe(); };
      peer.onmessage = event => {
        if (!current()) return;
        if (typeof event.data !== 'string' || event.data.length > PAYLOAD_LIMIT) { finish('failed'); return; }
        let message: StreamMessage & { sessionId?: string; generation?: string };
        try { message = JSON.parse(event.data); } catch { finish('failed'); return; }
        if (!message || typeof message !== 'object' || Array.isArray(message)) { finish('failed'); return; }
        if (message.sessionId !== undefined && message.sessionId !== id) { finish('failed', false); return; }
        if (message.generation !== undefined && (typeof message.generation !== 'string' || !UUID.test(message.generation))) { finish('failed'); return; }
        if (message.type === 'pong') { control.pong(message, performance.now()); return; }
        if (!['video-config', 'video-frame', 'video-error', 'error'].includes(message.type)) return;
        const incoming = message.generation?.toLowerCase();
        if ((incoming !== undefined && retired.has(incoming)) || (generation !== undefined && incoming === undefined)) return;
        if (message.type !== 'video-config' && incoming !== generation) return;
        if (message.type === 'video-error') { finish('disconnected'); return; }
        if (message.type === 'error') { finish('failed'); return; }
        if (message.type !== 'video-config' && message.type !== 'video-frame') return;
        if (typeof message.data !== 'string' || !message.data || message.data.length % 4 !== 0 || !BASE64.test(message.data)) { finish('failed'); return; }
        if (message.type === 'video-config') {
          if (message.codec !== 'h264' || ![[1280, 720], [1600, 900], [1920, 1080]].some(([w, h]) => message.width === w && message.height === h) ||
              (message.frameRate !== undefined && (!Number.isInteger(message.frameRate) || message.frameRate < 15 || message.frameRate > 60)) ||
              message.data.length > 65_536) { finish('unsupported', false); return; }
          frameWidth = message.width!; frameHeight = message.height!;
          if (incoming !== generation) {
            if (generation !== undefined) {
              if (retired.size >= 8) { finish('disconnected'); return; }
              retired.add(generation);
            }
            generation = incoming;
            // Capture restarts can reuse SPS/PPS while restarting timestamps at zero.
            decoder.reset(); configured = false; state.renderedAt = null;
            mediaStartedAt = metricsAt = performance.now(); frames = 0; recoveryRequested = false; lastKeyframeAt = -Infinity;
            const canvas = canvasRef.current;
            canvas?.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);
            setFps(0); setStatus('connecting');
          }
          configured = true;
        } else if (!configured || typeof message.keyframe !== 'boolean' || !Number.isSafeInteger(message.timestamp) || Number(message.timestamp) < 0) {
          requestKeyframe(); return;
        }
        decoder.handle(message);
      };
      peer.onclose = event => {
        if ([1008, 4003, 4401, 4403, 4404].includes(event.code)) { state.terminal = true; finish('disconnected', false); }
        else finish('disconnected');
      };
      peer.onerror = () => finish('failed');
      heartbeat = setInterval(() => {
        if (!current()) return;
        const now = performance.now();
        if (now - Math.max(openedAt, control.lastPongAt) >= HEARTBEAT_TIMEOUT_MS) { finish('disconnected'); return; }
        send(control.ping(now));
        // Packets and pongs do not prove that the decoder is rendering fresh video.
        const age = now - (state.renderedAt ?? mediaStartedAt);
        if (age >= FRAME_TIMEOUT_MS) { finish('disconnected'); return; }
        if (age >= FRAME_STALL_MS) {
          setStatus('disconnected'); setFps(0);
          if (!recoveryRequested) { recoveryRequested = true; requestKeyframe(); }
          return;
        }
        setFps(Math.round(frames * 1000 / Math.max(1, now - metricsAt))); frames = 0; metricsAt = now;
      }, HEARTBEAT_INTERVAL_MS);
    };
    const unauthorized = () => { state.terminal = true; clear(); setStatus('disconnected'); setFps(0); };
    const hidden = () => { if (document.visibilityState !== 'visible') { clear(); setStatus('disconnected'); setFps(0); } };
    window.addEventListener('rdf:unauthorized', unauthorized);
    document.addEventListener('visibilitychange', hidden);
    connect();
    return () => { disposed = true; clear(); window.removeEventListener('rdf:unauthorized', unauthorized); document.removeEventListener('visibilitychange', hidden); };
  }, [id, enabled, scope, authorizedEpoch]);
  const isHealthy = () => enabled && subscription.current.key === key && !subscription.current.terminal
    && document.visibilityState === 'visible' && subscription.current.renderedAt !== null
    && performance.now() - subscription.current.renderedAt < FRAME_STALL_MS;
  return { canvasRef, status, fps, isHealthy };
}
