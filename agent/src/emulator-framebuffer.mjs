import { setTimeout as delay } from 'node:timers/promises';
import { EmulatorTouchController } from './emulator-touch.mjs';
import { protoBytes, protoFields } from './emulator-rtc-signaling.mjs';
import { diagnostic } from './diagnostics.mjs';

const keyEvent = (key, event = 2) => Buffer.concat([Buffer.from([16, event]), protoBytes(4, Buffer.from(key))]);
const KEYS = new Map([[3, 'GoHome'], [4, 'GoBack'], [19, 'ArrowUp'], [20, 'ArrowDown'], [21, 'ArrowLeft'], [22, 'ArrowRight'],
  [24, 'AudioVolumeUp'], [25, 'AudioVolumeDown'], [26, 'Power'], [61, 'Tab'], [66, 'Enter'], [67, 'Backspace'], [112, 'Delete'],
  [82, 'ContextMenu'], [111, 'Escape'], [187, 'AppSwitch']].map(([code, key]) => [code, keyEvent(key)]));
// Volume mute stays on the exact Android-keycode fallback; W3C AudioVolumeMute is not equivalent on Goldfish.
// KeyboardEvent: Evdev=1, keypress=2, Goldfish qwerty scancode 232 (Android DPAD_CENTER).
KEYS.set(23, Buffer.from([8, 1, 16, 2, 24, 0xe8, 0x01]));
// A scaled PNG can round one edge to the nearest pixel. A rotated or
// differently cropped image must not use the previous video's touch space.
export function sameViewport(a, b) {
  return Math.sign(a.width - a.height) === Math.sign(b.width - b.height) &&
    Math.abs(a.width * b.height - a.height * b.width) <= Math.max(a.width, a.height, b.width, b.height);
}

