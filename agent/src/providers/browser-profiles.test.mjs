import test from 'node:test';
import assert from 'node:assert/strict';
import { BrowserProvider, createDockerBrowserRuntime } from './browser.mjs';
import { createBrowserAgentRuntime } from '../browser-agent-runtime.mjs';
import { browserContainerHttp } from '../browser-container-http.mjs';
import { fixture, dockerFixture, mutationStore, resource, code } from './browser-test-support.mjs';

const profiles = () => [
  { id: 'chrome-stable', browserName: 'chrome', browserVersion: '130.0', slots: 1, image: 'worker-chrome:130' },
  { id: 'firefox-esr', browserName: 'firefox', browserVersion: '128.0', slots: 2, image: 'worker-firefox:128' },
];

test('runtime binds each configured slot to a copied operator image, never a resource image', async () => {
  const configured = profiles();
  const { runtime, calls } = dockerFixture({ profiles: configured });
  configured[0].image = 'attacker:1';
  configured[1].slots = 16;
  for (const [slotId, image] of [['chrome-stable-1', 'worker-chrome:130'], ['firefox-esr-2', 'worker-firefox:128']]) {
    await runtime.create({ ...resource, slotId, image: 'attacker:2', browserName: 'edge', browserVersion: 'evil' });
    const create = calls.filter(args => args[0] === 'container' && args[1] === 'create').at(-1);
    assert.equal(create.at(-1), image);
    assert.equal(create.includes('attacker:2'), false);
  }
  const count = calls.length;
  for (const slotId of ['chromium-1', 'chrome-stable-2', 'firefox-esr-3', 'firefox-esr-17', '__proto__', '../chrome-stable-1']) {
    await assert.rejects(runtime.create({ ...resource, slotId }), code('browser_invalid_slot'));
  }
  assert.equal(calls.length, count);
});

test('profile options reject ambiguous legacy images and non-operator profile fields', () => {
  const options = { owner: 'test', isolationMode: 'trusted-lab-only', store: mutationStore() };
  assert.throws(() => createDockerBrowserRuntime({ ...options, profiles: profiles(), image: 'legacy:1' }), /profiles_legacy_conflict/);
  for (const extra of [{ image: 'worker:latest' }, { image: '--privileged' }, { args: ['--no-sandbox'] }, { endpoint: 'http://host' }]) {
    const configured = profiles();
    Object.assign(configured[1], extra);
    assert.throws(() => createDockerBrowserRuntime({ ...options, profiles: configured }), /browser_config_/);
  }
  const f = fixture();
  assert.throws(() => new BrowserProvider({ profiles: profiles(), slots: 2, runtime: f.runtime, request() {} }), code('browser_invalid_slots'));
});

test('legacy runtime supports chromium-1 through chromium-16 without widening profiled creation', async () => {
  const { runtime } = dockerFixture();
  await runtime.create({ ...resource, slotId: 'chromium-16' });
  await runtime.remove({ ...resource, slotId: 'chromium-16' });
  await assert.rejects(runtime.create({ ...resource, slotId: 'chromium-17' }), code('browser_invalid_slot'));
});

test('removed profiles remain recoverable by owned slot/token, but cannot create new workers', async () => {
  const slotId = `${'a'.repeat(40)}-16`;
  const disk = { state: { owner: 'test-node', clean: {}, quarantined: {}, dirty: { [slotId]: { token: resource.token, pending: null } } } };
  const { runtime, records, calls } = dockerFixture({ profiles: profiles(), store: mutationStore(disk) });
  const labels = { 'remote-device-farm.browser.owner': 'test-node', 'remote-device-farm.browser.token': resource.token,
    'remote-device-farm.browser.slot': slotId };
  records.containers.push({ Id: 'a'.repeat(64), Config: { Labels: labels }, State: { Running: false } });
  records.networks.push({ Id: 'b'.repeat(64), Labels: labels });
  assert.equal((await runtime.discover()).intents[0].slotId, slotId);
  await assert.rejects(runtime.create({ ...resource, slotId }), code('browser_invalid_slot'));
  const { provider } = fixture({ profiles: profiles(), runtime });
  assert.deepEqual((await provider.inventory()).map(slot => slot.id), ['chrome-stable-1', 'firefox-esr-1', 'firefox-esr-2']);
  assert.deepEqual(disk.state.dirty, {});
  assert.equal(records.containers.length + records.networks.length, 0);
  assert.equal(calls.some(args => args[1] === 'create'), false);
});

