import type { StreamMessage } from './session-media';
import type { RtcConfiguration, createSessionRtc } from './session-rtc';
import { rtcUnavailable, type RtcCodec, type TransportChoice } from './session-transport';

type Options = Pick<TransportChoice, 'reason' | 'native' | 'canSelectScrcpy'>;

/** Codec metadata and node policy may arrive in either order on a session socket. */
export class SessionSource {
  private config: RtcConfiguration | null = null;
  private codec: RtcCodec | null = null;
  private negotiated: RtcCodec | null = null;
  private canSelectScrcpy = false;
  nvenc = false;

  constructor(
    private readonly rtc: Pick<ReturnType<typeof createSessionRtc>, 'start'> | null,
    private readonly publish: (options: Options) => void,
    private readonly reconnect: (reason: string | null) => void,
  ) {}

  handle(message: StreamMessage): void {
    switch (message.type) {
      case 'ready':
        if (!message.rtc) return;
        this.config = message.rtc;
        break;
      case 'rtc-capabilities':
        this.canSelectScrcpy = message.canSelectScrcpy === true;
        this.config = { available: message.available === true, iceServers: message.iceServers, reason: message.reason };
        break;
      case 'video-config': {
        const codec = message.codec === 'vp8' ? 'vp8' : !message.codec || message.codec === 'h264' ? 'h264' : null;
        const nvenc = codec === 'h264' && message.encoder === 'nvenc';
        // Another viewer can change the source. A negotiated peer cannot restart in place.
        if (this.negotiated && (this.negotiated !== codec || this.nvenc !== nvenc)) {
          this.reconnect(null);
          return;
        }
        this.nvenc = nvenc;
        this.codec = codec === 'h264' && !message.data ? null : codec;
        break;
      }
      case 'frame':
        // Native VP8 seeds a static screen with one PNG while waiting for a keyframe.
        if (!this.codec || (this.codec === 'vp8' && message.nativeTouches === true && message.mime === 'image/png')) return;
        this.codec = null;
        this.nvenc = false;
        if (this.rtc) {
          this.reconnect(null);
          return;
        }
        break;
      default:
        return;
    }
    const reason = rtcUnavailable(this.config, this.codec);
    const native = this.codec === 'vp8' ? 'vp8' : this.codec === 'h264' && this.nvenc ? 'nvenc' : null;
    this.publish({ reason, native, canSelectScrcpy: this.canSelectScrcpy });
    if (!this.rtc || !this.config || (this.config.available && !this.codec)) return;
    if (reason) {
      this.reconnect(reason);
      return;
    }
    if (!this.negotiated) {
      this.negotiated = this.codec;
      void this.rtc.start(this.config);
    }
  }
}
