import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { QuarantineStore } from './quarantine-store.mjs';
import { ProviderRegistry } from './registry.mjs';
import { IosSimulatorProvider, createIosSimulatorRuntime } from './ios-simulator.mjs';
import { assertIosDiskSpace } from '../ios-storage.mjs';

const A = 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA';
const B = 'BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB';
const FOREIGN = 'CCCCCCCC-CCCC-4CCC-8CCC-CCCCCCCCCCCC';
const key = id => `ios-simulator:${id}`;
const deferred = () => {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
};
const gateway = (_entry, params, context) => context.request(params);

async function fixture(t, { allowlist = [A], recover = true, runtime: overrides, store: suppliedStore, ...options } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'rdf-ios-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = suppliedStore ?? new QuarantineStore(dir, 'simulators.json');
  const calls = [];
  const states = new Map([A, B, FOREIGN].map(id => [id, 'Shutdown']));
  const runtime = {
    async validate() { calls.push(['validate']); },
    async list() { calls.push(['list']); return [...states].map(([udid, state]) => ({ udid, state, isAvailable: true })); },
    async assertPortFree(port) { calls.push(['port', port]); },
    async recoverProcess(slot, marker) {
      calls.push(['recoverProcess', slot.udid]);
      if (marker?.appiumMayExist) throw new Error('Unverified process after restart');
      if (marker?.simulatorMayBeActive) throw new Error('Unverified simulator mutation after restart');
    },
    async shutdown(slot) { calls.push(['shutdown', slot.udid]); states.set(slot.udid, 'Shutdown'); },
    async erase(slot) { calls.push(['erase', slot.udid]); },
    async boot(slot) { calls.push(['boot', slot.udid]); states.set(slot.udid, 'Booted'); },
    async bootstatus(slot) { calls.push(['bootstatus', slot.udid]); },
    async startAppium(slot) {
      assert.equal(store.isDirty(key(slot.udid)), true);
      assert.equal(store.canaryOf(key(slot.udid))?.appiumMayExist, true);
      calls.push(['startAppium', slot.udid, slot.port]);
      return { pid: 1234, dir: `/private/test/${slot.udid}` };
    },
    async waitAppium(_handle, slot, signal) { signal.throwIfAborted(); calls.push(['waitAppium', slot.udid]); },
    async stopAppium(handle) { calls.push(['stopAppium', handle.pid]); },
    async request(command) {
      calls.push(['request', command]);
      return { status: 200, body: { value: command.path === '/session' ? { sessionId: 'backend-1', capabilities: {} } : null } };
    },
    ...overrides,
  };
  const provider = new IosSimulatorProvider({ allowlist, store, runtime, webdriver: gateway, ...options });
  if (recover) await provider.recover();
  return { provider, runtime, store, calls, states };
}

test('metadata, startup recovery and clean lifecycle are allowlist-only and session-scoped', async t => {
  const { provider, store, calls } = await fixture(t);
  assert.equal(provider.kind, 'ios-simulator');
  assert.equal(provider.platform, 'ios');
  assert.deepEqual(provider.capabilities, ['webdriver', 'touch', 'keys', 'rotate', 'ui']);
  assert.deepEqual(Object.keys(provider.ops), ['ios-inspect', 'ios-control', 'webdriver']);
  assert.equal(provider.tunnelTarget(), null);
  assert.deepEqual(calls.filter(c => c[0] === 'erase'), [['erase', A]]);
  calls.length = 0;
  const result = await provider.start('lease', { kind: 'ios-simulator' });
  assert.equal(result.deviceSerial, A);
  assert.equal(result.ready, true, 'server startup requires explicit readiness');
  assert.equal(result.platform, 'ios');
  assert.equal(result.preparing, false);
  assert.equal(provider.activeSessions()[0].ready, true, 'server heartbeat recovery requires explicit readiness');
  assert.equal(store.isDirty(key(A)), true);
  assert.deepEqual(calls.filter(c => !['port', 'list'].includes(c[0])), [
    ['shutdown', A], ['erase', A], ['boot', A], ['bootstatus', A], ['startAppium', A, 4723], ['waitAppium', A],
  ]);
  assert.equal(calls.some(c => c[0] === 'request'), false, 'lease startup must not create a Safari session');
  const entry = provider.sessions.get('lease');
  assert.equal((await provider.inventory())[0].state, 'busy');
  calls.length = 0;
  await provider.stop('lease');
  assert.equal(provider.describe(entry).ready, false);
  assert.deepEqual(calls.filter(c => c[0] !== 'port'), [['stopAppium', 1234], ['shutdown', A], ['erase', A]]);
  assert.equal(store.isClean(key(A)), true);
  assert.equal(provider.sessions.size, 0);
  assert.equal((await provider.inventory())[0].state, 'free');
  await assert.rejects(provider.ops.webdriver(entry, { method: 'GET', path: '/status' }), /not running/);
});

test('rejects malformed, empty, duplicate and non-UUID allowlists and invalid ports', async t => {
  const { runtime, store } = await fixture(t);
  const construct = options => new IosSimulatorProvider({ runtime, store, webdriver: gateway, ...options });
  for (const allowlist of [undefined, [], ['booted'], ['all'], ['--help'], ['00008020-physical'], [` ${A}`], [`${A}\n`], [A, A.toLowerCase()], [FOREIGN.replace(/-/g, '')]]) {
    assert.throws(() => construct({ allowlist }), /allowlist|Duplicate/);
  }
  for (const options of [{ basePort: 0 }, { basePort: 65535, allowlist: [A, B] }, { ports: [4723, 4723], allowlist: [A, B] },
    { ports: ['4723'] }, { ports: [] }, { ports: [8100] }, { wdaBasePort: 9100 }]) {
    assert.throws(() => construct({ allowlist: [A], ...options }), /port/i);
  }
  assert.throws(() => construct({ allowlist: [A], webdriver: undefined }), /validating WebDriver/);
  assert.throws(() => construct({ allowlist: [A], store: undefined }), /durable store/);
});

test('cancelling an iOS runtime download frees the slot without creating a device', async t => {
  const runtimeId = 'ios-runtime:18.0';
  const downloading = deferred();
  const { provider, store } = await fixture(t, { managed: true, runtime: {
    async runtimeCatalogue() { return [{ id: runtimeId, version: '18.0', status: 'downloadable' }]; },
    async downloadRuntime(_runtime, signal) {
      downloading.resolve();
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    },
    async createSimulator() { assert.fail('Cancelled download must not create a simulator'); },
    async deleteSimulator() { assert.fail('No simulator belongs to the cancelled session'); },
  } });
  await provider.inventory();
  const start = provider.start('cancelled-download', { deviceSerial: runtimeId });
  const rejected = assert.rejects(start, /stopped/);
  await downloading.promise;
  assert.equal((await provider.inventory())[0].runtimeStatus, 'downloading');
  await provider.stop('cancelled-download');
  await rejected;
  assert.equal(provider.sessions.size, 0);
  assert.equal(store.isClean(key('managed')), true);
  assert.equal((await provider.inventory())[0].state, 'free');
});

test('space lost during a download keeps the installed runtime and leaves the slot clean', async t => {
  const runtimeId = 'ios-runtime:18.0';
  let downloaded = false;
  const storageChecks = [];
  const { provider, store } = await fixture(t, { managed: true, runtime: {
    async runtimeCatalogue() {
      return [{ id: runtimeId, version: '18.0', status: downloaded ? 'installed' : 'downloadable', runtimeInstallGiB: 16 }];
    },
    async checkStorage(reserve, install) {
      storageChecks.push([reserve, install]);
      if (downloaded) throw Object.assign(new Error('Disk reserve crossed'), { code: 'ios_disk_space' });
    },
    async downloadRuntime() { downloaded = true; },
    async createSimulator() { assert.fail('Insufficient disk space must prevent simulator creation'); },
    async deleteSimulator() { assert.fail('No simulator belongs to the rejected session'); },
  } });
  await provider.inventory();
  await assert.rejects(provider.start('low-disk', { deviceSerial: runtimeId, iosDiskReserveGiB: 12 }), { code: 'ios_disk_space' });
  assert.deepEqual(storageChecks, [[12, 16], [12, undefined]]);
  const [inventory] = await provider.inventory();
  assert.equal(inventory.runtimeStatus, 'installed');
  assert.equal(inventory.state, 'free');
  assert.equal(provider.sessions.size, 0);
  assert.equal(store.isClean(key('managed')), true);
});

