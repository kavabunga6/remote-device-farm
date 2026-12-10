import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { BrowserVideoStreams, browserVideoFormat } from './browser-video.mjs';
import { until, deferred } from './browser-agent-test-support.mjs';

const nal = (...bytes) => Buffer.from([0, 0, 0, 1, ...bytes]);
const aud = nal(9, 0xf0), idr = nal(0x65, 0x80), delta = nal(0x41, 0x80);
const initial = Buffer.concat([aud, nal(0x67, 0x42, 0, 0x1f, 0x80), nal(0x68, 0x80), idr, aud, delta, aud, delta]);

function fixture(options = {}) {
  let controller;
  let cancelled = 0;
  const events = [], calls = [];
  const body = new ReadableStream({ start(value) { controller = value; }, cancel() { cancelled++; } });
  const streams = new BrowserVideoStreams({ emit: event => { events.push(event); return true; },
    fetchImpl: async (...args) => { calls.push(args); return { ok: true, body }; }, ...options });
  return { streams, events, calls, body, get cancelled() { return cancelled; },
    write: data => controller.enqueue(data), finish: () => controller.close(), error: () => controller.error(new Error('private_worker_failure')),
    lease: { endpoint: 'http://127.0.0.1:12345', resourceId: randomUUID(), signal: new AbortController().signal } };
}

test('trusted worker format supports native HD/60 and rejects partial, oversized or injected values', () => {
  assert.deepEqual(browserVideoFormat(), { width: 1280, height: 720, frameRate: 20 });
  const headers = values => new Headers(Object.fromEntries(Object.entries(values).map(([key, value]) => [`x-rdf-video-${key}`, value])));
  assert.deepEqual(browserVideoFormat(headers({ width: '1920', height: '1080', 'frame-rate': '60' })), { width: 1920, height: 1080, frameRate: 60 });
  for (const values of [{ width: '1920' }, { width: '3840', height: '2160', 'frame-rate': '60' },
    { width: '1920', height: '1080', 'frame-rate': '61' }, { width: '1920;id', height: '1080', 'frame-rate': '60' }]) {
    assert.throws(() => browserVideoFormat(headers(values)), /browser_video_format/);
  }
});

test('60fps stream keeps config before IDR and accurate microsecond cadence without changing queue limits', async () => {
  const f = fixture({ fetchImpl: undefined });
  f.streams.fetchImpl = async () => ({ ok: true, body: f.body,
    headers: new Headers({ 'x-rdf-video-width': '1920', 'x-rdf-video-height': '1080', 'x-rdf-video-frame-rate': '60' }) });
  await f.streams.start('s', f.lease); f.write(initial);
  await until(() => f.events.length >= 3);
  assert.equal(f.events[0].width, 1920); assert.equal(f.events[0].height, 1080); assert.equal(f.events[0].frameRate, 60);
  assert.equal(f.events[1].keyframe, true); assert.equal(f.events[1].timestamp, 0); assert.equal(f.events[2].timestamp, 16667);
  await f.streams.close();
});

test('invalid format cancels the owned reader before readiness and cannot leak a worker response', async () => {
  const f = fixture();
  f.streams.fetchImpl = async () => ({ ok: true, body: f.body, headers: new Headers({ 'x-rdf-video-width': '9999' }) });
  await assert.rejects(f.streams.start('s', f.lease), /unavailable/);
  await until(() => f.streams.sessions.size === 0); assert.equal(f.cancelled, 1); assert.equal(f.events.length, 0);
});

