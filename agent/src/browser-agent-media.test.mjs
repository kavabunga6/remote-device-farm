import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { WebSocketServer } from 'ws';
import { createBrowserAgent } from './browser-agent.mjs';
import { createBrowserAgentRuntime } from './browser-agent-runtime.mjs';
import { createBrowserAgentConnection } from './browser-agent-connection.mjs';
import { BrowserVideoStreams } from './browser-video.mjs';
import { command, deferred, FakeBrowserProvider, until } from './browser-agent-test-support.mjs';

const config = { agentId: 'browser-test', name: 'test', maxPending: 64, reconnectMs: 10,
  brokerUrl: 'ws://127.0.0.1:1', token: 'test', heartbeatMs: 100_000, maintenanceMs: 100_000,
  registrationTimeoutMs: 1000, shutdownTimeoutMs: 1000, disconnectGraceMs: 1000 };

async function running(streams) {
  const provider = new FakeBrowserProvider();
  const runtime = createBrowserAgentRuntime({ provider, config, streams, logger: { warn() {} } });
  await runtime.initialize();
  const start = command('start');
  await runtime.command(start);
  const entry = provider.sessions.get(start.sessionId);
  Object.assign(entry, { token: 'trusted-token', mediaEndpoint: 'http://127.0.0.1:12345' });
  return { provider, runtime, entry, sessionId: start.sessionId };
}

test('only stream start/stop/keyframe/relay opt-out bypass a blocked WebDriver lane', async () => {
  const calls = [];
  const streams = { start: (...args) => { calls.push(['start', ...args]); return { streaming: true }; },
    stop: id => { calls.push(['stop', id]); }, keyframe: id => { calls.push(['keyframe', id]); }, close() {} };
  const f = await running(streams);
  f.provider.requestGate = deferred();
  const request = f.runtime.command(command('webdriver', f.sessionId)).catch(error => error);
  await until(() => f.provider.requests === 1);
  await f.runtime.command(command('stream-start', f.sessionId, { endpoint: 'http://attacker:1', resourceId: 'attacker' }));
  assert.deepEqual(calls[0], ['start', f.sessionId, { endpoint: f.entry.mediaEndpoint,
    resourceId: f.entry.token, signal: f.entry.abort.signal }]);
  await f.runtime.command(command('video-keyframe', f.sessionId));
  await f.runtime.command(command('stream-stop', f.sessionId));
  await f.runtime.command(command('stream-start', f.sessionId, { relayMedia: false }));
  assert.deepEqual(calls.slice(1).map(call => call[0]), ['keyframe', 'stop', 'stop']);
  await f.runtime.command(command('stop', f.sessionId));
  await request;
  await f.runtime.shutdown();
});

test('browser input shares the WebDriver mutation lane and forwards its required deadline', async () => {
  const f = await running();
  const driver = deferred(), inputGate = deferred(), calls = [];
  let context;
  Object.defineProperty(f.provider, 'ops', { value: {
    webdriver: async () => { calls.push('webdriver'); await driver.promise; },
    'browser-input': async (entry, params, value) => {
      assert.equal(entry, f.entry);
      assert.deepEqual(params, { text: 'hello' });
      context = value;
      calls.push('input');
      await inputGate.promise;
    },
  } });
  await assert.rejects(f.runtime.command(command('browser-input', f.sessionId)), /deadline/);
  const first = f.runtime.command(command('webdriver', f.sessionId));
  const message = { ...command('browser-input', f.sessionId, { text: 'hello' }), deadlineAt: Date.now() + 10_000 };
  const input = f.runtime.command(message);
  const next = f.runtime.command(command('webdriver', f.sessionId));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['webdriver']);
  driver.resolve();
  await first;
  await until(() => calls.length === 2);
  assert.deepEqual(calls, ['webdriver', 'input']);
  assert.deepEqual(context, { sessionId: f.sessionId, deadlineAt: message.deadlineAt });
  inputGate.resolve();
  await Promise.all([input, next]);
  assert.deepEqual(calls, ['webdriver', 'input', 'webdriver']);
  await f.runtime.shutdown();
});

