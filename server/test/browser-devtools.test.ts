import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import type { Pool } from 'pg';
import { AgentHub } from '../src/agent.js';
import { launchSession } from '../src/session-launch.js';
import { loadConfig } from '../src/config.js';
import { ApiError, isAllowedOrigin } from '../src/http-common.js';
import { browserDevTools, devtoolsTargets, DEVTOOLS_MAX_MESSAGE } from '../src/browser-devtools.js';
import { revokeAccessConnections } from '../src/access-connections.js';
import { apiFixture, credentials, memberCredentials } from './support/api-fixture.js';

const origin = 'https://debugger.example.invalid:8444';
const settle = () => new Promise(resolve => setTimeout(resolve, 25));
async function until(check: () => boolean) {
  for (let i = 0; i < 100 && !check(); i++) await settle();
  assert.ok(check());
}

test('isolated DevTools origin is HTTPS, distinct, and never a general farm CORS origin', () => {
  const env = { DATABASE_URL: 'postgres://example.invalid/test', AGENT_TOKEN: 'a'.repeat(32), BOOTSTRAP_AGENT_ID: 'node',
    LOCAL_ADMIN_USERNAME: 'admin', LOCAL_ADMIN_PASSWORD: 'synthetic-password', PUBLIC_URL: 'https://farm.example.invalid:8443' };
  const config = loadConfig(env);
  assert.equal(config.devtoolsOrigin, 'https://farm.example.invalid:8444');
  assert.equal(config.allowedOrigins.has(config.devtoolsOrigin!), false);
  for (const DEVTOOLS_ORIGIN of [env.PUBLIC_URL, 'http://debugger.invalid', 'https://u:p@debugger.invalid',
    'https://debugger.invalid/path', 'https://debugger.invalid/?x=1', 'https://debugger.invalid/#x'])
    assert.throws(() => loadConfig({ ...env, DEVTOOLS_ORIGIN }));
  config.allowedOrigins.add(config.devtoolsOrigin!);
  assert.equal(isAllowedOrigin({ headers: { origin: config.devtoolsOrigin } } as any, config), false);
  assert.equal(loadConfig({ ...env, PUBLIC_URL: 'http://localhost:5173' }).devtoolsOrigin, 'https://localhost:8444');
});

test('target projection bounds identity/title and removes private endpoints without changing CDP authority', () => {
  assert.deepEqual(devtoolsTargets({ driverId: 'manual', targets: [{ id: 'target', type: 'page', title: 'Target',
    webSocketDebuggerUrl: 'ws://private.invalid:9222/', url: 'https://secret.invalid/?token=private' }] }, 'manual'),
  [{ id: 'target', type: 'page', title: 'Target' }]);
  for (const value of [null, [{ id: '../target', type: 'page', title: '' }],
    [{ id: 'target', type: 'page', title: 'x'.repeat(513) }], [{ id: 'target', type: 'page', title: '\u0000' }],
    Array.from({ length: 65 }, (_, i) => ({ id: 't' + i, type: 'page', title: '' })),
    [{ id: 'target', type: 'page', title: '' }, { id: 'target', type: 'page', title: '' }]])
    assert.throws(() => devtoolsTargets({ driverId: 'manual', targets: value }, 'manual'), ApiError);
  assert.throws(() => devtoolsTargets({ driverId: 'other', targets: [] }, 'manual'), ApiError);
  assert.deepEqual(devtoolsTargets({ driverId: 'manual', targets: [{ id: 'page.1', type: 'page', title: '' }] }, 'manual'), [{ id: 'page.1', type: 'page', title: '' }]);
  for (const extra of [{ id: 'page..1' }, { type: 'service_worker' }])
    assert.throws(() => devtoolsTargets({ driverId: 'manual', targets: [{ id: 'page.1', type: 'page', title: '', ...extra }] }, 'manual'), ApiError);
});

