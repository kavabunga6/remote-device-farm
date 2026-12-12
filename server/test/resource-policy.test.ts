import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { resourceFixture, memberId } from './support/resource-fixture.js';
import { createDeviceSession } from '../src/device-session.js';
import { ApiError } from '../src/http-common.js';
import { abandonResourceRequest } from '../src/resource-requests.js';
import { renewSessionLease } from '../src/session-lease.js';

import { parseResourceSelector } from '../src/resource-selector.js';
import { matchesResource } from '../src/resource-matching.js';

test('lightweight sessions require explicit iOS support and strict boolean input', () => {
  const ios = { kind: 'ios-simulator' };
  const lite = parseResourceSelector({ ...ios, iosLightweight: true });
  assert.deepEqual(parseResourceSelector(ios), parseResourceSelector({ ...ios, iosLightweight: false }));
  for (const kind of ['browser', 'emulator', 'usb-android']) {
    assert.throws(() => parseResourceSelector({ kind, iosLightweight: true }), ApiError);
  }
  for (const value of ['true', 1, null, {}]) assert.throws(() => parseResourceSelector({ ...ios, iosLightweight: value }), ApiError);
  const slot = { ...ios, id: 'id', hostId: 'mac', platform: 'ios', state: 'free' };
  assert.equal(matchesResource(lite, slot), false);
  assert.equal(matchesResource(lite, { ...slot, supportsLightweight: true }), true);
});

test('inventory selector metadata, provider readiness, freshness and free state are rechecked at allocation', async () => {
  const f = await resourceFixture();
  try {
    const user = { id: memberId, role: 'user' };
    const input = { hostId: 'contract-node', deviceId: 'chrome', kind: 'browser' as const };
    for (const selector of [{ browserVersion: '123' }, { browserVersion: '*' }, { browserProfile: 'other' },
      { browserName: 'firefox' as const }, { capabilities: ['shell' as const] }]) {
      await assert.rejects(createDeviceSession(f.context, user, { ...input, selector: { kind: 'browser', platform: 'web', ...selector } }),
        (error: unknown) => error instanceof ApiError && error.code === 'device_unavailable');
    }
    for (const state of ['quarantined', 'cleaning', 'unverified', 'busy']) {
      await f.pool.query('UPDATE hosts SET devices=$1', [JSON.stringify([{ ...f.devices[0], state }])]);
      await assert.rejects(createDeviceSession(f.context, user, input), (e: unknown) => e instanceof ApiError && e.code === 'device_unavailable');
    }
    await f.pool.query('UPDATE hosts SET devices=$1,provider_status=$2', [JSON.stringify(f.devices), JSON.stringify([{ kind: 'browser', status: 'unknown' }])]);
    await assert.rejects(createDeviceSession(f.context, user, input), (e: unknown) => e instanceof ApiError && e.code === 'provider_unavailable');
    await f.pool.query("UPDATE hosts SET last_seen_at=now()-interval '2 minutes'");
    await assert.rejects(createDeviceSession(f.context, user, input), (e: unknown) => e instanceof ApiError && e.code === 'agent_offline');
    assert.equal((await f.pool.query('SELECT id FROM sessions')).rowCount, 0);
    assert.equal(f.calls.length, 0);
  } finally { await f.close(); }
});

