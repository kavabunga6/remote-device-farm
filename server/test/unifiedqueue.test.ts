import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type { AgentHub } from '../src/agent.js';
import { loadConfig } from '../src/config.js';
import { migrate } from '../src/db.js';
import { ApiError } from '../src/http-common.js';
import { runQueuePass, runNotificationPass, queuePosition, type DispatcherDeps } from '../src/queue-dispatcher.js';
import { uiMessage } from '../src/messages.js';
import { allocateResources, assignmentState, type WaitingEntry } from '../src/resource-allocation.js';
import { matchesResource, type MatchResource } from '../src/resource-matching.js';
import { parseResourceSelector, type ResourceSelector } from '../src/resource-selector.js';
import { testPool } from './support/api-fixture.js';
import { listResourcePage } from '../src/resource-catalog.js';

const users = [1, 2, 3].map(n => `00000000-0000-4000-8000-00000000000${n}`);
const device = (kind = 'browser', id = 'chrome', extra = {}) => ({ kind, id, state: 'free',
  capabilities: ['webdriver', 'shell'], ...(kind === 'browser' ? { browserName: id, browserVersion: '123.0', browserProfile: 'desktop' } : {}), ...extra });
const chrome = (extra = {}): MatchResource => ({ id: 'r', hostId: 'h1', kind: 'browser', platform: 'web',
  deviceId: 'chrome', state: 'free', browserName: 'chrome', browserVersion: '123.0', capabilities: ['webdriver'], ...extra });
const request = (id: string, selector: ResourceSelector, userId = users[0]!): WaitingEntry => ({
  id, selector: parseResourceSelector(selector), userId, role: 'user', username: userId, profileId: 'test-profile', hostId: null, label: null });

