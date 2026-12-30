import { CACHE_CLEANUP_RPC_MS, CACHE_CLEANUP_TIMEOUT_MS, CACHE_LIST_RPC_MS } from '../../shared/image-cleanup-timeouts.mjs';
import { cleanAgentMetrics } from '../src/agent-report.js';
import { ImageBuildWorker } from '../src/image-build-worker.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type { Pool } from 'pg';
import { migrate } from '../src/db.js';
import { ImageManagement } from '../src/image-management.js';
import { ApiError } from '../src/http-common.js';
import { defaultPolicy, registryCandidates, type ManagedImage } from '../src/image-retention.js';
import { requestPermission } from '../src/request-permissions.js';
import type { RegistryMaintenance } from '../src/image-maintenance-client.js';
const A = 'sha256:' + 'a'.repeat(64), B = 'sha256:' + 'b'.repeat(64), C = 'sha256:' + 'c'.repeat(64), repo = 'registry/rdf-emulator';
async function fixture() {
  const db = new PGlite();
  const query = async (sql: string, values?: unknown[]) => {
    if (sql.includes('pg_try_advisory_lock')) return { rows: [{ acquired: true }], rowCount: 1 };
    if (sql.includes('pg_advisory_unlock')) return { rows: [], rowCount: 1 };
    const result = values === undefined ? (await db.exec(sql)).at(-1) : await db.query(sql, values);
    return { ...result, rowCount: result?.rows?.length || result?.affectedRows || 0 };
  };
  const pool = { query, connect: async () => ({ query, release() { } }) } as unknown as Pool; await migrate(pool);
  await db.query("UPDATE registry_settings SET builtin_address='registry' WHERE id");
  await db.query("INSERT INTO hosts(id,name,slots) VALUES('node','Node',2)");
  let inventory = [{ digest: A, tags: ['a'], createdAt: '2026-01-01T00:00:00Z', package: 'sdk', sizeBytes: 1000, children: [] }, { digest: B, tags: ['b'], createdAt: '2026-02-01T00:00:00Z', package: 'sdk', sizeBytes: 1000, children: [] }];
  const submissions: Array<{ id: string; digests: string[] }> = [];
  const registry: RegistryMaintenance = {
    inventory: async () => ({ repositories: ['rdf-emulator'], items: inventory, maintenance: false }),
    submit: async (id, digests) => { submissions.push({ id, digests }); return { id, state: 'running', stage: 'deleting', deleted: [] }; },
    status: async id => { inventory = inventory.filter(item => item.digest !== A); return { id, state: 'done', stage: 'done', deleted: [A] }; }
  };
  const hub = { hasAgent: () => true, command: async () => ({ jobs: [] }) };
  const manager = new ImageManagement(pool, hub as any, registry);
  const profile = async (id = 'profile', image = repo + ':a@' + A) => db.query("INSERT INTO profiles(id,name,android_version,image,cpu,memory_mb,disk_gb) VALUES($1,$1,'16',$2,2,4096,8)", [id, image]);
  return { db, pool, manager, submissions, profile, inventory, registry, hub, close: () => db.close() };
}
test('registry preview skips only explicit foreign providers and fails closed on uncertain Android jobs', async t => {
  const f = await fixture();
  t.after(() => f.close());
  const remote = { kind: 'external', platform: 'external', capabilities: ['console'] };
  const metrics = cleanAgentMetrics({ kvm: false }, [remote]);
  assert.equal(metrics.androidImages, false);
  for (const kvm of [true, false, undefined, 'false']) {
    for (const providers of [undefined, [], [null], ['emulator'], [remote, {}], [remote, { ...remote, kind: 'emulator' }],
      [remote, { ...remote, platform: 'android' }], [{ ...remote, capabilities: null }], Array(9).fill(remote)]) {
      assert.equal(cleanAgentMetrics({ kvm, androidImages: false }, providers).androidImages, undefined);
    }
    if (kvm !== false) assert.equal(cleanAgentMetrics({ kvm }, [remote]).androidImages, undefined);
  }
  await f.db.query("INSERT INTO hosts(id,name,slots,metrics) VALUES('other','Other',2,$1)", [metrics]);
  const input = { scope: 'registry', action: 'delete', digests: [A] };
  const calls: string[] = [];
  let reply: unknown = { jobs: [] };
  Object.assign(f.hub, { command: async (id: string, _session: string, command: string) => {
    assert.equal(command, 'emulator-jobs');
    calls.push(id);
    if (id === 'other') throw new Error('unsupported command');
    return reply;
  } });
  assert.equal((await f.manager.preview(input)).blocked, false);
  await f.manager.preview({ scope: 'registry', action: 'retention' });
  assert.deepEqual(calls, ['node', 'node']);
  for (const state of ['queued', 'building', 'validating', 'pushing', 'cancelling', 'done', 'failed', 'cancelled']) {
    reply = { jobs: [{ state, image: repo + ':a' }] };
    assert.equal((await f.manager.preview(input)).blocked, !['done', 'failed', 'cancelled'].includes(state));
  }
  const unavailable = (error: unknown) => error instanceof ApiError && error.status === 503 && error.code === 'unavailable';
  for (reply of [null, {}, { jobs: [null] }, { jobs: [{ state: 'building' }] }, { jobs: [{ state: 'future', image: repo + ':a' }] }]) {
    await assert.rejects(f.manager.preview(input), unavailable);
  }
  reply = { jobs: [] };
  await f.db.query("UPDATE hosts SET image_builder=true WHERE id='other'");
  await assert.rejects(f.manager.preview(input), unavailable);
  await f.db.query("UPDATE hosts SET image_builder=false WHERE id='other'");
  await f.db.query(`INSERT INTO emulator_image_job_receipts(host_id,job_id,state,repository,package)
    VALUES('other','past','failed',$1,'sdk')`, [repo]);
  await assert.rejects(f.manager.preview(input), unavailable);
  assert.equal(f.submissions.length, 0);
});

