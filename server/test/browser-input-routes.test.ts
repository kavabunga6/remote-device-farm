import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import type { Pool } from 'pg';
import type WebSocket from 'ws';
import { AgentHub } from '../src/agent.js';
import { ApiError, sessionJson, sessionCommandDeadline, type Session } from '../src/http-common.js';
import { browserInputParams } from '../src/routes/browser-input-routes.js';
import { withDeadlines } from '../src/session-lifecycle.js';
import { apiFixture, credentials, memberCredentials } from './support/api-fixture.js';
import { createContractValidator, readContract, schemaValidator } from './support/openapi-contract.mjs';

const valid = [
  { driverId: 'driver-1', kind: 'click', x: 1919, y: 1079 },
  { driverId: 'driver-1', kind: 'text', text: 'hello' },
  { driverId: 'driver-1', kind: 'key', key: 'Enter' },
  { driverId: 'driver-1', kind: 'scroll', deltaY: -1000 },
  { driverId: 'driver-1', kind: 'text', text: 'line\nbreak' },
  { driverId: 'driver-1', kind: 'text', text: '\u{1f642}'.repeat(1000) },
];
const invalid = [null, [], {}, ...[
  { driverId: '../driver' }, { driverId: 'a'.repeat(257) }, { driverId: 1 },
  { kind: 'tap' }, { x: '1' }, { x: -1 }, { x: 1920 }, { y: 1080 }, { x: 1.5 }, { x: Infinity },
  { script: 'process.exit()' }, { client: 'automation' }, { deadlineAt: Number.MAX_SAFE_INTEGER },
].map(extra => ({ ...valid[0], ...extra })),
  { ...valid[1], text: 'x'.repeat(1001) }, { ...valid[1], text: 'line\tbreak' },
  { ...valid[1], text: '\uD800' }, { ...valid[1], text: '\u0085' },
  { ...valid[1], text: '\u0000' }, { ...valid[1], text: 123 },
  { ...valid[2], key: 'Control' }, { ...valid[2], key: 'KEYCODE_HOME' },
  { ...valid[3], deltaY: 1001 }, { ...valid[3], deltaY: '2' },
  { ...valid[3], deltaY: 0.1 },
];

test('manual input allowlist matches the bounded typed OpenAPI request', () => {
  const doc = readContract();
  const check = schemaValidator(doc)(doc.components.schemas.BrowserInputRequest);
  assert.equal(doc.components.schemas.BrowserInputRequest['x-max-json-bytes'], 16384);
  for (const input of valid) {
    assert.deepEqual(browserInputParams(input), input);
    assert.equal(check(input), true, JSON.stringify(check.errors));
  }
  for (const input of invalid) {
    assert.throws(() => browserInputParams(input), ApiError);
    assert.equal(check(input), false, JSON.stringify(input));
  }
  for (const key of ['Enter', 'Tab', 'Backspace', 'Escape', 'PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']) {
    assert.deepEqual(browserInputParams({ driverId: 'bound', kind: 'key', key }), { driverId: 'bound', kind: 'key', key });
  }
});

test('session JSON exposes only normalized optional browser metadata', () => {
  const row = { id: randomUUID(), created_at: new Date().toISOString(), device_kind: 'browser',
    capabilities: ['webdriver', 'video'], device_metadata: { browserName: 'chromium', browserVersion: '131.0', browserProfile: 'desktop', privateToken: 'secret' } };
  const session = sessionJson(row);
  assert.equal(session.browserName, 'chromium');
  assert.equal(session.browserVersion, '131.0');
  assert.equal(session.browserProfile, 'desktop');
  assert.equal(Object.hasOwn(session, 'privateToken'), false);
  const absent = sessionJson({ ...row, device_metadata: {} });
  for (const key of ['browserName', 'browserVersion', 'browserProfile']) assert.equal(Object.hasOwn(absent, key), false);
});

test('session JSON preserves sub-second PostgreSQL lease deadlines for RPCs', t => {
  t.mock.method(Date, 'now', () => 1100);
  const session = sessionJson({ created_at: new Date(1050), lease_expires_at: new Date(1900) });
  assert.equal(session.createdAt, new Date(1050).toISOString());
  assert.equal(session.lastActivityAt, session.createdAt);
  assert.deepEqual(sessionCommandDeadline(session, 10_000), { timeoutMs: 800, deadlineAt: 1900 });
});

