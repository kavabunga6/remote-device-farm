import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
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
const sha = (data: string) => 'sha256:' + createHash('sha256').update(data).digest('hex');
const configBlob = JSON.stringify({ config: { Labels: { 'remote-device-farm.persistence': 'avd-v1', 'remote-device-farm.snapshots': 'avd-snapshots-v1', 'remote-device-farm.contract': 'emulator-v1' } } });
const manifest = JSON.stringify({ schemaVersion: 2, layers: [], config: {
  digest: sha(configBlob), size: Buffer.byteLength(configBlob), mediaType: 'application/vnd.oci.image.config.v1+json',
} });
const digest = sha(manifest);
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
  const captureSizes: unknown[] = [];
  const controls = { deleted: [] as string[], online: true, acknowledge: false, stops: 0 };
  const hub = new AgentHub(pool);
  hub.hasAgent = () => controls.online;
  hub.requireDiskAgent = async () => 'farm.test/rdf-emulator';
  hub.stopSession = () => { controls.stops++; };
  hub.command = async (host, id, action, params) => {
    assert.equal(host, 'node');
    if (action === 'start') { captureSizes.push(params.streamMaxSize); launches.push(params.profile as Record<string, any>); return new Promise(() => {}); }
    assert.equal(action, 'virtual-device-delete');
    assert.deepEqual(params.virtualDevice, { id: params.confirmId, ownerId: OWNER, imageDigest: digest });
    controls.deleted.push(String(params.confirmId));
    return { deleted: controls.acknowledge };
  };
  const config = { queueTtlMinutes: 30, maxSessionsPerUser: 0, idleTimeoutMinutes: 0, maxSessionHours: 0,
    adbPorts: { host: 'farm.test', start: 8500, count: 32 } } as Config;
  const context = createServerContext(pool, config, auth, undefined, hub);
  const app = express(); app.use(express.json());
  app.get('/v2/rdf-emulator/manifests/:digest', (_req, res) => {
    res.set('Docker-Content-Digest', digest).type('application/vnd.oci.image.manifest.v1+json').send(manifest);
  });
  app.get('/v2/rdf-emulator/blobs/:digest', (_req, res) => { res.send(configBlob); });
  registerSessionRoutes(app, context);
  registerQueueRoutes(app, context, { startDispatcher: false });
  registerAdminRoutes(app, context);
  registerVirtualDeviceRoutes(app, context, null);
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(error instanceof ApiError ? error.status : 500).json({ error: String(error) });
  });
  const server = createServer(app); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address === 'object');
  config.internalRegistryUrl = 'http://127.0.0.1:' + address.port;
  const request = async (path = '', method = 'GET', body?: unknown, expected: number | number[] = 200, key?: string, type = 'application/json', action?: string) => {
    const response = await fetch('http://127.0.0.1:' + address.port + '/api/' + (path.startsWith('!') ? path.slice(1) : 'virtual-devices' + path),
      { method, headers: { 'content-type': type, ...(key ? { 'Idempotency-Key': key } : {}), ...(action ? { 'X-RDF-Session-Action': action } : {}) }, body: JSON.stringify(body) });
    const data = await response.json();
    if (Array.isArray(expected)) { assert.ok(expected.includes(response.status)); return response.status; }
    assert.equal(response.status, expected, method + ' ' + path + ' ' + JSON.stringify(data));
    return data;
  };
  const dispatch = () => runQueuePass({ pool, hub, config, policy: context.policy });
  const close = async () => { server.closeAllConnections(); server.close(); await hub.dispose(); await db.close(); };
  return { db, request, launches, captureSizes, controls, context, dispatch, close, as: (id: string) => { actor = id; } };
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
    const confirmation = { confirmId: device.id, expectedRequestId: (await request(path)).requestId };
    for (const stale of [undefined, null, false, 1, [], {}, '', failed, pending.requestId, device.id]) {
      await request(path, 'DELETE', { ...confirmation, expectedRequestId: stale }, 409);
      assert.equal((await request(path)).state, 'off');
      assert.deepEqual(controls.deleted, []);
    }
    await request(path, 'DELETE', confirmation, 409);
    assert.equal((await request(path)).state, 'deleting');
    await request(path + '/start', 'POST', {}, 409);
    controls.acknowledge = true;
    await request(path, 'DELETE', confirmation);
    await request(path, 'DELETE', confirmation);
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

