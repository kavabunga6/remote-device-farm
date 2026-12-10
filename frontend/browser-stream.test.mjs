import assert from 'node:assert/strict';
import test from 'node:test';
import { load, i18n } from './browser-test-support.mjs';

const id = 'bdb00000-1111-2222-3333-444444444444';
const config = { type: 'video-config', codec: 'h264', data: 'AAAAAWdCwB4AAAAA', width: 1280, height: 720 };
const frame = { type: 'video-frame', data: 'AAAAAWUAAA==', keyframe: true, timestamp: 1000000 };
const generation = index => `abc00000-1111-4222-8333-${String(index).padStart(12, '0')}`;
async function harness() {
  let cursor = 0, effects = [], now = 0;
  const slots = [], timers = new Map(), sockets = [], decoders = [], drawn = [], chunks = [], closed = [], clears = [];
  const document = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  const window = Object.assign(new EventTarget(), { VideoDecoder: true });
  const canvas = { width: 1280, height: 720, getContext: () => ({ drawImage: value => drawn.push(value.timestamp), clearRect() { clears.push(now); } }) };
  let dimensions = { displayWidth: 1280, displayHeight: 720 };
  class VideoDecoder {
    state = 'unconfigured'; decodeQueueSize = 0;
    constructor(options) { this.options = options; decoders.push(this); }
    configure(value) { this.config = value; this.state = 'configured'; }
    decode(chunk) { chunks.push(chunk); if (!this.stalled) this.options.output({ ...dimensions, timestamp: chunk.timestamp, close: () => closed.push(chunk.timestamp) }); }
    reset() { this.state = 'unconfigured'; }
    close() { this.state = 'closed'; }
  }
  class WebSocket {
    static OPEN = 1; readyState = 0; sent = [];
    constructor(url) { this.url = url; sockets.push(this); }
    send(value) { this.sent.push(JSON.parse(value)); }
    close() { this.readyState = 3; }
    open() { this.readyState = 1; this.onopen?.(); }
    message(value) { this.onmessage?.({ data: typeof value === 'string' ? value : JSON.stringify(value) }); }
  }
  const media = await load('session-media', {});
  const { SessionVideo } = await load('session-video', { './i18n': i18n, './session-media': media },
    { window, VideoDecoder, EncodedVideoChunk: class { constructor(value) { Object.assign(this, value); } }, performance: { now: () => now } });
  const react = {
    useRef: initial => { const index = cursor++; return slots[index] ??= { current: initial === null ? canvas : initial }; },
    useState: initial => { const index = cursor++; if (!(index in slots)) slots[index] = initial; return [slots[index], value => { slots[index] = value; }]; },
    useEffect: (effect, deps) => { const index = cursor++; if (!slots[index] || deps.some((value, i) => value !== slots[index].deps[i])) effects.push(() => { slots[index]?.cleanup?.(); slots[index] = { deps, cleanup: effect() }; }); },
  };
  const control = await load('stream-control', {});
  const mod = await load('useBrowserStream', { react, './api': { sessionSocketUrl: value => `wss://farm/api/sessions/${value}/stream` }, './session-video': { SessionVideo }, './stream-control': control },
    { window, document, globalThis: { isSecureContext: true }, WebSocket, performance: { now: () => now },
      setTimeout: (fn, delay) => { timers.set(fn, { interval: false, delay }); return fn; }, clearTimeout: fn => timers.delete(fn),
      setInterval: (fn, delay) => { timers.set(fn, { interval: true, delay }); return fn; }, clearInterval: fn => timers.delete(fn) });
  return { sockets, decoders, drawn, chunks, closed, clears, timers, window, canvas,
    dimensions(value) { dimensions = value; },
    render(enabled = true, scope = 'owner', sessionId = id, epoch = 0) { cursor = 0; const result = mod.useBrowserStream(sessionId, enabled, scope, epoch); const pending = effects; effects = []; pending.forEach(fn => fn()); return result; },
    tick(ms = 2000) { now += ms; for (const [fn, timer] of [...timers]) { if (!timer.interval) timers.delete(fn); fn(); } },
    hide() { document.visibilityState = 'hidden'; document.dispatchEvent(new Event('visibilitychange')); },
    show() { document.visibilityState = 'visible'; document.dispatchEvent(new Event('visibilitychange')); },
    unmount() { slots.forEach(slot => slot?.cleanup?.()); },
  };
}

