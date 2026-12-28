import type { RtcConfiguration } from './session-rtc';
import { t } from './i18n';

export type ConnectionMode = 'websocket' | 'webrtc';
export type TransportOption = ConnectionMode | 'scrcpy';
export type NativeVideo = 'vp8' | 'nvenc' | null;
export type RtcCodec = 'h264' | 'vp8';

// The agent advertises its node-wide policy on the ordinary session socket.
// A peer also needs a coded video stream. PNG seeds and MJPEG are not RTP.
export function rtcUnavailable(config: RtcConfiguration | null, codec: RtcCodec | null): string {
  if (typeof window.RTCPeerConnection !== 'function' || typeof window.RTCRtpReceiver !== 'function') {
    return t('ui.a29474ebec3f');
  }
  if (config?.available !== true) return config?.reason || t('ui.95f3870528cc');
  if (!codec) return t('agent.webrtc.waitForStream');
  try {
    const codecs = window.RTCRtpReceiver.getCapabilities?.('video')?.codecs;
    if (codecs && !codecs.some(c => c.mimeType.toLowerCase() === 'video/' + codec)) return t('ui.a29474ebec3f');
  } catch { return t('ui.a29474ebec3f'); }
  return '';
}

export function initialTransport(sessionId: string, mode: ConnectionMode = 'websocket', failure = '') {
  return { sessionId, mode, reason: rtcUnavailable(null, null), failure, native: null as NativeVideo, canSelectScrcpy: false };
}

export type TransportChoice = ReturnType<typeof initialTransport>;

export function chooseTransport(current: TransportChoice, next: TransportOption): TransportChoice {
  if (next === 'scrcpy') {
    // Changing the agent source affects every viewer, unlike switching the local transport.
    if (!current.native || current.canSelectScrcpy !== true) return current;
    return initialTransport(current.sessionId, 'websocket', current.failure);
  }
  if (next === current.mode) return current;
  if (next === 'websocket') return initialTransport(current.sessionId);
  if (next !== 'webrtc' || current.reason || current.failure) return current;
  return { ...current, mode: next };
}