test('stop immediately aborts blocked WebDriver and drains queued input without invoking it', async () => {
  const f = await running();
  const driver = deferred();
  let inputCalls = 0;
  Object.defineProperty(f.provider, 'ops', { value: {
    webdriver: async () => { f.provider.requests++; await driver.promise; },
    'browser-input': async () => { inputCalls++; },
  } });
  const request = f.runtime.command(command('webdriver', f.sessionId));
  const input = f.runtime.command({ ...command('browser-input', f.sessionId), deadlineAt: Date.now() + 10_000 });
  const rejected = assert.rejects(input, /browser_session_stopped/);
  await until(() => f.provider.requests === 1);
  assert.equal(inputCalls, 0);
  const stop = f.runtime.command(command('stop', f.sessionId));
  assert.equal(f.entry.abort.signal.aborted, true);
  assert.equal(f.provider.stopped.length, 0);
  driver.resolve();
  await Promise.all([request, rejected, stop]);
  assert.equal(inputCalls, 0);
  assert.equal(f.provider.sessions.size, 0);
  await f.runtime.shutdown();
});

test('session stop aborts video immediately while driver ignores abort and verifies reader cleanup before provider stop', async () => {
  const driver = deferred(), cancelled = deferred(), cleanup = deferred();
  const body = new ReadableStream({ cancel() { cancelled.resolve(); return cleanup.promise; } });
  const streams = new BrowserVideoStreams({ fetchImpl: async () => ({ ok: true, body }) });
  const f = await running(streams);
  Object.defineProperty(f.provider, 'ops', { value: { webdriver: () => { f.provider.requests++; return driver.promise; } } });
  const request = f.runtime.command(command('webdriver', f.sessionId));
  await until(() => f.provider.requests === 1);
  await f.runtime.command(command('stream-start', f.sessionId));
  const stop = f.runtime.command(command('stop', f.sessionId));
  await cancelled.promise;
  assert.equal(f.provider.stopped.length, 0);
  assert.equal(f.provider.sessions.size, 1);
  driver.resolve({});
  await request;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.provider.stopped.length, 0);
  cleanup.resolve();
  await stop;
  assert.equal(body.locked, false);
  assert.equal(streams.sessions.size, 0);
  assert.equal(f.provider.sessions.size, 0);
  await f.runtime.shutdown();
});

test('unready and missing media leases cannot stream; UUID and max-job limits apply to realtime work', async () => {
  const gate = deferred();
  const streams = { start: () => gate.promise, stop() {}, close() {} };
  const f = await running(streams);
  await assert.rejects(f.runtime.command({ ...command('stream-start', f.sessionId), id: 'bad' }), /invalid_command/);
  f.entry.ready = false;
  await assert.rejects(f.runtime.command(command('stream-start', f.sessionId)), /session_unavailable/);
  f.entry.ready = true;
  const endpoint = f.entry.mediaEndpoint;
  delete f.entry.mediaEndpoint;
  await assert.rejects(f.runtime.command(command('stream-start', f.sessionId)), /video_unavailable/);
  f.entry.mediaEndpoint = endpoint;
  const jobs = Array.from({ length: 48 }, () => f.runtime.command(command('stream-start', f.sessionId)));
  await assert.rejects(f.runtime.command(command('stream-start', f.sessionId)), /busy/);
  await f.runtime.command(command('stream-stop', f.sessionId));
  gate.resolve({ streaming: true });
  await Promise.all(jobs);
  await f.runtime.shutdown();
});

