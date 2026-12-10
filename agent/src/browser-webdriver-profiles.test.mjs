import test from 'node:test';
import assert from 'node:assert/strict';
import { createBrowserWebDriverGateway } from './browser-webdriver.mjs';

const endpoint = 'http://127.0.0.1:4444';
const reply = value => Response.json({ value });
function fixture(browserName = 'chromium', browserVersion, options = {}) {
  const abort = new AbortController();
  const context = { resourceId: 'worker-1', sessionId: 'session-1', signal: abort.signal, browserName,
    ...(browserVersion === undefined ? {} : { browserVersion }) };
  const calls = [];
  let respond = async url => url.endsWith('/session') ? reply({ sessionId: 'driver-1', capabilities: { browserVersion: '130.0' } }) :
    reply(url.endsWith('/status') ? { ready: true } : null);
  const gateway = createBrowserWebDriverGateway({ ...options, fetchImpl: async (url, init) => {
    calls.push({ url, ...init, body: init.body === undefined ? undefined : JSON.parse(init.body) });
    return respond(url, init);
  } });
  return { abort, context, calls, gateway, respond: fn => { respond = fn; },
    create: (caps = {}, client = 'manual') => gateway(endpoint, { method: 'POST', path: '/session', client, body: { capabilities: caps } }, context),
    send: (method = 'GET', path = '/session/driver-1/title') => gateway(endpoint, { method, path, client: 'manual' }, context),
    authorize: overrides => gateway.authorizeManual({ ...context, driverId: 'driver-1', ...overrides }),
  };
}
const rejected = promise => assert.rejects(promise, /browser_webdriver_rejected/);

test('each trusted engine pins a headed binary and vendor options before transport', async () => {
  for (const [name, driver, key, binary, args] of [
    ['chromium', 'chrome', 'goog:chromeOptions', '/usr/bin/chromium', ['--window-size=1920,1080', '--window-position=0,0', '--start-maximized']],
    ['chrome', 'chrome', 'goog:chromeOptions', '/usr/bin/google-chrome', ['--window-size=1920,1080', '--window-position=0,0', '--start-maximized']],
    ['edge', 'MicrosoftEdge', 'ms:edgeOptions', '/usr/bin/microsoft-edge', ['--window-size=1920,1080', '--window-position=0,0', '--start-maximized']],
    ['firefox', 'firefox', 'moz:firefoxOptions', '/usr/bin/firefox-esr', ['--width=1920', '--height=1080']],
  ]) {
    const f = fixture(name, '130.0');
    const result = await f.create({ alwaysMatch: { browserName: driver, browserVersion: '130.0', [key]: { args: [] } },
      firstMatch: [{ pageLoadStrategy: 'eager', timeouts: { script: 17 } }, { acceptInsecureCerts: false }] });
    assert.equal(result.body.value.capabilities.browserVersion, '130.0');
    const caps = f.calls[0].body.capabilities;
    assert.deepEqual(caps.alwaysMatch, { browserName: driver, browserVersion: '130.0', [key]: { binary, args } });
    assert.deepEqual(caps.firstMatch, [
      { pageLoadStrategy: 'eager', timeouts: { script: 17, pageLoad: 120000, implicit: 0 } },
      { acceptInsecureCerts: false, timeouts: { script: 30000, pageLoad: 120000, implicit: 0 } },
    ]);
    assert.equal(f.authorize(), true);
    f.abort.abort();
  }
});

test('declared versions require an exact actual driver version before binding or exposing a session', async () => {
  for (const browserName of ['chromium', 'chrome', 'firefox', 'edge']) {
    for (const actual of [undefined, null, 130, '', '130', '130.0.1', '131.0', '130.*', '130.0 ']) {
      const f = fixture(browserName, '130.0');
      f.respond(async url => url.endsWith('/session') ? reply({ sessionId: 'driver-1', capabilities:
        actual === undefined ? {} : { browserVersion: actual } }) : reply({ ready: true }));
      await rejected(f.create());
      assert.throws(() => f.authorize(), /browser_webdriver_rejected/);
      const status = (await f.send('GET', '/status')).body.value;
      assert.equal(status.ready, false);
      assert.equal(Object.hasOwn(status, 'farmSessionId'), false);
      await rejected(f.send());
      await rejected(f.create());
      assert.equal(f.calls.length, 2);
      f.abort.abort();
    }
  }
});

test('without a declared version the gateway preserves actual version metadata without inventing it', async () => {
  for (const actual of [undefined, '130.0.1']) {
    const f = fixture('firefox');
    f.respond(async () => reply({ sessionId: 'driver-1', capabilities: actual === undefined ? {} : { browserVersion: actual } }));
    const result = await f.create();
    assert.deepEqual(result.body.value.capabilities, actual === undefined ? {} : { browserVersion: actual });
    assert.equal(f.authorize(), true);
    f.abort.abort();
  }
});