test('lightweight overrides are journalled before boot, verified and isolated by lease', async t => {
  const events = [];
  let applied = false;
  const { provider, store } = await fixture(t, { managed: true, runtime: {
    async runtimeCatalogue() { return [{ id: 'ios-runtime:27.2', version: '27.2', status: 'installed' }]; },
    async downloadRuntime() { assert.fail('Runtime is already installed'); },
    async createSimulator() { return B; },
    async lightweight(action, udid) {
      assert.equal(udid, B);
      assert.equal(store.canaryOf(key('managed')).lightweight, true);
      events.push(action);
      if (action === 'verify' && !applied) throw new Error('Overrides ignored');
    },
    async boot() { events.push('boot'); },
    async startAppium() {
      assert.equal(store.canaryOf(key('managed')).appiumMayExist, true);
      return { pid: 1234 };
    },
    async deleteSimulator(marker) { events.push(marker.lightweight ? 'remove profile' : 'delete'); },
  } });
  await provider.inventory();
  const options = { deviceSerial: 'ios-runtime:27.2', iosLightweight: true };
  await assert.rejects(provider.start('malformed', { ...options, iosLightweight: ['custom'] }));
  await assert.rejects(provider.start('ignored', options), { code: 'ios_boot_failed' });
  assert.deepEqual(events.splice(0), ['prepare', 'boot', 'verify', 'remove profile']);
  assert.ok(store.isClean(key('managed')));
  applied = true;
  await provider.start('lite', options);
  await assert.rejects(provider.start('lite', { ...options, iosLightweight: false }), /profile mismatch/);
  await provider.stop('lite');
  await provider.start('next', { deviceSerial: options.deviceSerial });
  await provider.stop('next');
  assert.deepEqual(events, ['prepare', 'boot', 'verify', 'remove profile', 'boot', 'delete']);
  const pinned = await fixture(t);
  await assert.rejects(pinned.provider.start('pinned', { deviceSerial: A, iosLightweight: true }), /lightweight/);
});

test('a configured reserve stops an on-demand download before mutation and a retry can use the same slot', async t => {
  const runtimeId = 'ios-runtime:27.2';
  let free = 26, installed = false, downloads = 0, removed = 0;
  const steps = [];
  const { provider, store } = await fixture(t, { managed: true, runtime: {
    async runtimeCatalogue() {
      return [{ id: runtimeId, version: '27.2', status: installed ? 'installed' : 'downloadable', runtimeInstallGiB: 16 }];
    },
    async checkStorage(reserve, install) {
      steps.push('check');
      assertIosDiskSpace({ runtimeFreeGiB: free, sessionFreeGiB: free }, reserve, install);
    },
    async downloadRuntime() { steps.push('download'); downloads++; installed = true; },
    async createSimulator() { steps.push('create'); return B; },
    async startAppium() {
      return { pid: 1234, dir: '/private/test/appium', async removeWorkDir() { removed++; } };
    },
    async deleteSimulator({ simulatorUdid }) { assert.equal(simulatorUdid, B); steps.push('delete'); },
  } });
  const params = { deviceSerial: runtimeId, iosDiskReserveGiB: 11 };
  await provider.inventory();
  await assert.rejects(provider.start('retryable', params), { code: 'ios_disk_space' });
  assert.deepEqual(steps, ['check']);
  assert.ok(store.isClean(key('managed')));
  assert.equal((await provider.inventory())[0].runtimeStatus, 'downloadable');
  free = 27;
  const started = await provider.start('retryable', params);
  assert.equal(started.ready, true);
  assert.deepEqual(steps, ['check', 'check', 'download', 'check', 'create']);
  await provider.stop('retryable');
  assert.equal(steps.at(-1), 'delete');
  assert.equal(downloads, 1);
  assert.equal(removed, 1);
  assert.ok(store.isClean(key('managed')));
  assert.equal((await provider.inventory())[0].runtimeStatus, 'installed');
});

test('disk preflight on an allowlisted simulator leaves its journal and device untouched', async t => {
  const { provider, calls, store, states } = await fixture(t, { runtime: {
    async checkStorage(reserve) { assertIosDiskSpace({ sessionFreeGiB: 0 }, reserve); },
  } });
  calls.length = 0;
  await assert.rejects(provider.start('legacy-low-disk', { deviceSerial: A }), { code: 'ios_disk_space' });
  assert.deepEqual(calls, []);
  assert.ok(store.isClean(key(A)));
  assert.equal(states.get(A), 'Shutdown');
  assert.equal((await provider.inventory())[0].state, 'free');
  const started = await provider.start('legacy-retry', { deviceSerial: A, iosDiskReserveGiB: 0 });
  assert.equal(started.ready, true);
  await provider.stop('legacy-retry');
  assert.ok(store.isClean(key(A)));
});

test('managed recovery deletes a simulator by its journalled name when create was interrupted', async t => {
  const simulatorName = 'RDF Session 9430ac78-061a-4a05-aa8d-4cfd3e9b86c8';
  const deleted = [];
  const { provider, store } = await fixture(t, { managed: true, recover: false, runtime: {
    async runtimeCatalogue() { return []; },
    async downloadRuntime() { assert.fail('Recovery must not download'); },
    async createSimulator() { assert.fail('Recovery must not create'); },
    async deleteSimulator(marker) { deleted.push(marker); },
  } });
  await store.load();
  await store.markDirty(key('managed'), 'interrupted', { canary: { simulatorName } });
  await provider.recover();
  assert.deepEqual(deleted, [{ simulatorName }]);
  assert.equal(store.isClean(key('managed')), true);
});

test('recovery validates tools and every simulator before any shutdown or erase', async t => {
  const unavailable = await fixture(t, { recover: false, runtime: { async list() { return [{ udid: A, isAvailable: false }]; } } });
  await assert.rejects(unavailable.provider.start('lease'), /recovery/);
  await assert.rejects(unavailable.provider.recover(), /available precreated simulator/);
  assert.equal(unavailable.calls.some(c => c[0] === 'erase'), false);
  const absent = await fixture(t, { recover: false, allowlist: [A, FOREIGN], runtime: { async list() { return [{ udid: A, isAvailable: true }]; } } });
  await assert.rejects(absent.provider.recover(), /available precreated simulator/);
  assert.equal(absent.calls.some(c => c[0] === 'erase'), false);
  const badTools = await fixture(t, { recover: false, runtime: { async validate() { throw new Error('macOS tools unavailable'); } } });
  await assert.rejects(badTools.provider.recover(), /tools unavailable/);
  assert.equal(badTools.calls.some(c => c[0] === 'erase'), false);
});

test('never accepts unrecognized device selectors, paths, capabilities, ports or commands on launch', async t => {
  const { provider, calls } = await fixture(t);
  calls.length = 0;
  for (const params of [{ udid: A }, { capabilities: {} }, { port: 1234 }, { appiumPath: '/tmp/appium' },
    { path: '/tmp' }, { command: 'erase all' }, { kind: 'usb-android' }, null]) {
    await assert.rejects(provider.start('lease', params), /not permitted/);
  }
  assert.equal(calls.length, 0);
});

test('broker launch params select the exact second allowlisted simulator through the registry', async t => {
  const { provider, calls, store } = await fixture(t, { allowlist: [A, B] });
  const registry = new ProviderRegistry([provider]);
  calls.length = 0;
  const result = await registry.start('selected', { kind: 'ios-simulator', deviceSerial: B });
  assert.equal(result.deviceSerial, B);
  assert.equal(result.ready, true);
  assert.equal(store.isClean(key(A)), true);
  assert.equal(store.sessionOf(key(B)), 'selected');
  assert.deepEqual(calls.filter(c => !['port', 'list'].includes(c[0])), [
    ['shutdown', B], ['erase', B], ['boot', B], ['bootstatus', B], ['startAppium', B, 4724], ['waitAppium', B],
  ]);
  await registry.stop('selected');
  assert.deepEqual(calls.filter(c => c[0] === 'erase'), [['erase', B], ['erase', B]]);
  calls.length = 0;
  assert.equal((await registry.start('normalized', { kind: 'ios-simulator', deviceSerial: B.toLowerCase() })).deviceSerial, B);
  await registry.stop('normalized');
  assert.equal(calls.filter(c => ['shutdown', 'erase', 'boot', 'bootstatus'].includes(c[0])).every(c => c[1] === B), true);
});

