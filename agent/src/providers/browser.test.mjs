import test from 'node:test';
import assert from 'node:assert/strict';
import { BrowserProvider } from './browser.mjs';
import { ProviderRegistry } from './registry.mjs';
import { fixture, code, deferred } from './browser-test-support.mjs';

test('browser inventory is stable, explicit, and compatible with the registry', async () => {
  const { provider } = fixture();
  const registry = new ProviderRegistry([provider]);
  assert.equal(provider.kind, 'browser');
  assert.equal(provider.platform, 'web');
  assert.deepEqual(provider.capabilities, ['webdriver']);
  assert.equal(provider.tunnelTarget(), null);
  assert.deepEqual((await provider.inventory()).map(({ id, state }) => ({ id, state })), [
    { id: 'chromium-1', state: 'free' }, { id: 'chromium-2', state: 'free' },
  ]);
  const started = await registry.start('session-1', { kind: 'browser', deviceSerial: 'chromium-2' });
  assert.deepEqual(started, { deviceSerial: 'chromium-2', model: 'Chromium', browserName: 'chromium', browserProfile: 'chromium',
    platform: 'web', capabilities: ['webdriver'], ready: true, preparing: false });
  const inventory = (await registry.describeProviders())[0];
  assert.equal(inventory.devices[1].state, 'busy');
  for (const device of inventory.devices) assert.deepEqual(device.capabilities, ['webdriver']);
  assert.deepEqual(await registry.execute('webdriver', 'session-1', { method: 'GET', path: '/status' }), { value: null });
  assert.throws(() => registry.execute('adb', 'session-1', {}), /not supported/);
  await registry.stop('session-1');
  assert.equal(registry.owner('session-1'), null);
});

test('only configured Chromium slots and start parameters are accepted', async () => {
  for (const slots of [undefined, 0, 17, 1.5, '2']) {
    assert.throws(() => new BrowserProvider({ slots, runtime: {}, request() {} }), code('browser_invalid_slots'));
  }
  const { provider, calls } = fixture();
  for (const deviceSerial of ['chromium-0', 'chromium-3', 'firefox-1', '--help', '../chromium-1', null, 1]) {
    await assert.rejects(provider.start('bad', { deviceSerial }), code('browser_invalid_slot'));
  }
  for (const params of [{ image: 'evil' }, { profile: {} }, { url: 'http://host/' }, { engine: 'firefox' }, { kind: 'emulator' }, []]) {
    await assert.rejects(provider.start('bad', params), code('browser_invalid_start_params'));
  }
  assert.equal(calls.length, 0);
});

test('WebDriver forwards the broker deadline independently of the lease lifetime', async () => {
  let received;
  const { provider } = fixture({ request: async (_endpoint, _params, context) => {
    received = context;
    return { status: 200, body: { value: null } };
  } });
  await provider.start('session');
  const entry = provider.sessions.get('session');
  const deadlineAt = Date.now() + 1000;
  await provider.ops.webdriver(entry, { method: 'GET', path: '/status' }, { sessionId: 'session', deadlineAt });
  assert.equal(received.deadlineAt, deadlineAt);
  assert.equal(received.signal, entry.abort.signal);
  assert.equal(received.resourceId, entry.token);
  await provider.stop('session');
});

test('idempotent provider starts still validate and match the requested slot', async () => {
  const { provider, calls } = fixture();
  const started = await provider.start('one', { deviceSerial: 'chromium-1' });
  for (const deviceSerial of ['chromium-0', 'chromium-3', '--help', null, 1]) {
    await assert.rejects(provider.start('one', { deviceSerial }), code('browser_invalid_slot'));
  }
  await assert.rejects(provider.start('one', { deviceSerial: 'chromium-2' }), code('browser_session_slot_mismatch'));
  assert.deepEqual(await provider.start('one'), started);
  assert.deepEqual(await provider.start('one', { deviceSerial: 'chromium-1' }), started);
  assert.equal(calls.filter(([action]) => action === 'create').length, 1);
  await provider.stop('one');
});