const interactive = { profileId: phone.profileId, hostId: phone.hostId, saveOnStop: true };
const decide = (id: string, dataAction: string) => ({ dataAction, confirmId: id });

test('a diskless device can start clean without inheriting snapshot capabilities from a discarded disk', async () => {
  const f = await fixture();
  try {
    for (const quickBoot of [false, true]) for (const snapshots of [false, true]) {
      const { id } = await f.request('', 'POST', { ...phone, persistent: false }, 201);
      const path = '/' + id;
      const stored = { memoryMb: 4096, quickBoot, snapshots, snapshotGpuMode: 'nvidia' };
      await f.db.query('UPDATE virtual_devices SET launch_options=$1 WHERE id=$2', [stored, id]);
      const device = await f.request(path);
      assert.equal(device.quickBoot, undefined);
      assert.equal(device.snapshots, undefined);
      for (const boot of [{ quickBoot: true }, { snapshot: 'old' }]) {
        await f.request(path + '/start', 'POST', { ...boot, saveOnStop: true, expectedRequestId: null }, 409);
        assert.equal((await f.request(path)).requestId, null);
      }
      const run = await f.request(path + '/start', 'POST', { saveOnStop: true, expectedRequestId: null }, 202);
      assert.deepEqual((await f.db.query('SELECT launch_options FROM virtual_devices WHERE id=$1', [id])).rows[0]?.launch_options, { memoryMb: 4096 });
      await f.request(path, 'DELETE', { expectedRequestId: null }, 409);
      await f.request(path + '/stop', 'POST', { expectedRequestId: run.requestId }, 202);
      await f.request(path, 'DELETE', { expectedRequestId: null }, 409);
      await f.request(path, 'DELETE', { expectedRequestId: run.requestId });
    }
    assert.deepEqual(f.controls.deleted, []);
  } finally { await f.close(); }
});

test('manual display follows permission, host support, idempotent queue and saved session replay', async () => {
  const f = await fixture();
  const { db, request, context, launches } = f;
  const display = { width: 1920, height: 1280, dpi: 360 };
  const reordered = { dpi: 360, height: 1280, width: 1920 };
  const changed = { ...display, dpi: 361 };
  const launch = (settings: typeof display) => ({ ...interactive, launchOptions: { display: settings } });
  try {
    await request('!sessions', 'POST', launch(display), 403);
    await request('!queue', 'POST', launch(display), 403);
    await request('', 'POST', { ...phone, display }, 403);
    await db.query('UPDATE launch_settings SET allow_launch_overrides=true');
    await request('!sessions', 'POST', launch(display), 409);
    await request('!queue', 'POST', launch(display), 409);
    await request('', 'POST', { ...phone, display }, 409);
    assert.equal(launches.length, 0);
    await db.query(`UPDATE hosts SET metrics='{"androidCustomDisplay":true}' WHERE id='node'`);

    // A preferred profile may be locked by its owner. Explicit IDs still enforce that lock.
    await db.query(`INSERT INTO profiles(id,name,android_version,image,cpu,memory_mb,disk_gb,device_type,device_model,resolution,recommended,allow_launch_overrides)
      SELECT 'locked','Preferred',android_version,image,cpu,memory_mb,disk_gb,device_type,device_model,resolution,true,false
      FROM profiles WHERE id='android'`);
    await request('!sessions', 'POST', { ...launch(display), profileId: 'locked' }, 403);
    const bySelector = { ...launch(display), profileId: undefined, profile: { android: '16', form: 'phone' } };
    const queued = await request('!queue', 'POST', bySelector, 201, 'custom');
    assert.equal(queued.profileId, 'android');
    assert.deepEqual(queued.launchOptions.display, display);
    assert.equal((await request('!queue', 'POST', launch(reordered), 200, 'custom')).id, queued.id);
    await request('!queue', 'POST', launch(changed), 409, 'custom');
    await f.dispatch();
    const id = queued.id;
    const user = { id: OWNER, role: 'user' };
    assert.equal(await createSession(context, user, { ...launch(reordered), sessionId: id }), id);
    await assert.rejects(createSession(context, user, { ...launch(changed), sessionId: id }), { code: 'session_conflict' });
    assert.equal(launches.length, 1);
    const path = '!sessions/' + id;
    assert.deepEqual((await request(path)).session.launchOptions.display, display);
    await db.query("UPDATE sessions SET state='running' WHERE id=$1", [id]);
    await request(path, 'DELETE', decide(id, 'save'), 202);
    await context.hub.releaseSession(id);
    const [saved] = (await request()).devices;
    assert.deepEqual(saved.display, display);
    await request('/' + saved.id + '/start', 'POST', { saveOnStop: true }, 202);
    await f.dispatch();
    assert.equal(launches.length, 2);
    assert.equal(launches[1]?.virtualDevice.requireExisting, true);
    for (const payload of launches) {
      assert.equal(payload.customDisplay, true);
      assert.equal(payload.form, 'phone');
      assert.equal(payload.resolution, '1920x1280');
      assert.equal(payload.density, 360);
      assert.equal(payload.model, undefined);
    }
    const explicit = await request('', 'POST', { ...phone, display }, 201, 'explicit');
    assert.deepEqual(explicit.display, display);
    assert.equal((await request('', 'POST', { ...phone, display: reordered }, 200, 'explicit')).id, explicit.id);
    await request('', 'POST', { ...phone, display: changed }, 409, 'explicit');
  } finally { await f.close(); }
});

