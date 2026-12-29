import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { encodeVideoFrame, VIDEO_PROTOCOL } from '../agent/src/video-wire.mjs';

const sessionId = 'cbd55091-aaaa-4bbb-8ccc-000000000001';

const bundle = await build({
  entryPoints: [fileURLToPath(new URL('./src/useSessionStream.ts', import.meta.url))],
  bundle: true, write: false, format: 'cjs', platform: 'browser', logLevel: 'silent',
  external: ['react', './api'],
});

// Run the hook's effects with isolated browser resources; no DOM or real codecs
// are required to deliver close events and queued decoder callbacks.
function mountStream({ videoConfigureError = false, renderError = false, preparing = false } = {}) {
  const listeners = new Map(), navigator = { onLine: true };
  const effects = [];
  const layoutEffects = [];
  const updates = [];
  const timers = new Map();
  const intervals = new Map();
  const drawn = [], animations = new Map(), visibility = new Set();
  const document = {
    documentElement: {},
    hidden: false,
    addEventListener(name, callback) { if (name === 'visibilitychange') visibility.add(callback); },
    removeEventListener(name, callback) { if (name === 'visibilitychange') visibility.delete(callback); },
  };
  const videos = [];
  const audios = [];
  const sockets = [];
  let now = 0;
  let nextTimer = 0;
  class Socket {
    static OPEN = 1;
    static CLOSED = 3;
    readyState = Socket.OPEN;
    sent = [];
    constructor(url, protocol) { this.protocol = protocol; sockets.push(this); }
    send(data) { this.sent.push(JSON.parse(data)); }
    closeCalls = 0;
    close() { this.readyState = 2; this.closeCalls++; }
    finishClose() { this.readyState = Socket.CLOSED; this.onclose?.(); }
    message(message) { this.onmessage?.({ data: JSON.stringify(message) }); }
  }
  class Decoder {
    state = 'unconfigured';
    closeCalls = 0;
    constructor(callbacks) { this.callbacks = callbacks; }
    configure() { this.state = 'configured'; }
    close() { this.closeCalls += 1; this.state = 'closed'; }
  }
  class Video extends Decoder {
    decodeQueueSize = 0;
    decoded = 0;
    resets = 0;
    constructor(callbacks) { super(callbacks); videos.push(this); }
    configure(config) {
      this.config = config;
      if (videoConfigureError) throw new Error('Unsupported codec');
      super.configure();
    }
    reset() { this.state = 'unconfigured'; this.resets += 1; }
    decode() { this.decoded += 1; }
  }
  class Audio extends Decoder {
    constructor(callbacks) { super(callbacks); audios.push(this); }
  }
  const react = {
    useRef: value => ({ current: value }),
    useState: value => [typeof value === 'function' ? value() : value, update => updates.push(update)],
    useEffect: effect => effects.push(effect),
    useLayoutEffect: effect => layoutEffects.push(effect),
  };
  const module = { exports: {} };
  vm.runInNewContext(bundle.outputFiles[0].text, {
    document,
    requestAnimationFrame: callback => { const id = nextTimer++; animations.set(id, callback); return id; },
    cancelAnimationFrame: id => animations.delete(id),
    module, Error, atob, ArrayBuffer, navigator, performance: { now: () => now },
    require: id => {
      if (id === 'react') return react;
      if (id === './api') return { sessionSocketUrl: id => 'ws://localhost/session/' + id };
      throw new Error('Unexpected import: ' + id);
    },
    WebSocket: Socket, VideoDecoder: Video, AudioDecoder: Audio, EncodedVideoChunk: class {},
    window: {
      VideoDecoder: Video, AudioDecoder: Audio,
      addEventListener(name, callback) { listeners.set(name, callback); },
      removeEventListener(name, callback) { if (listeners.get(name) === callback) listeners.delete(name); },
      setInterval: (callback, ms) => { intervals.set(ms, callback); return ms; },
      clearInterval: id => intervals.delete(id),
      setTimeout: callback => { const id = nextTimer++; timers.set(id, () => { timers.delete(id); callback(); }); return id; },
      clearTimeout: id => timers.delete(id),
    },
  });
  const hook = module.exports.useSessionStream(sessionId, true, { preparing });
  hook.canvasRef.current = {
    width: 10, height: 10,
    getContext: () => ({ drawImage: frame => { if (renderError) throw new Error('Canvas unavailable'); drawn.push(frame); } }),
  };
  const cleanups = effects.map(effect => effect());
  return {
    hook, socket: sockets[0], videos, audios, timers, intervals, updates,
    advance: ms => { now += ms; },
    offline() { navigator.onLine = false; listeners.get('offline')(); },
    drawn, animations, visibility,
    hide(hidden) { document.hidden = hidden; for (const listener of visibility) listener(); },
    refresh() {
      const callbacks = [...animations.values()];
      animations.clear();
      for (const callback of callbacks) callback(now);
    },
    flushLayout: () => layoutEffects.forEach(effect => effect()),
    unmount: () => cleanups.forEach(cleanup => cleanup?.()),
  };
}

