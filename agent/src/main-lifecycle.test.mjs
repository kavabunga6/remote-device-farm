import { MAX_NODE_SLOTS } from './node-policy.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { diagnostic } from './diagnostics.mjs';

// Isolate the real connection functions: importing main also boots providers,
// probes the host and connects to the configured broker.
const source = await readFile(new URL('./main.mjs', import.meta.url), 'utf8');
const connectionCode = source.slice(source.indexOf('function connect() {'), source.indexOf("process.on('SIGINT', shutdown);"));

function fixture() {
  const sockets = [], intervals = new Set(), reconnects = [], hellos = [], graceTimers = new Set(), stopped = [], released = [], appiumClosed = [];
  const resent = [], welcomeTimers = new Set(), traceReleased = [], tunnelsClosed = [], recoveries = [];
  const commandSignals = [];
  class FakeWebSocket extends EventEmitter {
    static OPEN = 1;
    constructor() { super(); this.readyState = 0; sockets.push(this); }
    open() { this.readyState = FakeWebSocket.OPEN; this.emit('open'); }
    close() { this.readyState = 3; this.emit('close'); }
  }
  const context = vm.createContext({
    AbortController, AbortSignal, diagnostic, relayMedia: new Map(), VIDEO_PROTOCOL: 'rdf.video.v1',
    handleCommand: async (_, signal) => { commandSignals.push(signal); },
    WebSocket: FakeWebSocket, config: { brokerUrl: 'ws://unused', token: 'unused', agentId: 'test' },
    console: { log() {}, warn() {} }, resendAlerts() { resent.push(true); }, watchBrokerSocket() {},
    announce: () => new Promise(resolve => hellos.push(resolve)),
    setInterval: fn => { intervals.add(fn); return fn; }, clearInterval: id => intervals.delete(id),
    setTimeout: (fn, delay) => { if (delay === 15000) welcomeTimers.add(fn); else if (delay === 20000) graceTimers.add(fn); else reconnects.push(fn); return fn; },
    clearTimeout: fn => { graceTimers.delete(fn); welcomeTimers.delete(fn); },
    managedAppium: { close: async () => { appiumClosed.push(true); } },
    emulator: { beginReconnect: () => recoveries.push(true), sessions: new Map(), traceCapture: { dispose: () => { traceReleased.push(true); } } },
    inputGate: { disconnect: async () => { released.push(true); } }, rtc: { closeAll: async () => {} },
    streams: { streams: new Map([['session-1', {}]]), stop: async id => { stopped.push(id); } },
    tunnels: { closeAll: () => { tunnelsClosed.push(true); } }, process: { exit() {} },
  });
  vm.runInContext('let socket, heartbeatTimer, streamDisconnectTimer; let reconnectDelayMs = 1000; let closing = false;\n' + connectionCode, context);
  return { sockets, intervals, resent, welcomeTimers, reconnects, hellos, graceTimers, stopped, released, appiumClosed, traceReleased, tunnelsClosed, recoveries, connect: () => vm.runInContext('connect()', context),
    commandSignals, shutdown: () => vm.runInContext('shutdown()', context) };
}

const flush = () => new Promise(resolve => setImmediate(resolve));

test('cancelling an inventory read never interrupts writes or another preview', async () => {
  const broker = fixture();
  broker.connect();
  const socket = broker.sockets[0];
  const send = message => socket.emit('message', JSON.stringify(message));
  socket.open();
  send({ type: 'welcome', hostId: 'test' });
  const ids = ['first', 'second', 'write', 'tag'];
  for (const [i, id] of ids.entries()) {
    send({ type: 'command', id, action: ['image-cache', 'image-cache', 'image-cache-remove', 'image-cache-untag'][i] });
  }
  for (const id of ['unknown', 'write', 'tag', 'first', 'first']) {
    send({ type: 'cancel-image-cache', id });
    assert.deepEqual(broker.commandSignals.map(signal => signal.aborted), [id === 'first', false, false, false]);
  }
  await flush();
  send({ type: 'cancel-image-cache', id: 'second' });
  assert.equal(broker.commandSignals[1].aborted, false, 'completed reads have been forgotten');
  send({ type: 'command', id: 'second', action: 'image-cache' });
  socket.close();
  assert.ok(broker.commandSignals[4].aborted);
});

test('cache commands are cancelled only by the broker connection that received them', () => {
  const broker = fixture();
  broker.connect();
  for (let i = 0; i < 4; i++) {
    const command = JSON.stringify({ type: 'command', action: i % 2 ? 'image-cache-untag' : 'image-cache-remove' });
    const socket = broker.sockets[i];
    socket.open();
    socket.emit('message', command);
    assert.equal(broker.commandSignals.length, i, 'ignore commands before welcome');
    socket.emit('message', JSON.stringify({ type: 'welcome', hostId: 'test' }));
    socket.emit('message', command);
    assert.equal(broker.commandSignals.length, i + 1);
    assert.equal(broker.commandSignals[i].aborted, false);
    assert.ok(broker.commandSignals.slice(0, i).every(signal => signal.aborted));
    socket.close();
    assert.equal(broker.commandSignals[i].aborted, true);
    if (i < 3) broker.reconnects.shift()();
  }
});

test('hello completing after disconnect cannot install a heartbeat interval', async () => {
  const broker = fixture();
  broker.connect();
  broker.sockets[0].open();
  broker.sockets[0].close();
  broker.hellos[0]();
  await flush();
  assert.equal(broker.intervals.size, 0);
  assert.equal(broker.reconnects.length, 1);
});

