import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { WebSocketServer } from 'ws';
import { BrowserDevTools, DEVTOOLS_FRAME_LIMIT, DEVTOOLS_QUEUE_LIMIT } from './browser-devtools.mjs';
import { createBrowserWebDriverGateway } from './browser-webdriver.mjs';

const target = { id: 'page.1', type: 'page', title: 'Private page' };
const until = async predicate => { const end = Date.now() + 2000; while (!predicate()) { if (Date.now() > end) throw new Error('test_timeout'); await new Promise(resolve => setTimeout(resolve, 2)); } };
const rejected = value => assert.rejects(value, error => error.code === 'browser_devtools_unavailable');
function lease() {
  const abort = new AbortController(), manual = new AbortController();
  const entry = { abort, token: randomUUID(), browserName: 'chromium' };
  const context = { signal: abort.signal, resourceId: entry.token, sessionId: randomUUID(), browserName: 'chromium', deadlineAt: Date.now() + 10_000 };
  const binding = input => { if (input.driverId !== 'driver.1' || input.signal !== abort.signal || input.resourceId !== entry.token || manual.signal.aborted) throw new Error('secret'); return { driverId: 'driver.1', port: 49153, signal: manual.signal }; };
  return { abort, manual, entry, context, binding };
}
async function worker(t, override = {}) {
  const headers = [], messages = [], events = [];
  const server = createServer((request, response) => {
    headers.push(request.headers);
    response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify({ targets: [target] }));
  });
  const sockets = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  const connections = new Set();
  server.on('connection', socket => { connections.add(socket); socket.once('close', () => connections.delete(socket)); });
  server.on('upgrade', (request, socket, head) => {
    headers.push(request.headers);
    if (override.stall) return;
    sockets.handleUpgrade(request, socket, head, peer => {
      sockets.emit('connection', peer);
      peer.on('message', raw => { messages.push(raw.toString()); peer.send(JSON.stringify({ id: 1, result: { ok: true } })); });
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const state = lease(); state.entry.mediaEndpoint = 'http://127.0.0.1:' + server.address().port;
  const manager = new BrowserDevTools({ binding: state.binding, emit: event => { events.push(event); return override.emit !== false; } });
  t.after(async () => { manager.closeAll(); for (const peer of sockets.clients) peer.terminate(); for (const socket of connections) socket.destroy(); sockets.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return { ...state, manager, headers, messages, events, channelId: randomUUID() };
}

test('real native HTTP/WS sends only the private worker authority and relays page JSON', async t => {
  const f = await worker(t);
  assert.deepEqual(await f.manager.targets(f.entry, { driverId: 'driver.1' }, f.context), { driverId: 'driver.1', targets: [target] });
  assert.deepEqual(await f.manager.open(f.entry, { driverId: 'driver.1', targetId: target.id, channelId: f.channelId }, f.context), { opened: true });
  const command = JSON.stringify({ id: 1, method: 'Runtime.enable' });
  assert.deepEqual(await f.manager.send(f.entry, { channelId: f.channelId, data: command }, f.context), { accepted: true });
  await until(() => f.events.some(value => value.type === 'devtools-data'));
  assert.deepEqual(f.messages, [command]);
  assert.deepEqual(f.events.find(value => value.type === 'devtools-data'), { type: 'devtools-data', sessionId: f.context.sessionId, channelId: f.channelId, data: '{"id":1,"result":{"ok":true}}' });
  for (const headers of f.headers) {
    assert.equal(headers.host, 'localhost:9000'); assert.equal(headers['x-rdf-debugger-port'], '49153');
    assert.equal(headers.origin, undefined); assert.equal(Object.keys(headers).some(name => name.startsWith('sec-fetch-')), false);
  }
  f.manual.abort(); await until(() => f.manager.channels.size === 0);
  await rejected(f.manager.send(f.entry, { channelId: f.channelId, data: command }, f.context));
  assert.deepEqual(f.manager.close(f.entry, { channelId: f.channelId }, f.context), { closed: true });
  assert.equal(f.events.filter(value => value.type === 'devtools-closed').length, 1);
});

test('cross-lease, automation, targets with endpoint fields and unknown targets fail before WebSocket', async () => {
  const f = lease(); f.entry.mediaEndpoint = 'http://127.0.0.1:49152'; let calls = 0;
  const manager = new BrowserDevTools({ binding: f.binding, fetchImpl: async () => { calls++; return Response.json({ targets: [{ ...target, webSocketDebuggerUrl: 'ws://secret' }] }); } });
  await rejected(manager.targets(f.entry, { driverId: 'wrong' }, f.context));
  await rejected(manager.targets(f.entry, { driverId: 'driver.1' }, { ...f.context, resourceId: randomUUID() }));
  assert.equal(calls, 0);
  await rejected(manager.targets(f.entry, { driverId: 'driver.1' }, f.context));
  assert.equal(calls, 1);
  assert.equal(manager.channels.size, 0);
});

test('handshake and response-body stalls obey the trusted deadline without retaining channels', async t => {
  const f = await worker(t, { stall: true });
  await rejected(f.manager.open(f.entry, { driverId: 'driver.1', targetId: target.id, channelId: f.channelId }, { ...f.context, deadlineAt: Date.now() + 30 }));
  assert.equal(f.manager.channels.size, 0);
  const manager = new BrowserDevTools({ binding: f.binding, fetchImpl: async () => new Response(new ReadableStream({ start() {}, cancel() {} }), { headers: { 'Content-Type': 'application/json' } }) });
  await rejected(manager.targets(f.entry, { driverId: 'driver.1' }, { ...f.context, deadlineAt: Date.now() + 25 }));
  assert.equal(manager.channels.size, 0);
});

test('rejected broker backpressure closes only the DevTools channel, leaving the manual binding alive', async t => {
  const f = await worker(t, { emit: false });
  await f.manager.open(f.entry, { driverId: 'driver.1', targetId: target.id, channelId: f.channelId }, f.context);
  await f.manager.send(f.entry, { channelId: f.channelId, data: '{"id":1,"method":"Runtime.enable"}' }, f.context);
  await until(() => f.manager.channels.size === 0);
  assert.equal(f.manual.signal.aborted, false); assert.equal(f.abort.signal.aborted, false);
});

test('raw frame and aggregate pending byte limits are enforced without automatic resend', async () => {
  class Socket extends EventEmitter {
    constructor() { super(); this.readyState = 1; this.bufferedAmount = 0; this.sent = 0; queueMicrotask(() => this.emit('open')); }
    send() { this.sent++; }
    terminate() { this.readyState = 3; this.emit('close'); }
  }
  const f = lease(); f.entry.mediaEndpoint = 'http://127.0.0.1:49152';
  const manager = new BrowserDevTools({ binding: f.binding, WebSocketImpl: Socket, fetchImpl: async () => Response.json({ targets: [target] }) });
  const channelId = randomUUID(); await manager.open(f.entry, { driverId: 'driver.1', targetId: target.id, channelId }, f.context);
  await rejected(manager.send(f.entry, { channelId, data: JSON.stringify({ x: 'a'.repeat(DEVTOOLS_FRAME_LIMIT) }) }, f.context));
  const socket = manager.channels.get(channelId).socket;
  assert.equal(socket.sent, 0);
  const data = JSON.stringify({ x: 'a'.repeat(DEVTOOLS_FRAME_LIMIT - 8) });
  assert.equal(Buffer.byteLength(data), DEVTOOLS_FRAME_LIMIT);
  const first = manager.send(f.entry, { channelId, data }, f.context); const firstRejected = rejected(first);
  const second = manager.send(f.entry, { channelId, data }, f.context); const secondRejected = rejected(second);
  assert.equal(manager.pendingBytes, DEVTOOLS_QUEUE_LIMIT);
  await rejected(manager.send(f.entry, { channelId, data: '{}' }, f.context));
  await Promise.all([firstRejected, secondRejected]);
  assert.equal(socket.sent, 2); assert.equal(manager.pendingBytes, 0); assert.equal(manager.channels.size, 0);
});

test('gateway keeps debugger metadata private and aborts its manual generation on terminal closure', async () => {
  const abort = new AbortController(); let closed = false, number = 0;
  const context = { signal: abort.signal, resourceId: randomUUID(), sessionId: randomUUID() };
  const gateway = createBrowserWebDriverGateway({ fetchImpl: async url => url.endsWith('/session')
    ? Response.json({ value: { sessionId: 'driver.' + ++number, capabilities: { browserName: 'chrome', 'goog:chromeOptions': { debuggerAddress: 'localhost:49153' } } } })
    : url.endsWith('/status') ? Response.json({ value: { ready: true } }) : closed
      ? Response.json({ value: { error: 'invalid session id' } }, { status: 404 }) : Response.json({ value: 'window-1' }) });
  const send = (method, path, body) => gateway('http://127.0.0.1:49152', { method, path, client: 'manual', ...(body ? { body } : {}) }, context);
  const result = await send('POST', '/session', { capabilities: {} });
  assert.equal(JSON.stringify(result).includes('49153'), false);
  const binding = gateway.devtoolsBinding({ ...context, driverId: 'driver.1' });
  assert.equal(binding.port, 49153); assert.equal(binding.signal.aborted, false);
  closed = true; await send('GET', '/status');
  assert.equal(binding.signal.aborted, true);
  assert.throws(() => gateway.devtoolsBinding({ ...context, driverId: 'driver.1' }));
  await send('POST', '/session', { capabilities: {} });
  assert.notEqual(gateway.devtoolsBinding({ ...context, driverId: 'driver.2' }).signal, binding.signal);
  abort.abort();
});