test('RTC selection never bypasses node, codec, browser or failed route checks across generated commands', async () => {
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL('./src/session-transport.ts', import.meta.url))],
    bundle: true, write: false, format: 'cjs', platform: 'browser', external: ['./i18n'],
  });
  const window = {}, module = { exports: {} };
  vm.runInNewContext(bundle.outputFiles[0].text, { module, window, require: () => ({ t: key => key }) });
  const { initialTransport, rtcUnavailable, chooseTransport } = module.exports;
  // Enumerate all advertised policies, codec combinations and browser
  // responses, then interleave attempted switches, failures and retries.
  for (const available of [undefined, false, true]) for (const codec of [null, 'vp8', 'h264']) {
    for (const local of [null, [], ['h264'], ['vp8'], ['vp8', 'h264']]) {
      window.RTCPeerConnection = local ? class Peer {} : undefined;
      window.RTCRtpReceiver = class Receiver {
        static getCapabilities() { return { codecs: local.map(value => ({ mimeType: 'video/' + value.toUpperCase() })) }; }
      };
      const advertised = available === undefined ? null : { available };
      const eligible = Boolean(available && codec && local?.includes(codec));
      for (const canSelectScrcpy of [undefined, false, 'true', true]) for (const mode of ['websocket', 'webrtc']) {
        const advertisedSource = { ...initialTransport(sessionId, mode), canSelectScrcpy, native: codec === 'vp8' ? 'vp8' : null };
        const selection = chooseTransport(advertisedSource, 'scrcpy');
        const sent = codec === 'vp8' && canSelectScrcpy === true;
        assert.equal(selection !== advertisedSource, sent);
        assert.equal(selection.mode, sent ? 'websocket' : mode);
        assert.equal(chooseTransport(selection, 'scrcpy'), selection, 'a repeated switch needs fresh permission');
      }
      let current = initialTransport(sessionId);
      assert.equal(chooseTransport(current, 'webrtc').mode, 'websocket');
      let failed = false;
      for (const action of ['advertise', 'webrtc', 'fail', 'advertise', 'webrtc', 'retry', 'webrtc', 'advertise', 'webrtc', 'websocket']) {
        if (action === 'advertise') current = { ...current, reason: rtcUnavailable(advertised, codec) };
        else if (action === 'fail' || action === 'retry') {
          failed = action === 'fail';
          current = initialTransport(sessionId, 'websocket', failed ? 'failed' : '');
        } else current = chooseTransport(current, action);
        const permitted = eligible && !failed && action === 'webrtc' && !current.reason;
        assert.equal(current.mode, permitted ? 'webrtc' : 'websocket');
      }
    }
  }
});

const videoConfig = { type: 'video-config', data: 'AAAAAWdCAAk=' };
const nvencConfig = { ...videoConfig, codec: 'h264', encoder: 'nvenc' };
const audioConfig = { type: 'audio-config', codec: 'opus', data: 'AA==' };
function frame() {
  return { displayWidth: 10, displayHeight: 10, closeCalls: 0, close() { this.closeCalls += 1; } };
}

const ready = { type: 'ready', inputEpoch: 'epoch', serverTime: 100_000 };

for (const codec of ['h264', 'vp8']) test('binary ' + codec + ' requires session ownership and a displayed keyframe before touch', () => {
  const stream = mountStream();
  const tap = { kind: 'tap', x: 1, y: 1 };
  const send = (id, keyframe) => stream.socket.onmessage({
    data: Uint8Array.from(encodeVideoFrame({ type: 'video-frame', codec, sessionId: id,
      keyframe, data: Buffer.from([1, 2, 3]), timestamp: 2000 })).buffer,
  });
  assert.equal(stream.socket.protocol, VIDEO_PROTOCOL);
  assert.equal(stream.socket.binaryType, 'arraybuffer');
  stream.socket.message(ready);
  stream.socket.message({ ...videoConfig, codec });
  send('cbd55091-aaaa-4bbb-8ccc-000000000002', true);
  send(sessionId, false);
  assert.equal(stream.videos[0].decoded, 0);
  send(sessionId, true);
  assert.equal(stream.videos[0].decoded, 1);
  assert.equal(stream.hook.send(tap), false);
  stream.videos[0].callbacks.output(frame());
  assert.equal(stream.hook.send(tap), true);
  stream.unmount();
});

