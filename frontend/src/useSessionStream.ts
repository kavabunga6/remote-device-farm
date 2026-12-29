import { SessionDisplay, type StreamStatus, type StreamTransport } from './session-display';
import { SessionSource } from './session-source';
import { useSessionAudio } from './useSessionAudio';
import { SessionVideo } from './session-video';
import { type StreamMessage } from './session-media';
import { localizeText, t } from './i18n';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { sessionSocketUrl } from './api';
import { HEARTBEAT_INTERVAL_MS, INPUT_BUFFER_LIMIT, reconnectDelay, StreamControl } from './stream-control';
import { chooseTransport, initialTransport, type TransportOption } from './session-transport';
import { createSessionRtc } from './session-rtc';

export type { StreamStatus, StreamTransport } from './session-display';
export type { SessionAudioState } from './useSessionAudio';
export type { ConnectionMode } from './session-transport';
export type StreamMetrics = { rttMs: number | null; fps: number | null; iceRttMs: number | null; packetsLost: number | null };

const MAX_STARTUP_RETRIES = 3;
const EMPTY_METRICS: StreamMetrics = { rttMs: null, fps: null, iceRttMs: null, packetsLost: null };

export function useSessionStream(id: string, audioEnabled: boolean, { preparing = false }: { preparing?: boolean } = {}) {
  const [selection, setSelection] = useState(() => initialTransport(id));
  const choice = selection.sessionId === id && !preparing ? selection : initialTransport(id);
  const { mode } = choice;
  const scrcpyRequest = useRef<string | null>(null);
  const changeMode = (next: TransportOption) => {
    const selected = chooseTransport(choice, next);
    if (selected === choice) return;
    setSelection(selected);
    if (next === 'scrcpy') {
      retryAttemptRef.current = 0;
      scrcpyRequest.current = id;
      setRetry(value => value + 1);
    }
  };
  const reconnect = () => {
    retryAttemptRef.current = 0;
    setSelection(initialTransport(id, mode));
    setRetry(value => value + 1);
  };
  const imageRef = useRef<HTMLImageElement>(null);
  const imageResultRef = useRef<((image: HTMLImageElement) => void) | null>(null);
  const latestImage = useRef<string | null>(null);
  // Retain one frame while session metadata temporarily unmounts the screen.
  useLayoutEffect(() => {
    if (latestImage.current && imageRef.current && imageRef.current.src !== latestImage.current) {
      imageRef.current.src = latestImage.current;
    }
  });
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const disconnectRef = useRef<(() => void) | null>(null);
  const rtcRef = useRef<ReturnType<typeof createSessionRtc> | null>(null);
  const sendInputRef = useRef<(payload: Record<string, unknown>) => boolean>(() => false);
  const retryAttemptRef = useRef(0);
  useEffect(() => {
    retryAttemptRef.current = 0;
  }, [id, mode, preparing]);
  const [inputReady, setInputReady] = useState(false);
  const [connectionGeneration, setConnectionGeneration] = useState(0);
  const [metrics, setMetrics] = useState<StreamMetrics>(EMPTY_METRICS);
  const [retry, setRetry] = useState(0);
  const [status, setStatus] = useState<StreamStatus>('connecting');
  const [size, setSize] = useState({ width: 1080, height: 1920 });
  const [format, setFormat] = useState<'image' | 'video'>('image');
  const [transport, setTransport] = useState<StreamTransport>(null);
  const [nativeTouches, setNativeTouches] = useState(false);
  const [touchViewport, setTouchViewport] = useState(false);
  const [streamError, setStreamError] = useState('');
  const [connected, setConnected] = useState(false);
  const audio = useSessionAudio(audioEnabled, connected, rtcRef);

  useEffect(() => {
    const online = () => {
      retryAttemptRef.current = 0;
      setSelection(initialTransport(id));
      setRetry(value => value + 1);
    };
    const offline = () => {
      sendInputRef.current = () => false;
      setSelection(initialTransport(id));
      setInputReady(false); setConnected(false); setStatus('disconnected');
      setStreamError(t('ui.9193089515d9'));
      disconnectRef.current?.();
    };
    window.addEventListener('online', online); window.addEventListener('offline', offline);
    return () => { window.removeEventListener('online', online); window.removeEventListener('offline', offline); };
  }, [id]);
  useEffect(() => {
    setInputReady(false); sendInputRef.current = () => false;
    setMetrics(EMPTY_METRICS);
    audio.resetTransport();
    setSelection(current => initialTransport(id, mode, current.sessionId === id && !preparing ? current.failure : ''));
    // Consume this session-wide action once, never on a retry or on another session.
    const switchSource = scrcpyRequest.current === id;
    scrcpyRequest.current = null;
    if (preparing) { setConnected(false); setStatus('connecting'); setStreamError(''); return; }
    if (!navigator.onLine) { setConnected(false); setStatus('disconnected'); return; }
    let closed = false;
    let disconnected = false;
    let unsupportedVideo = false;
    let reconnectTimer: number | undefined;
    const inactive = () => closed || disconnected;
    const control = new StreamControl();
    let ready = false;
    let nativeInput = false;
    let viewport = false;
    let openedAt = performance.now();
    const query = mode === 'webrtc' ? '?transport=webrtc' : switchSource ? '?source=scrcpy' : '';
    const socket = new WebSocket(sessionSocketUrl(id) + query, SessionVideo.protocol);
    socket.binaryType = 'arraybuffer';
    const setControlReady = (value: boolean) => {
      if (inactive() || ready === value) return;
      ready = value;
      setInputReady(value);
      // ICE can recover on the same connection. A static screen may not
      // produce another frame after the control channel confirms liveness.
      if (display.hasFrame) setStatus(value ? 'live' : 'disconnected');
    };
    const rtc = mode === 'webrtc' ? createSessionRtc({
      signal: message => { if (!inactive() && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message)); },
      canvas: () => canvasRef.current,
      frame: (width, height) => display.rtcFrame(width, height),
      control: setControlReady,
      rtt: rttMs => setMetrics(previous => ({ ...previous, rttMs })),
      stats: value => setMetrics(previous => ({ ...previous, ...value })),
      audio: audio.rtcNotice,
      audioPacket: audio.rtcPacket,
      error: fail,
    }, audioEnabled) : null;
    rtcRef.current = rtc;
    const source = new SessionSource(rtc, options => {
      setSelection(current => {
        if (current.sessionId !== id || current.mode !== mode) return current;
        if (current.reason === options.reason && current.native === options.native &&
            current.canSelectScrcpy === options.canSelectScrcpy) return current;
        return { ...current, ...options };
      });
    }, finishConnection);
    const display = new SessionDisplay({
      canvasRef, imageRef, latestImage, mode,
      nvenc: () => !rtc && source.nvenc,
      status: setStatus, format: setFormat, transport: setTransport,
      size: (width, height) => setSize(previous =>
        previous.width === width && previous.height === height ? previous : { width, height }),
      fps: fps => setMetrics(previous => previous.fps === fps ? previous : { ...previous, fps }),
      live: () => { retryAttemptRef.current = 0; },
      fail,
      requestKeyframe: () => {
        if (!inactive() && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'request-keyframe' }));
      },
    });
    const decoder = audio.attach(inactive, Boolean(rtc));
    imageResultRef.current = image => display.imageResult(image);
    const sendPing = () => {
      if (inactive() || socket.readyState === WebSocket.CLOSED || socket.readyState === WebSocket.CLOSING) return;
      const now = performance.now();
      if (control.heartbeatExpired(now, openedAt)) {
        setStreamError(t('ui.289be8a7bcd2'));
        finishConnection(); return;
      }
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(control.ping(now)));
    };
    const heartbeatTimer = window.setInterval(sendPing, HEARTBEAT_INTERVAL_MS);
    sendInputRef.current = payload => {
      if (inactive() || !navigator.onLine || !ready) return false;
      if (!display.hasFrame && (payload.kind === 'tap' || payload.kind === 'swipe' ||
        (payload.kind === 'touch' && payload.action !== 'up'))) return false;
      if (rtc) return rtc.send(payload);
      if (socket.readyState !== WebSocket.OPEN) return false;
      if (socket.bufferedAmount > INPUT_BUFFER_LIMIT) {
        if (!(payload.kind === 'touch' && payload.action === 'move')) finishConnection();
        return false;
      }
      const message = control.input(payload, performance.now());
      if (!message) return false;
      try { socket.send(JSON.stringify(message)); display.video.input(); return true; } catch { return false; }
    };
    disconnectRef.current = finishConnection;
    setStreamError('');
    setConnected(false);
    setTransport(null);
    setNativeTouches(false);
    setTouchViewport(false);
    socket.onopen = () => {
      if (inactive()) return;
      setConnected(true);
      openedAt = performance.now();
      sendPing();
    };

    function fail(message: string, unsupported = false) {
      if (inactive()) return;
      unsupportedVideo = unsupported;
      setStreamError(message);
      finishConnection(message);
    }

    socket.onmessage = event => {
      if (inactive() || socket.readyState !== WebSocket.OPEN) return;
      if (typeof event.data !== 'string') {
        const frame = SessionVideo.readFrame(event.data, id);
        if (frame && !rtc) display.video.handle(frame.message, frame.bytes);
        return;
      }
      let message: StreamMessage;
      try { message = JSON.parse(event.data) as StreamMessage; } catch { return; }

      if (!message || typeof message.type !== 'string') return;
      if (message.type === 'ready') {
        if (control.ready(message, performance.now())) {
          setConnectionGeneration(value => value + 1);
          if (!rtc) setControlReady(true);
          sendPing();
        }
        source.handle(message);
        return;
      }
      if (message.type === 'rtc-capabilities') {
        source.handle(message);
        return;
      }
      if (message.type === 'pong') {
        if (control.pong(message, performance.now()) && !rtc) setMetrics(previous => ({ ...previous, rttMs: control.rttMs }));
        return;
      }
      if (message.type === 'rtc-answer' && message.description) { void rtc?.answer(message.description); return; }
      if (message.type === 'rtc-error') {
        if (rtc) finishConnection(message.message || t('ui.2fb778811f4c'));
        return;
      }
      if (message.type === 'input-error') {
        fail(message.message || t('ui.a156ef936b6d'));
        return;
      }
      // Transport capability can change without a new codec configuration (including identical SPS/PPS).
      if (message.type === 'frame' || message.type === 'video-config') {
        if (nativeInput !== (message.nativeTouches === true)) {
          nativeInput = message.nativeTouches === true;
          setNativeTouches(nativeInput);
        }
        if (viewport !== (message.touchViewport === true)) {
          viewport = message.touchViewport === true;
          setTouchViewport(viewport);
        }
        source.handle(message);
      }
      if (message.type === 'frame' || message.type === 'video-config' || message.type === 'video-frame') {
        if (!rtc) display.video.handle(message);
        return;
      }
      if (message.type === 'error') {
        if (!display.hasFrame) fail(t('ui.5bd5372ebf55'));
        else setStreamError(t('ui.f0a6f67a351c'));
        return;
      }
      if (message.type === 'audio-unavailable') audio.unavailable();
      else decoder.handle(message);
    };

    function release() {
      if (disconnected) return;
      disconnected = true;
      sendInputRef.current = () => false;
      disconnectRef.current = null;
      imageResultRef.current = null;
      socket.onopen = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      window.clearInterval(heartbeatTimer);
      rtc?.close();
      rtcRef.current = null;
      display.dispose();
      audio.detach(decoder);
      socket.close();
    }

    // Retry independently of the TCP close handshake, which may take tens of seconds.
    function finishConnection(rtcReason?: string | null) {
      if (inactive()) return;
      setControlReady(false);
      release();
      setMetrics(EMPTY_METRICS);
      audio.resetAudioPlayback();
      setConnected(false);
      setStatus(unsupportedVideo ? 'unsupported' : 'disconnected');
      if (rtc && navigator.onLine) {
        // Fall back once. A new WebSocket may advertise exactly the same
        // unreachable route. Only an explicit reconnect clears this failure.
        // A source change (null) is not a network failure. Allow RTC as soon as the new codec is ready.
        const failure = rtcReason === null ? '' : rtcReason || t('ui.2fb778811f4c');
        setSelection(initialTransport(id, 'websocket', failure));
        return;
      }
      if (!rtc) setSelection(current => initialTransport(id, 'websocket', current.failure));
      if (!unsupportedVideo && navigator.onLine && reconnectTimer === undefined &&
        retryAttemptRef.current < MAX_STARTUP_RETRIES) {
        reconnectTimer = window.setTimeout(() => {
          if (!closed) setRetry(value => value + 1);
        }, reconnectDelay(retryAttemptRef.current++));
      }
    }
    socket.onerror = () => fail(t('ui.5bd5372ebf55'));
    socket.onclose = () => finishConnection();

    return () => {
      closed = true;
      if (reconnectTimer !== undefined) window.clearTimeout(reconnectTimer);
      release();
    };
  }, [id, retry, mode, preparing]);

  return {
    imageRef, canvasRef, status, size, format, transport, nativeTouches, touchViewport,
    streamError: localizeText(streamError), connected, inputReady, connectionGeneration, metrics, mode,
    ...audio.output,
    rtcUnavailable: mode === 'webrtc' ? '' : localizeText(choice.failure || choice.reason),
    nativeVideo: choice.native, canSelectScrcpy: choice.canSelectScrcpy, changeMode,
    reconnect,
    onImageResult: (image: HTMLImageElement) => imageResultRef.current?.(image),
    send: (payload: Record<string, unknown>) => sendInputRef.current(payload),
  };
}