test('explicit simulator selection rejects malformed and unknown UUIDs without runtime or ledger mutation', async t => {
  const { provider, calls, store } = await fixture(t, { allowlist: [A, B] });
  const dirty = t.mock.method(store, 'markDirty');
  const before = JSON.stringify(store.state);
  calls.length = 0;
  for (const deviceSerial of ['', null, 1234, {}, [], 'all', '--help', '00008020-physical', A.replace(/-/g, ''), ` ${A}`, `${A}\n`, `${A}/../${B}`]) {
    await assert.rejects(provider.start('invalid', { kind: 'ios-simulator', deviceSerial }), /strict UUID/);
  }
  await assert.rejects(provider.start('unknown', { kind: 'ios-simulator', deviceSerial: FOREIGN }), /unknown or unavailable/);
  assert.equal(calls.length, 0);
  assert.equal(dirty.mock.callCount(), 0);
  assert.equal(JSON.stringify(store.state), before);
  assert.equal(provider.sessions.size, 0);
  assert.equal(provider.slots.every(slot => slot.state === 'free'), true);
});

test('busy, cleaning, unverified, quarantined and dirty targets never fall back to another free clean slot', async t => {
  for (const status of ['busy', 'cleaning', 'unverified', 'quarantined', 'dirty']) {
    const { provider, calls, store } = await fixture(t, { allowlist: [A, B] });
    if (status === 'busy') await provider.start('owner', { kind: 'ios-simulator', deviceSerial: B });
    if (status === 'cleaning' || status === 'unverified') provider.slots[1].state = status;
    if (status === 'quarantined') await store.quarantine(key(B), 'operator hold');
    if (status === 'dirty') await store.markDirty(key(B), 'unfinished-lease');
    const dirty = t.mock.method(store, 'markDirty');
    const before = JSON.stringify(store.state);
    calls.length = 0;
    await assert.rejects(provider.start('blocked', { kind: 'ios-simulator', deviceSerial: B.toLowerCase() }), /unknown or unavailable/);
    assert.equal(calls.length, 0);
    assert.equal(dirty.mock.callCount(), 0);
    assert.equal(JSON.stringify(store.state), before);
    assert.equal(provider.sessions.has('blocked'), false);
    assert.equal(provider.slots[0].state, 'free');
    assert.equal(store.isClean(key(A)), true);
    if (status === 'busy') await provider.stop('owner');
  }
});

test('provider-level idempotent starts validate and match the existing simulator target without mutation', async t => {
  const { provider, calls, store } = await fixture(t, { allowlist: [A, B] });
  const params = { kind: 'ios-simulator', deviceSerial: B };
  const result = await provider.start('same', params);
  const entry = provider.sessions.get('same');
  const dirty = t.mock.method(store, 'markDirty');
  const before = JSON.stringify(store.state);
  calls.length = 0;
  assert.deepEqual(await provider.start('same', params), result);
  assert.deepEqual(await provider.start('same', { ...params, deviceSerial: B.toLowerCase() }), result);
  assert.deepEqual(await provider.start('same'), result);
  await assert.rejects(provider.start('same', { ...params, deviceSerial: A }), /target mismatch/);
  await assert.rejects(provider.start('same', { ...params, deviceSerial: FOREIGN }), /target mismatch/);
  await assert.rejects(provider.start('same', { ...params, deviceSerial: 'all' }), /strict UUID/);
  await assert.rejects(provider.start('same', { ...params, capabilities: {} }), /not permitted/);
  await assert.rejects(provider.start('same', { ...params, kind: 'browser' }), /not permitted/);
  assert.equal(calls.length, 0);
  assert.equal(dirty.mock.callCount(), 0);
  assert.equal(JSON.stringify(store.state), before);
  assert.equal(provider.sessions.get('same'), entry);
  await provider.stop('same');
});

test('registry forwards startup cancellation options to the selected simulator without abort API changes', async t => {
  const { provider, calls, store, runtime } = await fixture(t, { allowlist: [A, B] });
  const registry = new ProviderRegistry([provider]);
  const cancelled = new AbortController();
  cancelled.abort(new Error('broker start cancelled'));
  calls.length = 0;
  await assert.rejects(registry.start('early', { kind: 'ios-simulator', deviceSerial: B }, {
    signal: cancelled.signal, onProgress() {}, onLog() {},
  }), /broker start cancelled/);
  assert.equal(calls.length, 0);
  const entered = deferred();
  runtime.waitAppium = async (_handle, slot, signal) => {
    assert.equal(slot.udid, B);
    entered.resolve();
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    signal.throwIfAborted();
  };
  const controller = new AbortController();
  const starting = registry.start('during', { kind: 'ios-simulator', deviceSerial: B }, {
    signal: controller.signal, onProgress() {}, onLog() {},
  });
  const rejected = assert.rejects(starting, /broker start cancelled/);
  await entered.promise;
  const before = calls.length;
  await assert.rejects(provider.start('during', { kind: 'ios-simulator', deviceSerial: A }), /target mismatch/);
  await assert.rejects(provider.start('during', { kind: 'ios-simulator', deviceSerial: B }), /duplicate/);
  await assert.rejects(registry.start('competing', { kind: 'ios-simulator', deviceSerial: B }), /unknown or unavailable/);
  assert.equal(calls.length, before);
  controller.abort(new Error('broker start cancelled'));
  await rejected;
  assert.equal(registry.owner('during'), null);
  assert.equal(store.isClean(key(B)), true);
  assert.equal(store.isClean(key(A)), true);
  assert.equal(calls.filter(c => c[0] === 'stopAppium').length, 1);
  assert.equal(calls.filter(c => ['shutdown', 'erase', 'boot', 'bootstatus'].includes(c[0])).every(c => c[1] === B), true);
});

test('POST session is pinned to Safari, XCUITest and its assigned simulator at the worker boundary', async t => {
  const { provider, calls } = await fixture(t);
  await provider.start('lease');
  const entry = provider.sessions.get('lease');
  const invoke = body => provider.ops.webdriver(entry, { method: 'POST', path: '/session', body }, { sessionId: 'lease' });
  for (const capabilities of [
    { alwaysMatch: { 'appium:udid': FOREIGN } }, { firstMatch: [{ 'appium:udid': FOREIGN }] },
    { alwaysMatch: { platformName: 'Android' } }, { alwaysMatch: { browserName: 'Chrome' } },
    { alwaysMatch: { 'appium:automationName': 'UiAutomator2' } }, { alwaysMatch: { 'appium:app': '/tmp/payload.app' } },
    { alwaysMatch: { 'appium:options': { udid: FOREIGN } } }, { alwaysMatch: { 'appium:wdaLocalPort': 1111 } },
    { alwaysMatch: { 'appium:wdaBindingIP': '0.0.0.0' } }, { alwaysMatch: { 'appium:prebuiltWDAPath': '/tmp/client.app' } },
    { alwaysMatch: { 'appium:derivedDataPath': '/tmp/client' } }, { alwaysMatch: {}, firstMatch: [] },
    { alwaysMatch: { browserName: 'Safari' }, firstMatch: [{ browserName: 'Safari' }] }, { udid: A },
  ]) await assert.rejects(invoke({ capabilities }), /capabilit/i);
  await assert.rejects(invoke({ desiredCapabilities: { udid: FOREIGN } }), /W3C/);
  assert.equal(calls.some(c => c[0] === 'request'), false);
  await invoke({ capabilities: { firstMatch: [{ browserName: 'Safari' }] } });
  const command = calls.find(c => c[0] === 'request')[1];
  assert.equal(command.port, 4723);
  assert.deepEqual(command.body.capabilities, { alwaysMatch: {
    platformName: 'iOS', browserName: 'Safari', 'appium:automationName': 'XCUITest', 'appium:udid': A,
    'appium:safariInitialUrl': 'about:blank', 'appium:wdaBindingIP': '127.0.0.1', 'appium:wdaLocalPort': 8100, 'appium:mjpegServerPort': 9100, 'appium:derivedDataPath': `/private/test/${A}/DerivedData`,
  }, firstMatch: [{}] });
  await assert.rejects(invoke({ capabilities: {} }), /one WebDriver session/);
  await provider.stop('lease');
});