test('only a decoded image or rendered video enables pointer input, while early keys stay available', () => {
  const stream = mountStream();
  const tap = { kind: 'tap', x: 1, y: 1 };
  stream.socket.message(ready);
  assert.equal(stream.hook.send({ kind: 'key', keyCode: 4 }), true);
  assert.equal(stream.hook.send(tap), false);
  const image = { complete: false, naturalWidth: 10, naturalHeight: 10 };
  stream.hook.imageRef.current = image;
  stream.socket.message({ type: 'frame', data: 'PNG' });
  stream.hook.onImageResult(image);
  stream.hook.onImageResult({ ...image, complete: true });
  assert.equal(stream.hook.send(tap), false);
  assert.equal(stream.timers.size, 1);
  image.complete = true;
  stream.hook.onImageResult(image);
  assert.equal(stream.hook.send(tap), true);
  assert.equal(stream.timers.size, 0);
  stream.socket.message({ type: 'frame', data: 'ROTATED', width: 20, height: 10 });
  assert.equal(stream.hook.send(tap), false);
  stream.hook.onImageResult(image);
  assert.equal(stream.hook.send(tap), true);
  stream.socket.message(videoConfig);
  stream.hook.onImageResult(image);
  assert.equal(stream.hook.send(tap), false);
  assert.equal(stream.hook.send({ kind: 'touch', action: 'up' }), true);
  stream.videos[0].callbacks.output(frame());
  assert.equal(stream.hook.send(tap), true);
  assert.equal(stream.timers.size, 0);
  stream.unmount();
});

test('failed or missing first WebSocket frames recover even on a connected control channel', () => {
  for (const reason of ['timeout', 'error', 'bad-image']) {
    const stream = mountStream();
    stream.socket.message(ready);
    if (reason === 'timeout') stream.timers.values().next().value();
    if (reason === 'error') stream.socket.message({ type: 'error' });
    if (reason === 'bad-image') {
      const image = { complete: true, naturalWidth: 0, naturalHeight: 0 };
      stream.hook.imageRef.current = image;
      stream.socket.message({ type: 'frame', data: 'BROKEN' });
      stream.hook.onImageResult(image);
    }
    assert.equal(stream.socket.readyState, 2);
    assert.equal(stream.timers.size, 1);
    stream.unmount();
    assert.equal(stream.timers.size, 0);
  }
});

test('preparing Android waits for a running session before allocating a socket or starting the frame timeout', () => {
  const preparing = mountStream({ preparing: true });
  assert.equal(preparing.socket, undefined);
  assert.equal(preparing.timers.size, 0);
  assert.equal(preparing.intervals.size, 0);
  preparing.unmount();
  assert.equal(preparing.timers.size, 0);
});

test('minute-spaced Android heartbeats keep a healthy stream but require a new pong before input', () => {
  const stream = mountStream();
  const { socket } = stream;
  const key = { kind: 'key', keyCode: 4 };
  socket.message(ready);
  socket.message(videoConfig);
  stream.videos[0].callbacks.output(frame());
  for (let minute = 1; minute <= 3; minute++) {
    const previous = socket.sent.filter(item => item.type === 'ping').at(-1);
    stream.advance(60_000);
    stream.intervals.get(2000)();
    assert.equal(socket.readyState, 1);
    const probe = socket.sent.at(-1);
    assert.equal(probe.type, 'ping'); assert.notEqual(probe.id, previous.id);
    socket.message({ type: 'pong', id: previous.id, serverTime: ready.serverTime });
    assert.equal(stream.hook.send(key), false);
    socket.message({ type: 'pong', id: probe.id, serverTime: ready.serverTime + minute * 60_000 });
    assert.equal(stream.hook.send(key), true);
    assert.equal(socket.sent.at(-1).epoch, ready.inputEpoch);
  }
  assert.equal(stream.videos.length, 1);
  assert.equal(stream.videos[0].closeCalls, 0);
  stream.unmount();
});