test('read-only H264 decodes two distinct timestamps and closes every VideoFrame', async () => {
  const h = await harness(); h.render(); const socket = h.sockets[0]; socket.open();
  socket.message(config); socket.message(frame); socket.message({ ...frame, keyframe: false, timestamp: 1500000 });
  assert.deepEqual(h.drawn, [1000000, 1500000]); assert.deepEqual(h.closed, h.drawn);
  assert.equal(h.chunks[1].type, 'delta'); assert.equal(h.render().status, 'live');
  assert.ok(socket.sent.some(message => message.type === 'request-keyframe'));
  assert.ok(socket.sent.every(message => ['ping', 'request-keyframe'].includes(message.type)));
  assert.equal(new URL(socket.url).pathname, `/api/sessions/${id}/stream`); assert.equal(new URL(socket.url).search, '');
  h.tick(); assert.equal(h.render().fps, 1); h.unmount(); assert.equal(h.decoders[0].state, 'closed'); assert.equal(h.timers.size, 0);
});

test('native HD preserves 1080 cropped display pixels, accepts60fps and rejects unexpected decoded allocations', async () => {
  const h = await harness(); h.render(); const socket = h.sockets[0]; socket.open();
  h.dimensions({ displayWidth: 1920, displayHeight: 1080, codedWidth: 1920, codedHeight: 1088 });
  socket.message({ ...config, width: 1920, height: 1080, frameRate: 60 }); socket.message(frame);
  assert.equal(h.canvas.width, 1920); assert.equal(h.canvas.height, 1080); assert.equal(h.render().status, 'live');
  h.dimensions({ displayWidth: 3840, displayHeight: 2160 }); socket.message({ ...frame, keyframe: false, timestamp: 1016667 });
  assert.equal(h.render().status, 'unsupported'); assert.equal(h.canvas.width, 1920); assert.equal(h.canvas.height, 1080);
  assert.equal(h.closed.length, 2); h.unmount();
});

test('hidden, revoked, unauthorized and unmounted subscriptions release decoder/socket/timers', async () => {
  for (const action of [h => h.hide(), h => h.render(false), h => h.window.dispatchEvent(new Event('rdf:unauthorized')), h => h.unmount()]) {
    const h = await harness(); h.render(); const socket = h.sockets[0]; socket.open(); socket.message(config); socket.message(frame);
    const late = socket.onmessage; action(h);
    assert.equal(socket.readyState, 3); assert.equal(h.decoders[0].state, 'closed'); assert.equal(h.timers.size, 0);
    late({ data: JSON.stringify(frame) }); assert.equal(h.drawn.length, 1); h.unmount();
  }
});

test('visibility resume waits for fresh metadata enablement; owner scope change replaces socket', async () => {
  const h = await harness(); h.render(); const old = h.sockets[0]; old.open();
  old.message({ ...config, generation: generation(1) }); old.message({ ...frame, generation: generation(1) });
  assert.equal(h.render().isHealthy(), true); h.hide(); h.render(false); h.show();
  assert.equal(old.readyState, 3); assert.equal(h.render(false).isHealthy(), false); assert.equal(h.sockets.length, 1);
  h.render(true); assert.equal(h.sockets.length, 2);
  const fresh = h.sockets[1]; fresh.open(); fresh.message({ ...config, generation: generation(2) });
  assert.equal(h.render().isHealthy(), false); fresh.message({ ...frame, generation: generation(2), timestamp: 0 });
  assert.equal(h.render().isHealthy(), true); assert.deepEqual(h.drawn, [1000000, 0]);
  h.render(true, 'new-owner'); assert.equal(h.sockets[1].readyState, 3); assert.equal(h.sockets.length, 3); h.unmount();
});