test('RPC timeout is positive and bounded by the earliest valid session deadline', t => {
  t.mock.method(Date, 'now', () => 1000);
  const session = { leaseExpiresAt: new Date(4000).toISOString(), expiresAt: new Date(5000).toISOString(), idleExpiresAt: new Date(3000).toISOString() } as Session;
  assert.deepEqual(sessionCommandDeadline(session, 10_000), { timeoutMs: 2000, deadlineAt: 3000 });
  assert.deepEqual(sessionCommandDeadline(session, 500), { timeoutMs: 500, deadlineAt: 1500 });
  assert.deepEqual(sessionCommandDeadline({} as Session, 10_000), { timeoutMs: 10_000, deadlineAt: 11_000 });
  for (const deadline of [1000, 999, 'invalid']) {
    assert.throws(() => sessionCommandDeadline({ ...session, leaseExpiresAt: typeof deadline === 'number' ? new Date(deadline).toISOString() : deadline }, 10_000),
      (error: any) => error.status === 409 && error.code === 'session_inactive');
  }
});

test('browser input checks ownership, permissions, leases, fixed fields and delayed replies', async t => {
  const f = await apiFixture();
  const validate = createContractValidator();
  const id = randomUUID();
  const owner = '11111111-1111-4111-8111-111111111111';
  const base = `/api/sessions/${id}/browser/input`;
  const calls: Array<{ action: string; params: Record<string, unknown> }> = [];
  let reply: Record<string, unknown> = { ok: true };
  let during: (() => Promise<unknown>) | undefined;
  async function login(data: typeof credentials) {
    const res = await fetch(f.url + '/api/login', { method: 'POST', headers: { origin: f.url, 'content-type': 'application/json' }, body: JSON.stringify(data) });
    assert.equal(res.status, 200); await res.arrayBuffer();
    return res.headers.get('set-cookie')!.split(';')[0]!;
  }
  async function request(cookie: string, body: unknown = valid[0], suffix = '', contentType = 'application/json') {
    return fetch(f.url + base + suffix, { method: 'POST', headers: { origin: f.url, 'content-type': contentType,
      ...(cookie.startsWith('token:') ? { authorization: 'Bearer ' + cookie.slice(6) } : { cookie }) }, body: JSON.stringify(body) });
  }
  async function check(cookie: string, expected: number, body: unknown = valid[0]) {
    const res = await request(cookie, body);
    const data = await res.json();
    assert.equal(res.status, expected, JSON.stringify(data));
    assert.doesNotMatch(JSON.stringify(data), /private-worker/);
    assert.deepEqual(validate({ method: 'POST', url: base, status: res.status, body: data,
      ...(expected === 200 ? { requestBody: body } : {}) }), []);
    return data as any;
  }
  try {
    let member = await login(memberCredentials);
    const admin = await login(credentials);
    const adminId = (await f.pool.query("SELECT id FROM users WHERE username=$1", [credentials.username])).rows[0].id;
    const permissions = (await f.pool.query("SELECT permissions FROM access_roles WHERE builtin='user'")).rows[0].permissions;
    const restore = async () => {
      await f.pool.query("UPDATE access_roles SET permissions=$1 WHERE builtin='user'", [permissions]);
      await f.pool.query("UPDATE sessions SET owner_user_id=$2,host_id='contract-node',device_kind='browser',device_id='browser-1',capabilities=ARRAY['webdriver','video'],state='running',lease_ttl_seconds=300,lease_expires_at=now()+interval '5 minutes',created_at=now(),last_activity_at=now() WHERE id=$1", [id, owner]);
    };
    f.context.policy.idleMinutes = 60;
    f.context.policy.maxHours = 24;
    await f.pool.query("INSERT INTO sessions(id,owner_user_id,host_id,profile_id,state,device_kind,device_id,capabilities) VALUES($1,$2,'contract-node','contract-profile','running','browser','browser-1',ARRAY['webdriver','video'])", [id, owner]);
    await restore();
    f.hub.command = async (host, session, action, params, timeout) => {
      assert.equal(host, 'contract-node'); assert.equal(session, id);
      assert.equal(action, 'browser-input'); assert.equal(timeout, 10_000);
      calls.push({ action, params });
      await during?.();
      return reply;
    };

    await t.test('owner/admin and bearer clients forward only fixed fields and require worker acknowledgement', async () => {
      await check('', 401);
      for (const body of valid) {
        await check(member, 200, body);
        assert.deepEqual(calls.at(-1), { action: 'browser-input', params: body });
      }
      await check(admin, 200);
      const token = await fetch(f.url + '/api/tokens', { method: 'POST', headers: { origin: f.url, cookie: member, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Manual browser' }) });
      assert.equal(token.status, 201);
      await check('token:' + (await token.json() as any).token, 200);
      const response = await request(member);
      assert.equal(response.headers.get('cache-control'), 'no-store'); await response.arrayBuffer();
      for (const value of [{}, { ok: false }, { ok: 'true' }, { ok: true, data: 'private-worker' }]) {
        reply = value; await check(member, 502);
      }
      reply = { ok: true };
    });

    await t.test('unowned sessions and even preexisting control grants never authorize input', async () => {
      await f.pool.query('UPDATE sessions SET owner_user_id=$2 WHERE id=$1', [id, adminId]);
      const share = randomUUID();
      await f.pool.query("INSERT INTO session_shares(id,session_id,created_by,token_hash,mode,expires_at) VALUES($1,$2,$3,'synthetic-browser-share','control',now()+interval '1 hour')", [share, id, adminId]);
      await f.pool.query("INSERT INTO session_share_grants(id,share_id,session_id,user_id,mode,expires_at) VALUES($1,$2,$3,$4,'control',now()+interval '1 hour')", [randomUUID(), share, id, owner]);
      const before = calls.length;
      await check(member, 404);
      assert.equal(calls.length, before);
      await restore();
    });

    await t.test('all three permissions are mandatory', async () => {
      const before = calls.length;
      for (const permission of ['sessions.control', 'sessions.files', 'sessions.console']) {
        await f.pool.query("UPDATE access_roles SET permissions=$1 WHERE builtin='user'", [permissions.filter((p: string) => p !== permission)]);
        await check(member, 403);
        await restore();
      }
      assert.equal(calls.length, before);
    });

    await t.test('strict original URL, JSON and 16 KiB wire bound reject malicious requests before dispatch', async () => {
      const before = calls.length;
      for (const body of invalid.filter(value => !(value && typeof value === 'object' && 'x' in value && value.x === Infinity))) await check(member, 400, body);
      for (const suffix of ['?target=host', '?', '/']) {
        const status = await new Promise<number | undefined>((resolve, reject) => {
          // Use the raw request target so an empty query still reaches the server.
          const req = httpRequest(f.url, {
            path: base + suffix, method: 'POST',
            headers: { origin: f.url, cookie: member, 'content-type': 'application/json' },
          }, res => { res.resume(); res.once('end', () => resolve(res.statusCode)); });
          req.once('error', reject);
          req.end(JSON.stringify(valid[0]));
        });
        assert.equal(status, 400, suffix);
      }
      for (const path of [base.replace('/browser/', '/%62rowser/'), base.replace(id, '%31' + id.slice(1))]) {
        const res = await fetch(f.url + path, { method: 'POST', headers: { origin: f.url, cookie: member, 'content-type': 'application/json' }, body: JSON.stringify(valid[0]) });
        assert.ok([400, 404].includes(res.status)); await res.arrayBuffer();
      }
      const nonJson = await request(member, valid[0], '', 'text/plain');
      assert.equal(nonJson.status, 400); await nonJson.arrayBuffer();
      await check(member, 413, { ...valid[1], text: 'x'.repeat(16384) });
      const whitespace = await fetch(f.url + base, { method: 'POST', headers: { origin: f.url, cookie: member, 'content-type': 'application/json' }, body: ' '.repeat(16384) + JSON.stringify(valid[0]) });
      assert.equal(whitespace.status, 413); await whitespace.arrayBuffer();
      assert.equal(calls.length, before);
    });

    await t.test('before and after dispatch enforce resource identity, capabilities, state and every deadline', async () => {
      const changes = ["device_kind='emulator'", "device_kind='ios-simulator'", "capabilities=ARRAY['webdriver']", "capabilities=ARRAY['video']", "state='starting'", "state='stopping'", "lease_expires_at=now()-interval '1 second'", "created_at=now()-interval '100 hours'", "last_activity_at=now()-interval '100 hours'"];
      for (const update of changes) {
        const before = calls.length;
        await f.pool.query(`UPDATE sessions SET ${update} WHERE id=$1`, [id]);
        await check(member, 409);
        assert.equal(calls.length, before);
        await restore();
        during = () => f.pool.query(`UPDATE sessions SET ${update} WHERE id=$1`, [id]);
        await check(member, 409);
        during = undefined; await restore();
      }
      during = () => f.pool.query("UPDATE sessions SET device_id='different' WHERE id=$1", [id]);
      await check(member, 409); during = undefined; await restore();
      during = () => f.pool.query('UPDATE sessions SET owner_user_id=$2 WHERE id=$1', [id, adminId]);
      await check(admin, 409); during = undefined; await restore();
      during = () => f.pool.query("UPDATE access_roles SET permissions=array_remove(permissions,'sessions.files') WHERE builtin='user'");
      await check(member, 403); during = undefined; await restore();
      during = () => f.pool.query('DELETE FROM browser_sessions WHERE user_id=$1', [owner]);
      await check(member, 401); during = undefined; member = await login(memberCredentials);
      const token = await fetch(f.url + '/api/tokens', { method: 'POST', headers: { origin: f.url, cookie: member, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Revocable browser' }) });
      const bearer = 'token:' + (await token.json() as any).token;
      during = () => f.pool.query('DELETE FROM api_tokens WHERE owner_user_id=$1', [owner]);
      await check(bearer, 401); during = undefined;
    });

    await t.test('unknown and mismatched errors are sanitized, only capability/offline mappings survive', async () => {
      for (const [error, status, code] of [
        [new Error('private-worker'), 502, 'browser_input_unavailable'],
        [new ApiError(409, 'driver_busy', 'private-worker'), 502, 'browser_input_unavailable'],
        [new ApiError(409, 'capability_unavailable', 'private-worker'), 409, 'capability_unavailable'],
        [new ApiError(409, 'device_capability_unavailable', 'private-worker'), 409, 'device_capability_unavailable'],
        [new ApiError(503, 'agent_offline', 'private-worker'), 503, 'agent_offline'],
        [new ApiError(503, 'capability_unavailable', 'private-worker'), 502, 'browser_input_unavailable'],
      ] as const) {
        during = async () => { throw error; };
        assert.equal((await check(member, status)).error.code, code);
      }
    });
  } finally { await f.close(); }
});

test('broker stamps browser-input deadlines without trusting params or changing Android commands', async () => {
  const hub = new AgentHub({} as Pool);
  const internal = hub as any;
  let payload: any;
  const ws = { readyState: 1, send(text: string) { payload = JSON.parse(text); } } as unknown as WebSocket;
  internal.agents.set('host', { hostId: 'host', ws, lastHeartbeat: Date.now() });
  try {
    for (const action of ['browser-input', 'input', 'input-open']) {
      const before = Date.now();
      const pending = hub.command('host', 'session', action, { deadlineAt: Number.MAX_SAFE_INTEGER }, 10_000);
      if (action === 'browser-input') {
        assert.ok(payload.deadlineAt >= before + 10_000 && payload.deadlineAt <= Date.now() + 10_000);
        assert.notEqual(payload.deadlineAt, payload.params.deadlineAt);
      } else assert.equal(Object.hasOwn(payload, 'deadlineAt'), false);
      await internal.onResultMessage(ws, { id: payload.id, ok: true, data: { ok: true } });
      await pending;
    }
  } finally { internal.agents.clear(); await hub.dispose(); }
});

test('broker preserves an absolute admission ceiling across dispatch latency and never sends already-expired work', async t => {
  let clock = 1000;
  t.mock.method(Date, 'now', () => clock);
  const hub = new AgentHub({} as Pool), internal = hub as any;
  const payloads: any[] = [];
  const ws = { readyState: 1, send(text: string) { payloads.push(JSON.parse(text)); }, terminate() {} } as unknown as WebSocket;
  internal.agents.set('host', { ws, hostId: 'host', lastHeartbeat: clock });
  try {
    for (const action of ['browser-input', 'webdriver']) {
      clock = 1100;
      const pending = hub.command('host', 'session', action, { deadlineAt: Number.MAX_SAFE_INTEGER }, 500, undefined, undefined, 1500);
      const payload = payloads.at(-1);
      assert.equal(payload.deadlineAt, 1500, 'dispatch latency must not move the ceiling to 1600');
      assert.equal(internal.pending.get(payload.id).timer._idleTimeout, 400);
      await internal.onResultMessage(ws, { id: payload.id, ok: true, data: {} }); await pending;
      const before = payloads.length;
      clock = 1500;
      await assert.rejects(hub.command('host', 'session', action, {}, 500, undefined, undefined, 1500),
        (error: any) => error.code === 'session_inactive');
      assert.equal(payloads.length, before);
    }
  } finally { await hub.dispose(); }
});

test('input and WebDriver RPCs cannot execute after an earlier lease, lifetime or idle deadline while in transit or queued at the worker', async () => {
  const { createBrowserAgentRuntime } = await import(new URL('../../agent/src/browser-agent-runtime.mjs', import.meta.url).href);
  const f = await apiFixture();
  const id = randomUUID();
  let clock = Date.now();
  let effects = 0;
  let admitted: Session;
  const sessions = new Map([[id, { ready: true, abort: new AbortController() }]]);
  const provider = { sessions, ops: {
    'browser-input': () => { effects++; return { ok: true }; },
    webdriver: () => { effects++; return { status: 200, body: { value: null } }; },
  }, async stop(sessionId: string) { sessions.delete(sessionId); } };
  const runtime = createBrowserAgentRuntime({ provider, config: { maxPending: 64 }, now: () => clock });
  const internal = f.hub as any;
  f.hub.command = AgentHub.prototype.command.bind(f.hub);
  let mode: 'immediate' | 'transit' | 'queued' = 'immediate';
  let workerError = '';
  let dispatchFailure: unknown;
  const payloads: any[] = [];
  const ws = { readyState: 1, terminate() {}, send(text: string) {
    try {
      const payload = JSON.parse(text);
      payloads.push(payload);
      const deadline = Math.min(...[admitted.leaseExpiresAt, admitted.expiresAt, admitted.idleExpiresAt]
        .filter((value): value is string => value != null).map(Date.parse));
      assert.ok(payload.deadlineAt > Date.now());
      assert.ok(payload.deadlineAt <= deadline, `${payload.deadlineAt} must not exceed admitted ${deadline}`);
      assert.ok(payload.deadlineAt - Date.now() <= 5000);
      clock = mode === 'transit' ? payload.deadlineAt : mode === 'queued' ? payload.deadlineAt - 1 : Date.now();
      const result = runtime.command(payload);
      if (mode === 'queued') clock = payload.deadlineAt;
      void result.then((data: Record<string, unknown>) => internal.onResultMessage(ws, { id: payload.id, ok: true, data }),
        (error: Error) => {
          workerError = error.message;
          return internal.onResultMessage(ws, { id: payload.id, ok: false, error: error.message });
        });
    } catch (error) { dispatchFailure = error; throw error; }
  } } as unknown as WebSocket;
  internal.agents.set('contract-node', { ws, hostId: 'contract-node', lastHeartbeat: Date.now() });
  try {
    f.context.policy.idleMinutes = 60; f.context.policy.maxHours = 24;
    await f.pool.query("INSERT INTO sessions(id,owner_user_id,host_id,profile_id,state,device_kind,device_id,capabilities) VALUES($1,'11111111-1111-4111-8111-111111111111','contract-node','contract-profile','running','browser','browser-deadline',ARRAY['webdriver','video'])", [id]);
    const login = await fetch(f.url + '/api/login', { method: 'POST', headers: { origin: f.url, 'content-type': 'application/json' }, body: JSON.stringify(memberCredentials) });
    assert.equal(login.status, 200); await login.arrayBuffer();
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    for (const action of ['browser-input', 'webdriver']) for (const deadline of ['lease', 'lifetime', 'idle']) {
      for (const execution of ['immediate', 'transit', 'queued'] as const) {
        await f.pool.query("UPDATE sessions SET lease_ttl_seconds=300,lease_expires_at=now()+interval '5 minutes',created_at=now(),last_activity_at=now() WHERE id=$1", [id]);
        const update = deadline === 'lease' ? "lease_expires_at=now()+interval '5 seconds'" : deadline === 'lifetime'
          ? "created_at=now()-interval '23 hours 59 minutes 55 seconds'" : "last_activity_at=now()-interval '59 minutes 55 seconds'";
        await f.pool.query(`UPDATE sessions SET ${update} WHERE id=$1`, [id]);
        admitted = withDeadlines(sessionJson((await f.pool.query('SELECT * FROM sessions WHERE id=$1', [id])).rows[0]), f.context.policy);
        mode = execution; workerError = '';
        const before = effects, count = payloads.length;
        const response = await fetch(f.url + `/api/sessions/${id}/` + (action === 'browser-input' ? 'browser/input' : 'webdriver/session/driver-1/url'), {
          method: 'POST', headers: { origin: f.url, cookie, 'content-type': 'application/json' },
          body: JSON.stringify(action === 'browser-input' ? valid[0] : { url: 'https://example.test/' }),
        });
        if (dispatchFailure) throw dispatchFailure;
        assert.equal(response.status, execution === 'immediate' ? 200 : 502, await response.text());
        assert.equal(payloads.length, count + 1, 'one bounded RPC must reach the worker');
        assert.equal(effects, before + (execution === 'immediate' ? 1 : 0), `${action} ${deadline} ${execution}`);
        if (execution !== 'immediate') assert.match(workerError, /browser_command_deadline/);
      }
    }
  } finally {
    await runtime.shutdown();
    await f.close();
  }
});
