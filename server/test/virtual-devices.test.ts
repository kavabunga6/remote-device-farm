import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import express from 'express';
import { PGlite } from '@electric-sql/pglite';
import type { Pool } from 'pg';
import { AgentHub } from '../src/agent.js';
import type { Config } from '../src/config.js';
import type { AuthService } from '../src/auth.js';
import { registerAdminRoutes } from '../src/routes/admin-routes.js';
import { ApiError } from '../src/http-common.js';
import { migrate } from '../src/db.js';
import { createServerContext } from '../src/server-context.js';
import { registerVirtualDeviceRoutes } from '../src/routes/virtual-device-routes.js';
import { createSession } from '../src/session-create.js';
import { registerSessionRoutes } from '../src/routes/session-routes.js';
import { registerQueueRoutes } from '../src/routes/queue-routes.js';
import { runQueuePass } from '../src/queue-dispatcher.js';

const OWNER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const digest = 'sha256:' + 'e'.repeat(64);
const image = 'farm.test/rdf-emulator@' + digest;
const phone = { name: 'QA', profileId: 'android', hostId: 'node', persistent: true };
async function fixture() {
  const db = new PGlite();
  const query = async (sql: string, values?: unknown[]) => {
    const result = values === undefined ? (await db.exec(sql)).at(-1) : await db.query(sql, values);
    return { ...result, rowCount: result?.rows?.length || result?.affectedRows || 0 };
  };
  const pool = { query, connect: async () => ({ query, release() {} }) } as unknown as Pool;
  await migrate(pool);

  for (const id of [OWNER, OTHER]) await db.query(
    "INSERT INTO users(id,provider,subject,username,display_name,role) VALUES($1::uuid,'local',$1::text,$1::text,'Tester','user')", [id]);
  await db.query("UPDATE registry_settings SET builtin_address='farm.test'");
  await db.query(`INSERT INTO profiles(id,name,android_version,image,cpu,memory_mb,disk_gb,device_type,device_model,resolution)
    VALUES('android','Android','16',$1,2,4096,8,'mobile','Phone','1080x2400')`, [image.replace('@', ':v1@')]);
  await db.query(`INSERT INTO hosts(id,name,slots,status,last_seen_at,manual_slots,slot_cpu,slot_memory_mb,metrics) VALUES
    ('node','Node',1,'online',now(),1,4,8192,'{"androidHardwareModels":true}')`);
  await db.query("INSERT INTO host_slots(host_id,slot_index) VALUES('node',0)");
  let actor = OWNER;
  const auth = { authenticate: async () => ({ user: { id: actor, username: actor, role: 'user' }, via: 'cookie' }) } as unknown as AuthService;
  const launches: Record<string, any>[] = [];
  const controls = { online: true, acknowledge: false, stops: 0 };
  const hub = new AgentHub(pool);
  hub.hasAgent = () => controls.online;
  hub.requireDiskAgent = async () => 'farm.test/rdf-emulator';
  hub.stopSession = () => { controls.stops++; };
  hub.command = async (host, id, action, params) => {
    assert.equal(host, 'node');
    if (action === 'start') { launches.push(params.profile as Record<string, any>); return new Promise(() => {}); }
    assert.equal(action, 'virtual-device-delete');
    assert.deepEqual(params.virtualDevice, { id: params.confirmId, ownerId: OWNER, imageDigest: digest });
    return { deleted: controls.acknowledge };
  };
  const config = { queueTtlMinutes: 30, maxSessionsPerUser: 0, idleTimeoutMinutes: 0, maxSessionHours: 0,
    adbPorts: { host: 'farm.test', start: 8500, count: 32 } } as Config;
  const context = createServerContext(pool, config, auth, undefined, hub);
  const app = express(); app.use(express.json());
  registerSessionRoutes(app, context);
  registerAdminRoutes(app, context);
  registerVirtualDeviceRoutes(app, context, null);
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(error instanceof ApiError ? error.status : 500).json({ error: String(error) });
  });
  const server = createServer(app); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address === 'object');
  const request = async (path = '', method = 'GET', body?: unknown, expected = 200, key?: string) => {
    const response = await fetch('http://127.0.0.1:' + address.port + '/api/' + (path.startsWith('!') ? path.slice(1) : 'virtual-devices' + path),
      { method, headers: { 'content-type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) }, body: JSON.stringify(body) });
    const data = await response.json();
    assert.equal(response.status, expected, method + ' ' + path + ' ' + JSON.stringify(data));
    return data;
  };
  const dispatch = () => runQueuePass({ pool, hub, config, policy: context.policy });
  const close = async () => { server.closeAllConnections(); server.close(); await hub.dispose(); await db.close(); };
  return { db, request, launches, controls, context, dispatch, close, as: (id: string) => { actor = id; } };
}

test('device ownership, cancellation fence, live ADB, recovery, confirmed deletion and pinned image', async () => {
  const f = await fixture();
  const { db, request, controls, launches, context } = f;
  try {
    for (const bad of [{ hostId: null }, { persistent: null }, { model: 'unknown' }, { name: ' ' }, { name: 'x'.repeat(61) }, { ownerId: OTHER }])
      await request('', 'POST', { ...phone, ...bad }, 400);
    await db.query("UPDATE profiles SET emulator_params='-wipe-data' WHERE id='android'");
    await request('', 'POST', phone, 409);
    await db.query("UPDATE profiles SET emulator_params='' WHERE id='android'");
    const device = await request('', 'POST', phone, 201, 'unique');
    const path = '/' + device.id;
    assert.equal((await request('', 'POST', phone, 200, 'unique')).id, device.id);
    await request('', 'POST', { ...phone, name: 'changed' }, 409, 'unique');
    f.as(OTHER);
    assert.deepEqual((await request()).devices, []);
    await request(path, 'GET', undefined, 404);
    for (const action of ['start', 'stop']) await request(path + '/' + action, 'POST', {}, 404);
    await request(path, 'DELETE', { confirmId: device.id });
    f.as(OWNER);
    const start = (key?: string) => request(path + '/start', 'POST', {}, 202, key);
    const stop = () => request(path + '/stop', 'POST', {}, 202);
    const pending = await start('first');
    assert.equal((await start()).requestId, pending.requestId);
    assert.equal((await start('first')).requestId, pending.requestId);
    await request(path + '/start', 'POST', {}, 409, 'another');
    await db.query("UPDATE queue_entries SET state='assigned',session_id=id,claimed_at=now() WHERE id=$1", [pending.requestId]);
    assert.equal((await stop()).state, 'off');
    await assert.rejects(createSession(context, { id: OWNER, role: 'user' }, {
      hostId: 'node', profileId: 'android', virtualDeviceId: device.id, sessionId: pending.requestId,
    }), { code: 'virtual_device_conflict' });
    assert.equal((await start('first')).state, 'off');
    await db.query('UPDATE profiles SET image=$1 WHERE id=$2', [image.replace(digest, 'sha256:' + 'a'.repeat(64)), 'android']);
    await assert.rejects(db.query("UPDATE registry_settings SET builtin_address='renamed.test'"), /persistent_profile_in_use/);
    await assert.rejects(db.query("UPDATE profiles SET disk_gb=9 WHERE id='android'"), /persistent_profile_in_use/);
    const failed = (await start()).requestId;
    await request(path + '/start', 'POST', {}, 409, 'first');
    await f.dispatch();
    await db.query("UPDATE sessions SET state='stopping',error='failure detail' WHERE id=$1", [failed]);
    await context.hub.releaseSession(failed);
    assert.equal((await request(path)).errorCode, 'start_failed');
    for (const booted of [false, true]) {
      const session = (await start()).requestId;
      await f.dispatch();
      assert.equal((await request(path)).state, 'starting');
      assert.equal(launches.at(-1)?.image, image);
      assert.deepEqual(launches.at(-1)?.virtualDevice, { id: device.id, ownerId: OWNER, imageDigest: digest, requireExisting: booted });
      await db.query("UPDATE sessions SET state='running' WHERE id=$1", [session]);
      await db.query("INSERT INTO adb_port_access(session_id,owner_user_id,public_key,fingerprint,port) VALUES($1,$2,'test',repeat('a',64),8500)", [session, OWNER]);
      assert.equal((await request(path)).adbAddress, 'farm.test:8500');
      assert.equal((await request('!sessions')).sessions[0].adbAddress, 'farm.test:8500');
      await db.query("UPDATE sessions SET lease_ttl_seconds=30,lease_expires_at=now()-interval '1 second' WHERE id=$1", [session]);
      assert.equal((await request(path)).adbAddress, undefined);
      assert.equal((await request('!sessions')).sessions[0].adbAddress, undefined);
      await db.query('UPDATE sessions SET lease_ttl_seconds=NULL,lease_expires_at=NULL WHERE id=$1', [session]);
      assert.equal((await request(path)).adbAddress, 'farm.test:8500');
      await db.query("UPDATE adb_port_access SET expires_at=now()-interval '1 minute' WHERE session_id=$1", [session]);
      assert.equal((await request(path)).adbAddress, undefined);
      await db.query('UPDATE adb_port_access SET expires_at=NULL,owner_user_id=$2 WHERE session_id=$1', [session, OTHER]);
      assert.equal((await request('!sessions')).sessions[0].adbAddress, undefined);
      await db.query('UPDATE adb_port_access SET owner_user_id=$2 WHERE session_id=$1', [session, OWNER]);
      controls.online = false;
      assert.equal((await request(path)).adbAddress, undefined);
      controls.online = true;
      assert.equal((await stop()).state, 'stopping');
      assert.equal((await stop()).adbAddress, undefined);
      assert.equal((await db.query('SELECT * FROM adb_port_access')).rows.length, 0);
      await request(path, 'DELETE', { confirmId: device.id }, 409);
      await request(path + '/start', 'POST', {}, 409);
      await context.hub.releaseSession(session);
      assert.equal((await request(path)).state, 'off');
    }
    assert.equal(controls.stops, 2);
    await request(path, 'DELETE', {}, 409);
    await request(path, 'DELETE', { confirmId: device.id }, 409);
    assert.equal((await request(path)).state, 'deleting');
    await request(path + '/start', 'POST', {}, 409);
    controls.acknowledge = true;
    await request(path, 'DELETE', { confirmId: device.id });
    await request(path, 'DELETE', { confirmId: device.id });
    assert.deepEqual((await request()).devices, []);
  } finally { await f.close(); }
});

test('generated power and recovery sequences never allocate two sessions or release a stopping slot', async () => {
  const f = await fixture();
  try {
    const d = await f.request('', 'POST', { ...phone, persistent: false }, 201);
    const path = '/' + d.id;
    let seed = 937;
    for (let i = 0; i < 96; i++) {
      const before = await f.request(path);
      seed = Math.imul(seed, 1664525) + 1013904223 >>> 0;
      const op = seed % 7;
      if (op < 2) await f.request(path + '/start', 'POST', {}, before.state === 'stopping' ? 409 : 202);
      if (op === 2) await f.request(path + '/stop', 'POST', {}, 202);
      if (op === 3) await f.dispatch();
      if (op === 4 && before.state === 'stopping') await f.context.hub.releaseSession(before.sessionId);
      if (op === 5) f.controls.online = !f.controls.online;
      if (op === 6 && before.state === 'queued') await f.db.query("UPDATE queue_entries SET expires_at=now()-interval '1 minute' WHERE id=$1", [before.requestId]);
      const after = await f.request(path);
      const allocated = (await f.db.query('SELECT id FROM sessions')).rows;
      assert.ok(allocated.length <= 1);
      assert.equal(allocated[0]?.id ?? null, after.sessionId);
      assert.equal((await f.db.query('SELECT session_id FROM host_slots')).rows[0]?.session_id, after.sessionId);
      if (before.state === 'stopping' && op !== 4) assert.equal(after.state, 'stopping');
      if (before.state === 'queued' && op < 2) assert.equal(before.requestId, after.requestId);
      assert.ok(f.launches.every(launch => !launch.virtualDevice));
    }
    assert.ok(f.launches.length > 0);
  } finally { await f.close(); }
});