for (const interval of [2000, 60_000]) test(`an unanswered wake probe still closes Android with ${interval} ms timer spacing`, () => {
  const stream = mountStream();
  stream.socket.message(ready);
  stream.advance(60_000);
  stream.intervals.get(2000)();
  assert.equal(stream.socket.readyState, 1);
  for (let elapsed = 0; elapsed < 8000; elapsed += interval) {
    stream.advance(interval); stream.intervals.get(2000)();
  }
  assert.equal(stream.socket.readyState, 2);
  assert.equal(stream.intervals.size, 0);
  stream.unmount();
});

test('late pong updates liveness without consuming the next input deadline', () => {
  const stream = mountStream();
  stream.socket.message(ready);
  const ping = stream.socket.sent.find(message => message.type === 'ping');
  stream.advance(1002);
  stream.socket.message({ type: 'pong', id: ping.id, serverTime: ready.serverTime + 2 });
  assert.equal(stream.hook.send({ kind: 'key', keyCode: 4 }), true);
  assert.equal(stream.socket.sent.at(-1).deadline, ready.serverTime + 1002 + 1400);
  stream.unmount();
});

test('out-of-order pongs cannot roll the clock back or keep a stale channel alive', () => {
  const stream = mountStream();
  stream.socket.message(ready);
  const old = stream.socket.sent.at(-1);
  stream.advance(2000);
  stream.intervals.get(2000)();
  const current = stream.socket.sent.at(-1);
  stream.socket.message({ type: 'pong', id: current.id, serverTime: ready.serverTime + 2000 });
  stream.advance(3000);
  stream.socket.message({ type: 'pong', id: old.id, serverTime: ready.serverTime - 100_000 });
  assert.equal(stream.hook.send({ kind: 'key', keyCode: 4 }), true);
  assert.equal(stream.socket.sent.at(-1).deadline, ready.serverTime + 5000 + 1400);
  stream.advance(5000);
  assert.equal(stream.hook.send({ kind: 'key', keyCode: 4 }), false);
  stream.unmount();
  assert.equal(stream.intervals.size, 0);
});

test('NVENC reports exactly the frames drawn, preserves 60 Hz and uses only the newest frame during input', () => {
  const stream = mountStream();
  stream.socket.message(ready);
  stream.socket.message(nvencConfig);
  const output = pts => stream.videos[0].callbacks.output({ ...frame(), timestamp: pts });
  for (let i = 0; i < 60; i++) {
    output(1_000_000 + Math.round(i * 1_000_000 / 60));
    assert.equal(stream.drawn.length, i);
    stream.advance(1000 / 60);
    stream.refresh();
  }
  stream.intervals.get(1000)();
  assert.equal(stream.updates.at(-1)({ fps: null }).fps, 60);
  assert.equal(stream.drawn.length, 60);
  // A pair delivered together can cover two refreshes; a duplicate PTS cannot.
  output(2_000_000); output(2_016_667); output(2_016_667);
  stream.refresh();
  assert.equal(stream.drawn.at(-1).timestamp, 2_000_000);
  stream.advance(16);
  stream.refresh();
  assert.equal(stream.drawn.at(-1).timestamp, 2_016_667);
  assert.equal(stream.hook.send({ kind: 'tap', x: 1, y: 1 }), true);
  output(2_033_333); output(2_050_000);
  stream.refresh();
  assert.equal(stream.drawn.at(-1).timestamp, 2_050_000);
  stream.refresh();
  assert.equal(stream.drawn.length, 63);
  stream.advance(984);
  stream.intervals.get(1000)();
  assert.equal(stream.updates.at(-1)({ fps: 60 }).fps, 3);
  stream.unmount();
});

test('NVENC retries the default decoder only once and ignores errors from the old decoder', () => {
  const stream = mountStream();
  stream.socket.message(nvencConfig);
  const first = stream.videos[0];
  assert.equal(first.config.hardwareAcceleration, 'prefer-software');
  const pending = frame();
  first.callbacks.output(pending);
  first.callbacks.error(new Error('unsupported'));
  assert.equal(pending.closeCalls, 1);
  assert.equal(stream.videos.length, 2);
  assert.equal(stream.videos[1].config.hardwareAcceleration, undefined);
  assert.ok(stream.socket.sent.some(x => x.type === 'request-keyframe'));
  first.callbacks.error(new Error('late'));
  stream.socket.message(nvencConfig);
  assert.equal(stream.videos.length, 2);
  stream.videos[1].callbacks.error(new Error('failed'));
  assert.equal(stream.videos.length, 2);
  stream.unmount();
});