test('startup failure, reconciliation and shutdown close media before provider cleanup; failure retains lease', async () => {
  const order = [];
  let fail = false;
  const streams = { stop: async id => { order.push(['video', id]); if (fail) throw new Error('cleanup_failed'); }, close() { order.push(['close']); } };
  const f = await running(streams);
  const original = f.provider.stop.bind(f.provider);
  f.provider.stop = async id => { order.push(['provider', id]); await original(id); };
  fail = true;
  await assert.rejects(f.runtime.command(command('stop', f.sessionId)), /cleanup_failed/);
  assert.equal(f.provider.sessions.size, 1);
  assert.equal(f.provider.stopped.length, 0);
  fail = false;
  f.provider.lost = [f.sessionId];
  await f.runtime.maintain();
  assert.ok(order.findIndex(item => item[0] === 'video') < order.findIndex(item => item[0] === 'provider'));
  f.provider.start = async () => { throw new Error('startup_failure'); };
  const start = command('start');
  await assert.rejects(f.runtime.command(start), /startup_failure/);
  assert.deepEqual(order.at(-1), ['video', start.sessionId]);
  await f.runtime.shutdown();
  assert.equal(order.at(-1)[0], 'close');
});

test('shutdown isolates a real reader cancellation failure and retains only the affected lease', async () => {
  const cancellationError = new Error('reader_cancel_failed');
  const failedBody = new ReadableStream({ cancel() { throw cancellationError; } });
  const healthyBody = new ReadableStream();
  const bodies = [failedBody, healthyBody];
  const streams = new BrowserVideoStreams({ fetchImpl: async () => ({ ok: true, body: bodies.shift() }) });
  const f = await running(streams);
  const healthy = command('start');
  await f.runtime.command(healthy);
  Object.assign(f.provider.sessions.get(healthy.sessionId), { token: 'healthy-token', mediaEndpoint: f.entry.mediaEndpoint });
  await f.runtime.command(command('stream-start', f.sessionId));
  await f.runtime.command(command('stream-start', healthy.sessionId));

  const shutdown = f.runtime.shutdown();
  await assert.rejects(shutdown, /cleanup_pending/);
  assert.deepEqual(f.provider.stopped, [healthy.sessionId]);
  assert.equal(f.provider.sessions.has(healthy.sessionId), false);
  assert.equal(f.provider.sessions.get(f.sessionId), f.entry);
  assert.equal(f.entry.cleanupPending, true);
  assert.equal(f.entry.ready, false);
  assert.equal(streams.sessions.has(f.sessionId), true);
  assert.equal(streams.sessions.has(healthy.sessionId), false);
  assert.equal(failedBody.locked, false);
  assert.equal(healthyBody.locked, false);
  await f.runtime.maintain();
  assert.deepEqual(f.provider.stopped, [healthy.sessionId], 'closing maintenance cannot repair a stranded healthy lease');
  await assert.rejects(f.runtime.shutdown(), /cleanup_pending/);
  assert.equal(f.provider.sessions.has(f.sessionId), true);
});

test('a blocked real reader retains its lease without blocking healthy cleanup before the shutdown deadline', async t => {
  const cleanup = deferred();
  const blockedBody = new ReadableStream({ cancel() { return cleanup.promise; } });
  const healthyBody = new ReadableStream();
  const bodies = [blockedBody, healthyBody];
  const streams = new BrowserVideoStreams({ fetchImpl: async () => ({ ok: true, body: bodies.shift() }) });
  const f = await running(streams);
  const healthy = command('start');
  await f.runtime.command(healthy);
  Object.assign(f.provider.sessions.get(healthy.sessionId), { token: 'healthy-token', mediaEndpoint: f.entry.mediaEndpoint });
  await f.runtime.command(command('stream-start', f.sessionId));
  await f.runtime.command(command('stream-start', healthy.sessionId));
  const connection = createBrowserAgentConnection({ config: { ...config, shutdownTimeoutMs: 100 }, runtime: f.runtime,
    WebSocketImpl: Socket, logger: { warn() {}, error() {} } });
  t.after(async () => { cleanup.resolve(); await f.runtime.shutdown(); });

  assert.equal((await connection.stop()).exitCode, 1);
  assert.deepEqual(f.provider.stopped, [healthy.sessionId]);
  assert.equal(f.provider.sessions.has(healthy.sessionId), false);
  assert.equal(f.provider.sessions.get(f.sessionId), f.entry);
  assert.equal(f.entry.cleanupPending, true);
  assert.equal(healthyBody.locked, false);
  assert.equal(blockedBody.locked, true);
});