test('hub binds DevTools pushes and cleanup to the exact live agent generation and bounds escaped envelopes', async () => {
  const hub = new AgentHub({ query: async () => ({ rows: [] }) } as unknown as Pool);
  const internal = hub as any;
  const events: any[] = [], sent: string[] = [], closed: number[] = [];
  const socket = () => ({ readyState: WebSocket.OPEN, bufferedAmount: 0,
    send(value: string) { sent.push(value); }, close(code: number) { closed.push(code); }, terminate() {} });
  const first = { ws: socket(), hostId: 'host', generation: 'first', lastHeartbeat: Date.now() };
  const second = { ws: socket(), hostId: 'host', generation: 'second', lastHeartbeat: Date.now() };
  const packet = { type: 'devtools-data', sessionId: randomUUID(), channelId: randomUUID(), data: '{"id":1}' };
  hub.onDevTools(value => events.push(value));
  try {
    internal.agents.set('host', first);
    assert.equal(hub.agentGeneration('host'), 'first');
    await internal.onAgentMessage(first.ws, 'host', packet, () => {});
    assert.equal(events.at(-1).generation, 'first');
    internal.agents.set('host', second);
    const count = events.length;
    await internal.onAgentMessage(first.ws, 'host', packet, () => {});
    assert.equal(events.length, count);
    await internal.onAgentMessage(second.ws, 'host', packet, () => {});
    assert.equal(events.at(-1).generation, 'second');
    await internal.onAgentMessage(second.ws, 'host', { ...packet, data: 'x'.repeat(DEVTOOLS_MAX_MESSAGE + 1) }, () => {});
    assert.equal(closed.at(-1), 1009);
    second.ws.bufferedAmount = 18 * 1024 * 1024;
    await assert.rejects(hub.command('host', packet.sessionId, 'devtools-send', { data: 'x' }, 1000), /backpressure/);
    assert.deepEqual(sent, []);
    second.ws.bufferedAmount = 0;
    await internal.agentClosed(second);
    assert.equal(events.at(-1).type, 'devtools-agent-closed');
    assert.equal(events.at(-1).generation, 'second');
    assert.equal(hub.agentGeneration('host'), undefined);
  } finally { await hub.dispose(); }
});