test('heartbeat reconnects on missing pong and policy denial never retries', async () => {
  const h = await harness(); h.render(); h.sockets[0].open(); h.tick(8000);
  assert.equal(h.sockets[0].readyState, 3); h.tick(1000); assert.equal(h.sockets.length, 2);
  h.sockets[1].open(); h.sockets[1].onclose({ code: 4403 }); assert.equal(h.timers.size, 0); h.unmount();
});

test('matching pongs and rendered frames keep observation alive without input-ready handshake', async () => {
  const h = await harness(); h.render(); const socket = h.sockets[0]; socket.open();
  socket.message(config);
  for (let index = 0; index < 8; index++) { socket.message({ ...frame, timestamp: index * 2000000 }); pong(socket); h.tick(2000); }
  assert.equal(socket.readyState, 1); assert.equal(h.sockets.length, 1); h.unmount();
});

function pong(socket) {
  const ping = socket.sent.filter(message => message.type === 'ping').at(-1);
  socket.message({ type: 'pong', id: ping.id, serverTime: 1000 });
}

test('reader failure after a rendered frame clears media and retries only three times, even if each retry renders', async () => {
  const h = await harness(); h.render();
  for (let attempt = 0; attempt < 4; attempt++) {
    const socket = h.sockets.at(-1); socket.open(); socket.message(config); socket.message(frame); pong(socket);
    assert.equal(h.render().isHealthy(), true); const cleared = h.clears.length;
    socket.message({ type: 'video-error', sessionId: id, reason: 'browser_video_unavailable' });
    assert.equal(h.render().status, 'disconnected'); assert.equal(h.render().isHealthy(), false);
    assert.equal(socket.readyState, 3); assert.equal(h.decoders.at(-1).state, 'closed'); assert.ok(h.clears.length > cleared);
    h.tick(10000);
  }
  assert.equal(h.sockets.length, 4); assert.equal(h.timers.size, 0);
  h.render(false); h.render(true); assert.equal(h.sockets.length, 4); h.unmount();
});

test('rendered-frame watchdog requests one recovery keyframe then reconnects despite healthy pongs', async () => {
  const h = await harness(); h.render(); const socket = h.sockets[0]; socket.open(); socket.message(config); socket.message(frame);
  const requests = () => socket.sent.filter(message => message.type === 'request-keyframe').length;
  const initial = requests();
  pong(socket); h.tick(2000); assert.equal(h.render().isHealthy(), true);
  pong(socket); h.tick(2000); assert.equal(h.render().isHealthy(), false); assert.equal(h.render().status, 'disconnected'); assert.equal(requests(), initial + 1);
  pong(socket); h.tick(2000); assert.equal(requests(), initial + 1); assert.equal(socket.readyState, 1);
  const cleared = h.clears.length;
  pong(socket); h.tick(2000); assert.equal(socket.readyState, 3); assert.equal(h.decoders[0].state, 'closed'); assert.ok(h.clears.length > cleared);
  h.tick(1000); assert.equal(h.sockets.length, 2); h.unmount();
});

test('incoming encoded packets do not conceal stalled decoder output', async () => {
  const h = await harness(); h.render(); const socket = h.sockets[0]; socket.open(); socket.message(config); socket.message(frame);
  h.decoders[0].stalled = true;
  for (let index = 1; index <= 4; index++) { socket.message({ ...frame, timestamp: index * 2000000 }); pong(socket); h.tick(2000); }
  assert.equal(h.drawn.length, 1); assert.equal(h.render().isHealthy(), false); assert.equal(socket.readyState, 3); h.unmount();
});