test('save from ordinary session, keep through relaunch, erase only on an explicit owner decision', async () => {
  const f = await fixture();
  const { db, request, context, controls } = f;
  try {
    await request('!sessions', 'POST', { ...interactive, saveOnStop: 'false' }, 400);
    const { session } = await request('!sessions', 'POST', { ...interactive, label: 'My QA phone' }, 202);
    const sid = session.id;
    assert.equal(session.diskMode, 'temporary');
    assert.deepEqual((await request()).devices, []);
    const stop = '!sessions/' + sid;
    assert.equal((await request()).ownerId, OWNER);
    await request(stop, 'PATCH', { label: ' Saved QA ' });
    await request(stop, 'DELETE', decide(sid, 'save'), 409);
    await db.query("UPDATE sessions SET state='running' WHERE id=$1", [sid]);
    await request(stop, 'DELETE', { expectedState: 'starting' }, 409);
    await request(stop, 'DELETE', decide(sid, 'save'), 415, undefined, 'text/plain');
    for (const action of ['save', 'discard', 'cancel-start', 'unknown']) {
      const wrong = decide(sid, action === 'discard' ? 'save' : 'discard');
      for (const body of [undefined, {}, wrong]) {
        await request(stop, 'DELETE', body, 400, undefined, 'application/json', action);
        assert.equal((await request(stop)).session.state, 'running');
        assert.equal(controls.stops, 0);
      }
    }
    const disk = f.launches.at(-1)?.virtualDevice;
    assert.ok(disk && !disk.requireExisting);
    for (const bad of [decide(OTHER, 'discard'), { dataAction: 'discard' }, decide(sid, 'oops'), { ...decide(sid, 'discard'), force: true }]) {
      await request(stop, 'DELETE', bad, 400);
    }
    f.as(OTHER);
    await request(stop, 'DELETE', decide(sid, 'discard'), 404);
    f.as(OWNER);
    assert.equal((await request(stop)).session.state, 'running');
    await request(stop, 'DELETE', decide(sid, 'save'), 202, undefined, 'application/json', 'save');
    await request(stop, 'DELETE', decide(sid, 'save'), 202);
    await request(stop, 'DELETE', decide(sid, 'discard'), 409);
    await context.hub.releaseSession(sid);
    assert.deepEqual(controls.deleted, []);
    const [saved] = (await request()).devices;
    assert.equal(saved.name, 'Saved QA');
    assert.equal(saved.state, 'off');
    assert.equal(saved.persistent, true);
    assert.equal(saved.hostId, 'node');
    const path = '/' + saved.id;
    const second = (await request(path + '/start', 'POST', { saveOnStop: true }, 202)).requestId;
    await f.dispatch();
    assert.deepEqual(f.launches.at(-1)?.virtualDevice, { ...disk, requireExisting: true });
    await db.query("UPDATE sessions SET state='running' WHERE id=$1", [second]);
    assert.equal((await request(path)).diskMode, 'saved');
    assert.equal((await request('!sessions/' + second)).session.label, 'Saved QA');
    await request(stop, 'PATCH', { label: 'Stale' }, 404);
    await request(path + '/stop', 'POST', { expectedRequestId: second }, 409);
    await request(stop, 'DELETE', decide(sid, 'discard'), 404);
    await request('!sessions/' + second, 'DELETE', decide(sid, 'discard'), 400);
    await request('!sessions/' + second, 'DELETE', decide(second, 'discard'), 202);
    await assert.rejects(context.hub.releaseSession(second), { code: 'virtual_device_conflict' });
    assert.equal((await request(path)).state, 'stopping');
    assert.equal((await db.query('SELECT session_id FROM host_slots')).rows[0]?.session_id, second);
    await request(path + '/start', 'POST', {}, 409);
    await request('!sessions/' + second, 'DELETE', decide(second, 'save'), 409);
    await db.query("UPDATE virtual_devices SET disk_usage=$1 WHERE id=$2", [{ snapshots: [{ name: 'discarded' }] }, saved.id]);
    controls.acknowledge = true;
    await context.hub.releaseSession(second);
    assert.equal((await db.query('SELECT disk_usage FROM virtual_devices WHERE id=$1', [saved.id])).rows[0]?.disk_usage, null);
    assert.deepEqual(controls.deleted, [disk.id, disk.id]);
    assert.equal((await request(path)).persistent, false);
    assert.equal((await request(path)).state, 'off');
    assert.equal((await db.query('SELECT * FROM virtual_device_boots')).rows.length, 0);
    const next = (await request(path + '/start', 'POST', { saveOnStop: true }, 202)).requestId;
    await f.dispatch();
    assert.notEqual(f.launches.at(-1)?.virtualDevice.id, disk.id);
    assert.equal(f.launches.at(-1)?.virtualDevice.requireExisting, false);
    await request(path + '/stop', 'POST', { expectedRequestId: second }, 409);
    await request(path + '/stop', 'POST', { expectedRequestId: next }, 202);
    await context.hub.releaseSession(next);
    assert.equal(controls.deleted.at(-1), f.launches.at(-1)?.virtualDevice.id);
    const failed = (await request(path + '/start', 'POST', { saveOnStop: true }, 202)).requestId;
    await f.dispatch();
    await db.query("UPDATE sessions SET state='stopping',error='failed to boot' WHERE id=$1", [failed]);
    await context.hub.releaseSession(failed);
    const afterFailure = await request(path);
    assert.equal(afterFailure.errorCode, 'start_failed');
    assert.equal(afterFailure.persistent, false);
    assert.equal(afterFailure.state, 'off');
  } finally { await f.close(); }
});