test('routes are method-allowlisted, pinned to the backend session and not arbitrary worker URLs', async t => {
  const { provider, calls } = await fixture(t);
  await provider.start('lease');
  const entry = provider.sessions.get('lease');
  const op = params => provider.ops.webdriver(entry, params);
  await assert.rejects(op({ method: 'GET', path: '/session/backend-1/title' }), /not assigned/);
  await op({ method: 'POST', path: '/session', body: { capabilities: {} } });
  calls.length = 0;
  for (const route of ['/status', '/sessions', '/session/other/title', '/session/backend-1/appium/device/terminate_app',
    '/session/backend-1/../title', '/session/backend-1/url?other=true', 'http://remote/session/backend-1/title',
    '/session/backend-1/%2e%2e/url', '/session/backend-1/title/']) {
    await assert.rejects(op({ method: 'GET', path: route }), /route|not assigned/);
  }
  await assert.rejects(op({ method: 'PUT', path: '/session/backend-1/url' }), /route/);
  assert.equal(calls.length, 0);
  await op({ method: 'GET', path: '/session/backend-1/title' });
  await op({ method: 'POST', path: '/session/backend-1/url', body: { url: 'https://example.test/' } });
  await op({ method: 'DELETE', path: '/session/backend-1' });
  assert.equal(calls.filter(c => c[0] === 'request').length, 3);
  await provider.stop('lease');
});

test('concurrent starts reserve one slot synchronously; duplicate session IDs and repeated recovery are safe', async t => {
  const gate = deferred();
  const entered = deferred();
  const { provider, calls } = await fixture(t, { runtime: { async bootstatus() { entered.resolve(); await gate.promise; } } });
  const starting = provider.start('one');
  await entered.promise;
  await assert.rejects(provider.start('two'), /No free/);
  await assert.rejects(provider.start('one'), /duplicate/);
  await provider.recover();
  assert.equal(calls.filter(c => c[0] === 'erase').length, 2);
  gate.resolve();
  await starting;
  await Promise.all([provider.stop('one'), provider.stop('one')]);
  assert.equal(calls.filter(c => c[0] === 'stopAppium').length, 1);
});

test('multiple resources have disjoint Appium, WDA and MJPEG ports and cleanup stays pinned', async t => {
  const { provider, calls } = await fixture(t, { allowlist: new Set([A, B]), ports: [5000, 5002] });
  await Promise.all([provider.start('one'), provider.start('two')]);
  assert.deepEqual(provider.slots.map(s => [s.port, s.wdaPort, s.mjpegPort]), [[5000, 8100, 9100], [5002, 8101, 9101]]);
  calls.length = 0;
  await provider.stop('two');
  assert.deepEqual(calls.filter(c => c[0] === 'erase'), [['erase', B]]);
  assert.equal((await provider.inventory())[0].state, 'busy');
  await provider.stop('one');
});

test('cleanup process failure quarantines durably without erasing or reissuing the slot', async t => {
  const { provider, store, calls } = await fixture(t);
  await provider.start('one');
  provider.runtime.stopAppium = async () => { throw new Error('process group still alive'); };
  calls.length = 0;
  await assert.rejects(provider.stop('one'), /still alive/);
  assert.equal(calls.some(c => c[0] === 'erase'), false);
  assert.equal((await provider.inventory())[0].state, 'quarantined');
  assert.equal(store.isDirty(key(A)), true);
  assert.equal(store.isQuarantined(key(A)), true);
  await assert.rejects(provider.start('two'), /No free/);
  await assert.rejects(provider.ops.webdriver(provider.sessions.get('one'), {}), /not running/);
  const reloaded = new QuarantineStore(store.dir, 'simulators.json');
  await reloaded.load();
  assert.equal(reloaded.isQuarantined(key(A)), true);
  assert.equal(reloaded.canaryOf(key(A)).appiumMayExist, true);
});

test('a later stop retries incomplete cleanup without signalling a previously stopped worker', async t => {
  const { provider, calls, store } = await fixture(t);
  await provider.start('retry');
  const erase = provider.runtime.erase;
  provider.runtime.erase = async () => { throw new Error('erase failed temporarily'); };
  await assert.rejects(provider.stop('retry'), /erase failed/);
  assert.equal(store.isClean(key(A)), false);
  provider.runtime.erase = erase;
  await provider.stop('retry');
  assert.equal(calls.filter(call => call[0] === 'stopAppium').length, 1);
  assert.equal(store.isClean(key(A)), true);
});

test('failed shutdown or erase never marks a slot clean or reissues it', async t => {
  for (const operation of ['shutdown', 'erase']) {
    const { provider, store } = await fixture(t);
    await provider.start('one');
    provider.runtime[operation] = async () => { throw new Error(`${operation} failed`); };
    await assert.rejects(provider.stop('one'), /failed/);
    assert.equal(store.isClean(key(A)), false);
    assert.equal((await provider.inventory())[0].state, 'quarantined');
    await assert.rejects(provider.start('two'), /No free/);
  }
});

test('port collisions fail closed and never terminate an unrelated process or erase its simulator', async t => {
  const { provider, calls } = await fixture(t);
  provider.runtime.assertPortFree = async () => { throw new Error('port occupied'); };
  calls.length = 0;
  await assert.rejects(provider.start('one'), /start and cleanup failed/);
  assert.equal(calls.some(c => ['stopAppium', 'erase', 'boot'].includes(c[0])), false);
  assert.equal((await provider.inventory())[0].state, 'quarantined');
});

test('dirty ledger survives restart and no prior session is resurrected or erased beneath unknown Appium', async t => {
  const first = await fixture(t);
  await first.provider.start('old');
  const reloaded = new QuarantineStore(first.store.dir, 'simulators.json');
  await reloaded.load();
  const next = await fixture(t, { store: reloaded });
  assert.equal(next.provider.sessions.size, 0);
  assert.equal((await next.provider.inventory())[0].state, 'quarantined');
  assert.equal(next.calls.some(c => c[0] === 'erase'), false);
  await assert.rejects(next.provider.start('new'), /No free/);
  await first.provider.stop('old');
});

test('recovery erases every allowlisted clean simulator again, but never ledger-only or foreign UUIDs', async t => {
  const first = await fixture(t, { allowlist: [A, B] });
  await first.store.markDirty(key(FOREIGN), 'foreign-session', { canary: { appiumMayExist: true } });
  const reloaded = new QuarantineStore(first.store.dir, 'simulators.json');
  const next = await fixture(t, { allowlist: [A, B], store: reloaded });
  assert.deepEqual(next.calls.filter(c => c[0] === 'erase'), [['erase', A], ['erase', B]]);
  assert.equal(reloaded.isDirty(key(FOREIGN)), true);
  assert.equal((await next.provider.inventory()).every(d => d.state === 'free'), true);
});

test('unknown Appium launch outcomes remain quarantined across restart', async t => {
  const { provider, store, calls } = await fixture(t, { runtime: { async startAppium() { throw new Error('spawn outcome unknown'); } } });
  await assert.rejects(provider.start('one'), /start and cleanup failed/);
  assert.equal(calls.filter(c => c[0] === 'erase').length, 2, 'no cleanup erase after unknown spawn outcome');
  assert.equal(store.isQuarantined(key(A)), true);
  assert.equal(store.canaryOf(key(A)).appiumMayExist, true);
});

test('abort before start has no side effects; abort during boot cleans before reuse', async t => {
  const { provider, calls } = await fixture(t);
  calls.length = 0;
  await assert.rejects(provider.start('one', {}, { signal: AbortSignal.abort(new Error('already cancelled')) }), /cancelled/);
  assert.equal(calls.length, 0);
  const gate = deferred();
  const entered = deferred();
  provider.runtime.bootstatus = async () => { entered.resolve(); await gate.promise; };
  const controller = new AbortController();
  const starting = provider.start('two', {}, { signal: controller.signal });
  const rejected = assert.rejects(starting, /cancelled/);
  await entered.promise;
  controller.abort(new Error('cancelled'));
  gate.resolve();
  await rejected;
  assert.equal(calls.filter(c => c[0] === 'startAppium').length, 1);
  assert.equal(calls.filter(c => c[0] === 'stopAppium').length, 1);
  assert.equal(provider.sessions.size, 0);
  assert.equal((await provider.inventory())[0].state, 'free');
});

