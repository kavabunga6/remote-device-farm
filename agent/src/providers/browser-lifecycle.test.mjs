import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, code, deferred, tick } from './browser-test-support.mjs';

test('stop cancels readiness and waits for startup cleanup', async () => {
  const waiting = deferred();
  const { provider, containers, networks } = fixture({ runtime: {
    waitReady: async (_endpoint, { signal }) => {
      waiting.resolve();
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    },
  } });
  const start = provider.start('one');
  const rejected = assert.rejects(start, code('browser_session_stopped'));
  await waiting.promise;
  await provider.stop('one');
  await rejected;
  assert.equal(provider.sessions.size, 0);
  assert.equal(containers.size + networks.size, 0);
});

test('stop waits for a noncancelable create before removing its late resources', async () => {
  const gate = deferred();
  const creating = deferred();
  const { provider, runtime, containers } = fixture({ slots: 1 });
  const create = runtime.create;
  runtime.create = async entry => { creating.resolve(); await gate.promise; return create(entry); };
  const rejected = assert.rejects(provider.start('one'), code('browser_session_stopped'));
  await creating.promise;
  const stop = provider.stop('one');
  await assert.rejects(provider.start('two'), code('browser_no_capacity'));
  gate.resolve();
  await Promise.all([stop, rejected]);
  assert.equal(containers.size, 0);
  assert.equal(provider.sessions.size, 0);
});

test('startup caller cancellation and readiness deadline clean the worker', async () => {
  for (const mode of ['caller', 'timeout']) {
    const waiting = deferred();
    const abort = new AbortController();
    const { provider } = fixture({ readyTimeoutMs: mode === 'timeout' ? 20 : 1000, runtime: {
      waitReady: async (_endpoint, { signal }) => {
        waiting.resolve();
        await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      },
    } });
    const start = provider.start('one', {}, { signal: abort.signal });
    const rejected = assert.rejects(start, error => error.name === (mode === 'caller' ? 'AbortError' : 'TimeoutError'));
    await waiting.promise;
    if (mode === 'caller') abort.abort();
    const keepAlive = setTimeout(() => {}, 1000);
    try { await rejected; } finally { clearTimeout(keepAlive); }
    assert.equal(provider.sessions.size, 0);
  }
});

test('recovery removes containers AND orphan networks before inventory is offered', async () => {
  const { provider, containers, networks, runtime } = fixture();
  containers.set('old', { token: 'old', slotId: 'chromium-1', running: false });
  networks.set('orphan', { token: 'orphan', slotId: 'chromium-2' });
  const remove = runtime.remove;
  runtime.remove = async () => { throw new Error('recovery unavailable'); };
  await assert.rejects(provider.inventory(), /recovery unavailable/);
  await assert.rejects(provider.start('one'), /recovery unavailable/);
  assert.equal(provider.recovered, false);
  runtime.remove = remove;
  assert.equal((await provider.inventory())[0].state, 'cleaning');
  await provider.maintain();
  assert.equal((await provider.inventory())[0].state, 'free');
  assert.equal(containers.size + networks.size, 0);
  assert.equal(provider.sessions.size, 0);
});

test('reconciliation detects lost workers and immediately rejects commands', async () => {
  const { provider, containers } = fixture();
  await provider.start('one');
  const entry = provider.sessions.get('one');
  containers.delete(entry.token);
  assert.deepEqual(await provider.reconcile(), ['one']);
  await assert.rejects(provider.ops.webdriver(entry, {}, { sessionId: 'one' }), code('browser_stale_session'));
  await provider.stop('one');
});

test('reconciliation cannot condemn a startup that becomes ready after its snapshot', async () => {
  const { provider, runtime } = fixture();
  await provider.recover();
  const snapshot = await runtime.discover();
  const discovering = deferred();
  const gate = deferred();
  const discover = runtime.discover;
  runtime.discover = async () => { discovering.resolve(); await gate.promise; return snapshot; };
  const reconciliation = provider.reconcile();
  await discovering.promise;
  await provider.start('one');
  gate.resolve();
  assert.deepEqual(await reconciliation, []);
  assert.equal(provider.sessions.get('one').ready, true);
  runtime.discover = discover;
  await provider.stop('one');
});