async function fixture() {
  const pool = testPool(new PGlite());
  await migrate(pool);
  for (const id of users) await pool.query("INSERT INTO users(id,provider,subject,username,display_name) VALUES($1::uuid,'local',$2,$2,$2)", [id, id]);
  await pool.query("INSERT INTO profiles(id,name,android_version,image,cpu,memory_mb,disk_gb) VALUES('test-profile','Test Android','11','example.invalid/emulator:11',1,1024,8)");
  const inventory = [device(), device('browser', 'firefox', { browserVersion: '124.0' }), device('usb-android', 'usb', { model: 'Pixel', osVersion: '14' }), device('ios-simulator', 'ios', { osVersion: '17' })];
  for (const hostId of ['h1', 'h2']) {
    await pool.query(`INSERT INTO hosts(id,name,slots,manual_slots,slot_cpu,slot_memory_mb,status,last_seen_at,devices,provider_capabilities,provider_status)
      VALUES($1,$1,1,1,4,6144,'online',now(),$2,$3,$4)`, [hostId, JSON.stringify(inventory),
      JSON.stringify({ browser: ['webdriver'], 'usb-android': ['shell'], 'ios-simulator': ['webdriver'] }),
      JSON.stringify(['emulator', 'browser', 'usb-android', 'ios-simulator'].map(kind => ({ kind, status: 'ready' })))]);
    await pool.query('INSERT INTO host_slots(host_id,slot_index) VALUES($1,0)', [hostId]);
  }
  const launches: Array<{ hostId: string; id: string; params: Record<string, unknown> }> = [];
  const hub = { hasAgent: () => true, onSessionClosed: () => {}, supportsNodePolicy: () => true,
    refreshStream: () => {}, stopSession: () => {}, command: async (hostId: string, id: string, action: string, params: Record<string, unknown>) => {
      if (action === 'start') launches.push({ hostId, id, params });
      return { containerId: id, ready: true, capabilities: ['webdriver', 'shell'] };
    } } as unknown as AgentHub;
  const config = loadConfig({ DATABASE_URL: 'postgresql://localhost/test', AUTH_MODE: 'local', AGENT_TOKEN: 'synthetic-test-agent-token-not-for-deployment',
    BOOTSTRAP_AGENT_ID: 'h1', LOCAL_ADMIN_USERNAME: 'synthetic-admin', LOCAL_ADMIN_PASSWORD: 'synthetic-test-password', MAX_SESSIONS_PER_USER: '20' });
  const deps: DispatcherDeps = { pool, hub, config, policy: { idleMinutes: 0, maxHours: 0 } };
  let sequence = 0;
  const enqueue = async (selector: ResourceSelector, user = users[sequence % 3]!) => {
    const id = randomUUID(); sequence++;
    await pool.query(`INSERT INTO queue_entries(id,user_id,profile_id,resource_kind,resource_selector,created_at,expires_at,label,lease_ttl_seconds)
      VALUES($1,$2,$3,$4,$5,now()-interval '10 minutes'+$6*interval '1 microsecond',now()+interval '30 minutes','queued',120)`,
    [id, user, selector.kind === 'emulator' ? selector.profileId ?? 'test-profile' : `device-${selector.kind}`, selector.kind, JSON.stringify(selector), sequence]);
    return id;
  };
  const settle = async () => {
    for (let i = 0; i < 100; i++) {
      if (!(await pool.query("SELECT id FROM sessions WHERE state='starting'")).rowCount) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail('fake RPC sessions did not settle');
  };
  return { pool, deps, launches, enqueue, settle, close: async () => { await settle(); await pool.end(); } };
}

test('matching is exact and only declared metadata/capabilities satisfy constraints; positions count overlap', () => {
  for (const selector of [{ browserVersion: '123' }, { browserVersion: '*' }, { browserName: 'firefox' as const },
    { browserProfile: 'mobile' }, { model: 'Pixel' }, { osVersion: '14' }, { capabilities: ['shell' as const] }])
    assert.equal(matchesResource({ kind: 'browser', ...selector }, chrome()), false);
  assert.equal(matchesResource({ kind: 'browser', browserVersion: '123.0', capabilities: ['webdriver'] }, chrome()), true);
  const waiting = [request('old', { kind: 'browser', browserName: 'firefox', browserVersion: '124.0' }),
    request('emu', { kind: 'emulator', profileId: 'test-profile' }), request('chrome', { kind: 'browser', browserName: 'chrome' }),
    request('version', { kind: 'browser', browserName: 'firefox', browserVersion: '125.0' }), request('broad', { kind: 'browser' })];
  assert.deepEqual(waiting.map(e => queuePosition(waiting, e.id)), [1, 1, 1, 1, 4]);
  assert.equal(queuePosition([{ id: 'p1', hostId: null, selector: { kind: 'emulator', profileId: 'a' } },
    { id: 'p2', hostId: null, selector: { kind: 'emulator', profileId: 'b' } }], 'p2'), 1);
});

test('allocation scopes failures to devices or emulator slots, never the whole host', async () => {
  const entries = [request('emu', { kind: 'emulator', profileId: 'test-profile' }), request('old', { kind: 'browser', deviceId: 'firefox', hostId: 'h1' }),
    request('same', { kind: 'browser', deviceId: 'firefox', hostId: 'h1' }), request('chrome', { kind: 'browser', browserName: 'chrome' })];
  const tried: string[] = [];
  await allocateResources(entries, ['h1'], async () => [chrome({ deviceId: 'firefox', browserName: 'firefox' }), chrome()], async (e) => {
    tried.push(e.id);
    if (e.id === 'emu') throw new ApiError(409, 'no_free_slots', 'full');
    if (e.id === 'old') throw new ApiError(409, 'device_unavailable', 'busy');
    return e.id;
  }, async () => {}, assignmentState());
  assert.deepEqual(tried, ['emu', 'old', 'chrome']);
});

test('unsupported profiles are cancelled only after every candidate validates that failure; limits reserve users', async () => {
  const seen: string[] = [];
  const results: string[] = [];
  const entries = [request('unsupported', { kind: 'emulator', profileId: 'p' }), request('limited', { kind: 'browser' }),
    request('same-user', { kind: 'browser' }), request('other', { kind: 'browser' }, users[1]!)];
  await allocateResources(entries, ['h1', 'h2'], async () => [chrome()], async (e, r) => {
    seen.push(e.id + r.hostId);
    if (e.id === 'unsupported' && r.hostId === 'h1') throw new ApiError(400, 'unsupported_profile_image', 'unsupported');
    if (e.id === 'limited') throw new ApiError(409, 'session_limit', 'limit');
    return e.id;
  }, async (e, d) => { results.push(e.id + d.kind); }, assignmentState());
  assert.deepEqual(results, ['unsupportedassigned', 'otherassigned']);
  assert.deepEqual(seen, ['unsupportedh1', 'unsupportedh2', 'limitedh1', 'otherh1']);
});

test('one FIFO queue allocates emulator, browser, USB and iOS on one host using stable IDs and fake RPC', async () => {
  const f = await fixture();
  try {
    const ids = [];
    for (const selector of [{ kind: 'emulator', profileId: 'test-profile' }, { kind: 'browser', browserName: 'chrome' },
      { kind: 'usb-android', model: 'Pixel', capabilities: ['shell'] }, { kind: 'ios-simulator', osVersion: '17' }] as ResourceSelector[])
      ids.push(await f.enqueue({ ...selector, hostId: 'h1' }));
    await runQueuePass(f.deps); await f.settle(); await runQueuePass(f.deps);
    assert.deepEqual(f.launches.map(r => r.id), ids);
    assert.ok(f.launches.every(r => r.hostId === 'h1'));
    assert.equal((await f.pool.query("SELECT id FROM queue_entries WHERE state='assigned' AND resolved_at IS NOT NULL")).rowCount, 4);
    assert.equal((await f.pool.query("SELECT id FROM notifications WHERE kind='queue.assigned'")).rowCount, 4);
    assert.equal((await f.pool.query('SELECT * FROM host_slots WHERE session_id IS NOT NULL')).rowCount, 1);
    const leases = await f.pool.query('SELECT id,label,lease_ttl_seconds FROM sessions');
    assert.ok(leases.rows.every(r => r.label === 'queued' && r.lease_ttl_seconds === 120));
  } finally { await f.close(); }
});

test('Browser assignment, readiness and actual lease release remain distinct and delivered once', async () => {
  const f = await fixture();
  try {
    const immediate = await f.enqueue({ kind: 'browser', hostId: 'h1', deviceId: 'chrome' }, users[0]);
    await f.pool.query('UPDATE queue_entries SET created_at=now() WHERE id=$1', [immediate]);
    const waited = await f.enqueue({ kind: 'browser', hostId: 'h1', deviceId: 'firefox' }, users[1]);
    await runQueuePass(f.deps); await f.settle();
    await runNotificationPass(f.pool, f.deps.policy);
    await Promise.all([runQueuePass(f.deps), runQueuePass(f.deps)]);
    const notices = (await f.pool.query('SELECT session_id,kind,title FROM notifications ORDER BY kind,session_id')).rows;
    for (const id of [immediate, waited]) {
      const assignment = notices.filter(n => n.session_id === id && n.kind === 'queue.assigned');
      assert.equal(assignment.length, 1, 'assignment remains authoritative for immediate and waited requests');
      assert.equal(assignment[0]!.title, uiMessage('ui.bc915d25ff15'), 'assignment never claims that an active lease released its slot');
      assert.equal(notices.filter(n => n.session_id === id && n.kind === 'session.ready').length, 1);
      assert.equal(notices.filter(n => n.session_id === id && n.kind === 'session.released').length, 0);
      assert.equal((await f.pool.query('SELECT state FROM sessions WHERE id=$1', [id])).rows[0]?.state, 'running');
    }
    const assigned = notices.filter(n => n.session_id === waited && n.kind === 'queue.assigned');
    assert.equal(assigned.length, 1, 'overlapping notification passes cannot replay an assignment');
    await runQueuePass(f.deps);
    assert.equal((await f.pool.query("SELECT id FROM notifications WHERE session_id=$1 AND kind='queue.assigned'", [immediate])).rowCount, 1);
  } finally { await f.close(); }
});

test('stale, quarantined, busy, unknown-capability and version-mismatched resources do not block independent Chrome', async () => {
  const f = await fixture();
  try {
    await f.pool.query("UPDATE hosts SET last_seen_at=now()-interval '2 minutes' WHERE id='h2'");
    await f.pool.query('UPDATE hosts SET devices=$1 WHERE id=\'h1\'', [JSON.stringify([device(),
      device('browser', 'firefox', { state: 'busy', browserVersion: '124.0' }), device('usb-android', 'usb', { state: 'quarantined' })])]);
    const waiting = [];
    for (const selector of [{ kind: 'browser', browserName: 'firefox', browserVersion: '124.0' }, { kind: 'browser', browserVersion: '123' },
      { kind: 'browser', capabilities: ['shell'] }, { kind: 'usb-android' }, { kind: 'browser', hostId: 'h2' }] as ResourceSelector[])
      waiting.push(await f.enqueue(selector));
    const assigned = await f.enqueue({ kind: 'browser', browserName: 'chrome', browserVersion: '123.0' });
    await runQueuePass(f.deps); await f.settle();
    assert.deepEqual(f.launches.map(r => r.id), [assigned]);
    assert.equal((await f.pool.query("SELECT id FROM queue_entries WHERE state='waiting'")).rowCount, waiting.length);
  } finally { await f.close(); }
});

test('inventory retry keeps the future ID and a committed session/history wins over synchronous failure', async () => {
  const f = await fixture();
  try {
    const id = await f.enqueue({ kind: 'browser', browserName: 'chrome' });
    const calls: string[] = [];
    await runQueuePass({ ...f.deps, createInventory: async (user, input) => {
      assert.equal(input.sessionId, id); calls.push(input.hostId);
      if (input.hostId === 'h1') throw new ApiError(409, 'device_unavailable', 'busy');
      await f.pool.query("INSERT INTO sessions(id,owner_user_id,profile_id,host_id,device_kind,device_id,state) VALUES($1,$2,'device-browser',$3,'browser',$4,'running')", [id, user.id, input.hostId, input.deviceId]);
      throw new Error('response lost after commit');
    } });
    assert.deepEqual(calls, ['h1', 'h2']);
    await f.pool.query('DELETE FROM sessions WHERE id=$1', [id]);
    await f.pool.query("UPDATE queue_entries SET resolved_at=NULL,claimed_at=now()-interval '3 minutes' WHERE id=$1", [id]);
    await runQueuePass({ ...f.deps, createInventory: async () => { assert.fail('history must prevent another RPC'); } });
    assert.equal((await f.pool.query('SELECT state FROM queue_entries WHERE id=$1', [id])).rows[0]?.state, 'assigned');
  } finally { await f.close(); }
});

test('inventory claims resist cancellation and overlapping passes; missing crash claims retry the same ID', async () => {
  const f = await fixture();
  try {
    const id = await f.enqueue({ kind: 'browser', browserName: 'chrome' });
    await f.pool.query("UPDATE queue_entries SET state='assigned',session_id=id,claimed_at=now()-interval '3 minutes' WHERE id=$1", [id]);
    let entered!: () => void; const started = new Promise<void>(resolve => { entered = resolve; });
    let resume!: () => void; const gate = new Promise<void>(resolve => { resume = resolve; });
    let calls = 0;
    const deps = { ...f.deps, createInventory: async (_user: { id: string }, input: { sessionId: string }) => {
      calls++; assert.equal(input.sessionId, id); entered(); await gate; return id;
    } };
    const pass = runQueuePass(deps); await started;
    try {
      assert.equal((await f.pool.query("UPDATE queue_entries SET state='cancelled' WHERE id=$1 AND state='waiting' RETURNING id", [id])).rowCount, 0);
      await runQueuePass(deps);
    } finally { resume(); await pass; }
    assert.equal(calls, 1);
    const cancelled = await f.enqueue({ kind: 'browser' });
    await f.pool.query("UPDATE queue_entries SET state='cancelled' WHERE id=$1", [cancelled]);
    await runQueuePass(deps); assert.equal(calls, 1);
  } finally { await f.close(); }
});

test('page cursor reaches a browser behind 200 blocked emulators on the same host', async () => {
  const f = await fixture();
  try {
    await f.pool.query(`INSERT INTO queue_entries(id,user_id,profile_id,host_id,created_at,expires_at)
      SELECT md5('fifo-'||n)::uuid,$1,'test-profile','h1',now()-interval '20 minutes'+n*interval '1 microsecond',now()+interval '30 minutes' FROM generate_series(1,200)n`, [users[0]]);
    const id = await f.enqueue({ kind: 'browser', hostId: 'h1', browserName: 'chrome' });
    let emulatorAttempts = 0;
    await runQueuePass({ ...f.deps, create: async () => { emulatorAttempts++; throw new ApiError(409, 'no_free_slots', 'full'); } });
    await f.settle(); assert.equal(emulatorAttempts, 1); assert.deepEqual(f.launches.map(r => r.id), [id]);
  } finally { await f.close(); }
});

test('paged allocation reaches browser and broad emulator behind over 1000 busy emulator candidates', async () => {
  const f = await fixture();
  try {
    await f.pool.query(`INSERT INTO profiles(id,name,android_version,image,cpu,memory_mb,disk_gb)
      SELECT 'aaa-'||lpad(n::text,4,'0'),'Paged Android','11','example.invalid/emulator:11',1,1024,8 FROM generate_series(1,600)n`);
    await f.pool.query(`INSERT INTO hosts(id,name,slots,manual_slots,slot_cpu,slot_memory_mb,status,last_seen_at,provider_status)
      VALUES('a0','Earlier emulator',1,1,4,6144,'online',now(),'[{"kind":"emulator","status":"ready"}]')`);
    await f.pool.query("UPDATE hosts SET devices='[]' WHERE id='h1'");
    for (const host of ['a0', 'h1']) {
      const id = randomUUID();
      await f.pool.query("INSERT INTO sessions(id,owner_user_id,profile_id,host_id,state) VALUES($1,$2,'test-profile',$3,'running')", [id, users[0], host]);
      await f.pool.query(`INSERT INTO host_slots(host_id,slot_index,session_id) VALUES($1,0,$2)
        ON CONFLICT(host_id,slot_index) DO UPDATE SET session_id=$2`, [host, id]);
    }
    const resources = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await listResourcePage(f.pool, { id: users[0]!, role: 'user' }, { cursor });
      assert.ok(page.resources.length <= 1000);
      assert.equal(page.truncated, page.nextCursor !== null);
      resources.push(...page.resources);
      cursor = page.nextCursor ?? undefined;
      if (cursor) { assert.ok(!cursors.has(cursor)); cursors.add(cursor); }
      assert.ok(cursors.size < 100, 'catalog must terminate rather than repeat pages');
    } while (cursor);
    const browserIndex = resources.findIndex(r => r.kind === 'browser' && r.hostId === 'h2');
    assert.ok(browserIndex > 1000, String(browserIndex));
    assert.ok(resources.slice(0, browserIndex).filter(r => r.kind === 'emulator').every(r => r.state === 'busy'));
    assert.equal(new Set(resources.map(r => r.id)).size, resources.length);
    const browser = await f.enqueue({ kind: 'browser', browserName: 'chrome' });
    const emulator = await f.enqueue({ kind: 'emulator' });
    await runQueuePass(f.deps); await f.settle();
    assert.deepEqual(f.launches.map(r => r.id), [browser, emulator]);
    assert.ok(f.launches.every(r => r.hostId === 'h2'));
    assert.equal((await f.pool.query('SELECT profile_id FROM sessions WHERE id=$1', [emulator])).rows[0].profile_id, 'aaa-0001');
  } finally { await f.close(); }
});

