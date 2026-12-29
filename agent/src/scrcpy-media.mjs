import { diagnostic } from './diagnostics.mjs';
import { parseMediaHeader } from './scrcpy-protocol.mjs';

/** Media framing, decoder configuration and backpressure for one scrcpy stream. */
export class ScrcpyMedia {
  constructor({ sessionId, emit, canEmitVideo, rawVideo, audioCodec, audioEnabled, displayChanged, keyframe, resetVideo }) {
    this.sessionId = sessionId;
    this.emit = emit;
    this.canEmitVideo = canEmitVideo;
    this.rawVideo = rawVideo;
    this.audioCodec = audioCodec;
    this.audioEnabled = audioEnabled;
    this.displayChanged = displayChanged;
    this.keyframe = keyframe;
    this.resetVideo = resetVideo;
    this.videoConfig = null;
    this.audioConfig = null;
    this.videoNeedsKeyframe = true;
    this.videoConfigPending = true;
    this.closed = false;
  }

  close() {
    this.closed = true;
    this.audioEnabled = false;
    this.videoConfig = this.audioConfig = null;
  }

  async readVideo(reader) {
    while (!this.closed) {
      const header = await reader.read(12);
      if (this.closed) return;
      const flags = parseMediaHeader(header);
      if (flags.session) {
        const width = header.readUInt32BE(4);
        const height = header.readUInt32BE(8);
        if (width < 1 || height < 1 || width > 8192 || height > 8192) throw new Error(diagnostic('scrcpy.224194b81a'));
        // Invalidate even when dimensions are identical: a 180-degree turn
        // starts a new codec session too. The display event often arrives first.
        const nativeTouches = this.displayChanged();
        // A rotation starts a new codec session. The previous SPS/PPS may no longer match.
        this.videoConfig = { type: 'video-config', codec: 'h264', width, height, data: null, nativeTouches };
        this.videoNeedsKeyframe = true;
        this.videoConfigPending = true;
        continue;
      }
      const packet = await reader.read(flags.packetSize);
      if (this.closed) return;
      if (flags.config) {
        this.videoConfig = { ...(this.videoConfig || { type: 'video-config', codec: 'h264' }), data: packet.toString('base64') };
        // SDP negotiation needs the SPS/PPS before an RTC peer exists. This
        // small metadata packet must not depend on frame admission capacity.
        this.emit({ ...this.videoConfig, sessionId: this.sessionId });
        this.videoConfigPending = false;
      } else {
        this.forwardVideoFrame(flags, packet);
      }
    }
  }

  forwardVideoFrame(flags, packet) {
    if (this.closed) return;
    if (flags.keyframe) this.keyframe();
    // Always drain the device socket; only the newest decodable frames may
    // enter the broker queue. Skipped H.264 deltas require a fresh keyframe.
    if (!this.canEmitVideo(this.sessionId)) {
      this.videoNeedsKeyframe = true;
      this.videoConfigPending = true;
      return;
    }
    if (this.videoNeedsKeyframe && !flags.keyframe) {
      this.resetVideo();
      return;
    }
    if (this.videoConfigPending) {
      if (!this.videoConfig?.data) return;
      this.emit({ ...this.videoConfig, sessionId: this.sessionId });
      this.videoConfigPending = false;
    }
    if (this.closed) return;
    this.emit({ type: 'video-frame', sessionId: this.sessionId, codec: 'h264', timestamp: flags.timestamp,
      keyframe: flags.keyframe, data: this.rawVideo ? packet : packet.toString('base64') });
    this.videoNeedsKeyframe = false;
  }

  async readAudio(reader) {
    if (this.closed) return;
    this.audioConfig = { type: 'audio-config', codec: this.audioCodec, sampleRate: 48000, channels: 2, data: null };
    if (this.audioEnabled) this.emit({ ...this.audioConfig, sessionId: this.sessionId });
    while (!this.closed) {
      const header = await reader.read(12);
      if (this.closed) return;
      const flags = parseMediaHeader(header);
      if (flags.session) throw new Error(diagnostic('scrcpy.eefd20cfce'));
      const packet = await reader.read(flags.packetSize);
      if (this.closed) return;
      if (flags.config) {
        this.audioConfig = { ...this.audioConfig, data: packet.toString('base64') };
        if (this.audioEnabled) this.emit({ ...this.audioConfig, sessionId: this.sessionId });
      } else if (this.audioEnabled) {
        this.emit({ type: 'audio-frame', sessionId: this.sessionId, codec: this.audioCodec, timestamp: flags.timestamp,
          data: packet.toString('base64') });
      }
    }
  }

  setAudio(enabled) {
    if (this.closed) return;
    this.audioEnabled = Boolean(enabled);
    if (enabled && this.audioConfig) this.emit({ ...this.audioConfig, sessionId: this.sessionId });
  }

  resendConfig() {
    if (this.closed) return;
    if (this.videoConfig?.data) this.emit({ ...this.videoConfig, sessionId: this.sessionId });
    if (this.audioEnabled && this.audioConfig) this.emit({ ...this.audioConfig, sessionId: this.sessionId });
  }
}
