import { useEffect, useRef, useState, type PointerEvent, type RefObject } from 'react';
import { t } from './i18n';
import { followIosLiveEdge, openIosMedia } from './ios-live-media';
import { beginIosTouch, type LiveTouch } from './ios-live-touch';
import { openIosFrames } from './ios-live-frames';
import type { IosRotationHint } from './ios-live-frames';

type Gesture = { x: number; y: number } | { action: 'home' } | { direction: 'up' | 'down' | 'left' | 'right'; startX?: number; startY?: number; endX?: number; endY?: number; durationMs?: number; landscape?: boolean };
type Props = { onFpsChange: (value: number | null) => void; snapshots: boolean; onFrame: () => void; onFailure: (failed: boolean) => void; sessionId: string; active: boolean; live: boolean; muted: boolean; onSize: (width: number, height: number) => void; connected: boolean; connecting: boolean; onGesture: (g: Gesture) => void; onLiveTouch?: () => (e: LiveTouch) => Promise<boolean>; rotationHint: IosRotationHint };

function isScreen(target: EventTarget | null): target is HTMLVideoElement | HTMLImageElement | HTMLCanvasElement {
  return target instanceof HTMLVideoElement || target instanceof HTMLImageElement || target instanceof HTMLCanvasElement;
}

function isLandscape(screen: HTMLVideoElement | HTMLImageElement | HTMLCanvasElement) {
  if (screen instanceof HTMLVideoElement) return screen.videoWidth > screen.videoHeight;
  if (screen instanceof HTMLImageElement) return screen.naturalWidth > screen.naturalHeight;
  return screen.width > screen.height;
}

function VideoFrameRate({ movie, paints, onChange }: { movie: RefObject<HTMLVideoElement | null>; paints?: RefObject<number>; onChange: Props['onFpsChange'] }) {
  useEffect(() => {
    const player = movie.current;
    if (!player) return;
    let callbacks = 0, handle: number | undefined;
    if (!paints && typeof player.requestVideoFrameCallback === 'function') {
      const count = () => { callbacks++; handle = player.requestVideoFrameCallback(count); };
      handle = player.requestVideoFrameCallback(count);
    } else if (!paints && typeof player.getVideoPlaybackQuality !== 'function') return;
    const displayedFrames = () => {
      if (paints) return paints.current;
      if (handle !== undefined) return callbacks;
      const { totalVideoFrames, droppedVideoFrames } = player.getVideoPlaybackQuality();
      return totalVideoFrames - droppedVideoFrames;
    };
    let previousFrames = displayedFrames(), previousTime = performance.now();
    const timer = window.setInterval(() => {
      const frames = displayedFrames(), now = performance.now();
      onChange((paints || player.readyState >= player.HAVE_CURRENT_DATA) && frames >= previousFrames
        ? Math.round((frames - previousFrames) * 1000 / (now - previousTime)) : null);
      previousFrames = frames;
      previousTime = now;
    }, 1000);
    return () => {
      window.clearInterval(timer);
      onChange(null);
      if (handle !== undefined) player.cancelVideoFrameCallback(handle);
    };
  }, [movie, paints, onChange]);
  return null;
}