test('stop racing startup cancels it and waits for one verified cleanup', async t => {
  const gate = deferred();
  const entered = deferred();
  const { provider, calls } = await fixture(t, { runtime: { async waitAppium() { entered.resolve(); await gate.promise; } } });
  const starting = provider.start('one');
  const rejected = assert.rejects(starting, /stopped/);
  await entered.promise;
  const stopping = provider.stop('one');
  await assert.rejects(provider.start('two'), /No free/);
  gate.resolve();
  await Promise.all([rejected, stopping]);
  assert.equal(calls.filter(c => c[0] === 'stopAppium').length, 1);
  assert.equal(provider.sessions.size, 0);
  assert.equal((await provider.inventory())[0].state, 'free');
});

test('stop blocks new gateway requests and waits for an in-flight request before teardown', async t => {
  const { provider, calls } = await fixture(t);
  await provider.start('one');
  const entry = provider.sessions.get('one');
  await provider.ops.webdriver(entry, { method: 'POST', path: '/session', body: { capabilities: {} } });
  const gate = deferred();
  const entered = deferred();
  provider.runtime.request = async () => { entered.resolve(); await gate.promise; return { status: 200, body: {} }; };
  const command = provider.ops.webdriver(entry, { method: 'GET', path: '/session/backend-1/title' });
  const cancelledCommand = assert.rejects(command, /not running|stopped/);
  await entered.promise;
  const stopping = provider.stop('one');
  await assert.rejects(provider.ops.webdriver(entry, { method: 'GET', path: '/session/backend-1/url' }), /not running/);
  assert.equal(calls.some(c => c[0] === 'stopAppium'), false);
  gate.resolve();
  await Promise.all([cancelledCommand, stopping]);
  assert.equal(calls.filter(c => c[0] === 'stopAppium').length, 1);
});

test('durable write failure prevents spawn and further allocation', async t => {
  const { provider, calls, store } = await fixture(t);
  calls.length = 0;
  store.file = path.join(store.dir, 'missing', 'ledger.json');
  await assert.rejects(provider.start('one'));
  assert.equal(store.ready, false);
  assert.equal(calls.some(c => c[0] === 'startAppium'), false);
  assert.equal(calls.some(c => ['shutdown', 'erase', 'boot'].includes(c[0])), false, 'no mutations without durable intent, even in cleanup');
  await assert.rejects(provider.start('two'), /durable state/);
});

test('simulator-owned WDA listeners are checked after shutdown, not before', async t => {
  const { provider, runtime, states } = await fixture(t);
  const original = runtime.assertPortFree;
  runtime.assertPortFree = async port => {
    if ([8100, 9100].includes(port)) assert.equal(states.get(A), 'Shutdown');
    await original(port);
  };
  await provider.start('one');
  assert.equal(states.get(A), 'Booted');
  await provider.stop('one');
  assert.equal((await provider.inventory())[0].state, 'free');
});

test('gateway receives a fresh resource identity and cancellation signal for every lease', async t => {
  const contexts = [];
  const { provider } = await fixture(t, { webdriver: async (_entry, _params, context) => { contexts.push(context); return {}; } });
  await provider.start('first');
  await provider.ops.webdriver(provider.sessions.get('first'), {}, { sessionId: 'first' });
  assert.equal(contexts[0].sessionId, 'first');
  assert.equal(contexts[0].signal.aborted, false);
  assert.equal(contexts[0].prepareCapabilities({}).alwaysMatch['appium:udid'], A);
  await provider.stop('first');
  assert.equal(contexts[0].signal.aborted, true);
  await provider.start('second');
  await provider.ops.webdriver(provider.sessions.get('second'), {}, { sessionId: 'second' });
  assert.notEqual(contexts[0].resourceId, contexts[1].resourceId);
  await assert.rejects(contexts[0].request({ method: 'POST', path: '/session', body: { capabilities: {} } }), /not running/);
  await provider.stop('second');
});

test('timed-out simulator mutations remain quarantined, including after restart', async t => {
  const { provider, store, calls } = await fixture(t);
  provider.runtime.bootstatus = async () => { throw Object.assign(new Error('simctl timeout'), { uncertain: true }); };
  await assert.rejects(provider.start('one'), /start and cleanup failed/);
  assert.equal(calls.filter(c => c[0] === 'erase').length, 2, 'a timed-out daemon mutation must not race cleanup');
  assert.equal(store.isQuarantined(key(A)), true);
  const reloaded = new QuarantineStore(store.dir, 'simulators.json');
  const next = await fixture(t, { store: reloaded });
  assert.equal(next.calls.some(c => c[0] === 'erase'), false);
  assert.equal((await next.provider.inventory())[0].state, 'quarantined');
});

test('uncertain startup failures still stop an owned worker without racing simulator cleanup', async t => {
  const { provider, calls, store } = await fixture(t, { runtime: {
    async waitAppium() { throw Object.assign(new Error('uncertain startup'), { uncertain: true }); },
  } });
  calls.length = 0;
  await assert.rejects(provider.start('one'), /start and cleanup failed/);
  assert.equal(calls.filter(c => c[0] === 'stopAppium').length, 1);
  assert.equal(calls.filter(c => c[0] === 'erase').length, 1, 'only the pre-boot erase is permitted');
  assert.equal(store.isQuarantined(key(A)), true);
  assert.equal(store.canaryOf(key(A)).appiumMayExist, true);
});

test('recovery preserves quarantine and rejects markerless dirty records without simulator mutations', async t => {
  for (const status of ['quarantined', 'dirty']) {
    const first = await fixture(t, { recover: false, allowlist: [A, B] });
    await first.store.load();
    if (status === 'quarantined') await first.store.quarantine(key(A), 'operator hold');
    else await first.store.markDirty(key(A), 'old-lease');
    await first.store.markDirty(key(FOREIGN), 'foreign');
    const store = new QuarantineStore(first.store.dir, 'simulators.json');
    const next = await fixture(t, { allowlist: [A, B], store });
    assert.equal(store.isQuarantined(key(A)), true);
    assert.equal(store.isDirty(key(FOREIGN)), true);
    assert.deepEqual(next.calls.filter(c => ['recoverProcess', 'shutdown', 'erase'].includes(c[0])), [
      ['recoverProcess', B], ['shutdown', B], ['erase', B],
    ]);
    assert.equal((await next.provider.inventory())[0].state, 'quarantined');
    assert.equal((await next.provider.start('new')).deviceSerial, B);
    await next.provider.stop('new');
  }
});

test('concurrent recovery shares a single cleanup pass', async t => {
  const entered = deferred();
  const release = deferred();
  const { provider, calls } = await fixture(t, { recover: false, runtime: {
    async validate() { entered.resolve(); await release.promise; },
  } });
  const first = provider.recover();
  await entered.promise;
  const second = provider.recover();
  await assert.rejects(provider.start('early'), /recovery/);
  release.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(calls.filter(c => c[0] === 'erase'), [['erase', A]]);
});

test('both simulator and process launch intent are durable before a delayed spawn; stop waits for its handle', async t => {
  const entered = deferred();
  const release = deferred();
  const { provider, runtime, store, calls } = await fixture(t);
  const original = runtime.startAppium;
  runtime.startAppium = async slot => {
    const disk = new QuarantineStore(store.dir, 'simulators.json');
    await disk.load();
    assert.deepEqual(disk.canaryOf(key(A)), { simulatorMayBeActive: true, appiumMayExist: true });
    entered.resolve();
    await release.promise;
    return original(slot);
  };
  const starting = provider.start('one');
  const rejected = assert.rejects(starting, /stopped/);
  await entered.promise;
  assert.equal(provider.activeSessions()[0].ready, false);
  assert.equal(provider.activeSessions()[0].preparing, true);
  const stopping = provider.stop('one');
  assert.equal(provider.activeSessions()[0].ready, false);
  release.resolve();
  await Promise.all([rejected, stopping]);
  assert.equal(calls.filter(c => c[0] === 'stopAppium').length, 1);
  assert.equal(store.isClean(key(A)), true);
});