test('retention groups by package and protects references, unknown builds and recent versions', () => {
  const make = (digest: string, createdAt: string): ManagedImage => ({ digest, createdAt, tags: [], children: [], package: 'sdk', sizeBytes: 1, uses: [], blockers: [], known: true });
  const items = [make(A, '2026-01-01T00:00:00Z'), make(B, '2026-02-01T00:00:00Z'), make(C, '2026-03-01T00:00:00Z')];
  assert.deepEqual(registryCandidates(items, { ...defaultPolicy, registryKeep: 1 }, Date.parse('2026-10-01')).map(item => item.digest), [A, B]);
  items[0].uses = [{ kind: 'profile', id: 'p', name: 'p', image: 'x' }]; items[1].known = false; assert.deepEqual(registryCandidates(items, { ...defaultPolicy, registryKeep: 1 }, Date.parse('2026-10-01')), []);
});

test('navigation counts image digests, includes untagged versions and refreshes from fresh inventory', async () => {
  const f = await fixture(); try {
    f.inventory[0].tags.push('alias');
    f.inventory[1].tags = [];
    assert.equal(await f.manager.navigationCount(), 2);
    f.inventory.splice(0, 1);
    await f.manager.registryImages();
    assert.equal(await f.manager.navigationCount(), 1);
    f.inventory.splice(0);
    await f.manager.registryImages();
    assert.equal(await f.manager.navigationCount(), 0);
    await f.db.query("UPDATE registry_settings SET mode='external',external_address='external.example.test' WHERE id");
    assert.equal(await f.manager.navigationCount(), undefined, 'external inventory is unknown, not empty');
  } finally { await f.close(); }
});

