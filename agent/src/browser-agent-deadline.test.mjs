import test from 'node:test';
import assert from 'node:assert/strict';
import { createBrowserAgentRuntime } from './browser-agent-runtime.mjs';
import { command, deferred, FakeBrowserProvider, harness, until } from './browser-agent-test-support.mjs';

const config = { agentId: 'browser-test', name: 'test', maxPending: 64 };

test('WebDriver requires a future Unix-ms integer deadline before queue admission', async () => {
  const provider = new FakeBrowserProvider();
  const now = Date.now();
  const runtime = createBrowserAgentRuntime({ provider, config, now: () => now });
  await runtime.initialize();
  const start = command('start');
  assert.equal(start.deadlineAt, undefined);
  await runtime.command(start);
  for (const deadlineAt of [undefined, null, '123', NaN, Infinity, -1, 0, now, now - 1, now + 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(runtime.command({ ...command('webdriver', start.sessionId), deadlineAt }), /command_deadline/);
    assert.equal(runtime.pending, 0);
  }
  assert.equal(provider.requests, 0);
  const stop = command('stop', start.sessionId);
  assert.equal(stop.deadlineAt, undefined);
  assert.deepEqual(await runtime.command(stop), { stopped: true });
  await runtime.shutdown();
});

test('a queued command cannot execute after its deadline, even on a live connection', async () => {
  const provider = new FakeBrowserProvider();
  provider.requestGate = deferred();
  let now = Date.now();
  const runtime = createBrowserAgentRuntime({ provider, config, now: () => now });
  await runtime.initialize();
  const start = command('start');
  await runtime.command(start);
  const first = runtime.command({ ...command('webdriver', start.sessionId), deadlineAt: now + 10_000 });
  await until(() => provider.requests === 1);
  const queued = runtime.command({ ...command('webdriver', start.sessionId), deadlineAt: now + 100 });
  const rejected = assert.rejects(queued, /command_deadline/);
  now += 100;
  provider.requestGate.resolve();
  await first;
  await rejected;
  assert.equal(provider.requests, 1);
  assert.equal(provider.sessions.get(start.sessionId).abort.signal.aborted, false);
  await runtime.shutdown();
});

test('the exact per-command deadline travels in provider context, never WebDriver params', async () => {
  const provider = new FakeBrowserProvider();
  const runtime = createBrowserAgentRuntime({ provider, config });
  await runtime.initialize();
  const start = command('start');
  await runtime.command(start);
  const params = { method: 'GET', path: '/status' };
  const request = command('webdriver', start.sessionId, params);
  await runtime.command(request);
  assert.deepEqual(provider.contexts[0], { sessionId: start.sessionId, deadlineAt: request.deadlineAt });
  assert.deepEqual(params, { method: 'GET', path: '/status' });
  await runtime.shutdown();
});

test('a per-request deadline rejection does not cancel the lease or another request', async () => {
  const provider = new FakeBrowserProvider();
  Object.defineProperty(provider, 'ops', { value: { webdriver: async (entry, params, { deadlineAt }) => {
    assert.ok(deadlineAt > Date.now());
    if (params.fail) throw new Error('individual_request_deadline');
    return { status: 200, body: { value: null } };
  } } });
  const runtime = createBrowserAgentRuntime({ provider, config });
  await runtime.initialize();
  const start = command('start');
  await runtime.command(start);
  await assert.rejects(runtime.command(command('webdriver', start.sessionId, { fail: true })), /individual_request_deadline/);
  assert.equal(provider.sessions.get(start.sessionId).abort.signal.aborted, false);
  assert.equal((await runtime.command(command('webdriver', start.sessionId))).status, 200);
  await runtime.shutdown();
});

test('broker WebDriver commands fail closed without a deadline and forward valid deadlines', async t => {
  const h = await harness(t);
  const start = command('start');
  await h.result(h.send(start));
  const invalid = command('webdriver', start.sessionId);
  delete invalid.deadlineAt;
  assert.equal((await h.result(h.send(invalid))).ok, false);
  assert.equal(h.provider.requests, 0);
  const valid = command('webdriver', start.sessionId);
  assert.equal((await h.result(h.send(valid))).ok, true);
  assert.equal(h.provider.contexts[0].deadlineAt, valid.deadlineAt);
});