// Emulator framebuffer sources share sensor coordinates, input and ownership.
// NVENC can align the sensor to Android. Other sources use the composed display on forced rotation.
export class EmulatorFramebuffer {
  constructor({ sessionId, serial, emit, canEmitVideo = () => true, audioEnabled = false, streamMaxSize, onFailure,
    createTouch = options => new EmulatorTouchController(options), startTimeoutMs = 20000, now = Date.now }) {
    Object.assign(this, { sessionId, serial, emit, canEmitVideo, audioEnabled, streamMaxSize, onFailure, createTouch, startTimeoutMs, now });
    this.inputEpoch = 0; this.closed = false; this.audioAvailable = false;
    this.pendingInputs = new Set(); this.inputReset = null;
  }
  async start() {
    this.ready = new Promise((resolve, reject) => { this.resolveReady = resolve; this.rejectReady = reject; });
    // Observe rejection immediately, including when the gRPC startup fails first.
    void this.ready.catch(() => {});
    this.startTimer = setTimeout(() => this.fail(new Error(diagnostic('native.rtc.frame_timeout'))), this.startTimeoutMs);
    try {
      this.touchControl = this.createTouch({ serial: this.serial, onFailure: error => this.fail(error) });
      this.naturalSize = await this.touchControl.prepare();
      this.assertOpen();
      await this.touchControl.rpc('sendKey', keyEvent('WakeUp'));
      this.assertOpen();
      await this.startVideo();
      await this.ready;
    } catch (error) { await this.close(); throw error; }
  }
  markReady() {
    if (!this.started) { this.started = true; clearTimeout(this.startTimer); this.resolveReady(); }
  }
  hasControl() { return this.started && !this.closed && !this.inputReset; }
  canInput(params) { return params?.kind === 'key' ? KEYS.has(params.keyCode) : ['touch', 'text'].includes(params?.kind); }
  assertOpen(epoch = this.inputEpoch) {
    if (this.closed || epoch !== this.inputEpoch) throw new Error(diagnostic('native.rtc.closed'));
  }
  async geometry() {
    // Native capture rotates the natural framebuffer using the emulator's
    // sensor orientation. Its own metadata, rather than an ADB display query,
    // therefore defines the coordinates shown by this particular source.
    const image = protoFields(await this.touchControl.rpc('getScreenshot', Buffer.from([24, 1, 32, 1])));
    const format = protoFields(image.get(1));
    const rotation = format.has(2) ? protoFields(format.get(2)).get(1) ?? 0 : 0;
    if (!image.get(4)?.length || !Number.isInteger(rotation) || rotation < 0 || rotation > 3) throw new Error(diagnostic('native.rtc.input'));
    this.touchControl.setGeometry({ ...this.naturalSize, rotation });
  }
  trackInput(operation) {
    if (this.closed || this.inputReset) return Promise.reject(new Error(diagnostic('native.rtc.closed')));
    const result = Promise.resolve().then(operation);
    this.pendingInputs.add(result);
    void result.finally(() => this.pendingInputs.delete(result)).catch(() => {});
    return result;
  }
  touch(params) { const epoch = this.inputEpoch; return this.trackInput(() => this.performTouch(params, epoch)); }
  inputViewport() { return this.videoConfig; }
  async performTouch(params, epoch) {
    this.assertOpen(epoch);
    const viewport = this.inputViewport(params);
    if (!viewport) throw new Error(diagnostic('native.rtc.input'));
    // A half turn does not change framebuffer dimensions. Sample the one-pixel
    // orientation on down, never for individual drag points.
    if (params.action === 'down') await this.geometry();
    this.assertOpen(epoch);
    if (viewport !== this.videoConfig && (!this.videoConfig || !sameViewport(viewport, this.videoConfig))) throw new Error(diagnostic('native.rtc.input'));
    if (params.action !== 'up' && params.inputDeadline !== undefined && this.now() >= params.inputDeadline) {
      throw new Error(diagnostic('native.rtc.input'));
    }
    if (!this.touchControl.sendTouch({ ...params, width: viewport.width, height: viewport.height })) throw new Error(diagnostic('native.rtc.input'));
    return { ok: true };
  }
  input(params, epoch = this.inputEpoch) { return this.trackInput(() => this.performInput(params, epoch)); }
  assertInputFresh(epoch, deadline) {
    this.assertOpen(epoch);
    if (deadline !== undefined && this.now() >= deadline) throw new Error(diagnostic('native.rtc.input'));
  }
  async performInput(params, epoch) {
    this.assertInputFresh(epoch, params.inputDeadline);
    if (params.kind === 'touch') return this.touch(params);
    if (!this.canInput(params)) throw new Error(diagnostic('native.rtc.input'));
    const pending = this.touchControl.pendingTouches?.();
    if (pending) {
      await pending;
      this.assertInputFresh(epoch, params.inputDeadline);
    }
    const direct = this.touchControl.sendKeyboard?.(params);
    if (direct) return direct;
    if (params.kind === 'key') await this.touchControl.rpc('sendKey', KEYS.get(params.keyCode));
    else {
      // Printable US keys have a direct SDK mapping. Keep normal typing off
      // the guest clipboard. Non-ASCII text needs the clipboard paste path.
      if (/^[ -~]$/.test(params.text)) {
        await this.touchControl.rpc('sendKey', keyEvent(params.text));
        return { ok: true };
      }
      await this.touchControl.rpc('setClipboard', protoBytes(1, Buffer.from(params.text)));
      // The SDK schedules a separate guest clipboard update. Let Android
      // process it before sending the paste shortcut, then recheck ownership.
      await delay(16);
      this.assertInputFresh(epoch, params.inputDeadline);
      this.controlHeld = true;
      try {
        await this.touchControl.rpc('sendKey', keyEvent('Control', 0));
        this.assertInputFresh(epoch, params.inputDeadline);
        await this.touchControl.rpc('sendKey', keyEvent('v'));
      } finally { await this.releaseModifiers(); }
    }
    return { ok: true };
  }
  async releaseModifiers() {
    if (!this.controlHeld) return;
    try { await this.touchControl.rpc('sendKey', keyEvent('Control', 1)); } finally { this.controlHeld = false; }
  }
  releaseInput() {
    if (this.inputReset) return this.inputReset;
    this.inputEpoch++;
    this.inputReset = (async () => {
      await Promise.allSettled([...this.pendingInputs]);
      await Promise.all([this.touchControl?.releaseInput(), this.releaseModifiers()]); return { released: true };
    })().finally(() => { this.inputReset = null; });
    return this.inputReset;
  }
  fail(error) {
    if (this.closed) return;
    this.lastError = error; this.rejectReady?.(error);
    void this.close(); if (this.started) this.onFailure?.(error);
  }
  close() {
    if (this.closing) return this.closing;
    this.closed = true; clearTimeout(this.startTimer); clearTimeout(this.snapshotTimer);
    this.rejectReady?.(new Error(diagnostic('native.rtc.closed')));
    this.closing = (async () => {
      await this.releaseInput().catch(() => {});
      await Promise.allSettled([this.closeVideo(), this.touchControl?.close()]);
      this.videoConfig = null;
    })();
    return this.closing;
  }
}