test('slow registry inventory does not block navigation and concurrent requests share the read', async () => {
  const f = await fixture(); let finish: (() => void) | undefined;
  try {
    let reads = 0;
    const inventory = f.registry.inventory;
    f.registry.inventory = async () => { reads++; await new Promise<void>(resolve => { finish = resolve; }); return inventory(); };
    const results = await Promise.all([f.manager.navigationCount(), f.manager.navigationCount()]);
    assert.deepEqual(results, [undefined, undefined]);
    assert.equal(reads, 1);
    finish!();
    assert.equal(await f.manager.navigationCount(), 2);
  } finally { finish?.(); await f.close(); }
});
test('explicit deletion disables profiles, persists intent and blocks reenabling a deleted digest', async () => {
  const f = await fixture(); try {
    await f.profile();
    const input = { scope: 'registry', action: 'delete', digests: [A] };
    const plan = await f.manager.preview(input); assert.equal(plan.blocked, false); assert.equal(plan.items[0].uses[0].kind, 'profile');
    const result = await f.manager.enqueue({ ...input, token: plan.token }, null); await f.manager.poll();
    assert.equal((await f.db.query("SELECT enabled FROM profiles WHERE id='profile'")).rows[0].enabled, false);
    assert.equal(f.submissions[0].id, result.id);
    await f.manager.poll(); f.inventory.splice(0, 1);
    await assert.rejects(f.db.query("UPDATE profiles SET enabled=true WHERE id='profile'"), /image_removed/);
  } finally { await f.close(); }
});
test('profile deletion option uses existing soft deletion and stale previews never mutate data', async () => {
  const f = await fixture(); try {
    await f.profile(); const input = { scope: 'registry', action: 'delete', digests: [A], removeProfiles: true }; const plan = await f.manager.preview(input);
    await f.profile('another'); await assert.rejects(f.manager.enqueue({ ...input, token: plan.token }, null), { code: 'changed' });
    const fresh = await f.manager.preview(input); await f.manager.enqueue({ ...input, token: fresh.token }, null); await f.manager.poll();
    assert.ok((await f.db.query("SELECT removed_at FROM profiles WHERE id='profile'")).rows[0].removed_at);
  } finally { await f.close(); }
});
function completedBuild(id: string, digest: string, created: number, finished = created + 1000) {
  const validation = { version: 1, checks: { off: { bootCompleted: true, adbSecure: true, unauthorizedAdb: true, rendererVerified: true, deviceVerified: true, resourcesVerified: true } } };
  const profiles = [{ id: 'emu-phone', name: 'Android 16', android: { version: '16', deviceType: 'mobile', deviceModel: 'Phone' },
    resources: { cpu: 2, memoryMb: 4096, diskGb: 8 } }];
  return { id, state: 'done' as const, package: 'sdk', image: repo + ':a', digest, profiles, validation,
    createdAt: new Date(created).toISOString(), finishedAt: new Date(finished).toISOString() };
}
test('registry deletion with profiles rejects stale results and enables a fresh replacement on a different digest', async () => {
  const f = await fixture();
  try {
    const worker = new ImageBuildWorker(f.pool, f.hub as any, undefined, undefined, f.registry);
    const build = (id: string, digest: string, created: number) => worker.recordJobs([completedBuild(id, digest, created)], 'node');
    const before = Date.now() - 60000;
    assert.deepEqual(await build('initial', A, before), { initial: ['emu-phone'] });
    const input = { scope: 'registry', action: 'delete', digests: [A], removeProfiles: true };
    const plan = await f.manager.preview(input);
    await f.manager.enqueue({ ...input, token: plan.token }, null);
    await f.manager.poll();
    await f.manager.poll();
    const removed = (await f.db.query<{ removed_at: Date }>("SELECT removed_at FROM profiles WHERE id='emu-phone'")).rows[0]!.removed_at;
    assert.ok(removed);
    const after = new Date(removed).getTime() + 1000;
    assert.deepEqual(await build('initial', A, before), {});
    assert.deepEqual(await build('replayed', A, before + 1000), { replayed: [] });
    assert.equal((await f.db.query('SELECT * FROM emulator_images')).rows.length, 0);
    assert.deepEqual(await build('rebuild', B, after + 2000), { rebuild: ['emu-phone-r2'] });
    assert.deepEqual((await f.db.query("SELECT id,enabled,image FROM profiles WHERE id LIKE 'emu-phone%' ORDER BY id")).rows, [
      { id: 'emu-phone', enabled: false, image: repo + ':a@' + A },
      { id: 'emu-phone-r2', enabled: true, image: repo + ':a@' + B },
    ]);
    assert.deepEqual((await f.db.query('SELECT digest FROM image_removals')).rows, [{ digest: A }]);
  } finally { await f.close(); }
});
test('rebuilding an identical digest after each completed deletion keeps history and imports each job once', async () => {
  const f = await fixture();
  try {
    const worker = new ImageBuildWorker(f.pool, f.hub as any, undefined, undefined, f.registry);
    const input = { scope: 'registry', action: 'delete', digests: [A], removeProfiles: true };
    const original = completedBuild('initial', A, Date.now() - 60000);
    const history = [original];
    const previousIds = ['emu-phone'];
    const stillRemoved = async () => {
      assert.deepEqual((await f.db.query('SELECT digest FROM image_removals')).rows, [{ digest: A }]);
      assert.deepEqual((await f.db.query('SELECT digest FROM emulator_images')).rows, []);
      assert.deepEqual((await f.db.query("SELECT id,enabled,removed_at IS NOT NULL AS removed FROM profiles WHERE id LIKE 'emu-phone%' ORDER BY id")).rows,
        previousIds.map(id => ({ id, enabled: false, removed: true })));
    };
    assert.deepEqual(await worker.recordJobs(history, 'node'), { initial: ['emu-phone'] });
    for (let generation = 2; generation <= 4; generation++) {
      const plan = await f.manager.preview(input);
      const cleanup = await f.manager.enqueue({ ...input, token: plan.token }, null);
      await f.manager.poll();
      const during = Date.now();
      const pending = completedBuild('pending-' + generation, A, during - 1, during);
      assert.deepEqual(await worker.recordJobs([pending], 'node'), { [pending.id]: [] });
      await stillRemoved();
      await f.manager.poll();
      const { rows: [job] } = await f.db.query<{ state: string; updated_at: Date }>(
        'SELECT state,updated_at FROM image_cleanup_jobs WHERE id=$1', [cleanup.id]);
      assert.equal(job?.state, 'done');
      const cutoff = job!.updated_at.getTime();
      // The registry mock replaces its inventory on each delete. Simulate a
      // successful push so the old jobs cannot rely on a missing manifest.
      const { items } = await f.registry.inventory();
      assert.ok(!items.some(item => item.digest === A));
      items.push(f.inventory[0]!);
      for (const delta of [-60000, -1, 0]) {
        const late = completedBuild(`late-${generation}-${delta}`, A, cutoff + delta, cutoff + 1);
        assert.deepEqual(await worker.recordJobs([late], 'node'), { [late.id]: [] });
        await stillRemoved();
      }
      assert.deepEqual(await worker.recordJobs(history, 'node'), {});
      await stillRemoved();
      const next = completedBuild('rebuild-' + generation, A, cutoff + 1, cutoff + 2);
      const id = 'emu-phone-r' + generation;
      assert.deepEqual(await worker.recordJobs([next], 'node'), { [next.id]: [id] });
      history.unshift(next);
      assert.deepEqual(await worker.recordJobs(history, 'node'), {});
      assert.deepEqual((await f.db.query('SELECT digest FROM image_removals')).rows, []);
      assert.deepEqual((await f.db.query('SELECT digest,tag FROM emulator_images')).rows, [{ digest: A, tag: 'a' }]);
      assert.deepEqual((await f.db.query("SELECT id,enabled,removed_at IS NOT NULL AS removed,image FROM profiles WHERE id LIKE 'emu-phone%' ORDER BY id")).rows,
        [...previousIds, id].map(name => ({ id: name, enabled: name === id, removed: name !== id, image: original.image + '@' + A })));
      previousIds.push(id);
    }
  } finally { await f.close(); }
});
test('only the latest push can release its own removal, keeping retained profiles disabled', async () => {
  const f = await fixture();
  try {
    const worker = new ImageBuildWorker(f.pool, f.hub as any, undefined, undefined, f.registry);
    const original = completedBuild('initial', A, Date.now() - 60000);
    await worker.recordJobs([original], 'node');
    const input = { scope: 'registry', action: 'delete', digests: [A], removeProfiles: false };
    const plan = await f.manager.preview(input);
    await f.manager.enqueue({ ...input, token: plan.token }, null);
    await f.manager.poll();
    await f.manager.poll();
    const after = Date.now() + 1000;
    const push = (id: string, digest: string, tick: number) =>
      worker.recordJobs([completedBuild(id, digest, after + tick)], 'node');
    (await f.registry.inventory()).items.push(f.inventory[0]!);
    await push('newer', B, 20);
    await push('late', A, 10);
    assert.deepEqual((await f.db.query('SELECT digest FROM emulator_images')).rows, [{ digest: B }]);
    assert.deepEqual((await f.db.query('SELECT digest FROM image_removals')).rows, [{ digest: A }]);
    await assert.rejects(f.db.query("UPDATE profiles SET enabled=true WHERE id='emu-phone'"), /image_removed/);
    await push('latest', A, 30);
    assert.deepEqual((await f.db.query('SELECT digest FROM emulator_images')).rows, [{ digest: A }]);
    assert.deepEqual((await f.db.query("SELECT id,enabled,image FROM profiles WHERE id LIKE 'emu-phone%'")).rows,
      [{ id: 'emu-phone', enabled: false, image: original.image + '@' + A }]);
    await f.db.query("UPDATE profiles SET enabled=true WHERE id='emu-phone'");
  } finally { await f.close(); }
});
test('only the built-in registry may release its own cleanup after a hostname change', async () => {
  const f = await fixture();
  try {
    const worker = new ImageBuildWorker(f.pool, f.hub as any, undefined, undefined, f.registry);
    const input = { scope: 'registry', action: 'delete', digests: [A] };
    const plan = await f.manager.preview(input);
    await f.manager.enqueue({ ...input, token: plan.token }, null);
    await f.manager.poll();
    await f.manager.poll();
    (await f.registry.inventory()).items.push(f.inventory[0]!);
    const next = { ...completedBuild('next', A, Date.now() + 1000), image: 'new.example/rdf-emulator:a' };
    await f.db.query("UPDATE registry_settings SET mode='external',external_address='new.example'");
    await assert.rejects(worker.recordJobs([{ ...next, id: 'outside' }], 'node'), /image_removed/);
    assert.deepEqual((await f.db.query('SELECT repository FROM image_removals')).rows, [{ repository: repo }]);
    await f.db.query("UPDATE registry_settings SET mode='builtin',builtin_address='new.example',external_address=NULL");
    assert.deepEqual(await worker.recordJobs([next], 'node'), { next: ['emu-phone'] });
    assert.deepEqual((await f.db.query('SELECT digest FROM image_removals')).rows, []);
    assert.deepEqual((await f.db.query("SELECT enabled,image FROM profiles WHERE id='emu-phone'")).rows,
      [{ enabled: true, image: next.image + '@' + A }]);
  } finally { await f.close(); }
});
test('a powered-off device retains both its pinned digest and current profile dependency', async () => {
  const f = await fixture();
  try {
    await f.profile('profile', repo + ':b@' + B);
    await f.db.query("INSERT INTO users(id,provider,subject,username,display_name) VALUES('11111111-1111-4111-8111-111111111111','local','test','test','test')");
    await f.db.query(`INSERT INTO virtual_devices(id,owner_user_id,name,profile_id,host_id,pinned_image,disk_id)
      VALUES('22222222-2222-4222-8222-222222222222','11111111-1111-4111-8111-111111111111','QA','profile','node',$1,'22222222-2222-4222-8222-222222222222')`, [repo + '@' + A]);
    for (const digest of [A, B]) {
      const plan = await f.manager.preview({ scope: 'registry', action: 'delete', digests: [digest], removeProfiles: true });
      assert.equal(plan.blocked, true);
      assert.ok(plan.items[0].blockers.includes('device'));
    }
    assert.equal(f.submissions.length, 0);
  } finally { await f.close(); }
});

