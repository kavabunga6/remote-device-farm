import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type { Pool } from 'pg';
import type WebSocket from 'ws';
import { AgentHub } from '../src/agent.js';
import { launchSession as startSession } from '../src/session-create.js';
import { testPool } from './support/api-fixture.js';

const launches = new Map<Pool, Set<Promise<void>>>();
function launchSession(...args: Parameters<typeof startSession>) {
  const task = startSession(...args);
  const active = launches.get(args[0].pool) ?? new Set<Promise<void>>();
  launches.set(args[0].pool, active); active.add(task);
  void task.then(() => active.delete(task), () => active.delete(task));
  return task;
}

const ID = '55555555-5555-4555-8555-555555555555';
const USER = '44444444-4444-4444-8444-444444444444';
const HOST = 'host-1';
const ready = { sessionId: ID, containerId: 'container-1', preparing: false, bootReady: true, networkEnabled: false };
async function fixture() {
  const db = new PGlite();
  for (const file of ['001_init', '005_host_settings', '011_node_management', '012_session_lifecycle', '013_queue_notifications', '048_user_removal', '025_physical_devices', '052_session_device_metadata', '053_device_provider_status']) {
    await db.exec(await readFile(new URL('../migrations/' + file + '.sql', import.meta.url), 'utf8'));
  }
  await db.exec("CREATE TABLE service_logs(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,occurred_at timestamptz DEFAULT now(), service text,severity text,code text,host_id text,session_id uuid,message text DEFAULT '')");
  await db.exec('ALTER TABLE sessions ADD COLUMN gpu_mode text; ALTER TABLE sessions ADD COLUMN startup_progress jsonb; ALTER TABLE sessions ADD COLUMN startup_deadline_at timestamptz');
  const pool = testPool(db);
  await db.query("INSERT INTO users(id,provider,subject,username,display_name) VALUES($1,'local','owner','owner','Owner')", [USER]);
  await db.query("INSERT INTO hosts(id,name,slots) VALUES($1,'Host',1)", [HOST]);
  await db.query("INSERT INTO sessions(id,owner_user_id,host_id,profile_id,state,startup_deadline_at) VALUES($1,$2,$3,'android-30','starting',now()+interval '15 minutes')", [ID, USER, HOST]);
  const hub = new AgentHub(pool);
  const sent: Array<Record<string, unknown>> = [];
  const socket = () => ({ readyState: 1, send: (text: string) => sent.push(JSON.parse(text)), close() {}, terminate() {} }) as unknown as WebSocket;
  const receive = (ws: WebSocket, message: Record<string, unknown>) => (hub as unknown as {
    onAgentMessage(ws: WebSocket, hostId: string, message: Record<string, unknown>, setLink: () => void): Promise<void>;
  }).onAgentMessage(ws, HOST, message, () => {});
  const announce = (ws: WebSocket, type: 'hello' | 'heartbeat', activeSessions: unknown[]) => receive(ws, {
    type, hostId: HOST, name: 'Host', slots: 1, metrics: {}, activeSessions,
  });
  const state = async () => (await pool.query<{ state: string; container_id: string | null; gpu_mode: string | null; startup_progress: { stage: string } | null }>('SELECT state,container_id,gpu_mode,startup_progress FROM sessions WHERE id=$1', [ID])).rows[0];
  const waitRunning = async () => {
    for (let i = 0; i < 50; i++) {
      const row = await state();
      if (row?.state === 'running' && row.startup_progress?.stage === 'ready') return row;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.fail('session never became ready');
  };
  const waitStart = async () => {
    for (let i = 0; i < 100; i++) {
      const command = sent.find(message => message.action === 'start');
      if (command) return command;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.fail('start was not scheduled');
  };
  return { db, pool, hub, sent, socket, receive, announce, state, waitRunning, waitStart,
    close: async () => { await hub.dispose(); await Promise.allSettled([...(launches.get(pool) ?? [])]); launches.delete(pool); await pool.end(); } };
}

for (const completedOn of ['hello', 'heartbeat'] as const) test('boot-verified ' + completedOn + ' completes the original start after agent restart', async () => {
  const f = await fixture();
  try {
    const original = f.socket(); await f.announce(original, 'hello', []);
    await f.db.query("UPDATE sessions SET gpu_mode='nvidia' WHERE id=$1", [ID]);
    const launch = { profile: { image: 'registry.example/android:1', gpuMode: 'nvidia', gpuBackend: 'cuda' } };
    launchSession({ pool: f.pool, hub: f.hub }, ID, HOST, launch, 60_000);
    const start = await f.waitStart();
    assert.deepEqual(start.params, launch);
    const restarted = f.socket();
    await f.announce(restarted, 'hello', completedOn === 'hello' ? [ready] : [{ ...ready, preparing: true, bootReady: false }]);
    if (completedOn === 'heartbeat') {
      assert.equal((await f.state()).state, 'starting');
      await f.announce(restarted, 'heartbeat', [ready]);
    }
    const row = await f.waitRunning(); assert.equal(row.container_id, 'container-1');
    assert.equal(row.gpu_mode, 'nvidia', 'reconnect keeps the original session GPU choice');
    assert.equal(f.sent.filter(message => message.action === 'start').length, 1, 'recovery does not relaunch or reselect the backend');
    await f.announce(restarted, 'heartbeat', [ready]);
    await f.receive(restarted, { type: 'result', id: start.id, ok: true, data: { containerId: 'container-1' } });
    assert.equal((await f.state()).state, 'running');
    assert.equal((await f.db.query("SELECT id FROM notifications WHERE session_id=$1 AND kind='session.ready'", [ID])).rows.length, 1, 'ready event is immediate and recovery cannot replay it');
    assert.equal(f.sent.some(message => message.action === 'kill'), false);
  } finally { await f.close(); }
});

for (const snapshot of ['hello', 'heartbeat'] as const) test('a delayed ' + snapshot + ' cannot revoke a newly launched device', async () => {
  const f = await fixture();
  const ws = f.socket();
  const hub = f.hub as unknown as { flushMaintenanceLogs: () => Promise<void> };
  const gate = () => {
    let enter!: () => void, resume!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const paused = new Promise<void>(resolve => { resume = resolve; });
    const original = hub.flushMaintenanceLogs;
    hub.flushMaintenanceLogs = async () => {
      hub.flushMaintenanceLogs = original;
      enter();
      await paused;
    };
    return { entered, resume };
  };
  try {
    if (snapshot === 'heartbeat') await f.announce(ws, 'hello', []);
    const startGate = gate();
    const report = f.announce(ws, snapshot, []);
    await startGate.entered;
    await f.db.query('UPDATE host_slots SET session_id=$1 WHERE host_id=$2', [ID, HOST]);
    const launch = launchSession({ pool: f.pool, hub: f.hub }, ID, HOST, {}, 60_000);
    const command = await f.waitStart();
    await f.receive(ws, { type: 'result', id: command.id, ok: true, data: { containerId: 'container-1' } });
    await launch;
    startGate.resume();
    await report;
    assert.equal((await f.state())?.state, 'running');
    assert.equal((await f.db.query('SELECT session_id FROM host_slots WHERE host_id=$1', [HOST])).rows[0]?.session_id, ID);
    await f.announce(ws, 'heartbeat', [ready]);
    assert.ok(!f.sent.some(m => m.action === 'kill'));

    await f.announce(ws, 'heartbeat', []);
    const delayed = gate();
    const stale = f.announce(ws, 'heartbeat', []);
    await delayed.entered;
    await f.announce(ws, 'heartbeat', [ready]);
    delayed.resume();
    await stale;
    await f.announce(ws, 'heartbeat', []);
    assert.equal((await f.state())?.state, 'running', 'newer presence resets previous omissions');
    await f.announce(ws, 'heartbeat', []);
    assert.equal(await f.state(), undefined, 'two current reports confirm a missing running device');
    assert.equal((await f.db.query('SELECT session_id FROM host_slots WHERE host_id=$1', [HOST])).rows[0]?.session_id, null);
  } finally { await f.close(); }
});

test('a genuine reconnect or unverified container leaves the original start pending', async () => {
  const f = await fixture();
  try {
    const original = f.socket(); await f.announce(original, 'hello', []);
    launchSession({ pool: f.pool, hub: f.hub }, ID, HOST, {}, 60_000);
    const start = await f.waitStart();
    const reconnected = f.socket();
    await f.announce(reconnected, 'hello', [{ ...ready, preparing: true }]);
    for (const reported of [{ ...ready, bootReady: false }, { ...ready, bootReady: undefined }, { ...ready, containerId: '' }]) {
      await f.announce(reconnected, 'heartbeat', [reported]);
      assert.equal((await f.state()).state, 'starting');
    }
    await f.receive(reconnected, { type: 'result', id: start.id, ok: true, data: { containerId: 'container-1' } });
    await f.waitRunning();
    assert.equal(f.sent.some(message => message.action === 'kill'), false);
  } finally { await f.close(); }
});

test('a replaced agent releases pending cleanup calls without rejecting the replacement start', async () => {
  const f = await fixture();
  const internal = f.hub as unknown as { agents: Map<string, unknown>; agentClosed(link: unknown): Promise<void> };
  try {
    const first = f.socket(), second = f.socket();
    await f.announce(first, 'hello', []);
    const old = internal.agents.get(HOST);
    const cleanup = assert.rejects(f.hub.command(HOST, USER, 'kill', {}, 2000), /disconnected/i);
    const start = f.hub.command(HOST, ID, 'start', {}, 2000);
    const request = await f.waitStart();
    await f.announce(second, 'hello', [{ ...ready, preparing: true }]);
    await internal.agentClosed(old);
    await f.receive(second, { type: 'result', id: request.id, ok: true, data: { containerId: 'live' } });
    assert.equal((await start).containerId, 'live');
    await cleanup;
    assert.equal(f.hub.hasAgent(HOST), true);
  } finally { await f.close(); }
});

test('late startup success preserves only the same already-running host and container', async () => {
  const f = await fixture();
  try {
    for (const [state, host, container, shouldKill] of [
      ['running', HOST, 'container-1', false],
      ['running', HOST, 'different-container', true],
      ['running', 'other-host', 'container-1', true],
      ['stopping', HOST, 'container-1', true],
    ] as const) {
      await f.pool.query("INSERT INTO hosts(id,name,slots) VALUES('other-host','Other',1) ON CONFLICT DO NOTHING");
      await f.pool.query("UPDATE sessions SET state='starting',host_id=$2,container_id=NULL WHERE id=$1", [ID, HOST]);
      const killed: string[] = [];
      let ready!: () => void, resolve!: (data: Record<string, unknown>) => void;
      const scheduled = new Promise<void>(r => { ready = r; });
      const result = new Promise<Record<string, unknown>>(r => { resolve = r; });
      const hub = { hasAgent: () => true, refreshStream: () => {},
        command: async (_host: string, _id: string, action: string) => {
          if (action === 'start') { ready(); return result; }
          if (action === 'kill') killed.push(_id);
          return {};
        } } as unknown as AgentHub;
      const launch = launchSession({ pool: f.pool, hub }, ID, HOST, {});
      await scheduled;
      await f.pool.query('UPDATE sessions SET state=$2,host_id=$3,container_id=$4 WHERE id=$1', [ID, state, host, container]);
      resolve({ containerId: 'container-1' });
      await launch;
      assert.equal(killed.length, shouldKill ? 1 : 0, state + ':' + host + ':' + container);
    }
  } finally { await f.close(); }
});


test('a reconnected viewer starts exactly once when an already-running recovered Android finishes its boot probe', async () => {
  const f = await fixture();
  try {
    await f.db.query("UPDATE sessions SET state='running',container_id='container-1' WHERE id=$1", [ID]);
    const agent = f.socket();
    await f.announce(agent, 'hello', [{ ...ready, preparing: true, bootReady: false }]);
    const viewerMessages: Array<Record<string, unknown>> = [];
    const viewer = { readyState: 1, send: (message: string) => viewerMessages.push(JSON.parse(message)),
      on() {}, close() {}, terminate() {} } as unknown as WebSocket;
    f.hub.addViewer(ID, HOST, viewer);
    assert.equal(f.sent.filter(message => message.action === 'stream-start').length, 0, 'no commands before a positive probe');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(viewer.readyState, 1);
    assert.ok(viewerMessages.some(message => message.type === 'error'));
    await f.announce(agent, 'heartbeat', [ready]);
    assert.equal(f.sent.filter(message => message.action === 'stream-start').length, 1);
    await f.announce(agent, 'heartbeat', [ready]);
    assert.equal(f.sent.filter(message => message.action === 'stream-start').length, 1);
    assert.equal((await f.state()).state, 'running');
  } finally { await f.close(); }
});


test('a failed launch retains ordered, redacted diagnostics after cleanup and rejects forged agent log bindings', async () => {
  const f=await fixture();
  try {
    const ws=f.socket();await f.announce(ws,'hello',[]);
    launchSession({pool:f.pool,hub:f.hub},ID,HOST,{profile:{image:'registry.example/android@sha256:'+'a'.repeat(64),cpu:4,memoryMb:6144,containerEnv:{PASSWORD:'opaque-secret'}}},60000);
    const start=await f.waitStart();
    const event={code:'container.stderr',message:'Vulkan init failed; password=private-value',severity:'error',service:'emulator'};
    await f.receive(ws,{type:'session-log',requestId:start.id,sessionId:USER,event});
    await f.receive(f.socket(),{type:'session-log',requestId:start.id,sessionId:ID,event});
    await f.receive(ws,{type:'startup-progress',requestId:start.id,sessionId:ID,progress:{stage:'booting'}});
    await f.receive(ws,{type:'session-log',requestId:start.id,sessionId:ID,event});
    await f.receive(ws,{type:'result',id:start.id,ok:false,error:'Container exited before boot; password=private-value'});
    let kill: Record<string,unknown>|undefined;
    for(let i=0;i<100;i++){kill=f.sent.find(m=>m.action==='kill');if(kill)break;await new Promise(r=>setTimeout(r,5));}
    assert.ok(kill,'failed launch must request cleanup');
    await f.receive(ws,{type:'session-log',requestId:kill.id,sessionId:ID,event:{code:'session.cleanup_complete',message:'Volumes and networks removed',severity:'info',service:'agent'}});
    await f.receive(ws,{type:'result',id:kill.id,ok:true,data:{stopped:true}});
    for(let i=0;i<100 && await f.state();i++)await new Promise(r=>setTimeout(r,5));
    assert.equal(await f.state(),undefined);
    const rows=(await f.db.query<{code:string;message:string;session_id:string}>('SELECT * FROM service_logs WHERE session_id=$1 ORDER BY id',[ID])).rows;
    assert.equal(rows.filter(r=>r.code==='container.stderr').length,1,'forged bindings must be ignored');
    for(const code of ['session.start_requested','session.booting','container.stderr','session.start_failed','session.cleanup_complete','session.released'])assert.ok(rows.some(r=>r.code===code),code);
    assert.ok(rows.every(r=>r.session_id===ID));
    assert.ok(!JSON.stringify(rows).includes('private-value'));
    assert.ok(!JSON.stringify(rows).includes('opaque-secret'));
    assert.ok(rows.findIndex(r=>r.code==='container.stderr')<rows.findIndex(r=>r.code==='session.start_failed'));
    assert.ok(rows.findIndex(r=>r.code==='session.cleanup_complete')<rows.findIndex(r=>r.code==='session.released'));
    await f.db.exec('CREATE TABLE rental_history(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,session_id uuid,host_id text)');
    await f.db.query('INSERT INTO rental_history(session_id,host_id) VALUES($1,$2),($3,$4)',[ID,HOST,USER,'another-host']);
    await f.receive(ws,{type:'session-log',sessionId:ID,event:{...event,code:'session.recovery_cleanup',message:'Archived owned cleanup'}});
    await f.receive(ws,{type:'session-log',sessionId:USER,event:{...event,code:'session.recovery_cleanup',message:'Forbidden host cleanup'}});
    await f.announce(ws,'heartbeat',[]);
    const recovered=(await f.db.query<{message:string}>("SELECT message FROM service_logs WHERE code='session.recovery_cleanup'")).rows;
    assert.deepEqual(recovered.map(r=>r.message),['Archived owned cleanup']);
  } finally {await f.close();}
});

test('broker drain preserves the outstanding lease and a fresh broker requires explicit boot readiness', async () => {
  const f = await fixture();
  const next = new AgentHub(f.pool);
  try {
    const first = f.socket();
    await f.announce(first, 'hello', []);
    await f.db.query('UPDATE host_slots SET session_id=$1 WHERE host_id=$2', [ID, HOST]);
    const start = launchSession({ pool: f.pool, hub: f.hub }, ID, HOST, {}, 60_000);
    await f.waitStart();
    await f.hub.dispose();
    await start;
    assert.equal((await f.state()).state, 'starting');
    const ws = f.socket();
    const receive = (next as unknown as { onAgentMessage(ws: WebSocket, host: string, message: Record<string, unknown>, setLink: () => void): Promise<void> });
    for (const [type, bootReady] of [['hello', false], ['heartbeat', undefined], ['heartbeat', true]] as const) {
      await receive.onAgentMessage(ws, HOST, { type, hostId: HOST, slots: 1, name: 'Host', metrics: {},
        activeSessions: [{ ...ready, bootReady }] }, () => {});
      assert.equal((await f.state()).state, bootReady ? 'running' : 'starting');
      assert.equal(next.hasAgent(HOST, ID), !!bootReady);
      assert.equal((await f.db.query('SELECT session_id FROM host_slots WHERE host_id=$1', [HOST])).rows[0]?.session_id, ID);
    }
    assert.equal(f.sent.some(m => m.action === 'kill'), false);
  } finally { await next.dispose(); await f.close(); }
});

test('generated incidents fence the same lease until its disk, owner, container and ADB all match', async () => {
  const f = await fixture();
  try {
    const imageDigest = 'sha256:' + '3'.repeat(64);
    const image = 'registry/rdf-emulator@' + imageDigest;
    const disk = 'cccccccc-ccdd-4ccc-bbbb-cccccccccccc';
    const virtualDevice = { id: disk, ownerId: USER, imageDigest };
    await f.db.exec(`ALTER TABLE sessions ADD COLUMN disk_mode text, ADD COLUMN launch_image text;
      CREATE TABLE virtual_devices(request_id uuid,disk_id uuid,owner_user_id uuid,host_id text,pinned_image text,deleting boolean DEFAULT false)`);
    await f.db.query("UPDATE sessions SET disk_mode='saved',launch_image=$1", [image]);
    await f.db.query("INSERT INTO virtual_devices(request_id,disk_id,owner_user_id,host_id,pinned_image) VALUES($1,$2,$3,$4,$5)", [ID,disk,USER,HOST,image]);
    await f.db.query('INSERT INTO host_slots(host_id,slot_index,session_id) VALUES($1,0,$2)', [HOST,ID]);
    const valid = { ...ready, virtualDevice };
    const bad = [
      { ...ready }, { ...valid, bootReady: false }, { ...valid, recoveryPending: true },
      { ...valid, virtualDevice: { ...virtualDevice, ownerId: ID } },
      { ...valid, virtualDevice: { ...virtualDevice, imageDigest: 'sha256:' + 'b'.repeat(64) } },
      { ...valid, virtualDevice: { ...virtualDevice, id: USER } }, { ...valid, preparing: true },
    ];
    let seed = 0x6da129;
    let ws = f.socket(), running = false;
    for (let i = 0; i < 80; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const reconnect = i === 0 || seed % 4 === 1;
      if (reconnect) ws = f.socket();
      const choice = i < bad.length ? i : seed % (bad.length + 5);
      const invalid = bad[choice] ?? (running ? { ...valid, containerId: 'stale' } : bad[0]);
      const allowed = choice > bad.length;
      await f.announce(ws, reconnect ? 'hello' : 'heartbeat', allowed ? [valid] : choice === bad.length ? [valid, valid] : [invalid]);
      running ||= allowed;
      assert.equal((await f.state()).state, running ? 'running' : 'starting');
      assert.equal(f.hub.hasAgent(HOST, ID), allowed, 'step ' + i);
      if (!allowed) await assert.rejects(f.hub.command(HOST, ID, 'adb', {}, 10), { code: 'session_not_ready' });
      assert.equal((await f.db.query('SELECT session_id FROM host_slots WHERE host_id=$1', [HOST])).rows[0]?.session_id, ID);
    }
    assert.ok(running);
    assert.equal((await f.db.query("SELECT id FROM notifications WHERE session_id=$1 AND kind='session.ready'", [ID])).rows.length, 1);
    await f.announce(ws, 'heartbeat', []);
    await f.announce(ws, 'heartbeat', []);
    assert.equal((await f.state()).state, 'stopping', 'snapshot omissions cannot release a disk without an acknowledgement');
    assert.equal((await f.db.query('SELECT session_id FROM host_slots WHERE host_id=$1', [HOST])).rows[0]?.session_id, ID);
  } finally { await f.close(); }
});

test('a successful RPC without proof of the reserved disk cannot grant control or schedule erasure', async () => {
  const f = await fixture();
  try {
    const ws = f.socket();
    await f.announce(ws, 'hello', []);
    const disk = { ownerId: USER, id: ID, imageDigest: 'sha256:' + '4'.repeat(64) };
    const probe = f.hub.requireDiskAgent(HOST);
    const command = f.sent.find(m => m.action === 'virtual-device-status');
    assert.ok(command);
    await f.receive(ws, { type: 'result', id: command.id, ok: true, data: {
      repository: 'registry/rdf-emulator', version: 'avd-v1', supported: true,
    } });
    await probe;
    const run = launchSession({ pool: f.pool, hub: f.hub }, ID, HOST, { profile: { virtualDevice: disk } }, 60_000);
    const start = await f.waitStart();
    await f.receive(ws, { type: 'result', id: start.id, ok: true, data: {
      ...ready, virtualDevice: { ...disk, ownerId: ID },
    } });
    await run;
    assert.equal((await f.state()).state, 'starting');
    assert.equal(f.hub.hasAgent(HOST, ID), false);
    assert.ok(!f.sent.some(m => ['kill', 'stop', 'virtual-device-delete'].includes(String(m.action))));
  } finally { await f.close(); }
});

test('a concurrent stop wins even if a heartbeat finishes after cleanup returns', async () => {
  const f = await fixture();
  try {
    const ws = f.socket();
    await f.announce(ws, 'hello', [ready]);
    const query = f.pool.query.bind(f.pool);
    let injected = false;
    f.pool.query = (async (sql: string, values: unknown[]) => {
      const result = await query(sql, values);
      if (!injected && sql.includes('UPDATE sessions SET network_enabled')) {
        injected = true;
        await query("UPDATE sessions SET state='stopping' WHERE id=$1", [ID]);
        await f.hub.scheduleSessionCleanup(HOST, ID, async () => { throw Error('agent offline'); });
      }
      return result;
    }) as Pool['query'];
    await f.announce(ws, 'heartbeat', [{ ...ready, networkEnabled: true }]);
    assert.ok(injected);
    assert.equal((await f.state()).state, 'stopping');
    assert.equal(f.hub.hasAgent(HOST, ID), false);
    await assert.rejects(f.hub.command(HOST, ID, 'adb', {}, 10), { code: 'session_not_ready' });
  } finally { await f.close(); }
});

test('a late successful start cannot restore access after failed or completed cleanup', async () => {
  for (const removed of [false, true]) {
    const f = await fixture();
    try {
      const ws = f.socket();
      await f.announce(ws, 'hello', []);
      const result = f.hub.command(HOST, ID, 'start', {}, 5000);
      const start = await f.waitStart();
      await f.db.query("UPDATE sessions SET state='stopping' WHERE id=$1", [ID]);
      await f.hub.scheduleSessionCleanup(HOST, ID, async () => {
        if (!removed) throw Error('cleanup unconfirmed');
        await f.hub.releaseSession(ID);
      });
      await f.receive(ws, { type: 'result', id: start.id, ok: true, data: ready });
      assert.equal((await result).containerId, ready.containerId);
      assert.equal((await f.state())?.state, removed ? undefined : 'stopping');
      assert.equal(f.hub.hasAgent(HOST, ID), false);
      await assert.rejects(f.hub.command(HOST, ID, 'adb', {}, 10), { code: 'session_not_ready' });
    } finally { await f.close(); }
  }
});

test('protected launch uses a distinct wire command and requires explicit agent proof', async () => {
  const f = await fixture();
  try {
    const ws = f.socket();
    await f.announce(ws, 'hello', []);
    const start = () => f.hub.command(HOST, ID, 'start', { profile: { proxyOnly: true } }, 2000);
    for (const proxyGuard of [undefined, null, true, 'nft-v0', 'NFT-V1', 'nft-v1 ', 1, {}]) {
      const rejected = assert.rejects(start(), { code: 'android_proxy_unavailable' });
      const first = f.sent.at(-1)!;
      assert.equal(first.action, 'start-proxy-guard-v1');
      await f.receive(ws, { type: 'result', id: first.id, ok: true, data: { ...ready, proxyOnly: true, proxyGuard } });
      await rejected;
      assert.equal(f.hub.hasAgent(HOST, ID), false);
    }
    const pending = start();
    const next = f.sent.at(-1)!;
    assert.equal(next.action, 'start-proxy-guard-v1');
    await f.receive(ws, { type: 'result', id: next.id, ok: true, data: { ...ready, proxyOnly: true, proxyGuard: 'nft-v1' } });
    assert.equal((await pending).proxyOnly, true);
  } finally { await f.close(); }
});

test('inventory without the protected network cannot recover a proxy-only lease', async () => {
  const f = await fixture();
  try {
    await f.db.exec(`ALTER TABLE sessions ADD COLUMN launch_options jsonb, ADD COLUMN proxy_status_known boolean DEFAULT false;
      UPDATE sessions SET launch_options='{"proxyOnly":true}'`);
    const ws = f.socket();
    await f.announce(ws, 'hello', [ready]);
    assert.notEqual((await f.state()).state, 'running');
    const status = async () => (await f.db.query('SELECT network_enabled,proxy_status_known FROM sessions')).rows[0];
    const verified = { ...ready, proxyOnly: true, proxyGuard: 'nft-v1' };
    for (const proxyGuard of [undefined, false, 'unknown', 1]) {
      await f.announce(ws, 'heartbeat', [{ ...verified, proxyGuard, networkEnabled: true }]);
      assert.equal(f.hub.hasAgent(HOST, ID), false);
      assert.notEqual((await f.state()).state, 'running');
    }
    await f.announce(ws, 'heartbeat', [{ ...verified, networkEnabled: true }]);
    await f.waitRunning();
    assert.deepEqual(await status(), { network_enabled: true, proxy_status_known: true });
    await f.announce(ws, 'heartbeat', [{ ...verified, networkEnabled: null }]);
    assert.deepEqual(await status(), { network_enabled: true, proxy_status_known: false });
    await f.announce(ws, 'heartbeat', [verified]);
    assert.deepEqual(await status(), { network_enabled: false, proxy_status_known: true });
    await f.announce(ws, 'heartbeat', [{ ...ready, proxyOnly: true, networkEnabled: true }]);
    assert.equal(f.hub.hasAgent(HOST, ID), false);
    assert.deepEqual(await status(), { network_enabled: false, proxy_status_known: false });
    await f.announce(ws, 'heartbeat', [verified]);
    assert.equal(f.hub.hasAgent(HOST, ID), true);
  } finally { await f.close(); }
});
