import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type { ServerContext } from '../src/server-context.js';
import { sessionJson, ApiError } from '../src/http-common.js';
import { createDeviceSession, parseDeviceKind } from '../src/device-session.js';
import { testPool } from './support/api-fixture.js';

const U1 = '11111111-1111-4111-8111-111111111111';
const U2 = '22222222-2222-4222-8222-222222222222';

async function setup(devices: unknown[]) {
  const db = new PGlite();
  for (const file of (await readdir(new URL('../migrations/', import.meta.url))).filter(f => f.endsWith('.sql')).sort()) {
    await db.exec(await readFile(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  }
  for (const [id, name] of [[U1, 'one'], [U2, 'two']]) {
    await db.query("INSERT INTO users(id,provider,subject,username,display_name) VALUES($1,'local',$2,$2,$2)", [id, name]);
  }
  await db.query("INSERT INTO hosts(id,name,slots,status,last_seen_at,devices,provider_capabilities) VALUES('h1','H1',1,'online',now(),$1,$2)",
    [JSON.stringify(devices), JSON.stringify({ 'usb-android': ['video', 'touch', 'shell'] })]);
  await db.query("UPDATE hosts SET provider_status=$1 WHERE id='h1'", [JSON.stringify([{ kind: 'usb-android', status: 'ready' }])]);
  const commands: Array<{ hostId: string; sessionId: string; action: string; params: unknown }> = [];
  const pool = testPool(db);
  const context = {
    pool,
    config: { maxSessionsPerUser: 0 },
    hub: {
      hasAgent: () => true, refreshStream() {},
      command: async (hostId: string, sessionId: string, action: string, params: unknown) => { commands.push({ hostId, sessionId, action, params }); return {}; },
    },
  } as unknown as Pick<ServerContext, 'pool' | 'hub' | 'config'>;
  return { db, pool, context, commands };
}

test('renting a free USB phone stores device, capability snapshot and sends a lease to the agent', async () => {
  const { db, pool, context, commands } = await setup([{ kind: 'usb-android', id: 'R58M', state: 'free', capabilities: ['video', 'shell', 'audio', 'unknown'] }]);
  try {
    const id = await createDeviceSession(context, { id: U1, role: 'user' }, { hostId: 'h1', kind: 'usb-android', deviceId: 'R58M' });
    for (let attempt = 0; attempt < 100; attempt++) {
      const ready = await pool.query("SELECT 1 FROM service_logs WHERE session_id=$1 AND code='session.running'", [id]);
      if (ready.rows.length) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const row = (await pool.query('SELECT device_kind,device_id,capabilities,profile_id FROM sessions WHERE id=$1', [id])).rows[0] as Record<string, unknown>;
    assert.deepEqual(row, { device_kind: 'usb-android', device_id: 'R58M', capabilities: ['video', 'shell'], profile_id: 'device-usb-android' });
    assert.deepEqual(commands[0], { hostId: 'h1', sessionId: id, action: 'start', params: { kind: 'usb-android', deviceSerial: 'R58M' } });
    await assert.rejects(createDeviceSession(context, { id: U2, role: 'user' }, { hostId: 'h1', kind: 'usb-android', deviceId: 'R58M' }),
      (e: unknown) => e instanceof ApiError && e.status === 409);
  } finally { await pool.end(); }
});

test('quarantined, cleaning or unknown devices cannot be rented', async () => {
  const { db, pool, context } = await setup([{ kind: 'usb-android', id: 'Q', state: 'quarantined' }, { kind: 'usb-android', id: 'C', state: 'cleaning' }]);
  try {
    for (const deviceId of ['Q', 'C']) {
      await assert.rejects(createDeviceSession(context, { id: U1, role: 'user' }, { hostId: 'h1', kind: 'usb-android', deviceId }),
        (e: unknown) => e instanceof ApiError && e.status === 409);
    }
    await assert.rejects(createDeviceSession(context, { id: U1, role: 'user' }, { hostId: 'h1', kind: 'usb-android', deviceId: 'nope' }),
      (e: unknown) => e instanceof ApiError && e.status === 404);
    assert.equal((await db.query('SELECT 1 FROM sessions')).rows.length, 0);
  } finally { await pool.end(); }
});

test('start reply persists confirmed capabilities and metadata instead of the provider-wide feature set', async () => {
  const { pool, context } = await setup([{ kind: 'usb-android', id: 'phone', state: 'free', capabilities: ['video', 'shell'] }]);
  context.hub.command = async () => ({ capabilities: ['shell', 'screenshot', 'not-a-feature'], sdkLevel: 19, osVersion: '4.4',
    capabilityReasons: { video: 'android-version-unsupported' }, privateProperty: 'not-stored' });
  try {
    const id = await createDeviceSession(context, { id: U1, role: 'user' }, { hostId: 'h1', kind: 'usb-android', deviceId: 'phone' });
    let row;
    for (let attempt = 0; attempt < 100; attempt++) {
      row = (await pool.query('SELECT * FROM sessions WHERE id=$1', [id])).rows[0];
      if (row.state === 'running') break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const session = sessionJson(row);
    assert.deepEqual(session.capabilities, ['shell', 'screenshot']);
    assert.equal(session.sdkLevel, 19);
    assert.deepEqual(session.capabilityReasons, { video: 'android-version-unsupported' });
    assert.equal(JSON.stringify(row.device_metadata).includes('not-stored'), false);
  } finally { await pool.end(); }
});

test('an unavailable USB provider blocks new leases even if stale inventory still says free', async () => {
  const { pool, context, commands } = await setup([{ kind: 'usb-android', id: 'phone', state: 'free' }]);
  try {
    await pool.query("UPDATE hosts SET provider_status=$1 WHERE id='h1'", [JSON.stringify([{ kind: 'usb-android', platform: 'android', status: 'unavailable', code: 'reconcile-unavailable' }])]);
    await assert.rejects(createDeviceSession(context, { id: U1, role: 'user' }, { hostId: 'h1', kind: 'usb-android', deviceId: 'phone' }),
      (error: unknown) => error instanceof ApiError && error.status === 503 && error.code === 'provider_unavailable');
    assert.equal(commands.length, 0);
    assert.equal((await pool.query('SELECT * FROM sessions')).rowCount, 0);
  } finally { await pool.end(); }
});

test('session metadata exposes the profile device type without inferring it from the name or orientation', () => {
  const row = { id: 'session', owner_user_id: U1, host_id: 'h1', profile_id: 'custom', state: 'running', created_at: new Date().toISOString(), profile_name: 'QA', orientation: 'landscape', profile_device_type: 'tv' };
  assert.equal(sessionJson(row).deviceType, 'tv');
  assert.equal(sessionJson({ ...row, profile_device_type: 'mobile' }).deviceType, 'mobile');
  assert.equal(sessionJson({ ...row, profile_device_type: null }).deviceType, undefined);
});

test('WebDriver resources reuse rental leases, limits, uniqueness and profile restrictions', async t => {
  for (const kind of ['browser', 'ios-simulator'] as const) await t.test(kind, async () => {
    const { pool, context, commands } = await setup([
      { kind, id: 'resource', state: 'free', capabilities: ['webdriver', 'shell'] },
      { kind, id: 'second', state: 'free', capabilities: ['webdriver'] },
    ]);
    context.hub.command = async (hostId, sessionId, action, params) => {
      commands.push({ hostId, sessionId, action, params });
      return { ready: true, capabilities: ['webdriver'] };
    };
    try {
      assert.equal(parseDeviceKind(kind), kind);
      await pool.query('UPDATE hosts SET provider_status=$1,provider_capabilities=$2 WHERE id=$3', [
        JSON.stringify([{ kind, status: 'ready', platform: kind === 'browser' ? 'web' : 'ios' }]),
        JSON.stringify({ [kind]: ['webdriver'] }), 'h1',
      ]);
      // Registry maintenance must not block resources with no launch image.
      await pool.query("INSERT INTO image_cleanup_jobs(id,scope,state,payload) VALUES('33333333-3333-4333-8333-333333333333','registry','running','{}')");
      const id = await createDeviceSession(context, { id: U1, role: 'user' }, { hostId: 'h1', kind, deviceId: 'resource', leaseTtlSeconds: 300 });
      for (let attempt = 0; attempt < 100; attempt++) {
        const row = (await pool.query('SELECT * FROM sessions WHERE id=$1', [id])).rows[0];
        if (row.state === 'running') break;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      const row = (await pool.query('SELECT * FROM sessions WHERE id=$1', [id])).rows[0];
      assert.equal(row.state, 'running');
      assert.equal(row.container_id, null);
      assert.equal(row.profile_id, `device-${kind}`);
      assert.equal(row.lease_ttl_seconds, 300);
      assert.ok(row.lease_expires_at);
      assert.deepEqual(row.capabilities, ['webdriver']);
      const profile = (await pool.query('SELECT name,enabled FROM profiles WHERE id=$1', [row.profile_id])).rows[0];
      assert.equal(profile.enabled, false);
      assert.doesNotMatch(profile.name, /Android/);
      assert.deepEqual(commands[0], { hostId: 'h1', sessionId: id, action: 'start', params: { kind, deviceSerial: 'resource' } });
      await assert.rejects(createDeviceSession(context, { id: U2, role: 'user' }, { hostId: 'h1', kind, deviceId: 'resource' }),
        (error: unknown) => error instanceof ApiError && error.code === 'device_unavailable');
      context.config.maxSessionsPerUser = 1;
      await assert.rejects(createDeviceSession(context, { id: U1, role: 'user' }, { hostId: 'h1', kind, deviceId: 'second' }),
        (error: unknown) => error instanceof ApiError && error.code === 'session_limit');
      await pool.query("INSERT INTO teams(id,name) VALUES('44444444-4444-4444-8444-444444444444','Restricted')");
      await pool.query("INSERT INTO team_members(team_id,user_id) VALUES('44444444-4444-4444-8444-444444444444',$1)", [U2]);
      await pool.query("INSERT INTO profiles(id,name,android_version,image,cpu,memory_mb,disk_gb,enabled) VALUES('other','Other','device','',1,1,1,false)");
      await pool.query("INSERT INTO team_profiles(team_id,profile_id) VALUES('44444444-4444-4444-8444-444444444444','other')");
      await assert.rejects(createDeviceSession(context, { id: U2, role: 'user' }, { hostId: 'h1', kind, deviceId: 'second' }),
        (error: unknown) => error instanceof ApiError && error.code === 'profile_not_allowed');
      await assert.rejects(pool.query("INSERT INTO sessions(id,owner_user_id,host_id,profile_id,state) VALUES('55555555-5555-4555-8555-555555555555',$1,'h1',$2,'starting')", [U2, row.profile_id]), /image_maintenance/);
      await pool.query("UPDATE access_roles SET permissions=array_remove(permissions,'sessions.create') WHERE builtin='user'");
      await assert.rejects(createDeviceSession(context, { id: U2, role: 'user' }, { hostId: 'h1', kind, deviceId: 'second' }),
        (error: unknown) => error instanceof ApiError && error.status === 403);
    } finally { await pool.end(); }
  });
});

test('new providers fail closed for absent, unknown, unavailable, mismatched and noncapable advertisements', async () => {
  const { pool, context, commands } = await setup([]);
  try {
    for (const kind of ['browser', 'ios-simulator'] as const) {
      const platform = kind === 'browser' ? 'web' : 'ios';
      for (const state of ['absent', 'unknown', 'unavailable', 'wrong-platform', 'provider-capability', 'device-capability', 'device-platform']) {
        await pool.query('UPDATE hosts SET devices=$1,provider_status=$2,provider_capabilities=$3 WHERE id=$4', [
          JSON.stringify([{ kind, platform: state === 'device-platform' ? 'android' : platform, id: 'r', state: 'free', capabilities: state === 'device-capability' ? [] : ['webdriver'] }]),
          JSON.stringify(state === 'absent' ? [] : [{ kind, platform: state === 'wrong-platform' ? 'android' : platform, status: ['unknown', 'unavailable'].includes(state) ? state : 'ready' }]),
          JSON.stringify({ [kind]: state === 'provider-capability' ? [] : ['webdriver'] }), 'h1',
        ]);
        await assert.rejects(createDeviceSession(context, { id: U1, role: 'user' }, { hostId: 'h1', kind, deviceId: 'r' }),
          (error: unknown) => error instanceof ApiError && error.code === 'provider_unavailable', `${kind}: ${state}`);
      }
    }
    assert.equal(commands.length, 0);
    assert.equal((await pool.query('SELECT * FROM sessions')).rowCount, 0);
  } finally { await pool.end(); }
});

test('an incompatible WebDriver start reply cannot make a resource running', async () => {
  const { pool, context, commands } = await setup([{ kind: 'browser', id: 'r', state: 'free', capabilities: ['webdriver'] }]);
  context.hub.command = async (hostId, sessionId, action, params) => {
    commands.push({ hostId, sessionId, action, params });
    return { containerId: 'old-android-provider' };
  };
  context.hub.releaseSession = async () => {};
  try {
    await pool.query('UPDATE hosts SET provider_status=$1,provider_capabilities=$2 WHERE id=$3', [
      JSON.stringify([{ kind: 'browser', platform: 'web', status: 'ready' }]), JSON.stringify({ browser: ['webdriver'] }), 'h1',
    ]);
    const id = await createDeviceSession(context, { id: U1, role: 'user' }, { hostId: 'h1', kind: 'browser', deviceId: 'r' });
    for (let attempt = 0; attempt < 100 && !commands.some(command => command.action === 'kill'); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.ok(commands.some(command => command.action === 'kill' && command.sessionId === id));
    assert.equal((await pool.query('SELECT state FROM sessions WHERE id=$1', [id])).rows[0].state, 'stopping');
  } finally { await pool.end(); }
});
