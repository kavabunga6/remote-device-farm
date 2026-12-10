import assert from 'node:assert/strict';
import test from 'node:test';
import { cleanAgentMetrics } from '../src/agent-report.js';
import { createDeviceSession } from '../src/device-session.js';
import { runQueuePass } from '../src/queue-dispatcher.js';
import { resourceFixture } from './support/resource-fixture.js';
import { createContractValidator } from './support/openapi-contract.mjs';

const kind = 'ios-simulator';
const installed = { kind, id: 'ios-runtime:27.1', osVersion: '27.1', model: 'iPhone', state: 'free', capabilities: ['webdriver'], runtimeStatus: 'installed' };
const downloadable = { ...installed, id: 'ios-runtime:27.2', osVersion: '27.2', runtimeStatus: 'downloadable', runtimeInstallGiB: 16 };
const validate = createContractValidator();
type Fixture = Awaited<ReturnType<typeof resourceFixture>>;

async function mac(f: Fixture, id: string, devices: object[], metrics: object = {}, reserve = 10) {
  await f.pool.query(`INSERT INTO hosts(id,name,slots,status,last_seen_at,devices,provider_status,provider_capabilities,metrics,ios_disk_reserve_gib)
    VALUES($1,$1,0,'online',now(),$2,$3,$4,$5,$6)`, [
    id, JSON.stringify(devices), JSON.stringify([{ kind, status: 'ready' }]),
    { [kind]: ['webdriver'] }, metrics, reserve,
  ]);
}

async function json<T>(response: Response, status: number): Promise<T> {
  const body = await response.text();
  assert.equal(response.status, status, body);
  return JSON.parse(body) as T;
}

test('iOS telemetry keeps zero free space and drops malformed fields, paths and duplicate runtimes', () => {
  const standard = 'com.apple.CoreSimulator.SimRuntime.iOS-27-2';
  const duo = standard + '-iPhone19-4';
  assert.deepEqual(cleanAgentMetrics({
    iosStorage: { runtimeFreeGiB: 0, runtimeTotalGiB: 460, sessionFreeGiB: 0, path: '/private/data' },
    iosDependencies: { xcode: '27.2', appium: '4.1.0', xcuitest: '/private/driver', macOS: '27.2\nextra' },
    iosRuntimes: [
      { id: standard, version: '27.2', available: false },
      { id: standard, version: '27.2', available: true, build: '24B101', path: '/private/runtime' },
      { id: duo, version: '27.2', available: false, build: '/private/build' },
      { id: 'com.apple.CoreSimulator.SimRuntime.tvOS-27-2', version: '27.2', available: true },
      { id: standard + '-fake', version: '27.2', available: 'true' },
      { id: standard + '-bad', version: '27.2\n', available: true },
    ],
  }), {
    iosStorage: { runtimeFreeGiB: 0, runtimeTotalGiB: 460, sessionFreeGiB: 0 },
    iosDependencies: { xcode: '27.2', appium: '4.1.0' },
    iosRuntimes: [
      { id: standard, version: '27.2', available: true, build: '24B101' },
      { id: duo, version: '27.2', available: false },
    ],
  });
  assert.deepEqual(cleanAgentMetrics({
    iosStorage: { runtimeFreeGiB: 461, runtimeTotalGiB: 460, sessionFreeGiB: '2' },
    iosRuntimes: { id: standard }, iosDependencies: [],
  }), { iosStorage: { runtimeTotalGiB: 460 } });
  assert.deepEqual(cleanAgentMetrics({ iosStorage: { runtimeFreeGiB: -1, runtimeTotalGiB: 1_000_001, sessionFreeGiB: 1.5 } }), {});
  const many = Array.from({ length: 101 }, (_, index) => ({ id: standard + '-' + index, version: '27.2', available: true }));
  assert.deepEqual(cleanAgentMetrics({ iosRuntimes: many }).iosRuntimes, many.slice(0, 100));
});