test('NVENC clears on source replacement even with identical SPS and disposes pending frames on draw failure', () => {
  for (const renderError of [false, true]) {
    const stream = mountStream({ renderError });
    stream.socket.message(nvencConfig);
    const pending = frame();
    stream.videos[0].callbacks.output(pending);
    if (renderError) stream.refresh();
    else {
      stream.socket.message({ ...videoConfig, codec: 'h264' });
      assert.equal(stream.videos[1].config.hardwareAcceleration, undefined);
      stream.videos[1].callbacks.output(frame());
      assert.equal(stream.drawn.length, 1, 'scrcpy draws synchronously');
    }
    assert.equal(pending.closeCalls, 1);
    assert.equal(stream.visibility.size, 0);
    assert.equal(stream.animations.size, 0);
    stream.refresh();
    assert.ok(!stream.drawn.includes(pending));
    stream.unmount();
  }
});

test('generated NVENC arrivals, clock jumps, loss and visibility changes keep at most three frames and release each once', () => {
  for (let seed = 1; seed <= 12; seed++) {
    let state = seed, pts = 0;
    const random = n => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) >>> 8) % n;
    const stream = mountStream(), frames = [];
    stream.socket.message(nvencConfig);
    let hidden = false;
    for (let step = 0; step < 160; step++) {
      const operation = random(10), before = stream.drawn.length;
      stream.advance([0, 1, 8, 16, 20, 200, 201][random(7)]);
      if (operation < 6) {
        pts += [0, 1, 16666, 16667, 200000, 200001, -33000][random(7)];
        const next = { ...frame(), timestamp: random(15) ? pts : NaN };
        frames.push(next);
        stream.videos[0].callbacks.output(next);
      } else if (operation < 8) stream.refresh();
      else if (operation === 8) stream.hide(hidden = !hidden);
      else {
        stream.videos[0].decodeQueueSize = 8;
        stream.socket.message({ type: 'video-frame', keyframe: true, timestamp: 0, data: 'AA==' });
        stream.videos[0].decodeQueueSize = 0;
        assert.equal(stream.animations.size, 0);
      }
      const pending = frames.filter(f => !f.closeCalls).length;
      assert.ok(pending <= (hidden ? 0 : 3), 'seed ' + seed + ', step ' + step);
      assert.equal(stream.animations.size, pending ? 1 : 0);
      assert.ok(stream.drawn.length - before <= (!hidden && (operation === 6 || operation === 7) ? 1 : 0));
      assert.equal(new Set(stream.drawn).size, stream.drawn.length);
    }
    stream.unmount();
    stream.refresh();
    assert.equal(stream.visibility.size + stream.animations.size, 0);
    assert.ok(frames.every(f => f.closeCalls === 1));
  }
});

test('a stalled H.264 decoder recovers on a fresh keyframe while audio and the socket stay live', () => {
  const stream = mountStream();
  stream.socket.message(audioConfig);
  stream.socket.message(videoConfig);
  const video = stream.videos[0];
  const packet = { type: 'video-frame', timestamp: 0, data: 'AA==' };
  const requests = () => stream.socket.sent.filter(message => message.type === 'request-keyframe').length;
  stream.socket.message({ ...packet, keyframe: true });
  video.callbacks.output(frame());
  stream.socket.message(packet);
  assert.equal(video.decoded, 2);
  assert.equal(requests(), 0);

  stream.advance(1500);
  stream.socket.message(packet);
  stream.socket.message(packet);
  assert.equal(requests(), 1);
  assert.equal(video.decoded, 2);
  stream.advance(1000);
  stream.socket.message(packet);
  assert.equal(requests(), 2);

  stream.socket.message({ ...packet, keyframe: true });
  assert.equal(video.resets, 1);
  video.callbacks.output(frame());
  stream.socket.message(packet);
  assert.equal(video.decoded, 4);
  assert.equal(stream.audios[0].closeCalls, 0);
  assert.equal(stream.socket.readyState, 1);
  stream.unmount();
});

test('unsupported video configuration releases both decoders even when no retry will run', () => {
  const stream = mountStream({ videoConfigureError: true });
  stream.socket.message(audioConfig);
  stream.socket.message(videoConfig);
  stream.socket.finishClose();
  assert.equal(stream.videos[0].closeCalls, 1);
  assert.equal(stream.audios[0].closeCalls, 1);
  assert.equal(stream.timers.size, 0);
  stream.unmount();
  assert.equal(stream.videos[0].closeCalls, 1);
  assert.equal(stream.audios[0].closeCalls, 1);
});

