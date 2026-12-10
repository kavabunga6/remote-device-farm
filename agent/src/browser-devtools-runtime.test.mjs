import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createBrowserAgentRuntime } from './browser-agent-runtime.mjs';
import { FakeBrowserProvider, harness, command, deferred, until } from './browser-agent-test-support.mjs';
import { fixture } from './providers/browser-test-support.mjs';

test('active Chromium advertises DevTools only after the actual worker marker; old workers retain normal WebDriver', async () => {
  for (const marker of [false, true]) {
    let verified = false;
    const f = fixture({ slots: 1, runtime: { supportsDevTools: true, supportsDevToolsSlot: () => verified,
      async waitReady() { verified = marker; return { devtools: marker }; } } });
    assert.equal(f.provider.capabilities.includes('devtools'), true, 'agent code ability is separate from resource proof');
    assert.equal((await f.provider.inventory())[0].capabilities.includes('devtools'), false);
    const result = await f.provider.start('lease-1');
    assert.equal(result.capabilities.includes('devtools'), marker);
    assert.equal(f.provider.sessionCapabilities(f.provider.sessions.get('lease-1')).includes('devtools'), marker);
    await f.provider.ops.webdriver(f.provider.sessions.get('lease-1'), {}, { sessionId: 'lease-1' });
    if (!marker) {
      await assert.rejects(f.provider.ops['devtools-targets'](f.provider.sessions.get('lease-1'), { driverId: 'driver-1' },
        { sessionId: 'lease-1', deadlineAt: Date.now() + 1000 }), error => error.code === 'browser_devtools_unavailable');
      assert.equal(f.provider.sessions.get('lease-1').ready, true);
    }
    await f.provider.stop('lease-1');
    assert.equal((await f.provider.inventory())[0].capabilities.includes('devtools'), marker);
  }
});

test('DevTools resume lane stays independent of a blocked WebDriver while sharing lease cancellation', async () => {
  const gate = deferred(); let entered = false, stopped = false;
  const f = fixture({ slots: 1, request: async () => { entered = true; await gate.promise; return {}; },
    runtime: { supportsDevTools: true, async waitReady() { return { devtools: true }; } } });
  f.provider.devtools = { targets(entry, params, context) {
    assert.equal(context.signal, entry.abort.signal); assert.equal(context.resourceId, entry.token);
    return { driverId: params.driverId, targets: [] };
  }, stop() { stopped = true; } };
  await f.provider.start('lease-1'); const entry = f.provider.sessions.get('lease-1');
  const webdriver = f.provider.ops.webdriver(entry, {}, { sessionId: 'lease-1' });
  await until(() => entered);
  assert.deepEqual(await f.provider.ops['devtools-targets'](entry, { driverId: 'driver-1' },
    { sessionId: 'lease-1', deadlineAt: Date.now() + 1000 }), { driverId: 'driver-1', targets: [] });
  gate.resolve(); await webdriver; await f.provider.stop('lease-1');
  assert.equal(stopped, true);
});

test('runtime bounds global queued CDP bytes, validates deadlines and keeps close idempotent after release', async () => {
  const provider = new FakeBrowserProvider(), gate = deferred(); const sessionId = randomUUID();
  await provider.start(sessionId, {}, { signal: new AbortController().signal });
  Object.defineProperty(provider, 'ops', { get: () => ({ 'devtools-send': async () => { await gate.promise; return { accepted: true }; } }) });
  const runtime = createBrowserAgentRuntime({ provider, config: { maxPending: 64 } });
  const send = data => runtime.command({ id: randomUUID(), sessionId, action: 'devtools-send', params: { channelId: randomUUID(), data }, deadlineAt: Date.now() + 10_000 });
  await assert.rejects(runtime.command({ id: randomUUID(), sessionId, action: 'devtools-send', params: {} }), error => error.code === 'browser_command_deadline');
  const first = send('a'.repeat(8 * 1024 * 1024)), second = send('b'.repeat(8 * 1024 * 1024));
  await assert.rejects(send('{}'), error => error.code === 'browser_agent_busy');
  gate.resolve(); await Promise.all([first, second]);
  assert.deepEqual(await send('{}'), { accepted: true });
  await provider.stop(sessionId);
  assert.deepEqual(await runtime.command({ id: randomUUID(), sessionId, action: 'devtools-close', params: { channelId: randomUUID() }, deadlineAt: Date.now() + 1000 }), { closed: true });
});

test('authenticated broker receives only the closed unavailable code and disconnect closes all DevTools', async t => {
  const f = await harness(t);
  let closed = 0;
  f.provider.closeDevtools = () => { closed++; };
  Object.defineProperty(f.provider, 'ops', { get: () => ({ 'devtools-targets': async () => { throw Object.assign(new Error('private endpoint and cookie'), { code: 'browser_devtools_unavailable' }); } }) });
  const sessionId = randomUUID(); assert.equal((await f.result(f.send(command('start', sessionId)))).ok, true);
  assert.equal((await f.result(f.send(command(42, sessionId)))).error, 'browser_command_failed');
  const request = { ...command('devtools-targets', sessionId, { driverId: 'driver-1' }), deadlineAt: Date.now() + 1000 };
  const response = await f.result(f.send(request));
  assert.equal(response.error, 'browser_devtools_unavailable'); assert.equal(JSON.stringify(response).includes('cookie'), false);
  assert.equal(response.code, 'browser_devtools_unavailable');
  f.peers.at(-1).socket.terminate(); await until(() => closed > 0);
});
