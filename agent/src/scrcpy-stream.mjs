import { diagnostic } from './diagnostics.mjs';
import {
  DEFAULT_SCRCPY_FPS, RESET_VIDEO_CONTROL_MESSAGE, scrcpyDisplayInfo, scrcpyServerArgs, scrcpyControlArgs,
  SocketReader, parseMediaHeader, parseAudioCodecHeader, encodeTouchEvent, encodeKeyPress,
  encodeLiveText, connectPort, within, connectVideoPortWithHandshake,
} from './scrcpy-protocol.mjs';
import { spawn } from 'node:child_process';
import { access } from 'node:fs/promises';
import crypto from 'node:crypto';
import { EmulatorTouchController } from './emulator-touch.mjs';
import { TouchGeometryCache, parseTouchGeometryChange } from './touch-geometry.mjs';

const KEYFRAME_PROBE_TIMEOUT_MS = 4000;
const PASTE_RECEIPT_BYTES = 9;
const PASTE_TIMEOUT_MS = 800;
export const isManagedEmulatorSerial = serial => /^rdf-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}:5555$/.test(serial);

async function detectScrcpyDisplay(adb, serial, signal) {
  for (const command of [['shell', 'cmd', 'display', 'get-displays'], ['shell', 'dumpsys', 'display']]) {
    signal?.throwIfAborted();
    const result = await adb.run(serial, command, { timeoutMs: 2000, maxOutputBytes: 512 * 1024, signal }).catch(() => null);
    if (result?.exitCode !== 0) continue;
    const display = scrcpyDisplayInfo(result.stdout);
    if (display) return display;
  }
  return { fps: DEFAULT_SCRCPY_FPS };
}

export class ScrcpyStream {
  constructor({ sessionId, serial, adb, serverPath, emit, canEmitVideo = () => true, rawVideo = false,
    audioEnabled = false, audioCodec = 'opus', audioOnly = false, controlOnly = false, maxFps, streamMaxSize, predictSd = false, onFailure, onAudioFailure, createProcess = spawn,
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
    if (controlOnly && (audioOnly || audioEnabled)) throw new Error(diagnostic('native.rtc.input'));
    this.controlOnly = controlOnly;
    this.audioOnly = audioOnly;
    this.maxFps = maxFps;
    this.streamMaxSize = streamMaxSize;
    this.predictSd = predictSd;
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
    let display;
    if (!this.audioOnly && !this.controlOnly) {
      // Reuse the refresh probe. A forced 60 FPS retry must keep its FPS cap.
      if (this.maxFps == null || this.predictSd) display = await detectScrcpyDisplay(this.adb, this.serial, signal);
      this.maxFps ??= display.fps;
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
    const port = Number(forwarded.stdout.trim());
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(diagnostic('scrcpy.7ff723e956'));
    this.port = port;
    signal?.throwIfAborted();
    const args = this.controlOnly ? scrcpyControlArgs(this.serial, this.deviceServerPath, this.scid) :
      scrcpyServerArgs(this.serial, this.deviceServerPath, this.scid, this.audioCodec, this.audioOnly,
        this.maxFps, this.streamMaxSize, this.predictSd ? display : undefined);
    this.launchServer(args);
    try {
      const first = await connectVideoPortWithHandshake(this.port, this.controlOnly ? 3000 : undefined);
      if (this.controlOnly) {
        this.bindControl(first.socket, first.reader);
        signal?.throwIfAborted();
        if (!this.hasControl()) throw new Error(diagnostic('scrcpy.23c4ccb179'));
        return;
      }
      let audioReader;
      if (this.audioOnly) {
        this.audioSocket = first.socket;
        audioReader = first.reader;
      } else {
        this.videoSocket = first.socket;
        this.audioSocket = await connectPort(this.port);
        // Forward mode accepts video, audio and control in this order.
        this.bindControl(await connectPort(this.port));
        const videoReader = first.reader;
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

  bindControl(socket, reader = new SocketReader(socket)) {
    this.controlSocket = socket;
    // Clipboard autosync is off. Only one fixed-size receipt is expected.
    reader.maxBufferBytes = PASTE_RECEIPT_BYTES;
    this.controlReader = reader;
    this.pasteSequence = 0n;
    socket.once('error', error => this.fail(error));
    socket.once('close', () => this.fail(new Error(diagnostic('scrcpy.385c12e8ca'))));
  }

  launchServer(args) {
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
    const pending = this.nativeTouch?.pendingTouches?.();
    if (pending) return pending.then(() => {
      this.assertInputEpoch(epoch);
      if (this.now() >= params.inputDeadline) {
        throw Object.assign(new Error(diagnostic('scrcpy.3f260c8735')), { code: 'INPUT_EXPIRED' });
      }
      return this.writeKeyboard(params);
    });
    return this.writeKeyboard(params);
  }

  writeKeyboard(params) {
    if (params?.kind === 'key') return this.writeControl(encodeKeyPress(params.keyCode));
    if (params?.kind !== 'text') throw new Error(diagnostic('scrcpy.016a811270'));
    const sequence = (this.pasteSequence ?? 0n) + 1n;
    const message = encodeLiveText(params.text, sequence);
    if (message[0] !== 9) return this.writeControl(message);
    if (!this.controlReader) throw new Error(diagnostic('scrcpy.23c4ccb179'));
    if (this.pastePending) throw new Error(diagnostic('scrcpy.9f978ba98b'));
    this.pasteSequence = sequence;
    this.writeControl(message);
    return this.confirmPaste(sequence);
  }

  async confirmPaste(sequence) {
    // The device has dispatched KEYCODE_PASTE. The app can consume the clip
    // later, so InputText starts its guard interval only after this receipt.
    this.pastePending = true;
    try {
      const ack = await within(this.controlReader.read(PASTE_RECEIPT_BYTES), PASTE_TIMEOUT_MS, 'scrcpy paste');
      if (ack[0] !== 1 || ack.readBigUInt64BE(1) !== sequence) throw new Error(diagnostic('scrcpy.pasteAck'));
      return { ok: true };
    } catch (error) {
      // Retire this socket. A late reply cannot confirm another key, and
      // the original paste may have succeeded so it must never be replayed.
      this.controlSocket.destroy();
      throw error;
    } finally {
      this.pastePending = false;
    }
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
    if (!isManagedEmulatorSerial(this.serial)) return;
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
      // A pure touchscreen event via the existing control socket avoids
      // triggering stylus handwriting on a virtual pen/finger digitizer.
      if (geometry.combinedStylus) {
        this.nativeTouch = null;
        await touch.close();
        return;
      }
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
    // Without video, scrcpy injects logical display coordinates directly.
    const { width, height } = this.controlOnly ? params : this.videoConfig || {};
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
    if (this.closed || this.controlOnly || !this.controlSocket || this.controlSocket.destroyed || now - this.lastVideoResetAt < 1000) return false;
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