test('a freshly rendered recovery frame restores healthy input without replacing the socket', async () => {
  const h = await harness(); h.render(); const socket = h.sockets[0]; socket.open(); socket.message(config); socket.message(frame);
  pong(socket); h.tick(4000); assert.equal(h.render().isHealthy(), false);
  socket.message({ ...frame, timestamp: 4000000 }); assert.equal(h.render().status, 'live'); assert.equal(h.render().isHealthy(), true);
  pong(socket); h.tick(2000); assert.equal(socket.readyState, 1); assert.equal(h.sockets.length, 1); h.unmount();
});

test('4003 closes media permanently for this epoch, including across visibility and enablement changes', async () => {
  const h = await harness(); h.render(); const socket = h.sockets[0]; socket.open(); socket.message(config); socket.message(frame);
  const cleared = h.clears.length; socket.onclose({ code: 4003 });
  assert.equal(h.render().status, 'disconnected'); assert.equal(h.render().isHealthy(), false); assert.ok(h.clears.length > cleared);
  assert.equal(h.decoders[0].state, 'closed'); assert.equal(h.timers.size, 0);
  h.tick(60000); h.hide(); h.render(false); h.show(); h.render(true); assert.equal(h.sockets.length, 1);
  h.render(true, 'owner', id, 1); assert.equal(h.sockets.length, 2); h.unmount();
});

test('invalid UUID, image messages, wrong session sources and oversized payloads never render', async () => {
  const h = await harness(); h.render(true, 'owner', '../invalid'); assert.equal(h.sockets.length, 0);
  h.render(); const socket = h.sockets[0]; socket.open(); socket.message({ type: 'frame', mime: 'image/png', data: 'AAAA' });
  assert.equal(h.decoders.length, 0); socket.message({ ...config, sessionId: 'another' }); assert.equal(socket.readyState, 3); assert.equal(h.timers.size, 0); h.unmount();
  const bounded = await harness(); bounded.render(); bounded.sockets[0].open(); bounded.sockets[0].message('A'.repeat(4 * 1024 * 1024 + 1));
  assert.equal(bounded.sockets[0].readyState, 3); assert.equal(bounded.decoders.length, 0); bounded.unmount();
});

test('missing WebCodecs and incompatible desktop video report unsupported without fallback', async () => {
  const h = await harness(); delete h.window.VideoDecoder; h.render();
  assert.equal(h.render().status, 'unsupported'); assert.equal(h.sockets.length, 0); assert.equal(h.timers.size, 0); h.unmount();
  const incompatible = await harness(); incompatible.render(); incompatible.sockets[0].open();
  incompatible.sockets[0].message({ ...config, codec: 'vp8' });
  assert.equal(incompatible.render().status, 'unsupported'); assert.equal(incompatible.timers.size, 0); incompatible.unmount();
});

test('new capture generation resets identical configuration, queued output and frame health before zero timestamps', async () => {
  const h = await harness(); h.render(); const socket = h.sockets[0]; socket.open();
  socket.message({ ...config, generation: generation(1) }); socket.message({ ...frame, generation: generation(1) });
  h.tick(2000); assert.equal(h.render().fps, 1); const clears = h.clears.length;
  socket.message({ ...config, generation: generation(2) });
  assert.equal(h.decoders.length, 2); assert.equal(h.decoders[0].state, 'closed'); assert.ok(h.clears.length > clears);
  assert.equal(h.render().status, 'connecting'); assert.equal(h.render().isHealthy(), false); assert.equal(h.render().fps, 0);
  let closed = false;
  h.decoders[0].options.output({ displayWidth: 1280, displayHeight: 720, timestamp: 2000000, close() { closed = true; } });
  assert.equal(closed, true); assert.deepEqual(h.drawn, [1000000]);
  socket.message({ ...frame, generation: generation(2), keyframe: false, timestamp: 0 }); assert.equal(h.drawn.length, 1);
  socket.message({ ...frame, generation: generation(2), timestamp: 0 });
  assert.deepEqual(h.drawn, [1000000, 0]); assert.equal(h.render().isHealthy(), true);
  socket.message({ ...config, generation: generation(2).toUpperCase() }); assert.equal(h.decoders.length, 2); h.unmount();
});