test('DevTools HTTP and WS use one-use lease/manual/generation authority with immediate revocation', async t => {
  const f = await apiFixture();
  f.context.config.devtoolsOrigin = origin;
  const id = randomUUID(), other = randomUUID();
  const owner = '11111111-1111-4111-8111-111111111111';
  const base = `/api/sessions/${id}/devtools`;
  const sockets: WebSocket[] = [];
  const calls: Array<{ action: string; params: Record<string, unknown> }> = [];
  let generation = 'generation-1', manualDriver = 'manual-1', mode = 'manual', activeChannel = '';
  let during: (() => Promise<void>) | undefined;
  f.hub.agentGeneration = () => generation;
  f.hub.command = async (_host, sessionId, action, params, timeout, _input, signal, deadline) => {
    calls.push({ action, params });
    assert.equal(sessionId, id);
    assert.ok(timeout! > 0 && timeout! <= 10_000);
    if (action !== 'devtools-close') assert.ok(deadline! > Date.now() && deadline! <= Date.now() + 10_000);
    if (action === 'devtools-targets' || action === 'devtools-open') {
      if (mode !== 'manual' || params.driverId !== manualDriver) throw Error('private upstream error');
    }
    if (during) { const invoke = during; during = undefined; await invoke(); }
    if (signal?.aborted) throw signal.reason;
    if (action === 'devtools-targets') return { driverId: manualDriver,
      targets: [{ id: 'page-1', type: 'page', title: 'Synthetic page', webSocketDebuggerUrl: 'ws://private.invalid/' }] };
    if (action === 'devtools-open') { activeChannel = String(params.channelId); return { opened: true }; }
    if (action === 'devtools-send') { assert.equal(params.channelId, activeChannel); return { accepted: true }; }
    if (action === 'devtools-close') return { closed: true };
    assert.fail('Unexpected DevTools action');
  };
  const emit = (event: Record<string, unknown>) => {
    for (const listener of (f.hub as any).devtoolsListeners) listener({ hostId: 'contract-node', generation, sessionId: id,
      channelId: activeChannel, ...event });
  };
  async function login(data: typeof credentials) {
    const response = await fetch(f.url + '/api/login', { method: 'POST', headers: { origin: f.url, 'content-type': 'application/json' }, body: JSON.stringify(data) });
    assert.equal(response.status, 200); await response.arrayBuffer();
    return response.headers.get('set-cookie')!.split(';')[0]!;
  }
  async function mint(cookie: string, extra: Record<string, unknown> = {}, sessionId = id) {
    return fetch(f.url + `/api/sessions/${sessionId}/devtools/tickets`, { method: 'POST',
      headers: { cookie, origin: f.url, 'content-type': 'application/json' },
      body: JSON.stringify({ driverId: manualDriver, targetId: 'page-1', ...extra }) });
  }
  async function ticket(cookie: string) {
    const response = await mint(cookie); assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const value = await response.json();
    assert.equal(value.wsPath, base); assert.equal(value.devtoolsOrigin, origin);
    assert.match(value.ticket, /^[A-Za-z0-9_-]{43}$/);
    return value;
  }
  function socket(value: any, suppliedOrigin = origin, path = base) {
    // The isolated reverse proxy deliberately strips Cookie/Authorization.
    const ws = new WebSocket(f.url.replace('http:', 'ws:') + path + '?ticket=' + value.ticket, { headers: { origin: suppliedOrigin } });
    sockets.push(ws); ws.on('error', () => {}); return ws;
  }
  async function denied(value: any, suppliedOrigin = origin, path = base) {
    const ws = socket(value, suppliedOrigin, path);
    const [, response] = await once(ws, 'unexpected-response');
    assert.equal(response.statusCode, 403); response.resume(); ws.terminate();
  }
  async function connect(cookie: string) {
    const ws = socket(await ticket(cookie)); await once(ws, 'open');
    await until(() => calls.at(-1)?.action === 'devtools-open'); await settle();
    return ws;
  }
  async function close(ws: WebSocket) {
    if (ws.readyState === WebSocket.CLOSED) return;
    const closed = once(ws, 'close'); ws.close(); await closed; await settle();
  }
  try {
    const cookie = await login(memberCredentials), admin = await login(credentials);
    await f.pool.query("INSERT INTO sessions(id,owner_user_id,host_id,profile_id,state,device_kind,device_id,capabilities,lease_ttl_seconds,lease_expires_at) VALUES($1,$2,'contract-node','contract-profile','running','browser','browser-1',ARRAY['webdriver','video','devtools'],600,now()+interval '10 minutes')", [id, owner]);
    const permissions = (await f.pool.query("SELECT permissions FROM access_roles WHERE builtin='user'")).rows[0].permissions;

    await t.test('fresh page metadata neither creates a browser nor exposes debugger addresses', async () => {
      const response = await fetch(f.url + base + '/targets?driverId=' + manualDriver, { headers: { cookie } });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { driverId: manualDriver, targets: [{ id: 'page-1', type: 'page', title: 'Synthetic page' }], devtoolsOrigin: origin });
      assert.ok(calls.every(call => call.action === 'devtools-targets'));
    });
    await t.test('all three permissions, exact owner and manual mode are required', async () => {
      await f.pool.query("UPDATE sessions SET capabilities=ARRAY['webdriver','video'] WHERE id=$1", [id]);
      const legacy = await mint(cookie); assert.equal(legacy.status, 503); await legacy.arrayBuffer();
      await f.pool.query("UPDATE sessions SET capabilities=ARRAY['webdriver','video','devtools'] WHERE id=$1", [id]);
      for (const permission of ['sessions.control', 'sessions.files', 'sessions.console']) {
        await f.pool.query("UPDATE access_roles SET permissions=$1 WHERE builtin='user'", [permissions.filter((value: string) => value !== permission)]);
        const response = await mint(cookie); assert.equal(response.status, 403); await response.arrayBuffer();
      }
      await f.pool.query("UPDATE access_roles SET permissions=$1 WHERE builtin='user'", [permissions]);
      await f.pool.query("UPDATE sessions SET owner_user_id=(SELECT id FROM users WHERE username=$2) WHERE id=$1", [id, credentials.username]);
      const foreign = await mint(cookie); assert.equal(foreign.status, 404); await foreign.arrayBuffer();
      const managed = await mint(admin); assert.equal(managed.status, 200); await managed.arrayBuffer();
      await f.pool.query('UPDATE sessions SET owner_user_id=$2 WHERE id=$1', [id, owner]);
      mode = 'automation'; const automated = await mint(cookie); assert.equal(automated.status, 502); assert.ok(!(await automated.text()).includes('private upstream'));
      mode = 'manual';
    });
    await t.test('tickets select only current targets, reject arbitrary addresses and never extend HTTP access to isolated origin', async () => {
      for (const extra of [{ targetId: 'other' }, { targetId: 'ws://host:9222' }, { url: 'ws://host:9222' }, { driverId: 'other' }]) {
        const response = await mint(cookie, extra); assert.ok([400, 404, 502].includes(response.status)); await response.arrayBuffer();
      }
      for (const method of ['GET', 'POST']) {
        const response = await fetch(f.url + (method === 'GET' ? '/api/me' : base + '/tickets'), { method,
          headers: { cookie, origin, 'content-type': 'application/json' }, ...(method === 'POST' ? { body: '{}' } : {}) });
        assert.equal(response.status, 403); assert.equal(response.headers.get('access-control-allow-origin'), null); await response.arrayBuffer();
      }
    });
    await t.test('ticket is single use, bound to exact origin/lease and cannot survive generation replacement', async () => {
      let value = await ticket(cookie); await denied(value, f.url); // Origin mismatch does not expose a credential to an unexpected frontend.
      await denied(value, origin, `/api/sessions/${other}/devtools`);
      await denied(value);
      value = await ticket(cookie); generation = 'generation-2'; await denied(value);
      value = await ticket(cookie);
      const ws = socket(value); await once(ws, 'open'); await until(() => calls.at(-1)?.action === 'devtools-open');
      await denied(value); await close(ws);
    });
    await t.test('expired ticket and delayed permission change fail before channel creation', async () => {
      const value = await ticket(cookie);
      const now = Date.now; Date.now = () => now() + 31_000;
      try { await denied(value); } finally { Date.now = now; }
      const count = calls.filter(value => value.action === 'devtools-open').length;
      during = async () => { await f.pool.query("UPDATE access_roles SET permissions=$1 WHERE builtin='user'", [permissions.filter((value: string) => value !== 'sessions.console')]); };
      const response = await mint(cookie); assert.equal(response.status, 403); await response.arrayBuffer();
      assert.equal(calls.filter(value => value.action === 'devtools-open').length, count);
      await f.pool.query("UPDATE access_roles SET permissions=$1 WHERE builtin='user'", [permissions]);
    });
    await t.test('a ticket cannot attach after the lease resource changes', async () => {
      const value = await ticket(cookie), before = calls.filter(value => value.action === 'devtools-open').length;
      await f.pool.query("UPDATE sessions SET device_id='replacement' WHERE id=$1", [id]);
      await denied(value);
      assert.equal(calls.filter(value => value.action === 'devtools-open').length, before);
      await f.pool.query("UPDATE sessions SET device_id='browser-1' WHERE id=$1", [id]);
    });
    await t.test('raw CDP relay has no wrapper, ignores foreign generation/session/channel, and serializes commands', async () => {
      const ws = await connect(cookie); const replies: string[] = [];
      ws.on('message', raw => replies.push(raw.toString()));
      emit({ type: 'devtools-data', generation: 'foreign', data: '{"id":99}' });
      emit({ type: 'devtools-data', sessionId: other, data: '{"id":98}' });
      emit({ type: 'devtools-data', channelId: randomUUID(), data: '{"id":97}' });
      emit({ type: 'devtools-data', data: '{"id":1,"result":{}}' });
      await until(() => replies.length === 1); assert.deepEqual(replies, ['{"id":1,"result":{}}']);
      const before = calls.length;
      ws.send('{"id":1,"method":"Runtime.enable"}'); ws.send('{"id":2,"method":"DOM.getDocument"}');
      await until(() => calls.slice(before).filter(value => value.action === 'devtools-send').length === 2);
      assert.deepEqual(calls.slice(before).filter(value => value.action === 'devtools-send').map(value => JSON.parse(String(value.params.data)).id), [1, 2]);
      await close(ws);
    });
    await t.test('revocation closes active channel and invalidates unconsumed tickets immediately', async () => {
      const value = await ticket(cookie); revokeAccessConnections([owner]); await denied(value);
      const ws = await connect(cookie); const closed = once(ws, 'close'); revokeAccessConnections([owner]); await closed;
      await until(() => calls.at(-1)?.action === 'devtools-close');
    });
    await t.test('revocation during a queued command prevents later dispatch and ignores late completions', async () => {
      const ws = await connect(cookie);
      let entered!: () => void, release!: () => void;
      const start = new Promise<void>(resolve => { entered = resolve; });
      const held = new Promise<void>(resolve => { release = resolve; });
      during = async () => { entered(); await held; };
      const before = calls.filter(value => value.action === 'devtools-send').length;
      ws.send('{"id":1,"method":"Runtime.enable"}'); await start;
      ws.send('{"id":2,"method":"Debugger.enable"}');
      const closed = once(ws, 'close'); revokeAccessConnections([owner]); await closed;
      release(); await settle(); await settle();
      assert.equal(calls.filter(value => value.action === 'devtools-send').length, before + 1);
    });
    await t.test('queued CDP bytes are bounded while an earlier RPC is blocked', async () => {
      const ws = await connect(cookie);
      let entered!: () => void, release!: () => void;
      const start = new Promise<void>(resolve => { entered = resolve; });
      const held = new Promise<void>(resolve => { release = resolve; });
      during = async () => { entered(); await held; };
      const frame = JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: 'x'.repeat(6_000_000) } });
      ws.send(frame); await start;
      const closed = once(ws, 'close'); ws.send(frame); ws.send(frame); await closed;
      release(); await until(() => (browserDevTools(f.context) as any).pendingBytes === 0);
    });
    await t.test('stalled authorization fails closed before dispatch, and a late lookup cannot reopen', async () => {
      const ws = await connect(cookie), original = f.context.auth.authenticate;
      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      const before = calls.filter(value => value.action === 'devtools-send').length;
      f.context.auth.authenticate = async (...args) => { await held; return original.apply(f.context.auth, args); };
      try {
        const closed = once(ws, 'close'); ws.send('{"id":1,"method":"Runtime.enable"}'); await closed;
      } finally { f.context.auth.authenticate = original; release(); }
      await settle();
      assert.equal(calls.filter(value => value.action === 'devtools-send').length, before);
    });
    await t.test('the original lease deadline closes the relay without awaiting periodic SQL authorization', async () => {
      await f.pool.query("UPDATE sessions SET lease_expires_at=now()+interval '800 milliseconds' WHERE id=$1", [id]);
      try {
        const ws = await connect(cookie), started = Date.now();
        await once(ws, 'close'); assert.ok(Date.now() - started < 1500);
      } finally {
        await f.pool.query("UPDATE sessions SET lease_expires_at=now()+interval '10 minutes' WHERE id=$1", [id]);
      }
    });
    await t.test('lease close, manual target retirement and agent disconnect close channels without reopening', async () => {
      for (const stop of [() => f.hub.closeSessionChannels(id), () => emit({ type: 'devtools-closed' }),
        () => emit({ type: 'devtools-agent-closed' })]) {
        const ws = await connect(cookie), closed = once(ws, 'close'); stop(); await closed; await settle();
      }
      const value = await ticket(cookie); manualDriver = 'manual-2';
      const ws = socket(value); await once(ws, 'open'); await once(ws, 'close');
      assert.equal(calls.filter(call => call.action === 'start' || call.action === 'webdriver').length, 0);
    });
    await t.test('binary, malformed JSON and oversized frames fail closed, without forwarding commands', async () => {
      for (const payload of [Buffer.from('binary'), '{bad', JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: 'x'.repeat(DEVTOOLS_MAX_MESSAGE) } })]) {
        const ws = await connect(cookie), count = calls.filter(value => value.action === 'devtools-send').length;
        const closed = once(ws, 'close'); ws.send(payload); await closed;
        assert.equal(calls.filter(value => value.action === 'devtools-send').length, count);
      }
    });
    await t.test('verified startup metadata replaces the inventory snapshot and never assumes old worker DevTools support', async () => {
      const original = f.hub.command;
      try {
        for (const verified of [false, true]) {
          const starting = randomUUID();
          await f.pool.query("INSERT INTO sessions(id,owner_user_id,host_id,profile_id,state,device_kind,device_id,capabilities) VALUES($1,$2,'contract-node','contract-profile','starting','browser',$3,$4)",
            [starting, owner, 'startup-' + starting, verified ? ['webdriver', 'video'] : ['webdriver', 'video', 'devtools']]);
          f.hub.command = async (_host, requestedId, action) => {
            assert.equal(requestedId, starting); assert.equal(action, 'start');
            return { ready: true, capabilities: verified ? ['webdriver', 'video', 'devtools'] : ['webdriver', 'video'] };
          };
          await launchSession(f.context, starting, 'contract-node', { kind: 'browser' });
          const stored = (await f.pool.query('SELECT state,capabilities FROM sessions WHERE id=$1', [starting])).rows[0];
          assert.equal(stored.state, 'running'); assert.equal(stored.capabilities.includes('devtools'), verified);
        }
      } finally { f.hub.command = original; }
    });
  } finally {
    browserDevTools(f.context).dispose();
    for (const ws of sockets) ws.terminate();
    await f.close();
  }
});
