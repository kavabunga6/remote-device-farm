import test from 'node:test';
import assert from 'node:assert/strict';
import { createBrowserWebDriverGateway } from '../browser-webdriver.mjs';
import { browserContainerHttp } from '../browser-container-http.mjs';
import { fixture, deferred, tick, code } from './browser-test-support.mjs';

async function inputFixture() {
  const calls = [];
  const request = createBrowserWebDriverGateway({ fetchImpl: async (url, init) => {
    calls.push(['driver', url, init]);
    return Response.json({ value: url.endsWith('/session') ? { sessionId: 'driver-1', capabilities: {} } : null });
  } });
  const f = fixture({ request });
  const create = f.runtime.create;
  f.runtime.create = async entry => ({ ...await create(entry), mediaEndpoint: 'http://127.0.0.1:49153' });
  f.runtime.desktopInput = async (_entry, input, context) => { calls.push(['input', input, context]); return { ok: true }; };
  await f.provider.start('one');
  const entry = f.provider.sessions.get('one');
  const context = { sessionId: 'one', deadlineAt: Date.now() + 10_000 };
  const createDriver = (client = 'manual') => f.provider.ops.webdriver(entry,
    { method: 'POST', path: '/session', client, body: { capabilities: {} } }, context);
  const input = (params = {}) => f.provider.ops['browser-input'](entry,
    { kind: 'click', x: 10, y: 20, driverId: 'driver-1', ...params }, context);
  return { ...f, entry, context, calls, input, createDriver };
}

test('desktop input requires a matching live manual controller and strips driver identity', async () => {
  const f = await inputFixture();
  await assert.rejects(f.input(), /browser_webdriver_rejected/);
  await f.createDriver();
  for (const driverId of [undefined, null, 'other']) await assert.rejects(f.input({ driverId }), /browser_webdriver_rejected/);
  assert.equal(f.calls.filter(call => call[0] === 'input').length, 0);
  assert.deepEqual(await f.input(), { ok: true });
  const call = f.calls.at(-1);
  assert.deepEqual(call[1], { kind: 'click', x: 10, y: 20 });
  assert.equal(call[2].signal, f.entry.abort.signal);
  assert.equal(call[2].resourceId, f.entry.token);
  assert.equal(call[2].deadlineAt, f.context.deadlineAt);
  assert.equal(f.calls.some(call => call[0] === 'driver' && call[1].includes('screenshot')), false);
  await f.provider.stop('one');
  await assert.rejects(f.input(), code('browser_stale_session'));
  const automation = await inputFixture();
  await automation.createDriver('automation');
  await assert.rejects(automation.input(), /browser_webdriver_rejected/);
  assert.equal(automation.calls.filter(call => call[0] === 'input').length, 0);
  await automation.provider.stop('one');
});

test('injected gateways without synchronous manual authorization cannot send OS input', async () => {
  const { provider, runtime } = fixture();
  await provider.start('one');
  const entry = provider.sessions.get('one');
  entry.mediaEndpoint = 'http://127.0.0.1:49153';
  let calls = 0;
  runtime.desktopInput = async () => { calls++; };
  await assert.rejects(provider.ops['browser-input'](entry, { driverId: 'driver-1' }, { sessionId: 'one' }), code('browser_manual_input_unavailable'));
  assert.equal(calls, 0);
  await provider.stop('one');
});

test('WebDriver and desktop input share the same per-entry queue in both directions', async () => {
  const f = await inputFixture();
  await f.createDriver();
  const inputGate = deferred(), inputStarted = deferred();
  f.runtime.desktopInput = async () => { f.calls.push(['input']); inputStarted.resolve(); await inputGate.promise; return { ok: true }; };
  const input = f.input();
  await inputStarted.promise;
  const before = f.calls.length;
  const driver = f.provider.ops.webdriver(f.entry, { method: 'GET', path: '/session/driver-1/title', client: 'manual' }, f.context);
  await tick();
  assert.equal(f.calls.length, before);
  inputGate.resolve();
  await Promise.all([input, driver]);
  assert.equal(f.calls.at(-1)[0], 'driver');
  const driverGate = deferred(), driverStarted = deferred();
  const request = f.provider.request;
  f.provider.request = Object.assign(async (...args) => { driverStarted.resolve(); await driverGate.promise; return request(...args); },
    { authorizeManual: request.authorizeManual });
  const secondDriver = f.provider.ops.webdriver(f.entry, { method: 'GET', path: '/session/driver-1/title', client: 'manual' }, f.context);
  await driverStarted.promise;
  const secondInput = f.input();
  const count = f.calls.length;
  await tick();
  assert.equal(f.calls.length, count);
  driverGate.resolve();
  await Promise.all([secondDriver, secondInput]);
  assert.equal(f.calls.at(-1)[0], 'input');
  await f.provider.stop('one');
});