test('stale tab cannot erase a later save and unsupported stop bodies cannot default to a wipe', async () => {
  const f = await fixture();
  const { db, request, context, controls } = f;
  try {
    const { id } = await request('', 'POST', { ...phone, persistent: false }, 201);
    const path = '/' + id;
    const stale: (string | null)[] = [null];
    let seed = 937;
    for (let i = 0; i < 5; i++) {
      const body = { saveOnStop: true, expectedRequestId: stale.at(-1) };
      const key = 'guard-' + i;
      const { requestId } = await request(path + '/start', 'POST', body, 202, key);
      assert.equal((await request(path + '/start', 'POST', body, 202, key)).requestId, requestId);
      const stop = path + '/stop';
      await request(stop, 'POST', { expectedRequestId: requestId, dataAction: 'save' }, 400);
      assert.equal((await request(path)).state, 'queued');
      await f.dispatch();
      await db.query("UPDATE sessions SET state='running' WHERE id=$1", [requestId]);
      const label = 'QA-' + seed + '-'.repeat(i * 12);
      await request('!sessions/' + requestId, 'PATCH', { label });
      for (const value of ['save', 'discard', true, null, {}, []]) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        for (const body of [[value], { dataAction: value }, { ['unknown' + seed]: value }, decide(requestId, 'save')]) {
          await request(stop, 'POST', body, 400);
          assert.equal((await request(path)).state, 'running');
          assert.equal(controls.stops, i);
        }
      }
      await request(stop + '?dataAction=save', 'POST', {}, 400);
      await request(stop, 'POST', { dataAction: 'save' }, 415, undefined, 'text/plain');
      assert.equal((await request(path)).state, 'running');
      await request('!sessions/' + requestId, 'DELETE', decide(requestId, 'save'), 202);
      await context.hub.releaseSession(requestId);
      for (const expectedRequestId of stale) {
        await request(path + '/start', 'POST', { expectedRequestId }, 409);
        await request(path, 'DELETE', { confirmId: id, expectedRequestId }, 409);
        const saved = await request(path);
        assert.equal(saved.state, 'off');
        assert.equal(saved.requestId, requestId);
        assert.equal(saved.name, label.slice(0, 60));
        assert.equal(saved.persistent, true);
        assert.deepEqual(controls.deleted, []);
      }
      stale.push(requestId);
    }
    controls.acknowledge = true;
    await request(path, 'DELETE', { confirmId: id, expectedRequestId: stale.at(-1) });
    assert.equal(controls.deleted.length, 1);
  } finally { await f.close(); }
});