test('queued sessions block deletion and scheduled cleanup defaults to disabled', async () => {
  const f = await fixture(); try {
    await f.profile(); await f.db.query("INSERT INTO users(id,provider,subject,username,display_name) VALUES('11111111-1111-4111-8111-111111111111','local','test','test','test')");
    await f.db.query("INSERT INTO queue_entries(id,user_id,profile_id,expires_at) VALUES('22222222-2222-4222-8222-222222222222','11111111-1111-4111-8111-111111111111','profile',now()+interval '1 hour')");
    const plan = await f.manager.preview({ scope: 'registry', action: 'delete', digests: [A] }); assert.equal(plan.blocked, true);
    assert.deepEqual(plan.items[0].blockers, ['queue']); const policy = await f.manager.policy(); assert.equal(policy.cacheEnabled, false); assert.equal(policy.registryEnabled, false);
    await assert.rejects(f.manager.savePolicy({ ...defaultPolicy, registryDays: 0 })); assert.equal(requestPermission('GET', '/api/admin/image-management/jobs'), 'images.view');
  } finally { await f.close(); }
});


test('failed registry cleanup keeps profiles disabled but unlocks only confirmed existing digests', async () => {
  const f = await fixture(); try {
    await f.profile(); const input = { scope: 'registry', action: 'delete', digests: [A] }; const plan = await f.manager.preview(input);
    await f.manager.enqueue({ ...input, token: plan.token }, null); await f.manager.poll();
    f.registry.status = async id => ({ id, state: 'failed', stage: 'deleting', deleted: [], errorCode: 'registry_cleanup_failed' });
    await f.manager.poll();
    assert.equal((await f.db.query("SELECT enabled FROM profiles WHERE id='profile'")).rows[0].enabled, false);
    assert.equal((await f.db.query('SELECT * FROM image_removals')).rows.length, 0);
    await f.db.query("UPDATE profiles SET enabled=true WHERE id='profile'");
  } finally { await f.close(); }
});

test('lost supervisor job recovers only remaining manifests and still collects storage', async () => {
  const f = await fixture(); try {
    const input = { scope: 'registry', action: 'delete', digests: [A] }; const plan = await f.manager.preview(input);
    await f.manager.enqueue({ ...input, token: plan.token }, null); await f.manager.poll();
    f.registry.status = async () => null; f.inventory.splice(0, 1);
    await f.manager.poll(); assert.deepEqual(f.submissions.at(-1)?.digests, []);
    assert.equal((await f.db.query('SELECT * FROM image_removals')).rows.length, 1, 'missing digest stays blocked');
  } finally { await f.close(); }
});

test('retention preserves every descendant of a retained manifest index', () => {
  const child: ManagedImage = { digest: A, tags: [], children: [], package: 'sdk', createdAt: '2026-01-01T00:00:00Z', sizeBytes: 1, uses: [], blockers: [], known: true };
  const parent: ManagedImage = { ...child, digest: B, children: [A], uses: [{ kind: 'profile', id: 'p', name: 'p', image: 'x' }] };
  assert.deepEqual(registryCandidates([child, parent], { ...defaultPolicy, registryKeep: 1 }, Date.parse('2026-10-01')), []);
});


test('physical GC is blocked when the storage contains another repository', async () => {
  const f = await fixture(); try {
    const base = f.registry.inventory; f.registry.inventory = async () => ({ ...await base(), repositories: ['rdf-emulator', 'unrelated'] });
    const plan = await f.manager.preview({ scope: 'registry', action: 'gc' }); assert.equal(plan.blocked, true);
    await assert.rejects(f.manager.enqueue({ scope: 'registry', action: 'gc', token: plan.token }, null), { code: 'protected' });
    assert.equal(f.submissions.length, 0);
  } finally { await f.close(); }
});


