import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import WebSocket from 'ws';
import { AgentHub } from '../src/agent.js';
import { apiFixture, credentials, memberCredentials } from './support/api-fixture.js';
import { browserVideoWorker } from './support/browser-video-worker.js';

async function until(check: () => boolean | Promise<boolean>, message: string, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!await check()) { assert.ok(Date.now() < deadline, message); await delay(10); }
}

function nalTypes(data: string) {
  return [...Buffer.from(data, 'base64').toString('latin1').matchAll(/\x00\x00(?:\x00)?\x01([\s\S])/g)]
    .map(match => match[1]!.charCodeAt(0) & 31);
}

test('real browser video remains read-only and live across blocked automation and lease expiry', { timeout: 45_000 }, async () => {
  const [{ createBrowserAgent }, { BrowserProvider }, { createBrowserWebDriverGateway }, { BrowserVideoStreams }] = await Promise.all([
    import(new URL('../../agent/src/browser-agent.mjs', import.meta.url).href),
    import(new URL('../../agent/src/providers/browser.mjs', import.meta.url).href),
    import(new URL('../../agent/src/browser-webdriver.mjs', import.meta.url).href),
    import(new URL('../../agent/src/browser-video.mjs', import.meta.url).href),
  ]);
  const worker = await browserVideoWorker();
  let f: Awaited<ReturnType<typeof apiFixture>> | undefined;
  let agent: { start(): Promise<void>; stop(): Promise<{ exitCode: number }>; connected: boolean } | undefined;
  const viewers: WebSocket[] = [];
  const streams = new BrowserVideoStreams();
  const resources = new Map<string, { token: string; slotId: string }>();
  const removed: string[] = [];
  let desktopInputCalls = 0;
  // Only Docker lifecycle and the worker's W3C/desktop boundary are modeled.
  // One ephemeral HTTP listener serves both paths, not the production container port layout.
  const runtime = {
    supportsVideo: true,
    async discover() {
      return { containers: [...resources.values()].map(resource => ({ ...resource, id: resource.token, running: true })),
        networks: [...resources.values()].map(resource => ({ ...resource, id: 'network-' + resource.token })) };
    },
    async create(resource: { token: string; slotId: string }, { signal }: { signal: AbortSignal }) {
      signal.throwIfAborted();
      assert.equal(resources.size, 0);
      resources.set(resource.token, { token: resource.token, slotId: resource.slotId });
      return { endpoint: worker.endpoint, mediaEndpoint: worker.endpoint };
    },
    async waitReady(endpoint: string, { signal }: { signal: AbortSignal }) {
      const response = await fetch(endpoint + '/status', { signal });
      assert.equal(response.status, 200);
      assert.equal((await response.json() as any).value.ready, true);
    },
    async desktopInput() { desktopInputCalls++; return { ok: true }; },
    async remove(resource: { token: string }) {
      assert.equal(streams.sessions.size, 0, 'Video must drain before worker removal');
      await until(() => worker.readers.size === 0, 'Worker HTTP video reader leaked');
      assert.equal(resources.delete(resource.token), true);
      removed.push(resource.token);
    },
  };
  const provider = new BrowserProvider({ slots: 1, runtime, request: createBrowserWebDriverGateway({ timeoutMs: 15_000 }) });
  try {
    worker.decode(worker.rawBuffer);
    f = await apiFixture();
    const farm = f;
    const hub: AgentHub = farm.hub;
    const commands: Array<{ action: string; done: boolean; result?: Record<string, unknown> }> = [];
    // Restore the same real RPC bindings as browser-agent-integration, with a delegating observer.
    const command = AgentHub.prototype.command.bind(hub);
    hub.command = async (...args: Parameters<AgentHub['command']>) => {
      const call = { action: args[2], done: false, result: undefined as Record<string, unknown> | undefined };
      commands.push(call);
      try { return call.result = await command(...args); } finally { call.done = true; }
    };
    hub.hasAgent = AgentHub.prototype.hasAgent.bind(hub);
    hub.supportsNodePolicy = AgentHub.prototype.supportsNodePolicy.bind(hub);
    hub.refreshStream = AgentHub.prototype.refreshStream.bind(hub);
    agent = await createBrowserAgent({ provider, streams, config: {
      brokerUrl: farm.url.replace('http:', 'ws:') + '/agent/connect', token: farm.context.config.agentToken,
      agentId: 'contract-node', name: 'Video Integration Node', slots: 1, maxPending: 64,
      heartbeatMs: 50, maintenanceMs: 25, reconnectMs: 25, disconnectGraceMs: 1000,
      registrationTimeoutMs: 2000, shutdownTimeoutMs: 3000,
    }, logger: { warn() {}, error() {} } });
    await agent!.start();
    async function request(method: string, path: string, cookie = '', body?: unknown) {
      const response = await fetch(farm.url + path, { method, signal: AbortSignal.timeout(20_000),
        headers: { origin: farm.url, cookie, 'content-type': 'application/json', 'X-RDF-WebDriver-Client': 'automation' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: response.status, body: await response.json() as any, cookie: response.headers.get('set-cookie')?.split(';')[0] };
    }
    const adminLogin = await request('POST', '/api/login', '', credentials);
    const memberLogin = await request('POST', '/api/login', '', memberCredentials);
    assert.equal(adminLogin.status, 200); assert.equal(memberLogin.status, 200);
    const admin = adminLogin.cookie!, member = memberLogin.cookie!;
    assert.ok(admin); assert.ok(member);
    await until(async () => {
      const result = await request('GET', '/api/hosts', admin);
      assert.equal(result.status, 200);
      return agent!.connected && result.body.hosts.some((host: any) => host.id === 'contract-node' &&
        host.providers.some((p: any) => p.kind === 'browser' && p.status === 'ready') &&
        host.devices.some((device: any) => device.id === 'chromium-1' && device.state === 'free'));
    }, 'Real agent video inventory did not reach authenticated HTTP');
    assert.deepEqual((await farm.pool.query("SELECT provider_capabilities FROM hosts WHERE id='contract-node'"))
      .rows[0].provider_capabilities.browser, ['webdriver', 'video']);
    const rented = await request('POST', '/api/sessions', admin,
      { hostId: 'contract-node', deviceKind: 'browser', deviceId: 'chromium-1', leaseTtlSeconds: 300 });
    assert.equal(rented.status, 202, JSON.stringify(rented.body));
    const id = rented.body.session.id;
    await until(async () => {
      const row = (await farm.pool.query('SELECT state,capabilities FROM sessions WHERE id=$1', [id])).rows[0];
      return row?.state === 'running' && ['webdriver', 'video'].every(cap => row.capabilities.includes(cap));
    }, 'Real start RPC did not produce a running SQL video lease');
    const token = provider.sessions.get(id).token;
    function socket(cookie: string, sessionId = id) {
      const ws = new WebSocket(farm.url.replace('http:', 'ws:') + `/api/sessions/${sessionId}/stream`,
        { headers: { origin: farm.url, cookie }, handshakeTimeout: 3000 });
      viewers.push(ws); ws.on('error', () => {});
      return ws;
    }
    for (const [cookie, statuses] of [['', [401]], [member, [403, 404]]] as const) {
      const denied = socket(cookie);
      const [, response] = await once(denied, 'unexpected-response');
      response.resume(); denied.terminate();
      assert.ok((statuses as readonly number[]).includes(response.statusCode));
    }
    assert.equal(worker.videoOpened, 0);
    // A real near-term deadline, not fake timers or a fabricated stream relay.
    await farm.pool.query("UPDATE sessions SET lease_expires_at=now()+interval '7 seconds' WHERE id=$1", [id]);
    const ws = socket(admin);
    const messages: any[] = [], frames: Array<{ message: any; generation: number }> = [];
    let generation = 0;
    ws.on('message', raw => {
      const message = JSON.parse(raw.toString()); messages.push(message);
      if (message.type === 'video-config') generation++;
      if (message.type === 'video-frame') frames.push({ message, generation });
    });
    const expired = once(ws, 'close');
    await once(ws, 'open');
    await until(() => frames.length >= 3, 'Real FFmpeg H264 never reached viewer');
    assert.deepEqual(messages[0], { type: 'ready', sessionId: id });
    assert.ok(!commands.some(call => /input|webdriver/.test(call.action)));
    assert.ok(!worker.calls.some(call => call.method === 'POST'), 'Watching must not acquire a WebDriver controller');
    assert.equal(streams.sessions.get(id).resourceId, token);
    const wd = `/api/sessions/${id}/webdriver`;
    const driver = await request('POST', wd, admin, { capabilities: { alwaysMatch: { browserName: 'chrome' } } });
    assert.equal(driver.status, 200, JSON.stringify(driver.body));
    assert.equal(driver.body.value.sessionId, 'automation-driver');
    const navigation = request('POST', wd + '/session/automation-driver/url', admin,
      { url: 'https://example.test/blocked-navigation' });
    await until(() => worker.navigationBlocked, 'Navigation did not reach real gateway HTTP');
    const beforeFrames = frames.length, beforeGeneration = generation;
    const beforeKeys = commands.filter(call => call.action === 'video-keyframe').length;
    ws.send(JSON.stringify({ type: 'request-keyframe' }));
    await until(() => commands.filter(call => call.action === 'video-keyframe').slice(beforeKeys)
      .some(call => call.done && call.result?.requested === true),
    'Viewer keyframe RPC queued behind blocked WebDriver');
    await until(() => frames.length >= beforeFrames + 4 && generation > beforeGeneration, 'Video stalled behind blocked navigation');
    assert.equal(worker.navigationFinished, false);
    assert.ok(commands.some(call => call.action === 'webdriver' && !call.done));
    assert.ok(generation >= 2, 'Keyframes must repeat decoder config');
    worker.releaseNavigation();
    const navigated = await navigation;
    assert.equal(navigated.status, 200, JSON.stringify(navigated.body));
    const beforeInput = worker.calls.length;
    const input = await request('POST', `/api/sessions/${id}/browser/input`, admin,
      { driverId: 'automation-driver', kind: 'click', x: 10, y: 10 });
    assert.equal(input.status, 502, JSON.stringify(input.body));
    assert.equal(input.body.error.code, 'browser_input_unavailable');
    assert.equal(desktopInputCalls, 0, 'Automation controller must deny OS input');
    assert.ok(!worker.calls.slice(beforeInput).some(call => call.method === 'POST'));
    assert.equal((await expired)[0], 4003);
    const afterExpiry = messages.length;
    await until(() => streams.sessions.size === 0 && worker.readers.size === 0, 'Expiry did not cancel the worker reader');
    await delay(100);
    assert.equal(messages.length, afterExpiry, 'Expired viewer received more data');
    let previousTimestamp = -1, previousGeneration = 0;
    assert.ok(frames.some(frame => !frame.message.keyframe), 'Expected genuine inter-predicted frames as well as IDR');
    for (const { message, generation: current } of frames) {
      assert.ok(current > 0);
      assert.ok(Number.isSafeInteger(message.timestamp) && message.timestamp > previousTimestamp);
      assert.equal(message.timestamp % 50_000, 0);
      const types = nalTypes(message.data);
      assert.ok(types.includes(9));
      assert.equal(types.includes(5), message.keyframe);
      assert.ok(types.includes(message.keyframe ? 5 : 1));
      if (current !== previousGeneration) assert.equal(message.keyframe, true);
      previousTimestamp = message.timestamp; previousGeneration = current;
    }
    for (const config of messages.filter(message => message.type === 'video-config')) {
      assert.equal(config.codec, 'h264'); assert.equal(config.width, 1280); assert.equal(config.height, 720);
      assert.deepEqual(nalTypes(config.data), [7, 8]);
    }
    worker.decode(Buffer.concat(messages.filter(message => ['video-config', 'video-frame'].includes(message.type))
      .map(message => Buffer.from(message.data, 'base64'))));
    const stopped = await request('DELETE', `/api/sessions/${id}`, admin);
    assert.equal(stopped.status, 202, JSON.stringify(stopped.body));
    await until(async () => !(await farm.pool.query('SELECT id FROM sessions WHERE id=$1', [id])).rows.length,
      'Stop did not release SQL lease');
    assert.equal(provider.sessions.size, 0); assert.equal(resources.size, 0);
    assert.deepEqual(removed, [token]);
    assert.equal(worker.videoOpened, 1); assert.equal(worker.videoClosed, 1);
    assert.ok(!commands.some(call => call.action.startsWith('input')));
    await until(async () => (await request('GET', '/api/hosts', admin)).body.hosts.some((host: any) =>
      host.id === 'contract-node' && host.devices.some((device: any) => device.id === 'chromium-1' && device.state === 'free')),
    'Released slot did not return to inventory');
    const second = await request('POST', '/api/sessions', admin,
      { hostId: 'contract-node', deviceKind: 'browser', deviceId: 'chromium-1', leaseTtlSeconds: 300 });
    assert.equal(second.status, 202, JSON.stringify(second.body));
    const secondId = second.body.session.id;
    await until(async () => (await farm.pool.query('SELECT state FROM sessions WHERE id=$1', [secondId]))
      .rows[0]?.state === 'running', 'Shutdown probe lease did not start');
    const secondToken = provider.sessions.get(secondId).token;
    assert.notEqual(secondToken, token);
    const shutdownViewer = socket(admin, secondId), shutdownMessages: any[] = [];
    shutdownViewer.on('message', raw => shutdownMessages.push(JSON.parse(raw.toString())));
    await once(shutdownViewer, 'open');
    await until(() => shutdownMessages.some(message => message.type === 'video-frame'), 'Shutdown probe had no live video');
    assert.equal(shutdownMessages.find(message => message.type === 'video-frame').timestamp, 0);
    assert.equal(streams.sessions.get(secondId).resourceId, secondToken);
    assert.equal(worker.readers.size, 1);
    assert.equal((await agent!.stop()).exitCode, 0);
    assert.equal(agent!.connected, false);
    assert.equal(streams.sessions.size, 0); assert.equal(provider.sessions.size, 0); assert.equal(resources.size, 0);
    await until(() => worker.readers.size === 0, 'Agent shutdown retained HTTP video reader');
    assert.equal(worker.videoOpened, 2); assert.equal(worker.videoClosed, 2);
    assert.deepEqual(removed, [token, secondToken]);
  } finally {
    worker.releaseNavigation();
    for (const ws of viewers) if (ws.readyState !== WebSocket.CLOSED) ws.terminate();
    try { await agent?.stop(); }
    finally {
      try { await streams.close(); await worker.close(); }
      finally { try { await f?.close(); } finally { worker.assertNoChildren(); } }
    }
  }
});
