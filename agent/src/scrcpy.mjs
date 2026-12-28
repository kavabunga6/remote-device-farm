import { setTimeout as delay } from 'node:timers/promises';
import { diagnostic } from './diagnostics.mjs';
import { EmulatorAudioStream } from './emulator-audio.mjs';
import { ScrcpyStream, isManagedEmulatorSerial } from './scrcpy-stream.mjs';
import { DEFAULT_SCRCPY_FPS, HIGH_SCRCPY_FPS, shouldRetryAac } from './scrcpy-protocol.mjs';

// Keep the original entry point for stream users and protocol helpers.
export { ScrcpyStream };
export {
  scrcpyServerArgs, SocketReader, parseMediaHeader, parseAudioCodecHeader, shouldRetryAac,
  encodeTouchEvent, encodeKeyPress, encodeTextInput, connectPort, within, connectVideoPortWithHandshake,
} from './scrcpy-protocol.mjs';

const isFramebuffer = stream => stream?.mode === 'emulator-rtc' || stream?.mode === 'nvenc';
const isControlStream = stream => stream instanceof ScrcpyStream || isFramebuffer(stream);

export class StreamManager {
  constructor({ adb, serverPath, emit, canEmitVideo = () => true, screenshotIntervalMs = 800,
    scrcpyRetryIntervalMs = 5000, createScrcpyStream = options => new ScrcpyStream(options),
    createNativeStream = null, createNativeAudioStream = null, onScreenshots = () => {},
    createEmulatorAudioStream = options => new EmulatorAudioStream(options) }) {
    this.adb = adb;
    this.serverPath = serverPath;
    this.emit = emit;
    this.canEmitVideo = canEmitVideo;
    this.screenshotIntervalMs = screenshotIntervalMs;
    this.scrcpyRetryIntervalMs = scrcpyRetryIntervalMs;
    this.createScrcpyStream = createScrcpyStream;
    this.createNativeStream = createNativeStream;
    this.onScreenshots = onScreenshots;
    this.createNativeAudioStream = createNativeAudioStream;
    this.createEmulatorAudioStream = createEmulatorAudioStream;
    this.streams = new Map();
    this.stopping = new Map();
    this.audio = new Map();
    this.emulatorAudio = new Map();
  }

  async start(sessionId, serial, { captureDisplay = false, streamMaxSize } = {}) {
    const existing = this.streams.get(sessionId);
    if (existing?.starting) {
      const result = await existing.ready;
      if (!captureDisplay || !isFramebuffer(result)) return result;
      // The old owner may have been stopped or replaced while we waited.
      if (this.streams.get(sessionId) !== existing.candidate) throw new Error(diagnostic('scrcpy.6431866ac8'));
      return this.switchNativeToDisplay(sessionId, serial, existing.candidate);
    }
    if (existing) {
      if (captureDisplay && isFramebuffer(existing)) return this.switchNativeToDisplay(sessionId, serial, existing);
      existing.resendConfig?.(true);
      this.emulatorAudio.get(sessionId)?.resendConfig();
      if (!isControlStream(existing)) this.scheduleScrcpyRetry(sessionId, serial, existing);
      return { mode: existing.mode ?? (existing instanceof ScrcpyStream ? 'scrcpy' : 'screenshots') };
    }
    // Track startup before the first await so disconnect/stop can see it and
    // concurrent viewers share the same candidate. Cleanup waits for startup
    // to settle, including resources acquired after a stop request.
    const controller = new AbortController();
    const startup = { serial, streamMaxSize, starting: true, closed: false, signal: controller.signal,
      close: async () => {
        startup.closed = true;
        controller.abort();
        if (isFramebuffer(startup.candidate)) await startup.candidate.close();
        await startup.ready?.catch(() => {});
      } };
    this.streams.set(sessionId, startup);
    const startCapture = () => {
      if (startup.closed) throw new Error(diagnostic('scrcpy.6431866ac8'));
      return !captureDisplay && this.createNativeStream && isManagedEmulatorSerial(serial)
        ? this.tryNative(sessionId, serial, startup) : this.tryScrcpy(sessionId, serial, null, startup);
    };
    const stopping = this.stopping.get(sessionId);
    startup.ready = stopping ? stopping.then(startCapture) : startCapture();
    return startup.ready;
  }

  async tryNative(sessionId, serial, startup) {
    const native = this.createNativeStream({ sessionId, serial, adb: this.adb, serverPath: this.serverPath,
      streamMaxSize: startup.streamMaxSize, audioEnabled: this.audio.get(sessionId) || false,
      canEmitVideo: this.canEmitVideo,
      emit: event => { if (this.streams.get(sessionId) === native || (!startup.closed && this.streams.get(sessionId) === startup)) this.emit(event); },
      onFailure: error => {
        if (this.streams.get(sessionId) !== native) return;
        console.warn(diagnostic('native.rtc.fallback', { p0: sessionId, p1: error.message }));
        void this.switchNativeToDisplay(sessionId, serial, native).catch(() => {});
      }
    });
    if (!native) return this.tryScrcpy(sessionId, serial, null, startup);
    startup.candidate = native;
    try {
      await native.start();
      if (startup.closed || this.streams.get(sessionId) !== startup) throw new Error(diagnostic('scrcpy.6431866ac8'));
      if (native.closed) throw native.lastError || new Error(diagnostic('native.rtc.closed'));
      this.streams.set(sessionId, native);
      native.selectAudioSource?.();
      if (native.audioAvailable) await this.closeEmulatorAudio(sessionId);
      else if (this.audio.get(sessionId)) void this.restoreEmulatorAudio(sessionId, serial, native);
      return { mode: native.mode, audioCodec: native.audioAvailable ? 'opus' : null };
    } catch (error) {
      await native.close();
      if (startup.closed || this.streams.get(sessionId) !== startup) throw error;
      console.warn(diagnostic('native.rtc.fallback', { p0: sessionId, p1: error.message }));
      return this.tryScrcpy(sessionId, serial, null, startup);
    }
  }