test('post-cleanup inventory outages keep reconciliation pending until existence can be confirmed', async () => {
  const f = await fixture(); try {
    const input = { scope: 'registry', action: 'delete', digests: [A] }; const plan = await f.manager.preview(input);
    await f.manager.enqueue({ ...input, token: plan.token }, null); await f.manager.poll();
    const inventory = f.registry.inventory;
    f.registry.inventory = async () => { throw new ApiError(503, 'image_management_unavailable', 'unavailable'); };
    await f.manager.poll(); assert.equal((await f.db.query('SELECT state FROM image_cleanup_jobs')).rows[0].state, 'running');
    f.registry.inventory = inventory;
    await f.manager.poll(); assert.equal((await f.db.query('SELECT state FROM image_cleanup_jobs')).rows[0].state, 'done');
  } finally { await f.close(); }
});


test('cache preview is invariant to Docker ordering and still invalidates changed or incomplete inventories', async () => {
  const f = await fixture();
  try {
    let seed = 0x13d35;
    function permute<T>(input: T[]): T[] {
      const result = [...input];
      for (let i = result.length - 1; i > 0; --i) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const j = seed % (i + 1);
        [result[i], result[j]] = [result[j], result[i]];
      }
      return result;
    }
    const ids = [A, B, C];
    const inventory = ids.map(id => ({
      id, tags: [repo + ':first-' + id[7], repo + ':other-' + id[7]], digests: [repo + '@' + id, 'mirror/rdf-emulator@' + id],
      firstSeenAt: '2025-01-01T00:00:00Z', lastUsedAt: null, package: 'sdk', sizeBytes: 1200, containers: [], blockers: [] as string[],
    }));
    let rows = inventory;
    Object.assign(f.hub, { command: async () => ({ items: permute(rows).map(x => ({
      ...x, tags: permute(x.tags), digests: permute(x.digests), blockers: [...x.blockers],
    })) }) });
    const input = { scope: 'cache', action: 'delete', hostId: 'node', ids };
    const plan = await f.manager.preview(input);
    for (let i = 0; i < 24; ++i) {
      const order = permute([...ids, ids[i % 3]]);
      const next = await f.manager.preview({ ...input, ids: order });
      assert.equal(next.token, plan.token);
      assert.deepEqual(next.ids, ids);
      assert.equal(next.blocked, false);
    }
    // The automatic policy caps work at 100. Equally old images straddling
    // that limit must always select the same unprotected set.
    const retention = { scope: 'cache', action: 'retention', hostId: 'node' };
    rows = Array.from({ length: 112 }, (_, i) => ({
      ...inventory[0], id: 'sha256:' + i.toString(16).padStart(64, '0'),
      firstSeenAt: '2000-01-01T00:00:00Z', blockers: i % 13 === 0 ? ['container'] : [],
    }));
    const expected = rows.filter(row => !row.blockers.length).map(row => row.id).sort().slice(0, 100);
    assert.equal(expected.length, 100);
    const auto = await f.manager.preview(retention);
    for (let i = 0; i < 12; ++i) {
      const preview = await f.manager.preview(retention);
      assert.deepEqual(preview.ids, expected);
      assert.equal(preview.token, auto.token);
      assert.equal(preview.blocked, false);
    }
    rows = [inventory[0], inventory[0], inventory[2]];
    await assert.rejects(f.manager.preview(input), { code: 'unavailable' });
    rows = inventory.slice(0, 2);
    await assert.rejects(f.manager.preview(input), { code: 'not_found' });
    rows = inventory;
    inventory[0].sizeBytes++;
    await assert.rejects(f.manager.enqueue({ ...input, token: plan.token }, null), { code: 'changed' });
    inventory[0].sizeBytes--;
    inventory[1].blockers.push('container');
    await assert.rejects(f.manager.enqueue({ ...input, token: plan.token }, null), { code: 'protected' });
    assert.equal((await f.manager.jobs()).length, 0);
  } finally { await f.close(); }
});

test('cache deletion reaches only the selected node and preserves protected server references', async () => {
  const f = await fixture(); try {
    await f.profile(); const calls: any[] = [];
    const item = { id: B, tags: [repo + ':old'], digests: [repo + '@' + B], sizeBytes: 1000, package: 'sdk', firstSeenAt: '2026-01-01T00:00:00Z', lastUsedAt: null, containers: [], blockers: [] };
    Object.assign(f.hub, {
      command: async (host: string, id: string, action: string, params: any) => {
        calls.push({ host, id, action, params });
        return action === 'image-cache' ? { items: [{ ...item, blockers: [] }] } : { removed: [B], failed: [] };
      }
    });
    const input = { scope: 'cache', action: 'delete', hostId: 'node', ids: [B] }; const plan = await f.manager.preview(input);
    assert.equal(plan.blocked, false); await f.manager.enqueue({ ...input, token: plan.token }, null); await f.manager.poll();
    const removal = calls.find(call => call.action === 'image-cache-remove'); assert.equal(removal.host, 'node'); assert.deepEqual(removal.params.ids, [B]); assert.ok(removal.params.protectedRefs.includes(repo + ':a@' + A));
    assert.equal((await f.db.query('SELECT state FROM image_cleanup_jobs')).rows[0].state, 'done');
    await f.profile('uses-cache', repo + '@' + B);
    const protectedPlan = await f.manager.preview(input); assert.equal(protectedPlan.blocked, true); assert.ok(protectedPlan.items[0].blockers.includes('reference'), 'server protects its references independently of agent blockers');
  } finally { await f.close(); }
});