for (const fails of [false, true]) test(`shutdown closes orphan media without provider sessions, cancellation fails: ${fails}`, async () => {
  let cancelled = false;
  const body = new ReadableStream({ cancel() { cancelled = true; if (fails) throw new Error('orphan_cancel_failed'); } });
  const streams = new BrowserVideoStreams({ fetchImpl: async () => ({ ok: true, body }) });
  const provider = new FakeBrowserProvider();
  const runtime = createBrowserAgentRuntime({ provider, config, streams });
  await runtime.initialize();
  const sessionId = command('start').sessionId;
  await streams.start(sessionId, { endpoint: 'http://127.0.0.1:12345', resourceId: 'orphan', signal: new AbortController().signal });

  if (fails) await assert.rejects(runtime.shutdown(), /cleanup_pending/);
  else await runtime.shutdown();
  assert.equal(cancelled, true);
  assert.equal(body.locked, false);
  assert.equal(streams.sessions.has(sessionId), fails);
  assert.deepEqual(provider.stopped, []);
});

test('provider report advertises video only for a ready media-capable running resource', async () => {
  const f = await running({ stop() {}, close() {} });
  assert.deepEqual(f.runtime.report('heartbeat').providers[0].capabilities, ['webdriver']);
  const describe = f.provider.activeSessions.bind(f.provider);
  f.provider.activeSessions = () => describe().map(session => ({ ...session, capabilities: ['webdriver', 'video'] }));
  assert.deepEqual(f.runtime.report('heartbeat').providers[0].capabilities, ['webdriver', 'video']);
  f.entry.ready = false;
  assert.deepEqual(f.runtime.report('heartbeat').providers[0].capabilities, ['webdriver']);
  await f.runtime.shutdown();
});

class Socket extends EventEmitter {
  static instances = [];
  readyState = 1;
  bufferedAmount = 0;
  sent = [];
  constructor() { super(); Socket.instances.push(this); }
  send(raw, callback) { this.sent.push(JSON.parse(raw)); callback?.(); }
  ping() { this.emit('pong'); }
  terminate() { this.readyState = 3; this.emit('close', 1006); }
  close(code) { this.readyState = 3; this.emit('close', code); }
  message(message) { this.emit('message', Buffer.from(JSON.stringify(message)), false); }
}