test('disconnect releases decoders and rejects queued output before the retry fires', () => {
  const stream = mountStream();
  stream.socket.message(videoConfig);
  stream.socket.message(audioConfig);
  stream.socket.finishClose();
  assert.equal(stream.videos[0].closeCalls, 1);
  assert.equal(stream.audios[0].closeCalls, 1);
  const pending = frame();
  const updatesBefore = stream.updates.length;
  stream.videos[0].callbacks.output(pending);
  assert.equal(pending.closeCalls, 1);
  assert.equal(stream.updates.length, updatesBefore);
  assert.equal(stream.timers.size, 1);
  stream.unmount();
  assert.equal(stream.timers.size, 0);
});

test('a rendering failure closes the frame and decoder and disconnects for recovery', () => {
  const stream = mountStream({ renderError: true });
  stream.socket.message(videoConfig);
  const pending = frame();
  assert.doesNotThrow(() => stream.videos[0].callbacks.output(pending));
  assert.equal(pending.closeCalls, 1);
  assert.equal(stream.videos[0].closeCalls, 1);
  assert.equal(stream.socket.readyState, 2);
  stream.unmount();
});

test('unmount detaches socket callbacks and closes queued frames without updating state', () => {
  const stream = mountStream();
  stream.socket.message(videoConfig);
  stream.socket.message(audioConfig);
  stream.unmount();
  const updatesBefore = stream.updates.length;
  const pending = frame();
  stream.videos[0].callbacks.output(pending);
  stream.socket.onopen?.();
  stream.socket.onerror?.();
  stream.socket.finishClose();
  assert.equal(pending.closeCalls, 1);
  assert.equal(stream.updates.length, updatesBefore);
  assert.equal(stream.timers.size, 0);
  assert.equal(stream.videos[0].closeCalls, 1);
  assert.equal(stream.audios[0].closeCalls, 1);
});


test('the newest early image frame renders once when the screen mounts', () => {
  const stream = mountStream();
  stream.socket.message({ type: 'frame', data: 'FIRST', mime: 'image/png' });
  stream.socket.message({ type: 'frame', data: 'LATEST', mime: 'image/png' });
  const screen = {};
  stream.hook.imageRef.current = screen;
  stream.flushLayout();
  assert.equal(screen.src, 'data:image/png;base64,LATEST');
  stream.socket.message({ type: 'frame', data: 'CURRENT', mime: 'image/png' });
  stream.flushLayout();
  assert.equal(screen.src, 'data:image/png;base64,CURRENT');
  stream.unmount();
});

test('the latest image survives a screen remount without another packet or redundant image loads', () => {
  for (const early of [false, true]) {
    const stream = mountStream();
    let source;
    let assignments = 0;
    const first = {
      get src() { return source; },
      set src(value) { source = value; assignments += 1; },
    };
    if (!early) stream.hook.imageRef.current = first;
    stream.socket.message({ type: 'frame', data: 'LATEST', mime: 'image/png' });
    if (early) stream.hook.imageRef.current = first;
    stream.flushLayout();
    stream.flushLayout();
    assert.equal(first.src, 'data:image/png;base64,LATEST');
    assert.equal(assignments, 1, 'Unrelated layout updates must not reload the same image');
    const replacement = {};
    stream.hook.imageRef.current = replacement;
    stream.flushLayout();
    assert.equal(replacement.src, first.src, `The ${early ? 'early' : 'mounted'} frame remains available after remount`);
    stream.unmount();
  }
});

test('video reconfiguration discards the retained image before another screen mounts', () => {
  const stream = mountStream();
  stream.socket.message({ type: 'frame', data: 'OLD', mime: 'image/png' });
  stream.socket.message(videoConfig);
  stream.hook.imageRef.current = {};
  stream.flushLayout();
  assert.equal(stream.hook.imageRef.current.src, undefined);
  stream.unmount();
});

test('a closed connection discards the retained image before another screen mounts', () => {
  const stream = mountStream();
  stream.socket.message({ type: 'frame', data: 'OLD', mime: 'image/png' });
  stream.socket.finishClose();
  stream.hook.imageRef.current = {};
  stream.flushLayout();
  assert.equal(stream.hook.imageRef.current.src, undefined);
  stream.unmount();
});

test('an early image frame is discarded when its session unmounts', () => {
  const stream = mountStream();
  stream.socket.message({ type: 'frame', data: 'OLD', mime: 'image/png' });
  stream.unmount();
  stream.hook.imageRef.current = {};
  stream.flushLayout();
  assert.equal(stream.hook.imageRef.current.src, undefined);
});


