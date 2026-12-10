import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { iosAgentConfig } from './ios-agent.mjs';
import { controlIosDevice } from './ios-control.mjs';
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
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].body.capabilities.alwaysMatch, {});
  await call({ action: 'home' }); await call({ action: 'settings' }); await call({ action: 'tap', x: 40, y: 80 });
  assert.deepEqual(seen.at(-1).body, { script: 'mobile: tap', args: [{ x: 20, y: 40 }] });
  for (const params of [{ action: 'appium' }, { action: 'settings', bundleId: 'other' }, { action: 'tap', x: -1, y: 30 }])
    await assert.rejects(call(params));
  const n = seen.length;
  entry.driverClient = 'automation'; assert.deepEqual(await call({ action: 'home' }), { available: false });
  assert.equal(seen.length, n);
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