test('active cleanups remain visible when newer history reaches the page limit', async () => {
  const f = await fixture();
  try {
    await f.db.exec(`INSERT INTO image_cleanup_jobs(id,scope,payload,state,created_at)
      SELECT gen_random_uuid(), 'cache', '{"action":"delete","items":[{},{}]}'::jsonb,
        CASE WHEN i = 0 THEN 'running' WHEN i = 1 THEN 'queued' ELSE 'done' END,
        now() - (102 - i) * interval '1 minute' FROM generate_series(0,102) AS i`);
    const jobs = await f.manager.jobs();
    assert.equal(jobs.filter(job => job.state === 'done').length, 100);
    assert.deepEqual(jobs.slice(-2).map(job => [job.state, job.totalItems]), [['queued', 2], ['running', 2]]);
  } finally { await f.close(); }
});

function cacheItems(ids: string[]) {
  return ids.map(id => ({ id, tags: [], digests: [repo + '@' + id], sizeBytes: 2 * 1024 ** 4, package: null,
    firstSeenAt: '2026-01-01T00:00:00Z', lastUsedAt: null, containers: [], blockers: [] }));
}

test('manual untag jobs require the same approval, live role and supporting agent, never the delete command', async () => {
  const f = await fixture();
  try {
    const uid = '11111111-1111-4111-8111-111111111111', role = '22222222-2222-4222-8222-222222222222';
    const permissions = ['images.view', 'nodes.view', 'images.cleanup'];
    await f.db.query("INSERT INTO access_roles(id,name,permissions) VALUES($1,'Cache manager',$2)", [role, permissions]);
    await f.db.query("INSERT INTO users(id,provider,subject,username,display_name,access_role_id) VALUES($1,'local','operator','operator','Operator',$2)", [uid, role]);
    const tag = 'qa-stage:old', revision = 'b'.repeat(64);
    const item = { ...cacheItems([A])[0]!, tags: [tag, repo + ':current'], blockers: ['foreignAlias'], tagRemoval: { tags: [tag], revision } };
    const input = { scope: 'cache', action: 'untag', hostId: 'node', tag, ids: [A] };
    const sent: string[] = [];
    let revokeDuringList = false;
    Object.assign(f.hub, { command: async (host: string, _session: string, action: string, params: any) => {
      if (action === 'image-cache') {
        if (revokeDuringList) await f.db.query("UPDATE access_roles SET permissions=ARRAY['images.view','images.cleanup'] WHERE id=$1", [role]);
        return { items: [structuredClone(item)] };
      }
      assert.equal(action, 'image-cache-untag');
      assert.equal(host, 'node');
      assert.deepEqual(params.target, { id: A, tag, revision });
      assert.equal(params.ids, undefined);
      sent.push(tag);
      return { status: 'ok', tag, id: A, removed: false };
    } });
    const approve = async () => ({ ...input, token: (await f.manager.preview(input, uid)).token });
    const approved = await approve();
    await assert.rejects(f.manager.enqueue(approved, role), { code: 'changed' });
    await assert.rejects(f.manager.enqueue(approved, null, true), { code: 'invalid' });
    await assert.rejects(f.manager.enqueue(approved, null), { code: 'invalid' });
    await assert.rejects(f.manager.enqueue(input, uid), { code: 'changed' });
    await assert.rejects(f.manager.preview({ ...input, action: 'retention' }), { code: 'invalid' });
    assert.deepEqual((await f.manager.preview({ scope: 'cache', action: 'retention', hostId: 'node' })).items, []);
    item.tags.push('qa:another');
    await assert.rejects(f.manager.enqueue(approved, uid), { code: 'changed' });
    item.tags.pop();
    const poll = f.manager.poll.bind(f.manager);
    f.manager.poll = async () => {};
    const revoked = await f.manager.enqueue(approved, uid);
    await f.db.query("UPDATE access_roles SET permissions=ARRAY['images.view','nodes.view'] WHERE id=$1", [role]);
    await poll();
    assert.equal((await f.manager.jobs()).find(row => row.id === revoked.id).state, 'failed');
    assert.deepEqual(sent, []);
    await f.db.query('UPDATE access_roles SET permissions=$1 WHERE id=$2', [permissions, role]);
    const lostGrant = await f.manager.enqueue(await approve(), uid);
    revokeDuringList = true;
    await poll();
    revokeDuringList = false;
    assert.equal((await f.manager.jobs()).find(row => row.id === lostGrant.id).errorCode, 'permission_denied');
    assert.deepEqual(sent, []);
    await f.db.query('UPDATE access_roles SET permissions=$1 WHERE id=$2', [permissions, role]);
    const latest = await approve();
    const submitted = await f.manager.enqueue(latest, uid);
    await assert.rejects(f.profile('using-tag', 'docker.io/library/' + tag), /image_maintenance/);
    await f.profile('unrelated', 'qa-stage:another');
    await poll();
    assert.deepEqual(sent, [tag]);
    const job = (await f.manager.jobs(true)).find(row => row.id === submitted.id);
    assert.equal(job.tag, tag);
    assert.equal(job.state, 'done');
    assert.equal((await f.manager.jobs()).find(row => row.id === submitted.id).tag, null);
    assert.deepEqual(job.result, { removed: [], failed: [], untagged: true });
    // The node reports the same alias again on the same ID. Do not replay a consumed confirmation.
    await assert.rejects(f.manager.enqueue(latest, uid), { code: 'changed' });
    await f.profile('using-tag', tag);
    assert.deepEqual(f.submissions, []);
    await poll();
    assert.deepEqual(sent, [tag]);
  } finally { await f.manager.stop(); await f.close(); }
});