test('the HTTP catalogue blocks only the affected iOS versions and exposes no disk telemetry to members', async () => {
  const f = await resourceFixture();
  try {
    await mac(f, 'mac-low', [installed, downloadable], {
      iosStorage: { runtimeFreeGiB: 25, sessionFreeGiB: 10, runtimeTotalGiB: 460 },
      iosRuntimes: [{ id: 'com.apple.CoreSimulator.SimRuntime.iOS-27-1', version: '27.1', available: true }],
    });
    const catalogue = await json<{ resources: Array<Record<string, unknown>> }>(await f.request('GET', '/api/resources'), 200);
    assert.deepEqual(validate({ method: 'GET', url: '/api/resources', status: 200, body: catalogue }), []);
    assert.deepEqual(catalogue.resources.filter(r => r.hostId === 'mac-low')
      .map(r => [r.deviceId, r.state, r.diskSpaceBlocked, r.runtimeInstallGiB]), [
      [installed.id, 'free', undefined, undefined],
      [downloadable.id, 'unverified', true, 16],
    ]);
    assert.ok(catalogue.resources.some(r => r.kind === 'browser' && r.state === 'free'));
    assert.ok(catalogue.resources.some(r => r.kind === 'emulator' && r.state === 'free'));
    for (const [auth, admin] of [[f.admin, true], [f.cookie, false]] as const) {
      const hosts = await json<{ hosts: Array<{ id: string; metrics: Record<string, unknown>; iosDiskReserveGiB?: number }> }>(
        await f.request('GET', '/api/hosts', undefined, auth), 200);
      assert.deepEqual(validate({ method: 'GET', url: '/api/hosts', status: 200, body: hosts }), []);
      const node = hosts.hosts.find(host => host.id === 'mac-low');
      assert.ok(node);
      assert.equal(node.iosDiskReserveGiB, admin ? 10 : undefined);
      assert.equal(node.metrics.iosStorage !== undefined, admin);
      assert.equal(node.metrics.iosRuntimes !== undefined, admin);
    }
    const settings = '/api/admin/hosts/mac-low/settings';
    await json(await f.request('PATCH', settings, { iosDiskReserveGiB: 0 }), 403);
    for (const reserve of [-1, 1025, 1.5, '10', null]) {
      await json(await f.request('PATCH', settings, { iosDiskReserveGiB: reserve }, f.admin), 400);
    }
    assert.equal((await f.pool.query("SELECT ios_disk_reserve_gib FROM hosts WHERE id='mac-low'")).rows[0].ios_disk_reserve_gib, 10);
  } finally { await f.close(); }
});

test('a stale disk snapshot retries the same queue entry on another Mac', async () => {
  const f = await resourceFixture();
  try {
    await mac(f, 'mac-first', [downloadable], { iosStorage: { runtimeFreeGiB: 26, sessionFreeGiB: 10 } });
    await mac(f, 'mac-next', [downloadable], { iosStorage: { runtimeFreeGiB: 27, sessionFreeGiB: 11 } }, 11);
    const { request } = await json<{ request: { id: string } }>(await f.request('POST', '/api/resource-requests', {
      selector: { kind, osVersion: downloadable.osVersion },
    }), 201);
    const attempted: string[] = [];
    await runQueuePass({
      pool: f.pool, hub: f.hub, config: f.context.config, policy: f.context.policy,
      async createInventory(user, input) {
        attempted.push(input.hostId);
        if (input.hostId === 'mac-first') await f.pool.query("UPDATE hosts SET metrics=$1 WHERE id='mac-first'",
          [{ iosStorage: { runtimeFreeGiB: 25, sessionFreeGiB: 10 } }]);
        return createDeviceSession(f.context, user, input);
      },
    });
    assert.deepEqual(attempted, ['mac-first', 'mac-next']);
    await f.wait(async () => (await f.pool.query("SELECT id FROM sessions WHERE id=$1 AND state='running'", [request.id])).rowCount === 1);
    assert.deepEqual((await f.pool.query("SELECT id,host_id FROM sessions WHERE device_kind=$1", [kind])).rows,
      [{ id: request.id, host_id: 'mac-next' }]);
    assert.deepEqual(f.calls.filter(call => call.action === 'start').map(call => call.params), [
      { kind, deviceSerial: downloadable.id, iosDiskReserveGiB: 11 },
    ]);
  } finally { await f.close(); }
});

test('simultaneous target choices share one Mac lease on an old agent and keep its start message compatible', async () => {
  const f = await resourceFixture();
  try {
    await mac(f, 'legacy-mac', [installed, downloadable], {}, 128);
    const responses = await Promise.all([installed, downloadable].map(device => f.request('POST', '/api/sessions',
      { hostId: 'legacy-mac', deviceKind: kind, deviceId: device.id })));
    assert.deepEqual(responses.map(response => response.status).sort(), [202, 409]);
    const started = await json<{ session: { id: string } }>(responses.find(response => response.status === 202)!, 202);
    const denied = await json<{ error: { code: string } }>(responses.find(response => response.status === 409)!, 409);
    assert.equal(denied.error.code, 'device_unavailable');
    await f.wait(async () => (await f.pool.query("SELECT id FROM sessions WHERE id=$1 AND state='running'", [started.session.id])).rowCount === 1);
    const [lease] = (await f.pool.query("SELECT id,device_id FROM sessions WHERE host_id='legacy-mac'")).rows;
    assert.deepEqual(f.calls.filter(call => call.action === 'start').map(call => call.params), [{ kind, deviceSerial: lease.device_id }]);
    const catalogue = await json<{ resources: Array<{ hostId: string; state: string }> }>(await f.request('GET', '/api/resources'), 200);
    assert.deepEqual(catalogue.resources.filter(r => r.hostId === 'legacy-mac').map(r => r.state), ['busy', 'busy']);
    assert.ok((await f.request('DELETE', '/api/sessions/' + started.session.id)).ok);
    await f.wait(async () => !(await f.pool.query("SELECT id FROM sessions WHERE host_id='legacy-mac'")).rowCount);
  } finally { await f.close(); }
});
