import test from 'node:test';
import assert from 'node:assert/strict';
import { apiFixture, credentials, memberCredentials } from './support/api-fixture.js';
import { isWebDriverCommand } from '../src/routes/webdriver-routes.js';
import { AgentHub } from '../src/agent.js';
import { parseActiveSessions } from '../src/agent-report.js';
import type { Pool } from 'pg';
import type WebSocket from 'ws';
import { randomUUID } from 'node:crypto';
import { createContractValidator, readContract, schemaValidator } from './support/openapi-contract.mjs';
import { ApiError, hostJson } from '../src/http-common.js';
import { createSession } from '../src/session-create.js';

const validateContract = createContractValidator();

test('WebDriver OpenAPI describes aliases, command bodies and W3C/error envelopes', () => {
  const doc = readContract();
  const base = '/api/sessions/{id}/webdriver';
  for (const [path, methods] of [[base, ['get', 'post']], [base + '/{command}', ['get', 'post', 'delete']]] as const) {
    for (const method of methods) assert.ok(doc.paths[path][method]);
  }
  const compile = schemaValidator(doc);
  const request = compile(doc.components.schemas.WebDriverRequest);
  assert.equal(request({ capabilities: {} }), true);
  assert.equal(request([]), false);
  const reply = compile(doc.components.schemas.WebDriverResponse);
  for (const value of [null, 'text', [], {}, true]) assert.equal(reply({ value }), true);
  assert.equal(reply({}), false);
  assert.equal(doc.components.schemas.WebDriverRequest['x-max-json-bytes'], 2 * 1024 * 1024);
  assert.equal(doc.components.schemas.WebDriverResponse['x-max-json-bytes'], 6 * 1024 * 1024);
  const status = compile(doc.components.schemas.WebDriverStatusValue);
  for (const farmController of [null, 'manual', 'automation']) {
    assert.equal(status({ ready: true, message: 'Ready', farmController, farmSessionId: 'driver-1' }), true);
  }
  assert.equal(status({ ready: true, message: 'Ready', farmController: 'admin' }), false);
  for (const path of [base, base + '/{command}']) {
    assert.ok(doc.paths[path].parameters.some((parameter: any) => parameter.$ref === '#/components/parameters/WebDriverClient'));
  }
  assert.deepEqual(doc.components.parameters.WebDriverClient.schema, { type: 'string', enum: ['manual', 'automation'], default: 'automation' });
});

test('WebDriver allowlist rejects extensions, traversal, other verbs and server administration', () => {
  for (const [method, path] of [
    ['GET', '/status'], ['POST', '/session'], ['DELETE', '/session/remote-1'],
    ['GET', '/session/remote-1/title'], ['POST', '/session/remote-1/url'],
    ['POST', '/session/remote-1/execute/sync'], ['POST', '/session/remote-1/element/element-1/click'],
    ['GET', '/session/remote-1/element/element-1/screenshot'],
    ['POST', '/session/remote-1/element/f.X.d.Y.e.Z/click'],
    ['GET', '/session/remote-1/element/' + 'a'.repeat(256) + '/text'],
    ['POST', '/session/remote-1/shadow/f.X.d.Y.e.Z/elements'],
  ]) assert.equal(isWebDriverCommand(method!, path!), true, `${method} ${path}`);
  for (const [method, path] of [
    ['GET', '/sessions'], ['POST', '/shutdown'], ['GET', '/session'], ['HEAD', '/status'],
    ['PUT', '/session/a/url'], ['POST', '/session/a/appium/device/execute_driver'],
    ['GET', '/session/a/../../status'], ['GET', '/session/a/url?target=elsewhere'],
    ['GET', 'https://elsewhere/status'], ['POST', '/session/a/se/file'],
    ['GET', '/session/a/element/' + 'a'.repeat(257) + '/text'],
    ['POST', '/session/a/shadow/' + 'a'.repeat(257) + '/elements'],
    ['GET', '/session/a/element/../text'], ['GET', '/session/a/element/./text'],
    ['GET', '/session/' + 'a'.repeat(257) + '/title'],
    ['GET', '/session/a/cookie/' + 'a'.repeat(1024)],
  ]) assert.equal(isWebDriverCommand(method!, path!), false, `${method} ${path}`);
  const prefix = '/session/a/cookie/';
  assert.equal(isWebDriverCommand('GET', prefix + 'a'.repeat(1024 - prefix.length)), true);
  assert.equal(isWebDriverCommand('GET', prefix + 'a'.repeat(1025 - prefix.length)), false);
  assert.equal(isWebDriverCommand('GET', '/session/' + 'a'.repeat(256) + '/element/' + 'b'.repeat(256) + '/text'), true);
});