test('reconciliation excludes pending startups even if they complete during discovery', async () => {
  const waiting = deferred();
  const ready = deferred();
  const { provider, runtime } = fixture({ runtime: { waitReady: async () => { waiting.resolve(); await ready.promise; } } });
  const start = provider.start('one');
  await waiting.promise;
  const discovering = deferred();
  const gate = deferred();
  const discover = runtime.discover;
  runtime.discover = async () => { discovering.resolve(); await gate.promise; return { containers: [], networks: [] }; };
  const reconciliation = provider.reconcile();
  await discovering.promise;
  ready.resolve();
  await start;
  gate.resolve();
  assert.deepEqual(await reconciliation, []);
  assert.equal(provider.sessions.get('one').ready, true);
  runtime.discover = discover;
  await provider.stop('one');
});

test('late reconciliation cannot report a stopped session ID reused by a new worker', async () => {
  const { provider, runtime, containers } = fixture();
  await provider.start('same');
  containers.clear();
  const discovering = deferred();
  const gate = deferred();
  const discover = runtime.discover;
  runtime.discover = async () => { discovering.resolve(); await gate.promise; return { containers: [], networks: [] }; };
  const reconciliation = provider.reconcile();
  await discovering.promise;
  runtime.discover = discover;
  await provider.stop('same');
  await provider.start('same');
  gate.resolve();
  assert.deepEqual(await reconciliation, []);
  assert.equal(provider.sessions.get('same').ready, true);
  await provider.stop('same');
});

test('stale commands cannot cross a reused session/slot/loopback-port boundary', async () => {
  const requestStarted = deferred();
  const response = deferred();
  let requestSignal;
  let calls = 0;
  const { provider } = fixture({ slots: 1, request: async (endpoint, params, { signal, sessionId, resourceId }) => {
    assert.equal(endpoint, 'http://127.0.0.1:49152');
    assert.equal(sessionId, 'same');
    assert.equal(resourceId, provider.sessions.get('same').token);
    assert.deepEqual(params, { method: 'GET', path: '/session/old/title' });
    calls++;
    requestSignal = signal;
    requestStarted.resolve();
    return response.promise;
  } });
  await provider.start('same');
  const old = provider.sessions.get('same');
  const pending = provider.ops.webdriver(old, { method: 'GET', path: '/session/old/title' }, { sessionId: 'same' });
  const rejected = assert.rejects(pending, code('browser_stale_session'));
  await requestStarted.promise;
  const stop = provider.stop('same');
  assert.equal(requestSignal.aborted, true);
  await assert.rejects(provider.start('new'), code('browser_no_capacity'));
  response.resolve({ value: 'old page' });
  await Promise.all([stop, rejected]);
  await provider.start('same');
  await assert.rejects(provider.ops.webdriver(old, {}, { sessionId: 'same' }), code('browser_stale_session'));
  assert.equal(calls, 1);
  await provider.stop('same');
});

test('queued gateway invocation is rechecked when stop races the microtask', async () => {
  let calls = 0;
  const { provider } = fixture({ request: async () => { calls++; } });
  await provider.start('one');
  const pending = provider.ops.webdriver(provider.sessions.get('one'), {}, { sessionId: 'one' });
  const rejected = assert.rejects(pending, code('browser_stale_session'));
  await Promise.all([provider.stop('one'), rejected]);
  assert.equal(calls, 0);
});

test('concurrent stop calls share one verified cleanup', async () => {
  const gate = deferred();
  const { provider, runtime, calls } = fixture();
  await provider.start('one');
  const remove = runtime.remove;
  runtime.remove = async entry => { await gate.promise; return remove(entry); };
  const stops = [provider.stop('one'), provider.stop('one')];
  await tick();
  gate.resolve();
  await Promise.all(stops);
  assert.equal(calls.filter(([action]) => action === 'remove').length, 1);
});