test('selector-aware keyset scan reaches exact host and profile beyond former 500 row limits', async () => {
  const f = await fixture();
  try {
    await f.pool.query(`INSERT INTO profiles(id,name,android_version,image,cpu,memory_mb,disk_gb)
      SELECT 'early-'||lpad(n::text,4,'0'),'Earlier','11','example.invalid/emulator:11',1,1024,8 FROM generate_series(1,505)n`);
    await f.pool.query(`INSERT INTO profiles(id,name,android_version,image,cpu,memory_mb,disk_gb)
      VALUES('zz-target','Later','99','example.invalid/emulator:11',1,1024,8)`);
    await f.pool.query(`INSERT INTO hosts(id,name,slots,manual_slots,slot_cpu,slot_memory_mb,status,last_seen_at,provider_status)
      SELECT 'early-'||lpad(n::text,4,'0'),'Earlier',1,1,4,6144,'online',now(),'[{"kind":"emulator","status":"ready"}]' FROM generate_series(1,505)n`);
    const id = await f.enqueue({ kind: 'emulator', hostId: 'h2', osVersion: '99' });
    await runQueuePass(f.deps); await f.settle();
    assert.deepEqual(f.launches.map(r => r.id), [id]);
    assert.equal(f.launches[0].hostId, 'h2');
    assert.equal((await f.pool.query('SELECT profile_id FROM sessions WHERE id=$1', [id])).rows[0].profile_id, 'zz-target');
  } finally { await f.close(); }
});

test('scheduler rechecks permissions before the next catalog page rather than caching a user catalog', async t => {
  const f = await fixture();
  try {
    await f.pool.query("UPDATE hosts SET devices='[]' WHERE id='h1'");
    const id = await f.enqueue({ kind: 'browser' });
    const query = f.pool.query.bind(f.pool);
    let catalogPages = 0;
    t.mock.method(f.pool, 'query', async (sql: string, values?: unknown[]) => {
      const result = await query(sql, values);
      if (sql.includes('FROM hosts h WHERE h.removed_at')) {
        catalogPages++;
        await query("UPDATE access_roles SET permissions=array_remove(permissions,'sessions.create') WHERE builtin='user'");
      }
      return result;
    });
    await runQueuePass(f.deps);
    assert.equal(catalogPages, 1);
    assert.equal(f.launches.length, 0);
    const row = (await f.pool.query('SELECT state,error_code FROM queue_entries WHERE id=$1', [id])).rows[0];
    assert.equal(row.state, 'cancelled'); assert.equal(row.error_code, 'permission_denied');
  } finally { t.mock.restoreAll(); await f.close(); }
});
