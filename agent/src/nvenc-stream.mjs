import { setTimeout as delay } from 'node:timers/promises';
import { alignedFrame, rotationCommand } from './nvenc-rotation.mjs';
import { spawn } from 'node:child_process';
import { EmulatorFramebuffer, sameViewport } from './emulator-framebuffer.mjs';
import { emulatorTouchHost } from './emulator-touch.mjs';
import { diagnostic } from './diagnostics.mjs';
import { NvencResolution } from './stream-resolution.mjs';
import { NvencPackets, splitIdr } from './nvenc-packets.mjs';

export class NvencStream extends EmulatorFramebuffer {
  constructor({ launch = spawn, predictSd = false, displayRotation, ...options }) {
    super({ startTimeoutMs: 15000, ...options });
    this.mode = 'nvenc';
    this.launch = launch;
    this.predictSd = predictSd;
    this.displayRotation = displayRotation;
    this.needsKey = true;
    this.lastRequest = -Infinity;
  }

  startVideo() {
    this.quality = new NvencResolution({ ...this.naturalSize, predictSd: this.predictSd }, this.streamMaxSize, this.now);
    if (this.displayRotation !== undefined) return this.alignDisplay(this.displayRotation, true);
    this.capture();
  }

  // Stop accepting points before Android changes its axes. The input gate
  // supports one contact. Discard its remaining moves until a fresh down.
  async pauseForRotation() {
    this.rotating = true;
    try {
      await Promise.allSettled([...this.pendingInputs]);
      if (this.touchControl.ownedPointers?.has(0)) this.ignoreContact = true;
      await this.touchControl.releaseInput();
    } catch (error) {
      this.rotating = false;
      if (!this.closed) throw error;
    }
    return () => { this.rotating = false; };
  }

  // Reuse the same encoder process and WebSocket. A successful RPC only
  // schedules the sensor change; wait for its decodable frame before returning.
  async alignDisplay(rotation, starting = false) {
    this.assertOpen();
    if (this.aligning !== undefined) throw new Error(diagnostic('nvenc.rotation'));
    this.aligning = rotation;
    try {
      if (!starting && !this.rotating) await this.releaseInput();
      this.assertOpen();
      await this.touchControl.rpc('setPhysicalModel', rotationCommand(rotation));
      this.assertOpen();
      if (starting) this.capture();
      for (let attempt = 0; attempt < 100; attempt++) {
        this.assertOpen();
        if (this.rotation === rotation && this.videoConfig &&
            alignedFrame(this.naturalSize, rotation, { ...this.videoConfig, rotation: this.rotation })) return;
        await delay(25);
      }
      throw new Error(diagnostic('nvenc.rotation'));
    } finally { this.aligning = undefined; }
  }

  capture() {
    const host = emulatorTouchHost(this.serial);
    if (host !== 'rdf-' + this.sessionId) throw new Error(diagnostic('native.grpc.invalid'));
    // Pass only the CUDA visibility mask, never broker credentials or proxy settings.
    const env = process.env.CUDA_VISIBLE_DEVICES === undefined ? {} : { CUDA_VISIBLE_DEVICES: process.env.CUDA_VISIBLE_DEVICES };
    const { side } = this.quality;
    const child = this.child = this.launch('/opt/rdf/rdf-nvenc', [host, String(side)], { env, stdio: ['pipe', 'pipe', 'ignore'] });
    const current = () => !this.closed && this.child === child && !this.retiring;
    const parser = new NvencPackets(packet => {
      if (!current()) return;
      this.receive(packet);
      if (!current() || !this.started) return;
      this.pendingStep ||= this.quality.observe(packet.timestamp, packet.costUs);
      if (this.pendingStep && !this.rotating && this.aligning === undefined && !this.touchControl.ownedPointers?.size && !this.pendingInputs.size) {
        this.pendingStep = false;
        void this.downshift().catch(error => this.fail(error));
      }
    }, side);
    this.exited = new Promise(resolve => child.once('close', code => {
      resolve();
      if (current()) this.fail(new Error(diagnostic('nvenc.exit', { p0: code ?? -1 })));
    }));
    const failed = () => { if (current()) this.fail(new Error(diagnostic('nvenc.pipe'))); };
    child.once('error', failed);
    child.stdin.on('error', failed);
    child.stdout.on('error', failed);
    child.stdout.on('data', chunk => {
      if (!current()) return;
      try { parser.push(chunk); } catch (error) { if (current()) this.fail(error); }
    });
  }

  // Retire only the capture. The touch controller, lease, socket and last
  // decodable frame survive the handoff. Never run two helpers for this stream.
  async downshift() {
    this.retiring = true;
    this.needsKey = true;
    this.lastRequest = -Infinity;
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    await this.stopCapture();
    if (this.closed) return;
    this.retiring = false;
    this.startTimer = setTimeout(() => this.fail(new Error(diagnostic('native.rtc.frame_timeout'))), this.startTimeoutMs);
    this.capture();
  }