test('an old hello cannot replace the new connection heartbeat', async () => {
  const broker = fixture();
  broker.connect();
  broker.sockets[0].open();
  broker.sockets[0].close();
  broker.reconnects.shift()();
  broker.sockets[1].open();
  assert.equal(broker.recoveries.length, 1, 'fence previously ready sessions before reconnect hello');
  broker.hellos[1]();
  await flush();
  assert.equal(broker.intervals.size, 0);
  assert.equal(broker.resent.length, 0);
  const welcome = JSON.stringify({ type: 'welcome', hostId: 'test' });
  broker.sockets[0].emit('message', welcome);
  broker.sockets[1].emit('message', JSON.stringify({ type: 'welcome', hostId: 'other' }));
  assert.equal(broker.resent.length, 0);
  assert.equal(broker.welcomeTimers.size, 1);
  broker.sockets[1].emit('message', welcome);
  broker.sockets[1].emit('message', welcome);
  assert.equal(broker.welcomeTimers.size, 0);
  assert.equal(broker.resent.length, 1);
  assert.equal(broker.intervals.size, 1);
  broker.hellos[0]();
  await flush();
  assert.equal(broker.intervals.size, 1);
  broker.sockets[1].close();
  assert.equal(broker.intervals.size, 0);
});

test('shutdown while hello is pending prevents a late heartbeat', async () => {
  const broker = fixture();
  broker.connect();
  broker.sockets[0].open();
  await broker.shutdown();
  broker.hellos[0]();
  await flush();
  assert.equal(broker.intervals.size, 0);
  assert.equal(broker.reconnects.length, 0);
  assert.equal(broker.appiumClosed.length, 1);
});


test('brief broker reconnect releases input immediately but preserves local media', async () => {
  const broker = fixture(); broker.connect(); broker.sockets[0].open(); broker.hellos[0](); await flush();
  broker.sockets[0].close(); await flush();
  assert.equal(broker.released.length, 1);
  assert.equal(broker.traceReleased.length, 1);
  assert.equal(broker.tunnelsClosed.length, 1);
  assert.deepEqual(broker.stopped, []);
  assert.equal(broker.graceTimers.size, 1);
  broker.reconnects.shift()(); broker.sockets[1].open();
  assert.equal(broker.graceTimers.size, 0);
  assert.deepEqual(broker.stopped, []);
  await broker.shutdown();
});

test('expired reconnect grace closes local media without killing a device', async () => {
  const broker = fixture(); broker.connect(); broker.sockets[0].open();
  broker.sockets[0].close();
  for (const expire of broker.graceTimers) expire();
  assert.deepEqual(broker.stopped, ['session-1']);
  await broker.shutdown();
});

const announcementCode = source.slice(source.indexOf('async function announce(type, connection = socket) {'), source.indexOf('async function reconcileStoppedSessions() {'));

test('blocked cleanup cannot delay heartbeats or enqueue overlapping maintenance', async () => {
  const messages = [];
  let release, reconciliations = 0, maintained = 0;
  const cleanup = new Promise(resolve => { release = resolve; });
  const context = vm.createContext({
    diagnostic, MAX_NODE_SLOTS,
    config: { agentId: 'node-1', name: 'Node' }, emulator: { policy: { slots: 1, revision: 1 } },
    metrics: async () => ({ kvm: true }), send: event => { messages.push(event); return true; },
    registry: { activeSessions: () => [{ sessionId: 'stopping-session' }], describeProviders: async () => [], maintainAll: async () => { maintained++; } },
    reconcileStoppedSessions: async () => { reconciliations++; await cleanup; },
    providers: [{ kind: 'emulator', maintain: async () => { maintained++; } }],
    console: { warn() {} },
  });
  vm.runInContext('let maintenanceTask; let closing = false; let socket = { readyState: 1 }; const WebSocket = { OPEN: 1 }; const heartbeatTasks = new WeakMap();\n' + announcementCode, context);
  for (let i = 0; i < 6; i++) await vm.runInContext("announce('heartbeat')", context);
  assert.equal(messages.filter(event => event.type === 'heartbeat').length, 6);
  assert.equal(messages[0].metrics.maxNodeSlots, MAX_NODE_SLOTS);
  assert.equal(reconciliations, 1, 'cleanup remains single-flight across heartbeats');
  assert.equal(maintained, 0);
  release(); await flush();
  assert.equal(maintained, 1);
  await vm.runInContext("announce('heartbeat')", context); await flush();
  assert.equal(reconciliations, 2, 'maintenance resumes after the previous pass finishes');
});


test('slow heartbeat probes coalesce and cannot publish to a replacement socket', async () => {
  const messages = []; let resolveProbe, probes = 0;
  const context = vm.createContext({
    diagnostic, MAX_NODE_SLOTS,
    config: { agentId: 'node-1' }, emulator: { policy: { slots: 1 } },
    metrics: () => { probes++; return new Promise(resolve => { resolveProbe = resolve; }); },
    send: event => { messages.push(event); return true; },
    registry: { activeSessions: () => [], describeProviders: async () => [], maintainAll: async () => {} },
    reconcileStoppedSessions: async () => {}, providers: [], console: { warn() {} },
  });
  vm.runInContext('let maintenanceTask; let closing = false; let socket = { readyState: 1 }; const WebSocket = { OPEN: 1 }; const heartbeatTasks = new WeakMap();\n' + announcementCode, context);
  const pending = Array.from({ length: 8 }, () => vm.runInContext("announce('heartbeat')", context));
  assert.equal(probes, 1);
  vm.runInContext('socket = { readyState: 1 }', context);
  resolveProbe({}); await Promise.all(pending);
  assert.equal(messages.length, 0, 'old probe result is discarded');
  const next = vm.runInContext("announce('heartbeat')", context);
  resolveProbe({}); await next;
  assert.equal(messages.length, 1);
});