test('clients cannot change engine, version, binary, preferences or process options', async () => {
  for (const [name, key] of [['chromium', 'goog:chromeOptions'], ['chrome', 'goog:chromeOptions'], ['firefox', 'moz:firefoxOptions'], ['edge', 'ms:edgeOptions']]) {
    const f = fixture(name, '130.0');
    const others = ['chromium', 'chrome', 'firefox', 'edge', 'MicrosoftEdge', 'safari', '*', ''].filter(value =>
      !((name === 'chromium' || name === 'chrome') ? ['chromium', 'chrome'].includes(value) : [name, ...(name === 'edge' ? ['MicrosoftEdge'] : [])].includes(value)));
    for (const caps of [
      ...others.map(browserName => ({ browserName })),
      ...['*', '130.*', '', '131.0', null, 130].map(browserVersion => ({ browserVersion })),
      ...[{ binary: '/evil' }, { args: ['--no-sandbox'] }, { prefs: {} }, { debuggerAddress: 'localhost:9222' },
        { args: ['--headless'] }, { extensions: ['evil'] }, { env: { DISPLAY: ':0' } }].map(value => ({ [key]: value })),
      { proxy: {} }, { browserProfile: 'other' }, { image: 'evil:1' },
      ...['goog:chromeOptions', 'moz:firefoxOptions', 'ms:edgeOptions'].filter(value => value !== key).map(value => ({ [value]: {} })),
    ]) await rejected(f.create({ firstMatch: [{}, caps] }));
    assert.equal(f.calls.length, 0);
    await f.create();
    assert.equal(f.calls[0].body.capabilities.alwaysMatch.browserVersion, '130.0');
    f.abort.abort();
  }
  const f = fixture('firefox');
  await rejected(f.create({ alwaysMatch: { browserVersion: '130.0' } }));
  await f.create();
  assert.equal(Object.hasOwn(f.calls[0].body.capabilities.alwaysMatch, 'browserVersion'), false);
  f.abort.abort();
});

test('trusted browser name and version are immutable lease identity, including status-created leases', async () => {
  for (const initialStatus of [false, true]) {
    const f = fixture('firefox', '130.0');
    if (initialStatus) await f.send('GET', '/status'); else await f.create();
    const calls = f.calls.length;
    for (const override of [{ browserName: 'chromium' }, { browserName: 'chrome' }, { browserVersion: '131.0' }, { browserVersion: undefined }]) {
      await rejected(f.gateway(endpoint, { method: 'GET', path: '/status' }, { ...f.context, ...override }));
      assert.throws(() => f.authorize(override), /browser_webdriver_rejected/);
    }
    assert.equal(f.calls.length, calls);
    if (initialStatus) await f.create();
    assert.equal(f.authorize(), true);
    f.abort.abort();
  }
  for (const browserName of ['safari', '__proto__', null, {}]) {
    const f = fixture(browserName);
    await rejected(f.create());
    assert.equal(f.calls.length, 0);
    f.abort.abort();
  }
});

test('creation merges bounded timeout defaults into every alternative before invoking the driver', async () => {
  const f = fixture('firefox', undefined, { timeoutMs: 5000 });
  f.context.deadlineAt = Date.now() + 2000;
  await f.create({ firstMatch: [{}, { timeouts: { implicit: 11 } }] });
  for (const caps of f.calls[0].body.capabilities.firstMatch) {
    assert.ok(caps.timeouts.pageLoad > 0 && caps.timeouts.pageLoad < 2000);
    assert.equal(caps.timeouts.script, caps.timeouts.pageLoad);
    assert.ok(caps.timeouts.implicit <= 11);
  }
  f.abort.abort();
});

test('manual authorization is synchronous and requires a live, idle, matching manual controller', async () => {
  const f = fixture();
  assert.throws(() => f.authorize(), /browser_webdriver_rejected/);
  await f.send('GET', '/status');
  assert.throws(() => f.authorize(), /browser_webdriver_rejected/);
  await f.create();
  assert.equal(f.authorize(), true);
  const calls = f.calls.length;
  for (const override of [{ resourceId: 'other' }, { sessionId: 'other' }, { signal: new AbortController().signal },
    { driverId: 'other' }, { driverId: undefined }, { browserName: 'chrome' }, { browserVersion: '1' }])
    assert.throws(() => f.authorize(override), /browser_webdriver_rejected/);
  assert.equal(f.calls.length, calls);
  let resolve;
  f.respond(() => new Promise(yes => { resolve = yes; }));
  const pending = f.send();
  assert.throws(() => f.authorize(), /browser_webdriver_rejected/);
  resolve(reply('title')); await pending;
  assert.equal(f.authorize(), true);
  f.respond(async () => reply(null));
  await f.send('DELETE', '/session/driver-1');
  assert.throws(() => f.authorize(), /browser_webdriver_rejected/);
  f.abort.abort();
  assert.throws(() => f.authorize(), /browser_webdriver_rejected/);
  const automation = fixture(); await automation.create({}, 'automation');
  assert.throws(() => automation.authorize(), /browser_webdriver_rejected/);
  automation.abort.abort();
  const poisoned = fixture(); await poisoned.create();
  poisoned.respond(() => { throw new Error('transport'); });
  await rejected(poisoned.send());
  assert.throws(() => poisoned.authorize(), /browser_webdriver_rejected/);
  poisoned.abort.abort();
});

test('failed creation and aborted or expired commands cannot authorize manual OS input', async () => {
  const f = fixture();
  f.respond(async () => Response.json({ value: { error: 'session not created' } }, { status: 500 }));
  await f.create();
  assert.throws(() => f.authorize(), /browser_webdriver_rejected/);
  f.abort.abort();
  const aborted = fixture(); await aborted.create(); aborted.abort.abort();
  assert.throws(() => aborted.authorize(), /browser_webdriver_rejected/);
  const expired = fixture('firefox', undefined, { timeoutMs: 20 }); await expired.create();
  expired.respond(() => new Promise(() => {}));
  await rejected(expired.send());
  assert.throws(() => expired.authorize(), /browser_webdriver_rejected/);
  expired.abort.abort();
});