test('stream emits decoder protocol, monotonic microseconds, config-before-IDR and independent leases', async () => {
  const f = fixture();
  await f.streams.start('session', f.lease);
  assert.equal(f.calls[0][0], 'http://127.0.0.1:12345/video');
  assert.equal(f.calls[0][1].method, 'GET');
  assert.equal(f.calls[0][1].redirect, 'error');
  f.write(initial);
  await until(() => f.events.length >= 3);
  const { generation } = f.events[0];
  assert.match(generation, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  assert.deepEqual(f.events[0], { type: 'video-config', sessionId: 'session', generation, codec: 'h264', width: 1280, height: 720, frameRate: 20,
    data: Buffer.concat([nal(0x67, 0x42, 0, 0x1f, 0x80), nal(0x68, 0x80)]).toString('base64') });
  assert.equal(f.events[1].keyframe, true);
  assert.equal(f.events[1].timestamp, 0);
  assert.equal(f.events[2].timestamp, 50_000);
  f.streams.keyframe('session');
  f.write(Buffer.concat([aud, delta, aud, idr, aud, delta]));
  await until(() => f.events.length === 5);
  assert.equal(f.events[3].type, 'video-config');
  assert.equal(f.events[4].keyframe, true);
  assert.ok(f.events[4].timestamp > f.events[2].timestamp);
  assert.ok(f.events.every(event => event.generation === generation));
  await f.streams.stop('session');
  assert.equal(f.cancelled, 1);
  assert.equal(f.body.locked, false);
  assert.equal(f.streams.sessions.size, 0);
  await f.streams.close();
});

test('emitter backpressure drops dependent deltas until IDR and resends retained config', async () => {
  let accepting = true;
  const sent = [];
  const f = fixture({ emit: event => { if (!accepting) return false; sent.push(event); return true; } });
  await f.streams.start('s', f.lease);
  f.write(initial);
  await until(() => sent.length === 3);
  accepting = false;
  f.write(Buffer.concat([aud, delta, aud, delta]));
  await until(() => f.streams.sessions.get('s').needsKeyframe);
  accepting = true;
  f.write(Buffer.concat([aud, delta, aud, idr, aud, delta]));
  await until(() => sent.length === 5);
  assert.equal(sent[3].type, 'video-config');
  assert.equal(sent[4].keyframe, true);
  await f.streams.close();
});

for (const ending of ['EOF', 'read error', 'malformed H264', 'idle timeout']) {
  test(`post-ready ${ending} emits one sanitized terminal event after the first frame`, async () => {
    const f = fixture({ idleMs: ending === 'idle timeout' ? 100 : 10_000 });
    await f.streams.start('s', f.lease);
    f.write(initial);
    await until(() => f.events.some(event => event.type === 'video-frame'));
    if (ending === 'EOF') f.finish();
    if (ending === 'read error') f.error();
    if (ending === 'malformed H264') f.write(Buffer.concat([aud, nal(0xff, 0x80), aud]));
    await until(() => f.streams.sessions.size === 0);
    const terminal = { type: 'video-error', sessionId: 's', generation: f.events[0].generation, reason: 'browser_video_unavailable' };
    assert.deepEqual(f.events.filter(event => event.type === 'video-error'), [terminal]);
    assert.deepEqual(f.events.at(-1), terminal);
    assert.equal(f.body.locked, false);
    await f.streams.stop('s');
    await f.streams.close();
    assert.equal(f.events.filter(event => event.type === 'video-error').length, 1);
  });
}

for (const action of ['stop', 'close', 'lease abort']) {
  test(`intentional ${action} after a frame stays silent`, async () => {
    const f = fixture(), abort = new AbortController();
    await f.streams.start('s', { ...f.lease, signal: abort.signal });
    f.write(initial);
    await until(() => f.events.some(event => event.type === 'video-frame'));
    if (action === 'lease abort') abort.abort();
    else if (action === 'stop') await f.streams.stop('s');
    else await f.streams.close();
    await until(() => f.streams.sessions.size === 0);
    assert.equal(f.events.filter(event => event.type === 'video-error').length, 0);
  });
}

test('late old-reader data and old lease abort cannot emit into a restarted token', async () => {
  const pending = deferred(), oldAbort = new AbortController();
  const events = [];
  let reads = 0, fresh;
  const oldReader = { read() { return ++reads === 1 ? Promise.resolve({ done: false, value: initial }) : pending.promise; },
    async cancel() {}, releaseLock() {} };
  const freshBody = new ReadableStream({ start(controller) { fresh = controller; } });
  let fetches = 0;
  const streams = new BrowserVideoStreams({ emit: event => { events.push(event); return true; },
    fetchImpl: async () => ({ ok: true, body: ++fetches === 1 ? { getReader: () => oldReader } : freshBody }) });
  const lease = { endpoint: 'http://127.0.0.1:1', resourceId: 'old-token', signal: oldAbort.signal };
  await streams.start('s', lease);
  await until(() => reads === 2);
  const beforeStop = events.length;
  const oldGeneration = events[0].generation;
  const stop = streams.stop('s');
  pending.resolve({ done: false, value: initial });
  await stop;
  assert.equal(events.length, beforeStop, 'aborted reader cannot emit its late chunk or terminal error');
  await streams.start('s', { ...lease, resourceId: 'new-token', signal: new AbortController().signal });
  oldAbort.abort();
  fresh.enqueue(initial);
  await until(() => events.length > beforeStop);
  assert.equal(streams.sessions.get('s').resourceId, 'new-token');
  assert.notEqual(events[beforeStop].generation, oldGeneration);
  assert.ok(events.slice(beforeStop).every(event => event.generation === events[beforeStop].generation));
  assert.equal(events.filter(event => event.type === 'video-error').length, 0);
  await streams.close();
  assert.equal(events.filter(event => event.type === 'video-error').length, 0);
});

test('capture generation is agent-owned, stable on repeated start/keyframe, and fresh on restart of the same lease', async () => {
  const controllers = [], events = [];
  const streams = new BrowserVideoStreams({ emit: event => { events.push(event); return true; }, fetchImpl: async () => ({
    ok: true, body: new ReadableStream({ start(controller) { controllers.push(controller); } }),
  }) });
  const supplied = randomUUID();
  const lease = { endpoint: 'http://127.0.0.1:1', resourceId: 'same-resource', signal: new AbortController().signal, generation: supplied };
  await streams.start('s', lease);
  controllers[0].enqueue(initial);
  await until(() => events.length >= 3);
  const first = events[0].generation;
  assert.notEqual(first, supplied);
  await streams.start('s', lease);
  streams.keyframe('s');
  controllers[0].enqueue(Buffer.concat([aud, idr, aud, delta]));
  await until(() => events.length >= 5);
  assert.equal(controllers.length, 1);
  assert.ok(events.every(event => event.generation === first));
  await streams.stop('s');
  const next = events.length;
  await streams.start('s', lease);
  controllers[1].enqueue(initial);
  await until(() => events.length >= next + 3);
  const second = events[next].generation;
  assert.notEqual(second, first);
  assert.notEqual(second, supplied);
  controllers[1].error(new Error('capture_failed'));
  await until(() => streams.sessions.size === 0);
  assert.ok(events.slice(next).every(event => event.generation === second));
  assert.equal(events.at(-1).type, 'video-error');
  await streams.close();
});

test('abort cancels a blocked reader and waits for cancellation before releasing the lease', async () => {
  const gate = deferred(), abort = new AbortController();
  const body = new ReadableStream({ cancel() { return gate.promise; } });
  const streams = new BrowserVideoStreams({ fetchImpl: async () => ({ ok: true, body }) });
  await streams.start('s', { endpoint: 'http://127.0.0.1:1', resourceId: 'resource', signal: abort.signal });
  abort.abort();
  let stopped = false;
  const stop = streams.stop('s').then(() => { stopped = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stopped, false);
  assert.equal(streams.sessions.size, 1);
  gate.resolve();
  await stop;
  assert.equal(body.locked, false);
  assert.equal(streams.sessions.size, 0);
});

test('strict endpoints reject redirects, credentials, paths, IPv6 and non-loopback before fetch', async () => {
  const f = fixture();
  for (const endpoint of ['http://localhost:1', 'http://127.0.0.2:1', 'https://127.0.0.1:1',
    'http://127.0.0.1:0', 'http://127.0.0.1:65536', 'http://127.0.0.1:1/', 'http://127.0.0.1:1/video',
    'http://a@127.0.0.1:1', 'http://[::1]:1', 'http://127.0.0.1:1?x=1']) {
    assert.throws(() => f.streams.start('s', { ...f.lease, endpoint }), /endpoint/);
  }
  assert.equal(f.calls.length, 0);
  const streams = new BrowserVideoStreams({ fetchImpl: async () => ({ ok: false, body: f.body }) });
  await assert.rejects(streams.start('s', f.lease), /unavailable/);
  await streams.close();
});

test('malformed H264, read failure and idle timeout release reader and timer', async () => {
  const f = fixture();
  await f.streams.start('s', f.lease);
  f.write(Buffer.from('JPEG is not H264'));
  await until(() => f.streams.sessions.size === 0);
  assert.equal(f.cancelled, 1);
  assert.equal(f.body.locked, false);
  const idle = fixture({ idleMs: 20 });
  await idle.streams.start('s', idle.lease);
  await until(() => idle.streams.sessions.size === 0);
  assert.equal(idle.cancelled, 1);
  assert.equal(idle.body.locked, false);
  let controller;
  const body = new ReadableStream({ start(value) { controller = value; } });
  const streams = new BrowserVideoStreams({ fetchImpl: async () => ({ ok: true, body }) });
  await streams.start('s', f.lease);
  controller.error(new Error('connection_reset'));
  await until(() => streams.sessions.size === 0);
  assert.equal(body.locked, false);
  await streams.close();
});

test('lease replacement is rejected until cleanup completes and cancellation failure cannot silently free it', async () => {
  const f = fixture();
  await f.streams.start('s', f.lease);
  assert.throws(() => f.streams.start('s', { ...f.lease, resourceId: 'replacement' }), /lease_busy/);
  assert.throws(() => f.streams.start('s', { ...f.lease, endpoint: 'http://127.0.0.1:2' }), /lease_busy/);
  await f.streams.close();
  const body = new ReadableStream({ cancel() { throw new Error('cleanup_unverified'); } });
  const streams = new BrowserVideoStreams({ fetchImpl: async () => ({ ok: true, body }) });
  await streams.start('s', f.lease);
  await assert.rejects(streams.stop('s'), /cleanup_unverified/);
  assert.equal(body.locked, false);
  assert.equal(streams.sessions.size, 1);
  await assert.rejects(streams.close(), /cleanup_pending/);
});

test('actual loopback HTTP reader is closed on stop and close is reusable after reconnect', async t => {
  const requests = [], closed = [], headers = [];
  const server = http.createServer((request, response) => {
    requests.push(request.url);
    headers.push(request.headers);
    request.on('close', () => closed.push(request.url));
    if (request.headers.origin !== undefined || Object.keys(request.headers).some(name => name.startsWith('sec-fetch-'))) {
      response.writeHead(403); response.end(); return;
    }
    response.writeHead(200, { 'content-type': 'video/h264' });
    response.write(initial);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const streams = new BrowserVideoStreams({ emit: () => true });
  t.after(async () => { await streams.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const lease = { endpoint: `http://127.0.0.1:${server.address().port}`, resourceId: 'resource', signal: new AbortController().signal };
  await streams.start('s', lease);
  await streams.close();
  await until(() => closed.length === 1);
  await streams.start('s', lease);
  await streams.stop('s');
  await until(() => closed.length === 2);
  assert.deepEqual(requests, ['/video', '/video']);
  assert.ok(headers.every(value => value.host === `127.0.0.1:${server.address().port}` && value.origin === undefined
    && !Object.keys(value).some(name => name.startsWith('sec-fetch-'))));
});