test('queue propagates the choice, lost sessions are reconciled, unsupported images still launch cleanly', async () => {
  const f = await fixture();
  try {
    const { db, request, context, controls } = f;
    const queued = await request('!queue', 'POST', interactive, 201, 'pending');
    await request('!queue', 'POST', { ...interactive, saveOnStop: false }, 409, 'pending');
    await f.dispatch();
    const id = queued.id;
    await db.query("UPDATE sessions SET state='running' WHERE id=$1", [id]);
    assert.equal((await request('!sessions/' + id)).session.diskMode, 'temporary');
    await context.hub.releaseSession(id, 'running', () => false);
    assert.equal((await request('!sessions/' + id)).session.state, 'running');
    await context.hub.releaseSession(id, 'running', () => true);
    assert.equal((await request('!sessions/' + id)).session.state, 'stopping');
    assert.deepEqual(controls.deleted, []);
    controls.acknowledge = true;
    await context.hub.releaseSession(id);
    assert.equal(controls.deleted.length, 1);
    assert.equal((await db.query('SELECT id FROM virtual_devices')).rows.length, 0);
    for (const [imageRef, args] of [[image, '-wipe-data'], [image.replace(digest, 'sha256:' + 'b'.repeat(64)), '']]) {
      await db.query("UPDATE profiles SET image=$1,emulator_params=$2 WHERE id='android'", [imageRef, args]);
      const { session } = await request('!sessions', 'POST', interactive, 202);
      assert.equal(session.diskMode, undefined);
      assert.equal(f.launches.at(-1)?.virtualDevice, undefined);
      await db.query("UPDATE sessions SET state='running' WHERE id=$1", [session.id]);
      await request('!sessions/' + session.id, 'DELETE', decide(session.id, 'save'), 409);
      await request('!sessions/' + session.id, 'DELETE', undefined, 202);
      await context.hub.releaseSession(session.id);
    }
    assert.equal(controls.deleted.length, 1);
  } finally { await f.close(); }
});

test('seeded save, cancel, discard, timeout and lost acknowledgement sequences preserve exactly the chosen disk', async () => {
  const f = await fixture();
  try {
    const { request, db, controls, context } = f;
    const body = { name: 'Deferred', profileId: 'android' };
    const device = await request('', 'POST', body, 201, 'create');
    const path = '/' + device.id;
    let seed = 41;
    let saved: string | null = null;
    const erased = new Set<string>();
    for (let i = 0; i < 22; i++) {
      seed = Math.imul(seed, 1664525) + 1013904223 >>> 0;
      const action = ['save', 'discard', 'timeout', 'cancel', 'race'][seed % 5]!;
      const { requestId: id } = await request(path + '/start', 'POST', { saveOnStop: true }, 202, 'run-' + i);
      await f.dispatch();
      const disk = f.launches.at(-1)?.virtualDevice;
      assert.ok(disk && !erased.has(disk.id));
      assert.equal(disk.requireExisting, Boolean(saved));
      if (saved) assert.equal(disk.id, saved);
      const stop = '!sessions/' + id;
      if (action !== 'cancel') await db.query("UPDATE sessions SET state='running' WHERE id=$1", [id]);
      assert.equal((await request(path)).diskMode, saved ? 'saved' : 'temporary');
      const count = controls.deleted.length;
      let keep = Boolean(saved);
      if (action === 'race') {
        const statuses = await Promise.all(['save', 'discard'].map(choice =>
          request(stop, 'DELETE', decide(id, choice), [202, 409])));
        assert.deepEqual([...statuses].sort(), [202, 409]);
        keep = statuses[0] === 202;
      } else if (action === 'cancel') await request(path + '/stop', 'POST', {}, 202);
      else if (action === 'timeout') await db.query("UPDATE sessions SET state='stopping' WHERE id=$1", [id]);
      else {
        keep = action === 'save';
        await request(stop, 'DELETE', decide(id, action), 202);
      }
      if (!keep && seed % 2) {
        controls.acknowledge = false;
        await assert.rejects(context.hub.releaseSession(id));
        assert.equal((await request(path)).state, 'stopping');
      }
      controls.acknowledge = true;
      await context.hub.releaseSession(id);
      if (!keep) {
        assert.equal(controls.deleted.at(-1), disk.id);
        erased.add(disk.id);
      } else assert.equal(controls.deleted.length, count);
      saved = keep ? disk.id : null;
      const stopped = await request(path);
      assert.equal(stopped.state, 'off');
      assert.equal(stopped.persistent, keep);
      assert.equal(stopped.hostId, keep ? 'node' : null);
      assert.equal((await request('', 'POST', body, 200, 'create')).id, device.id);
      assert.equal((await db.query('SELECT session_id FROM host_slots')).rows[0]?.session_id, null);
    }
  } finally { await f.close(); }
});

