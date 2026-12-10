import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createDockerBrowserRuntime } from './browser.mjs';
import { fixture, dockerFixture, mutationStore, resource, image, deferred, code, localDockerExecute, createdContainerRecord, createdNetworkRecord } from './browser-test-support.mjs';

test('Docker runtime requires explicit operator opt-in, stable owner, and tagged image', () => {
  assert.throws(() => createDockerBrowserRuntime(), code('browser_trusted_lab_opt_in_required'));
  assert.throws(() => createDockerBrowserRuntime({ isolationMode: 'secure' }), code('browser_trusted_lab_opt_in_required'));
  assert.throws(() => createDockerBrowserRuntime({ isolationMode: 'trusted-lab-only', owner: '--bad', image }), code('browser_invalid_owner'));
  for (const bad of [undefined, 'selenium/chromium', '--privileged', 'image:latest', 'image:tag\n--privileged']) {
    assert.throws(() => createDockerBrowserRuntime({ isolationMode: 'trusted-lab-only', owner: 'test', image: bad }), code('browser_operator_image_required'));
  }
});

test('Docker runtime requires an absolute state directory or a trusted durable store', () => {
  const options = { owner: 'test-node', image, isolationMode: 'trusted-lab-only' };
  for (const extra of [{}, { stateDir: 'relative' }, { stateDir: '' }, { store: {} }, { store: null },
    { stateDir: tmpdir(), store: mutationStore() }]) {
    assert.throws(() => createDockerBrowserRuntime({ ...options, ...extra }), code('browser_durable_store_required'));
  }
});

test('failed pre-intent persistence prevents all Docker mutations', async () => {
  const store = mutationStore();
  const save = store.save;
  store.save = async function () {
    if (Object.keys(this.state.dirty).length) throw new Error('intent sync failed');
    return save.call(this);
  };
  const { runtime, calls } = dockerFixture({ store });
  await assert.rejects(runtime.create(resource), /intent sync failed/);
  assert.equal(calls.length, 0);
  await assert.rejects(runtime.discover(), code('browser_store_unavailable'));
});

test('failed post-success persistence leaves a durable unresolved intent on reload', async () => {
  const disk = { state: { dirty: {}, clean: {}, quarantined: {} } };
  const store = mutationStore(disk);
  const save = store.save;
  store.save = async function () {
    if (this.state.dirty[resource.slotId]?.pending === null) throw new Error('confirmation sync failed');
    return save.call(this);
  };
  const { runtime, calls } = dockerFixture({ store });
  await assert.rejects(runtime.create(resource), /confirmation sync failed/);
  assert.equal(calls.filter(args => args[1] === 'create').length, 1);
  await assert.rejects(runtime.remove(resource), code('browser_store_unavailable'));
  const restarted = dockerFixture({ store: mutationStore(disk) });
  await assert.rejects(restarted.runtime.remove(resource), code('browser_mutation_outcome_unknown'));
  assert.equal(disk.state.dirty[resource.slotId].pending, 'network create');
});

test('invalid, foreign-owner, or unavailable durable state cannot reach Docker', async () => {
  for (const state of [
    { dirty: false, clean: {}, quarantined: {} },
    { owner: 'another-node', dirty: {}, clean: {}, quarantined: {} },
    { owner: 'test-node', dirty: { [resource.slotId]: { token: resource.token } }, clean: {}, quarantined: {} },
    { owner: 'test-node', dirty: { 'chromium-17': { token: resource.token, pending: null } }, clean: {}, quarantined: {} },
  ]) {
    const { runtime, calls } = dockerFixture({ store: mutationStore({ state }) });
    await assert.rejects(runtime.discover());
    await assert.rejects(runtime.create(resource));
    assert.equal(calls.length, 0);
  }
  const store = mutationStore();
  store.load = async () => { throw new Error('state unreadable'); };
  const { runtime, calls } = dockerFixture({ store });
  await assert.rejects(runtime.create(resource), /state unreadable/);
  assert.equal(calls.length, 0);
});

test('fresh runtimes retain lost-reply intents through empty discovery and late resource cleanup', async t => {
  for (const operation of ['network create', 'container create', 'container start']) {
    await t.test(operation, async () => {
      const disk = { state: { dirty: {}, clean: {}, quarantined: {} } };
      const first = dockerFixture({ store: mutationStore(disk), execute: async args => {
        if (args.slice(0, 2).join(' ') === operation) throw new Error('daemon reply lost');
      } });
      await assert.rejects(first.runtime.create(resource), code('browser_docker_failed'));
      await assert.rejects(first.runtime.remove(resource), code('browser_mutation_outcome_unknown'));
      const restarted = dockerFixture({ store: mutationStore(disk), records: first.records });
      const { provider } = fixture({ runtime: restarted.runtime });
      await assert.rejects(provider.inventory(), code('browser_mutation_outcome_unknown'));
      assert.equal(provider.recovered, false);
      assert.deepEqual((await restarted.runtime.discover()).intents, [{ ...resource, pending: operation }]);
      const labels = { 'remote-device-farm.browser.owner': 'test-node', 'remote-device-farm.browser.token': resource.token, 'remote-device-farm.browser.slot': resource.slotId };
      restarted.records.networks.push({ Id: 'b'.repeat(64), Labels: labels });
      if (operation !== 'network create') restarted.records.containers.push({ Id: 'a'.repeat(64), Config: { Labels: labels }, State: { Running: true } });
      await assert.rejects(restarted.runtime.remove(resource), code('browser_mutation_outcome_unknown'));
      assert.equal(restarted.records.networks.length + restarted.records.containers.length, 0);
      assert.equal(disk.state.dirty[resource.slotId].pending, operation);
      await assert.rejects(restarted.runtime.create({ ...resource, token: '22345678-1234-4123-8123-123456789abc' }), code('browser_mutation_outcome_unknown'));
      assert.equal(disk.state.dirty[resource.slotId].token, resource.token);
      assert.equal(Object.keys(disk.state.dirty).length, 1);
    });
  }
});

