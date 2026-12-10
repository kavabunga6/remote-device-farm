import test from 'node:test';
import assert from 'node:assert/strict';
import { dockerFixture, resource, code } from './browser-test-support.mjs';

test('new browser workers require the inspected core limit before starting', async () => {
  const { runtime, calls } = dockerFixture({ coreLimits: [
    { Name: 'nofile', Soft: 1024, Hard: 4096 }, { Name: 'core', Soft: 0, Hard: 0 },
  ] });
  await runtime.create(resource);
  const created = calls.findIndex(args => args[0] === 'container' && args[1] === 'create');
  const inspected = calls.findIndex(args => args[0] === 'container' && args[1] === 'inspect');
  const started = calls.findIndex(args => args[0] === 'container' && args[1] === 'start');
  assert.ok(created < inspected && inspected < started);
  assert.equal(calls[created][calls[created].indexOf('--ulimit') + 1], 'core=0:0');
});

test('missing, nonzero or ambiguous core limits cannot reach worker startup', async () => {
  for (const coreLimits of [undefined, null, [], {}, [{ Name: 'nofile', Soft: 1024, Hard: 1024 }],
    [{ Name: 'core', Soft: -1, Hard: -1 }], [{ Name: 'core', Soft: 0, Hard: 1 }],
    [{ Name: 'core', Soft: 1, Hard: 0 }], [{ Name: 'core', Soft: '0', Hard: 0 }],
    [{ Name: 'core', Soft: 0, Hard: 0 }, { Name: 'core', Soft: -1, Hard: -1 }]]) {
    const { runtime, calls } = dockerFixture({ coreLimits });
    await assert.rejects(runtime.create(resource), code('browser_core_dump_limit_unverified'));
    assert.equal(calls.some(args => args[1] === 'start' || args[1] === 'port'), false);
  }
});

test('core metadata from a replaced or already running worker is rejected', async () => {
  for (const change of [record => { record.Id = 'not-an-id'; }, record => { record.Name = '/foreign'; },
    record => { record.Config.Image = 'foreign:tag'; }, record => { record.Config.Labels['remote-device-farm.browser.owner'] = 'foreign'; },
    record => { record.Config.Labels['remote-device-farm.browser.token'] = '22345678-1234-4123-8123-123456789abc'; },
    record => { record.Config.Labels['remote-device-farm.browser.slot'] = 'chromium-2'; },
    record => { record.State.Running = true; }]) {
    const { runtime, calls } = dockerFixture({ createdRecord(record) { change(record); return record; } });
    await assert.rejects(runtime.create(resource), code('browser_core_dump_limit_unverified'));
    assert.equal(calls.some(args => args[1] === 'start'), false);
  }
});

test('malformed created-container metadata fails closed without echoing daemon output', async () => {
  const { runtime, calls } = dockerFixture({ execute(args) {
    if (args[0] === 'container' && args[1] === 'inspect' && args[2] === '--format') return { stdout: 'private malformed metadata' };
  } });
  await assert.rejects(runtime.create(resource), error => error.code === 'browser_core_dump_limit_unverified' && error.message === error.code && !error.cause);
  assert.equal(calls.some(args => args[1] === 'start'), false);
});

test('older exact-owned workers without a core rule remain eligible for cleanup', async () => {
  const labels = { 'remote-device-farm.browser.owner': 'test-node', 'remote-device-farm.browser.token': resource.token,
    'remote-device-farm.browser.slot': resource.slotId };
  const { runtime, records, calls } = dockerFixture({ records: {
    containers: [{ Id: 'a'.repeat(64), Config: { Labels: labels }, HostConfig: { Ulimits: null }, State: { Running: true } }],
    networks: [{ Id: 'b'.repeat(64), Labels: labels }],
  } });
  await runtime.remove(resource);
  assert.ok(calls.some(args => args[0] === 'container' && args[1] === 'rm' && args.at(-1) === 'a'.repeat(64)));
  assert.equal(calls.some(args => args.includes('--format') || args[1] === 'start'), false);
  assert.equal(records.containers.length + records.networks.length, 0);
});
