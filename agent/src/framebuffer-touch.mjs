import { diagnostic } from './diagnostics.mjs';
import { EmulatorTouchController } from './emulator-touch.mjs';
import { ScrcpyStream } from './scrcpy-stream.mjs';
import { readTouchGeometry } from './touch-geometry.mjs';

// Without a scrcpy video mapper, input uses Android's current logical screen.
// Use this channel only for a full, unscaled display. Let the SDK keep handling
// letterboxing, unsupported geometries and sessions without a hybrid digitizer.
export function matchesDigitizer(screen, display) {
  if (!display?.combinedStylus || display.width !== screen.width || display.height !== screen.height) return false;
  const { rotation, logicalWidth, logicalHeight, physicalFrame: rect } = display;
  return logicalWidth === (rotation % 2 ? screen.height : screen.width) &&
    logicalHeight === (rotation % 2 ? screen.width : screen.height) &&
    rect?.left === 0 && rect.top === 0 && rect.right === logicalWidth && rect.bottom === logicalHeight;
}

export function fingerPoint(params, screen) {
  const { width, height, rotation } = screen;
  const w = rotation % 2 ? height : width;
  const h = rotation % 2 ? width : height;
  const scale = (pos, size, target) => {
    if (!Number.isInteger(size) || size < 2 || size > 8192 || !Number.isInteger(pos) || pos < 0 || pos >= size) {
      throw new Error(diagnostic('native.rtc.input'));
    }
    return Math.round(pos * (target - 1) / (size - 1));
  };
  return { ...params, width: w, height: h, x: scale(params.x, params.width, w), y: scale(params.y, params.height, h) };
}

// A control-only socket avoids rendering another copy of the display or
// capturing guest audio. The SDK still handles the physical model.
export class FramebufferTouch extends EmulatorTouchController {
  constructor({ sessionId, adb, serverPath, createFinger = options => new ScrcpyStream(options), ...options }) {
    super(options);
    Object.assign(this, { sessionId, adb, serverPath, createFinger });
    this.abort = new AbortController();
  }

  prepare() {
    return this.startup ??= this.prepareInput();
  }

  async prepareInput() {
    if (this.serial !== 'rdf-' + this.sessionId + ':5555') throw new Error(diagnostic('native.grpc.invalid'));
    const signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(6000)]);
    const [screen, display] = await Promise.all([
      super.prepare(), readTouchGeometry(this.adb, this.serial, signal).catch(() => null),
    ]);
    if (!signal.aborted && matchesDigitizer(screen, display)) {
      this.finger = this.createFinger({ sessionId: this.sessionId, serial: this.serial,
        adb: this.adb, serverPath: this.serverPath, controlOnly: true });
      try {
        await this.finger.start({ signal });
        signal.throwIfAborted();
        this.usingFinger = this.finger.hasControl();
      } catch {
        await this.finger.close();
        if (!this.abort.signal.aborted) console.warn(diagnostic('nvenc.fingerFallback', { p0: this.sessionId }));
      }
    }
    this.abort.signal.throwIfAborted();
    return screen;
  }

  // A full-screen app can override user rotation while the SDK sensor and
  // encoded frame keep their orientation. Pin one path for the entire drag.
  async selectFinger(rotation) {
    if (!this.finger?.hasControl() || this.ownedPointers.size || this.draining) return;
    const signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(180)]);
    const display = await readTouchGeometry(this.adb, this.serial, signal).catch(() => null);
    this.usingFinger = !signal.aborted && display?.rotation === rotation && matchesDigitizer(this.geometry, display);
  }

  // Keep the entire key sequence on one ordered channel. scrcpy sets the
  // guest clipboard and requests paste inside Android, avoiding the SDK's
  // asynchronous host-to-guest clipboard replication. Never replay a write.
  sendKeyboard(params) {
    return this.finger?.hasControl() ? this.finger.input(params) : null;
  }

  sendTouch(params) {
    if (!this.usingFinger) return super.sendTouch(params);
    const { pointerId = 0, action } = params;
    if (!this.finger.hasControl()) {
      // A lost socket may already have delivered down. Consume the remainder
      // of that gesture. Only a new gesture may select the SDK fallback.
      if (this.ownedPointers.size) {
        if (!this.ownedPointers.has(pointerId) || action === 'down') return false;
        if (action === 'up') this.ownedPointers.delete(pointerId);
        return true;
      }
      this.usingFinger = false;
      console.warn(diagnostic('nvenc.fingerFallback', { p0: this.sessionId }));
      return super.sendTouch(params);
    }
    if (!this.isAvailable()) return false;
    this.finger.touch(fingerPoint(params, this.geometry));
    if (action === 'down') this.ownedPointers.add(pointerId);
    if (action === 'up') this.ownedPointers.delete(pointerId);
    return true;
  }

  async releaseInput() {
    await Promise.all([super.releaseInput(), this.finger?.releaseInput()]);
  }

  close() {
    this.abort.abort();
    // An in-flight ADB forward must publish its assigned port before removal.
    return this.stopped ??= Promise.allSettled([super.close(), this.startup]).then(() => this.finger?.close());
  }
}