test('request cancellation reaches the gateway and worker without cancelling the lease', async t => {
  const contexts = [];
  const { provider, calls } = await fixture(t, { webdriver: (entry, params, context) => {
    contexts.push(context);
    return gateway(entry, params, context);
  } });
  await provider.start('one');
  const entry = provider.sessions.get('one');
  const create = { method: 'POST', path: '/session', body: { capabilities: {} } };
  await assert.rejects(provider.ops.webdriver(entry, create, { signal: AbortSignal.abort(new Error('request cancelled')) }), /request cancelled/);
  assert.equal(calls.some(c => c[0] === 'request'), false);
  await provider.ops.webdriver(entry, create);
  const title = { method: 'GET', path: '/session/backend-1/title' };
  const original = provider.runtime.request;
  for (const source of ['context', 'command']) {
    const entered = deferred();
    const controller = new AbortController();
    provider.runtime.request = async ({ signal }) => {
      entered.resolve(signal);
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      return { status: 200, body: { value: 'late success' } };
    };
    const pending = provider.ops.webdriver(entry, { ...title, ...(source === 'command' ? { signal: controller.signal } : {}) },
      source === 'context' ? { signal: controller.signal } : {});
    const rejected = assert.rejects(pending, /request cancelled/);
    const workerSignal = await entered.promise;
    await assert.rejects(provider.request(entry, title), /already in progress/);
    controller.abort(new Error('request cancelled'));
    assert.equal(workerSignal.aborted, true);
    await rejected;
    assert.equal(contexts.at(-1).signal, entry.controller.signal, 'gateway bindings remain lease-scoped');
    assert.equal(contexts.at(-1).requestSignal.aborted, source === 'context');
    assert.equal(entry.controller.signal.aborted, false);
    assert.equal(provider.describe(entry).ready, true);
  }
  provider.runtime.request = original;
  await provider.ops.webdriver(entry, title);
  await provider.stop('one');
});

test('stop drains the entire gateway operation and is single-flight under synchronous abort reentry', async t => {
  const entered = deferred();
  const release = deferred();
  let reentrantStop;
  const { provider, calls } = await fixture(t, { webdriver: async (_entry, _params, context) => {
    context.signal.addEventListener('abort', () => { reentrantStop = provider.stop('one'); }, { once: true });
    entered.resolve();
    await release.promise;
    await assert.rejects(context.request({ method: 'POST', path: '/session', body: { capabilities: {} } }), /not running/);
    return {};
  } });
  await provider.start('one');
  const command = provider.ops.webdriver(provider.sessions.get('one'), {});
  const rejected = assert.rejects(command, /not running/);
  await entered.promise;
  const stopping = provider.stop('one');
  await assert.rejects(provider.start('two'), /No free/);
  assert.equal(calls.some(c => c[0] === 'stopAppium'), false);
  release.resolve();
  await Promise.all([stopping, reentrantStop, rejected]);
  assert.equal(calls.filter(c => c[0] === 'stopAppium').length, 1);
  assert.equal(calls.some(c => c[0] === 'request'), false);
  assert.equal((await provider.inventory())[0].state, 'free');
});

test('a crashed Appium worker revokes readiness and commands even when its simulator is still booted', async t => {
  const child = { exitCode: null, signalCode: null };
  const { provider, calls } = await fixture(t, { runtime: {
    async startAppium() { return { pid: 1234, dir: '/private/test', child }; },
  } });
  await provider.start('one');
  const entry = provider.sessions.get('one');
  assert.equal(provider.activeSessions()[0].ready, true);
  child.exitCode = 1;
  assert.equal(provider.activeSessions()[0].ready, false);
  assert.deepEqual(await provider.reconcile(), ['one']);
  await assert.rejects(provider.ops.webdriver(entry, { method: 'POST', path: '/session', body: { capabilities: {} } }), /not running/);
  assert.equal(calls.some(c => c[0] === 'request'), false);
  await provider.stop('one');
});

test('reconciliation cannot condemn a startup completing after the inventory snapshot', async t => {
  const entered = deferred();
  const release = deferred();
  const { provider, runtime } = await fixture(t, { runtime: {
    async bootstatus() { entered.resolve(); await release.promise; },
  } });
  const starting = provider.start('one');
  await entered.promise;
  const listed = deferred();
  const original = runtime.list;
  runtime.list = async () => { await listed.promise; return [{ udid: A, state: 'Shutdown', isAvailable: true }]; };
  const reconciling = provider.reconcile();
  release.resolve();
  await starting;
  listed.resolve();
  assert.deepEqual(await reconciling, []);
  assert.equal(provider.activeSessions()[0].ready, true);
  runtime.list = original;
  await provider.stop('one');
});

test('a late inventory from an earlier lease cannot quarantine an already cleaned slot', async t => {
  const { provider, runtime } = await fixture(t);
  const listed = deferred();
  runtime.list = () => listed.promise;
  const reconciling = provider.reconcile();
  await provider.start('short-lease');
  await provider.stop('short-lease');
  listed.resolve([{ udid: A, state: 'Booted', isAvailable: true }]);
  assert.deepEqual(await reconciling, []);
  assert.equal((await provider.inventory())[0].state, 'free');
});

test('late reconciliation cannot revoke a replacement lease reusing the same session ID and slot', async t => {
  const { provider, runtime } = await fixture(t);
  await provider.start('same');
  const listed = deferred();
  const original = runtime.list;
  runtime.list = async () => { await listed.promise; return []; };
  const reconciling = provider.reconcile();
  await provider.stop('same');
  await provider.start('same');
  listed.resolve();
  assert.deepEqual(await reconciling, []);
  assert.equal(provider.activeSessions()[0].ready, true);
  runtime.list = original;
  await provider.stop('same');
});

test('a missing simulator immediately revokes readiness and request access during reconciliation', async t => {
  const { provider, states } = await fixture(t);
  await provider.start('one');
  const entry = provider.sessions.get('one');
  states.set(A, 'Shutdown');
  assert.deepEqual(await provider.reconcile(), ['one']);
  assert.equal(entry.controller.signal.aborted, true);
  assert.equal(provider.activeSessions()[0].ready, false);
  await assert.rejects(provider.ops.webdriver(entry, {}), /not running/);
  await provider.stop('one');
});

test('default runtime requires trusted paths and worker injection', () => {
  const options = { appiumPath: '/opt/appium/bin/appium', appiumHome: '/private/appium-home', workDir: '/private/appium-work', workerRequest: async () => ({}) };
  for (const appiumPath of ['appium', '--help', '/tmp/appium\n']) assert.throws(() => createIosSimulatorRuntime({ ...options, appiumPath }), /trusted absolute/);
  assert.throws(() => createIosSimulatorRuntime({ ...options, workerRequest: undefined }), /workerRequest/);
  assert.throws(() => createIosSimulatorRuntime({ ...options, appiumHome: undefined }), /Dedicated absolute/);
});

test('default runtime rejects non-macOS without running tools', { skip: process.platform === 'darwin' }, async () => {
  const runtime = createIosSimulatorRuntime({ appiumPath: '/opt/appium', appiumHome: '/private/home', workDir: '/private/work', workerRequest: async () => ({}) });
  await assert.rejects(runtime.validate(), /require macOS/);
});

