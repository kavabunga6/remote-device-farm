import type { RefObject } from 'react';
import { t } from './i18n';
import { SessionVideo } from './session-video';
import type { ConnectionMode } from './session-transport';

export type StreamStatus = 'connecting' | 'live' | 'disconnected' | 'unsupported';
export type StreamTransport = 'scrcpy' | 'native' | 'nvenc' | 'mjpeg' | 'images' | 'webrtc' | null;
const FIRST_FRAME_TIMEOUT_MS = 25_000;

type Screen = {
  canvasRef: RefObject<HTMLCanvasElement | null>;
  imageRef: RefObject<HTMLImageElement | null>;
  latestImage: RefObject<string | null>;
  mode: ConnectionMode;
  nvenc(): boolean;
  status(value: StreamStatus): void;
  format(value: 'image' | 'video'): void;
  transport(value: StreamTransport): void;
  size(width: number, height: number): void;
  fps(value: number): void;
  live(): void;
  fail(message: string, unsupported?: boolean): void;
  requestKeyframe(): void;
};

/** One connection's presentation state. Metadata alone does not authorize coordinate input. */
export class SessionDisplay {
  readonly video: SessionVideo;
  private disposed = false;
  private startupTimer?: number;
  private readonly metricsTimer: number;
  private metricsAt = performance.now();
  private frames = 0;
  private presented = false;
  private width?: number;
  private height?: number;
  private transport: StreamTransport = null;
  private publishedFormat?: 'image' | 'video';
  private format: 'image' | 'video' | null = null;
  private imageWidth?: number;
  private imageHeight?: number;
  hasFrame = false;

  constructor(private readonly screen: Screen) {
    this.video = new SessionVideo({
      closed: () => this.disposed,
      canvas: () => screen.canvasRef.current,
      image: () => screen.imageRef.current,
      latestImage: screen.latestImage,
      frame: (format, width, height, transport) => {
        if (format === 'image') {
          if (this.format !== 'image' || width !== this.imageWidth || height !== this.imageHeight) this.waitForFrame('image');
          this.imageWidth = width;
          this.imageHeight = height;
        } else {
          this.markFrame(width, height);
        }
        this.publishFormat(format, transport);
      },
      connecting: (transport = 'scrcpy') => {
        this.publishTransport(transport);
        this.waitForFrame('video');
      },
      fail: screen.fail,
      requestKeyframe: () => {
        if (this.disposed) return;
        if (screen.nvenc() && !document.hidden && !this.hasFrame) this.waitForFrame('video');
        screen.requestKeyframe();
      },
    });
    this.metricsTimer = window.setInterval(() => {
      if (this.disposed) return;
      const now = performance.now();
      if (this.presented) screen.fps(Math.round(this.frames * 1000 / Math.max(1, now - this.metricsAt)));
      this.frames = 0;
      this.metricsAt = now;
    }, 1000);
    this.waitForFrame(null);
  }

  imageResult(image: HTMLImageElement): void {
    if (this.disposed || this.format !== 'image' || image !== this.screen.imageRef.current ||
      !image.complete || image.src !== this.screen.latestImage.current) return;
    if (!image.naturalWidth || !image.naturalHeight) {
      this.screen.fail(t('ui.5bd5372ebf55'));
      return;
    }
    this.markFrame(this.imageWidth || image.naturalWidth, this.imageHeight || image.naturalHeight);
  }

  rtcFrame(width: number, height: number): void {
    if (this.disposed) return;
    this.markFrame(width, height);
    this.publishFormat('video', 'webrtc');
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    window.clearInterval(this.metricsTimer);
    this.clearStartupTimer();
    this.video.reset();
  }

  // The decoder runs at frame rate. Only publish changed metadata to React.
  private publishTransport(value: StreamTransport): void {
    if (this.transport === value) return;
    this.transport = value;
    this.screen.transport(value);
  }

  private publishFormat(value: 'image' | 'video', transport?: StreamTransport): void {
    if (this.publishedFormat !== value) {
      this.publishedFormat = value;
      this.screen.format(value);
    }
    if (transport) this.publishTransport(transport);
  }

  private markFrame(width?: number, height?: number): void {
    if (width && height && (this.width !== width || this.height !== height)) {
      this.width = width;
      this.height = height;
      this.screen.size(width, height);
    }
    this.frames++;
    this.presented = true;
    if (this.hasFrame) return;
    this.clearStartupTimer();
    this.hasFrame = true;
    this.screen.live();
    this.screen.status('live');
  }

  private clearStartupTimer(): void {
    if (this.startupTimer !== undefined) window.clearTimeout(this.startupTimer);
    this.startupTimer = undefined;
  }

  private waitForFrame(format: 'image' | 'video' | null): void {
    this.format = format;
    this.hasFrame = false;
    this.screen.status('connecting');
    // Repeated codec headers must not extend the deadline indefinitely.
    if (this.startupTimer !== undefined) return;
    this.startupTimer = window.setTimeout(() => {
      this.startupTimer = undefined;
      if (this.disposed || this.hasFrame) return;
      // The hidden tab's NVENC pacer requests a keyframe on return.
      if (this.screen.nvenc() && document.hidden) return;
      this.screen.fail(t(this.screen.mode === 'webrtc' ? 'ui.2770d99cb256' : 'ui.5bd5372ebf55'));
    }, FIRST_FRAME_TIMEOUT_MS);
  }
}
