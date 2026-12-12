import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { iosAgentConfig } from './ios-agent.mjs';
import { controlIosDevice, ensureManualDriver } from './ios-control.mjs';
import { iosWebDriver, iosWorkerRequest } from './ios-webdriver.mjs';

test('managed simulators are the default and existing UUID configuration remains valid', () => {
  const env = { AGENT_SERVER_URL: 'https://farm.example.test', AGENT_TOKEN: 'a'.repeat(48),
    AGENT_IOS_SIMULATOR_UDID: randomUUID(), AGENT_IOS_ISOLATION: 'trusted-lab-only',
    AGENT_STATE_DIR: '/var/lib/device-farm', AGENT_IOS_APPIUM_PATH: '/opt/appium/bin/appium', AGENT_IOS_APPIUM_HOME: '/opt/drivers' };
  const config = iosAgentConfig(env, 'darwin');
  assert.deepEqual(config.allowlist, [env.AGENT_IOS_SIMULATOR_UDID]);
  assert.equal(config.brokerUrl, 'wss://farm.example.test/agent/connect');
  assert.equal(config.tlsPinFile, undefined);
  assert.equal(iosAgentConfig({ ...env, AGENT_IOS_TLS_PIN_FILE: '/etc/farm/broker.pem' }, 'darwin').tlsPinFile, '/etc/farm/broker.pem');
  const managed = iosAgentConfig({ ...env, AGENT_IOS_SIMULATOR_UDID: undefined }, 'darwin');
  assert.equal(managed.managed, true);
  assert.equal(managed.allowlist, undefined);
  assert.throws(() => iosAgentConfig(env, 'linux'));
  for (const bad of [{ AGENT_SERVER_URL: 'http://farm.example.test' }, { AGENT_IOS_ISOLATION: '' },
    { NODE_TLS_REJECT_UNAUTHORIZED: '0' }, { AGENT_IOS_SIMULATOR_UDID: 'all' }, { AGENT_STATE_DIR: '../state' },
    { AGENT_IOS_TLS_PIN_FILE: '' }, { AGENT_IOS_TLS_PIN_FILE: '../broker.pem' }, { AGENT_TOKEN: '' }, { AGENT_IOS_APPIUM_PATH: 'appium' }]) assert.throws(() => iosAgentConfig({ ...env, ...bad }, 'darwin'));
});

