import { diagnostic } from './diagnostics.mjs';
import {
  DEFAULT_SCRCPY_FPS, RESET_VIDEO_CONTROL_MESSAGE, scrcpyDisplayInfo, scrcpyServerArgs, scrcpyControlArgs,
  parseAudioCodecHeader,
} from './scrcpy-protocol.mjs';
import { openScrcpyChannels, within } from './scrcpy-sockets.mjs';
import { ScrcpyMedia } from './scrcpy-media.mjs';
import { spawn } from 'node:child_process';
import { access } from 'node:fs/promises';
import crypto from 'node:crypto';
import { ScrcpyControl } from './scrcpy-control.mjs';

export { isManagedEmulatorSerial } from './scrcpy-control.mjs';

const KEYFRAME_PROBE_TIMEOUT_MS = 4000;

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
    createEmulatorTouch, maxInputAgeMs = 500, now = Date.now }) {
    this.sessionId = sessionId;
    this.serial = serial;
    this.adb = adb;
    this.serverPath = serverPath;
    this.emit = emit;
    this.audioCodec = audioCodec;
    if (controlOnly && (audioOnly || audioEnabled)) throw new Error(diagnostic('native.rtc.input'));
    this.controlOnly = controlOnly;
    this.audioOnly = audioOnly;
    this.maxFps = maxFps;
    this.streamMaxSize = streamMaxSize;
    this.predictSd = predictSd;
    this.createProcess = createProcess;
    this.closed = false;
    this.audioAvailable = false;
    this.lastError = null;
    this.processLog = '';
    this.onFailure = onFailure;
    this.onAudioFailure = onAudioFailure;
    this.lastVideoResetAt = 0;
    this.inputAbort = new AbortController();
    this.media = new ScrcpyMedia({
      sessionId, emit, canEmitVideo, rawVideo, audioCodec, audioEnabled,
      displayChanged: () => this.control.displayChanged(),
      keyframe: () => this.clearKeyframeProbe(),
      resetVideo: () => this.requestKeyframe(),
    });
    this.control = new ScrcpyControl({
      sessionId, serial, adb, controlOnly, now, maxInputAgeMs, createEmulatorTouch,
      signal: this.inputAbort.signal, media: this.media,
      onFailure: error => this.fail(error),
      resendConfig: () => this.resendConfig(),
    });
  }

  async start({ signal } = {}) {
    this.inputAbort.signal.throwIfAborted();
    signal?.throwIfAborted();
    // Concurrent viewers share one acquisition. Otherwise a second forward
    // can overwrite the first port before close() has a chance to release it.
    return this.startup ??= this.startOnce(signal);
  }

  async startOnce(signal) {
    const startup = signal ? AbortSignal.any([signal, this.inputAbort.signal]) : this.inputAbort.signal;
    startup.throwIfAborted();
    // Keep acquisition separate from error cleanup. A concurrent close must
    // join a late ADB port allocation without waiting for itself.
    this.opening = this.open(startup);
    try {
      await this.opening;
      startup.throwIfAborted();
    } catch (error) {
      const log = this.processLog.trim();
      await this.close();
      // AbortSignal can reject with a DOMException whose code is read-only.
      if (!log || signal?.aborted) throw this.lastError || error;
      const failure = new Error(diagnostic('scrcpy.0637a47544', { p0: error?.message ?? String(error), p1: log }));
      if (error?.code) failure.code = error.code;
      throw failure;
    } finally {
      this.opening = undefined;
    }
  }

  async open(signal) {
    await access(this.serverPath);
    signal.throwIfAborted();
    await this.adb.connect(this.serial, { signal });
    signal.throwIfAborted();
    let display;
    if (!this.audioOnly && !this.controlOnly) {
      // Reuse the refresh probe. A forced 60 FPS retry must keep its FPS cap.
      if (this.maxFps == null || this.predictSd) display = await detectScrcpyDisplay(this.adb, this.serial, signal);
      this.maxFps ??= display.fps;
      signal.throwIfAborted();
      void this.startNativeTouch();
    }
    this.scid = crypto.randomBytes(4).readUInt32BE(0) & 0x7fffffff;
    this.deviceServerPath = `/data/local/tmp/rdf-scrcpy-${this.scid.toString(16).padStart(8, '0')}.jar`;
    const pushed = await this.adb.run(this.serial, ['push', this.serverPath, this.deviceServerPath], { timeoutMs: 30000, signal });
    if (pushed.exitCode !== 0) throw new Error(pushed.stderr || diagnostic('scrcpy.8022712e6a'));
    signal.throwIfAborted();
    // Let forward return its assigned port even when cancelled so close() can remove it.
    const socketName = `localabstract:scrcpy_${this.scid.toString(16).padStart(8, '0')}`;
    const forwarded = await this.adb.run(this.serial, ['forward', 'tcp:0', socketName], { timeoutMs: 10000 });
    if (forwarded.exitCode !== 0) throw new Error(forwarded.stderr || diagnostic('scrcpy.ce97c9716d'));
    const port = Number(forwarded.stdout.trim());
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(diagnostic('scrcpy.7ff723e956'));
    this.port = port;
    signal.throwIfAborted();
    const args = this.controlOnly ? scrcpyControlArgs(this.serial, this.deviceServerPath, this.scid) :
      scrcpyServerArgs(this.serial, this.deviceServerPath, this.scid, this.audioCodec, this.audioOnly,
        this.maxFps, this.streamMaxSize, this.predictSd ? display : undefined);
    this.launchServer(args);
    const { video, audio, control } = await openScrcpyChannels(this.port, this, signal);
    this.videoSocket = video?.socket;
    this.audioSocket = audio?.socket;
    if (control) this.bindControl(control.socket, control);
    signal.throwIfAborted();
    if (this.controlOnly) {
      if (!this.hasControl()) throw new Error(diagnostic('scrcpy.23c4ccb179'));
      return;
    }
    if (video) {
      const codec = (await within(video.read(4), 10000, 'scrcpy video header', signal)).toString('ascii');
      if (codec !== 'h264') throw new Error(diagnostic('scrcpy.a5c4b439f4', { p0: codec }));
      this.videoTask = this.readVideo(video);
      this.videoTask.catch(error => this.fail(error));
    }
    await this.openAudio(audio, signal);
    if (this.audioOnly && !this.audioAvailable) throw this.lastError || new Error(diagnostic('scrcpy.f7034c1bc1'));
    if (this.closed) throw this.lastError || new Error(diagnostic('scrcpy.03bf10da46'));
  }

  discardAudio(reader) {
    this.audioAvailable = false;
    this.audioSocket = undefined;
    this.media.audioConfig = null;
    reader.dispose();
  }

  async openAudio(reader, signal) {
    try {
      const header = await within(reader.read(4), 5000, 'scrcpy audio header', signal);
      signal.throwIfAborted();
      const audio = parseAudioCodecHeader(header, this.audioCodec);
      if (!audio.available) {
        this.discardAudio(reader);
        console.warn(diagnostic('scrcpy.55a865acea', { p0: this.sessionId }));
        return;
      }
      this.audioAvailable = true;
      this.audioTask = this.readAudio(reader);
      this.audioTask.catch(error => {
        this.discardAudio(reader);
        if (this.closed) return;
        this.lastError = error;
        if (this.audioEnabled) {
          this.setAudio(false);
          this.onAudioFailure?.();
        }
      });
    } catch (error) {
      this.discardAudio(reader);
      if (signal.aborted || error.code === 'SCRCPY_AUDIO_CODEC_ERROR') throw error;
      console.warn(diagnostic('scrcpy.e41ec2ac4e', { p0: this.sessionId, p1: error.message }));
    }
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

  get videoConfig() { return this.media.videoConfig; }
  set videoConfig(value) { this.media.videoConfig = value; }
  get videoNeedsKeyframe() { return this.media.videoNeedsKeyframe; }
  get audioEnabled() { return this.media.audioEnabled; }

  readVideo(reader) { return this.media.readVideo(reader); }
  readAudio(reader) { return this.media.readAudio(reader); }
  forwardVideoFrame(flags, data) { this.media.forwardVideoFrame(flags, data); }

  setAudio(enabled) {
    if (enabled && (!this.audioAvailable || this.closed)) throw new Error(diagnostic('scrcpy.f7034c1bc1'));
    this.media.setAudio(enabled);
  }

  // The stream is still the public API for StreamManager and control-only users.
  get inputEpoch() { return this.control.inputEpoch; }
  get controlSocket() { return this.control.controlSocket; }
  set controlSocket(socket) { this.control.controlSocket = socket; }
  get nativeTouchReady() { return this.control.nativeTouchReady; }
  get nativeTouch() { return this.control.nativeTouch; }
  set nativeTouch(touch) { this.control.nativeTouch = touch; }

  bindControl(socket, reader) { this.control.bindControl(socket, reader); }
  hasControl() { return !this.closed && this.control.hasControl(); }
  input(params, epoch) { return this.control.input(params, epoch); }
  touch(params) { return this.control.touch(params); }
  releaseInput(reason) { return this.control.releaseInput(reason); }
  async startNativeTouch() {
    try { await this.control.startNativeTouch(); }
    catch (error) {
      // The scrcpy socket is still usable if the optional native controller fails.
      if (!this.closed) console.warn(diagnostic('scrcpy.a56eaf2626', { p0: this.sessionId, p1: error.message }));
    }
  }
  observeDisplayOutput(data, channel) { this.control.observeDisplayOutput(data, channel); }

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
    this.media.resendConfig();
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
    this.media.close();
    this.clearKeyframeProbe();
    this.inputAbort.abort(new Error(diagnostic('scrcpy.5eab189f21')));
    await Promise.allSettled([released, this.opening]);
    try {
      await this.control.close();
    } finally {
      this.videoSocket?.destroy();
      this.audioSocket?.destroy();
      this.process?.kill('SIGTERM');
      const cleanup = [];
      const remove = async args => this.adb.run(this.serial, args, { timeoutMs: 5000 });
      if (this.port) cleanup.push(remove(['forward', '--remove', 'tcp:' + this.port]));
      if (this.deviceServerPath) cleanup.push(remove(['shell', 'rm', '-f', this.deviceServerPath]));
      await Promise.allSettled(cleanup);
    }
  }
}