test('successful mutations wait for synced intents and retain ownership until verified removal', async () => {
  const disk = { state: { dirty: {}, clean: {}, quarantined: {} } };
  const store = mutationStore(disk);
  const syncing = deferred();
  const synced = deferred();
  const save = store.save;
  let held = false;
  store.save = async function () {
    if (!held && this.state.dirty[resource.slotId]?.pending === 'network create') {
      held = true;
      syncing.resolve();
      await synced.promise;
    }
    return save.call(this);
  };
  const records = { containers: [], networks: [] };
  const labels = { 'remote-device-farm.browser.owner': 'test-node', 'remote-device-farm.browser.token': resource.token, 'remote-device-farm.browser.slot': resource.slotId };
  const execute = async args => {
    if (['create', 'start', 'rm'].includes(args[1])) {
      assert.equal(disk.state.dirty[resource.slotId].token, resource.token);
      assert.equal(disk.state.dirty[resource.slotId].pending, args.slice(0, 2).join(' '));
    }
    if (args[0] === 'network' && args[1] === 'create') records.networks.push({ Id: 'b'.repeat(64), Labels: labels });
    if (args[0] === 'container' && args[1] === 'create') records.containers.push({ Id: 'a'.repeat(64), Config: { Labels: labels }, State: { Running: false } });
    if (args[1] === 'start') records.containers[0].State.Running = true;
  };
  const docker = dockerFixture({ store, records, execute });
  const creating = docker.runtime.create(resource);
  await syncing.promise;
  await assert.rejects(docker.runtime.create({ ...resource, token: '22345678-1234-4123-8123-123456789abc' }), code('browser_resource_pending'));
  await assert.rejects(docker.runtime.remove(resource), code('browser_resource_pending'));
  assert.equal(docker.calls.length, 0);
  synced.resolve();
  await creating;
  assert.deepEqual(disk.state.dirty[resource.slotId], { token: resource.token, pending: null });
  assert.equal(records.containers.length + records.networks.length, 2);
  const restarted = dockerFixture({ store: mutationStore(disk), records, execute });
  assert.deepEqual((await restarted.runtime.discover()).intents, [{ ...resource, pending: null }]);
  const { provider } = fixture({ runtime: restarted.runtime });
  assert.equal((await provider.inventory())[0].state, 'free');
  assert.deepEqual(disk.state.dirty, {});
  assert.equal(records.containers.length + records.networks.length, 0);
  for (let index = 0; index < 20; index++) {
    await restarted.runtime.create(resource);
    assert.equal(Object.keys(disk.state.dirty).length, 1);
    await restarted.runtime.remove(resource);
  }
  assert.deepEqual(disk.state, { owner: 'test-node', dirty: {}, clean: {}, quarantined: {} });
  assert.equal(records.containers.length + records.networks.length, 0);
});

test('stale cleanup cannot clear a newer token in the same durable slot', async () => {
  const { runtime, calls, store } = dockerFixture();
  await runtime.create(resource);
  const count = calls.length;
  await assert.rejects(runtime.remove({ ...resource, token: '22345678-1234-4123-8123-123456789abc' }), code('browser_resource_mismatch'));
  assert.equal(calls.length, count);
  assert.equal(store.state.dirty[resource.slotId].token, resource.token);
  await runtime.remove(resource);
});

test('disk-backed runtimes retain unresolved intents and durably resolve successful lifecycles', async t => {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'rdf-browser-intents-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const options = { owner: 'test-node', image, isolationMode: 'trusted-lab-only', stateDir };
  const first = createDockerBrowserRuntime({ ...options, execute: localDockerExecute(async () => { throw new Error('reply lost'); }) });
  await assert.rejects(first.create(resource), code('browser_docker_failed'));
  const restarted = createDockerBrowserRuntime({ ...options, execute: localDockerExecute(async () => ({ stdout: '' })) });
  assert.deepEqual((await restarted.discover()).intents, [{ ...resource, pending: 'network create' }]);
  await assert.rejects(restarted.remove(resource), code('browser_mutation_outcome_unknown'));
  let created;
  let createdNetwork;
  const successfulOptions = { ...options, owner: 'resolved-node', execute: localDockerExecute(async (_file, args) => {
    if (args[0] === 'container' && args[1] === 'create') created = args;
    if (args[0] === 'network' && args[1] === 'create') createdNetwork = args;
    if (args[0] === 'network' && args[1] === 'inspect' && args[2] === '--format') return { stdout: JSON.stringify(createdNetworkRecord(createdNetwork)) };
    if (args[0] === 'container' && args[1] === 'inspect' && args[2] === '--format') return { stdout: JSON.stringify(createdContainerRecord(created)) };
    return { stdout: args[1] === 'port' ? `127.0.0.1:${args[3] === '9000/tcp' ? 49153 : 49152}` : '' };
  }) };
  await createDockerBrowserRuntime(successfulOptions).create(resource);
  const recovered = createDockerBrowserRuntime(successfulOptions);
  assert.deepEqual((await recovered.discover()).intents, [{ ...resource, pending: null }]);
  await recovered.remove(resource);
  assert.deepEqual((await createDockerBrowserRuntime(successfulOptions).discover()).intents, []);
  assert.deepEqual((await restarted.discover()).intents, [{ ...resource, pending: 'network create' }]);
});
