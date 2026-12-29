import { useEffect, useRef, useState, type RefObject } from 'react';
import { localizeText, t } from './i18n';
import { SessionAudio } from './session-audio';
import { mediaErrorText } from './session-media';
import type { createSessionRtc } from './session-rtc';
import type { ConnectionMode } from './session-transport';

export type SessionAudioState = 'disabled' | 'connecting' | 'waiting' | 'unlock' | 'receiving' | 'silent' | 'unavailable';
const AUDIO_ACTIVITY_MS = 1500;

type AudioPeer = Pick<ReturnType<typeof createSessionRtc>, 'setAudioEnabled' | 'unlockAudio'>;

/** Audio context survives a stream retry. Decoders and their queued samples never do. */
export function useSessionAudio(audioEnabled: boolean, connected: boolean, rtcRef: RefObject<AudioPeer | null>) {
  const audioEnabledRef = useRef(audioEnabled);
  const [audioTransport, setAudioTransport] = useState<ConnectionMode | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const audioRef = useRef<SessionAudio | null>(null);
  const audioClockRef = useRef(0);
  const lastAudioPlaybackRef = useRef(0);
  const lastAudioSignalRef = useRef<number | null>(null);
  const audioActivityTimerRef = useRef<number | undefined>(undefined);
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

  const closeContext = () => {
    audioClockRef.current = 0;
    const context = audioContextRef.current;
    audioContextRef.current = null;
    if (context && context.state !== 'closed') void context.close().catch(() => {});
  };
  useEffect(() => {
    audioEnabledRef.current = audioEnabled;
    rtcRef.current?.setAudioEnabled(audioEnabled);
    if (!audioEnabled) {
      audioRef.current?.pause();
      setAudioNeedsGesture(false);
      setAudioNotice('');
      resetAudioPlayback();
      closeContext();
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
    closeContext();
  }, []);
  const audioState: SessionAudioState = !audioEnabled ? 'disabled' : audioNeedsGesture ? 'unlock' : audioNotice ? 'unavailable' : audioPlayback ?? (connected ? 'waiting' : 'connecting');
  const unlockAudio = () => {
    const decoder = audioRef.current;
    rtcRef.current?.unlockAudio();
    try {
      const context = audioContextRef.current ?? new AudioContext({ latencyHint: 'interactive' });
      audioContextRef.current = context;
      void context.resume().then(() => {
        if (audioContextRef.current !== context || audioRef.current !== decoder) return;
        if (context.state === 'running') { audioClockRef.current = context.currentTime; setAudioNeedsGesture(false); setAudioNotice(''); }
        else { setAudioNeedsGesture(true); setAudioNotice(t('ui.3b0cbc5e4cdc')); }
      }).catch(error => {
        if (audioContextRef.current === context && audioRef.current === decoder) setAudioNotice(t('ui.5b373bfe7eaa', { p0: mediaErrorText(error) }));
      });
    } catch (error) { setAudioNotice(t('ui.5b373bfe7eaa', { p0: mediaErrorText(error) })); }
  };
  unlockAudioRef.current = unlockAudio;

  const attach = (closed: () => boolean, rtc: boolean) => {
    resetAudioPlayback();
    setAudioNeedsGesture(false);
    setAudioNotice('');
    const decoder = new SessionAudio({
      closed, enabled: () => audioEnabledRef.current,
      context: audioContextRef, clock: audioClockRef,
      clearPlayback: resetAudioPlayback, needsGesture: setAudioNeedsGesture, notice: setAudioNotice,
      playback: markAudioPlayback, transport: setAudioTransport,
    }, rtc);
    audioRef.current = decoder;
    return decoder;
  };

  return {
    output: { audioTransport, audioUnavailableCount, audioState, audioNotice: localizeText(audioNotice), unlockAudio },
    attach,
    detach(decoder: SessionAudio) {
      decoder.reset();
      if (audioRef.current !== decoder) return;
      audioRef.current = null;
      clearAudioActivity();
    },
    resetTransport: () => setAudioTransport(null),
    resetAudioPlayback,
    rtcNotice(needsGesture: boolean, notice: string) {
      setAudioNeedsGesture(needsGesture);
      setAudioNotice(notice);
    },
    rtcPacket(hasSignal: boolean | null) {
      setAudioTransport('webrtc');
      markAudioPlayback(hasSignal);
    },
    unavailable() {
      audioRef.current?.reset();
      setAudioNotice(t('ui.85049ec8e7fd'));
      setAudioNeedsGesture(false);
      resetAudioPlayback();
      setAudioUnavailableCount(value => value + 1);
    },
  };
}