test('both admissions enforce team profiles; dispatcher rechecks changed team quotas without blocking other owners', async () => {
  const f = await resourceFixture();
  try {
    const team = randomUUID();
    await f.pool.query("INSERT INTO teams(id,name,max_sessions) VALUES($1,'Synthetic team',1)", [team]);
    await f.pool.query('INSERT INTO team_members(team_id,user_id) VALUES($1,$2)', [team, memberId]);
    await f.pool.query("INSERT INTO team_profiles(team_id,profile_id) VALUES($1,'device-browser')", [team]);
    const legacy = await f.request('POST', '/api/queue', { profileId: 'contract-profile' });
    assert.equal(legacy.status, 403); assert.equal((await legacy.json() as any).error.code, 'profile_not_allowed');
    const modern = await f.request('POST', '/api/resource-requests', { selector: { kind: 'usb-android' } });
    assert.equal(modern.status, 403); assert.equal((await modern.json() as any).error.code, 'profile_not_allowed');
    for (const name of ['chrome', 'firefox']) {
      const response = await f.request('POST', '/api/resource-requests', { selector: { kind: 'browser', browserName: name } });
      assert.equal(response.status, 201); await response.arrayBuffer();
    }
    const other = await f.request('POST', '/api/resource-requests', { selector: { kind: 'browser', browserName: 'firefox' } }, f.admin);
    assert.equal(other.status, 201); const id = (await other.json() as any).request.id;
    await f.dispatch();
    await f.wait(async () => !(await f.pool.query("SELECT id FROM sessions WHERE state='starting'")).rowCount);
    assert.equal((await f.pool.query('SELECT id FROM sessions WHERE owner_user_id=$1', [memberId])).rowCount, 1);
    assert.equal((await f.pool.query('SELECT id FROM sessions WHERE id=$1', [id])).rowCount, 1);
    assert.equal((await f.pool.query("SELECT id FROM queue_entries WHERE user_id=$1 AND state='waiting'", [memberId])).rowCount, 1);
  } finally { await f.close(); }
});

test('expired leases stay reserved until teardown and offline/quarantined inventory never becomes free', async () => {
  const f = await resourceFixture();
  try {
    const response = await f.request('POST', '/api/resource-requests', { selector: { kind: 'browser', browserName: 'chrome' }, leaseTtlSeconds: 30 });
    assert.equal(response.status, 201); const id = (await response.json() as any).request.id;
    await f.dispatch();
    await f.wait(async () => (await f.pool.query('SELECT state FROM sessions WHERE id=$1', [id])).rows[0]?.state === 'running');
    const expiry = (await f.pool.query('SELECT lease_expires_at::text AS expiry FROM sessions WHERE id=$1', [id])).rows[0].expiry;
    await assert.rejects(renewSessionLease(f.pool, id, randomUUID()), (e: unknown) => e instanceof ApiError && e.code === 'session_lease_expired');
    assert.equal((await f.pool.query('SELECT lease_expires_at::text AS expiry FROM sessions WHERE id=$1', [id])).rows[0].expiry, expiry,
      'an establishment renewal cannot extend a foreign owner lease');
    await f.pool.query("UPDATE sessions SET lease_expires_at=now()-interval '1 second' WHERE id=$1", [id]);
    const read = async () => { const res = await f.request('GET', '/api/resources'); assert.equal(res.status, 200); return (await res.json() as any).resources; };
    let resources = await read();
    assert.equal(resources.find((r: any) => r.deviceId === 'chrome').state, 'busy');
    assert.equal(resources.find((r: any) => r.deviceId === 'phone').state, 'quarantined');
    await f.pool.query("UPDATE hosts SET status='offline'");
    resources = await read();
    assert.ok(resources.filter((r: any) => r.kind !== 'emulator').every((r: any) => r.state === 'offline'));
    await f.dispatch();
    assert.equal((await f.pool.query('SELECT id FROM sessions WHERE id=$1', [id])).rowCount, 1);
    assert.equal(f.calls.filter(c => c.action === 'start').length, 1);
  } finally { await f.close(); }
});

test('abandoning an assigned but uncommitted claim survives recovery without allocating an orphan', async () => {
  const f = await resourceFixture();
  try {
    const response = await f.request('POST', '/api/resource-requests', { selector: { kind: 'browser' } });
    const id = (await response.json() as any).request.id;
    await f.pool.query("UPDATE queue_entries SET state='assigned',session_id=id,claimed_at=now()-interval '3 minutes' WHERE id=$1", [id]);
    await abandonResourceRequest(f.context, id, memberId);
    await f.dispatch();
    assert.equal((await f.pool.query('SELECT state FROM queue_entries WHERE id=$1', [id])).rows[0].state, 'cancelled');
    assert.equal(f.calls.length, 0);
  } finally { await f.close(); }
});