test('profile metadata and gateway context come only from configured slots, with no stale video', async () => {
  let context, readyOptions;
  const configured = profiles();
  const { provider } = fixture({ profiles: configured, request: async (_endpoint, _params, lease) => { context = lease; },
    runtime: { waitReady: async (_endpoint, options) => { readyOptions = options; } } });
  configured[1].browserName = 'edge';
  configured[1].browserVersion = '999';
  const inventory = await provider.inventory();
  assert.deepEqual(inventory.map(slot => [slot.id, slot.browserName, slot.browserVersion, slot.browserProfile]), [
    ['chrome-stable-1', 'chrome', '130.0', 'chrome-stable'],
    ['firefox-esr-1', 'firefox', '128.0', 'firefox-esr'],
    ['firefox-esr-2', 'firefox', '128.0', 'firefox-esr'],
  ]);
  const started = await provider.start('one', { kind: 'browser', deviceSerial: 'firefox-esr-2' });
  assert.equal(started.model, 'Firefox 128.0');
  assert.deepEqual(started.capabilities, ['webdriver']);
  assert.equal(readyOptions.mediaEndpoint, undefined);
  const entry = provider.sessions.get('one');
  const deadlineAt = Date.now() + 1000;
  await provider.ops.webdriver(entry, { method: 'GET', path: '/status', browserName: 'edge' },
    { sessionId: 'one', deadlineAt, browserName: 'edge', browserVersion: '999' });
  assert.equal(context.browserName, 'firefox');
  assert.equal(context.browserVersion, '128.0');
  assert.equal(context.deadlineAt, deadlineAt);
  assert.equal(Object.hasOwn(entry, 'image'), false);
  for (const params of [{ deviceSerial: 'firefox-esr-3' }, { deviceSerial: 'chromium-1' },
    { image: 'evil:1' }, { browserName: 'chrome' }, { browserVersion: '999' }, { browserProfile: 'chrome-stable' }]) {
    await assert.rejects(provider.start('bad', params), /browser_invalid_/);
  }
  await provider.stop('one');
  await provider.start('one', { deviceSerial: 'chrome-stable-1' });
  assert.deepEqual(provider.describe(provider.sessions.get('one')).capabilities, ['webdriver']);
  await provider.stop('one');
});

test('production capability advertisement includes free slots and media-backed leases only', async () => {
  const { provider, runtime } = fixture({ profiles: profiles() });
  const create = runtime.create;
  runtime.supportsVideo = true;
  runtime.create = async entry => ({ ...await create(entry), mediaEndpoint: 'http://127.0.0.1:49153' });
  let readyMedia;
  runtime.waitReady = async (_endpoint, options) => { readyMedia = options.mediaEndpoint; };
  const agent = createBrowserAgentRuntime({ provider, config: { agentId: 'test' }, streams: { close() {} } });
  await agent.initialize();
  assert.deepEqual(agent.report('hello').providers[0].capabilities, ['webdriver', 'video']);
  assert.ok((await provider.inventory()).every(slot => slot.capabilities.includes('video')));
  assert.deepEqual((await provider.start('one')).capabilities, ['webdriver', 'video']);
  assert.equal(readyMedia, 'http://127.0.0.1:49153');
  assert.equal(provider.sessions.get('one').mediaEndpoint, readyMedia);
  delete provider.sessions.get('one').mediaEndpoint;
  assert.deepEqual(provider.describe(provider.sessions.get('one')).capabilities, ['webdriver']);
  await provider.stop('one');
  runtime.create = create;
  await assert.rejects(provider.start('missing'), code('browser_media_unavailable'));
  assert.equal(provider.sessions.size, 0);
  await agent.shutdown();
});

test('a ready driver with unavailable desktop health never makes a production lease ready', async () => {
  const paths = [];
  const f = fixture({ readyTimeoutMs: 40, runtime: { supportsVideo: true,
    ...browserContainerHttp(async url => {
      paths.push(url);
      return url.endsWith('/status') ? Response.json({ value: { ready: true } }) :
        Response.json({ status: 'unavailable' }, { status: 503 });
    }),
  } });
  const create = f.runtime.create;
  f.runtime.create = async entry => ({ ...await create(entry), mediaEndpoint: 'http://127.0.0.1:49153' });
  const keepAlive = setTimeout(() => {}, 1000);
  try { await assert.rejects(f.provider.start('one'), error => error.name === 'TimeoutError'); }
  finally { clearTimeout(keepAlive); }
  assert.deepEqual(paths, ['http://127.0.0.1:49152/status', 'http://127.0.0.1:49153/health']);
  assert.equal(f.provider.sessions.size, 0);
  assert.equal(f.containers.size + f.networks.size, 0);
  assert.equal((await f.provider.inventory())[0].state, 'free');
});