test('media transport drops deltas at 256KiB, resumes with config+IDR, keeps control live, and stops on reconnect', async t => {
  let emit, stopped = 0;
  const runtime = { initialize() {}, maintain() {}, report: type => ({ type, hostId: config.agentId }),
    setMediaEmitter(handler) { emit = handler; }, stopMedia() { stopped++; }, shutdown() {},
    async command() { return { ok: true }; }, cancelCommand() {} };
  const connection = createBrowserAgentConnection({ config, runtime, WebSocketImpl: Socket, logger: { warn() {}, error() {} } });
  t.after(() => connection.stop());
  await connection.start();
  const socket = Socket.instances.at(-1);
  socket.emit('open');
  socket.message({ type: 'welcome', hostId: config.agentId });
  const configEvent = { type: 'video-config', sessionId: 's', codec: 'h264', width: 1280, height: 720, data: 'config' };
  const frame = { type: 'video-frame', sessionId: 's', keyframe: true, timestamp: 0, data: 'idr' };
  assert.equal(emit(configEvent), true);
  assert.equal(emit(frame), true);
  assert.deepEqual(socket.sent.slice(-2), [configEvent, frame]);
  socket.bufferedAmount = 256 * 1024;
  assert.equal(emit({ ...frame, keyframe: false }), false);
  const request = command('video-keyframe');
  socket.message(request);
  await until(() => socket.sent.some(event => event.type === 'result'));
  assert.equal(socket.readyState, 1);
  socket.bufferedAmount = 0;
  assert.equal(emit({ ...frame, keyframe: false }), false);
  assert.equal(emit(frame), true);
  assert.deepEqual(socket.sent.slice(-2), [configEvent, frame]);
  socket.bufferedAmount = 256 * 1024;
  const terminal = { type: 'video-error', sessionId: 's', reason: 'browser_video_unavailable' };
  assert.equal(emit({ ...terminal, reason: 'private-worker-error', data: 'not forwarded' }), true);
  assert.deepEqual(socket.sent.at(-1), terminal, 'terminal notification bypasses frame backpressure and strips untrusted fields');
  assert.equal(emit(terminal), false);
  assert.equal(emit(frame), false);
  assert.equal(emit(configEvent), false);
  assert.equal(socket.sent.filter(event => event.type === 'video-error').length, 1);
  const restart = command('stream-start', 's');
  socket.message(restart);
  await until(() => socket.sent.some(event => event.type === 'result' && event.id === restart.id));
  socket.bufferedAmount = 0;
  assert.equal(emit(configEvent), true);
  assert.equal(emit(frame), true);
  socket.terminate();
  assert.equal(emit(frame), false);
  await until(() => stopped === 1);
  await until(() => Socket.instances.at(-1) !== socket);
  const fresh = Socket.instances.at(-1);
  fresh.emit('open');
  fresh.message({ type: 'welcome', hostId: config.agentId });
  assert.equal(emit(frame), false, 'old config is not carried across reconnect');
  assert.equal(emit(configEvent), true);
  assert.equal(emit(frame), true);
  assert.deepEqual(fresh.sent.slice(-2), [configEvent, frame]);
});