test('loopback Appium transport preserves W3C bodies and rejects redirects, oversized and non-JSON replies', async t => {
  const paths = [];
  const server = createServer(async (req, res) => {
    paths.push(req.url);
    if (req.url === '/redirect') { res.writeHead(307, { location: '/unexpected' }).end(); return; }
    if (req.url === '/html') { res.writeHead(200, { 'content-type': 'text/html' }).end('<html>'); return; }
    res.setHeader('content-type', 'application/json');
    let data = ''; for await (const chunk of req) data += chunk;
    res.end(JSON.stringify({ value: req.url === '/large' ? 'a'.repeat(6 * 1024 * 1024) : data ? JSON.parse(data) : null }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const send = (path, body) => iosWorkerRequest({ port: server.address().port, method: body ? 'POST' : 'GET', path, body, signal: AbortSignal.timeout(5000) });
  assert.deepEqual(await send('/session/abc/element/i.1/value', { text: 'Safari' }), { status: 200, body: { value: { text: 'Safari' } } });
  for (const path of ['/redirect', '/html', '/large', '/./status', '//status']) await assert.rejects(send(path));
  assert.deepEqual(paths, ['/session/abc/element/i.1/value', '/redirect', '/html', '/large']);
});

test('native control owns its Appium session and does not expose raw commands', async () => {
  const entry = {};
  const seen = [];
  const signal = new AbortController().signal;
  const call = params => controlIosDevice(entry, params, signal, async command => {
    seen.push(command);
    if (command.path === '/session') entry.backendSession = 'device-driver';
    return { status: 200, body: { value: command.body?.script === 'mobile: deviceScreenInfo' ? { scale: 2 } : null } };
  });
  assert.deepEqual(await call({ action: 'home' }), { available: false });
  await call({ action: 'connect' }); await call({ action: 'connect' });
  assert.equal(seen.length, 2);
  assert.equal(seen[1].body.script, 'mobile: deviceScreenInfo');
  assert.deepEqual(seen[0].body.capabilities.alwaysMatch, {});
  await call({ action: 'home' }); await call({ action: 'settings' }); await call({ action: 'tap', x: 40, y: 80 });
  assert.deepEqual(seen.at(-1).body, { script: 'mobile: tap', args: [{ x: 20, y: 40 }] });
  await call({ action: 'tap', x: 30, y: 70 });
  assert.deepEqual(seen.at(-1).body.args, [{ x: 15, y: 35 }]);
  assert.equal(seen.filter(command => command.body?.script === 'mobile: deviceScreenInfo').length, 1);
  for (const params of [{ action: 'appium' }, { action: 'settings', bundleId: 'other' }, { action: 'tap', x: -1, y: 30 }])
    await assert.rejects(call(params));
  const drag = { action: 'swipe', direction: 'up', startX: .4, startY: .8, endX: .4, endY: .3, durationMs: 180 };
  for (const invalid of [{ ...drag, endX: 2 }, { ...drag, durationMs: 0 }, { ...drag, injected: true }])
    await assert.rejects(call(invalid), /Invalid simulator control/);
  const perform = params => controlIosDevice(entry, params, signal, async command => {
    seen.push(command);
    return { status: 200, body: { value: command.path.endsWith('/window/rect') ? { width: 401, height: 801 } : null } };
  });
  await perform(drag);
  assert.deepEqual(seen.at(-1).body.actions[0].actions, [
    { type: 'pointerMove', origin: 'viewport', x: 160, y: 640, duration: 0 }, { type: 'pointerDown', button: 0 },
    { type: 'pointerMove', origin: 'viewport', x: 160, y: 240, duration: 180 }, { type: 'pointerUp', button: 0 },
  ]);
  await perform({ ...drag, startY: .998 });
  assert.equal(seen.at(-1).body.script, 'mobile: pressButton');
  const n = seen.length;
  entry.driverClient = 'automation'; assert.deepEqual(await call({ action: 'home' }), { available: false });
  assert.equal(seen.length, n);
});

test('manual HID accepts input while WebDriverAgent starts and never replays an unacknowledged gesture', async () => {
  const entry = { operations: new Set() };
  const signal = new AbortController().signal;
  const gate = Promise.withResolvers();
  let hidCalls = 0, webdriverCalls = 0;
  const request = async ({ path }) => {
    webdriverCalls++;
    if (path === '/session') { await gate.promise; entry.backendSession = 'manual'; }
    return { status: 200, body: { value: { scale: 2 } } };
  };
  const pointer = async () => ({ send: async () => {
    if (++hidCalls === 2) throw Error('lost acknowledgement');
  } });
  const call = params => controlIosDevice(entry, params, signal, request, pointer);
  try {
    assert.deepEqual(await call({ action: 'connect' }), { available: true, preciseSwipe: true, liveTouch: true });
    assert.deepEqual(await call({ action: 'swipe', direction: 'left' }), { available: true });
    await assert.rejects(call({ action: 'tap', x: 4, y: 8 }), /lost acknowledgement/);
    assert.equal(webdriverCalls, 1);
    entry.driverClient = 'automation';
    assert.deepEqual(await call({ action: 'swipe', direction: 'left' }), { available: false });
    assert.equal(hidCalls, 2);
  } finally { gate.resolve(); await Promise.all(entry.operations); }
});

test('prebuilt WDA stays idle for native drags and starts once for concurrent tool requests', async () => {
  const entry = { operations: new Set() };
  const signal = new AbortController().signal;
  const requests = [];
  const request = async ({ path }) => {
    requests.push(path);
    await Promise.resolve();
    entry.backendSession = 'manual';
    return { status: 200, body: { value: {} } };
  };
  const call = params => controlIosDevice(entry, params, signal, request, async () => ({ send: async () => true }), true);
  assert.equal(ensureManualDriver(entry, request), false);
  assert.equal((await call({ action: 'connect' })).liveTouch, true);
  assert.equal((await call({ action: 'swipe', direction: 'left' })).available, true);
  assert.deepEqual(requests, []);
  assert.equal(entry.driverClient, 'device');
  assert.deepEqual(await Promise.all([ensureManualDriver(entry, request), ensureManualDriver(entry, request)]), [true, true]);
  await call({ action: 'settings' });
  assert.deepEqual(requests, ['/session', '/session/manual/execute/sync']);
  assert.equal(entry.operations.size, 0);
});

test('a rotated manual session retains its original HID channel for the next drag', async () => {
  const events = [];
  const entry = { operations: new Set(), backendSession: 'native' };
  const pointer = { send: async event => {
    events.push(event);
    return true;
  } };
  let bounds = { width: 874, height: 402 };
  const call = params => controlIosDevice(entry, params, new AbortController().signal,
    async ({ path }) => ({ status: 200, body: { value: path.endsWith('/window/rect') ? bounds : { scale: 3 } } }), async () => pointer);
  await call({ action: 'connect' });
  assert.deepEqual(await call({ action: 'rotate' }), { available: true, liveTouch: true, landscape: true });
  for (const phase of ['down', 'move', 'up']) {
    assert.equal((await call({ action: 'touch', phase, gestureId: '2037bd50-f221-4f41-8d28-13a66fb8333a', x: .3, y: .8, ...(phase === 'down' && { landscape: true }) })).available, true);
  }
  assert.equal(events[1].landscape, true);
  assert.deepEqual(events.map(e => e.action), ['rotate', 'touch', 'touch', 'touch']);
  bounds = { width: 402, height: 874 };
  assert.deepEqual(await call({ action: 'rotate' }), { available: true, liveTouch: true, landscape: false });
});

test('a reconnect can reuse a bound manual driver when native input is unavailable', async () => {
  const entry = { driverClient: 'device', backendSession: 'existing', screenScale: 3 };
  const result = await controlIosDevice(entry, { action: 'connect' }, new AbortController().signal,
    async () => assert.fail('a reconnect must not create another driver session'));
  assert.deepEqual(result, { available: true, preciseSwipe: true });
});

test('a cold pointer retries its handshake after the manual driver becomes ready', async () => {
  const entry = {};
  let attempts = 0;
  const result = await controlIosDevice(entry, { action: 'connect' }, new AbortController().signal,
    async () => { entry.backendSession = 'manual'; return { status: 200, body: { value: { scale: 3 } } }; },
    async () => { if (!attempts++) throw Error('booting'); return {}; });
  assert.equal(result.liveTouch, true);
  assert.equal(attempts, 2);
});

test('Selenium keeps its file input policy and cannot attach to the native controller', async () => {
  const entry = { driverClient: 'automation', backendSession: 'bound' };
  const ctx = { deadlineAt: Date.now() + 10000, requestSignal: new AbortController().signal,
    request: async command => ({ status: 200, body: { value: command.path.endsWith('/name') ? 'input' : 'file' } }) };
  const keys = { method: 'POST', client: 'automation', path: '/session/bound/element/id/value', body: { text: 'test' } };
  assert.equal((await iosWebDriver(entry, keys, ctx)).status, 400);
  entry.driverClient = 'device';
  for (const client of ['manual','automation']) await assert.rejects(iosWebDriver(entry, { ...keys, client }, ctx));
});
