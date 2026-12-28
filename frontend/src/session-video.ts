import { t } from './i18n';
import { SessionVideoPacer } from './session-video-pacer';
import { decodeBase64, h264Codec, joinBytes, type StreamMessage } from './session-media';
type VideoOwner = {
  closed(): boolean;
  canvas(): HTMLCanvasElement | null;
  image(): HTMLImageElement | null;
  latestImage: { current: string | null };
  frame(format: 'image' | 'video', width?: number, height?: number, transport?: 'mjpeg' | 'images' | 'scrcpy' | 'native' | 'nvenc'): void;
  connecting(transport?: 'scrcpy' | 'native' | 'nvenc'): void;
  fail(message: string, unsupported?: boolean): void;
  requestKeyframe(): void;
};
const errorText = (error: unknown) => error instanceof Error ? error.message : t('ui.b9f61453dd3f');
const VIDEO_DECODE_STALL_MS = 1500;
const KEYFRAME_REQUEST_INTERVAL_MS = 1000;

/** Owns one connection's image and encoded video decoder resources. */
export class SessionVideo {
  static readonly protocol = 'rdf.video.v1';

  // This transport only accepts encoded video. Keep metadata, audio and input
  // on the JSON path, and never reconstruct a command from a binary frame.
  static readFrame(packet: ArrayBuffer, sessionId: string) {
    if (!(packet instanceof ArrayBuffer) || packet.byteLength <= 49) return;
    const header = new DataView(packet);
    if (header.getUint32(0) !== 0x52444656) return;
    const flags = header.getUint8(4), offset = flags & 4 ? 85 : 49;
    if (flags > 7 || packet.byteLength <= offset || packet.byteLength - offset > 9_000_000) return;
    const id = String.fromCharCode(...new Uint8Array(packet, 13, 36));
    const timestamp = Number(header.getBigUint64(5));
    if (id !== sessionId || !Number.isSafeInteger(timestamp)) return;
    const generation = flags & 4 ? String.fromCharCode(...new Uint8Array(packet, 49, 36)) : undefined;
    if (generation !== undefined && !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(generation)) return;
    return { message: { type: 'video-frame', sessionId: id, generation, timestamp, keyframe: Boolean(flags & 1),
      codec: flags & 2 ? 'vp8' : 'h264' }, bytes: new Uint8Array(packet, offset) };
  }
  private decoder: VideoDecoder | null = null;
  private pacer: SessionVideoPacer | null = null;
  private configBytes: Uint8Array | null = null;
  private configKey: string | null = null;
  private config: VideoDecoderConfig | null = null;
  private waitingForKeyframe = true;
  private dropping = false;
  private pendingSince: number | null = null;
  private lastKeyframeRequestAt = -Infinity;
  constructor(private readonly owner: VideoOwner) {}
  input(): void { this.pacer?.input(); }
  reset(): void {
    this.pacer?.dispose(); this.pacer = null;
    this.owner.latestImage.current = null;
    if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
    this.decoder = null; this.configBytes = null; this.configKey = null; this.config = null;
    this.waitingForKeyframe = true; this.dropping = false;
    this.pendingSince = null;
    this.lastKeyframeRequestAt = -Infinity;
  }
  handle(message: StreamMessage, bytes?: Uint8Array<ArrayBuffer>): void {
    if (message.type === 'frame') this.image(message);
    else if (message.type === 'video-config') this.configure(message);
    else if (message.type === 'video-frame') this.decode(message, bytes);
  }
  private image(message: StreamMessage): void {
    if (!message.data) return;
    this.reset();
    const mime = message.mime === 'image/jpeg' || message.mime === 'image/webp' ? message.mime : 'image/png';
    const source = `data:${mime};base64,${message.data}`;
    this.owner.latestImage.current = source;
    const image = this.owner.image();
    if (image) image.src = source;
    this.owner.frame('image', message.width, message.height, mime === 'image/jpeg' ? 'mjpeg' : 'images');
  }
  private configure(message: StreamMessage, retryDefault = false): void {
    const vp8 = message.codec === 'vp8';
    const nvenc = !vp8 && message.encoder === 'nvenc';
    const key = JSON.stringify([message.codec, message.data, message.width, message.height, nvenc]);
    if ((!vp8 && !message.data) || (!retryDefault && this.decoder?.state === 'configured' && this.configKey === key)) return;
    this.reset(); this.owner.connecting(vp8 ? 'native' : nvenc ? 'nvenc' : 'scrcpy');
    if (!('VideoDecoder' in window)) { this.owner.fail(globalThis.isSecureContext ? t('ui.6afd1f9a6d5d') : t('ui.5857f8195393'), true); return; }
    // Some desktop H.264 decoders buffer several frames around each IDR
    // even with optimizeForLatency. Prefer low-delay software decoding for
    // this bounded NVENC stream only. Retry once on hardware-only clients.
    const preferSoftware = nvenc && !retryDefault;
    try {
      this.configBytes = vp8 ? null : decodeBase64(message.data!); this.configKey = key;
      this.config = { codec: vp8 ? 'vp8' : h264Codec(this.configBytes!), optimizeForLatency: true };
      if (preferSoftware) this.config.hardwareAcceleration = 'prefer-software';
      let decoder: VideoDecoder;
      decoder = new VideoDecoder({
        output: frame => this.render(frame, decoder),
        error: error => {
          if (this.decoder !== decoder || this.owner.closed()) return;
          if (preferSoftware) this.configure(message, true);
          else this.owner.fail(t('ui.ed5e458d7bc8', { p0: error.message }));
        },
      });
      this.decoder = decoder; decoder.configure(this.config);
      if (nvenc) this.pacer = new SessionVideoPacer(frame => this.draw(frame), this.owner.requestKeyframe);
      if (retryDefault) this.owner.requestKeyframe();
    } catch (error) {
      if (preferSoftware) this.configure(message, true);
      else this.owner.fail(t('ui.c1302697e98f', { p0: errorText(error) }), true);
    }
  }
  private render(frame: VideoFrame, decoder: VideoDecoder): void {
    if (this.owner.closed() || this.decoder !== decoder || this.dropping) { frame.close(); return; }
    this.pendingSince = null;
    if (this.pacer) this.pacer.enqueue(frame);
    else this.draw(frame);
  }
  private draw(frame: VideoFrame): void {
    try {
      const canvas = this.owner.canvas();
      if (!canvas) return;
      const width = frame.displayWidth || frame.codedWidth, height = frame.displayHeight || frame.codedHeight;
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
      const context = canvas.getContext('2d');
      if (!context) { this.owner.fail(t('ui.6afd1f9a6d5d'), true); return; }
      context.drawImage(frame, 0, 0, width, height);
      this.owner.frame('video', width, height, this.config?.codec === 'vp8' ? 'native' : this.pacer ? 'nvenc' : 'scrcpy');
    } catch (error) { this.owner.fail(t('copy.session-video.3f00f5e6', { p0: errorText(error) })); }
    finally { frame.close(); }
  }
  private decode(message: StreamMessage, bytes?: Uint8Array<ArrayBuffer>): void {
    if ((!bytes && !message.data) || this.decoder?.state !== 'configured') return;
    try {
      const now = performance.now();
      // Accepted chunks can leave the decode queue before the decoder produces a frame.
      if (this.decoder.decodeQueueSize >= 8 || (this.pendingSince !== null && now - this.pendingSince >= VIDEO_DECODE_STALL_MS)) {
        this.pacer?.clear();
        this.dropping = true;
      }
      if ((this.dropping || this.waitingForKeyframe) && !message.keyframe) {
        if (now - this.lastKeyframeRequestAt >= KEYFRAME_REQUEST_INTERVAL_MS) {
          this.lastKeyframeRequestAt = now;
          this.owner.requestKeyframe();
        }
        return;
      }
      if (this.dropping) {
        if (!this.config) return;
        this.decoder.reset(); this.decoder.configure(this.config);
        this.dropping = false; this.pendingSince = null;
      }
      const packet = bytes ?? decodeBase64(message.data!);
      this.pendingSince ??= now;
      this.decoder.decode(new EncodedVideoChunk({ type: message.keyframe ? 'key' : 'delta', timestamp: message.timestamp ?? 0,
        data: message.keyframe && this.configBytes ? joinBytes(this.configBytes, packet) : packet }));
      this.waitingForKeyframe = false;
    } catch (error) { this.owner.fail(t('ui.400595b4a03f', { p0: errorText(error) })); }
  }
}