test('capture generations fence late config, frames and errors and preserve retirement across explicit starts', async t => {
  let emit;
  const runtime = { initialize() {}, maintain() {}, report: type => ({ type, hostId: config.agentId }),
    setMediaEmitter(handler) { emit = handler; }, stopMedia() {}, shutdown() {}, async command() { return {}; }, cancelCommand() {} };
  const connection = createBrowserAgentConnection({ config, runtime, WebSocketImpl: Socket, logger: { warn() {}, error() {} } });
  t.after(() => connection.stop());
  await connection.start();
  const socket = Socket.instances.at(-1);
  socket.emit('open');
  socket.message({ type: 'welcome', hostId: config.agentId });
  const sessionId = command('start').sessionId;
  const first = randomUUID(), second = randomUUID(), third = randomUUID();
  const configEvent = generation => ({ type: 'video-config', sessionId, generation, codec: 'h264', width: 1280, height: 720, data: `config-${generation}` });
  const frame = (generation, keyframe = true) => ({ type: 'video-frame', sessionId, generation, keyframe, timestamp: 0, data: `frame-${generation}` });
  const error = generation => ({ type: 'video-error', sessionId, generation, reason: 'browser_video_unavailable' });
  assert.equal(emit(configEvent(first)), true);
  assert.equal(emit(frame(first)), true);
  assert.equal(emit(frame(second)), false, 'new frame cannot use the previous generation config');
  assert.equal(emit(error(second)), false, 'unannounced error cannot terminate the current generation');
  for (const generation of [null, 'not-a-uuid', {}, 123]) assert.equal(emit(configEvent(generation)), false);
  assert.equal(emit({ ...configEvent(second), codec: 'jpeg' }), false);
  assert.equal(emit({ ...configEvent(second), data: 'x'.repeat(192 * 1024 + 1) }), false);
  assert.equal(emit(configEvent(second)), true);
  assert.equal(emit(frame(second, false)), false, 'new generation must resume at IDR');
  assert.equal(emit(frame(second)), true);
  assert.deepEqual(socket.sent.slice(-2), [configEvent(second), frame(second)]);
  const sent = socket.sent.length;
  for (const event of [configEvent(first), frame(first), frame(first, false), error(first),
    { ...configEvent(undefined) }, frame(undefined), error(undefined)]) assert.equal(emit(event), false);
  assert.equal(socket.sent.length, sent, 'retired and legacy events cannot reactivate or poison the new generation');
  assert.equal(emit(frame(second, false)), true);
  socket.bufferedAmount = 512 * 1024;
  assert.equal(emit(error(second)), true);
  assert.deepEqual(socket.sent.at(-1), error(second));
  assert.equal(emit(error(second)), false);
  socket.bufferedAmount = 0;
  assert.equal(emit(configEvent(third)), true, 'fresh config rearms the terminal latch');
  assert.equal(emit(frame(third)), true);
  assert.equal(emit(error(second)), false);
  const restart = command('stream-start', sessionId, { generation: first });
  socket.message(restart);
  await until(() => socket.sent.some(event => event.type === 'result' && event.id === restart.id));
  assert.equal(emit(configEvent(first)), false, 'command params cannot revive a retired generation');
  assert.equal(emit(error(second)), false, 'explicit start must not erase retired generation history');
  assert.equal(emit(configEvent(third)), true, 'idempotent start retains the current capture generation');
  assert.equal(emit(frame(third)), true);
  assert.deepEqual(socket.sent.slice(-2), [configEvent(third), frame(third)]);
  assert.equal(emit(error(third)), true);
  const retry = command('stream-start', sessionId);
  socket.message(retry);
  await until(() => socket.sent.some(event => event.type === 'result' && event.id === retry.id));
  assert.equal(emit(configEvent(third)), false, 'terminal capture remains retired after retry');
  assert.equal(emit(error(third)), false);
  const fourth = randomUUID();
  assert.equal(emit(error(fourth)), true, 'a fresh capture can fail before it has emitted config');
  assert.deepEqual(socket.sent.at(-1), error(fourth));
  const recent = [];
  for (let index = 0; index < 12; index++) {
    const generation = randomUUID();
    recent.push(generation);
    assert.equal(emit(configEvent(generation)), true);
    assert.equal(emit(frame(generation)), true);
  }
  for (const retired of recent.slice(-9, -1)) {
    assert.equal(emit(configEvent(retired)), false);
    assert.equal(emit(frame(retired)), false);
    assert.equal(emit(error(retired)), false);
  }
  assert.equal(emit(frame(recent.at(-1), false)), true);
  assert.equal(connection.connected, true);
});

test('reader failure after a frame reaches a healthy broker once without ending the lease or socket', async t => {
  let controller;
  const body = new ReadableStream({ start(value) { controller = value; } });
  const streams = new BrowserVideoStreams({ fetchImpl: async () => ({ ok: true, body }) });
  const f = await running(streams);
  const connection = createBrowserAgentConnection({ config, runtime: f.runtime, WebSocketImpl: Socket, logger: { warn() {}, error() {} } });
  t.after(() => connection.stop());
  await connection.start();
  const socket = Socket.instances.at(-1);
  socket.emit('open');
  socket.message({ type: 'welcome', hostId: config.agentId });
  socket.message(command('stream-start', f.sessionId));
  await until(() => body.locked);
  const nal = (...bytes) => Buffer.from([0, 0, 0, 1, ...bytes]);
  controller.enqueue(Buffer.concat([nal(9, 0xf0), nal(0x67, 0x42, 0, 0x1f, 0x80), nal(0x68, 0x80),
    nal(0x65, 0x80), nal(9, 0xf0), nal(0x41, 0x80), nal(9, 0xf0), nal(0x41, 0x80)]));
  await until(() => socket.sent.some(event => event.type === 'video-frame'));
  socket.bufferedAmount = 512 * 1024;
  controller.error(new Error('private_backend_failure'));
  await until(() => socket.sent.some(event => event.type === 'video-error'));
  assert.deepEqual(socket.sent.filter(event => event.type === 'video-error'), [
    { type: 'video-error', sessionId: f.sessionId, generation: socket.sent.find(event => event.type === 'video-config').generation,
      reason: 'browser_video_unavailable' },
  ]);
  socket.ping();
  const request = command('webdriver', f.sessionId);
  socket.message(request);
  await until(() => socket.sent.some(event => event.type === 'result' && event.id === request.id));
  assert.equal(socket.sent.find(event => event.id === request.id).ok, true);
  assert.equal(connection.connected, true);
  assert.equal(socket.readyState, 1);
  assert.equal(f.provider.sessions.size, 1);
  await until(() => streams.sessions.size === 0);
  assert.equal(body.locked, false);
  assert.equal(socket.sent.filter(event => event.type === 'video-error').length, 1);
});