test('default runtime uses execFile simctl and isolated loopback Appium spawn; verifies process-group teardown',
  { skip: !process.execArgv.includes('--experimental-test-module-mocks') ? 'Requires isolated OS helper mocks' : false }, async t => {
    const calls = [];
    let state = 'Booted';
    let alive = true;
    let spawnFailure;
    let configFailure;
    let ignoreTerm = false;
    let vanishOnSignal = false;
    let realTemp = false;
    let tempDir;
    let commandFailure;
    let managedDevice;
    let listenerOwners = 'p4321\nf12\n';
    let child = new EventEmitter();
    Object.assign(child, { pid: 4321, exitCode: null, signalCode: null });
    const childMock = mock.module('node:child_process', { namedExports: {
      execFile(file, args, options, done) {
        calls.push(['execFile', file, args, options]);
        assert.equal(options.shell, false);
        assert.equal(options.killSignal, 'SIGKILL');
        if (commandFailure && args[1] === 'boot') { done(commandFailure, '', ''); return; }
        let stdout = '';
        if (args.includes('list')) stdout = JSON.stringify({ devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-18-0':
          [{ udid: A, state, isAvailable: true }, ...(managedDevice ? [managedDevice] : [])] } });
        if (args[1] === 'create') {
          managedDevice = { udid: B, name: args[2], state: 'Shutdown', isAvailable: true };
          stdout = B;
        }
        if (args.includes('shutdown')) {
          if (args[2] === B) managedDevice.state = 'Shutdown';
          else state = 'Shutdown';
        }
        if (args[1] === 'delete' && args[2] === B) managedDevice = undefined;
        if (args.includes('boot')) state = 'Booted';
        if (file === '/usr/sbin/lsof') stdout = listenerOwners;
        if (file === '/bin/ps') stdout = alive ? ' 1\n 4321\n' : ' 1\n 1234\n';
        if (file === '/usr/bin/sw_vers') stdout = '15.5\n';
        if (args[0] === 'xcodebuild' && args[1] === '-version') stdout = 'Xcode 16.4\nBuild version 16F6\n';
        if (args.includes('--show-sdk-version')) stdout = '18.5\n';
        if (file === '/opt/appium') stdout = args[0] === '--version' ? '4.1.0\n' : '{"xcuitest":{"version":"13.9.1"}}';
        if (args[3] === 'screenshot' || (args[0] === '--companion' && args[2] === 'screenshot')) {
          void writeFile(args.at(-1), 'frame').then(() => done(null, '', ''), done);
          return;
        }
        done(null, stdout, '');
      },
      spawn(file, args, options) {
        calls.push(['spawn', file, args, options]);
        if (spawnFailure === 'sync') throw new Error('synchronous spawn failure');
        process.nextTick(() => {
          if (spawnFailure === 'async') {
            child.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }));
            child.emit('close', -2, null);
          } else child.emit('spawn');
        });
        return child;
      },
    } });
    const fsMock = mock.module('node:fs/promises', { namedExports: {
      readFile, stat,
      async access() {}, async mkdir() {}, async mkdtemp() {
        if (!realTemp) return '/private/work/appium-test';
        tempDir = await mkdtemp(path.join(tmpdir(), 'rdf-ios-worker-test-'));
        return tempDir;
      },
      async writeFile(...args) {
        calls.push(['writeFile', ...args]);
        if (configFailure) throw new Error('configuration write failed');
        if (realTemp) await writeFile(...args);
      },
      async rm(...args) { calls.push(['rm', ...args]); if (realTemp) await rm(...args); },
    } });
    const netMock = mock.module('node:net', { namedExports: {
      createServer() {
        const server = new EventEmitter();
        server.listen = (options, done) => { assert.equal(options.host, '127.0.0.1'); done(); };
        server.close = done => done();
        return server;
      },
    } });
    t.after(() => { childMock.restore(); fsMock.restore(); netMock.restore(); });
    let deniedProbe = false;
    const kill = mock.method(process, 'kill', (pid, signal) => {
      assert.equal(pid, -4321);
      calls.push(['kill', pid, signal]);
      if (deniedProbe && signal === 0) throw Object.assign(new Error('probe denied'), { code: 'EPERM' });
      if (!alive) { const error = new Error('no process group'); error.code = 'ESRCH'; throw error; }
      if (signal === 'SIGKILL' || (signal === 'SIGTERM' && !ignoreTerm)) {
        alive = false;
        child.signalCode = signal;
        child.emit('exit', null, signal);
        child.emit('close', null, signal);
        if (vanishOnSignal) throw Object.assign(new Error('group exited before signal'), { code: 'ESRCH' });
      }
      return true;
    });
    t.after(() => kill.mock.restore());
    const isolated = await import('./ios-simulator.mjs?runtime-helper-tests');
    const runtime = isolated.createIosSimulatorRuntime({ appiumPath: '/opt/appium', appiumHome: '/private/drivers', workDir: '/private/work',
      workerRequest: async command => {
        assert.equal(command.port, 4723);
        assert.equal(command.path, '/status');
        return { status: 200, body: { value: { ready: true } } };
      } });
    const slot = { udid: A, port: 4723 };
    await runtime.shutdown(slot);
    await runtime.erase(slot);
    await runtime.boot(slot);
    await runtime.bootstatus(slot);
    const handle = await runtime.startAppium(slot);
    await runtime.waitAppium(handle, slot);
    for (const owners of ['p1234\nf12\n', 'p4321\nf12\np1234\nf13\n']) {
      listenerOwners = owners;
      await assert.rejects(runtime.waitAppium(handle, slot, AbortSignal.timeout(20)));
    }
    listenerOwners = 'p4321\nf12\n';
    const spawned = calls.find(c => c[0] === 'spawn');
    assert.equal(spawned[1], '/opt/appium');
    assert.deepEqual(spawned[2], ['--address', '127.0.0.1', '--port', '4723', '--base-path', '/', '--use-drivers', 'xcuitest',
      '--tmp', '/private/work/appium-test', '--config', '/private/work/appium-test/appium.json']);
    assert.equal(spawned[3].shell, false);
    assert.equal(spawned[3].detached, true);
    assert.equal(spawned[3].cwd, '/private/work/appium-test');
    assert.equal(spawned[3].env.APPIUM_HOME, '/private/drivers');
    assert.equal(spawned[3].env.TMPDIR, '/private/work/appium-test');
    assert.equal(spawned[3].env.APPIUM_RELAXED_SECURITY, undefined);
    assert.equal(spawned[2].some(arg => /insecure|relaxed/.test(arg)), false);
    assert.deepEqual(calls.find(c => c[0] === 'writeFile').slice(1), ['/private/work/appium-test/appium.json', '{}', { mode: 0o600 }]);
    assert.equal(calls.filter(c => c[0] === 'execFile' && c[1] === '/usr/bin/xcrun')
      .every(c => c[2][0] === 'simctl' && !c[2].includes('all')), true);
    await runtime.stopAppium(handle);
    assert.equal(calls.some(c => c[0] === 'kill' && c[2] === 'SIGTERM'), true);
    assert.equal(child.signalCode, 'SIGTERM');
    assert.deepEqual(calls.at(-1), ['rm', '/private/work/appium-test', { recursive: true, force: true }]);
    deniedProbe = true;
    const beforeDenied = calls.filter(c => c[0] === 'kill' && c[2] !== 0).length;
    await runtime.stopAppium(handle);
    alive = true;
    await assert.rejects(runtime.stopAppium(handle), { code: 'EPERM' });
    assert.equal(calls.filter(c => c[0] === 'kill' && c[2] !== 0).length, beforeDenied);
    deniedProbe = false;
    child.exitCode = 1;
    const signalsBefore = calls.filter(c => c[0] === 'kill' && c[2] !== 0).length;
    const removalsBefore = calls.filter(c => c[0] === 'rm').length;
    await assert.rejects(runtime.stopAppium(handle), /leader exited/);
    assert.equal(calls.filter(c => c[0] === 'kill' && c[2] !== 0).length, signalsBefore, 'do not signal a group whose ownership is uncertain');
    assert.equal(calls.filter(c => c[0] === 'rm').length, removalsBefore, 'retain temp data when a process may still use it');

    await t.test('dependency versions come from the selected tools without reporting filesystem paths',
      { skip: process.platform !== 'darwin' }, async () => {
        await runtime.validate();
        assert.deepEqual(runtime.versions, { macOS: '15.5', xcode: '16.4', node: process.versions.node,
          appium: '4.1.0', xcuitest: '13.9.1' });
      });

    await t.test('runtime downloads use the exact iOS version and cleanup deletes only the owned simulator UUID', async () => {
      const position = calls.length;
      const id = 'ios-runtime:18.0';
      const simulatorName = 'RDF Session 9430ac78-061a-4a05-aa8d-4cfd3e9b86c8';
      const runtimeId = 'com.apple.CoreSimulator.SimRuntime.iOS-18-0';
      const deviceType = 'com.apple.CoreSimulator.SimDeviceType.iPhone-16';
      await runtime.downloadRuntime({ id, version: '18.0' });
      assert.equal(await runtime.createSimulator(simulatorName, { runtimeId, deviceType }), B);
      await assert.rejects(runtime.deleteSimulator({ simulatorName, simulatorUdid: A }), /ownership/);
      managedDevice.state = 'Booted';
      await runtime.deleteSimulator({ simulatorName, simulatorUdid: B });
      assert.deepEqual(calls.slice(position).map(call => call[2]).filter(args => !args.includes('list')), [
        ['xcodebuild', '-downloadPlatform', 'iOS', '-buildVersion', '18.0'],
        ['simctl', 'create', simulatorName, deviceType, runtimeId],
        ['simctl', 'shutdown', B],
        ['simctl', 'delete', B],
      ]);
    });

    await t.test('iPhone Duo screenshots follow the active display through idb or select the cover with simctl', async () => {
      realTemp = true;
      const position = calls.length;
      try {
        const signal = new AbortController().signal;
        await runtime.screenshot(slot, signal);
        const duo = { ...slot, deviceType: 'com.apple.CoreSimulator.SimDeviceType.iPhone-Duo' };
        await runtime.screenshot(duo, signal);
        const idbRuntime = isolated.createIosSimulatorRuntime({ appiumPath: '/opt/appium', appiumHome: '/private/drivers',
          workDir: '/private/work', idbPath: '/opt/idb/idb', workerRequest: async () => ({}) });
        await idbRuntime.screenshot(duo, signal, async () => '/private/lease.sock');
        assert.deepEqual(calls.slice(position).filter(call => call[0] === 'execFile').map(call => call[2].slice(0, -1)), [
          ['simctl', 'io', A, 'screenshot', '--type=png'],
          ['simctl', 'io', A, 'screenshot', '--type=png', '--display=1'],
          ['--companion', '/private/lease.sock', 'screenshot'],
        ]);
      } finally { realTemp = false; }
    });

    await t.test('terminated or output-limited simctl commands report uncertain daemon mutations', async () => {
      for (const reason of [{ code: 'ETIMEDOUT' }, { signal: 'SIGKILL' }, { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }]) {
        commandFailure = Object.assign(new Error('simctl interrupted'), reason);
        await assert.rejects(runtime.boot(slot), error => error.uncertain === true);
      }
      commandFailure = null;
    });

    await t.test('failed configuration and synchronous/asynchronous spawn remove their temp directories', async () => {
      for (const failure of ['config', 'sync', 'async']) {
        configFailure = failure === 'config';
        spawnFailure = failure;
        child = new EventEmitter();
        Object.assign(child, { pid: failure === 'async' ? undefined : 4321, exitCode: null, signalCode: null });
        const before = calls.length;
        await assert.rejects(runtime.startAppium(slot), /write failed|spawn failure|ENOENT/);
        assert.deepEqual(calls.at(-1), ['rm', '/private/work/appium-test', { recursive: true, force: true }]);
        assert.equal(calls.slice(before).some(c => c[0] === 'kill'), false);
        if (failure === 'config') assert.equal(calls.slice(before).some(c => c[0] === 'spawn'), false);
      }
      configFailure = false;
      spawnFailure = null;
    });

    await t.test('known pre-spawn failures remove real temp directories and allow verified simulator cleanup', async () => {
      const dir = await mkdtemp(path.join(tmpdir(), 'rdf-ios-spawn-test-'));
      t.after(() => rm(dir, { recursive: true, force: true }));
      realTemp = true;
      try {
        for (const failure of ['config', 'sync', 'async']) {
          configFailure = failure === 'config';
          spawnFailure = failure;
          child = new EventEmitter();
          Object.assign(child, { pid: failure === 'async' ? undefined : 4321, exitCode: null, signalCode: null });
          const store = new QuarantineStore(dir);
          const provider = new IosSimulatorProvider({ allowlist: [A], store,
            runtime: { ...runtime, async validate() {} }, webdriver: gateway });
          await provider.recover();
          await assert.rejects(provider.start('lease'), /write failed|spawn failure|ENOENT/);
          await assert.rejects(access(tempDir), { code: 'ENOENT' });
          assert.equal(store.isClean(key(A)), true);
          assert.equal(provider.sessions.size, 0);
          assert.equal(state, 'Shutdown');
        }
      } finally {
        if (tempDir) await rm(tempDir, { recursive: true, force: true });
        configFailure = false;
        spawnFailure = null;
        realTemp = false;
      }
    });

    await t.test('a process ignoring TERM is killed and verified absent before temp cleanup', async () => {
      child = new EventEmitter();
      Object.assign(child, { pid: 4321, exitCode: null, signalCode: null });
      alive = true;
      ignoreTerm = true;
      const stubborn = await runtime.startAppium(slot);
      const before = calls.length;
      await runtime.stopAppium(stubborn);
      assert.deepEqual(calls.slice(before).filter(c => c[0] === 'kill' && c[2] !== 0), [
        ['kill', -4321, 'SIGTERM'], ['kill', -4321, 'SIGKILL'],
      ]);
      assert.equal(child.signalCode, 'SIGKILL');
      assert.equal(alive, false);
      assert.equal(calls.at(-1)[0], 'rm');
      ignoreTerm = false;
    });

    await t.test('process disappearance between ownership probe and signal is successful cleanup', async () => {
      child = new EventEmitter();
      Object.assign(child, { pid: 4321, exitCode: null, signalCode: null });
      alive = true;
      vanishOnSignal = true;
      await runtime.stopAppium(await runtime.startAppium(slot));
      assert.equal(calls.at(-1)[0], 'rm');
      vanishOnSignal = false;
    });

    await t.test('provider lifecycle with the default runtime stops the worker before pinned erase', async () => {
      const lifecycleStart = calls.length;
      child = new EventEmitter();
      Object.assign(child, { pid: 4321, exitCode: null, signalCode: null });
      alive = true;
      const dir = await mkdtemp(path.join(tmpdir(), 'rdf-ios-runtime-test-'));
      t.after(() => rm(dir, { recursive: true, force: true }));
      const provider = new IosSimulatorProvider({ allowlist: [A], store: new QuarantineStore(dir),
        runtime: { ...runtime, async validate() {} }, webdriver: gateway });
      await provider.recover();
      assert.equal((await provider.start('lease')).ready, true);
      const before = calls.length;
      await provider.stop('lease');
      const cleanup = calls.slice(before);
      const killed = cleanup.findIndex(c => c[0] === 'kill' && c[2] === 'SIGTERM');
      const erased = cleanup.findIndex(c => c[0] === 'execFile' && c[2][1] === 'erase');
      assert.ok(killed >= 0 && erased > killed);
      assert.equal(child.signalCode, 'SIGTERM');
      assert.equal((await provider.inventory())[0].state, 'free');
      assert.equal(provider.sessions.size, 0);
      assert.equal(calls.slice(lifecycleStart).filter(c => c[0] === 'execFile' && ['shutdown', 'erase', 'boot', 'bootstatus'].includes(c[2][1]))
        .every(c => c[2][2] === A), true, 'every destructive simctl action uses only the assigned allowlisted UUID');
    });
  });