  // A viewer may still be displaying the preceding resolution. Never use an
  // arbitrary client-provided scale: accept only the two actual capture sizes.
  inputViewport({ viewportWidth, viewportHeight }) {
    if (viewportWidth === undefined && viewportHeight === undefined) return this.videoConfig;
    return [this.videoConfig, this.previousSize].find(size =>
      size && size.width === viewportWidth && size.height === viewportHeight);
  }

  async performTouch(params, epoch) {
    this.assertOpen(epoch);
    const viewport = this.inputViewport(params);
    if (!viewport) throw new Error(diagnostic('native.rtc.input'));
    // Reject invented sizes, but tolerate a real, in-flight frame from before
    // a quarter turn. Reporting an input failure tears down the whole viewer.
    if (params.action === 'down') this.ignoreContact = false;
    if (this.rotating || this.aligning !== undefined || this.ignoreContact ||
        (viewport === this.previousSize && !sameViewport(viewport, this.videoConfig))) {
      this.ignoreContact = params.action !== 'up';
      return { ok: true, ignored: true };
    }
    if (params.action === 'down' && this.touchControl.selectFinger) {
      const angle = this.rotation;
      await this.touchControl.selectFinger(angle);
      this.assertOpen(epoch);
      if (this.rotating || this.aligning !== undefined || this.rotation !== angle) {
        this.ignoreContact = true;
        return { ok: true, ignored: true };
      }
    }
    const result = await super.performTouch(params, epoch);
    // Control can fall back to the SDK without restarting the video source.
    const nativeTouches = !this.touchControl.usingFinger;
    if (!this.closed && this.videoConfig && this.videoConfig.nativeTouches !== nativeTouches) {
      this.videoConfig.nativeTouches = nativeTouches;
      this.resendConfig();
    }
    return result;
  }

  // Use the rotation of the actual framebuffer instead of blocking each
  // pointer-down on another gRPC screenshot (including a 180 degree turn).
  geometry() {
    this.touchControl.setGeometry({ ...this.naturalSize, rotation: this.rotation });
  }

  receive({ width, height, rotation, keyframe, data, timestamp }) {
    if (this.closed) return;
    if (this.aligning !== undefined && !alignedFrame(this.naturalSize, this.aligning, { width, height, rotation })) {
      this.needsKey = true;
      return;
    }
    let changed = false;
    if (keyframe) {
      const idr = splitIdr(data);
      data = idr.data;
      if (this.videoConfig?.data !== idr.config || this.videoConfig.width !== width || this.videoConfig.height !== height) {
        if (this.videoConfig && (this.videoConfig.width !== width || this.videoConfig.height !== height)) {
          this.previousSize = { width: this.videoConfig.width, height: this.videoConfig.height };
        }
        this.videoConfig = { type: 'video-config', codec: 'h264', encoder: 'nvenc', width, height,
          data: idr.config, nativeTouches: !this.touchControl?.usingFinger, touchViewport: true };
        // WebRTC needs parameter sets even before a receiver can accept frames.
        this.resendConfig();
        changed = true;
      }
      // A verified keyframe confirms the angle even when the last viewer
      // is gone or backpressure prevents delivery. Keep needsKey for resume.
      this.rotation = rotation;
      clearTimeout(this.startTimer);
      this.markReady();
    }
    if (!this.canEmitVideo(this.sessionId)) {
      this.needsKey = true;
      this.retryRequest();
      return;
    }
    if (!keyframe && (this.needsKey || this.videoConfig?.width !== width || this.videoConfig.height !== height)) {
      this.needsKey = true;
      this.requestKeyframe();
      return;
    }
    if (keyframe) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
      if (this.needsKey && !changed) this.resendConfig();
    }
    this.rotation = rotation;
    this.needsKey = false;
    this.emit({ type: 'video-frame', codec: 'h264', sessionId: this.sessionId, data, keyframe, timestamp });
  }

  resendConfig(request = false) {
    if (this.closed) return;
    if (this.videoConfig) this.emit({ ...this.videoConfig, sessionId: this.sessionId });
    if (request) this.requestKeyframe();
  }

  // A quiet display won't send another delta to wake the relay on drain.
  // Coalesce PLI and reconnect requests onto one cancellable timer per stream.
  retryRequest() {
    if (this.closed || this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.requestKeyframe();
    }, Math.max(100, Math.min(200, 200 - (this.now() - this.lastRequest))));
    this.retryTimer.unref?.();
  }

  requestKeyframe() {
    const pipe = this.child?.stdin;
    if (this.closed || this.retiring || !pipe?.writable) return false;
    if (!this.canEmitVideo(this.sessionId) || pipe.writableNeedDrain || this.now() - this.lastRequest < 200) {
      this.retryRequest();
      return false;
    }
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.lastRequest = this.now();
    pipe.write('K');
    return true;
  }

  async closeVideo() {
    clearTimeout(this.retryTimer);
    if (this.retiring) return this.exited;
    await this.stopCapture();
  }

  async stopCapture() {
    const child = this.child;
    if (!child || !child.pid || child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 750);
    try { await this.exited; } finally { clearTimeout(timer); }
  }
}