test('default agent wires real HTTP Annex B through broker WebSocket and disconnect immediately stops the reader', async t => {
  let readerClosed = false, peer;
  const nal = (...bytes) => Buffer.from([0, 0, 0, 1, ...bytes]);
  const worker = http.createServer((request, response) => {
    assert.equal(request.url, '/video');
    request.on('close', () => { readerClosed = true; });
    response.writeHead(200, { 'content-type': 'video/h264' });
    response.write(Buffer.concat([nal(9, 0xf0), nal(0x67, 0x42, 0, 0x1f, 0x80), nal(0x68, 0x80),
      nal(0x65, 0x80), nal(9, 0xf0), nal(0x41, 0x80), nal(9, 0xf0), nal(0x41, 0x80)]));
  });
  await new Promise(resolve => worker.listen(0, '127.0.0.1', resolve));
  const broker = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise(resolve => broker.once('listening', resolve));
  const events = [];
  broker.on('connection', socket => {
    peer = socket;
    socket.on('message', raw => {
      const event = JSON.parse(raw.toString());
      events.push(event);
      if (event.type === 'hello') socket.send(JSON.stringify({ type: 'welcome', hostId: config.agentId }));
    });
  });
  const provider = new FakeBrowserProvider();
  const agent = await createBrowserAgent({ provider, config: { ...config, reconnectMs: 1000,
    brokerUrl: `ws://127.0.0.1:${broker.address().port}/agent/connect` }, logger: { warn() {}, error() {} } });
  t.after(async () => {
    await agent.stop();
    peer?.terminate();
    worker.closeAllConnections();
    await Promise.all([new Promise(resolve => worker.close(resolve)), new Promise(resolve => broker.close(resolve))]);
  });
  await agent.start();
  await until(() => agent.connected);
  const start = command('start');
  peer.send(JSON.stringify(start));
  await until(() => events.some(event => event.type === 'result' && event.id === start.id && event.ok));
  Object.assign(provider.sessions.get(start.sessionId), { token: 'trusted-resource',
    mediaEndpoint: `http://127.0.0.1:${worker.address().port}` });
  const streamStart = command('stream-start', start.sessionId);
  peer.send(JSON.stringify(streamStart));
  await until(() => events.some(event => event.type === 'video-frame'));
  const media = events.filter(event => event.type.startsWith('video-'));
  assert.equal(media[0].type, 'video-config');
  assert.equal(media[1].type, 'video-frame');
  assert.equal(media[1].keyframe, true);
  assert.equal(media[1].sessionId, start.sessionId);
  assert.match(media[0].generation, /^[a-f0-9-]{36}$/);
  assert.equal(media[1].generation, media[0].generation);
  peer.terminate();
  await until(() => readerClosed);
  assert.equal(provider.sessions.size, 1, 'video stops before lease disconnect grace expires');
});