test('opt-in snapshots travel through the queue and keep the original GPU but never auto-restore', async () => {
  const f = await fixture();
  const { db, request, context, launches } = f;
  const opts = { quickBoot: true, snapshots: true, streamMaxSize: 1920 };
  const input = { ...interactive, launchOptions: opts, gpuMode: 'nvidia' };
  try {
    await request('!sessions', 'POST', { ...input, saveOnStop: false }, 400);
    await request('!queue', 'POST', { ...input, saveOnStop: false }, 400);
    await request('!sessions', 'POST', input, 403);
    await db.query('UPDATE launch_settings SET allow_launch_overrides=true');
    await request('!sessions', 'POST', input, 409);
    await db.query(`UPDATE hosts SET metrics='{"androidSnapshots":true,"nvidiaGpuAvailable":true,"gpuCapabilities":["cuda"]}'`);
    for (const path of ['!sessions', '!queue']) {
      await request(path, 'POST', { ...input, launchOptions: { snapshots: true, snapshot: 'old' } }, 400);
    }
    await db.query("UPDATE profiles SET image='farm.test/rdf-emulator:legacy' WHERE id='android'");
    await request('!queue', 'POST', { ...input, hostId: null }, 409);
    assert.deepEqual((await request('!queue')).entries, []);
    await db.query("UPDATE profiles SET image=$1 WHERE id='android'", [image]);
    const queue = await request('!queue', 'POST', input, 201, 'first');
    await request('!queue', 'POST', { ...input, launchOptions: { ...opts, streamMaxSize: 0 } }, 409, 'first');
    await request('!queue', 'POST', { ...input, launchOptions: { snapshots: true, streamMaxSize: 1920 } }, 409, 'first');
    await f.dispatch();
    assert.equal(launches[0]?.quickBoot, true);
    assert.equal(launches[0]?.snapshots, true);
    assert.equal(launches[0]?.virtualDevice.requireExisting, false);
    const id = queue.id;
    const snapshots = '!sessions/' + id + '/snapshots';
    await request(snapshots, 'GET', undefined, 409);
    await db.query("UPDATE sessions SET state='running' WHERE id=$1", [id]);
    const original = context.hub.command;
    const calls: unknown[] = [];
    let result: Record<string, unknown> = { snapshots: [] };
    context.hub.command = async (host, lease, action, params) => {
      assert.equal(host, 'node');
      assert.equal(lease, id);
      assert.equal(action, 'android-snapshots');
      calls.push(params);
      return result;
    };
    f.as(OTHER);
    await request(snapshots, 'GET', undefined, 404);
    await request(snapshots, 'POST', { action: 'delete', name: 'good' }, 404);
    f.as(OWNER);
    for (const body of [[], {}, { action: 'save', name: '../x' }, { action: 'load', name: 'good' },
      { action: 'delete', name: 'good', force: true }]) await request(snapshots, 'POST', body, 400);
    assert.equal(calls.length, 0);
    assert.deepEqual(await request(snapshots), { snapshots: [] });
    result = { ok: true };
    await request(snapshots, 'POST', { action: 'save', name: 'ready' });
    result = { snapshots: ['ready'] };
    assert.deepEqual(await request(snapshots), result);
    result = { snapshots: ['../bad'] };
    await request(snapshots, 'GET', undefined, 502);
    result = { ok: false };
    await request(snapshots, 'POST', { action: 'delete', name: 'ready' }, 502);
    assert.equal(calls.length, 5);
    context.hub.command = original;
    await request('!sessions/' + id, 'DELETE', decide(id, 'save'), 202);
    await context.hub.releaseSession(id);
    const [saved] = (await request()).devices;
    assert.equal(saved.snapshots, true);
    assert.equal(saved.quickBoot, true);
    const path = '/' + saved.id + '/start';
    for (const body of [{ quickBoot: 'yes' }, { quickBoot: true, snapshot: 'ready' }, { snapshot: null },
      { snapshot: 'x/y' }, { snapshots: true }]) await request(path, 'POST', body, 400);
    let last = id;
    for (const [i, boot] of [{ quickBoot: true }, {}, { snapshot: 'ready' }, {}].entries()) {
      const body = { ...boot, expectedRequestId: last };
      const key = 'cycle-' + i;
      const next = await request(path, 'POST', body, 202, key);
      assert.equal((await request(path, 'POST', body, 202, key)).requestId, next.requestId);
      await request(path, 'POST', { quickBoot: !boot.quickBoot }, 409, key);
      await f.dispatch();
      const p = launches.at(-1)!;
      assert.equal(launches.length, i + 2);
      assert.equal(p.gpuMode, 'nvidia');
      assert.equal(f.captureSizes[i + 1], 1920);
      assert.ok(!('streamMaxSize' in p) && !('streamMaxSize' in p.virtualDevice));
      assert.equal(p.quickBoot, boot.quickBoot);
      assert.equal(p.snapshot, boot.snapshot);
      assert.equal(p.snapshots, true);
      assert.equal(p.virtualDevice.id, launches[0].virtualDevice.id);
      assert.equal(p.virtualDevice.requireExisting, true);
      last = next.requestId;
      await db.query("UPDATE sessions SET state='running' WHERE id=$1", [last]);
      await request('!sessions/' + last, 'DELETE', decide(last, 'save'), 202);
      await context.hub.releaseSession(last);
    }
  } finally { await f.close(); }
});

