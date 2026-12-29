import { diagnostic } from './diagnostics.mjs';
import { SocketReader, encodeTouchEvent, encodeKeyPress, encodeLiveText } from './scrcpy-protocol.mjs';
import { PASTE_RECEIPT_BYTES, within } from './scrcpy-sockets.mjs';
import { EmulatorTouchController } from './emulator-touch.mjs';
import { TouchGeometryCache, parseTouchGeometryChange } from './touch-geometry.mjs';

const PASTE_TIMEOUT_MS = 800;
export const isManagedEmulatorSerial = serial => /^rdf-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}:5555$/.test(serial);

// Keep a gesture on the transport that accepted its initial contact.
export class ScrcpyControl {
  constructor({ sessionId, serial, adb, controlOnly, now, maxInputAgeMs, signal, media, onFailure, resendConfig,
    createEmulatorTouch = options => new EmulatorTouchController(options) }) {
    this.sessionId = sessionId;
    this.serial = serial;
    this.controlOnly = controlOnly;
    this.signal = signal;
    this.media = media;
    this.fail = onFailure;
    this.resendConfig = resendConfig;
    this.activePointers = new Set();
    this.scrcpyPointers = new Map();
    this.inputEpoch = 0;
    this.maxInputAgeMs = maxInputAgeMs;
    this.now = now;
    this.displayLogBuffers = new Map();
    this.createEmulatorTouch = createEmulatorTouch;
    this.nativeTouch = null;
    this.nativeTouchReady = false;
    this.nativePointers = new Set();
    this.nativeInputTail = Promise.resolve();
    this.nativeInputPending = 0;
    this.touchGeometry = new TouchGeometryCache({ adb, serial, signal });
  }

  get closed() { return this.signal.aborted; }
  get videoConfig() { return this.media.videoConfig; }

  displayChanged() {
    if (this.nativeTouch) this.touchGeometry.invalidate();
    return this.nativeTouchReady;
  }

  bindControl(socket, reader = new SocketReader(socket, PASTE_RECEIPT_BYTES)) {
    this.controlSocket = socket;
    // Clipboard autosync is off. Only one fixed-size receipt is expected.
    reader.maxBufferBytes = PASTE_RECEIPT_BYTES;
    this.controlReader = reader;
    this.pasteSequence = 0n;
    socket.once('error', error => this.fail(error));
    socket.once('close', () => this.fail(new Error(diagnostic('scrcpy.385c12e8ca'))));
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
    if (this.closed) return;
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
    if (this.closed || !isManagedEmulatorSerial(this.serial)) return;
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
      if (this.closed) return;
      const geometry = await this.touchGeometry.get();
      if (this.closed) return;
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
      if (this.closed) return;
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
    this.inputRelease = (async () => {
      await this.nativeTouch?.releaseInput();
      return { released: true };
    })().finally(() => { this.inputRelease = null; });
    return this.inputRelease;
  }

  async close() {
    this.touchGeometry.close();
    this.displayLogBuffers.clear();
    this.nativeTouchReady = false;
    this.nativePointers.clear();
    try {
      await this.nativeTouch?.close();
    } finally {
      this.controlSocket?.destroy();
      this.activePointers.clear();
    }
  }
}