test('a busy Mac checks its live UDID and disk every tick without repeatedly scanning the whole catalogue', async t => {
  const deviceSerial = 'ios-runtime:27.2';
  let scans = 0, disks = 0;
  const { provider, calls, states } = await fixture(t, { managed: true, runtime: {
    async runtimeCatalogue() {
      scans++;
      return [{ id: deviceSerial, version: '27.2', status: 'installed' }];
    },
    async refreshStorage() { disks++; },
    async createSimulator() { return B; },
    async deleteSimulator() {},
    async downloadRuntime() { assert.fail('installed'); },
    async startAppium() { return { pid: 1234, dir: '/private/test/appium', async removeWorkDir() {} }; },
  } });
  calls.length = 0;
  assert.deepEqual(await provider.reconcile(), []);
  assert.equal(calls.length, 0);
  await provider.inventory();
  await provider.start('live', { deviceSerial });
  assert.equal(scans, 2);
  assert.deepEqual(await provider.reconcile(), []);
  assert.equal((await provider.inventory())[0].state, 'busy');
  assert.equal(scans, 2);
  assert.equal(disks, 2);
  provider.catalogueRefreshAt = 0;
  await provider.inventory();
  assert.equal(scans, 3);
  states.set(B, 'Shutdown');
  assert.deepEqual(await provider.reconcile(), ['live']);
  await provider.stop('live');
  await provider.inventory();
  assert.equal(scans, 4);
});