test('audio reconfiguration closes the old decoder and discards its queued samples', () => {
  const stream = mountStream();
  stream.socket.message(audioConfig);
  stream.socket.message(audioConfig);
  assert.equal(stream.audios[0].closeCalls, 1);
  const pending = frame();
  const updatesBefore = stream.updates.length;
  stream.audios[0].callbacks.output(pending);
  assert.equal(pending.closeCalls, 1);
  assert.equal(stream.updates.length, updatesBefore);
  stream.unmount();
  assert.equal(stream.audios[1].closeCalls, 1);
});

test('a rejected audio codec releases its decoder and leaves video recoverable', () => {
  const stream = mountStream();
  stream.socket.message({ ...audioConfig, codec: 'unsupported' });
  assert.equal(stream.audios[0].closeCalls, 1);
  assert.equal(stream.socket.readyState, 1);
  stream.socket.message(videoConfig);
  assert.equal(stream.videos[0].state, 'configured');
  stream.unmount();
});

test('audio output queued before disconnect or unmount closes without publishing state', () => {
  for (const disconnect of [stream => stream.socket.finishClose(), stream => stream.unmount()]) {
    const stream = mountStream();
    stream.socket.message(audioConfig);
    disconnect(stream);
    const updatesBefore = stream.updates.length;
    const pending = frame();
    stream.audios[0].callbacks.output(pending);
    assert.equal(pending.closeCalls, 1);
    assert.equal(stream.updates.length, updatesBefore);
    stream.unmount();
  }
});

test('generated video packets reject malformed headers, foreign frames and stale callbacks', () => {
  let seed = 0x349e120;
  const byte = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 24;
  const tap = { kind: 'tap', x: 1, y: 1 };
  const stream = mountStream();
  stream.socket.message(ready);
  stream.socket.message(videoConfig);
  const decoder = stream.videos[0];
  const send = data => stream.socket.onmessage({ data });
  for (const text of ['null', '[]', '{}', 'false', '{', 'invalid']) send(text);
  for (let step = 0; step < 128; step++) {
    const generation = step % 2 ? sessionId : undefined;
    const packet = Uint8Array.from(encodeVideoFrame({
      type: 'video-frame', codec: 'h264', sessionId, generation, timestamp: step === 0 ? 0 : Number.MAX_SAFE_INTEGER - step,
      keyframe: true, data: Buffer.from(Array.from({ length: 1 + byte() }, byte)),
    }));
    const header = generation ? 85 : 49;
    const truncated = [0, 4, 13, 48, 49, header - 1, header, byte() % header];
    for (const length of truncated) send(packet.slice(0, length).buffer);
    const invalid = [[byte() % 4, 0], [4, 8 + byte() % 248], [5, 255], [13 + byte() % 36, 0]];
    if (generation) invalid.push([49 + byte() % 36, 0]);
    for (const [offset, value] of invalid) {
      const bytes = packet.slice();
      bytes[offset] = value;
      send(bytes.buffer);
    }
    assert.equal(decoder.decoded, step);
    assert.equal(stream.hook.send(tap), false);
    send(packet.buffer);
    assert.equal(decoder.decoded, step + 1);
  }
  const visible = frame();
  decoder.callbacks.output(visible);
  assert.equal(visible.closeCalls, 1);
  assert.equal(stream.hook.send(tap), true);
  stream.unmount();
  const late = frame(), before = stream.updates.length;
  decoder.callbacks.output(late);
  assert.equal(late.closeCalls, 1);
  assert.equal(stream.hook.send(tap), false);
  assert.equal(stream.updates.length, before);
});

test('hidden NVENC startup waits for a visible refresh then enforces the first frame deadline', () => {
  const stream = mountStream();
  stream.socket.message(ready);
  stream.hide(true);
  stream.socket.message(nvencConfig);
  stream.videos[0].callbacks.output(frame());
  const timeout = stream.timers.values().next().value;
  stream.timers.clear();
  timeout();
  assert.equal(stream.timers.size, 0);
  assert.equal(stream.socket.readyState, 1);
  stream.hide(false);
  assert.equal(stream.timers.size, 1);
  stream.timers.values().next().value();
  assert.equal(stream.socket.readyState, 2);
  stream.unmount();
});

test('NVENC absorbs three-frame bursts at 60 Hz, discards stale batches and never pads the FPS count', () => {
  const stream = mountStream();
  stream.socket.message(nvencConfig);
  const output = pts => stream.videos[0].callbacks.output({ ...frame(), timestamp: pts });
  for (let i = 0; i < 180; i += 3) {
    for (let j = 0; j < 3; j++) output(Math.round((i + j + 1) * 1e6 / 60));
    for (let j = 0; j < 3; j++) { stream.refresh(); stream.advance(1000 / 60); }
  }
  assert.equal(stream.drawn.length, 180);
  output(4000000); output(4070000);
  stream.refresh();
  assert.equal(stream.drawn.at(-1).timestamp, 4070000);
  output(4090000); output(4100000);
  stream.advance(70); stream.refresh(); stream.refresh();
  assert.equal(stream.drawn.length, 182);
  assert.equal(stream.drawn.at(-1).timestamp, 4100000);
  stream.unmount();
});