test('manual cache approval covers hidden ancestors and a new holder invalidates approval before any delete', async () => {
  const f = await fixture();
  try {
    const [leaf, parent, base] = cacheItems([C, B, A]).map(item => ({
      ...item, package: 'system-images;android-36;default;x86_64', tags: [] as string[], digests: [] as string[],
    }));
    const current = { ...leaf!, parentId: B }, hidden = { ...parent!, parentId: A };
    base!.tags = [repo + ':base'];
    const sent: string[] = [];
    Object.assign(f.hub, { command: async (_host: string, _session: string, action: string, params: any) => {
      if (action === 'image-cache') return { items: [current, base!], intermediates: [hidden] };
      assert.equal(action, 'image-cache-remove');
      assert.equal(params.ids, undefined, 'legacy providers must not receive actionable IDs');
      sent.push(...params.untaggedIds);
      return { removed: params.untaggedIds, failed: [] };
    } });
    const input = { scope: 'cache', action: 'delete', hostId: 'node', ids: [C] };
    const plan = await f.manager.preview(input);
    assert.deepEqual(plan.ids, [C]);
    assert.deepEqual(plan.items.map(item => (item as { id: string }).id), [C, B]);
    hidden.tags.push(repo + ':new');
    await assert.rejects(f.manager.enqueue({ ...input, token: plan.token }, null), { code: 'changed' });
    assert.deepEqual(sent, []);
    hidden.tags = [];
    await f.manager.enqueue({ ...input, token: plan.token }, null);
    await f.manager.poll();
    assert.deepEqual(sent, [C, B]);
    assert.equal((await f.manager.jobs())[0].totalItems, 2);
    assert.deepEqual((await f.manager.jobs())[0].result, { removed: [C, B], failed: [] });
  } finally { await f.manager.stop(); await f.close(); }
});

test('automatic cleanup reports the plan rechecked at execution, not the queued estimate', async () => {
  const f = await fixture();
  try {
    let reads = 0;
    const sent: string[] = [];
    Object.assign(f.hub, { command: async (_host: string, _session: string, action: string, params: any) => {
      if (action === 'image-cache') return {
        items: cacheItems(reads++ ? [B] : [B, C]).map(item => ({ ...item, firstSeenAt: new Date(0).toISOString() })),
      };
      assert.equal(action, 'image-cache-remove');
      sent.push(...params.ids);
      return { removed: params.ids, failed: [] };
    } });
    await f.manager.enqueue({ scope: 'cache', action: 'retention', hostId: 'node' }, null, true);
    await f.manager.poll();
    const [job] = await f.manager.jobs();
    assert.equal(job.state, 'done');
    assert.equal(job.totalItems, 1);
    assert.deepEqual(sent, [B]);
    assert.deepEqual(job.result.removed, sent);
  } finally { await f.manager.stop(); await f.close(); }
});

test('cache jobs checkpoint each reply and never replay uncertain commands', async () => {
  const f = await fixture();
  try {
    const ids = [B, C];
    const input = { scope: 'cache', action: 'delete', hostId: 'node', ids };
    const replies = [
      { removed: [], failed: [C] }, { removed: [], failed: [] }, { removed: [C, C], failed: [] },
      { removed: [C], failed: [C] }, { removed: [A], failed: [] }, {}, null, { removed: [C], failed: [] },
    ];
    const sent: string[] = [];
    let index = 0;
    Object.assign(f.hub, { command: async (_host: string, _session: string, action: string, params: any, timeout: number) => {
      if (action === 'image-cache') {
        assert.equal(timeout, CACHE_LIST_RPC_MS);
        return { items: cacheItems(ids) };
      }
      assert.equal(action, 'image-cache-remove');
      assert.equal(params.ids.length, 1);
      const [id] = params.ids;
      assert.ok(params.timeoutMs > 0 && params.timeoutMs <= CACHE_CLEANUP_TIMEOUT_MS);
      assert.equal(timeout - params.timeoutMs, CACHE_CLEANUP_RPC_MS - CACHE_CLEANUP_TIMEOUT_MS);
      sent.push(id);
      if (id === B) return { removed: [B], failed: [] };
      const reply = replies[index];
      if (!reply) throw new Error('connection lost');
      return reply;
    } });
    for (; index < replies.length; index++) {
      const plan = await f.manager.preview(input);
      const { id } = await f.manager.enqueue({ ...input, token: plan.token }, null);
      await f.manager.poll();
      await f.manager.poll();
      const tracked = (await f.manager.jobs()).find(row => row.id === id);
      const success = index === replies.length - 1;
      assert.equal(tracked.state, success ? 'done' : 'failed');
      assert.equal(tracked.totalItems, ids.length);
      assert.equal(tracked.errorCode, index === 0 ? 'partial' : success ? null : 'cleanup_failed');
      assert.deepEqual(tracked.result, { removed: success ? ids : [B], failed: index === 0 ? [C] : [] });
      assert.deepEqual(sent.splice(0), ids);
    }
  } finally { await f.close(); }
});

test('slow cache removal leaves the farm available and rechecks profiles added mid-batch', async () => {
  const f = await fixture();
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  try {
    const ids = [B, C], sent: string[] = [];
    Object.assign(f.hub, { command: async (_host: string, _session: string, action: string, params: any) => {
      if (action === 'emulator-jobs') return { jobs: [] };
      if (action === 'image-cache') return { items: cacheItems(ids) };
      sent.push(...params.ids);
      entered.resolve();
      await finish.promise;
      return { removed: params.ids, failed: [] };
    } });
    const input = { scope: 'cache', action: 'delete', hostId: 'node', ids };
    const registry = { scope: 'registry', action: 'gc' };
    const gc = await f.manager.preview(registry);
    const plan = await f.manager.preview(input);
    const { id } = await f.manager.enqueue({ ...input, token: plan.token }, null);
    await Promise.race([entered.promise, f.manager.poll()]);
    assert.deepEqual(sent, [B]);
    const [running] = await f.manager.jobs();
    assert.equal(running.state, 'running');
    assert.equal(running.totalItems, ids.length);
    await assert.rejects(f.manager.enqueue({ ...registry, token: gc.token }, null),
      (error: unknown) => error instanceof ApiError && error.code === 'busy');
    await f.profile('new-protection', repo + '@' + C);
    finish.resolve();
    await f.manager.poll();
    const [tracked] = await f.manager.jobs();
    assert.equal(tracked.id, id);
    assert.deepEqual(tracked.result, { removed: [B], failed: [C] });
    assert.equal(tracked.errorCode, 'partial');
    assert.deepEqual(sent, [B]);
    await f.manager.enqueue({ ...registry, token: gc.token }, null);
    await f.manager.poll();
    assert.equal(f.submissions.length, 1);
  } finally { finish.resolve(); await f.manager.stop(); await f.close(); }
});

