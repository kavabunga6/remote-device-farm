import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { dockerFixture, fixture, resource, code, createdNetworkRecord } from './browser-test-support.mjs';

const expectedBridge = (owner, value) => `rdfb${createHash('sha256').update(JSON.stringify([owner, value.slotId, value.token])).digest('hex').slice(0, 11)}`;

test('browser bridges use a stable dedicated 15-character name bound to owner, slot and token', async () => {
  const bridges = [];
  for (const [owner, value] of [['test-node', resource], ['other-node', resource],
    ['test-node', { ...resource, slotId: 'chromium-2' }], ['test-node', { ...resource, token: '22345678-1234-4123-8123-123456789abc' }]]) {
    const { runtime, calls } = dockerFixture({ owner });
    await runtime.create(value);
    const command = calls.find(args => args[0] === 'network' && args[1] === 'create');
    const bridge = command.find(value => value.startsWith('com.docker.network.bridge.name=')).split('=')[1];
    assert.equal(bridge, expectedBridge(owner, value));
    assert.match(bridge, /^rdfb[0-9a-f]{11}$/);
    assert.equal(bridge.length, 15);
    assert.equal(command.includes('com.docker.network.bridge.enable_icc=false'), true);
    bridges.push(bridge);
    const checks = calls.flatMap((args, index) => args[0] === 'network' && args[1] === 'inspect' && args[2] === '--format' ? [index] : []);
    assert.equal(checks.length, 2);
    assert.ok(checks[0] < calls.findIndex(args => args[0] === 'container' && args[1] === 'create'));
    assert.ok(checks[1] < calls.findIndex(args => args[0] === 'container' && args[1] === 'start'));
  }
  assert.equal(new Set(bridges).size, bridges.length);
});

test('missing, replaced, foreign or non-isolated network policy cannot create a container', async () => {
  const changes = [record => { delete record.Options['com.docker.network.bridge.name']; },
    record => { record.Options['com.docker.network.bridge.name'] = 'rdfe00000000000'; },
    record => { record.Options['com.docker.network.bridge.enable_icc'] = 'true'; },
    record => { record.Labels['remote-device-farm.browser.owner'] = 'other-node'; },
    record => { record.Name = 'foreign'; }, record => { record.Driver = 'host'; },
    record => { record.Scope = 'swarm'; }, record => { record.Internal = true; }, record => { record.Id = 'bad'; }];
  for (const change of changes) {
    const { runtime, calls } = dockerFixture({ createdNetworkRecord(record) { change(record); return record; } });
    await assert.rejects(runtime.create(resource), code('browser_network_policy_unverified'));
    assert.equal(calls.some(args => args[0] === 'container' && ['create', 'start'].includes(args[1])), false);
  }
});

test('network replacement between create and start prevents worker start', async () => {
  let count = 0;
  const { runtime, calls } = dockerFixture({ createdNetworkRecord(record) { if (++count === 2) record.Id = 'c'.repeat(64); return record; } });
  await assert.rejects(runtime.create(resource), code('browser_network_policy_unverified'));
  assert.ok(calls.some(args => args[0] === 'container' && args[1] === 'create'));
  assert.equal(calls.some(args => args[0] === 'container' && args[1] === 'start'), false);
});

test('bridge collision never adopts a network or retries an ambiguous mutation', async () => {
  const { runtime, calls, store } = dockerFixture({ execute: async args => {
    if (args[0] === 'network' && args[1] === 'create') throw new Error('bridge name already exists');
  } });
  await assert.rejects(runtime.create(resource), code('browser_docker_failed'));
  assert.equal(calls.length, 1);
  assert.equal(store.state.dirty[resource.slotId].pending, 'network create');
  await assert.rejects(runtime.create(resource), code('browser_mutation_outcome_unknown'));
  assert.equal(calls.length, 1);
});

test('recovery verifies network policy while retaining exact-owned legacy cleanup without resuming workers', async () => {
  const labels = { 'remote-device-farm.browser.owner': 'test-node', 'remote-device-farm.browser.token': resource.token, 'remote-device-farm.browser.slot': resource.slotId };
  for (const legacy of [true, false]) {
    const command = ['network', 'create', '--opt', 'com.docker.network.bridge.enable_icc=false', '--opt', `com.docker.network.bridge.name=${expectedBridge('test-node', resource)}`,
      ...Object.entries(labels).flatMap(([key, value]) => ['--label', `${key}=${value}`]), `rdf-browser-${resource.token}`];
    const network = createdNetworkRecord(command);
    if (legacy) delete network.Options['com.docker.network.bridge.name'];
    const records = { containers: [], networks: [network] };
    const { runtime, calls } = dockerFixture({ records });
    assert.equal((await runtime.discover()).networks[0].networkPolicyVerified, !legacy);
    const { provider } = fixture({ runtime });
    assert.equal((await provider.inventory())[0].state, 'free');
    assert.equal(records.networks.length, 0);
    assert.equal(calls.some(args => args[0] === 'container' && args[1] === 'start'), false);
    assert.equal(calls.filter(args => args[0] === 'network' && args[1] === 'rm').length, 1);
  }
});
