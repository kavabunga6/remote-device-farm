import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import express from 'express';
import { PGlite } from '@electric-sql/pglite';
import type { Pool } from 'pg';
import type { AuthService } from '../src/auth.js';
import type { AgentHub } from '../src/agent.js';
import type { Config } from '../src/config.js';
import { migrate } from '../src/db.js';
import { ApiError } from '../src/http-common.js';
import { createServerContext } from '../src/server-context.js';
import type { RegistryMaintenance } from '../src/image-maintenance-client.js';
import { ImageBuildWorker, type AgentJob } from '../src/image-build-worker.js';
import { builderHost, registerImageRoutes } from '../src/routes/image-routes.js';
import { registerProfileRoutes } from '../src/routes/profile-routes.js';
import { authorizeRegistryRequest, issueRegistryToken, registryAuthFor } from '../src/registry.js';
import { getSecretBox } from '../src/secrets.js';
// @ts-expect-error plain ES module without type declarations
import { buildManifest, parseSdkList, selectEntries, imageTag } from '../../agent/src/emulator-catalog.mjs';
import { readFileSync } from 'node:fs';

const ADMIN = '33333333-3333-4333-8333-333333333333';
const USER = '11111111-1111-4111-8111-111111111111';
const DIGEST_A = 'sha256:' + 'a'.repeat(64);
const DIGEST_B = 'sha256:' + 'b'.repeat(64);
const catalog = parseSdkList(readFileSync(new URL('../../agent/src/fixtures/sdkmanager-list.txt', import.meta.url), 'utf8'));
const PLAY = 'system-images;android-34;google_apis_playstore;x86_64';

