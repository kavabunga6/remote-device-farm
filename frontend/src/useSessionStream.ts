import { SessionVideo } from './session-video';
import { type StreamMessage } from './session-media';
import { SessionAudio } from './session-audio';
import { localizeText, t } from './i18n';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { sessionSocketUrl } from './api';
import { HEARTBEAT_INTERVAL_MS, INPUT_BUFFER_LIMIT, reconnectDelay, StreamControl } from './stream-control';
import { chooseTransport, initialTransport, rtcUnavailable, type ConnectionMode, type RtcCodec, type TransportOption } from './session-transport';
import { createSessionRtc, type RtcConfiguration } from './session-rtc';

export type StreamStatus = 'connecting' | 'live' | 'disconnected' | 'unsupported';
export type StreamTransport = 'scrcpy' | 'native' | 'nvenc' | 'mjpeg' | 'images' | 'webrtc' | null;
export type { ConnectionMode } from './session-transport';
export type StreamMetrics = { rttMs: number | null; fps: number | null; iceRttMs: number | null; packetsLost: number | null };
export type SessionAudioState = 'disabled' | 'connecting' | 'waiting' | 'unlock' | 'receiving' | 'silent' | 'unavailable';
const AUDIO_ACTIVITY_MS = 1500;
const FIRST_FRAME_TIMEOUT_MS = 25_000;
const MAX_STARTUP_RETRIES = 3;
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : t('ui.b9f61453dd3f');
}

