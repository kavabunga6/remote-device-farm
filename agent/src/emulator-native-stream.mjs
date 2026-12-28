import { RTCPeerConnection, useVP8, useOPUS } from 'werift';
import { EmulatorRtcSignaling, protoFields } from './emulator-rtc-signaling.mjs';
import { EmulatorFramebuffer, sameViewport } from './emulator-framebuffer.mjs';
import { NativeVp8Frames } from './native-rtc-media.mjs';
import { OpusRtpClock, opusPacketSamples } from './rtc-media.mjs';
import { diagnostic } from './diagnostics.mjs';
import { isIPv4 } from 'node:net';

const opusHead = Buffer.alloc(19); opusHead.write('OpusHead'); opusHead[8] = 1; opusHead[9] = 2; opusHead.writeUInt32LE(48000, 12);

export class NativeEmulatorStream extends EmulatorFramebuffer {
  constructor({ rawVideo = false, createPeer = options => new RTCPeerConnection(options),
    createSignaling = options => new EmulatorRtcSignaling(options), ...options }) {
    super(options);
    Object.assign(this, { rawVideo, createPeer, createSignaling });
    this.mode = 'emulator-rtc'; this.audioCodec = 'opus';
    this.audioClock = new OpusRtpClock(); this.signalTail = Promise.resolve(); this.signalCount = 0;
    this.lastPli = -Infinity; this.videoNeedsKeyframe = true; this.seedNeedsKeyframe = false;
    this.frames = new NativeVp8Frames({ requestKeyframe: () => this.requestKeyframe() });
  }
  async startVideo() {
    // Use the actual gRPC connection, not addresses supplied in untrusted SDP.
    const socket = this.touchControl.client?.socket;
    const remoteAddress = socket?.remoteAddress, localAddress = socket?.localAddress;
    if (!isIPv4(remoteAddress ?? '') || !isIPv4(localAddress ?? '')) throw new Error(diagnostic('native.grpc.invalid'));
    this.pc = this.createPeer({ codecs: { video: [useVP8()], audio: [useOPUS()] }, iceServers: [],
      iceLite: false, iceUseIpv6: false, iceUseTcp: false, bundlePolicy: 'max-bundle',
      iceInterfaceAddresses: { udp4: localAddress },
      iceFilterCandidatePair: pair => pair.remoteCandidate?.host === remoteAddress,
      iceFilterStunResponse: (_message, address) => address[0] === remoteAddress });
    this.pc.onTrack.subscribe(track => {
      track.onReceiveRtp.subscribe(packet => {
        if (this.closed) return;
        if (track.kind === 'video') this.videoPacket(packet); else this.audioPacket(packet);
      });
    });
    this.pc.onDataChannel.subscribe(channel => channel.close());
    this.pc.connectionStateChange.subscribe(state => {
      if (state === 'connected') { this.requestKeyframe(); this.scheduleSnapshot(); }
      else if (state === 'failed' || state === 'closed') this.fail(new Error(diagnostic('native.rtc.closed')));
    });
    this.signaling = this.createSignaling({ serial: this.serial, onFailure: error => this.fail(error) });
    await this.signaling.start(message => this.signal(message));
  }
  signal(message) {
    if (this.closed) return;
    if (!message || typeof message !== 'object' || ++this.signalCount > 64) return this.fail(new Error(diagnostic('native.grpc.invalid')));
    this.signalTail = this.signalTail.then(async () => {
      this.assertOpen();
      if (typeof message.sdp === 'string') {
        if (message.type !== 'offer' || message.sdp.length > 128 * 1024 || this.offered) throw new Error(diagnostic('native.grpc.invalid'));
        this.offered = true;
        await this.pc.setRemoteDescription({ type: 'offer', sdp: message.sdp }); this.assertOpen();
        // The pinned werift version substitutes public STUN even for iceServers=[].
        // Disable that fallback before setLocalDescription gathers any candidates.
        const transports = this.pc.iceTransports;
        if (!Array.isArray(transports) || !transports.length) throw new Error(diagnostic('native.grpc.invalid'));
        for (const transport of transports) {
          transport.connection.stunServer = undefined;
          transport.connection.turnServer = undefined;
        }
        for (const transceiver of this.pc.getTransceivers()) transceiver.setDirection('recvonly');
        const transceiver = this.pc.getTransceivers().find(item => item.kind === 'video');
        this.videoReceiver = transceiver?.receiver;
        // Audio can be listed before video. Use only a video source for PLI,
        // then prefer the actual incoming RTP source over the SDP hint.
        const video = message.sdp.split(/^m=/m).find(section => section.startsWith('video '));
        this.videoSsrc ??= Number(video?.match(/^a=ssrc:(\d+)\b/m)?.[1]);
        await this.pc.setLocalDescription(await this.pc.createAnswer()); this.assertOpen();
        await this.signaling.send({ type: 'answer', sdp: this.pc.localDescription.sdp });
      } else if (message.candidate) {
        const candidate = typeof message.candidate === 'string' ? { candidate: message.candidate, sdpMid: message.sdpMid, sdpMLineIndex: message.sdpMLineIndex } : message.candidate;
        if (typeof candidate.candidate !== 'string' || candidate.candidate.length > 2048) throw new Error(diagnostic('native.grpc.invalid'));
        await this.pc.addIceCandidate(candidate);
      } else if (message.bye) throw new Error(diagnostic('native.rtc.closed'));
    }).catch(error => this.fail(error)).finally(() => { this.signalCount--; });
  }
  videoPacket(packet) {
    if (Number.isInteger(packet.header.ssrc)) this.videoSsrc = packet.header.ssrc;
    const frame = this.frames.push(packet);
    if (!frame) return;
    this.lastVideoAt = this.now();
    if (frame.keyframe) {
      this.videoConfig = { type: 'video-config', codec: 'vp8', data: null, width: frame.width, height: frame.height, nativeTouches: true };
      // RTC peers need codec metadata before they can be admitted as viewers.
      this.resendConfig();
      this.markReady();
    }
    if (!this.canEmitVideo(this.sessionId)) { this.videoNeedsKeyframe = true; return; }
    if (frame.keyframe) this.videoNeedsKeyframe = this.seedNeedsKeyframe = false;
    else if (this.videoNeedsKeyframe || this.seedNeedsKeyframe) {
      this.requestKeyframe();
      // Only a dropped source frame invalidates everyone's reference chain.
      // A PNG recipient needs a new keyframe, but RTC peers can keep decoding.
      if (this.videoNeedsKeyframe) return;
    }
    this.emit({ type: 'video-frame', codec: 'vp8', sessionId: this.sessionId,
      data: this.rawVideo ? frame.data : frame.data.toString('base64'), keyframe: frame.keyframe, timestamp: frame.timestamp });
  }
  scheduleSnapshot() {
    if (this.closed || this.snapshotTimer || this.snapshotFlight) return;
    this.snapshotTimer = setTimeout(() => {
      this.snapshotTimer = null;
      if (this.closed || (this.lastVideoAt !== undefined && this.now() - this.lastVideoAt < 1000)) return;
      void this.snapshot().catch(() => { if (!this.started) this.scheduleSnapshot(); });
    }, 1000);
  }
  snapshot() {
    if (this.snapshotFlight) return this.snapshotFlight;
    this.snapshotFlight = (async () => {
      // The emulator may not resend a static framebuffer after SDP negotiation.
      // Seed the viewer once, without a redraw or a permanent screenshot poll.
      const videoAtRequest = this.lastVideoAt;
      const image = protoFields(await this.signaling.snapshot(), 8 * 1024 * 1024); this.assertOpen();
      // Even if the RPC took longer than the idle threshold, a newer video
      // frame must not be overwritten by the older PNG.
      if (videoAtRequest !== this.lastVideoAt) return;
      const format = protoFields(image.get(1)), data = image.get(4), width = format.get(3), height = format.get(4);
      if (!Buffer.isBuffer(data) || !data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
          !Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > 8192 || height > 8192) throw new Error(diagnostic('native.rtc.input'));
      if (this.lastVideoAt !== undefined && this.now() - this.lastVideoAt < 1000) return;
      if (this.lastVideoAt === undefined) {
        this.videoConfig = { type: 'video-config', codec: 'vp8', data: null, width, height, nativeTouches: true };
      } else if (!sameViewport(this.videoConfig, { width, height })) {
        // Rotation raced the seed. Wait for the matching VP8 metadata rather
        // than changing the touch coordinates of viewers on the old video.
        this.requestKeyframe();
        return;
      }
      this.resendConfig();
      if (this.canEmitVideo(this.sessionId)) {
        // getScreenshot is bounded to 1024 px. The browser maps pointer
        // coordinates from these logical dimensions, not the PNG's pixels.
        this.seedNeedsKeyframe = true;
        this.emit({ type: 'frame', sessionId: this.sessionId, mime: 'image/png', width: this.videoConfig.width,
          height: this.videoConfig.height, data: data.toString('base64'), nativeTouches: true });
      }
      this.markReady();
    })().finally(() => { this.snapshotFlight = null; });
    return this.snapshotFlight;
  }
  audioPacket(packet) {
    try {
      if (this.audioSource === 'fallback') return;
      const samples = opusPacketSamples(packet.payload);
      if (!this.audioAvailable) { this.audioAvailable = true; this.resendConfig(); }
      const { position } = this.audioClock.accept(Math.round(packet.header.timestamp * 1000000 / 48000), samples, this.now());
      if (this.audioEnabled) this.emit({ type: 'audio-frame', sessionId: this.sessionId, codec: 'opus', data: packet.payload.toString('base64'), timestamp: Math.round(position * 1000000 / 48000), duration: samples * 1000000 / 48000 });
    } catch { /* Invalid audio must not interrupt video or enter the decoder. */ }
  }
  resendConfig(request = false) {
    if (this.closed) return;
    if (this.videoConfig) this.emit({ ...this.videoConfig, sessionId: this.sessionId });
    if (this.audioEnabled && this.audioAvailable) this.emit({ type: 'audio-config', sessionId: this.sessionId, codec: 'opus', sampleRate: 48000, channels: 2, data: opusHead.toString('base64') });
    // The relay and each RTC peer gate their own first frame on a keyframe.
    if (request) { this.requestKeyframe(); this.scheduleSnapshot(); }
  }
  requestKeyframe() {
    if (this.closed || !this.videoReceiver || !Number.isInteger(this.videoSsrc) || this.now() - this.lastPli < 500) return false;
    this.lastPli = this.now();
    void this.videoReceiver.sendRtcpPLI(this.videoSsrc).catch(error => this.fail(error)); return true;
  }
  selectAudioSource() {
    // An SDP track is not evidence of media. Keep one source for this stream,
    // so a late Opus packet cannot interrupt the selected audio decoder.
    this.audioSource = this.audioAvailable ? 'opus' : 'fallback';
    if (!this.audioAvailable) this.audioEnabled = false;
  }
  setAudio(enabled) { this.audioEnabled = enabled && this.audioSource !== 'fallback'; this.resendConfig(); }
  async closeVideo() {
    await Promise.allSettled([this.signaling?.close(), this.pc?.close()]);
    this.frames.discard();
  }
}