async function fixture(registry?: Pick<RegistryMaintenance, 'inventory'>) {
  const db = new PGlite();
  const query = async (sql: string, values?: unknown[]) => {
    const result = values === undefined ? (await db.exec(sql)).at(-1) : await db.query(sql, values);
    return { ...result, rowCount: result?.rows?.length || result?.affectedRows || 0 };
  };
  const pool = { query, connect: async () => ({ query, release() {} }) } as unknown as Pool;
  await migrate(pool);
  for (const [id, role] of [[USER, 'user'], [ADMIN, 'admin']]) {
    await db.query("INSERT INTO users(id,provider,subject,username,display_name,role) VALUES($1::uuid,'local',$1::text,$1::text,$1::text,$2)", [id, role]);
  }
  await db.query("INSERT INTO hosts(id,name,slots) VALUES('builder','Builder',2),('other','Other',2)");
  const commands: Array<{ hostId: string; action: string; params: Record<string, unknown> }> = [];
  let jobs: Array<Record<string, unknown>> = [];
  let failJobs = false;
  let cancelError: string | null = null;
  const connected = new Set(['builder']);
  const hub = { hasAgent: (id: string) => connected.has(id), command: async (hostId: string, _session: string, action: string, params: Record<string, unknown>) => {
    commands.push({ hostId, action, params });
    if (action === 'emulator-jobs') {
      if (failJobs) throw new Error('agent disconnected');
      return { jobs: params.jobId ? jobs.filter(job => job.id === params.jobId) : jobs };
    }
    if (action === 'emulator-catalog') return { abi: 'x86_64', refreshedAt: new Date().toISOString(), images: selectEntries(catalog, { abi: 'x86_64' }).map((entry: Record<string, unknown>) => ({ package: entry.package, tag: imageTag(entry), device: entry.device, flavor: entry.flavor })), jobs };
    if (action === 'emulator-cancel') {
      if (cancelError) throw new Error(cancelError);
      const job = jobs.find(item => item.id === params.jobId);
      if (!job) throw new Error('Emulator build job not found');
      if (job.state === 'queued') job.state = 'cancelled';
      else if (['building', 'validating', 'pushing'].includes(String(job.state))) job.state = 'cancelling';
      return { jobs: [job] };
    }
    if (action === 'emulator-build') {
      const target = params.target as { repository: string };
      jobs = (params.packages as string[]).map((name, index) => {
        const entry = catalog.find((item: { package: string }) => item.package === name);
        return { id: 'job-' + index, package: name, image: `${target.repository}:${imageTag(entry)}`, state: 'queued', profiles: buildManifest([entry], { registry: target.repository }).profiles };
      });
      return { jobs };
    }
    throw new Error('unexpected ' + action);
  } } as unknown as AgentHub;
  let actor: string | null = ADMIN;
  const auth = { authenticate: async () => actor === null ? null : ({ user: { id: actor, role: actor === ADMIN ? 'admin' : 'user' }, via: 'cookie' }) } as unknown as AuthService;
  const worker = new ImageBuildWorker(pool, hub, undefined, 10, registry);
  const context = createServerContext(pool, {} as Config, auth, undefined, hub);
  const app = express(); app.use(express.json());
  registerImageRoutes(app, context, worker);
  registerProfileRoutes(app, context);
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(error instanceof ApiError ? error.status : 500).json({ error: { code: error instanceof ApiError ? error.code : 'internal_error', message: String((error as Error).message) } });
  });
  const server = createServer(app); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const request = (path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${address.port}/api${path}`, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const close = async () => { await worker.stop(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await db.close(); };
  return { db, pool, request, close, commands, worker, hub, connected, failJobs: (value: boolean) => { failJobs = value; }, setJobs: (value: typeof jobs) => { jobs = value; }, getJobs: () => jobs, cancelError: (value: string | null) => { cancelError = value; }, as: (id: string | null) => { actor = id; } };
}

const basic = (password: string, user = 'rdf') => 'Basic ' + Buffer.from(`${user}:${password}`).toString('base64');

test('registry tokens: pull reads, push writes, everything else is refused', async () => {
  const f = await fixture();
  try {
    const pull = await issueRegistryToken(f.pool, 'pull', 'other');
    const push = await issueRegistryToken(f.pool, 'push', 'builder');
    assert.equal(await authorizeRegistryRequest(f.pool, basic(pull), 'GET'), 200);
    assert.equal(await authorizeRegistryRequest(f.pool, basic(pull), 'HEAD'), 200);
    assert.equal(await authorizeRegistryRequest(f.pool, basic(pull), 'PUT'), 403);
    assert.equal(await authorizeRegistryRequest(f.pool, basic(push), 'PATCH'), 200);
    assert.equal(await authorizeRegistryRequest(f.pool, basic('wrong'), 'GET'), 401);
    assert.equal(await authorizeRegistryRequest(f.pool, basic(pull, 'admin'), 'GET'), 401);
    assert.equal(await authorizeRegistryRequest(f.pool, undefined, 'GET'), 401);
    await f.db.query("UPDATE registry_tokens SET expires_at=now() - interval '1 second'");
    assert.equal(await authorizeRegistryRequest(f.pool, basic(pull), 'GET'), 401);
    const response = await f.request('/registry/auth', 'GET', undefined, { Authorization: basic('nope') });
    assert.equal(response.status, 401);
    assert.match(response.headers.get('www-authenticate') ?? '', /Basic/);
  } finally { await f.close(); }
});

test('registry settings: built-in by default, company registry password is write-only and encrypted', async () => {
  const f = await fixture();
  try {
    let body = await (await f.request('/admin/registry')).json() as { registry: Record<string, unknown> };
    assert.equal(body.registry.mode, 'builtin');
    assert.equal((await f.request('/admin/registry', 'PUT', { builtinAddress: 'not a host!' })).status, 400);
    body = await (await f.request('/admin/registry', 'PUT', { builtinAddress: 'https://farm.example.com/' })).json() as typeof body;
    assert.equal(body.registry.builtinAddress, 'farm.example.com');
    assert.equal((await f.request('/admin/registry', 'PUT', { mode: 'external' })).status, 400, 'external needs an address');
    assert.equal((await (await f.request('/admin/registry')).json() as { registry: { mode: string } }).registry.mode, 'builtin', 'rejected settings must not change the active registry');
    body = await (await f.request('/admin/registry', 'PUT', { mode: 'external', externalAddress: 'registry.corp:5000/mobile', externalUsername: 'ci', externalPassword: 's3cret' })).json() as typeof body;
    assert.equal(body.registry.externalPasswordSet, true);
    assert.ok(!JSON.stringify(body).includes('s3cret'));
    const stored = (await f.db.query<{ external_password: string }>('SELECT external_password FROM registry_settings')).rows[0]!.external_password;
    assert.match(stored, /^enc:v1:/);
    const box = await getSecretBox(f.pool);
    assert.deepEqual(await registryAuthFor(f.pool, box, 'registry.corp:5000/mobile/rdf-emulator:34@' + DIGEST_A, 'pull', 'other'),
      { username: 'ci', password: 's3cret', serveraddress: 'registry.corp:5000' });
    assert.equal(await registryAuthFor(f.pool, box, 'docker.io/library/nginx:1', 'pull', 'other'), null);
    const farm = await registryAuthFor(f.pool, box, 'farm.example.com/rdf-emulator:34@' + DIGEST_A, 'pull', 'other');
    assert.equal(farm?.serveraddress, 'farm.example.com');
    assert.equal(await authorizeRegistryRequest(f.pool, basic(farm!.password), 'GET'), 200);
    f.as(USER);
    assert.equal((await f.request('/admin/registry')).status, 403);
  } finally { await f.close(); }
});

test('builds go to the builder node and finished pushes create enabled profiles pinned by digest', async () => {
  const f = await fixture();
  try {
    assert.equal((await f.request('/admin/emulator-images/builds', 'POST', { packages: [PLAY] })).status, 409, 'no builder yet');
    let list = await (await f.request('/admin/emulator-images')).json() as { builder: unknown; images: unknown[] };
    assert.equal(list.builder, null);
    await f.request('/admin/hosts/builder/image-builder', 'PUT', { enabled: true });
    assert.equal((await f.request('/admin/emulator-images/builds', 'POST', { packages: [PLAY] })).status, 409, 'registry address missing');
    await f.request('/admin/registry', 'PUT', { builtinAddress: 'farm.example.com' });
    const accepted = await f.request('/admin/emulator-images/builds', 'POST', { packages: [PLAY] });
    assert.equal(accepted.status, 202);
    const build = f.commands.find(command => command.action === 'emulator-build')!;
    assert.equal(build.hostId, 'builder');
    const target = build.params.target as { repository: string; auth: { username: string; password: string } };
    assert.equal(target.repository, 'farm.example.com/rdf-emulator');
    assert.equal(await authorizeRegistryRequest(f.pool, basic(target.auth.password), 'PUT'), 200, 'the builder gets a push token');

    f.setJobs(f.getJobs().map(job => ({ ...job, state: 'done', digest: DIGEST_A, sizeMb: 3100 })));
    list = await (await f.request('/admin/emulator-images')).json() as typeof list;
    const image = (list.images as Array<Record<string, unknown>>).find(item => item.package === PLAY)!;
    assert.equal(image.built, true);
    assert.equal(image.digest, DIGEST_A);
    const profiles = (await f.db.query<{ id: string; image: string; enabled: boolean; resolution: string }>("SELECT id,image,enabled,resolution FROM profiles WHERE id LIKE 'emu-%' ORDER BY id")).rows;
    assert.equal(profiles.length, 2, 'phone and tablet');
    assert.ok(profiles.every(profile => profile.enabled && profile.image === 'farm.example.com/rdf-emulator:34-google_apis_playstore-x86_64@' + DIGEST_A));
    assert.ok(profiles.some(profile => profile.resolution === '2560x1600'));

    await f.request('/admin/emulator-images');
    assert.equal((await f.db.query("SELECT id FROM profiles WHERE id LIKE 'emu-%'")).rows.length, 2, 'polling again is idempotent');

    // A rebuild with a new digest does not move profiles until the administrator applies it.
    f.setJobs(f.getJobs().map(job => ({ ...job, id: 'job-rebuild', digest: DIGEST_B })));
    list = await (await f.request('/admin/emulator-images')).json() as typeof list;
    const rebuilt = (list.images as Array<Record<string, unknown>>).find(item => item.package === PLAY)!;
    assert.equal(rebuilt.digest, DIGEST_B);
    assert.equal(rebuilt.updateAvailable, true);
    assert.ok((await f.db.query<{ image: string }>("SELECT image FROM profiles WHERE id LIKE 'emu-%'")).rows.every(row => row.image.endsWith(DIGEST_A)));
    const applied = await (await f.request('/admin/emulator-images/apply', 'POST', { package: PLAY })).json() as { updated: string[] };
    assert.equal(applied.updated.length, 2);
    assert.ok((await f.db.query<{ image: string }>("SELECT image FROM profiles WHERE id LIKE 'emu-%'")).rows.every(row => row.image.endsWith(DIGEST_B)));
  } finally { await f.close(); }
});

test('only one node is the image builder, and only administrators manage builds', async () => {
  const f = await fixture();
  try {
    await f.request('/admin/hosts/builder/image-builder', 'PUT', { enabled: true });
    await f.request('/admin/hosts/other/image-builder', 'PUT', { enabled: true });
    assert.deepEqual((await f.db.query<{ id: string }>('SELECT id FROM hosts WHERE image_builder')).rows.map(row => row.id), ['other']);
    await f.db.query(`UPDATE hosts SET metrics='{"androidImages":false}' WHERE id='builder'`);
    assert.equal((await f.request('/admin/hosts/builder/image-builder', 'PUT', { enabled: true })).status, 409);
    assert.deepEqual((await f.db.query('SELECT id FROM hosts WHERE image_builder')).rows, [{ id: 'other' }]);
    assert.equal((await f.request('/admin/hosts/builder/image-builder', 'PUT', { enabled: false })).status, 200);
    assert.equal((await f.request('/admin/emulator-images/builds', 'POST', { packages: [] })).status, 400);
    f.as(USER);
    assert.equal((await f.request('/admin/emulator-images/builds', 'POST', { packages: [PLAY] })).status, 403);
    assert.equal((await f.request('/admin/hosts/other/image-builder', 'PUT', { enabled: false })).status, 403);
  } finally { await f.close(); }
});


function completedJob(id = 'background-job', digest = DIGEST_A, finishedAt = '2026-10-07T08:00:00Z'): AgentJob {
  const entry = catalog.find((item: { package: string }) => item.package === PLAY);
  const repository = 'farm.example.com/rdf-emulator';
  return { id, state: 'done', package: PLAY, image: repository + ':' + imageTag(entry), digest, finishedAt,
    profiles: buildManifest([entry], { registry: repository }).profiles };
}

test('catalog restores a verified same-digest push atomically and retries transient failures', async () => {
  const repository = 'farm.example.com/rdf-emulator';
  const build = { ...completedJob('restored'), createdAt: '2026-10-07T07:50:00Z',
    validation: { version: 1, checks: { off: { bootCompleted: true, adbSecure: true, unauthorizedAdb: true,
      rendererVerified: true, deviceVerified: true, resourcesVerified: true } } } };
  const manifest = { digest: DIGEST_A, tags: [build.image.slice(repository.length + 1)], package: PLAY,
    createdAt: '2024-01-01T00:00:00Z', children: [], sizeBytes: 123 };
  let reads = 0, unavailable = false, maintenance = false, stored = manifest;
  const f = await fixture({ inventory: async () => {
    reads++;
    if (unavailable) throw new Error('registry offline');
    return { repositories: ['rdf-emulator'], items: [stored], maintenance };
  } });
  try {
    await f.db.query("UPDATE registry_settings SET builtin_address='farm.example.com'");
    await f.db.query("UPDATE hosts SET image_builder=true WHERE id='builder'");
    const cleanup = '235888b3-405c-4a2d-b905-5488f3766ad2';
    await f.db.query(`INSERT INTO image_cleanup_jobs(id,scope,state,payload,updated_at)
      VALUES($1,'registry','done','{}','2026-10-07T07:45:00Z')`, [cleanup]);
    await f.db.query(`INSERT INTO image_removals(repository,digest,job_id,removed_at)
      VALUES($1,$2,$3,'2026-10-07T07:40:00Z'),($1,$4,$3,'2026-10-07T07:40:00Z')`, [repository, DIGEST_A, cleanup, DIGEST_B]);
    const catalogImage = async () => {
      const response = await f.request('/admin/emulator-images');
      assert.equal(response.status, 200);
      const data = await response.json() as { images: Array<{ package: string; built: boolean; digest: string | null;
        validated: boolean; profiles: Array<{ id: string; enabled: boolean; current: boolean }> }> };
      return data.images.find(item => item.package === PLAY)!;
    };
    const blocked = async () => {
      assert.equal((await f.db.query('SELECT * FROM image_removals')).rows.length, 2);
      assert.equal((await f.db.query('SELECT * FROM emulator_images')).rows.length, 0);
      assert.equal((await f.db.query("SELECT id FROM profiles WHERE id LIKE 'emu-%'")).rows.length, 0);
    };
    const invalid = [{ createdAt: '2026-10-07T07:42:00Z' }, { createdAt: undefined }, { createdAt: 'invalid' },
      { finishedAt: '2026-10-07T07:49:59Z' }, { finishedAt: undefined }, { validation: null }, { state: 'cancelled' as const }];
    for (const [index, fields] of invalid.entries()) {
      await f.worker.recordJobs([{ ...build, ...fields, id: 'invalid-' + index }], 'builder');
      await blocked();
    }
    assert.equal(reads, 0);
    for (const [index, fields] of [{ tags: ['old'] }, { package: 'different' }, { digest: DIGEST_B }].entries()) {
      stored = { ...manifest, ...fields };
      f.setJobs([{ ...build, id: 'mismatch-' + index }]);
      assert.equal((await catalogImage()).built, false);
      await blocked();
    }
    stored = manifest;
    f.setJobs([build]);
    for (const failure of ['offline', 'maintenance', 'bad manifest']) {
      unavailable = failure === 'offline';
      maintenance = failure === 'maintenance';
      if (failure === 'bad manifest') f.setJobs([{ ...build, profiles: [{ id: 'invalid' }] }]);
      await f.worker.poll();
      await blocked();
      assert.equal((await f.db.query('SELECT * FROM emulator_image_job_receipts WHERE job_id=$1', [build.id])).rows.length, 0);
      assert.ok(!f.commands.some(command => (command.params.acknowledged as string[] | undefined)?.includes(build.id)));
    }
    f.setJobs([build]);
    const image = await catalogImage();
    assert.equal(image.built, true);
    assert.equal(image.validated, true);
    assert.equal(image.digest, DIGEST_A);
    assert.equal(image.profiles.length, 2);
    assert.ok(image.profiles.every(profile => profile.enabled && profile.current));
    assert.deepEqual((await f.db.query('SELECT digest FROM image_removals')).rows, [{ digest: DIGEST_B }]);
    const afterImport = reads;
    await f.worker.poll();
    assert.ok(f.commands.some(command => (command.params.acknowledged as string[] | undefined)?.includes(build.id)));
    assert.deepEqual(await catalogImage(), image);
    assert.equal(reads, afterImport, 'replaying an acknowledged job does not read the registry');
  } finally { await f.close(); }
});

test('a verified catalog rebuild exposes both replacements for launch and respects subsequent manual disablement', async () => {
  const f = await fixture();
  try {
    await f.db.query("UPDATE registry_settings SET builtin_address='farm.example.com'");
    await f.db.query("UPDATE hosts SET image_builder=true WHERE id='builder'");
    const validation = { version: 1, checks: { off: { bootCompleted: true, adbSecure: true, unauthorizedAdb: true,
      rendererVerified: true, deviceVerified: true, resourcesVerified: true } } };
    const initial = { ...completedJob('initial'), validation };
    const ids = initial.profiles!.map(profile => String(profile.id));
    const launchable = async () => {
      f.as(USER);
      try {
        const response = await f.request('/profiles');
        assert.equal(response.status, 200);
        const { profiles } = await response.json() as { profiles: Array<{ id: string }> };
        return profiles.map(profile => profile.id).filter(id => id.startsWith('emu-')).sort();
      } finally { f.as(ADMIN); }
    };
    await f.worker.recordJobs([initial], 'builder');
    assert.deepEqual(await launchable(), [...ids].sort());
    for (const id of ids) assert.equal((await f.request('/admin/profiles/' + id + '/permanent', 'DELETE')).status, 200);
    assert.deepEqual(await launchable(), []);

    const start = Math.max(Date.now(), Date.parse(initial.finishedAt!)) + 1000;
    const rebuild = { ...completedJob('rebuild', DIGEST_B, new Date(start + 1000).toISOString()),
      createdAt: new Date(start).toISOString(), validation };
    const malformed = rebuild.profiles!.map((profile, index) => index ? { ...profile, emulator: { params: [42] } } : profile);
    await assert.rejects(f.worker.recordJobs([{ ...rebuild, profiles: malformed }], 'builder'), /invalid profile/);
    assert.deepEqual(await launchable(), [], 'invalid tablet must roll back the phone as well');
    f.setJobs([rebuild]);
    const catalog = await f.request('/admin/emulator-images');
    assert.equal(catalog.status, 200);
    const replacements = ids.map(id => id + '-r2');
    assert.deepEqual(await launchable(), [...replacements].sort());
    assert.equal((await f.request('/admin/profiles/' + replacements[0], 'DELETE')).status, 200);
    await f.worker.recordJobs([{ ...rebuild, id: 'later' }, rebuild], 'builder');
    assert.deepEqual(await launchable(), [replacements[1]], 'replay and a new build must preserve an explicit disable');
  } finally { await f.close(); }
});

test('generated delete, replay and rebuild sequences preserve profile identities and enable only new replacements', async () => {
  const f = await fixture();
  try {
    await f.db.query("UPDATE registry_settings SET builtin_address='farm.example.com'");
    const validation = { version: 1, checks: { off: { bootCompleted: true, adbSecure: true, unauthorizedAdb: true,
      rendererVerified: true, deviceVerified: true, resourcesVerified: true } } };
    const time = (tick: number) => new Date(Date.UTC(2025, 0, 1) + tick * 1000).toISOString();
    const job = (tick: number, created = tick - 1): AgentJob => ({
      ...completedJob('job-' + tick, tick % 4 ? DIGEST_A : DIGEST_B, time(tick)), createdAt: time(created), validation,
    });
    const accept = (item: AgentJob) => f.worker.recordJobs([item], 'builder');
    const first = job(2);
    const [phone, tablet] = first.profiles!.map(item => String(item.id)) as [string, string];
    assert.deepEqual(await accept(first), { 'job-2': [phone, tablet] });
    const remove = (id: string, tick: number) => f.db.query(
      'UPDATE profiles SET removed_at=$2, enabled=false, recommended=false WHERE id=$1', [id, time(tick)]);
    await f.db.query("UPDATE profiles SET name='Custom', enabled=false WHERE id=$1", [phone]);
    await remove(phone, 3);
    // The tablet is still live. The first replacement id is already occupied
    // by an unrelated profile, and a manual phone on the previous digest counts.
    await f.db.query(`INSERT INTO profiles(id,name,image,android_version,cpu,memory_mb,disk_gb,device_model,enabled)
      VALUES($1,'Unrelated','other/phone:1','14',2,4096,8,'Phone',false),
            ('manual-phone','Handmade',$2,'14',2,4096,8,'Phone',false)`,
      [phone + '-r2', first.image + '@' + first.digest]);
    assert.deepEqual(await accept(job(8)), { 'job-8': [] });
    await remove('manual-phone', 9);
    assert.deepEqual(await accept(first), {});
    assert.deepEqual(await accept(job(10, 9)), { 'job-10': [] }, 'same-time removal wins');
    assert.deepEqual(await accept(job(11, 6)), { 'job-11': [] }, 'an in-flight build cannot undo a removal');
    assert.deepEqual(await accept({ ...job(12), createdAt: undefined }), { 'job-12': [] });
    await assert.rejects(accept({ ...job(13), validation: undefined }), /runtime validation/);
    const legacy = job(14);
    delete legacy.validation;
    assert.deepEqual(await accept(legacy), { 'job-14': [] });
    assert.deepEqual(await accept(job(16)), { 'job-16': [phone + '-r3'] });
    await f.db.query("UPDATE profiles SET device_model='Tablet', resolution='2560x1600' WHERE id=$1", [phone + '-r3']);
    assert.deepEqual(await accept(job(17)), { 'job-17': [] });
    await f.db.query("UPDATE profiles SET device_model='Phone', resolution='1080x1920' WHERE id=$1", [phone + '-r3']);
    const history = [first, job(16)];
    let seed = 0x4ab7;
    const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
    const current: Array<string | null> = [phone + '-r3', tablet];
    const generation = [3, 1];
    const ids = [phone, tablet];
    type Row = { id: string; name: string; image: string; enabled: boolean; removed: boolean };
    const rows = async () => (await f.db.query<Row>(
      'SELECT id,name,image,enabled,removed_at IS NOT NULL AS removed FROM profiles WHERE split_part(image,\'@\',1)=$1 ORDER BY id',
      [first.image])).rows;
    // Exercise both forms through three complete generations, then interleave
    // removals, repeated polls of arbitrary jobs and fresh builds.
    const actions = [0, 1, 3, 0, 1, 3, 0, 1, 3, ...Array.from({ length: 32 }, () => random() % 5)];
    for (const [step, action] of actions.entries()) {
      const tick = 20 + step * 3;
      const before = await rows();
      const added: string[] = [];
      let deleted: string | null = null;
      if (action < 2 && current[action]) {
        deleted = current[action]!;
        await remove(deleted, tick);
        current[action] = null;
      } else if (action === 2) {
        assert.deepEqual(await accept(history[random() % history.length]!), {});
      } else {
        const next = job(tick);
        history.push(next);
        for (const index of [0, 1]) if (!current[index]) {
          generation[index] = generation[index]! + 1;
          const id = ids[index] + '-r' + generation[index];
          current[index] = id;
          added.push(id);
        }
        assert.deepEqual(await accept(next), { [next.id]: added });
      }
      const after = await rows();
      assert.deepEqual(after.filter(row => !added.includes(row.id)), before.map(row =>
        row.id === deleted ? { ...row, enabled: false, removed: true } : row));
      assert.deepEqual(after.filter(row => !row.removed).map(row => row.id).sort(), current.filter(Boolean).sort());
      for (const row of after.filter(row => added.includes(row.id))) {
        assert.equal(row.enabled, true);
        assert.equal(row.image, first.image + '@' + history.at(-1)!.digest);
        assert.notEqual(row.name, 'Custom');
      }
    }
    assert.ok(generation.every(value => value > 3));
    assert.deepEqual((await f.db.query('SELECT name,image FROM profiles WHERE id=$1', [phone + '-r2'])).rows,
      [{ name: 'Unrelated', image: 'other/phone:1' }]);
  } finally { await f.close(); }
});

test('the catalog advertises the tag saved with the published digest', async () => {
  const f = await fixture();
  try {
    await f.db.query("UPDATE registry_settings SET builtin_address='farm.example.com'");
    await f.db.query("UPDATE hosts SET image_builder=true WHERE id='builder'");
    await f.worker.recordJobs([{ ...completedJob(), image: 'farm.example.com/rdf-emulator:published' }], 'builder');
    await f.db.query("UPDATE profiles SET image=$1 WHERE id LIKE 'emu-%'", ['farm.example.com/rdf-emulator@' + DIGEST_A]);
    const list = await (await f.request('/admin/emulator-images')).json() as {
      images: Array<{ package: string; tag: string; digest: string; updateAvailable: boolean; profiles: Array<{ current: boolean }> }>;
    };
    const image = list.images.find(item => item.package === PLAY);
    assert.equal(image?.tag, 'published');
    assert.equal(image?.digest, DIGEST_A);
    assert.equal(image?.profiles.length, 2);
    assert.ok(image?.profiles.every(profile => profile.current));
    assert.equal(image?.updateAvailable, false);
  } finally { await f.close(); }
});

test('background worker imports and acknowledges completed builds while no catalog is open', async () => {
  const f = await fixture();
  try {
    await f.db.query("UPDATE registry_settings SET builtin_address='farm.example.com'");
    f.setJobs([completedJob() as unknown as Record<string, unknown>]);
    // The former builder is not selected anymore; results still need reconciliation.
    await f.db.query("UPDATE hosts SET image_builder=true WHERE id='other'");
    const stop = f.worker.start();
    for (let i = 0; i < 100; i++) {
      if (f.commands.some(command => command.action === 'emulator-jobs' && Array.isArray(command.params.acknowledged))) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    await stop();
    assert.equal((await f.db.query("SELECT id FROM profiles WHERE id LIKE 'emu-%'")).rows.length, 2);
    assert.ok(!f.commands.some(command => command.action === 'emulator-catalog'));
    assert.ok(f.commands.some(command => command.action === 'emulator-jobs' && (command.params.acknowledged as string[] | undefined)?.includes('background-job')));
    const restarted = new ImageBuildWorker(f.pool, f.hub);
    await restarted.poll();
    assert.equal((await f.db.query('SELECT * FROM emulator_image_job_receipts')).rows.length, 1);
    assert.equal((await f.db.query("SELECT * FROM audit_events WHERE action='emulator_image.built'")).rows.length, 1);
  } finally { await f.close(); }
});

test('a full retained history needs no repeat transactions and still acknowledges after a lost reply', async () => {
  const f = await fixture();
  try {
    await f.db.query("UPDATE registry_settings SET builtin_address='farm.example.com'");
    const old = completedJob('legacy');
    const history = [{ ...old }, ...Array.from({ length: 49 }, (_, i) =>
      ({ ...completedJob('finished-' + i), state: i % 2 ? 'failed' : 'cancelled' }))];
    f.setJobs(history);
    await f.worker.poll();
    assert.equal((await f.db.query('SELECT job_id FROM emulator_image_job_receipts')).rows.length, history.length);
    f.commands.length = 0;
    let transactions = 0;
    const pool = { query: f.pool.query, connect: async () => {
      transactions++;
      return f.pool.connect();
    } } as unknown as Pool;
    const worker = new ImageBuildWorker(pool, f.hub);
    await worker.poll();
    assert.deepEqual(await worker.recordJobs([old], 'builder'), {});
    assert.equal(transactions, 0);
    const acknowledged = f.commands.find(command => command.params.acknowledged)?.params.acknowledged as string[];
    assert.deepEqual(new Set(acknowledged), new Set(history.map(job => job.id)));

    // A previous agent may have sent the same result without validation details.
    const validation = { version: 1, checks: { off: { bootCompleted: true, adbSecure: true, unauthorizedAdb: true,
      rendererVerified: true, deviceVerified: true, resourcesVerified: true } } };
    const replay = { ...old, validation };
    await worker.recordJobs([replay], 'other');
    assert.equal((await f.db.query<{ validation: unknown }>("SELECT validation FROM emulator_image_job_receipts WHERE host_id='builder' AND job_id='legacy'")).rows[0]?.validation, null);
    const before = transactions;
    await worker.recordJobs([replay], 'builder');
    await worker.recordJobs([replay], 'builder');
    assert.equal(transactions, before + 1);
    const result = await f.db.query("SELECT validation FROM emulator_image_job_receipts WHERE host_id='builder' AND job_id='legacy'");
    assert.deepEqual(result.rows, [{ validation }]);
  } finally { await f.close(); }
});

test('disconnection retries without acknowledgement and invalid profiles roll back the image and receipt', async () => {
  const f = await fixture();
  try {
    await f.db.query("UPDATE registry_settings SET builtin_address='farm.example.com'");
    f.setJobs([{ ...completedJob(), profiles: [{ id: 'invalid' }] }]);
    f.failJobs(true);
    await f.worker.poll();
    assert.equal((await f.db.query('SELECT * FROM emulator_image_job_receipts')).rows.length, 0);
    f.failJobs(false);
    await f.worker.poll();
    assert.equal((await f.db.query('SELECT * FROM emulator_images')).rows.length, 0);
    assert.equal((await f.db.query('SELECT * FROM emulator_image_job_receipts')).rows.length, 0);
    assert.ok(!f.commands.some(command => command.params.acknowledged));
    f.setJobs([completedJob() as unknown as Record<string, unknown>]);
    await f.worker.poll();
    assert.equal((await f.db.query("SELECT id FROM profiles WHERE id LIKE 'emu-%'")).rows.length, 2);
  } finally { await f.close(); }
});

test('old build results cannot revert a newer registry digest across worker restarts', async () => {
  const f = await fixture();
  try {
    await f.db.query("UPDATE registry_settings SET builtin_address='farm.example.com'");
    await f.worker.recordJobs([completedJob('new', DIGEST_B, '2026-10-07T10:00:00Z')], 'builder');
    const restarted = new ImageBuildWorker(f.pool, f.hub);
    await restarted.recordJobs([completedJob('old', DIGEST_A, '2026-10-07T08:00:00Z')], 'builder');
    await restarted.recordJobs([completedJob('new', DIGEST_B, '2026-10-07T10:00:00Z'), completedJob('old', DIGEST_A)], 'builder');
    assert.equal((await f.db.query<{ digest: string }>('SELECT digest FROM emulator_images')).rows[0]!.digest, DIGEST_B);
    assert.equal((await f.db.query('SELECT * FROM emulator_image_job_receipts')).rows.length, 2);
  } finally { await f.close(); }
});

test('auto builder is opt-in, needs exactly one connected healthy KVM node, and preserves manual selection', async () => {
  const f = await fixture();
  try {
    await f.db.query(`UPDATE hosts SET metrics='{"kvm":true,"architecture":"x64"}'::jsonb,last_seen_at=now()`);
    assert.equal(await builderHost(f.pool, f.hub, false), null);
    f.connected.add('other');
    assert.equal(await builderHost(f.pool, f.hub, true), null, 'ambiguous nodes require a choice');
    f.connected.delete('other');
    assert.equal((await builderHost(f.pool, f.hub, true))?.id, 'builder');
    f.connected.clear();
    assert.equal((await builderHost(f.pool, f.hub, true))?.id, 'builder', 'selected builder stays selected while disconnected');
    await f.db.query('UPDATE hosts SET image_builder=false,disabled=true');
    f.connected.add('builder');
    assert.equal(await builderHost(f.pool, f.hub, true), null, 'disabled nodes are not auto-selected');
  } finally { await f.close(); }
});


test('one malformed result does not block another completed build and overlapping polls share one pass', async () => {
  const f = await fixture();
  try {
    await f.db.query("UPDATE registry_settings SET builtin_address='farm.example.com'");
    f.setJobs([
      { ...completedJob('valid') }, { ...completedJob('bad'), profiles: [{ id: 'invalid' }] },
      ...['', 'a'.repeat(65), 'has\0nul', 'path/segment'].map(id => ({ ...completedJob(id) })),
    ]);
    const first = f.worker.poll();
    assert.equal(f.worker.poll(), first);
    await first;
    const receipts = (await f.db.query<{ job_id: string }>('SELECT job_id FROM emulator_image_job_receipts')).rows;
    assert.deepEqual(receipts.map(row => row.job_id), ['valid']);
    assert.equal((await f.db.query("SELECT id FROM profiles WHERE id LIKE 'emu-%'")).rows.length, 2);
    assert.deepEqual(f.commands.find(command => Array.isArray(command.params.acknowledged))?.params.acknowledged, ['valid']);
  } finally { await f.close(); }
});


test('build cancellation stays on the job host after the selected builder changes and returns real terminal state', async () => {
  const f = await fixture();
  try {
    const job = { ...completedJob('cancel-original'), state: 'queued' };
    f.setJobs([job]);
    await f.db.query("UPDATE hosts SET image_builder=true WHERE id='other'");
    f.connected.add('other');
    for (const state of ['queued', 'building', 'pushing', 'cancelling', 'cancelled', 'done', 'failed']) {
      f.setJobs([{ ...job, state }]);
      const response = await f.request('/admin/emulator-images/builds/cancel-original/cancel', 'POST', { builderHostId: 'builder' });
      assert.equal(response.status, 200);
      const expected = state === 'queued' ? 'cancelled' : ['building', 'validating', 'pushing'].includes(state) ? 'cancelling' : state;
      const body = await response.json() as { jobs: AgentJob[] };
      assert.deepEqual(body.jobs.map(item => [item.id, item.state]), [['cancel-original', expected]]);
    }
    const calls = f.commands.filter(command => command.action === 'emulator-cancel');
    assert.equal(calls.length, 7);
    assert.ok(calls.every(command => command.hostId === 'builder'));
    assert.ok(calls.every(command => command.params.jobId === 'cancel-original'));
    assert.ok(!f.commands.some(command => command.action === 'emulator-catalog'));
    assert.equal((await f.db.query("SELECT * FROM audit_events WHERE action='emulator_image.build_cancel_requested' AND actor_user_id=$1", [ADMIN])).rows.length, 7);
  } finally { await f.close(); }
});

test('build cancellation requires an administrator, explicit original node and valid job identity', async () => {
  const f = await fixture();
  const path = '/admin/emulator-images/builds/job-1/cancel';
  try {
    f.as(null);
    assert.equal((await f.request(path, 'POST', { builderHostId: 'builder' })).status, 401);
    f.as(USER);
    assert.equal((await f.request(path, 'POST', { builderHostId: 'builder' })).status, 403);
    f.as(ADMIN);
    for (const body of [undefined, {}, { builderHostId: '' }, { builderHostId: 17 }, { builderHostId: ' builder ' }, { builderHostId: 'a'.repeat(201) }]) {
      assert.equal((await f.request(path, 'POST', body)).status, 400);
    }
    for (const jobId of ['bad id', 'bad.id', 'bad_id', 'a'.repeat(65)]) {
      assert.equal((await f.request('/admin/emulator-images/builds/' + encodeURIComponent(jobId) + '/cancel', 'POST', { builderHostId: 'builder' })).status, 400);
    }
    assert.equal((await f.request(path, 'POST', { builderHostId: 'unknown' })).status, 404);
    await f.db.query("UPDATE hosts SET removed_at=now() WHERE id='other'");
    f.connected.add('other');
    assert.equal((await f.request(path, 'POST', { builderHostId: 'other' })).status, 404);
    f.connected.clear();
    const offline = await f.request(path, 'POST', { builderHostId: 'builder' });
    assert.equal(offline.status, 409);
    assert.equal((await offline.json() as { error: { code: string } }).error.code, 'agent_offline');
    assert.equal(f.commands.length, 0, 'Rejected requests must not send cancellation to any agent');
  } finally { await f.close(); }
});

test('missing jobs, agent disconnects and unconfirmed cancellation do not report success', async () => {
  const f = await fixture();
  const path = '/admin/emulator-images/builds/job-1/cancel';
  try {
    const missing = await f.request(path, 'POST', { builderHostId: 'builder' });
    assert.equal(missing.status, 404);
    assert.equal((await missing.json() as { error: { code: string } }).error.code, 'image_build_not_found');
    for (const [message, status, code] of [
      ['agent disconnected', 409, 'agent_offline'],
      ['agent command timed out', 504, 'agent_timeout'],
      ['Unsupported node operation', 502, 'image_build_cancel_failed'],
    ] as const) {
      f.cancelError(message);
      const response = await f.request(path, 'POST', { builderHostId: 'builder' });
      assert.equal(response.status, status);
      assert.equal((await response.json() as { error: { code: string } }).error.code, code);
    }
    assert.equal((await f.db.query("SELECT * FROM audit_events WHERE action='emulator_image.build_cancel_requested'")).rows.length, 0);
  } finally { await f.close(); }
});

test('cancelled build receipts are acknowledged once without importing profiles or logging a failure', async () => {
  const f = await fixture();
  try {
    await f.db.query("UPDATE registry_settings SET builtin_address='farm.example.com'");
    f.setJobs([
      { ...completedJob('cancelled-job'), state: 'cancelled', profiles: [{ id: 'invalid' }] },
      { ...completedJob('cancelling-job'), state: 'cancelling' },
    ]);
    await f.worker.poll();
    await new ImageBuildWorker(f.pool, f.hub).poll();
    const receipts = (await f.db.query('SELECT job_id,state FROM emulator_image_job_receipts')).rows;
    assert.deepEqual(receipts, [{ job_id: 'cancelled-job', state: 'cancelled' }]);
    assert.equal((await f.db.query('SELECT * FROM emulator_images')).rows.length, 0);
    assert.equal((await f.db.query("SELECT * FROM profiles WHERE id LIKE 'emu-%'")).rows.length, 0);
    const acknowledgements = f.commands.filter(command => command.params.acknowledged);
    assert.equal(acknowledgements.length, 2);
    assert.ok(acknowledgements.every(command => JSON.stringify(command.params.acknowledged) === JSON.stringify(['cancelled-job'])));
    const audit = (await f.db.query("SELECT action,outcome FROM audit_events WHERE action LIKE 'emulator_image.%'")).rows;
    assert.deepEqual(audit, [{ action: 'emulator_image.build_cancelled', outcome: 'success' }]);
    assert.equal((await f.db.query("SELECT * FROM service_logs WHERE code='emulator_images.reconcile_failed'")).rows.length, 0);
  } finally { await f.close(); }
});


test('new completed builds require full runtime evidence; validating and failed jobs never create profiles',async()=>{
  const f=await fixture();
  const proof={version:1,checks:{off:Object.fromEntries(['bootCompleted','adbSecure','unauthorizedAdb','rendererVerified','deviceVerified','resourcesVerified'].map(k=>[k,true]))}};
  try {
    await f.db.query("UPDATE registry_settings SET builtin_address='farm.example.com'");
    for(const validation of [null,{}, {version:1,checks:{off:{bootCompleted:true}}}]) {
      await assert.rejects(f.worker.recordJobs([{...completedJob('incomplete'),validation}],'builder'),/runtime validation/);
    }
    const failed: AgentJob = { ...completedJob('bad-image'), state: 'failed', validation: null,
      error: 'SECRET_MARKER', log: ['SECRET_MARKER'] };
    await f.worker.recordJobs([{ ...completedJob('checking'), state: 'validating', validation: null }, failed], 'builder');
    await f.worker.recordJobs([failed], 'builder');
    const failures = await f.db.query("SELECT outcome,target_id,detail FROM audit_events WHERE action='emulator_image.build_failed'");
    assert.deepEqual(failures.rows, [{ outcome: 'failed', target_id: PLAY, detail: null }]);
    assert.equal((await f.db.query('SELECT * FROM emulator_images')).rows.length,0);
    assert.equal((await f.db.query("SELECT * FROM profiles WHERE id LIKE 'emu-%'")).rows.length,0);
    await f.worker.recordJobs([{...completedJob('proven'),validation:proof}],'builder');
    assert.equal((await f.db.query("SELECT * FROM profiles WHERE id LIKE 'emu-%'")).rows.length,2);
    assert.deepEqual((await f.db.query('SELECT validation FROM emulator_images')).rows[0]?.validation,proof);
    await f.db.query("UPDATE hosts SET image_builder=true WHERE id='builder'");
    const catalog=await (await f.request('/admin/emulator-images')).json() as {images:Array<{package:string;validated:boolean}>};
    assert.equal(catalog.images.find(image=>image.package===PLAY)?.validated,true);
  } finally {await f.close();}
});

test('existing artifacts are preserved and not scheduled for checking',async()=>{
  const f=await fixture();
  try {
    await f.db.query("UPDATE registry_settings SET builtin_address='farm.example.com'");
    await f.worker.recordJobs([completedJob('legacy')],'builder');
    await f.db.query("UPDATE hosts SET image_builder=true WHERE id='builder'");
    f.setJobs([]);await f.worker.poll();
    assert.equal((await f.db.query('SELECT validation FROM emulator_images')).rows[0]?.validation,null);
    assert.ok(!f.commands.some(command=>['emulator-verify','emulator-build'].includes(command.action)));
  } finally {await f.close();}
});


test('current build discovery is read-only and distinguishes an agent push from server registration', async () => {
  const f = await fixture();
  try {
    const path = '/admin/emulator-images/builds?scope=current';
    const empty = await (await f.request(path)).json();
    assert.equal(empty.builder, null);
    assert.deepEqual(empty.jobs, []);
    assert.deepEqual(empty.recorded, []);
    assert.equal(f.commands.length, 0);
    assert.equal((await f.db.query('SELECT id FROM hosts WHERE image_builder')).rows.length, 0);
    assert.equal((await f.request('/admin/hosts/builder/image-builder', 'PUT', { enabled: true })).status, 200);
    await f.db.query("UPDATE registry_settings SET builtin_address='farm.example.com'");
    const job = completedJob();
    f.setJobs([job as unknown as Record<string, unknown>]);
    for (const invalid of ['scope=', 'scope=unknown', 'scope=current&scope=current', 'scope=current&builderHostId=other']) {
      assert.equal((await f.request('/admin/emulator-images/builds?' + invalid)).status, 400);
    }
    assert.equal(f.commands.length, 0);
    const response = await f.request(path);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const pending = await response.json();
    assert.equal(pending.builder.id, 'builder');
    assert.equal(pending.jobs[0].id, job.id);
    assert.deepEqual(pending.recorded, []);
    assert.equal((await f.db.query('SELECT * FROM emulator_image_job_receipts')).rows.length, 0);
    await f.worker.poll();
    assert.deepEqual((await (await f.request(path)).json()).recorded, [job.id]);
    assert.ok(f.commands.every(command => command.action === 'emulator-jobs'));
    assert.equal((await f.request('/admin/hosts/other/image-builder', 'PUT', { enabled: true })).status, 200);
    assert.equal((await f.request(path)).status, 503);
    f.connected.add('other');
    const other = await (await f.request(path)).json();
    assert.equal(other.builder.id, 'other');
    assert.deepEqual(other.recorded, [], 'receipts are scoped to the builder, even for the same job ID');
    const reads = f.commands.length;
    f.as(USER); assert.equal((await f.request(path)).status, 403);
    f.as(null); assert.equal((await f.request(path)).status, 401);
    assert.equal(f.commands.length, reads);
  } finally { await f.close(); }
});

test('build snapshots and retained logs stay on the requested node and never load the SDK catalog', async () => {
  const f = await fixture();
  try {
    const job = { id: 'job-live', package: PLAY, image: 'farm/rdf-emulator:one', state: 'building', stage: 'starting', updatedAt: new Date().toISOString(), log: ['starting buildkitd'] };
    f.setJobs([job]);
    const response = await f.request('/admin/emulator-images/builds?builderHostId=builder');
    assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'no-store');
    const body = await response.json(); assert.deepEqual(body.jobs, [job]); assert.equal(body.builder.id, 'builder'); assert.ok(Number.isFinite(Date.parse(body.observedAt)));
    f.connected.add('other'); await f.db.query("UPDATE hosts SET image_builder=(id='other')");
    const detail = await f.request('/admin/emulator-images/builds/job-live?builderHostId=builder');
    assert.equal(detail.status, 200); assert.deepEqual((await detail.json()).jobs, [job]);
    assert.equal(f.commands.at(-1)?.hostId, 'builder'); assert.deepEqual(f.commands.at(-1)?.params, { jobId: 'job-live' });
    assert.ok(f.commands.every(command => command.action === 'emulator-jobs'));
    assert.equal((await f.request('/admin/emulator-images/builds/missing?builderHostId=builder')).status, 404);
    assert.equal((await f.request('/admin/emulator-images/builds')).status, 400);
    f.connected.delete('builder'); assert.equal((await f.request('/admin/emulator-images/builds?builderHostId=builder')).status, 503);
    f.connected.add('builder'); f.failJobs(true); assert.equal((await f.request('/admin/emulator-images/builds?builderHostId=builder')).status, 502);
    const count = f.commands.length;
    f.as(USER); assert.equal((await f.request('/admin/emulator-images/builds?builderHostId=builder')).status, 403);
    f.as(null); assert.equal((await f.request('/admin/emulator-images/builds/job-live?builderHostId=builder')).status, 401);
    assert.equal(f.commands.length, count);
  } finally { await f.close(); }
});


test('a delayed build log is not delivered after the requesting login is revoked', async () => {
  const f = await fixture(); let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }), waiting = new Promise<void>(resolve => { entered = resolve; });
  try {
    f.hub.command = async () => { entered(); await gate; return { jobs: [{ id: 'job-live', log: ['private build output'] }] }; };
    const request = f.request('/admin/emulator-images/builds/job-live?builderHostId=builder');
    await waiting; f.as(null); release();
    const response = await request; assert.equal(response.status, 401);
    assert.ok(!(await response.text()).includes('private build output'));
  } finally { release(); await f.close(); }
});


test('outbound proxy settings are permission protected and credentials are encrypted and write-only', async () => {
  const f = await fixture();
  try {
    const path = '/admin/outbound-proxy';
    f.as(null); assert.equal((await f.request(path)).status, 401);
    f.as(USER); assert.equal((await f.request(path)).status, 403);
    assert.equal((await f.request(path, 'PUT', { enabled: false })).status, 403);
    f.as(ADMIN);
    let response = await f.request(path); assert.equal(response.status, 200, await response.clone().text());
    assert.equal((await response.json()).proxy.enabled, false);
    const password = 'proxy p@ss:%word';
    response = await f.request(path, 'PUT', { enabled: true, url: 'https://proxy.example:8443', username: 'builder', password, noProxy: 'localhost, .Example.COM,127.0.0.1' });
    assert.equal(response.status, 200);
    const saved = (await response.json()).proxy;
    assert.equal(saved.passwordSet, true); assert.equal(saved.url, 'https://proxy.example:8443');
    assert.equal(saved.noProxy, 'localhost,example.com,127.0.0.1');
    assert.equal(JSON.stringify(saved).includes(password), false); assert.equal(saved.password, undefined);
    const row = (await f.pool.query('SELECT password FROM outbound_proxy_settings WHERE id')).rows[0];
    assert.notEqual(row.password, password);
    assert.equal((await getSecretBox(f.pool)).open(row.password), password);
    await f.db.query("UPDATE hosts SET image_builder=true WHERE id='builder'");
    await f.request('/admin/emulator-images');
    const command = f.commands.findLast(item => item.action === 'emulator-catalog');
    assert.deepEqual(command?.params.proxy, { url: 'https://proxy.example:8443', username: 'builder', password, noProxy: saved.noProxy });
    await f.request(path, 'PUT', { url: 'http://proxy.example:3128' });
    assert.equal((await (await f.request(path)).json()).proxy.passwordSet, true);
    assert.equal((await (await f.request(path)).json()).proxy.noProxy, saved.noProxy);
    await f.request(path, 'PUT', { noProxy: '' });
    assert.equal((await (await f.request(path)).json()).proxy.noProxy, '');
    await f.request(path, 'PUT', { enabled: false });
    await f.request('/admin/emulator-images');
    assert.equal(f.commands.findLast(item => item.action === 'emulator-catalog')?.params.proxy, null);
    await f.request(path, 'PUT', { password: '', username: '' });
    assert.equal((await (await f.request(path)).json()).proxy.passwordSet, false);
    const audit = await f.pool.query("SELECT * FROM audit_events WHERE action='outbound_proxy.updated'");
    assert.ok(audit.rows.length); assert.equal(JSON.stringify(audit.rows).includes(password), false);
  } finally { await f.close(); }
});

test('outbound proxy rejects malformed addresses and credential injection without changing saved settings', async () => {
  const f = await fixture();
  try {
    for (const url of ['socks5://proxy.example:1080', 'file:///etc/passwd', 'http://user:pass@proxy.example', 'http://proxy.example/path', 'http://proxy.example?x=1', 'http://proxy.example/#x', 'http://proxy.example\n']) {
      assert.equal((await f.request('/admin/outbound-proxy', 'PUT', { enabled: true, url })).status, 400, url);
    }
    assert.equal((await f.request('/admin/outbound-proxy', 'PUT', { enabled: true })).status, 400);
    assert.equal((await f.request('/admin/outbound-proxy', 'PUT', { password: 'bad\nvalue' })).status, 400);
    assert.equal((await f.request('/admin/outbound-proxy', 'PUT', { username: 'name:other' })).status, 400);
    assert.equal((await f.request('/admin/outbound-proxy', 'PUT', { surprise: true })).status, 400);
    for (const noProxy of ['https://example.com', 'name:80', '10.0.0.0/8', 'bad\nvalue', null]) {
      assert.equal((await f.request('/admin/outbound-proxy', 'PUT', { noProxy })).status, 400);
    }
    assert.equal((await (await f.request('/admin/outbound-proxy')).json()).proxy.enabled, false);
  } finally { await f.close(); }
});