test('disk metering is lazy, single-flight and a late result cannot cross a restart', async () => {
  const f = await fixture();
  const { request, db, context } = f;
  try {
    const device = await request('', 'POST', phone, 201);
    const path = '/' + device.id;
    const run = async () => {
      const session = (await request(path + '/start', 'POST', {}, 202)).requestId;
      await f.dispatch();
      await db.query("UPDATE sessions SET state='running' WHERE id=$1", [session]);
      await request('!sessions/' + session, 'DELETE', decide(session, 'save'), 202);
      await context.hub.releaseSession(session);
    };
    await run();
    assert.equal((await request(path)).storage, undefined);
    await db.query(`UPDATE hosts SET metrics='{"androidDiskUsage":true,"androidHardwareModels":true}' WHERE id='node'`);
    const data = { usedBytes: 7168, snapshotBytes: 2048, quickBootBytes: 512, snapshots: [{ name: 'one', usedBytes: 1536 }] };
    let reads = 0;
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const baseCommand = context.hub.command;
    context.hub.command = async (host, id, action, params) => {
      if (action !== 'virtual-device-usage') return baseCommand(host, id, action, params);
      assert.equal(host, 'node');
      assert.deepEqual(params.virtualDevice, { id: device.id, ownerId: OWNER, imageDigest: digest });
      if (++reads === 1) await gate;
      return { storage: data };
    };
    for (let i = 0; i < 3; i++) assert.equal((await request(path)).storage, undefined);
    assert.equal(reads, 1);
    await run();
    resume();
    // Allow the database write for the first lease to finish before checking.
    await new Promise(resolve => setImmediate(resolve));
    const result = await db.query('SELECT disk_usage FROM virtual_devices WHERE id=$1', [device.id]);
    assert.equal(result.rows[0]?.disk_usage, null);
    let response = await request(path);
    for (let i = 0; !response.storage && i < 4; i++) response = await request(path);
    assert.equal(response.storage.usedBytes, data.usedBytes);
    assert.ok(Date.parse(response.storage.measuredAt));
    await request(path);
    assert.equal(reads, 2);
    f.as(OTHER);
    assert.deepEqual((await request()).devices, []);
  } finally { await f.close(); }
});
