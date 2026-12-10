import test from 'node:test';
import assert from 'node:assert/strict';
import { createBrowserAgentRuntime } from './browser-agent-runtime.mjs';
import { BrowserProvider } from './providers/browser.mjs';
import { command, deferred, FakeBrowserProvider, until } from './browser-agent-test-support.mjs';

const config = { agentId: 'browser-test', name: 'test', maxPending: 64 };

test('runtime rejects invalid UUIDs, actions and stale connections before provider work', async () => {
  const provider = new FakeBrowserProvider();
  const runtime = createBrowserAgentRuntime({ provider, config });
  await runtime.initialize();
  for (const change of [{ id: 'bad' }, { sessionId: '../bad' }, { sessionId: [command('start').sessionId] },
    { id: [command('start').id] }, { action: 'adb' }, { action: 'node-policy' }]) {
    await assert.rejects(runtime.command({ ...command('start'), ...change }), /invalid_command/);
  }
  await assert.rejects(runtime.command(command('start'), () => false), /unavailable/);
  assert.equal(provider.sessions.size, 0);
  await runtime.shutdown();
});

test('runtime bounds queued work and reserves room for stop cancellation', async () => {
  const provider = new FakeBrowserProvider();
  provider.startGate = deferred();
  const runtime = createBrowserAgentRuntime({ provider, config });
  await runtime.initialize();
  const start = command('start');
  const first = runtime.command(start);
  const settled = [first.catch(error => error)];
  await until(() => provider.sessions.size === 1);
  for (let index = 0; index < 47; index++) settled.push(runtime.command(command('webdriver', start.sessionId)).catch(error => error));
  assert.equal(runtime.pending, 48);
  await assert.rejects(runtime.command(command('webdriver', start.sessionId)), /busy/);
  assert.deepEqual(await runtime.command(command('stop', start.sessionId)), { stopped: true });
  await Promise.all(settled);
  assert.equal(provider.requests, 0);
  await runtime.shutdown();
  assert.equal(runtime.pending, 0);
});

test('shutdown cancels pending and queued starts before removing all sessions', async () => {
  const provider = new FakeBrowserProvider();
  provider.startGate = deferred();
  const runtime = createBrowserAgentRuntime({ provider, config });
  await runtime.initialize();
  const start = command('start');
  const first = runtime.command(start).catch(error => error);
  const second = runtime.command(command('start', start.sessionId)).catch(error => error);
  await until(() => provider.sessions.size === 1);
  await runtime.shutdown();
  await Promise.all([first, second]);
  assert.equal(provider.sessions.size, 0);
  assert.equal(runtime.pending, 0);
  await assert.rejects(runtime.command(command('start')), /unavailable/);
});

test('shutdown drains jobs per session without stranding an independent worker', async () => {
  const provider = new FakeBrowserProvider();
  const driver = deferred();
  const runtime = createBrowserAgentRuntime({ provider, config });
  await runtime.initialize();
  const blocked = command('start'), healthy = command('start');
  await runtime.command(blocked);
  await runtime.command(healthy);
  Object.defineProperty(provider, 'ops', { value: { webdriver: async () => { provider.requests++; await driver.promise; } } });
  const request = runtime.command(command('webdriver', blocked.sessionId));
  await until(() => provider.requests === 1);

  const shutdown = runtime.shutdown();
  try {
    await until(() => !provider.sessions.has(healthy.sessionId));
    assert.deepEqual(provider.stopped, [healthy.sessionId]);
    assert.equal(provider.sessions.get(blocked.sessionId).abort.signal.aborted, true);
    assert.equal(runtime.pending, 1);
  } finally { driver.resolve(); await request; await shutdown; }
  assert.equal(provider.sessions.size, 0);
  assert.equal(runtime.pending, 0);
});

test('shutdown aggregates initialization and cleanup failures without skipping independent cleanup', async () => {
  const provider = new FakeBrowserProvider();
  const initializationError = new Error('inventory_failed');
  const providerError = new Error('provider_cleanup_failed');
  const mediaError = new Error('orphan_cleanup_failed');
  provider.inventory = async () => { throw initializationError; };
  const runtime = createBrowserAgentRuntime({ provider, config, streams: { stop() {}, close() { throw mediaError; } } });
  await assert.rejects(runtime.initialize(), error => error === initializationError);
  const failed = command('start'), healthy = command('start');
  await runtime.command(failed);
  await runtime.command(healthy);
  const stop = provider.stop.bind(provider);
  provider.stop = async id => { if (id === failed.sessionId) throw providerError; await stop(id); };

  await assert.rejects(runtime.shutdown(), error => {
    assert.equal(error.code, 'browser_cleanup_pending');
    assert.deepEqual(error.errors, [initializationError, providerError, mediaError]);
    return true;
  });
  assert.equal(provider.sessions.has(failed.sessionId), true);
  assert.equal(provider.sessions.has(healthy.sessionId), false);
});

for (const phase of ['initialization', 'maintenance']) test(`shutdown cancels first and drains in-flight ${phase} before provider cleanup`, async () => {
  const provider = new FakeBrowserProvider();
  const gate = deferred();
  const runtime = createBrowserAgentRuntime({ provider, config });
  const start = command('start');
  await runtime.command(start);
  if (phase === 'initialization') provider.recover = () => gate.promise;
  else provider.reconcileGate = gate;
  const work = phase === 'initialization' ? runtime.initialize() : runtime.maintain();
  const shutdown = runtime.shutdown();
  try {
    assert.equal(provider.sessions.get(start.sessionId).abort.signal.aborted, true);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(provider.stopped, []);
  } finally { gate.resolve(); await work; await shutdown; }
  assert.deepEqual(provider.stopped, [start.sessionId]);
  assert.equal(provider.sessions.size, 0);
});

