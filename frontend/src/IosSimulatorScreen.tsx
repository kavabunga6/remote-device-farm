import { useEffect, useRef, useState, type PointerEvent, type RefObject } from 'react';
import { t } from './i18n';
import { StreamFps } from './StreamFps';

type Gesture = { x: number; y: number } | { direction: 'up' | 'down' | 'left' | 'right' };
type Props = { sessionId: string; active: boolean; live: boolean; muted: boolean; showFps: boolean; connected: boolean; onGesture: (g: Gesture) => void };

function VideoFrameRate({ movie }: { movie: RefObject<HTMLVideoElement | null> }) {
  const [fps, setFps] = useState<number | null>(null);
  useEffect(() => {
    const player = movie.current;
    if (!player || typeof player.getVideoPlaybackQuality !== 'function') return;
    const displayedFrames = () => {
      const { totalVideoFrames, droppedVideoFrames } = player.getVideoPlaybackQuality();
      return totalVideoFrames - droppedVideoFrames;
    };
    let previousFrames = displayedFrames(), previousTime = performance.now();
    const timer = window.setInterval(() => {
      const frames = displayedFrames(), now = performance.now();
      setFps(player.readyState >= player.HAVE_CURRENT_DATA && frames >= previousFrames
        ? Math.round((frames - previousFrames) * 1000 / (now - previousTime)) : null);
      previousFrames = frames;
      previousTime = now;
    }, 1000);
    return () => window.clearInterval(timer);
  }, [movie]);
  return <StreamFps value={fps}/>;
}

export function IosSimulatorScreen(props: Props) {
  return <div className="ios-simulator-screen">{props.active && <Screen key={props.sessionId + String(props.live)} {...props}/>}</div>;
}
function Screen({ sessionId, live, muted, showFps, connected, onGesture }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const pointer = useRef<{ id: number; x: number; y: number } | null>(null);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const [generation, setGeneration] = useState(0);
  const gesture = useRef(onGesture); gesture.current = onGesture;
  const enabled = connected && ready && !failed;
  const movie = useRef<HTMLVideoElement>(null);
  const base = '/api/sessions/' + encodeURIComponent(sessionId);
  useEffect(() => {
    const player = movie.current;
    if (!player || !live || failed) return;
    player.src = base + '/ios/media';
    return () => { player.pause(); player.removeAttribute('src'); player.load(); };
  }, [base, live, failed, generation]);
  useEffect(() => {
    if (!live || ready || failed) return;
    const timeout = window.setTimeout(() => setFailed(true), 30_000);
    return () => window.clearTimeout(timeout);
  }, [live, ready, failed, generation]);
  useEffect(() => {
    const el = box.current;
    if (!enabled || !el) return;
    let next = 0;
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey || !event.deltaY || !(event.target instanceof HTMLVideoElement || event.target instanceof HTMLImageElement)) return;
      event.preventDefault();
      if (performance.now() < next) return;
      next = performance.now() + 350;
      gesture.current({ direction: event.deltaY > 0 ? 'up' : 'down' });
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => el.removeEventListener('wheel', wheel);
  }, [enabled]);
  function release(e: PointerEvent<HTMLDivElement>) {
    const start = pointer.current; pointer.current = null;
    const screen = e.target;
    if (!enabled || start?.id !== e.pointerId || !(screen instanceof HTMLVideoElement || screen instanceof HTMLImageElement)) return;
    const dx = e.clientX - start.x, dy = e.clientY - start.y;
    if (Math.max(Math.abs(dx), Math.abs(dy)) > 12) {
      onGesture({ direction: Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 'right' : 'left') : (dy > 0 ? 'down' : 'up') }); return;
    }
    const rect = screen.getBoundingClientRect();
    const [w,h] = screen instanceof HTMLVideoElement ? [screen.videoWidth,screen.videoHeight] : [screen.naturalWidth,screen.naturalHeight];
    if (w && h && e.clientX >= rect.left && e.clientX < rect.right && e.clientY >= rect.top && e.clientY < rect.bottom)
      onGesture({ x: (e.clientX - rect.left) * w / rect.width, y: (e.clientY - rect.top) * h / rect.height });
  }
  return <div ref={box} onPointerDown={e => {
    if (!enabled || e.button !== 0 || !e.isPrimary || !(e.target instanceof HTMLVideoElement || e.target instanceof HTMLImageElement)) return;
    e.target.setPointerCapture(e.pointerId); pointer.current = { id: e.pointerId, x: e.clientX, y: e.clientY };
  }} onLostPointerCapture={() => { pointer.current = null; }} onPointerCancel={() => { pointer.current = null; }} onPointerUp={release}>
    {failed ? <button className="button outline" onClick={() => { setFailed(false); setReady(false); setGeneration(n => n + 1); }}>{t('ui.5189135a6110')}</button>
      : live ? <video ref={movie} key={generation} autoPlay playsInline muted={muted} disablePictureInPicture
        aria-label={t('browser.stream.live')} data-interactive={enabled || undefined} onPlaying={() => setReady(true)}
        onWaiting={() => setReady(false)} onError={() => setFailed(true)} onEnded={() => setFailed(true)}/>
      : <img src={base + '/screenshot'} alt={t('devices.kind.iosSimulator')} draggable={false}
        data-interactive={enabled || undefined} onLoad={() => setReady(true)} onError={() => setFailed(true)}/>}
    {live && !ready && !failed && <span className="ios-video-status" role="status">{t('browser.stream.connecting')}</span>}
    {showFps && live && !failed && <VideoFrameRate key={generation} movie={movie}/>}
  </div>;
}