test('a stream publishes only changed metadata while counting all displayed frames', () => {
  const stream = mountStream();
  stream.socket.message(videoConfig);
  const output = stream.videos[0].callbacks.output;
  output(frame());
  const first = stream.updates.length;
  for (let i = 1; i < 60; i++) output(frame());
  assert.equal(stream.updates.length, first);
  assert.equal(stream.drawn.length, 60);
  stream.advance(1000);
  stream.intervals.get(1000)();
  assert.equal(stream.updates.at(-1)({ fps: null }).fps, 60);
  output({ ...frame(), displayWidth: 20 });
  assert.equal(stream.updates.at(-1)({ width: 10, height: 10 }).width, 20);
  stream.unmount();
});

test('generated late events after an offline transition cannot revive a half-open connection', () => {
  let seed = 0x9acd07;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  for (const transport of [videoConfig, nvencConfig]) {
    const stream = mountStream();
    const { socket } = stream;
    socket.onopen();
    socket.message(ready);
    socket.message(transport);
    socket.message(audioConfig);
    const lateEvents = [
      socket.onopen, socket.onclose, socket.onerror,
      socket.onmessage.bind(null, { data: JSON.stringify(ready) }),
      socket.onmessage.bind(null, { data: JSON.stringify(transport) }),
      ...stream.intervals.values(), ...stream.timers.values(),
    ];
    const video = stream.videos[0], audio = stream.audios[0];
    video.callbacks.output(frame());
    stream.offline();
    assert.equal(socket.readyState, 2);
    const updates = stream.updates.length;
    const sent = socket.sent.length;
    for (let step = 0; step < 100; step++) {
      if (step === 50) stream.unmount();
      lateEvents[random() % lateEvents.length]();
      const pending = frame();
      (step % 2 ? video : audio).callbacks.output(pending);
      assert.equal(pending.closeCalls, 1);
      assert.equal(stream.hook.send({ kind: 'touch', action: 'up' }), false);
      assert.equal(stream.updates.length, updates);
      assert.equal(socket.sent.length, sent);
      assert.equal(stream.timers.size + stream.intervals.size + stream.animations.size + stream.visibility.size, 0);
      assert.equal(video.closeCalls, 1);
      assert.equal(audio.closeCalls, 1);
    }
    assert.equal(socket.closeCalls, 1);
  }
});

test('source negotiation tolerates metadata reordering and reacts to a revoked policy or codec change', async () => {
  const result = await build({
    entryPoints: [fileURLToPath(new URL('./src/session-source.ts', import.meta.url))],
    bundle: true, write: false, format: 'cjs', platform: 'browser', external: ['./i18n'],
  });
  const window = { RTCPeerConnection: class {}, RTCRtpReceiver: class {} };
  const module = { exports: {} };
  vm.runInNewContext(result.outputFiles[0].text, { module, window, require: () => ({ t: key => key }) });
  const { SessionSource } = module.exports;
  const allow = { type: 'rtc-capabilities', available: true, canSelectScrcpy: true };
  for (const codec of [videoConfig, nvencConfig, { type: 'video-config', codec: 'vp8' }]) {
    for (const first of [allow, codec]) for (const revoke of [true, false]) {
      const starts = [], reasons = [], published = [];
      const source = new SessionSource({ start: config => starts.push(config) }, value => published.push(value), value => reasons.push(value));
      source.handle(first);
      assert.equal(starts.length, 0);
      for (const message of [allow, codec, allow, codec]) source.handle(message);
      assert.equal(starts.length, 1);
      assert.equal(published.at(-1).canSelectScrcpy, true);
      assert.equal(published.at(-1).reason, '');
      if (codec.codec === 'vp8') source.handle({ type: 'frame', nativeTouches: true, mime: 'image/png' });
      assert.deepEqual(reasons, []);
      if (revoke) source.handle({ type: 'rtc-capabilities', available: false, reason: 'denied' });
      else source.handle(codec === nvencConfig ? videoConfig : nvencConfig);
      assert.deepEqual(reasons, [revoke ? 'denied' : null]);
    }
  }
});