test('retired generation config, frames and late errors cannot reset or kill the current capture', async () => {
  const h = await harness(); h.render(); const socket = h.sockets[0]; socket.open();
  for (const index of [1, 2]) { socket.message({ ...config, generation: generation(index) }); socket.message({ ...frame, generation: generation(index), timestamp: 0 }); }
  for (const message of [config, frame, { type: 'video-error', reason: 'browser_video_unavailable' }, { type: 'error' }]) {
    socket.message({ ...message, sessionId: id, generation: generation(1) });
  }
  assert.equal(socket.readyState, 1); assert.equal(h.decoders.length, 2); assert.equal(h.drawn.length, 2);
  assert.equal(h.render().status, 'live'); assert.equal(h.render().isHealthy(), true); h.unmount();
});

test('only config can accept a new generation and tagged captures cannot revert to untagged packets', async () => {
  const h = await harness(); h.render(); const socket = h.sockets[0]; socket.open();
  socket.message({ ...config, generation: generation(1) }); socket.message({ ...frame, generation: generation(1) });
  socket.message({ ...frame, generation: generation(2) });
  socket.message({ type: 'video-error', generation: generation(2), reason: 'browser_video_unavailable' });
  socket.message(config); socket.message(frame); socket.message({ type: 'video-error', reason: 'browser_video_unavailable' });
  assert.equal(socket.readyState, 1); assert.equal(h.decoders.length, 1); assert.equal(h.drawn.length, 1);
  assert.equal(h.render().isHealthy(), true); h.unmount();
});

test('legacy untagged video can transition to a tagged capture without retaining its decoder', async () => {
  const h = await harness(); h.render(); const socket = h.sockets[0]; socket.open(); socket.message(config); socket.message(frame);
  socket.message({ ...config, generation: generation(1) }); assert.equal(h.decoders[0].state, 'closed');
  assert.equal(h.render().isHealthy(), false); socket.message({ ...frame, generation: generation(1), timestamp: 0 });
  assert.deepEqual(h.drawn, [1000000, 0]); h.unmount();
});

test('generation fields must be UUID strings when supplied', async () => {
  for (const invalid of ['', 'not-a-uuid', null, 7, {}, generation(1) + 'extra']) {
    const h = await harness(); h.render(); const socket = h.sockets[0]; socket.open(); socket.message({ ...config, generation: invalid });
    assert.equal(socket.readyState, 3); assert.equal(h.decoders.length, 0); assert.equal(h.render().isHealthy(), false); h.unmount();
  }
});

test('eight retired generations are retained, then overflow closes and retries with a fresh bounded set', async () => {
  const h = await harness(); h.render(); const socket = h.sockets[0]; socket.open();
  for (let index = 1; index <= 9; index++) socket.message({ ...config, generation: generation(index) });
  assert.equal(h.decoders.length, 9); socket.message({ ...frame, generation: generation(9), timestamp: 0 });
  socket.message({ type: 'video-error', generation: generation(1), reason: 'browser_video_unavailable' }); assert.equal(socket.readyState, 1);
  socket.message({ ...config, generation: generation(10) });
  assert.equal(socket.readyState, 3); assert.equal(h.render().isHealthy(), false); assert.equal(h.decoders.length, 9);
  h.tick(1000); assert.equal(h.sockets.length, 2); const fresh = h.sockets[1]; fresh.open();
  fresh.message({ ...config, generation: generation(10) }); fresh.message({ ...frame, generation: generation(10), timestamp: 0 });
  assert.equal(h.render().isHealthy(), true); h.unmount();
});