export function useSessionStream(id: string, audioEnabled: boolean, { preparing = false }: { preparing?: boolean } = {}) {
  const [selection, setSelection] = useState(initialTransport(id));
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
  const socketRef = useRef<WebSocket | null>(null);
  const audioEnabledRef = useRef(audioEnabled);
  const rtcRef = useRef<ReturnType<typeof createSessionRtc> | null>(null);
  const sendInputRef = useRef<(payload: Record<string, unknown>) => boolean>(() => false);
  const retryAttemptRef = useRef(0);
  useEffect(() => {
    retryAttemptRef.current = 0;
  }, [id, mode, preparing]);
  const [inputReady, setInputReady] = useState(false);
  const [connectionGeneration, setConnectionGeneration] = useState(0);
  const [metrics, setMetrics] = useState<StreamMetrics>({ rttMs: null, fps: null, iceRttMs: null, packetsLost: null });
  const [audioTransport, setAudioTransport] = useState<ConnectionMode | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const audioRef = useRef<SessionAudio | null>(null);
  const audioClockRef = useRef(0);
  const lastAudioPlaybackRef = useRef(0);
  const lastAudioSignalRef = useRef<number | null>(null);
  const audioActivityTimerRef = useRef<number | undefined>(undefined);
  const [retry, setRetry] = useState(0);
  const [status, setStatus] = useState<StreamStatus>('connecting');
  const [size, setSize] = useState({ width: 1080, height: 1920 });
  const [format, setFormat] = useState<'image' | 'video'>('image');
  const [transport, setTransport] = useState<StreamTransport>(null);
  const [nativeTouches, setNativeTouches] = useState(false);
  const [touchViewport, setTouchViewport] = useState(false);
  const [streamError, setStreamError] = useState('');
  const [connected, setConnected] = useState(false);
  const [audioUnavailableCount, setAudioUnavailableCount] = useState(0);
  const [audioNeedsGesture, setAudioNeedsGesture] = useState(false);
  const [audioNotice, setAudioNotice] = useState('');
  const [audioPlayback, setAudioPlayback] = useState<'receiving' | 'silent' | null>(null);
  const markAudioPlayback = (hasSignal: boolean | null) => {
    const now = Date.now();
    lastAudioPlaybackRef.current = now;
    if (hasSignal !== false) lastAudioSignalRef.current = now;
    setAudioPlayback(lastAudioSignalRef.current !== null && now - lastAudioSignalRef.current < AUDIO_ACTIVITY_MS ? 'receiving' : 'silent');
    if (audioActivityTimerRef.current !== undefined) return;
    const check = () => {
      const remaining = AUDIO_ACTIVITY_MS - (Date.now() - lastAudioPlaybackRef.current);
      if (remaining > 0) audioActivityTimerRef.current = window.setTimeout(check, remaining);
      else { audioActivityTimerRef.current = undefined; setAudioPlayback(null); }
    };
    audioActivityTimerRef.current = window.setTimeout(check, AUDIO_ACTIVITY_MS);
  };
  const clearAudioActivity = () => {
    if (audioActivityTimerRef.current !== undefined) window.clearTimeout(audioActivityTimerRef.current);
    audioActivityTimerRef.current = undefined;
    lastAudioPlaybackRef.current = 0;
    lastAudioSignalRef.current = null;
  };
  const resetAudioPlayback = () => { clearAudioActivity(); setAudioPlayback(null); };

  useEffect(() => {
    audioEnabledRef.current = audioEnabled;
    rtcRef.current?.setAudioEnabled(audioEnabled);
    if (!audioEnabled) {
      audioRef.current?.pause();
      setAudioNeedsGesture(false);
      setAudioNotice('');
      resetAudioPlayback();
      audioClockRef.current = 0;
      const context = audioContextRef.current;
      audioContextRef.current = null;
      if (context && context.state !== 'closed') void context.close().catch(() => {});
    }
  }, [audioEnabled]);
  const unlockAudioRef = useRef<() => void>(() => {});
  useEffect(() => {
    if (!audioEnabled) return;
    const unlock = (event: Event) => {
      if (!event.isTrusted) return;
      // The explicit audio button owns its action. Resuming on pointerdown there
      // would turn the same click into a transmission toggle after React updates.
      if (event.target instanceof Element && event.target.closest('[data-audio-control], .audio-notice button')) return;
      if (audioContextRef.current?.state === 'running' && !audioNeedsGesture) return;
      unlockAudioRef.current();
    };
    window.addEventListener('pointerdown', unlock, { capture: true, passive: true });
    window.addEventListener('keydown', unlock, true);
    return () => { window.removeEventListener('pointerdown', unlock, true); window.removeEventListener('keydown', unlock, true); };
  }, [audioEnabled, audioNeedsGesture]);
  useEffect(() => () => {
    clearAudioActivity();
    audioRef.current?.pause();
    const context = audioContextRef.current;
    audioContextRef.current = null;
    if (context && context.state !== 'closed') void context.close().catch(() => {});
  }, []);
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
      rtcRef.current?.close(); socketRef.current?.close();
    };
    window.addEventListener('online', online); window.addEventListener('offline', offline);
    return () => { window.removeEventListener('online', online); window.removeEventListener('offline', offline); };
  }, [id]);
  useEffect(() => {
    setInputReady(false); sendInputRef.current = () => false;
    setMetrics({ rttMs: null, fps: null, iceRttMs: null, packetsLost: null });
    setAudioTransport(null);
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
    let startupTimer: number | undefined;
    const control = new StreamControl();
    let ready = false;
    let hasFrame = false;
    let activeFormat: 'image' | 'video' | null = null;
    let imageWidth: number | undefined, imageHeight: number | undefined;
    let frameCount = 0;
    let previousFrames = 0;
    let previousMetricsAt = performance.now();
    let openedAt = performance.now();
    let rtcConfiguration: RtcConfiguration | null = null;
    let rtcCodec: RtcCodec | null = null;
    let negotiatedCodec: RtcCodec | null = null;
    let nvenc = false;
    let canSelectScrcpy = false;
    const query = mode === 'webrtc' ? '?transport=webrtc' : switchSource ? '?source=scrcpy' : '';
    const socket = new WebSocket(sessionSocketUrl(id) + query, SessionVideo.protocol);
    socket.binaryType = 'arraybuffer';
    const clearStartupTimer = () => {
      if (startupTimer !== undefined) window.clearTimeout(startupTimer);
      startupTimer = undefined;
    };
    const waitForFrame = (format: 'image' | 'video' | null) => {
      activeFormat = format;
      hasFrame = false;
      setStatus('connecting');
      // Repeated codec metadata must not postpone a failed startup forever.
      if (startupTimer !== undefined) return;
      startupTimer = window.setTimeout(() => {
        startupTimer = undefined;
        if (closed || disconnected || hasFrame) return;
        // A hidden tab suspends rAF. Its NVENC pacer will request a keyframe on return.
        if (nvenc && !rtc && document.hidden) return;
        const message = t(mode === 'webrtc' ? 'ui.2770d99cb256' : 'ui.5bd5372ebf55');
        setStreamError(message);
        finishConnection(message);
      }, FIRST_FRAME_TIMEOUT_MS);
    };
    const markFrame = () => {
      frameCount += 1;
      if (hasFrame) return;
      clearStartupTimer();
      hasFrame = true;
      retryAttemptRef.current = 0;
      setStatus('live');
    };
    const setControlReady = (value: boolean) => {
      if (ready === value) return;
      ready = value;
      setInputReady(value);
      // ICE can recover on the same connection. A static screen may not
      // produce another frame after the control channel confirms liveness.
      if (hasFrame) setStatus(value ? 'live' : 'disconnected');
    };
    const rtc = mode === 'webrtc' ? createSessionRtc({
      signal: message => { if (!closed && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message)); },
      canvas: () => canvasRef.current,
      frame: (width, height) => {
        if (closed) return;
        markFrame(); setSize(previous => previous.width === width && previous.height === height ? previous : { width, height });
        setFormat('video'); setTransport('webrtc');
      },
      control: setControlReady,
      rtt: rttMs => setMetrics(previous => ({ ...previous, rttMs })),
      stats: value => setMetrics(previous => ({ ...previous, ...value })),
      audio: (needsGesture, notice) => { setAudioNeedsGesture(needsGesture); setAudioNotice(notice); },
      audioPacket: hasSignal => { setAudioTransport('webrtc'); markAudioPlayback(hasSignal); },
      error: (message, permanent) => {
        if (closed || disconnected) return;
        unsupportedVideo = permanent === true; setStreamError(message); setControlReady(false);
        finishConnection(message);
      },
    }, audioEnabledRef.current) : null;
    rtcRef.current = rtc;
    const updateRtc = () => {
      const reason = rtcUnavailable(rtcConfiguration, rtcCodec);
      const native = rtcCodec === 'vp8' ? 'vp8' : rtcCodec === 'h264' && nvenc ? 'nvenc' : null;
      setSelection(current => {
        if (current.sessionId !== id || current.mode !== mode) return current;
        if (current.reason === reason && current.native === native && current.canSelectScrcpy === canSelectScrcpy) return current;
        return { ...current, reason, native, canSelectScrcpy };
      });
      if (!rtc) return;
      // Capabilities and codec metadata may arrive in either order. Also
      // honor a policy withdrawal after the peer has already connected.
      if (!rtcConfiguration || (rtcConfiguration.available && !rtcCodec)) return;
      if (reason) { finishConnection(reason); return; }
      negotiatedCodec = rtcCodec;
      void rtc.start(rtcConfiguration);
    };
    waitForFrame(null);
    const sendPing = () => {
      if (closed || socket.readyState === WebSocket.CLOSED || socket.readyState === WebSocket.CLOSING) return;
      const now = performance.now();
      if (control.heartbeatExpired(now, openedAt)) {
        setStreamError(t('ui.289be8a7bcd2'));
        finishConnection(); return;
      }
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(control.ping(now)));
    };
    const heartbeatTimer = window.setInterval(sendPing, HEARTBEAT_INTERVAL_MS);
    const metricsTimer = window.setInterval(() => {
      const now = performance.now();
      const fps = Math.round((frameCount - previousFrames) * 1000 / Math.max(1, now - previousMetricsAt));
      previousFrames = frameCount; previousMetricsAt = now;
      if (frameCount) setMetrics(previous => previous.fps === fps ? previous : { ...previous, fps });
    }, 1000);
    sendInputRef.current = payload => {
      if (closed || !navigator.onLine || !ready) return false;
      if (!hasFrame && (payload.kind === 'tap' || payload.kind === 'swipe' ||
        (payload.kind === 'touch' && payload.action !== 'up'))) return false;
      if (rtc) return rtc.send(payload);
      if (socket.readyState !== WebSocket.OPEN) return false;
      if (socket.bufferedAmount > INPUT_BUFFER_LIMIT) {
        if (!(payload.kind === 'touch' && payload.action === 'move')) finishConnection();
        return false;
      }
      const message = control.input(payload, performance.now());
      if (!message) return false;
      try { socket.send(JSON.stringify(message)); video.input(); return true; } catch { return false; }
    };
    socketRef.current = socket;
    setStreamError(''); setConnected(false); setTransport(null); setNativeTouches(false); setTouchViewport(false);
    resetAudioPlayback(); setAudioNeedsGesture(false); setAudioNotice('');
    socket.onopen = () => { setConnected(true); openedAt = performance.now(); sendPing(); };

    const failVideo = (message: string, unsupported = false) => {
      if (closed || socket.readyState === WebSocket.CLOSED) return;
      unsupportedVideo = unsupported;
      releaseDecoders();
      setStreamError(message);
      finishConnection();
    };

    const releaseDecoders = () => {
      video.reset();
      audio.reset();
    };

    // An image packet may precede the DOM node or fail to decode. Only the
    // current node's completed load can authorize coordinate-based input.
    imageResultRef.current = image => {
      if (closed || disconnected || activeFormat !== 'image' || image !== imageRef.current ||
        !image.complete || image.src !== latestImage.current) return;
      if (!image.naturalWidth || !image.naturalHeight) { failVideo(t('ui.5bd5372ebf55')); return; }
      const width = imageWidth || image.naturalWidth, height = imageHeight || image.naturalHeight;
      setSize(previous => previous.width === width && previous.height === height ? previous : { width, height });
      markFrame();
    };
    const video = new SessionVideo({
      closed: () => closed, canvas: () => canvasRef.current, image: () => imageRef.current, latestImage,
      frame: (format, width, height, transport) => {
        if (format === 'image') {
          if (activeFormat !== 'image' || width !== imageWidth || height !== imageHeight) waitForFrame('image');
          imageWidth = width; imageHeight = height;
        } else {
          if (width && height) setSize(previous => previous.width === width && previous.height === height ? previous : { width, height });
          markFrame();
        }
        setFormat(format); if (transport) setTransport(transport);
      },
      connecting: (transport = 'scrcpy') => { setTransport(transport); waitForFrame('video'); }, fail: failVideo,
      requestKeyframe: () => {
        if (closed || disconnected || socket.readyState !== WebSocket.OPEN) return;
        if (nvenc && !rtc && !document.hidden && !hasFrame) waitForFrame('video');
        socket.send(JSON.stringify({ type: 'request-keyframe' }));
      },
    });

    const audio = new SessionAudio({
      closed: () => closed,
      enabled: () => audioEnabledRef.current,
      context: audioContextRef, clock: audioClockRef,
      clearPlayback: resetAudioPlayback, needsGesture: setAudioNeedsGesture, notice: setAudioNotice,
      playback: markAudioPlayback, transport: setAudioTransport,
    }, Boolean(rtc));
    audioRef.current = audio;

    socket.onmessage = event => {
      if (closed || socket.readyState !== WebSocket.OPEN) return;
      if (typeof event.data !== 'string') {
        const frame = SessionVideo.readFrame(event.data, id);
        if (frame && !rtc) video.handle(frame.message, frame.bytes);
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
        if (message.rtc) { rtcConfiguration = message.rtc; updateRtc(); }
        return;
      }
      if (message.type === 'rtc-capabilities') {
        canSelectScrcpy = message.canSelectScrcpy === true;
        rtcConfiguration = { available: message.available === true, iceServers: message.iceServers, reason: message.reason };
        updateRtc(); return;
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
        setStreamError(message.message || t('ui.a156ef936b6d'));
        finishConnection(); return;
      }
      // Transport capability can change without a new codec configuration (including identical SPS/PPS).
      if (message.type === 'frame' || message.type === 'video-config') {
        setNativeTouches(message.nativeTouches === true);
        setTouchViewport(message.touchViewport === true);
      }

      if (message.type === 'video-config') {
        const codec = message.codec === 'vp8' ? 'vp8' : !message.codec || message.codec === 'h264' ? 'h264' : null;
        // A different viewer can switch the shared source. A negotiated
        // peer cannot restart in-place, even if its heartbeat is still live.
        const nextNvenc = codec === 'h264' && message.encoder === 'nvenc';
        if (negotiatedCodec && (negotiatedCodec !== codec || nvenc !== nextNvenc)) { finishConnection(null); return; }
        nvenc = nextNvenc;
        rtcCodec = codec === 'h264' && !message.data ? null : codec;
        updateRtc();
      } else if (message.type === 'frame' && rtcCodec) {
        // Native VP8 seeds a static screen with one PNG while waiting for a keyframe.
        const nativeSeed = rtcCodec === 'vp8' && message.nativeTouches === true && message.mime === 'image/png';
        if (!nativeSeed) {
          rtcCodec = null;
          if (rtc) { finishConnection(null); return; }
          updateRtc();
        }
      }
      if (rtc && (message.type === 'frame' || message.type === 'video-config' || message.type === 'video-frame')) return;

      video.handle(message);

      if (message.type === 'error') {
        if (!hasFrame) {
          setStreamError(t('ui.5bd5372ebf55'));
          finishConnection(); return;
        }
        setStreamError(t('ui.f0a6f67a351c'));
      }
      if (message.type === 'audio-unavailable') {
        audio.reset();
        setAudioNotice(t('ui.85049ec8e7fd'));
        setAudioNeedsGesture(false);
        resetAudioPlayback();
        setAudioUnavailableCount(value => value + 1);
      }

      audio.handle(message);
    };
    // Native WebSocket.close() may wait for a half-open TCP connection for tens of
    // seconds. Abandon it locally and retry independently of its close handshake.
    function finishConnection(rtcReason?: string | null) {
      if (closed || disconnected) return;
      disconnected = true;
      sendInputRef.current = () => false;
      socket.onopen = null; socket.onmessage = null; socket.onerror = null; socket.onclose = null;
      setControlReady(false); rtc?.close();
      setMetrics({ rttMs: null, fps: null, iceRttMs: null, packetsLost: null });
      window.clearInterval(heartbeatTimer); window.clearInterval(metricsTimer);
      clearStartupTimer();
      releaseDecoders(); resetAudioPlayback();
      setConnected(false);
      setStatus(unsupportedVideo ? 'unsupported' : 'disconnected');
      socket.close();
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
    socket.onerror = () => { setStreamError(t('ui.5bd5372ebf55')); finishConnection(); };
    socket.onclose = () => finishConnection();

    return () => {
      closed = true;
      latestImage.current = null;
      imageResultRef.current = null;
      sendInputRef.current = () => false;
      rtc?.close(); rtcRef.current = null;
      window.clearInterval(heartbeatTimer); window.clearInterval(metricsTimer);
      clearStartupTimer();
      socketRef.current = null;
      socket.onopen = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      socket.close();
      if (reconnectTimer !== undefined) window.clearTimeout(reconnectTimer);
      releaseDecoders();
      audioRef.current = null;
      clearAudioActivity();
    };
  }, [id, retry, mode, preparing]);

  const audioState: SessionAudioState = !audioEnabled ? 'disabled' : audioNeedsGesture ? 'unlock' : audioNotice ? 'unavailable' : audioPlayback ?? (connected ? 'waiting' : 'connecting');
  const unlockAudio = () => {
    rtcRef.current?.unlockAudio();
    try {
      const context = audioContextRef.current ?? new AudioContext({ latencyHint: 'interactive' });
      audioContextRef.current = context;
      void context.resume().then(() => {
        if (audioContextRef.current !== context) return;
        if (context.state === 'running') { audioClockRef.current = context.currentTime; setAudioNeedsGesture(false); setAudioNotice(''); }
        else { setAudioNeedsGesture(true); setAudioNotice(t('ui.3b0cbc5e4cdc')); }
      }).catch(error => {
        if (audioContextRef.current === context) setAudioNotice(t('ui.5b373bfe7eaa', { p0: errorText(error) }));
      });
    } catch (error) { setAudioNotice(t('ui.5b373bfe7eaa', { p0: errorText(error) })); }
  };
  unlockAudioRef.current = unlockAudio;
  return {
    imageRef, canvasRef, status, size, format, transport, nativeTouches, touchViewport, streamError: localizeText(streamError), connected, inputReady, connectionGeneration, metrics, audioTransport, mode, audioUnavailableCount, audioNotice, audioState,
    rtcUnavailable: mode === 'webrtc' ? '' : localizeText(choice.failure || choice.reason),
    nativeVideo: choice.native, canSelectScrcpy: choice.canSelectScrcpy, changeMode,
    reconnect,
    onImageResult: (image: HTMLImageElement) => imageResultRef.current?.(image),
    send: (payload: Record<string, unknown>) => sendInputRef.current(payload),
    unlockAudio,

  };
}
