import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { AgentHub } from '../src/agent.js';
import { apiFixture, credentials, memberCredentials } from './support/api-fixture.js';
import { listenHttp } from './support/listen-http.js';

async function until(check: () => boolean | Promise<boolean>, message: string, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!await check()) {
    assert.ok(Date.now() < deadline, message);
    await delay(10);
  }
}

test('browser agent connects real HTTP/auth/SQL leases to WebSocket RPC, provider and WebDriver gateway', { timeout: 45_000 }, async () => {
  // URL imports keep the sibling agent's JavaScript outside the server's TS module graph.
  const [{ createBrowserAgent }, { BrowserProvider }, { createBrowserWebDriverGateway }] = await Promise.all([
    import(new URL('../../agent/src/browser-agent.mjs', import.meta.url).href),
    import(new URL('../../agent/src/providers/browser.mjs', import.meta.url).href),
    import(new URL('../../agent/src/browser-webdriver.mjs', import.meta.url).href),
  ]);
  const f = await apiFixture();
  const hub: AgentHub = f.hub;
  hub.command = AgentHub.prototype.command.bind(hub);
  hub.hasAgent = AgentHub.prototype.hasAgent.bind(hub);
  hub.supportsNodePolicy = AgentHub.prototype.supportsNodePolicy.bind(hub);
  const screenshot = 'iVBORw0KGgo=';
  const elementKey = 'element-6066-11e4-a52e-4f735466cecf';
  const calls: Array<{ method: string; path: string; body: any }> = [];
  type Resource = { token: string; slotId: string };
  const resources = new Map<string, Resource>();
  const created: Resource[] = [];
  const removed: Resource[] = [];
  let backend: { id: string; url: string } | undefined;
  let driverSequence = 0;
  let holdStatus = false;
  let heldStatus = false;
  let statusCancelled = false;
  let releaseRemoval: (() => void) | undefined;
  let removalGate: Promise<void> | undefined;
  const driver = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
      const method = req.method!;
      const path = req.url!;
      calls.push({ method, path, body });
      res.setHeader('content-type', 'application/json');
      const send = (value: unknown, status = 200) => { res.statusCode = status; res.end(JSON.stringify({ value })); };
      if (method === 'GET' && path === '/status') {
        if (holdStatus) {
          heldStatus = true;
          res.once('close', () => { statusCancelled = true; });
          return;
        }
        send({ ready: true, message: 'Synthetic loopback driver' });
      } else if (method === 'POST' && path === '/session') {
        if (backend) { send({ error: 'session not created', message: 'Already active', stacktrace: '' }, 500); return; }
        backend = { id: `driver-${++driverSequence}`, url: 'about:blank' };
        send({ sessionId: backend.id, capabilities: { browserName: 'chrome' } });
      } else if (!backend || !path.startsWith(`/session/${backend.id}/`)) {
        send({ error: 'invalid session id', message: 'Unknown backend', stacktrace: '' }, 404);
      } else {
        const suffix = path.slice(`/session/${backend.id}`.length);
        if (suffix === '/url' && method === 'POST') { backend.url = body.url; send(null); }
        else if (suffix === '/url' && method === 'GET') send(backend.url);
        else if (suffix === '/title' && method === 'GET') send('Loopback contract page');
        else if (suffix === '/screenshot' && method === 'GET') send(screenshot);
        else if (suffix === '/element' && method === 'POST') send({ [elementKey]: 'element-1' });
        else if (suffix === '/element/element-1/click' && method === 'POST') send(null);
        else if (suffix === '/actions' && ['POST', 'DELETE'].includes(method)) send(null);
        else send({ error: 'unknown command', message: 'Not implemented by fake', stacktrace: '' }, 404);
      }
    } catch {
      res.statusCode = 500;
      res.end(JSON.stringify({ value: { error: 'unknown error', message: 'Fake driver failed', stacktrace: '' } }));
    }
  });
  let agent: { start(): Promise<void>; stop(): Promise<{ exitCode: number }>; connected: boolean } | undefined;
  try {
    await listenHttp(driver);
    const address = driver.address();
    assert.ok(address && typeof address !== 'string');
    const endpoint = `http://127.0.0.1:${address.port}`;
    // Only the Docker boundary is replaced. Discovery preserves worker identity labels.
    const runtime = {
      async discover() {
        const labelled = [...resources.values()];
        return { containers: labelled.map(resource => ({ ...resource, id: `container-${resource.token}`, running: true })),
          networks: labelled.map(resource => ({ ...resource, id: `network-${resource.token}` })) };
      },
      async create(resource: Resource, { signal }: { signal: AbortSignal }) {
        signal.throwIfAborted();
        assert.equal(resources.size, 0, 'A reused slot must have no previous worker');
        assert.equal(backend, undefined, 'A new worker must have a fresh driver');
        const labelled = { token: resource.token, slotId: resource.slotId };
        resources.set(resource.token, labelled);
        created.push(labelled);
        return { endpoint };
      },
      async waitReady(url: string, { signal }: { signal: AbortSignal }) {
        assert.equal(url, endpoint);
        const response = await fetch(url + '/status', { signal });
        assert.equal(response.status, 200);
        assert.equal((await response.json() as any).value.ready, true);
      },
      async remove(resource: Resource) {
        await removalGate;
        assert.equal(resources.get(resource.token)?.slotId, resource.slotId);
        resources.delete(resource.token);
        removed.push({ token: resource.token, slotId: resource.slotId });
        backend = undefined;
      },
    };
    const provider = new BrowserProvider({ slots: 1, runtime,
      request: createBrowserWebDriverGateway({ timeoutMs: 10_000 }) });
    assert.equal(f.context.config.bootstrapAgentId, 'contract-node');
    agent = await createBrowserAgent({ provider, config: {
      brokerUrl: f.url.replace(/^http:/, 'ws:') + '/agent/connect',
      token: f.context.config.agentToken, agentId: 'contract-node', name: 'Contract Browser Node',
      slots: 1, maxPending: 64, heartbeatMs: 50, maintenanceMs: 25,
      reconnectMs: 25, disconnectGraceMs: 1000, registrationTimeoutMs: 2000, shutdownTimeoutMs: 3000,
    }, logger: { warn() {}, error() {} } });
    await agent!.start();

    async function request(method: string, path: string, cookie = '', body?: unknown, client = 'manual') {
      const response = await fetch(f.url + path, { method, signal: AbortSignal.timeout(10_000),
        headers: { origin: f.url, cookie, 'content-type': 'application/json', 'X-RDF-WebDriver-Client': client },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: response.status, body: await response.json() as any };
    }
    async function login(data: typeof credentials) {
      const response = await fetch(f.url + '/api/login', { method: 'POST',
        headers: { origin: f.url, 'content-type': 'application/json' }, body: JSON.stringify(data),
        signal: AbortSignal.timeout(10_000) });
      assert.equal(response.status, 200, await response.text());
      const cookie = response.headers.get('set-cookie');
      assert.ok(cookie);
      return cookie.split(';')[0]!;
    }
    const admin = await login(credentials);
    const member = await login(memberCredentials);
    async function inventory(state: string) {
      const response = await request('GET', '/api/hosts', admin);
      assert.equal(response.status, 200);
      const host = response.body.hosts.find((item: any) => item.id === 'contract-node');
      return agent!.connected && host?.status === 'online' && host.slots === 0 &&
        host.providers.some((item: any) => item.kind === 'browser' && item.status === 'ready') &&
        host.devices.some((item: any) => item.kind === 'browser' && item.id === 'chromium-1' && item.state === state);
    }
    await until(() => inventory('free'), 'Authenticated browser inventory did not reach HTTP/SQL');
    const host = (await f.pool.query("SELECT slots,provider_capabilities FROM hosts WHERE id='contract-node'")).rows[0];
    assert.equal(host.slots, 0);
    assert.deepEqual(host.provider_capabilities.browser, ['webdriver']);

    async function rent() {
      const response = await request('POST', '/api/sessions', admin,
        { hostId: 'contract-node', deviceKind: 'browser', deviceId: 'chromium-1', leaseTtlSeconds: 300 });
      assert.equal(response.status, 202, JSON.stringify(response.body));
      const id = response.body.session.id as string;
      assert.match(id, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
      await until(async () => (await f.pool.query('SELECT state FROM sessions WHERE id=$1', [id])).rows[0]?.state === 'running',
        'Real start RPC did not transition the SQL lease to running');
      const row = (await f.pool.query('SELECT device_kind,device_id,capabilities,lease_expires_at FROM sessions WHERE id=$1', [id])).rows[0];
      assert.equal(row.device_kind, 'browser');
      assert.equal(row.device_id, 'chromium-1');
      assert.deepEqual(row.capabilities, ['webdriver']);
      assert.ok(new Date(row.lease_expires_at).getTime() > Date.now());
      return id;
    }
    async function wd(id: string, method: string, suffix: string, expected: number, body?: unknown, client = 'manual', cookie = admin) {
      const response = await request(method, `/api/sessions/${id}/webdriver${suffix}`, cookie, body, client);
      assert.equal(response.status, expected, JSON.stringify(response.body));
      return response.body.value;
    }
    async function stop(id: string, hold = false) {
      if (hold) removalGate = new Promise<void>(resolve => { releaseRemoval = resolve; });
      const response = await request('DELETE', '/api/sessions/' + id, admin);
      assert.equal(response.status, 202, JSON.stringify(response.body));
      assert.equal(response.body.released, false);
      if (hold) {
        await until(() => provider.sessions.get(id)?.cleanupPending === true, 'Stop RPC did not reach BrowserProvider');
        assert.equal((await f.pool.query('SELECT state FROM sessions WHERE id=$1', [id])).rows[0]?.state, 'stopping');
        assert.equal(resources.size, 1, 'Worker must remain reserved while removal is pending');
        assert.equal((await f.pool.query('SELECT ended_at FROM rental_history WHERE session_id=$1', [id])).rows[0]?.ended_at, null);
        releaseRemoval!();
      }
      await until(async () => (await f.pool.query('SELECT id FROM sessions WHERE id=$1', [id])).rows.length === 0,
        'Stop RPC did not release the SQL lease');
      assert.equal(resources.size, 0);
      assert.equal(provider.sessions.size, 0);
      assert.equal(backend, undefined);
      const history = (await f.pool.query('SELECT started_at,ended_at,final_state FROM rental_history WHERE session_id=$1', [id])).rows[0];
      assert.ok(history?.started_at);
      assert.ok(history.ended_at);
      assert.equal(history.final_state, 'stopping');
      assert.equal((await f.pool.query('SELECT session_id FROM host_slots WHERE session_id=$1', [id])).rows.length, 0);
      await until(() => inventory('free'), 'Browser slot was not advertised free after verified cleanup');
    }

    const first = await rent();
    assert.deepEqual(await wd(first, 'GET', '/status', 200),
      { ready: true, message: 'Browser WebDriver', farmController: null });
    const capabilities = { capabilities: { alwaysMatch: { browserName: 'chrome' } } };
    const firstDriver = await wd(first, 'POST', '', 200, capabilities);
    assert.equal(firstDriver.sessionId, 'driver-1');
    assert.deepEqual(firstDriver.capabilities, { browserName: 'chrome' });
    const base = '/session/' + firstDriver.sessionId;
    assert.equal(await wd(first, 'POST', base + '/url', 200, { url: 'https://example.test/contract' }), null);
    assert.equal(await wd(first, 'GET', base + '/url', 200), 'https://example.test/contract');
    assert.equal(await wd(first, 'GET', base + '/title', 200), 'Loopback contract page');
    assert.equal(await wd(first, 'GET', base + '/screenshot', 200), screenshot);
    assert.deepEqual(await wd(first, 'POST', base + '/element', 200, { using: 'css selector', value: 'button' }), { [elementKey]: 'element-1' });
    await wd(first, 'POST', base + '/element/element-1/click', 200, {});
    await wd(first, 'POST', base + '/actions', 200, { actions: [{ type: 'key', id: 'keyboard', actions: [
      { type: 'keyDown', value: 'a' }, { type: 'keyUp', value: 'a' },
    ] }] });
    await wd(first, 'DELETE', base + '/actions', 200);
    assert.deepEqual(await wd(first, 'GET', '/status', 200), { ready: false, message: 'Browser WebDriver',
      farmController: 'manual', farmSessionId: firstDriver.sessionId });
    const beforeDenied = calls.length;
    await wd(first, 'POST', '', 502, capabilities, 'automation');
    await wd(first, 'GET', base + '/screenshot', 502, undefined, 'automation');
    await wd(first, 'GET', '/status', 404, undefined, 'manual', member);
    assert.equal(calls.length, beforeDenied, 'Controller/ownership failures must not reach the driver');

    // The gateway timeout is 10 s. A short broker deadline must cancel its real HTTP
    // exchange much sooner, not merely expire the broker's pending reply timer.
    holdStatus = true;
    const deadlineStart = Date.now();
    const expired = assert.rejects(hub.command('contract-node', first, 'webdriver',
      { method: 'GET', path: '/status', client: 'manual' }, 750));
    await until(() => heldStatus, 'Deadline probe did not reach the actual gateway/HTTP driver');
    await expired;
    await until(() => statusCancelled, 'Broker deadlineAt was not forwarded to the gateway', 2000);
    assert.ok(Date.now() - deadlineStart < 4000, 'Gateway must use broker deadline, not its own 10 s timeout');
    holdStatus = false;
    await wd(first, 'GET', '/status', 200);
    await stop(first, true);

    const second = await rent();
    assert.notEqual(second, first);
    assert.equal(created.length, 2);
    assert.equal(created[0]!.slotId, created[1]!.slotId);
    assert.notEqual(created[0]!.token, created[1]!.token, 'Resource tokens must change even when the loopback port is reused');
    assert.deepEqual(await wd(second, 'GET', '/status', 200, undefined, 'automation'),
      { ready: true, message: 'Browser WebDriver', farmController: null });
    const secondDriver = await wd(second, 'POST', '', 200, capabilities, 'automation');
    assert.equal(secondDriver.sessionId, 'driver-2');
    const beforeStale = calls.length;
    await wd(second, 'GET', base + '/title', 502, undefined, 'automation');
    assert.equal(calls.length, beforeStale, 'Old backend IDs must never reach a replacement worker');
    assert.equal(await wd(second, 'GET', `/session/${secondDriver.sessionId}/url`, 200, undefined, 'automation'), 'about:blank');
    await stop(second);
    assert.deepEqual(removed, created);
    assert.equal((await agent!.stop()).exitCode, 0);
    assert.equal(agent!.connected, false);
  } finally {
    releaseRemoval?.();
    try { await agent?.stop(); }
    finally {
      driver.closeAllConnections();
      try { await new Promise<void>((resolve, reject) => driver.close(error => error ? reject(error) : resolve())); }
      finally { await f.close(); }
    }
  }
});