export function IosSimulatorScreen(props: Props) {
  return <div className="ios-simulator-screen device-screen">{props.active && <Screen key={props.sessionId + String(props.live)} {...props}/>}</div>;
}
function Screen({ sessionId, live, muted, onFpsChange, onSize, connected, connecting, onGesture, onLiveTouch, onFrame, onFailure, snapshots, rotationHint }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const pointer = useRef<{ id: number; x: number; y: number; started: number;
    screen: HTMLVideoElement | HTMLImageElement | HTMLCanvasElement;
    origin: { x: number; y: number }; latest: { x: number; y: number }; acquiring: boolean } | null>(null);
  const contact = useRef<{ send: ReturnType<typeof beginIosTouch>; x: number; y: number } | null>(null);
  function liftContact() {
    const finger = contact.current;
    contact.current = null;
    finger?.send('up', finger.x, finger.y);
  }
  useEffect(() => {
    const release = () => { pointer.current = null; liftContact(); };
    window.addEventListener('blur', release);
    return () => { window.removeEventListener('blur', release); release(); };
  }, []);
  useEffect(() => {
    if (!connected && (!connecting || !pointer.current?.acquiring)) { pointer.current = null; liftContact(); }
  }, [connected, connecting]);
  useEffect(() => {
    const held = pointer.current;
    if (!connected || !held?.acquiring) return;
    held.acquiring = false;
    if (onLiveTouch) {
      const { x, y } = held.origin;
      const send = beginIosTouch(x, y, onLiveTouch(), isLandscape(held.screen));
      contact.current = { ...held.latest, send };
      if (held.latest.x !== x || held.latest.y !== y) send('move', held.latest.x, held.latest.y);
    }
  }, [connected, onLiveTouch]);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const [generation, setGeneration] = useState(0);
  const gesture = useRef(onGesture); gesture.current = onGesture;
  const [previewUrl, setPreviewUrl] = useState('');
  const [previewReady, setPreviewReady] = useState(false);
  const previewTimer = useRef<number | undefined>(undefined);
  const enabled = connected && ((ready && !failed) || previewReady);
  const movie = useRef<HTMLVideoElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const paints = useRef(0);
  const [canvasVisible, setCanvasVisible] = useState(false);
  const interactiveVideo = muted;
  const base = '/api/sessions/' + encodeURIComponent(sessionId);
  useEffect(() => {
    if (!live || !snapshots || ready) return;
    previewTimer.current = window.setTimeout(refreshPreview, 4000);
    return () => {
      window.clearTimeout(previewTimer.current);
      setPreviewReady(false);
      setPreviewUrl('');
    };
  }, [live, snapshots, ready, base]);
  useEffect(() => {
    if (!live || !failed) return;
    const retry = () => { setFailed(false); onFailure(false); setReady(false); setGeneration(n => n + 1); };
    const timer = window.setTimeout(retry, 10_000);
    window.addEventListener('online', retry);
    return () => { window.clearTimeout(timer); window.removeEventListener('online', retry); };
  }, [live, failed, onFailure]);
  function refreshPreview() {
    setPreviewUrl(base + '/screenshot?frame=' + Date.now());
  }
  function previewResult(ok: boolean) {
    setPreviewReady(ok);
    if (ok) onFrame();
    window.clearTimeout(previewTimer.current);
    previewTimer.current = window.setTimeout(refreshPreview, ok ? 2000 : 5000);
  }
  useEffect(() => {
    const player = movie.current;
    if (!player || !live || failed) return;
    let retries = 0;
    let nativeActive = false;
    let coldRetry = true;
    let disposed = false;
    let useFragments = true;
    let stopStream: (() => void) | undefined;
    let pending: number | undefined;
    let exhausted = false;
    let frameSeen = false;
    let firstFrameAt = 0;
    let lastProgress = performance.now();
    let lastTime = -1;
    function open() {
      pending = undefined;
      frameSeen = false;
      lastTime = -1;
      lastProgress = performance.now();
      stopStream?.();
      nativeActive = false;
      const url = base + '/ios/media';
      let nativePainted = false;
      function openMp4() {
        if (disposed || pending !== undefined) return;
        nativeActive = false;
        setCanvasVisible(false);
        frameSeen = false;
        lastProgress = performance.now();
        stopStream = useFragments ? openIosMedia(player!, url, reconnect) : undefined;
        if (!stopStream) player!.src = url;
      }
      stopStream = interactiveVideo && canvas.current ? openIosFrames(canvas.current, url, () => {
        if (canvas.current) reportSize(canvas.current.width, canvas.current.height);
        paints.current++;
        if (!nativePainted) { nativePainted = true; setCanvasVisible(true); }
        markFrame();
      }, (retryable) => {
        // A dropped relay is not evidence that the video codec is unsupported.
        if (nativePainted) reconnect();
        else if (retryable && coldRetry) {
          // A slow simulator can miss the first IDR during boot. Allow one
          // clean native attempt before falling back to buffered playback.
          coldRetry = false;
          pending = window.setTimeout(open, 200);
        } else openMp4();
      }, rotationHint) : undefined;
      nativeActive = Boolean(stopStream);
      if (!nativeActive) openMp4();
    }
    function reconnect(decoderFailed = false) {
      if (decoderFailed) useFragments = false;
      if (disposed || pending !== undefined || exhausted) return;
      if (stopStream) {
        // Reopening the transport can recover a lost capture without changing decoders.
        stopStream();
        stopStream = undefined;
      }
      pointer.current = null;
      liftContact();
      setReady(false);
      if (retries >= 3) {
        exhausted = true;
        setFailed(true);
        onFailure(true);
        return;
      }
      pending = window.setTimeout(open, [200, 600, 1500][retries++]);
    }
    let lastWidth = 0, lastHeight = 0;
    function reportSize(width: number, height: number) {
      if (width === lastWidth && height === lastHeight) return;
      lastWidth = width; lastHeight = height;
      onSize(width, height);
    }
    function progress() {
      if (disposed || nativeActive || pending !== undefined || exhausted || player!.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || !player!.videoWidth) return;
      if (player!.currentTime === lastTime) return;
      lastTime = player!.currentTime;
      if (!canvas.current || canvas.current.hidden) reportSize(player!.videoWidth, player!.videoHeight);
      markFrame();
    }
    function markFrame() {
      lastProgress = performance.now();
      if (!frameSeen) {
        firstFrameAt = lastProgress;
        frameSeen = true;
        setReady(true);
        onFailure(false);
        onFrame();
      } else if (lastProgress - firstFrameAt > 2000) {
        retries = 0;
      }
    }
    player.addEventListener('loadeddata', progress);
    player.addEventListener('timeupdate', progress);
    const decoderError = () => reconnect(true);
    const streamEnded = () => reconnect();
    player.addEventListener('error', decoderError);
    player.addEventListener('ended', streamEnded);
    const watchdog = window.setInterval(() => {
      progress();
      // A progressive MP4 can collect several seconds of playable input behind the live edge.
      // Keep a fragment in reserve so a gesture is visible promptly on an interactive stream.
      if (!stopStream && frameSeen && pending === undefined) followIosLiveEdge(player, player.buffered);
      const stallMs = frameSeen ? (nativeActive ? 2800 : 8000) : 15_000;
      if (performance.now() - lastProgress > stallMs) reconnect();
    }, 1000);
    open();
    return () => {
      disposed = true;
      window.clearTimeout(pending);
      window.clearInterval(watchdog);
      player.removeEventListener('loadeddata', progress);
      player.removeEventListener('timeupdate', progress);
      player.removeEventListener('error', decoderError);
      player.removeEventListener('ended', streamEnded);
      stopStream?.();
      player.pause();
      player.removeAttribute('src');
      player.load();
    };
  }, [base, live, failed, generation, onFrame, onFailure, interactiveVideo, rotationHint, onSize]);
  useEffect(() => {
    const el = box.current;
    if (!enabled || !el) return;
    let next = 0;
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey || !(event.deltaX || event.deltaY) || !isScreen(event.target)) return;
      event.preventDefault();
      if (performance.now() < next) return;
      next = performance.now() + 350;
      const horizontal = Math.abs(event.deltaX) > Math.abs(event.deltaY);
      gesture.current({ direction: horizontal ? (event.deltaX > 0 ? 'left' : 'right') : (event.deltaY > 0 ? 'up' : 'down'),
        ...(isLandscape(event.target) && { landscape: true }) });
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => el.removeEventListener('wheel', wheel);
  }, [enabled]);
  function release(e: PointerEvent<HTMLDivElement>) {
    const start = pointer.current;
    if (!start) return;
    const end = position(e);
    if (contact.current) {
      updateContact(e);
      liftContact();
      pointer.current = null;
      if (start.origin.y >= .99 && start.origin.x >= .32 && start.origin.x <= .68 &&
          end && start.origin.y - end.y >= .18 && Math.abs(start.origin.x - end.x) < .12 &&
          performance.now() - start.started <= 400) onGesture({ action: 'home' });
      return;
    }
    pointer.current = null;
    const screen = start.screen;
    if (start.acquiring || !enabled || start.id !== e.pointerId) return;
    const dx = e.clientX - start.x, dy = e.clientY - start.y;
    const rect = screen.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    if (Math.max(Math.abs(dx), Math.abs(dy)) > 12) {
      const unit = (value: number) => Math.min(1, Math.max(0, value));
      onGesture({
        direction: Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 'right' : 'left') : (dy > 0 ? 'down' : 'up'),
        startX: unit((start.x - rect.left) / rect.width), startY: unit((start.y - rect.top) / rect.height),
        endX: unit((e.clientX - rect.left) / rect.width), endY: unit((e.clientY - rect.top) / rect.height),
        durationMs: Math.max(50, Math.min(1500, Math.round(performance.now() - start.started))),
        ...(isLandscape(screen) && { landscape: true }),
      });
      return;
    }
    const [w,h] = screen instanceof HTMLVideoElement ? [screen.videoWidth,screen.videoHeight]
      : screen instanceof HTMLCanvasElement ? [screen.width, screen.height] : [screen.naturalWidth,screen.naturalHeight];
    if (w && h && e.clientX >= rect.left && e.clientX < rect.right && e.clientY >= rect.top && e.clientY < rect.bottom)
      onGesture({ x: (e.clientX - rect.left) * w / rect.width, y: (e.clientY - rect.top) * h / rect.height });
  }
  function position(e: PointerEvent<HTMLDivElement>) {
    const screen = pointer.current?.screen ?? e.target;
    if (!isScreen(screen)) return;
    const rect = screen.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const clamp = (n: number) => Math.min(1, Math.max(0, n));
    return { x: clamp((e.clientX - rect.left) / rect.width), y: clamp((e.clientY - rect.top) / rect.height) };
  }
  function updateContact(e: PointerEvent<HTMLDivElement>) {
    const finger = contact.current, p = position(e);
    if (p && pointer.current) pointer.current.latest = p;
    if (!finger || !p || (p.x === finger.x && p.y === finger.y)) return;
    finger.x = p.x; finger.y = p.y;
    finger.send('move', p.x, p.y);
  }
  function cancel(e: PointerEvent<HTMLDivElement>) {
    if (pointer.current?.id !== e.pointerId) return;
    pointer.current = null;
    liftContact();
  }
  return <div ref={box} data-ios-input={connected ? onLiveTouch ? 'live' : 'gesture' : connecting ? 'connecting' : 'view'} onPointerDown={e => {
    if ((!enabled && !(connecting && (ready || previewReady))) || pointer.current ||
        e.button !== 0 || !e.isPrimary || !isScreen(e.target)) return;
    const p = position(e);
    if (!p) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const held = { id: e.pointerId, x: e.clientX, y: e.clientY, started: performance.now(),
      screen: e.target, origin: p, latest: p, acquiring: !connected };
    pointer.current = held;
    if (connected && onLiveTouch) {
      contact.current = { ...p, send: beginIosTouch(p.x, p.y, onLiveTouch(), isLandscape(e.target)) };
    }
  }} onPointerMove={e => { if (pointer.current?.id === e.pointerId) updateContact(e); }}
    onLostPointerCapture={cancel} onPointerCancel={cancel} onPointerUp={e => { if (pointer.current?.id === e.pointerId) release(e); }}>
    {failed ? <div className={previewReady ? "ios-video-status" : undefined} role="alert"><p>{t('browser.stream.failed')}</p><button className="button outline" onClick={() => { setFailed(false); onFailure(false); setReady(false); setGeneration(n => n + 1); }}>{t('ui.5189135a6110')}</button></div>
      : live ? <><video ref={movie} key={generation} hidden={canvasVisible} preload="auto" autoPlay playsInline muted={muted} disablePictureInPicture
        aria-label={t('browser.stream.live')} data-interactive={enabled || undefined}/>
        <canvas ref={canvas} hidden={!canvasVisible} role="img" aria-label={t('browser.stream.live')} data-interactive={enabled || undefined}/></>
      : <img src={base + '/screenshot'} alt={t('devices.kind.iosSimulator')} draggable={false}
        data-interactive={enabled || undefined} onLoad={event => { onSize(event.currentTarget.naturalWidth, event.currentTarget.naturalHeight); setReady(true); onFrame(); }} onError={() => setFailed(true)}/>}
    {live && !ready && previewUrl && <img src={previewUrl} alt={t('mcp.screenshot.title')} draggable={false}
      data-interactive={connected && previewReady || undefined} onLoad={event => { onSize(event.currentTarget.naturalWidth, event.currentTarget.naturalHeight); previewResult(true); }} onError={() => previewResult(false)}/>}
    {live && !ready && !failed && <span className="ios-video-status" role="status">{previewReady && t('mcp.screenshot.title') + ' · '}{t('browser.stream.connecting')}</span>}
    {live && ready && !failed && <VideoFrameRate key={generation} movie={movie} paints={canvasVisible ? paints : undefined} onChange={onFpsChange}/>}
  </div>;
}