test('immutable references through an old registry hostname remain associated and cannot bypass removal', async () => {
  const f = await fixture(); try {
    await f.profile('alias', 'old.registry.example/rdf-emulator:current@' + A);
    const input = { scope: 'registry', action: 'delete', digests: [A] }; const plan = await f.manager.preview(input);
    assert.equal(plan.items[0].uses[0].id, 'alias'); await f.manager.enqueue({ ...input, token: plan.token }, null); await f.manager.poll(); await f.manager.poll();
    assert.equal((await f.db.query("SELECT enabled FROM profiles WHERE id='alias'")).rows[0].enabled, false);
    await assert.rejects(f.db.query("UPDATE profiles SET enabled=true WHERE id='alias'"), /image_removed/);
  } finally { await f.close(); }
});

test('rollback pins only confirmed profiles and rejects stale or unsafe operations atomically', async () => {
  const f = await fixture();
  try {
    const validation = { version: 1, checks: { off: { bootCompleted: true, adbSecure: true, unauthorizedAdb: true, rendererVerified: true, deviceVerified: true, resourcesVerified: true } } };
    const actor = { id: 'f3599999-0000-4444-8111-ffffffffffff', username: 'admin' };
    await f.db.query("INSERT INTO users(id,provider,subject,username,display_name,role) VALUES($1,'local','builder-test','builder-test','Builder','admin')", [actor.id]);
    const pkg = 'system-images;android-36.1;google_apis;x86_64';
    f.inventory.forEach(item => { item.package = pkg; item.tags = item.digest === B ? ['a'] : []; });
    const worker = new ImageBuildWorker(f.pool, f.hub as any);
    const job = (id: string, digest: string, day: number) => ({
      id, state: 'done' as const, package: pkg, image: repo + ':a', digest, validation, profiles: [{ id: 'a' }], finishedAt: new Date(2026, 0, day).toISOString(),
    });
    const old = job('old', A, 1), fresh = job('new', B, 2);
    // Simulate old receipts without runtime evidence, then a matching proof from the same builder.
    await f.db.query("INSERT INTO emulator_image_job_receipts(host_id,job_id,state,repository,package,digest) VALUES('node','old','done',$1,$2,$3)", [repo,pkg,A]);
    const original = repo + ':a@' + B, target = repo + ':a@' + A;
    await f.profile('a',original); await f.profile('b',repo + ':a'); await f.profile('other', repo + ':another@' + B);
    await worker.recordJobs([fresh], 'node');
    const plan = async () => (await f.manager.registryImages(f.pool, true)).items.find(item => item.digest === B)?.rollback;
    assert.equal(await plan(), undefined);
    await worker.recordJobs([{ ...old, digest: C }], 'node');
    assert.equal(await plan(), undefined);
    await worker.recordJobs([old], 'node');
    const preview = await plan(); assert.ok(preview);
    assert.deepEqual(preview.profiles, ['a','b']);
    const request = { digest: B, token: preview.token };
    const authorize = async () => actor;
    const run = () => f.manager.rollback(request, authorize);
    const state = async () => (await f.db.query("SELECT image FROM profiles WHERE id IN ('a','b','other') ORDER BY id")).rows.map(row => row.image);
    const before = await state();
    for (const invalid of [null, [], { ...request, token: '' }, { ...request, digest: 'bad' }, { ...request, force: true }]) {
      await assert.rejects(f.manager.rollback(invalid, authorize), { code: 'invalid' });
    }
    await assert.rejects(f.manager.rollback(request, async () => { throw new Error('revoked'); }), /revoked/);
    let seed = 271828;
    for (let i = 0; i < 24; i++) {
      seed = (seed * 16807) % 2147483647;
      const op = seed % 5;
      if (op === 0) f.inventory[0].digest = C;
      if (op === 1) await f.db.query("UPDATE profiles SET name='changed' WHERE id='a'");
      if (op === 2) await f.db.query("INSERT INTO image_removals(repository,digest) VALUES ($1,$2)",[repo,A]);
      if (op === 3) await f.db.query("INSERT INTO image_cleanup_jobs(id,scope,payload) VALUES(gen_random_uuid(),'registry','{}')");
      if (op === 4) await f.db.query("UPDATE registry_settings SET mode='external'");
      await assert.rejects(run(), { code: 'changed' });
      assert.deepEqual(await state(), before);
      f.inventory[0].digest = A;
      await f.db.exec("UPDATE profiles SET name='a' WHERE id='a'; DELETE FROM image_removals; DELETE FROM image_cleanup_jobs; UPDATE registry_settings SET mode='builtin'");
    }
    // A competing confirmation commits while this one is still waiting for its inventory.
    const inventory = f.registry.inventory;
    f.registry.inventory = async () => {
      const result = await inventory();
      await f.db.query("UPDATE profiles SET image=$1 WHERE id='a'", [target]);
      return result;
    };
    await assert.rejects(run(), { code: 'changed' });
    f.registry.inventory = inventory;
    await f.db.query("UPDATE profiles SET image=$1 WHERE id='a'", [original]);
    await assert.rejects(f.manager.rollback(request, async () => ({ ...actor, id: 'not-a-uuid' })));
    assert.deepEqual(await state(), before);
    assert.deepEqual(await run(), { digest: A, updated: ['a','b'] });
    assert.deepEqual(await state(), [target,target,repo + ':another@' + B]);
    assert.equal(await plan(), undefined);
    await assert.rejects(run(), { code: 'changed' });
    assert.equal((await f.db.query("SELECT digest FROM emulator_images WHERE package=$1", [pkg])).rows[0].digest,B);
    assert.equal((await f.db.query("SELECT * FROM audit_events WHERE action='emulator_image.rolled_back'")).rows.length,1);
  } finally { await f.close(); }
});
