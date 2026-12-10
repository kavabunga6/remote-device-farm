import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { BrowserProvider } from './providers/browser.mjs';
import { createBrowserAgentRuntime } from './browser-agent-runtime.mjs';
import { command, deferred, FakeBrowserProvider, harness, until } from './browser-agent-test-support.mjs';

const config = { agentId: 'browser-test', name: 'test', maxPending: 64 };
const wait = (signal, gate) => new Promise((resolve, reject) => {
  if (signal.aborted) { reject(signal.reason); return; }
  const abort = () => reject(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  gate.promise.then(resolve).finally(() => signal.removeEventListener('abort', abort));
});

function actualProvider() {
  const resources = new Map(), pending = deferred(), removing = deferred();
  let requests = 0, removalGate, readinessGate;
  const request = async (_endpoint, _params, lease) => {
    requests++;
    await wait(lease.signal, pending);
    lease.signal.throwIfAborted();
    return { status: 200, body: { value: null } };
  };
  request.authorizeManual = () => true;
  const provider = new BrowserProvider({ slots: 2, request, runtime: {
    async discover() { return { containers: [...resources.values()], networks: [] }; },
    async create(entry) {
      resources.set(entry.token, { token: entry.token, slotId: entry.slotId, running: true });
      return { endpoint: 'http://127.0.0.1:12345', mediaEndpoint: 'http://127.0.0.1:12346' };
    },
    async waitReady(_endpoint, { signal }) { if (readinessGate) await wait(signal, readinessGate); },
    async desktopInput(_entry, _input, lease) { requests++; await wait(lease.signal, pending); return { ok: true }; },
    async remove(entry) {
      removing.resolve(); if (removalGate) await removalGate.promise;
      resources.delete(entry.token);
    },
  } });
  return { provider, resources, pending, removing, get requests() { return requests; },
    holdRemoval() { removalGate = deferred(); return removalGate; },
    holdReadiness() { readinessGate = deferred(); return readinessGate; } };
}

for (const action of ['webdriver', 'browser-input']) test(`retiring a connection cancels active ${action}, fences its queue and retains cleanup until removal`, async () => {
  const f = actualProvider();
  const runtime = createBrowserAgentRuntime({ provider: f.provider, config });
  const active = command('start'), idle = command('start');
  let connected = true;
  const original = () => connected;
  const removal = f.holdRemoval();
  try {
    await runtime.initialize(); await runtime.command(active); await runtime.command(idle);
    const activeEntry = f.provider.sessions.get(active.sessionId), idleEntry = f.provider.sessions.get(idle.sessionId);
    const message = { ...command(action, active.sessionId, { driverId: 'manual-driver', kind: 'key', key: 'Enter' }), deadlineAt: Date.now() + 10_000 };
    const inFlight = runtime.command(message, original).catch(error => error);
    await until(() => f.requests === 1);
    const queued = runtime.command({ ...message, id: command(action).id }, original).catch(error => error);
    connected = false; runtime.retireConnection(original);
    assert.equal(activeEntry.abort.signal.aborted, true);
    assert.equal(activeEntry.ready, false); assert.equal(activeEntry.cleanupPending, true);
    assert.equal(idleEntry.abort.signal.aborted, false, 'idle leases retain the normal reconnect grace');
    assert.match((await inFlight).message, /stale_connection/);
    assert.match((await queued).message, /stale_connection/);
    await f.removing.promise;
    assert.equal(f.provider.sessions.get(active.sessionId), activeEntry, 'cleanup has not been acknowledged');
    assert.equal(f.resources.has(activeEntry.token), true);
    await assert.rejects(runtime.command(message, () => true), /session_unavailable/);
    assert.equal(f.requests, 1, 'a new connection cannot revive or execute queued old work');
    removal.resolve(); await runtime.maintain();
    assert.equal(f.provider.sessions.has(active.sessionId), false); assert.equal(f.resources.has(activeEntry.token), false);
    assert.equal(f.provider.sessions.get(idle.sessionId), idleEntry); assert.equal(idleEntry.abort.signal.aborted, false);
  } finally { removal.resolve(); f.pending.resolve(); await runtime.shutdown(); }
});

test('retiring an in-flight start aborts its startup signal and verifies cleanup before a quick reconnect can use it', async () => {
  const f = actualProvider(), ready = f.holdReadiness();
  const runtime = createBrowserAgentRuntime({ provider: f.provider, config });
  const original = () => true, start = command('start');
  try {
    await runtime.initialize();
    const pending = runtime.command(start, original).catch(error => error);
    await until(() => f.resources.size === 1);
    runtime.retireConnection(original);
    assert.match((await pending).message, /stale_connection/);
    assert.equal(f.resources.size, 0); assert.equal(f.provider.sessions.size, 0);
    assert.equal(runtime.pending, 0);
  } finally { ready.resolve(); await runtime.shutdown(); }
});

test('retirement aborts only the captured entry and leaves replacement and unrelated connection entries intact', async () => {
  const provider = new FakeBrowserProvider();
  provider.requestGate = deferred();
  const runtime = createBrowserAgentRuntime({ provider, config });
  const active = command('start'), other = command('start'), original = () => true, independent = () => true;
  try {
    await runtime.initialize(); await runtime.command(active); await runtime.command(other);
    const previous = provider.sessions.get(active.sessionId), unrelated = provider.sessions.get(other.sessionId);
    const pending = runtime.command(command('webdriver', active.sessionId), original).catch(error => error);
    const otherPending = runtime.command(command('webdriver', other.sessionId), independent).catch(error => error);
    await until(() => provider.requests === 2);
    const replacement = { abort: new AbortController(), ready: true };
    provider.sessions.set(active.sessionId, replacement);
    runtime.retireConnection(original);
    assert.equal(previous.abort.signal.aborted, true);
    assert.equal(replacement.abort.signal.aborted, false); assert.equal(replacement.cleanupPending, undefined);
    assert.equal(unrelated.abort.signal.aborted, false);
    await pending;
    provider.requestGate.resolve(); await otherPending; await runtime.maintain();
    assert.equal(provider.sessions.get(active.sessionId), replacement); assert.equal(replacement.ready, true);
  } finally { provider.requestGate.resolve(); await runtime.shutdown(); }
});

test('a quick welcome preserves idle sessions but never revives a command retired by the old socket close', async t => {
  const h = await harness(t, { disconnectGraceMs: 200, reconnectMs: 10 });
  const active = command('start'), idle = command('start');
  await h.result(h.send(active)); await h.result(h.send(idle));
  const originalEntry = h.provider.sessions.get(active.sessionId), idleEntry = h.provider.sessions.get(idle.sessionId);
  h.provider.requestGate = deferred();
  h.provider.maintain = async () => {
    for (const [id, entry] of h.provider.sessions) if (entry.cleanupPending) await h.provider.stop(id);
  };
  const pending = command('webdriver', active.sessionId);
  h.send(pending); await until(() => h.provider.requests === 1);
  h.peers[0].socket.terminate();
  await until(() => h.peers.length === 2 && h.agent.connected);
  await until(() => !h.provider.sessions.has(active.sessionId));
  assert.equal(originalEntry.abort.signal.aborted, true);
  await delay(250);
  assert.equal(h.provider.sessions.get(idle.sessionId), idleEntry);
  assert.equal(idleEntry.abort.signal.aborted, false);
  assert.equal(h.peers[1].messages.some(message => message.type === 'result' && message.id === pending.id), false);
  const stale = await h.result(h.send(command('webdriver', active.sessionId)));
  assert.equal(stale.ok, false); assert.equal(h.provider.requests, 1);
  h.provider.requestGate.resolve();
  const healthy = await h.result(h.send(command('webdriver', idle.sessionId)));
  assert.equal(healthy.ok, true);
});