test('reconciliation cancels a vanished worker and reports fresh free inventory', async () => {
  const provider = new FakeBrowserProvider();
  const runtime = createBrowserAgentRuntime({ provider, config });
  await runtime.initialize();
  const start = command('start');
  await runtime.command(start);
  provider.requestGate = deferred();
  const request = runtime.command(command('webdriver', start.sessionId)).catch(error => error);
  await until(() => provider.requests === 1);
  provider.lost = [start.sessionId];
  await runtime.maintain();
  await request;
  const report = runtime.report('heartbeat');
  assert.deepEqual(report.activeSessions, []);
  assert.equal(report.providers[0].devices[0].state, 'free');
  await runtime.shutdown();
});

test('maintenance failure withdraws capacity and recovers without dropping session descriptions', async () => {
  const provider = new FakeBrowserProvider();
  const runtime = createBrowserAgentRuntime({ provider, config, logger: { warn() {} } });
  await runtime.initialize();
  await runtime.command(command('start'));
  provider.maintain = async () => { throw new Error('secret'); };
  await runtime.maintain();
  const report = runtime.report('heartbeat');
  assert.equal(report.providers[0].status, 'unavailable');
  assert.deepEqual(report.providers[0].devices, []);
  assert.equal(report.activeSessions.length, 1);
  provider.maintain = async () => {};
  await runtime.maintain();
  assert.equal(runtime.report('heartbeat').providers[0].status, 'ready');
  await runtime.shutdown();
});

test('actual BrowserProvider start cancellation settles cleanup without a queue deadlock', async () => {
  const waiting = deferred();
  const resources = new Map();
  const provider = new BrowserProvider({ slots: 1, request: async () => ({}), runtime: {
    async discover() { return { containers: [...resources.values()], networks: [] }; },
    async create(entry) { resources.set(entry.token, { token: entry.token, slotId: entry.slotId, running: true }); return { endpoint: 'http://127.0.0.1:12345' }; },
    async waitReady(endpoint, { signal }) {
      waiting.resolve();
      await new Promise((_, reject) => { signal.addEventListener('abort', () => reject(signal.reason), { once: true }); });
    },
    async remove(entry) { resources.delete(entry.token); },
  } });
  const runtime = createBrowserAgentRuntime({ provider, config });
  await runtime.initialize();
  const start = command('start');
  const first = runtime.command(start).catch(error => error);
  await waiting.promise;
  await runtime.command(command('stop', start.sessionId));
  await first;
  assert.equal(provider.sessions.size, 0);
  assert.equal(resources.size, 0);
  await runtime.shutdown();
});

test('one failed reconciliation cleanup does not starve other sessions or maintenance', async () => {
  const provider = new FakeBrowserProvider();
  const runtime = createBrowserAgentRuntime({ provider, config, logger: { warn() {} } });
  await runtime.initialize();
  const first = command('start');
  const second = command('start');
  await runtime.command(first);
  await runtime.command(second);
  const original = provider.stop.bind(provider);
  provider.stop = async id => { if (id === first.sessionId) throw new Error('cleanup_failed'); await original(id); };
  let maintained = false;
  provider.maintain = async () => { maintained = true; };
  provider.lost = [first.sessionId, second.sessionId];
  await runtime.maintain();
  assert.equal(maintained, true);
  assert.equal(provider.sessions.has(second.sessionId), false);
  assert.equal(runtime.report('heartbeat').providers[0].status, 'unavailable');
  provider.stop = original;
  await runtime.shutdown();
});

test('out-of-band cancellation validates both request and session IDs', async () => {
  const provider = new FakeBrowserProvider();
  const runtime = createBrowserAgentRuntime({ provider, config });
  await runtime.initialize();
  const start = command('start');
  await runtime.command(start);
  runtime.cancelCommand({ ...command('stop', start.sessionId), id: 'invalid' });
  assert.equal(provider.sessions.get(start.sessionId).abort.signal.aborted, false);
  runtime.cancelCommand(command('kill', start.sessionId));
  assert.equal(provider.sessions.get(start.sessionId).abort.signal.aborted, true);
  assert.equal(provider.sessions.get(start.sessionId).cleanupPending, true);
  assert.equal(runtime.report('heartbeat').providers[0].devices[0].state, 'cleaning');
  await runtime.shutdown();
});

test('out-of-band stop withdraws actual provider readiness and maintenance finishes cleanup', async () => {
  const resources = new Map();
  const provider = new BrowserProvider({ slots: 1, request: async () => ({}), runtime: {
    async discover() { return { containers: [...resources.values()], networks: [] }; },
    async create(entry) { resources.set(entry.token, { token: entry.token, slotId: entry.slotId, running: true }); return { endpoint: 'http://127.0.0.1:12345' }; },
    async waitReady() {},
    async remove(entry) { resources.delete(entry.token); },
  } });
  const runtime = createBrowserAgentRuntime({ provider, config });
  await runtime.initialize();
  const start = command('start');
  await runtime.command(start);
  runtime.cancelCommand(command('stop', start.sessionId));
  assert.equal(provider.activeSessions()[0].ready, false);
  assert.equal(runtime.report('heartbeat').providers[0].devices[0].state, 'cleaning');
  await runtime.maintain();
  assert.equal(provider.sessions.size, 0);
  assert.equal(resources.size, 0);
  await runtime.shutdown();
});
