import { diagnostic } from './diagnostics.mjs';
import { DEFAULT_SCRCPY_FPS, HIGH_SCRCPY_FPS, RESET_VIDEO_CONTROL_MESSAGE, scrcpyDisplayFps, scrcpyServerArgs, SocketReader, parseMediaHeader, parseAudioCodecHeader, shouldRetryAac, encodeTouchEvent, encodeKeyPress, encodeTextInput, connectPort, within, connectVideoPortWithHandshake } from './scrcpy-protocol.mjs';
export { scrcpyServerArgs, SocketReader, parseMediaHeader, parseAudioCodecHeader, shouldRetryAac, encodeTouchEvent, encodeKeyPress, encodeTextInput, connectPort, within, connectVideoPortWithHandshake } from './scrcpy-protocol.mjs';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { access } from 'node:fs/promises';
import crypto from 'node:crypto';
import { EmulatorAudioStream } from './emulator-audio.mjs';
import { EmulatorTouchController } from './emulator-touch.mjs';
import { TouchGeometryCache, parseTouchGeometryChange } from './touch-geometry.mjs';

const KEYFRAME_PROBE_TIMEOUT_MS = 4000;
const isControlStream = stream => stream instanceof ScrcpyStream || stream?.mode === 'emulator-rtc';

async function detectScrcpyFps(adb, serial, signal) {
  for (const command of [['shell', 'cmd', 'display', 'get-displays'], ['shell', 'dumpsys', 'display']]) {
    signal?.throwIfAborted();
    const result = await adb.run(serial, command, { timeoutMs: 2000, maxOutputBytes: 512 * 1024, signal }).catch(() => null);
    if (result?.exitCode !== 0) continue;
    const fps = scrcpyDisplayFps(result.stdout);
    if (fps != null) return fps;
  }
  return DEFAULT_SCRCPY_FPS;
}

export class ScrcpyStream {
  constructor({ sessionId, serial, adb, serverPath, emit, canEmitVideo = () => true, rawVideo = false,
    audioEnabled = false, audioCodec = 'opus', audioOnly = false, maxFps, onFailure, onAudioFailure, createProcess = spawn,
    createEmulatorTouch = options => new EmulatorTouchController(options),
    maxInputAgeMs = 500, now = Date.now }) {
    this.sessionId = sessionId;
    this.serial = serial;
    this.rawVideo = rawVideo;
    this.adb = adb;
    this.serverPath = serverPath;
    this.emit = emit;
    this.canEmitVideo = canEmitVideo;
    this.audioEnabled = audioEnabled;
    this.audioCodec = audioCodec;
    this.audioOnly = audioOnly;
    this.maxFps = maxFps;
    this.createProcess = createProcess;
    this.closed = false;
    this.videoConfig = null;
    this.audioConfig = null;
    this.audioAvailable = false;
    this.lastError = null;
    this.processLog = '';
    this.onFailure = onFailure;
    this.onAudioFailure = onAudioFailure;
    this.activePointers = new Set();
    this.scrcpyPointers = new Map();
    this.inputEpoch = 0;
    this.maxInputAgeMs = maxInputAgeMs;
    this.now = now;
    this.displayLogBuffers = new Map();
    this.videoNeedsKeyframe = true;
    this.videoConfigPending = true;
    this.lastVideoResetAt = 0;
    this.createEmulatorTouch = createEmulatorTouch;
    this.nativeTouch = null;
    this.nativeTouchReady = false;
    this.nativePointers = new Set();
    this.nativeInputTail = Promise.resolve();
    this.nativeInputPending = 0;
    this.inputAbort = new AbortController();
    this.touchGeometry = new TouchGeometryCache({ adb, serial, signal: this.inputAbort.signal });
  }

