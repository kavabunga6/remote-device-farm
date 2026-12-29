import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { registerEnvRoutes } from '../../src/routes/env-routes.js';
import { registerDeviceDebugRoutes } from '../../src/routes/device-debug-routes.js';
import express from 'express';
import { PGlite } from '@electric-sql/pglite';
import type { Pool } from 'pg';
import { AgentHub } from '../../src/agent.js';
import type { Config } from '../../src/config.js';
import type { AuthService } from '../../src/auth.js';
import { registerAdminRoutes } from '../../src/routes/admin-routes.js';
import { ApiError } from '../../src/http-common.js';
import { migrate } from '../../src/db.js';
import { createServerContext } from '../../src/server-context.js';
import { registerVirtualDeviceRoutes } from '../../src/routes/virtual-device-routes.js';
import { registerSessionRoutes } from '../../src/routes/session-routes.js';
import { registerQueueRoutes } from '../../src/routes/queue-routes.js';
import { runQueuePass } from '../../src/queue-dispatcher.js';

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
  const inflight = new Set<Promise<unknown>>();
  const execute = async (sql: string, values?: unknown[]) => {
    const result = values === undefined ? (await db.exec(sql)).at(-1) : await db.query(sql, values);
    return { ...result, rowCount: result?.rows?.length || result?.affectedRows || 0 };
  };
  const query = (sql: string, values?: unknown[]) => {
    const task = execute(sql, values);
    inflight.add(task);
    const finished = () => inflight.delete(task);
    void task.then(finished, finished);
    return task;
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
  let actor = OWNER, role = 'user';
  const auth = { authenticate: async () => ({ user: { id: actor, username: actor, role }, via: 'cookie' }) } as unknown as AuthService;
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
  registerEnvRoutes(app, context);
  registerDeviceDebugRoutes(app, context);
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
  const close = async () => {
    server.closeAllConnections(); server.close(); await hub.dispose();
    // Notifications check webhook subscriptions in the background. Closing
    // PGlite during that query can leave the WASM executor spinning.
    for (let i = 0; i < 50; i++) {
      await new Promise<void>(resolve => setImmediate(resolve));
      if (!inflight.size) break;
      await Promise.allSettled([...inflight]);
    }
    assert.equal(inflight.size, 0);
    await db.close();
  };
  return { db, request, launches, captureSizes, controls, context, dispatch, close, as: (id: string, nextRole = 'user') => { actor = id; role = nextRole; } };
}

export { fixture, OWNER, OTHER, image, digest, phone };