  switchNativeToDisplay(sessionId, serial, native) {
    const controller = new AbortController();
    const owner = { serial, streamMaxSize: native.streamMaxSize, starting: true, closed: false, signal: controller.signal, close: async () => {
      owner.closed = true;
      controller.abort();
      await owner.ready.catch(() => {});
    } };
    this.streams.set(sessionId, owner);
    owner.ready = native.close().then(() => this.tryScrcpy(sessionId, serial, null, owner));
    return owner.ready;
  }

  async captureRotatedDisplay(sessionId, serial, rotation) {
    const current = this.streams.get(sessionId);
    if (!current || current.serial !== serial) return;
    if (current.starting) await current.ready;
    const native = current.starting ? current.candidate : current;
    if (!isFramebuffer(native) || this.streams.get(sessionId) !== native) return;
    if (native.mode === 'nvenc' && rotation !== undefined) {
      try { await native.alignDisplay(rotation); return; }
      catch {
        // A stop, manual source change or capture failure owns its own cleanup.
        if (this.streams.get(sessionId) !== native) return;
        console.warn(diagnostic('native.rtc.fallback', { p0: sessionId, p1: diagnostic('nvenc.rotation') }));
      }
    }
    await this.switchNativeToDisplay(sessionId, serial, native);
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

  scrcpyCandidate(sessionId, serial, startup, audioCodec, maxFps, streamMaxSize) {
    const scrcpy = this.createScrcpyStream({ sessionId, serial, adb: this.adb, serverPath: this.serverPath,
      emit: event => {
        if (this.streams.get(sessionId) === scrcpy ||
            (startup && !startup.closed && this.streams.get(sessionId) === startup)) this.emit(event);
      },
      canEmitVideo: this.canEmitVideo, audioCodec, maxFps, streamMaxSize,
      onAudioFailure: () => {
        void this.restoreEmulatorAudio(sessionId, serial, scrcpy);
      },
      audioEnabled: this.audio.get(sessionId) || false, onFailure: (error) => {
        if (this.streams.get(sessionId) !== scrcpy) return;
        console.warn(diagnostic('scrcpy.fadeeda20f', { p0: sessionId, p1: error.message }));
        // A socket failure can begin async forward/JAR cleanup before the
        // viewer disconnects. The replacement inherits that cleanup.
        const replacement = this.screenshotStream(sessionId, serial, scrcpy.closing);
        replacement.streamMaxSize = streamMaxSize;
        if (scrcpy.maxFps === HIGH_SCRCPY_FPS) replacement.maxFps = DEFAULT_SCRCPY_FPS;
        this.streams.set(sessionId, replacement);
        this.scheduleScrcpyRetry(sessionId, serial, replacement);
        if (this.audio.get(sessionId) && !this.emulatorAudio.has(sessionId)) {
          void this.restoreEmulatorAudio(sessionId, serial, replacement);
        }
      } });
    return scrcpy;
  }

  async tryScrcpy(sessionId, serial, fallback = null, startup = null) {
    const owner = fallback || startup;
    const cancelled = () => {
      if (!owner || (!owner.closed && this.streams.get(sessionId) === owner)) return false;
      if (startup) throw new Error(diagnostic('scrcpy.6431866ac8'));
      return true;
    };
    let failure;
    let codec = 'opus';
    let maxFps = fallback?.maxFps;
    for (;;) {
      if (cancelled()) return { mode: 'screenshots' };
      const scrcpy = this.scrcpyCandidate(sessionId, serial, startup, codec, maxFps, owner?.streamMaxSize);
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
    activeFallback.streamMaxSize = owner?.streamMaxSize;
    this.streams.set(sessionId, activeFallback);
    this.scheduleScrcpyRetry(sessionId, serial, activeFallback);
    if (this.audio.get(sessionId) && !this.emulatorAudio.has(sessionId)) {
      void this.restoreEmulatorAudio(sessionId, serial, activeFallback);
    }
    console.warn(diagnostic('scrcpy.fbb2bce1da', { p0: sessionId, p1: failure?.message || diagnostic('scrcpy.3e4443e522') }));
    return { mode: 'screenshots', reason: failure?.message || diagnostic('scrcpy.3e4443e522') };
  }

  screenshotStream(sessionId, serial, previousCleanup) {
    // Revoke coded media before the first ADB screenshot, which may itself
    // stall. A one-off native PNG seed never enters this fallback.
    this.onScreenshots(sessionId);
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
      const createAudio = isFramebuffer(stream) && this.createNativeAudioStream ? this.createNativeAudioStream : this.createEmulatorAudioStream;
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
    if (isFramebuffer(native) && native.hasControl() && native.canInput(params)) return native.input(params);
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