  async start({ signal } = {}) {
    await access(this.serverPath);
    await this.adb.connect(this.serial, { signal });
    if (!this.audioOnly) {
      this.maxFps ??= await detectScrcpyFps(this.adb, this.serial, signal);
      signal?.throwIfAborted();
      void this.startNativeTouch();
    }
    this.scid = crypto.randomBytes(4).readUInt32BE(0) & 0x7fffffff;
    this.deviceServerPath = `/data/local/tmp/rdf-scrcpy-${this.scid.toString(16).padStart(8, '0')}.jar`;
    const pushed = await this.adb.run(this.serial, ['push', this.serverPath, this.deviceServerPath], { timeoutMs: 30000, signal });
    if (pushed.exitCode !== 0) throw new Error(pushed.stderr || diagnostic('scrcpy.8022712e6a'));
    signal?.throwIfAborted();
    // Let forward return its assigned port even when cancelled so close() can remove it.
    const socketName = `localabstract:scrcpy_${this.scid.toString(16).padStart(8, '0')}`;
    const forwarded = await this.adb.run(this.serial, ['forward', 'tcp:0', socketName], { timeoutMs: 10000 });
    if (forwarded.exitCode !== 0) throw new Error(forwarded.stderr || diagnostic('scrcpy.ce97c9716d'));
    this.port = Number(forwarded.stdout.trim());
    if (!Number.isInteger(this.port) || this.port < 1 || this.port > 65535) throw new Error(diagnostic('scrcpy.7ff723e956'));
    signal?.throwIfAborted();
    const args = scrcpyServerArgs(this.serial, this.deviceServerPath, this.scid, this.audioCodec, this.audioOnly, this.maxFps);
    this.process = this.createProcess('adb', args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    this.process.stdout.on('data', data => this.observeDisplayOutput(data, 'stdout'));
    this.process.stderr.on('data', data => {
      this.processLog = `${this.processLog}${data.toString()}`.slice(-4000);
      this.observeDisplayOutput(data, 'stderr');
    });
    this.process.on('error', (error) => { this.lastError = error; });
    this.process.on('close', (code) => {
      if (!this.closed) this.lastError = new Error(diagnostic('scrcpy.2b80a82198', { p0: code, p1: this.processLog.trim() }));
      this.videoSocket?.destroy();
      this.audioSocket?.destroy();
      this.controlSocket?.destroy();
    });
    try {
      const video = await connectVideoPortWithHandshake(this.port);
      let audioReader;
      if (this.audioOnly) {
        this.audioSocket = video.socket;
        audioReader = video.reader;
      } else {
        this.videoSocket = video.socket;
        this.audioSocket = await connectPort(this.port);
        // Forward mode accepts video, audio and control in this order.
        this.controlSocket = await connectPort(this.port);
        this.controlSocket.once('error', error => this.fail(error));
        this.controlSocket.once('close', () => this.fail(new Error(diagnostic('scrcpy.385c12e8ca'))));
        const videoReader = video.reader;
        audioReader = new SocketReader(this.audioSocket);
        const videoCodec = (await within(videoReader.read(4), 10000, 'scrcpy video header')).toString('ascii');
        if (videoCodec !== 'h264') throw new Error(diagnostic('scrcpy.a5c4b439f4', { p0: videoCodec }));
        this.videoTask = this.readVideo(videoReader);
        this.videoTask.catch(error => this.fail(error));
      }
      try {
        const audioHeader = await within(audioReader.read(4), 5000, 'scrcpy audio header');
        const audio = parseAudioCodecHeader(audioHeader, this.audioCodec);
        if (audio.available) {
          this.audioAvailable = true;
          this.audioTask = this.readAudio(audioReader);
          this.audioTask.catch((error) => {
            if (!this.closed) {
              this.audioAvailable = false;
              this.lastError = error;
              if (this.audioEnabled) {
                this.audioEnabled = false;
                this.onAudioFailure?.();
              }
            }
          });
        } else {
          this.audioSocket.destroy();
          console.warn(diagnostic('scrcpy.55a865acea', { p0: this.sessionId }));
        }
      } catch (error) {
        if (error.code === 'SCRCPY_AUDIO_CODEC_ERROR') throw error;
        this.audioSocket.destroy();
        this.audioAvailable = false;
        console.warn(diagnostic('scrcpy.e41ec2ac4e', { p0: this.sessionId, p1: error.message }));
      }
      if (this.audioOnly && !this.audioAvailable) throw this.lastError || new Error(diagnostic('scrcpy.f7034c1bc1'));
      if (this.closed) throw this.lastError || new Error(diagnostic('scrcpy.03bf10da46'));
    } catch (error) {
      const log = this.processLog.trim();
      const failure = log ? new Error(diagnostic('scrcpy.0637a47544', { p0: error.message, p1: log })) : this.lastError || error;
      if (error.code) failure.code = error.code;
      await this.close();
      throw failure;
    }
  }

  async readVideo(reader) {
    for (;;) {
      const header = await reader.read(12);
      const flags = parseMediaHeader(header);
      if (flags.session) {
        const width = header.readUInt32BE(4);
        const height = header.readUInt32BE(8);
        if (width < 1 || height < 1 || width > 8192 || height > 8192) throw new Error(diagnostic('scrcpy.224194b81a'));
        // Invalidate even when dimensions are identical: a 180-degree turn
        // starts a new codec session too. The display event often arrives first.
        if (this.nativeTouch) this.touchGeometry.invalidate();
        // A rotation starts a new codec session. The previous SPS/PPS may no longer match.
        this.videoConfig = { type: 'video-config', codec: 'h264', width, height, data: null, nativeTouches: this.nativeTouchReady };
        this.videoNeedsKeyframe = true;
        this.videoConfigPending = true;
        continue;
      }
      const packet = await reader.read(flags.packetSize);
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
    if (flags.keyframe) this.clearKeyframeProbe();
    // Always drain the device socket; only the newest decodable frames may
    // enter the broker queue. Skipped H.264 deltas require a fresh keyframe.
    if (!this.canEmitVideo(this.sessionId)) {
      this.videoNeedsKeyframe = true;
      this.videoConfigPending = true;
      return;
    }
    if (this.videoNeedsKeyframe && !flags.keyframe) {
      this.requestKeyframe();
      return;
    }
    if (this.videoConfigPending) {
      if (!this.videoConfig?.data) return;
      this.emit({ ...this.videoConfig, sessionId: this.sessionId });
      this.videoConfigPending = false;
    }
    this.emit({ type: 'video-frame', sessionId: this.sessionId, codec: 'h264', timestamp: flags.timestamp,
      keyframe: flags.keyframe, data: this.rawVideo ? packet : packet.toString('base64') });
    this.videoNeedsKeyframe = false;
  }

  async readAudio(reader) {
    this.audioConfig = { type: 'audio-config', codec: this.audioCodec, sampleRate: 48000, channels: 2, data: null };
    if (this.audioEnabled) this.emit({ ...this.audioConfig, sessionId: this.sessionId });
    for (;;) {
      const header = await reader.read(12);
      const flags = parseMediaHeader(header);
      if (flags.session) throw new Error(diagnostic('scrcpy.eefd20cfce'));
      const packet = await reader.read(flags.packetSize);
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
    if (enabled && !this.audioAvailable) throw new Error(diagnostic('scrcpy.f7034c1bc1'));
    this.audioEnabled = Boolean(enabled);
    if (enabled && this.audioConfig) this.emit({ ...this.audioConfig, sessionId: this.sessionId });
  }

  hasControl() {
    return !this.closed && Boolean(this.controlSocket) && !this.controlSocket.destroyed;
  }

  writeControl(message) {
    if (!this.hasControl()) throw new Error(diagnostic('scrcpy.23c4ccb179'));
    if (this.controlSocket.writableLength > 64 * 1024) throw new Error(diagnostic('scrcpy.9f978ba98b'));
    if (message.length) this.controlSocket.write(message);
    return { ok: true };
  }

  assertInputEpoch(epoch = this.inputEpoch) {
    if (this.closed || epoch !== this.inputEpoch || this.inputRelease) {
      throw Object.assign(new Error(diagnostic('scrcpy.0dc02e6af8')), { code: 'INPUT_RESET' });
    }
  }

  input(params, epoch = this.inputEpoch) {
    this.assertInputEpoch(epoch);
    if (params?.kind === 'key') return this.writeControl(encodeKeyPress(params.keyCode));
    if (params?.kind === 'text') return this.writeControl(encodeTextInput(params.text));
    throw new Error(diagnostic('scrcpy.016a811270'));
  }

  observeDisplayOutput(data, channel) {
    // Observe only display events. Do not retain verbose stdout, which can
    // contain unrelated device diagnostics. Bound even a malformed long line.
    const text = (this.displayLogBuffers.get(channel) || '') + data.toString();
    const lines = text.split(/\r?\n/);
    this.displayLogBuffers.set(channel, lines.pop().slice(-2048));
    if (this.nativeTouch) {
      const change = lines.map(parseTouchGeometryChange).filter(Boolean).at(-1);
      if (change) this.touchGeometry.invalidate(change);
    }
  }

  async startNativeTouch() {
    // Only managed emulators expose this internal endpoint. USB phones retain
    // scrcpy control and the viewer composites its indicator into captures.
    if (!/^rdf-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}:5555$/.test(this.serial)) return;
    const touch = this.createEmulatorTouch({ serial: this.serial, onFailure: error => {
      if (this.nativeTouch !== touch || this.closed) return;
      this.nativeTouchReady = false;
      if (this.videoConfig) this.videoConfig.nativeTouches = false;
      this.resendConfig();
      console.warn(diagnostic('scrcpy.a56eaf2626', { p0: this.sessionId, p1: error.message }));
    } });
    this.nativeTouch = touch;
    try {
      await touch.prepare();
      const geometry = await this.touchGeometry.get();
      if (this.closed) { await touch.close(); return; }
      touch.setGeometry(geometry);
      if (!touch.isAvailable()) throw new Error(diagnostic('scrcpy.2bdd7d7849'));
      this.nativeTouchReady = true;
      if (this.videoConfig) this.videoConfig.nativeTouches = true;
      this.resendConfig();
    } catch (error) {
      await touch.close();
      if (!this.closed) console.warn(diagnostic('scrcpy.a56eaf2626', { p0: this.sessionId, p1: error.message }));
    }
  }

  nativeInput(params, width, height) {
    if (this.nativeInputPending >= 128) {
      if (params.action === 'move') return Promise.resolve({ ok: true });
      if (params.action === 'down') throw new Error(diagnostic('scrcpy.3116a65615'));
      // Always leave room for releases of already accepted contacts (at most 10).
    }
    const touch = this.nativeTouch;
    const epoch = this.inputEpoch;
    const acceptedAt = this.now();
    const deadline = Math.min(acceptedAt + this.maxInputAgeMs,
      Number.isFinite(params.inputDeadline) ? params.inputDeadline : Infinity);
    this.nativeInputPending++;
    const result = this.nativeInputTail.then(async () => {
      this.assertInputEpoch(epoch);
      if (!this.nativeTouchReady || this.nativeTouch !== touch) throw new Error(diagnostic('scrcpy.d63d0fc4f4'));
      if (params.action === 'down') touch.setGeometry(await this.touchGeometry.get());
      this.assertInputEpoch(epoch);
      if (params.action !== 'up' && this.now() >= deadline) {
        if (params.action === 'move') return { ok: true };
        // Invalidate the entire queued gesture, keeping video and native transport.
        await this.releaseInput('expired');
        throw Object.assign(new Error(diagnostic('scrcpy.3f260c8735')), { code: 'INPUT_EXPIRED' });
      }
      if (!touch.sendTouch({ ...params, width, height })) throw new Error(diagnostic('scrcpy.3273fda15f'));
      return { ok: true };
    });
    this.nativeInputTail = result.catch(async error => {
      if (error.code === 'INPUT_RESET' || error.code === 'INPUT_EXPIRED' || epoch !== this.inputEpoch) return;
      this.nativeTouchReady = false;
      if (this.videoConfig) this.videoConfig.nativeTouches = false;
      await touch?.close();
      if (!this.closed) this.resendConfig();
    }).finally(() => { this.nativeInputPending--; });
    return result;
  }

  touch(params) {
    this.assertInputEpoch();
    if (!this.hasControl()) throw new Error(diagnostic('scrcpy.23c4ccb179'));
    const { width, height } = this.videoConfig || {};
    const message = encodeTouchEvent(params, width, height);
    const pointerId = params.pointerId ?? 0;
    if (params.action === 'down' && this.activePointers.has(pointerId)) throw new Error(diagnostic('scrcpy.67df11dd32'));
    if (params.action !== 'down' && !this.activePointers.has(pointerId)) throw new Error(diagnostic('scrcpy.63622be3f0'));
    const native = this.nativePointers.has(pointerId) ||
      (params.action === 'down' && this.nativeTouchReady && this.activePointers.size === this.nativePointers.size);
    const result = native ? this.nativeInput(params, width, height) : this.writeControl(message);
    if (!native && params.action !== 'up') this.scrcpyPointers.set(pointerId, { ...params, width, height });
    if (params.action === 'down') {
      this.activePointers.add(pointerId);
      if (native) this.nativePointers.add(pointerId);
    } else if (params.action === 'up') {
      this.activePointers.delete(pointerId);
      this.nativePointers.delete(pointerId);
      this.scrcpyPointers.delete(pointerId);
    }
    return result;
  }

  releaseInput(reason = 'disconnect') {
    if (this.inputRelease) return this.inputRelease;
    this.inputEpoch++;
    this.activePointers.clear();
    this.nativePointers.clear();
    const contacts = [...this.scrcpyPointers];
    this.scrcpyPointers.clear();
    // Release on the transport that accepted down. A lost acknowledgement must
    // never cause another down/up to be replayed over the other transport.
    for (const [pointerId, point] of contacts) {
      if (!this.hasControl()) break;
      try {
        this.controlSocket.write(encodeTouchEvent({ ...point, action: 'up', pointerId }, point.width, point.height));
      } catch { break; }
    }
    this.inputRelease = Promise.resolve(this.nativeTouch?.releaseInput()).then(() => ({ released: true }))
      .finally(() => { this.inputRelease = null; });
    return this.inputRelease;
  }

  fail(error) {
    if (this.closed) return;
    this.lastError = error;
    void this.close().catch(() => {});
    this.onFailure?.(error);
  }

  clearKeyframeProbe() {
    clearTimeout(this.keyframeProbe);
    this.keyframeProbe = undefined;
  }

  requestKeyframe(probe = false) {
    const now = Date.now();
    if (this.closed || !this.controlSocket || this.controlSocket.destroyed || now - this.lastVideoResetAt < 1000) return false;
    this.controlSocket.write(RESET_VIDEO_CONTROL_MESSAGE);
    this.lastVideoResetAt = now;
    if (probe && !this.keyframeProbe) {
      this.keyframeProbe = setTimeout(() => this.fail(new Error(diagnostic('scrcpy.keyframeTimeout'))), KEYFRAME_PROBE_TIMEOUT_MS);
      this.keyframeProbe.unref();
    }
    return true;
  }

  resendConfig(probe = false) {
    if (this.videoConfig?.data) this.emit({ ...this.videoConfig, sessionId: this.sessionId });
    if (this.audioEnabled && this.audioConfig) this.emit({ ...this.audioConfig, sessionId: this.sessionId });
    // A new viewer may join while Android is idle, when scrcpy emits no frames.
    // Ask the running encoder for a fresh keyframe so the viewer paints immediately.
    this.requestKeyframe(probe);
  }

  close() {
    // Socket failures start cleanup asynchronously. A concurrent stop must
    // join that same cleanup before the device can be released or reused.
    return this.closing ??= this.releaseResources();
  }

  async releaseResources() {
    if (this.closed) return;
    const released = this.releaseInput('close');
    this.closed = true;
    this.clearKeyframeProbe();
    this.touchGeometry.close();
    this.displayLogBuffers.clear();
    this.inputAbort.abort(new Error(diagnostic('scrcpy.5eab189f21')));
    await released.catch(() => {});
    this.nativeTouchReady = false;
    this.nativePointers.clear();
    await this.nativeTouch?.close();
    this.videoSocket?.destroy();
    this.audioSocket?.destroy();
    this.controlSocket?.destroy();
    this.activePointers.clear();
    this.process?.kill('SIGTERM');
    const cleanup = [];
    if (this.port) cleanup.push(this.adb.run(this.serial, ['forward', '--remove', `tcp:${this.port}`], { timeoutMs: 5000 }));
    if (this.deviceServerPath) cleanup.push(this.adb.run(this.serial, ['shell', 'rm', '-f', this.deviceServerPath], { timeoutMs: 5000 }));
    await Promise.allSettled(cleanup);
  }
}

export class StreamManager {
  constructor({ adb, serverPath, emit, canEmitVideo = () => true, screenshotIntervalMs = 800,
    scrcpyRetryIntervalMs = 5000, createScrcpyStream = options => new ScrcpyStream(options),
    createNativeStream = null, createNativeAudioStream = null,
    createEmulatorAudioStream = options => new EmulatorAudioStream(options) }) {
    this.adb = adb;
    this.serverPath = serverPath;
    this.emit = emit;
    this.canEmitVideo = canEmitVideo;
    this.screenshotIntervalMs = screenshotIntervalMs;
    this.scrcpyRetryIntervalMs = scrcpyRetryIntervalMs;
    this.createScrcpyStream = createScrcpyStream;
    this.createNativeStream = createNativeStream;
    this.createNativeAudioStream = createNativeAudioStream;
    this.createEmulatorAudioStream = createEmulatorAudioStream;
    this.streams = new Map();
    this.stopping = new Map();
    this.audio = new Map();
    this.emulatorAudio = new Map();
  }

  async start(sessionId, serial, { captureDisplay = false } = {}) {
    const existing = this.streams.get(sessionId);
    if (existing?.starting) return existing.ready;
    if (existing) {
      existing.resendConfig?.(true);
      this.emulatorAudio.get(sessionId)?.resendConfig();
      if (!isControlStream(existing)) this.scheduleScrcpyRetry(sessionId, serial, existing);
      return { mode: existing.mode ?? (existing instanceof ScrcpyStream ? 'scrcpy' : 'screenshots') };
    }
    // Track startup before the first await so disconnect/stop can see it and
    // concurrent viewers share the same candidate. Cleanup waits for startup
    // to settle, including resources acquired after a stop request.
    const controller = new AbortController();
    const startup = { serial, starting: true, closed: false, signal: controller.signal,
      close: async () => {
        startup.closed = true;
        controller.abort();
        if (startup.candidate?.mode === 'emulator-rtc') await startup.candidate.close();
        await startup.ready?.catch(() => {});
      } };
    this.streams.set(sessionId, startup);
    const startCapture = () => {
      if (startup.closed) throw new Error(diagnostic('scrcpy.6431866ac8'));
      return !captureDisplay && this.createNativeStream && /^rdf-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}:5555$/.test(serial)
        ? this.tryNative(sessionId, serial, startup) : this.tryScrcpy(sessionId, serial, null, startup);
    };
    const stopping = this.stopping.get(sessionId);
    startup.ready = stopping ? stopping.then(startCapture) : startCapture();
    return startup.ready;
  }

  async tryNative(sessionId, serial, startup) {
    const native = this.createNativeStream({ sessionId, serial, audioEnabled: this.audio.get(sessionId) || false,
      canEmitVideo: this.canEmitVideo,
      emit: event => { if (this.streams.get(sessionId) === native || (!startup.closed && this.streams.get(sessionId) === startup)) this.emit(event); },
      onFailure: error => {
        if (this.streams.get(sessionId) !== native) return;
        console.warn(diagnostic('native.rtc.fallback', { p0: sessionId, p1: error.message }));
        void this.switchNativeToDisplay(sessionId, serial, native).catch(() => {});
      }
    });
    startup.candidate = native;
    try {
      await native.start();
      if (startup.closed || this.streams.get(sessionId) !== startup) throw new Error(diagnostic('scrcpy.6431866ac8'));
      if (native.closed) throw native.lastError || new Error(diagnostic('native.rtc.closed'));
      this.streams.set(sessionId, native);
      native.selectAudioSource?.();
      if (native.audioAvailable) await this.closeEmulatorAudio(sessionId);
      else if (this.audio.get(sessionId)) void this.restoreEmulatorAudio(sessionId, serial, native);
      return { mode: 'emulator-rtc', audioCodec: native.audioAvailable ? 'opus' : null };
    } catch (error) {
      await native.close();
      if (startup.closed || this.streams.get(sessionId) !== startup) throw error;
      console.warn(diagnostic('native.rtc.fallback', { p0: sessionId, p1: error.message }));
      return this.tryScrcpy(sessionId, serial, null, startup);
    }
  }

  switchNativeToDisplay(sessionId, serial, native) {
    const controller = new AbortController();
    const owner = { serial, starting: true, closed: false, signal: controller.signal, close: async () => {
      owner.closed = true;
      controller.abort();
      await owner.ready.catch(() => {});
    } };
    this.streams.set(sessionId, owner);
    owner.ready = native.close().then(() => this.tryScrcpy(sessionId, serial, null, owner));
    return owner.ready;
  }

  async captureRotatedDisplay(sessionId, serial) {
    const current = this.streams.get(sessionId);
    if (!current || current.serial !== serial) return;
    if (current.starting) await current.ready;
    const native = current.starting ? current.candidate : current;
    // A disconnected viewer must not restart capture while its rotation finishes.
    if (native?.mode === 'emulator-rtc' && this.streams.get(sessionId) === native) {
      await this.switchNativeToDisplay(sessionId, serial, native);
    }
  }

  scheduleScrcpyRetry(sessionId, serial, fallback) {
    if (fallback.closed || fallback.retryTimer || fallback.retryTask || this.streams.get(sessionId) !== fallback) return;
    fallback.retryTimer = setTimeout(() => {
      fallback.retryTimer = null;
      if (fallback.closed || this.streams.get(sessionId) !== fallback) return;
      fallback.retryTask = this.tryScrcpy(sessionId, serial, fallback).catch(error => {
        console.warn(diagnostic('scrcpy.beae354028', { p0: sessionId, p1: error.message }));
      }).finally(() => {
        fallback.retryTask = null;
        this.scheduleScrcpyRetry(sessionId, serial, fallback);
      });
    }, this.scrcpyRetryIntervalMs);
    fallback.retryTimer.unref?.();
  }

  async tryScrcpy(sessionId, serial, fallback = null, startup = null) {
    const owner = fallback || startup;
    const cancelled = () => {
      if (!owner || (!owner.closed && this.streams.get(sessionId) === owner)) return false;
      if (startup) throw new Error(diagnostic('scrcpy.6431866ac8'));
      return true;
    };
    const makeStream = (audioCodec, maxFps) => {
      const scrcpy = this.createScrcpyStream({ sessionId, serial, adb: this.adb, serverPath: this.serverPath,
        emit: event => {
          if (this.streams.get(sessionId) === scrcpy ||
              (startup && !startup.closed && this.streams.get(sessionId) === startup)) this.emit(event);
        },
        canEmitVideo: this.canEmitVideo, audioCodec, maxFps,
        onAudioFailure: () => {
          void this.restoreEmulatorAudio(sessionId, serial, scrcpy);
        },
        audioEnabled: this.audio.get(sessionId) || false, onFailure: (error) => {
          if (this.streams.get(sessionId) !== scrcpy) return;
          console.warn(diagnostic('scrcpy.fadeeda20f', { p0: sessionId, p1: error.message }));
          // A socket failure can begin async forward/JAR cleanup before the
          // viewer disconnects. The replacement inherits that cleanup.
          const replacement = this.screenshotStream(sessionId, serial, scrcpy.closing);
          if (scrcpy.maxFps === HIGH_SCRCPY_FPS) replacement.maxFps = DEFAULT_SCRCPY_FPS;
          this.streams.set(sessionId, replacement);
          this.scheduleScrcpyRetry(sessionId, serial, replacement);
          if (this.audio.get(sessionId) && !this.emulatorAudio.has(sessionId)) {
            void this.restoreEmulatorAudio(sessionId, serial, replacement);
          }
        } });
      return scrcpy;
    };
    let failure;
    let codec = 'opus';
    let maxFps = fallback?.maxFps;
    for (;;) {
      if (cancelled()) return { mode: 'screenshots' };
      const scrcpy = makeStream(codec, maxFps);
      if (startup) startup.candidate = scrcpy;
      try {
        await scrcpy.start({ signal: owner?.signal });
        // A successful retry owns this task. Retire only the PNG loop here,
        // never await fallback.close() from the retry itself.
        if (fallback && !scrcpy.closed) await fallback.retire();
        if (scrcpy.closed) throw scrcpy.lastError || new Error(diagnostic('scrcpy.03bf10da46'));
        if (cancelled()) {
          await scrcpy.close();
          return { mode: 'screenshots' };
        }
        if (fallback) fallback.closed = true;
        this.streams.set(sessionId, scrcpy);
        if (fallback) {
          console.log(diagnostic('scrcpy.f99b364423', { p0: sessionId }));
          scrcpy.resendConfig();
        } else console.log(diagnostic('scrcpy.36db2f1033', { p0: sessionId }));
        if (scrcpy.audioAvailable) await this.closeEmulatorAudio(sessionId);
        else if (this.audio.get(sessionId)) void this.restoreEmulatorAudio(sessionId, serial, scrcpy);
        return { mode: 'scrcpy', audioCodec: scrcpy.audioAvailable ? codec : null };
      } catch (error) {
        await scrcpy.close();
        failure = error;
        if (cancelled()) return { mode: 'screenshots' };
        // A socket may fail while the last PNG is being cancelled. Its
        // aborted capture loop cannot be reused for another recovery.
        if (fallback?.signal.aborted) break;
        if (codec === 'opus' && shouldRetryAac(error)) {
          console.warn(diagnostic('scrcpy.ad803193a1', { p0: sessionId }));
          codec = 'aac';
          maxFps = scrcpy.maxFps ?? maxFps;
          continue;
        }
        if (scrcpy.maxFps === HIGH_SCRCPY_FPS && maxFps !== DEFAULT_SCRCPY_FPS) {
          maxFps = DEFAULT_SCRCPY_FPS;
          continue;
        }
        break;
      }
    }
    if (cancelled()) return { mode: 'screenshots' };
    if (fallback?.signal.aborted) fallback.closed = true;
    const activeFallback = fallback && !fallback.closed ? fallback : this.screenshotStream(sessionId, serial);
    activeFallback.maxFps = maxFps;
    this.streams.set(sessionId, activeFallback);
    this.scheduleScrcpyRetry(sessionId, serial, activeFallback);
    if (this.audio.get(sessionId) && !this.emulatorAudio.has(sessionId)) {
      void this.restoreEmulatorAudio(sessionId, serial, activeFallback);
    }
    console.warn(diagnostic('scrcpy.fbb2bce1da', { p0: sessionId, p1: failure?.message || 'unknown error' }));
    return { mode: 'screenshots', reason: failure?.message || diagnostic('scrcpy.3e4443e522') };
  }

  screenshotStream(sessionId, serial, previousCleanup) {
    const controller = new AbortController();
    const { signal } = controller;
    const state = { closed: false, serial, signal, retryTimer: null, retryTask: null,
      retire: () => {
        clearTimeout(state.retryTimer);
        state.retryTimer = null;
        controller.abort();
        return Promise.all([state.captureTask, previousCleanup]);
      },
      close: async () => {
        state.closed = true;
        await Promise.all([state.retire(), state.retryTask]);
      },
      resendConfig: () => {} };
    const loop = async () => {
      while (!signal.aborted) {
        try {
          const frame = await this.adb.screenshot(serial, { signal });
          if (!signal.aborted) this.emit({ ...frame, sessionId });
        }
        catch (error) { if (!signal.aborted) console.warn(diagnostic('scrcpy.2d11539698', { p0: sessionId, p1: error.message })); }
        if (!signal.aborted) await delay(this.screenshotIntervalMs, undefined, { signal }).catch(() => {});
      }
    };
    state.captureTask = loop();
    return state;
  }

  closeEmulatorAudio(sessionId) {
    const audio = this.emulatorAudio.get(sessionId);
    this.emulatorAudio.delete(sessionId);
    return audio?.close();
  }

  async startEmulatorAudio(sessionId, serial, stream) {
    if (this.streams.get(sessionId) !== stream) throw new Error(diagnostic('scrcpy.cffa58ec97'));
    let audio = this.emulatorAudio.get(sessionId);
    if (!audio) {
      const createAudio = stream.mode === 'emulator-rtc' && this.createNativeAudioStream ? this.createNativeAudioStream : this.createEmulatorAudioStream;
      audio = createAudio({
        sessionId, serial, emit: event => this.emit(event),
        onFailure: error => {
          if (this.emulatorAudio.get(sessionId) !== audio) return;
          this.emulatorAudio.delete(sessionId);
          audio.close();
          console.warn(diagnostic('scrcpy.10fb4c79db', { p0: sessionId, p1: error.message }));
          if (this.audio.get(sessionId)) {
            this.audio.set(sessionId, false);
            this.emit({ type: 'audio-unavailable', sessionId });
          }
        },
      });
      this.emulatorAudio.set(sessionId, audio);
      audio.ready = audio.start().catch(error => {
        if (this.emulatorAudio.get(sessionId) === audio) this.emulatorAudio.delete(sessionId);
        audio.close();
        throw error;
      });
    }
    await audio.ready;
    if (this.streams.get(sessionId) !== stream || this.emulatorAudio.get(sessionId) !== audio) {
      audio.close();
      throw new Error(diagnostic('scrcpy.cffa58ec97'));
    }
    return audio;
  }

  async restoreEmulatorAudio(sessionId, serial, stream) {
    if (!this.audio.get(sessionId) || this.streams.get(sessionId) !== stream) return;
    try {
      const audio = await this.startEmulatorAudio(sessionId, serial, stream);
      if (this.audio.get(sessionId) && this.streams.get(sessionId) === stream) audio.setEnabled(true);
    } catch (error) {
      if (this.streams.get(sessionId) !== stream) return;
      console.warn(diagnostic('scrcpy.e77f760aa5', { p0: sessionId, p1: error.message }));
      this.audio.set(sessionId, false);
      this.emit({ type: 'audio-unavailable', sessionId });
    }
  }

  async setAudio(sessionId, enabled) {
    const stream = this.streams.get(sessionId);
    if (enabled && !stream) throw new Error(diagnostic('scrcpy.a44b2fc426'));
    if (enabled && isControlStream(stream) && stream.audioAvailable) {
      await this.closeEmulatorAudio(sessionId);
      stream.setAudio(true);
      this.audio.set(sessionId, true);
      return { enabled: true, available: true, codec: stream.audioCodec };
    }
    if (enabled) {
      const audio = await this.startEmulatorAudio(sessionId, stream.serial, stream);
      audio.setEnabled(true);
      this.audio.set(sessionId, true);
      return { enabled: true, available: true, codec: audio.codec || 'pcm-s16le' };
    }
    this.audio.set(sessionId, false);
    stream?.setAudio?.(false);
    await this.closeEmulatorAudio(sessionId);
    return { enabled: false, available: isControlStream(stream) && stream.audioAvailable };
  }

  controlStream(sessionId, serial, { release = false } = {}) {
    const current = this.streams.get(sessionId);
    // Video can arrive while start() is still probing optional audio. Keep the
    // startup owner for cancellation, but expose its already-open control socket
    // so the first visible-frame input never falls into the slow ADB queue.
    const stream = current?.starting && !current.closed ? current.candidate : current;
    if (!isControlStream(stream) || (serial && stream.serial !== serial)) return null;
    if (current?.starting && !release && !stream.hasControl()) return null;
    return stream;
  }

  touch(sessionId, serial, params) {
    const stream = this.controlStream(sessionId, serial);
    if (!isControlStream(stream) || stream.serial !== serial) {
      throw new Error(diagnostic('scrcpy.d3457cf7f5'));
    }
    return stream.touch(params);
  }

  realtimeInput(sessionId, serial, params) {
    const stream = this.controlStream(sessionId, serial);
    if ((params?.kind === 'key' || params?.kind === 'text') &&
        isControlStream(stream) && stream.serial === serial && stream.hasControl() && (stream.canInput?.(params) ?? true)) {
      // Capture this exact stream before bypassing the session command queue.
      // A later close must fail here, never run a slow adb fallback outside it.
      const epoch = stream.inputEpoch;
      return () => stream.input(params, epoch);
    }
    return null;
  }

  input(sessionId, serial, params) {
    if (params?.kind === 'touch') return this.touch(sessionId, serial, params);
    const realtime = this.realtimeInput(sessionId, serial, params);
    if (realtime) return realtime();
    const native = this.controlStream(sessionId, serial);
    if (native?.mode === 'emulator-rtc' && native.hasControl() && native.canInput(params)) return native.input(params);
    // Screenshot mode and non-streaming API clients still use adb. Legacy
    // tap/swipe coordinates refer to the device, not the downscaled video.
    // Never fall back after a write failure: input might already be delivered.
    return this.adb.input(serial, params);
  }

  async releaseInput(sessionId, serial, reason = 'disconnect') {
    // A broken control socket must not prevent native-pointer cleanup.
    const stream = this.controlStream(sessionId, serial, { release: true });
    if (!isControlStream(stream) || (serial && stream.serial !== serial)) return { released: false };
    return stream.releaseInput(reason);
  }

  requestKeyframe(sessionId, serial) {
    const stream = this.controlStream(sessionId, serial);
    if (!isControlStream(stream) || stream.serial !== serial) return { requested: false };
    return { requested: stream.requestKeyframe(true) };
  }

  async stop(sessionId) {
    const stream = this.streams.get(sessionId);
    const previous = this.stopping.get(sessionId);
    if (previous && !stream) return previous;
    this.streams.delete(sessionId);
    const cleanup = Promise.all([this.closeEmulatorAudio(sessionId), stream?.close()]).then(() => {});
    this.stopping.set(sessionId, cleanup);
    try { await cleanup; }
    finally { if (this.stopping.get(sessionId) === cleanup) this.stopping.delete(sessionId); }
  }

  async dispose(sessionId) {
    await this.stop(sessionId);
    this.audio.delete(sessionId);
  }
}