test('inventory WebDriver API enforces ownership, permissions, leases, W3C bounds and reply revalidation', async t => {
  const f = await apiFixture();
  f.context.policy.idleMinutes = 60;
  f.context.policy.maxHours = 24;
  const calls: Array<{ host: string; session: string; action: string; params: Record<string, unknown> }> = [];
  let duringCommand: (() => Promise<unknown>) | undefined;
  let reply: Record<string, unknown> = { status: 200, body: { value: { ready: true } } };
  const memberId = '11111111-1111-4111-8111-111111111111';
  async function login(data: typeof credentials) {
    const response = await fetch(f.url + '/api/login', { method: 'POST',
      headers: { origin: f.url, 'content-type': 'application/json' }, body: JSON.stringify(data) });
    assert.equal(response.status, 200);
    await response.arrayBuffer();
    return response.headers.get('set-cookie')!.split(';')[0]!;
  }
  async function request(method: string, path: string, cookie = '', body?: unknown, contentType = 'application/json', client?: string) {
    return fetch(f.url + path, { method, headers: { origin: f.url, ...(cookie.startsWith('token:') ? { authorization: 'Bearer ' + cookie.slice(6) } : cookie ? { cookie } : {}), 'content-type': contentType, ...(client === undefined ? {} : { 'X-RDF-WebDriver-Client': client }) },
      ...(body === undefined ? {} : { body: contentType === 'application/json' ? JSON.stringify(body) : String(body) }) });
  }
  async function check(method: string, path: string, cookie: string, expected: number, body?: unknown, client?: string) {
    const response = await request(method, path, cookie, body, 'application/json', client);
    const text = await response.text();
    assert.equal(response.status, expected, text);
    if (expected !== 200) assert.doesNotMatch(text, /private-device-reply/);
    if (['GET', 'POST', 'DELETE'].includes(method) && !(method === 'DELETE' && path.endsWith('/webdriver'))) {
      assert.deepEqual(validateContract({ method, url: path, status: response.status, body: JSON.parse(text),
        ...(expected === 200 && method === 'POST' ? { requestBody: body } : {}) }), []);
    }
    return text;
  }
  async function create(kind: string, deviceId: string, cookie: string) {
    const response = await request('POST', '/api/sessions', cookie, { hostId: 'contract-node', deviceKind: kind, deviceId, leaseTtlSeconds: 300 });
    const data = await response.json() as any;
    assert.equal(response.status, 202, JSON.stringify(data));
    for (let attempt = 0; attempt < 100; attempt++) {
      const row = (await f.pool.query('SELECT state FROM sessions WHERE id=$1', [data.session.id])).rows[0];
      if (row.state === 'running') return data.session.id as string;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail('Resource startup did not complete');
  }
  try {
    let member = await login(memberCredentials);
    const admin = await login(credentials);
    const permissions = (await f.pool.query("SELECT permissions FROM access_roles WHERE builtin='user'")).rows[0].permissions;
    await f.pool.query('UPDATE hosts SET devices=$1,provider_status=$2,provider_capabilities=$3 WHERE id=$4', [
      JSON.stringify(['browser', 'ios-simulator'].flatMap(kind => ['one', 'two'].map(id => ({ kind, id: kind + id, state: 'free', capabilities: ['webdriver'] })))),
      JSON.stringify([{ kind: 'browser', platform: 'web', status: 'ready' }, { kind: 'ios-simulator', platform: 'ios', status: 'ready' }]),
      JSON.stringify({ browser: ['webdriver'], 'ios-simulator': ['webdriver'] }), 'contract-node',
    ]);
    f.hub.command = async (host, session, action, params, timeoutMs) => {
      calls.push({ host, session, action, params });
      if (action === 'start') return { ready: true, capabilities: ['webdriver'] };
      assert.equal(action, 'webdriver');
      assert.equal(timeoutMs, 190_000);
      await duringCommand?.();
      return reply;
    };
    const id = await create('browser', 'browserone', member);
    const ios = await create('ios-simulator', 'ios-simulatorone', member);
    const other = await create('browser', 'browsertwo', admin);
    const base = '/api/sessions/' + id + '/webdriver';

    await t.test('owner/admin only, including base path and shared sessions', async () => {
      const before = calls.length;
      await check('GET', base, '', 401);
      await check('GET', '/api/sessions/' + other + '/webdriver/status', member, 404);
      await f.pool.query("INSERT INTO session_shares(id,session_id,created_by,token_hash,mode,expires_at) SELECT '77777777-7777-4777-8777-777777777777',id,owner_user_id,'synthetic-share','control',now()+interval '1 hour' FROM sessions WHERE id=$1", [other]);
      await f.pool.query("INSERT INTO session_share_grants(id,share_id,session_id,user_id,mode,expires_at) VALUES('88888888-8888-4888-8888-888888888888','77777777-7777-4777-8777-777777777777',$1,$2,'control',now()+interval '1 hour')", [other, memberId]);
      await check('GET', '/api/sessions/' + other + '/webdriver/status', member, 404);
      assert.equal(calls.length, before);
      await check('GET', base, member, 200);
      assert.deepEqual(calls.at(-1), { host: 'contract-node', session: id, action: 'webdriver', params: { client: 'automation', method: 'GET', path: '/status' } });
      await check('GET', base + '/status', admin, 200);
      await check('GET', '/api/sessions/' + ios + '/webdriver/status', member, 200);
      await check('POST', base, member, 200, { capabilities: { alwaysMatch: { browserName: 'chrome' } } });
      assert.equal(calls.at(-1)!.params.path, '/session');
      await check('POST', base + '/session/remote-1/url', member, 200, { url: 'https://example.test/' });
      assert.deepEqual(calls.at(-1)!.params, { client: 'automation', method: 'POST', path: '/session/remote-1/url', body: { url: 'https://example.test/' } });
    });

    await t.test('manual UI and bearer clients forward only validated coordination hints', async () => {
      const preflight = await fetch(f.url + base, { method: 'OPTIONS', headers: { origin: f.url,
        'access-control-request-method': 'GET', 'access-control-request-headers': 'X-RDF-WebDriver-Client,Authorization' } });
      assert.equal(preflight.status, 204);
      assert.match(preflight.headers.get('access-control-allow-headers')!, /X-RDF-WebDriver-Client/);
      const tokenResponse = await request('POST', '/api/tokens', member, { name: 'Browser automation' });
      assert.equal(tokenResponse.status, 201);
      const token = 'token:' + (await tokenResponse.json() as any).token;
      for (const auth of [member, token]) for (const client of ['manual', 'automation']) {
        for (const controller of [null, 'manual', 'automation']) {
          reply = { status: 200, body: { value: { ready: true, message: 'Ready', farmController: controller,
            ...(controller ? { farmSessionId: 'bound-driver' } : {}) } } };
          const response = await request('GET', base + '/status', auth, undefined, 'application/json', client);
          assert.equal(response.status, 200);
          assert.deepEqual(await response.json(), reply.body);
          assert.equal(calls.at(-1)!.params.client, client);
        }
        const response = await request('POST', base + '/session/bound-driver/element/f.X.d.Y.e.Z/click', auth, {}, 'application/json', client);
        assert.equal(response.status, 200); await response.arrayBuffer();
        assert.deepEqual(calls.at(-1)!.params, { client, method: 'POST', path: '/session/bound-driver/element/f.X.d.Y.e.Z/click', body: {} });
      }
      const before = calls.length;
      for (const client of ['', 'Manual', 'admin', 'manual, automation']) {
        const response = await request('GET', base, member, undefined, 'application/json', client);
        assert.equal(response.status, 400); await response.arrayBuffer();
      }
      for (const [auth, path, status] of [['', base, 401], [member, '/api/sessions/' + other + '/webdriver', 404]] as const) {
        const response = await request('GET', path, auth, undefined, 'application/json', 'manual');
        assert.equal(response.status, status); await response.arrayBuffer();
      }
      await f.pool.query("UPDATE sessions SET lease_expires_at=now()-interval '1 second' WHERE id=$1", [id]);
      const expired = await request('GET', base, token, undefined, 'application/json', 'manual');
      assert.equal(expired.status, 409); await expired.arrayBuffer();
      await f.pool.query("UPDATE sessions SET lease_expires_at=now()+interval '5 minutes' WHERE id=$1", [id]);
      assert.equal(calls.length, before);
    });

    await t.test('reject unsafe paths, non-JSON and oversized JSON without forwarding', async () => {
      const before = calls.length;
      for (const [method, suffix] of [['GET', '/status?endpoint=http://elsewhere'], ['GET', '/%73tatus'], ['GET', '/sessions'], ['POST', '/session/a/appium/device/shell'], ['PUT', '/session/a/url'], ['DELETE', '']]) {
        await check(method!, base + suffix, member, 400, method === 'POST' ? {} : undefined);
      }
      const binary = await request('POST', base + '/session', member, 'binary', 'application/octet-stream');
      assert.equal(binary.status, 400); await binary.arrayBuffer();
      await check('POST', base + '/session', member, 413, { payload: 'x'.repeat(2 * 1024 * 1024) });
      assert.equal(calls.length, before);
      await check('POST', base + '/session/a/execute/sync', member, 200, { script: 'x'.repeat(1024 * 1024 + 1), args: [] });
      const max = 2 * 1024 * 1024;
      await check('POST', base + '/session/a/execute/sync', member, 200, { script: 'x'.repeat(max - Buffer.byteLength(JSON.stringify({ script: '', args: [] }))), args: [] });
      const ordinary = await request('POST', '/api/tokens', member, { name: 'x'.repeat(1024 * 1024) });
      assert.equal(ordinary.status, 413); await ordinary.arrayBuffer();
    });

    await t.test('all three managed automation permissions are required', async () => {
      for (const permission of ['sessions.control', 'sessions.files', 'sessions.console']) {
        await f.pool.query("UPDATE access_roles SET permissions=$1 WHERE builtin='user'", [permissions.filter((p: string) => p !== permission)]);
        const before = calls.length;
        await check('GET', base + '/status', member, 403);
        await check('GET', base + '/status', member, 403, undefined, 'manual');
        assert.equal(calls.length, before);
        await f.pool.query("UPDATE access_roles SET permissions=$1 WHERE builtin='user'", [permissions]);
      }
    });

    await t.test('never enable WebDriver on Android or without a capability or active lease', async () => {
      const before = calls.length;
      for (const update of ["device_kind='usb-android'", "device_kind='emulator'", "capabilities='{}'", "state='starting'", "lease_expires_at=now()-interval '1 second'", "created_at=now()-interval '100 hours'", "last_activity_at=now()-interval '100 hours'"]) {
        await f.pool.query(`UPDATE sessions SET ${update} WHERE id=$1`, [id]);
        await check('GET', base + '/status', member, 409);
        await f.pool.query("UPDATE sessions SET device_kind='browser',capabilities=ARRAY['webdriver'],state='running',lease_expires_at=now()+interval '5 minutes',created_at=now(),last_activity_at=now() WHERE id=$1", [id]);
      }
      assert.equal(calls.length, before);
    });

    await t.test('pending replies cannot outlive revocation or session changes', async () => {
      for (const client of ['manual', 'automation']) for (const mode of ['permission', 'login', 'stop', 'expiry', 'lifetime', 'idle', 'capability', 'owner', 'token'] as const) {
        let cookie = member;
        if (mode === 'token') {
          const response = await request('POST', '/api/tokens', member, { name: 'WebDriver revocation' });
          assert.equal(response.status, 201);
          const data = await response.json() as any;
          cookie = 'token:' + data.token;
        }
        duringCommand = async () => {
          if (mode === 'permission') await f.pool.query("UPDATE access_roles SET permissions=array_remove(permissions,'sessions.files') WHERE builtin='user'");
          if (mode === 'login') await f.pool.query('DELETE FROM browser_sessions WHERE user_id=$1', [memberId]);
          if (mode === 'stop') await f.pool.query("UPDATE sessions SET state='stopping' WHERE id=$1", [id]);
          if (mode === 'expiry') await f.pool.query("UPDATE sessions SET lease_expires_at=now()-interval '1 second' WHERE id=$1", [id]);
          if (mode === 'lifetime') await f.pool.query("UPDATE sessions SET created_at=now()-interval '100 hours' WHERE id=$1", [id]);
          if (mode === 'idle') await f.pool.query("UPDATE sessions SET last_activity_at=now()-interval '100 hours' WHERE id=$1", [id]);
          if (mode === 'token') await f.pool.query('DELETE FROM api_tokens WHERE owner_user_id=$1', [memberId]);
          if (mode === 'capability') await f.pool.query("UPDATE sessions SET capabilities='{}' WHERE id=$1", [id]);
          if (mode === 'owner') await f.pool.query('UPDATE sessions SET owner_user_id=(SELECT owner_user_id FROM sessions WHERE id=$2) WHERE id=$1', [id, other]);
        };
        reply = { status: 200, body: { value: 'private-device-reply' } };
        await check('GET', base + '/status', cookie, { permission: 403, login: 401, stop: 409, expiry: 409, lifetime: 409, idle: 409, capability: 409, owner: 404, token: 401 }[mode], undefined, client);
        duringCommand = undefined;
        await f.pool.query("UPDATE access_roles SET permissions=$1 WHERE builtin='user'", [permissions]);
        await f.pool.query("UPDATE sessions SET owner_user_id=$2,state='running',capabilities=ARRAY['webdriver'],lease_expires_at=now()+interval '5 minutes',created_at=now(),last_activity_at=now() WHERE id=$1", [id, memberId]);
        if (mode === 'login') member = await login(memberCredentials);
      }
    });

    await t.test('validate and bound JSON replies, preserve valid W3C error status', async () => {
      for (const invalid of [{ status: 302, body: 'redirect' }, { status: 302, body: { value: 'redirect' } }, { status: 204, body: { value: null } }, { status: 200, body: {} }, { status: 200, body: [] }, { status: '200', body: {} }, { status: 99, body: {} }, { status: 600, body: { value: null } }, { status: 200, body: { value: 'x'.repeat(6 * 1024 * 1024) } }, { status: 200, body: { value: '\u044f'.repeat(3 * 1024 * 1024) } }]) {
        reply = invalid;
        await check('GET', base + '/status', member, 502);
      }
      reply = { status: 404, body: { value: { error: 'invalid session id', message: 'missing', stacktrace: '' } } };
      const response = await request('GET', base + '/session/remote-1/title', member);
      assert.equal(response.status, 404);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.deepEqual(await response.json(), reply.body);
      assert.deepEqual(validateContract({ method: 'GET', url: base + '/session/remote-1/title', status: 404, body: reply.body }), []);
      for (const status of [400, 409, 500, 599]) {
        reply = { status, body: { value: { error: 'unknown error', message: 'Rejected', stacktrace: '' } } };
        await check('GET', base + '/session/remote-1/title', member, status);
      }
    });

    await t.test('screenshots preserve base64 through the exact 6 MiB envelope boundary', async () => {
      const max = 6 * 1024 * 1024;
      const overhead = Buffer.byteLength(JSON.stringify({ value: '' }));
      for (const suffix of ['/screenshot', '/element/f.X.d.Y.e.Z/screenshot']) {
        reply = { status: 200, body: { value: 'A'.repeat(max - overhead) } };
        const response = await request('GET', base + '/session/remote-1' + suffix, member);
        assert.equal(response.status, 200);
        assert.equal(Buffer.byteLength(await response.text()), max);
        reply = { status: 200, body: { value: 'A'.repeat(max - overhead + 1) } };
        await check('GET', base + '/session/remote-1' + suffix, member, 502);
      }
    });

    await t.test('agent failures never disclose provider error details', async () => {
      duringCommand = async () => { throw new Error('private-device-reply /host/private/path credential'); };
      await check('GET', base + '/status', member, 502);
      duringCommand = undefined;
    });

    await t.test('only allowlisted broker errors preserve status and always replace exception messages', async () => {
      for (const [error, status, code] of [
        [new ApiError(409, 'device_capability_unavailable', 'private-device-reply'), 409, 'device_capability_unavailable'],
        [new ApiError(409, 'capability_unavailable', 'private-device-reply'), 409, 'capability_unavailable'],
        [new ApiError(503, 'agent_offline', 'private-device-reply'), 503, 'agent_offline'],
        [new ApiError(500, 'agent_offline', 'private-device-reply'), 502, 'webdriver_unavailable'],
        [new ApiError(409, 'agent_offline', 'private-device-reply'), 502, 'webdriver_unavailable'],
        [new ApiError(503, 'capability_unavailable', 'private-device-reply'), 502, 'webdriver_unavailable'],
        [new ApiError(409, 'arbitrary', 'private-device-reply'), 502, 'webdriver_unavailable'],
        [Object.assign(new Error('private-device-reply'), { status: 503, code: 'agent_offline' }), 502, 'webdriver_unavailable'],
      ] as const) {
        duringCommand = async () => { throw error; };
        const text = await check('GET', base + '/status', member, status, undefined, 'manual');
        assert.equal(JSON.parse(text).error.code, code);
        assert.ok(JSON.parse(text).error.message);
      }
      duringCommand = undefined;
    });

    await t.test('reservation and busy inventory use provider-local resource identities', async () => {
      await f.pool.query('UPDATE hosts SET devices=devices || $1::jsonb WHERE id=$2', [
        JSON.stringify(['browser', 'ios-simulator'].map(kind => ({ kind, id: 'shared-resource', state: 'free', capabilities: ['webdriver'] }))), 'contract-node',
      ]);
      await create('browser', 'shared-resource', admin);
      const response = await request('GET', '/api/hosts', admin);
      assert.equal(response.status, 200);
      const data = await response.json() as any;
      const devices = data.hosts.find((host: any) => host.id === 'contract-node').devices.filter((device: any) => device.id === 'shared-resource');
      assert.deepEqual(devices.map((device: any) => [device.kind, device.state]), [['browser', 'busy'], ['ios-simulator', 'free']]);
      await create('ios-simulator', 'shared-resource', admin);
    });
  } finally { await f.close(); }
});

test('broker dispatch owns WebDriver execution deadlines and leaves Android wire messages unchanged', async () => {
  const hub = new AgentHub({} as Pool);
  const internal = hub as any;
  let payload: any;
  const ws = { readyState: 1, send(text: string) { payload = JSON.parse(text); } } as unknown as WebSocket;
  internal.agents.set('host', { hostId: 'host', ws, lastHeartbeat: Date.now() });
  try {
    for (const [action, timeoutMs] of [['webdriver', 190_000], ['webdriver', 1000], ['shell', 190_000]] as const) {
      const params = { method: 'GET', path: '/status', deadlineAt: Number.MAX_SAFE_INTEGER };
      const before = Date.now();
      const pending = hub.command('host', 'session', action, params, timeoutMs);
      const after = Date.now();
      if (action === 'webdriver') {
        assert.ok(Number.isSafeInteger(payload.deadlineAt));
        assert.ok(payload.deadlineAt >= before + timeoutMs);
        assert.ok(payload.deadlineAt <= after + timeoutMs);
        assert.notEqual(payload.deadlineAt, params.deadlineAt);
      } else assert.deepEqual(Object.keys(payload).sort(), ['action', 'id', 'params', 'sessionId', 'type']);
      assert.deepEqual(payload.params, params);
      await internal.onResultMessage(ws, { id: payload.id, ok: true, data: {} });
      await pending;
    }
  } finally { internal.agents.clear(); await hub.dispose(); }
});

test('resource recovery accepts explicit ready WebDriver without relaxing Android boot checks', async () => {
  const hub = new AgentHub({} as Pool);
  const internal = hub as any;
  const ws = {};
  const link = { hostId: 'host', ws };
  internal.agents.set('host', link);
  let count = 0;
  const recovered = internal.pending.request({ action: 'start', sessionId: '11111111-1111-4111-8111-111111111111', hostId: 'host', ws }, 5000, () => {}).then((result: any) => {
    assert.equal(result.ready, true);
    assert.equal(result.containerId, undefined);
    count++;
  });
  const session = '11111111-1111-4111-8111-111111111111';
  const report = parseActiveSessions([{ sessionId: session, ready: true, capabilities: ['webdriver'] }]).get(session)!;
  try {
    internal.completeRecoveredStart(link, session, report, 'emulator');
    internal.completeRecoveredStart(link, session, report, 'usb-android');
    internal.completeRecoveredStart(link, session, { ...report, ready: false }, 'ios-simulator');
    internal.completeRecoveredStart(link, session, { ...report, details: { capabilities: [] } }, 'browser');
    assert.equal(count, 0);
    internal.completeRecoveredStart(link, session, report, 'ios-simulator');
    await recovered;
    assert.equal(count, 1);
  } finally { internal.agents.clear(); await hub.dispose(); }
});

test('agent capability unavailable aliases reuse the existing public error without provider details', async () => {
  const hub = new AgentHub({} as Pool);
  const internal = hub as any;
  const ws = {};
  try {
    for (const code of ['device_capability_unavailable', 'capability_unavailable']) {
      let requestId!: string;
      const result = internal.pending.request({ action: 'webdriver', sessionId: 'session', hostId: 'host', ws }, 5000,
        (id: string) => { requestId = id; });
      const checked = assert.rejects(result, (error: any) => {
        assert.equal(error.status, 409);
        assert.equal(error.code, 'device_capability_unavailable');
        assert.doesNotMatch(error.message, /private provider details/);
        return true;
      });
      await internal.onResultMessage(ws, { id: requestId, ok: false, code, error: 'private provider details' });
      await checked;
    }
  } finally { await hub.dispose(); }
});

test('zero-slot browser hello retains host metrics and explicit providers prevent Android allocation', async () => {
  const f = await apiFixture();
  const hub = new AgentHub(f.pool);
  const ws = { readyState: 1, send() {}, close() { assert.fail('valid zero-slot hello rejected'); }, terminate() {} } as unknown as WebSocket;
  const internal = hub as any;
  const providers = [{ kind: 'browser', platform: 'web', status: 'ready', capabilities: ['webdriver'], devices: [] }];
  const metrics = { cpuCores: 8, memoryTotalMb: 16384, cpuUsagePercent: 0, cpuSampleSeconds: 10,
    agentRuntime: 'process', environmentType: 'bare-metal', architecture: 'x64', agentVersion: '0.1.0' };
  try {
    for (const type of ['hello', 'heartbeat']) {
      await internal.onAgentMessage(ws, 'contract-node', { type, hostId: 'contract-node', name: 'Browser Node', slots: 0, metrics: { ...metrics, injected: 'discard' }, providers }, () => {});
      const row = (await f.pool.query("SELECT * FROM hosts WHERE id='contract-node'")).rows[0];
      assert.equal(row.slots, 0);
      assert.deepEqual(hostJson(row).metrics, metrics);
    }
    // Even operator/default node settings that expose slots must not turn a browser host into Android capacity.
    await f.pool.query("UPDATE hosts SET slots=2,manual_slots=2 WHERE id='contract-node'");
    const user = { id: '11111111-1111-4111-8111-111111111111', role: 'user' };
    for (const report of [providers, [...providers, { kind: 'emulator', platform: 'android', status: 'unavailable' }]]) {
      await f.pool.query("UPDATE hosts SET provider_status=$1 WHERE id='contract-node'", [JSON.stringify(report)]);
      await assert.rejects(createSession(f.context, user, { hostId: 'contract-node', profileId: 'contract-profile' }), { code: 'provider_unavailable' });
      assert.equal((await f.pool.query('SELECT count(*)::integer AS n FROM sessions')).rows[0].n, 0);
      assert.equal(f.hub.launches.length, 0);
    }
    // Legacy agents without provider reports remain schedulable.
    await f.pool.query("UPDATE hosts SET provider_status='[]' WHERE id='contract-node'");
    const id = await createSession(f.context, user, { hostId: 'contract-node', profileId: 'contract-profile' });
    for (let attempt = 0; attempt < 100 && !f.hub.launches.length; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(f.hub.launches.length, 1);
    assert.ok(id);
  } finally { await hub.dispose(); await f.close(); }
});

test('browser allocation failures keep reservations until successful cleanup and permit retry afterward', async () => {
  const f = await apiFixture();
  let rejectCleanup!: () => void;
  let cleanupStarted!: () => void;
  let cleanup: Promise<Record<string, unknown>>;
  try {
    const login = await fetch(f.url + '/api/login', { method: 'POST', headers: { origin: f.url, 'content-type': 'application/json' }, body: JSON.stringify(memberCredentials) });
    assert.equal(login.status, 200); await login.arrayBuffer();
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    await f.pool.query("UPDATE hosts SET devices=$1,provider_status=$2,provider_capabilities=$3 WHERE id='contract-node'", [
      JSON.stringify([{ kind: 'browser', id: 'chromium-1', state: 'free', capabilities: ['webdriver'] }]),
      JSON.stringify([{ kind: 'browser', platform: 'web', status: 'ready' }]), JSON.stringify({ browser: ['webdriver'] }),
    ]);
    const allocate = () => fetch(f.url + '/api/sessions', { method: 'POST', headers: { origin: f.url, cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ hostId: 'contract-node', deviceKind: 'browser', deviceId: 'chromium-1', leaseTtlSeconds: 300 }) });
    for (const start of ['reject', 'not-ready', 'missing-capability']) {
      const started = new Promise<void>(resolve => { cleanupStarted = resolve; });
      cleanup = new Promise<Record<string, unknown>>((_resolve, reject) => { rejectCleanup = () => reject(new Error('synthetic cleanup unavailable')); });
      f.hub.command = async (_host, _id, action) => {
        if (action === 'start') {
          if (start === 'reject') throw new Error('private provider allocation failed');
          return { ready: start !== 'not-ready', capabilities: start === 'missing-capability' ? [] : ['webdriver'] };
        }
        assert.equal(action, 'kill');
        cleanupStarted();
        return cleanup;
      };
      const response = await allocate();
      assert.equal(response.status, 202);
      const id = (await response.json() as any).session.id;
      await started;
      assert.equal((await f.pool.query('SELECT state FROM sessions WHERE id=$1', [id])).rows[0].state, 'stopping');
      const busy = await allocate();
      assert.equal(busy.status, 409); await busy.arrayBuffer();
      rejectCleanup();
      for (let attempt = 0; attempt < 100; attempt++) {
        const logs = await f.pool.query("SELECT id FROM service_logs WHERE session_id=$1 AND code='session.cleanup_deferred'", [id]);
        if (logs.rows.length) break;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.equal((await f.pool.query('SELECT state FROM sessions WHERE id=$1', [id])).rows[0].state, 'stopping');
      f.hub.command = async () => ({});
      f.hub.stopSession('contract-node', id, true);
      for (let attempt = 0; attempt < 100; attempt++) {
        if (!(await f.pool.query('SELECT id FROM sessions WHERE id=$1', [id])).rows.length) break;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.equal((await f.pool.query('SELECT id FROM sessions WHERE id=$1', [id])).rows.length, 0);
    }
  } finally { await f.close(); }
});

test('running resources that lose readiness retain their reservation until teardown is acknowledged', async () => {
  const f = await apiFixture();
  const hub = new AgentHub(f.pool);
  const ws = { readyState: 1, send() {}, close() {}, terminate() {} } as unknown as WebSocket;
  const internal = hub as any;
  const stops: string[] = [];
  hub.stopSession = (_host, id, force) => { assert.equal(force, true); stops.push(id); };
  try {
    for (const kind of ['browser', 'ios-simulator']) for (const type of ['hello', 'heartbeat']) {
      const id = randomUUID();
      await f.pool.query("INSERT INTO sessions(id,owner_user_id,host_id,profile_id,state,device_kind,device_id,capabilities) VALUES($1,'11111111-1111-4111-8111-111111111111','contract-node','contract-profile','running',$2,$3,ARRAY['webdriver'])", [id, kind, id]);
      await internal.onAgentMessage(ws, 'contract-node', { type: 'hello', hostId: 'contract-node', name: 'Contract Node', slots: 2, metrics: {} }, () => {});
      await internal.onAgentMessage(ws, 'contract-node', { type, hostId: 'contract-node', name: 'Contract Node', slots: 2, metrics: {}, activeSessions: [{ sessionId: id, ready: false, capabilities: ['webdriver'] }] }, () => {});
      assert.equal((await f.pool.query('SELECT state FROM sessions WHERE id=$1', [id])).rows[0].state, 'stopping');
      assert.ok(stops.includes(id));
    }
  } finally { await hub.dispose(); await f.close(); }
});

test('hello and heartbeat recover only ready resource reports without a container', async () => {
  const f = await apiFixture();
  const hub = new AgentHub(f.pool);
  const ws = { readyState: 1, send() {}, close() {}, terminate() {} } as unknown as WebSocket;
  const receive = hub as unknown as {
    onAgentMessage(ws: WebSocket, host: string, message: Record<string, unknown>, setLink: () => void): Promise<void>;
  };
  try {
    for (const kind of ['browser', 'ios-simulator']) for (const completedOn of ['hello', 'heartbeat']) {
      const id = randomUUID();
      await f.pool.query("INSERT INTO sessions(id,owner_user_id,host_id,profile_id,state,device_kind,device_id,capabilities,startup_deadline_at) VALUES($1,'11111111-1111-4111-8111-111111111111','contract-node','contract-profile','starting',$2,$3,ARRAY['webdriver'],now()+interval '5 minutes')", [id, kind, id]);
      const report = { sessionId: id, ready: false, capabilities: ['webdriver'] };
      const announce = (type: string, active: Record<string, unknown>) => receive.onAgentMessage(ws, 'contract-node', {
        type, hostId: 'contract-node', name: 'Contract Node', slots: 2, metrics: {}, activeSessions: [active],
      }, () => {});
      await announce('hello', report);
      assert.equal((await f.pool.query('SELECT state FROM sessions WHERE id=$1', [id])).rows[0].state, 'starting');
      await announce(completedOn, { ...report, ready: true });
      const row = (await f.pool.query('SELECT state,container_id FROM sessions WHERE id=$1', [id])).rows[0];
      assert.deepEqual(row, { state: 'running', container_id: null });
    }
  } finally { await hub.dispose(); await f.close(); }
});