test('concurrent starts reserve pending capacity and never lease the same slot', async () => {
  const gate = deferred();
  const { provider, calls } = fixture({ runtime: { waitReady: () => gate.promise } });
  const first = provider.start('one', { deviceSerial: 'chromium-1' });
  const second = provider.start('two');
  await assert.rejects(provider.start('three'), code('browser_no_capacity'));
  await assert.rejects(provider.start('four', { deviceSerial: 'chromium-1' }), code('browser_slot_busy'));
  await assert.rejects(provider.start('one'), code('browser_session_pending'));
  assert.deepEqual((await provider.inventory()).map(item => item.state), ['busy', 'busy']);
  gate.resolve();
  assert.deepEqual((await Promise.all([first, second])).map(item => item.deviceSerial), ['chromium-1', 'chromium-2']);
  assert.equal(calls.filter(([action]) => action === 'create').length, 2);
  await Promise.all([provider.stop('one'), provider.stop('two')]);
});

test('failed startup destroys partial resources before releasing the slot', async () => {
  const { provider, runtime, containers, networks } = fixture();
  const create = runtime.create;
  runtime.create = async entry => { await create(entry); throw new Error('start failed'); };
  await assert.rejects(provider.start('one'), /start failed/);
  assert.equal(provider.sessions.size, 0);
  assert.equal(containers.size + networks.size, 0);
  assert.equal((await provider.inventory())[0].state, 'free');
});

test('failed startup cleanup remains blocked and maintenance retries', async () => {
  const { provider, runtime } = fixture({ slots: 1 });
  const remove = runtime.remove;
  runtime.waitReady = async () => { throw new Error('not ready'); };
  runtime.remove = async () => { throw new Error('cannot remove'); };
  await assert.rejects(provider.start('one'), /not ready/);
  assert.equal(provider.sessions.get('one').cleanupPending, true);
  assert.equal((await provider.inventory())[0].state, 'cleaning');
  await assert.rejects(provider.start('two'), code('browser_no_capacity'));
  runtime.remove = remove;
  await provider.maintain();
  assert.equal(provider.sessions.size, 0);
});

test('failed startup retains registry ownership until cleanup is verified', async () => {
  const { provider, runtime } = fixture({ slots: 1 });
  const registry = new ProviderRegistry([provider]);
  const remove = runtime.remove;
  runtime.waitReady = async () => { throw new Error('not ready'); };
  runtime.remove = async () => { throw new Error('cannot remove'); };
  await assert.rejects(registry.start('one', { kind: 'browser' }), /not ready/);
  assert.equal(registry.owner('one'), provider);
  assert.throws(() => registry.execute('webdriver', 'one', {}), /not running/);
  await assert.rejects(registry.start('one', { kind: 'browser' }));
  runtime.remove = remove;
  await registry.maintainAll();
  assert.equal(registry.owner('one'), null);
});

test('maintenance attempts other pending cleanups when the first worker cannot be removed', async () => {
  const { provider, runtime } = fixture();
  await provider.start('one');
  await provider.start('two');
  const remove = runtime.remove;
  runtime.remove = async entry => {
    if (entry.slotId === 'chromium-1') throw new Error('cannot remove first');
    return remove(entry);
  };
  await assert.rejects(provider.stop('one'), /cannot remove first/);
  provider.sessions.get('two').cleanupPending = true;
  await assert.rejects(provider.maintain(), /cannot remove first/);
  assert.equal(provider.sessions.has('one'), true);
  assert.equal(provider.sessions.has('two'), false);
  runtime.remove = remove;
  await provider.maintain();
});

test('failed stop or unverified cleanup blocks the slot until verified', async () => {
  const { provider, runtime } = fixture({ slots: 1 });
  const registry = new ProviderRegistry([provider]);
  await provider.start('one');
  const remove = runtime.remove;
  runtime.remove = async () => {};
  await assert.rejects(provider.stop('one'), code('browser_cleanup_unverified'));
  assert.equal(provider.describe(provider.sessions.get('one')).ready, false);
  assert.equal((await provider.inventory())[0].state, 'cleaning');
  assert.throws(() => registry.require('one'), /not running/);
  await assert.rejects(provider.start('two'), code('browser_no_capacity'));
  assert.deepEqual(await provider.reconcile(), ['one']);
  runtime.remove = remove;
  await provider.maintain();
  assert.equal((await provider.inventory())[0].state, 'free');
});