test('stop aborts before draining and cannot execute queued OS input or driver commands', async () => {
  const f = await inputFixture();
  await f.createDriver();
  const gate = deferred(), entered = deferred();
  let inputs = 0;
  f.runtime.desktopInput = async () => { inputs++; entered.resolve(); await gate.promise; return { ok: true }; };
  const active = assert.rejects(f.input(), code('browser_stale_session'));
  await entered.promise;
  const queued = assert.rejects(f.input(), code('browser_stale_session'));
  const driver = assert.rejects(f.provider.ops.webdriver(f.entry, {}, f.context), code('browser_stale_session'));
  const stop = f.provider.stop('one');
  assert.equal(f.entry.abort.signal.aborted, true);
  assert.equal(f.containers.size, 1);
  gate.resolve();
  await Promise.all([active, queued, driver, stop]);
  assert.equal(inputs, 1);
  assert.equal(f.calls.filter(call => call[0] === 'driver').length, 1);
  assert.equal(f.provider.sessions.size, 0);
});

test('unknown HTTP input outcomes block the resource before further commands and failed cleanup retains it', async () => {
  const f = await inputFixture();
  await f.createDriver();
  const entered = deferred(), gate = deferred();
  f.runtime.desktopInput = browserContainerHttp(async () => { entered.resolve(); await gate.promise; throw new Error('reply lost'); }).desktopInput;
  const failed = assert.rejects(f.input(), code('browser_input_outcome_unknown'));
  await entered.promise;
  const queued = assert.rejects(f.provider.ops.webdriver(f.entry, {}, f.context), code('browser_stale_session'));
  gate.resolve();
  await Promise.all([failed, queued]);
  assert.equal(f.entry.abort.signal.aborted, true);
  assert.equal(f.entry.cleanupPending, true);
  assert.equal((await f.provider.inventory())[0].state, 'cleaning');
  await assert.rejects(f.input(), code('browser_stale_session'));
  const remove = f.runtime.remove;
  f.runtime.remove = async () => { throw new Error('cleanup unavailable'); };
  await assert.rejects(f.provider.stop('one'), /cleanup unavailable/);
  assert.equal(f.provider.sessions.get('one'), f.entry);
  f.runtime.remove = remove;
  await f.provider.maintain();
  assert.equal(f.provider.sessions.size, 0);
});

test('recognized worker pre-execution failures keep the manual lease usable for input and WebDriver', async () => {
  const f = await inputFixture();
  await f.createDriver();
  let rejection;
  const bodies = [];
  f.runtime.desktopInput = browserContainerHttp(async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return rejection ? Response.json({ code: rejection.error }, { status: rejection.status }) : Response.json({ ok: true });
  }).desktopInput;
  for (const [status, error, expected] of [[400, 'input_rejected', 'browser_input_rejected'],
    [408, 'input_expired', 'browser_input_deadline'], [409, 'input_busy', 'browser_input_rejected']]) {
    rejection = { status, error };
    await assert.rejects(f.provider.ops['browser-input'](f.entry, {
      kind: 'text', text: 'x'.repeat(1001), driverId: 'driver-1',
    }, f.context), code(expected));
    assert.equal(f.entry.ready, true);
    assert.equal(f.entry.cleanupPending, undefined);
    assert.equal(f.entry.abort.signal.aborted, false);
    assert.equal(f.provider.sessions.get('one'), f.entry);
    await f.provider.ops.webdriver(f.entry, { method: 'GET', path: '/session/driver-1/title', client: 'manual' }, f.context);
    rejection = undefined;
    assert.deepEqual(await f.input(), { ok: true });
  }
  assert.equal(bodies[0].text.length, 1001);
  assert.equal(Object.hasOwn(bodies[0], 'driverId'), false);
  await f.provider.stop('one');
});
