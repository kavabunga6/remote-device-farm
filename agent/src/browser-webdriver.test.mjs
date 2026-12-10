import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { getEventListeners } from 'node:events';
import { createBrowserWebDriverGateway } from './browser-webdriver.mjs';

const endpoint = 'http://127.0.0.1:4444';
const reply = value => Response.json({ value });
const created = () => reply({ sessionId: 'backend.1', capabilities: { browserName: 'chrome', browserVersion: '123',
  'goog:chromeOptions': { debuggerAddress: '127.0.0.1:secret' }, chrome: { userDataDir: '/secret' }, webSocketUrl: 'ws://secret' } });
const deferred = () => { let resolve; const promise = new Promise(yes => { resolve = yes; }); return { resolve, promise }; };
function fixture(fetchImpl = async url => url.endsWith('/status') ? reply({ ready: true, message: 'secret', endpoint }) : url.endsWith('/session') ? created() : reply(null), options = {}) {
  const abort = new AbortController();
  const context = { signal: abort.signal, sessionId: 'farm-1', resourceId: 'resource-1' };
  const gateway = createBrowserWebDriverGateway({ fetchImpl, ...options });
  const send = (method, path, body, client) => gateway(endpoint, { method, path,
    ...(body === undefined ? {} : { body }), ...(client === undefined ? {} : { client }) }, context);
  return { gateway, abort, context, send, create: client => send('POST', '/session', { capabilities: {} }, client) };
}
const rejected = promise => assert.rejects(promise, error => error.code === 'browser_webdriver_rejected' && error.message === error.code);

test('default factory returns a request function and validates options', () => {
  assert.equal(typeof createBrowserWebDriverGateway(), 'function');
  for (const options of [{ timeoutMs: 0 }, { timeoutMs: 180001 }, { fetchImpl: null }]) assert.throws(() => createBrowserWebDriverGateway(options));
});
test('controller status, sanitized capabilities, mode isolation and no recreation after DELETE', async () => {
  const f = fixture();
  assert.deepEqual(await f.send('GET', '/status'), { status: 200, body: { value: { ready: true, message: 'Browser WebDriver', farmController: null } } });
  assert.deepEqual((await f.create('manual')).body.value.capabilities, { browserName: 'chrome', browserVersion: '123' });
  const status = (await f.send('GET', '/status', undefined, 'manual')).body.value;
  assert.equal(status.farmSessionId, 'backend.1');
  assert.equal(status.farmController, 'manual');
  assert.equal((await f.send('GET', '/status')).body.value.farmSessionId, undefined);
  await rejected(f.send('GET', '/session/backend.1/title'));
  await rejected(f.create());
  await f.send('DELETE', '/session/backend.1', undefined, 'manual');
  await rejected(f.create('manual'));
  await rejected(f.send('GET', '/session/backend.1/title', undefined, 'manual'));
  assert.equal((await f.send('GET', '/status', undefined, 'manual')).body.value.farmSessionId, undefined);
  f.abort.abort();
  assert.equal(getEventListeners(f.context.signal, 'abort').length, 0);
});
test('only an authoritative manual window closure permits one explicit manual replacement', async () => {
  const calls = [];
  let closed = false, creations = 0, nativeReady = true;
  const f = fixture(async (url, options) => {
    calls.push([options.method, new URL(url).pathname]);
    if (url.endsWith('/status')) return reply({ ready: nativeReady });
    if (url.endsWith('/session')) return reply({ sessionId: 'backend.' + ++creations, capabilities: { browserName: 'chrome' } });
    if (url.endsWith('/window')) return closed ? Response.json({ value: { error: 'invalid session id', message: 'secret' } }, { status: 404 }) : reply('window-1');
    return reply(null);
  });
  await f.create('manual');
  assert.equal((await f.send('GET', '/status', undefined, 'manual')).body.value.farmSessionId, 'backend.1');
  closed = true; nativeReady = false;
  assert.deepEqual((await f.send('GET', '/status', undefined, 'manual')).body.value,
    { ready: false, message: 'Browser WebDriver', farmController: 'manual', farmBrowserClosed: true });
  assert.equal(creations, 1, 'status never creates a browser');
  await rejected(f.send('GET', '/session/backend.1/title', undefined, 'manual'));
  assert.throws(() => f.gateway.authorizeManual({ ...f.context, driverId: 'backend.1' }));
  await rejected(f.create());
  assert.deepEqual((await f.send('GET', '/status')).body.value,
    { ready: false, message: 'Browser WebDriver', farmController: 'manual' });
  nativeReady = true;
  assert.equal((await f.send('GET', '/status', undefined, 'manual')).body.value.ready, true);
  closed = false;
  assert.equal((await f.create('manual')).body.value.sessionId, 'backend.2');
  assert.equal(f.gateway.authorizeManual({ ...f.context, driverId: 'backend.2' }), true);
  assert.throws(() => f.gateway.authorizeManual({ ...f.context, driverId: 'backend.1' }));
  await rejected(f.send('GET', '/session/backend.1/title', undefined, 'manual'));
  await rejected(f.create('manual'));
  const status = (await f.send('GET', '/status', undefined, 'manual')).body.value;
  assert.equal(status.farmSessionId, 'backend.2');
  assert.equal(status.farmBrowserClosed, undefined);
  assert.equal(status.ready, false);
  assert.equal(creations, 2);
  assert.deepEqual(calls.filter(([, path]) => path.endsWith('/window')).map(([, path]) => path),
    ['/session/backend.1/window', '/session/backend.1/window', '/session/backend.2/window']);
  closed = true;
  assert.equal((await f.send('GET', '/status', undefined, 'manual')).body.value.farmBrowserClosed, true);
  assert.equal(creations, 2);
  closed = false;
  assert.equal((await f.create('manual')).body.value.sessionId, 'backend.3');
  for (const id of ['backend.1', 'backend.2']) assert.throws(() => f.gateway.authorizeManual({ ...f.context, driverId: id }));
  assert.equal(f.gateway.authorizeManual({ ...f.context, driverId: 'backend.3' }), true);
  f.abort.abort();
});
test('generic, nonterminal, malformed and wrongly-statused errors never reopen a manual controller', async () => {
  const probes = [
    () => Response.json({ value: {} }, { status: 404 }),
    () => Response.json({ value: { error: 'no such window' } }, { status: 404 }),
    () => Response.json({ value: { error: 'invalid session id' } }, { status: 500 }),
    () => reply({ error: 'invalid session id' }),
    () => new Response('bad', { status: 404, headers: { 'content-type': 'application/json' } }),
    () => new Response('invalid session id', { status: 404 }),
  ];
  for (const probe of probes) {
    let creations = 0;
    const f = fixture(async url => {
      if (url.endsWith('/session')) { creations++; return created(); }
      if (url.endsWith('/status')) return reply({ ready: true });
      return probe();
    });
    await f.create('manual');
    try {
      const status = (await f.send('GET', '/status', undefined, 'manual')).body.value;
      assert.equal(status.farmBrowserClosed, undefined);
      assert.equal(status.farmSessionId, 'backend.1');
      assert.equal(status.ready, false);
    } catch (error) { assert.equal(error.code, 'browser_webdriver_rejected'); }
    await rejected(f.create('manual'));
    assert.equal(creations, 1);
    assert.equal(f.gateway.authorizeManual({ ...f.context, driverId: 'backend.1' }), true);
    f.abort.abort();
  }
});
test('manual closure probes share the status deadline and late terminal responses cannot release the latch', async () => {
  const gate = deferred();
  let stalled = true;
  const f = fixture(async url => url.endsWith('/session') ? created() : url.endsWith('/status') ? reply({ ready: true }) : stalled ? gate.promise : reply('window-1'));
  await f.create('manual');
  f.context.deadlineAt = Date.now() + 25;
  await rejected(f.send('GET', '/status', undefined, 'manual'));
  delete f.context.deadlineAt;
  stalled = false;
  gate.resolve(Response.json({ value: { error: 'invalid session id' } }, { status: 404 }));
  await new Promise(resolve => setImmediate(resolve));
  const status = (await f.send('GET', '/status', undefined, 'manual')).body.value;
  assert.equal(status.farmSessionId, 'backend.1');
  assert.equal(status.farmBrowserClosed, undefined);
  await rejected(f.create('manual'));
  assert.equal(f.gateway.authorizeManual({ ...f.context, driverId: 'backend.1' }), true);
  f.abort.abort();
});
test('terminal recovery proof is consumed before transport, including failed and unknown replacement creation', async () => {
  for (const replacement of [
    () => Response.json({ value: { error: 'session not created' } }, { status: 500 }),
    () => { throw new Error('secret'); },
    () => created(), // A retired backend ID cannot become live again.
  ]) {
    let creations = 0;
    const gate = deferred();
    const f = fixture(async url => {
      if (url.endsWith('/session')) {
        if (++creations === 1) return created();
        await gate.promise;
        return replacement();
      }
      if (url.endsWith('/status')) return reply({ ready: true });
      return Response.json({ value: { error: 'invalid session id' } }, { status: 404 });
    });
    await f.create('manual');
    await f.send('GET', '/status', undefined, 'manual');
    const pending = f.create('manual');
    await rejected(f.create('manual'));
    gate.resolve();
    try { assert.equal((await pending).status, 500); } catch (error) { assert.equal(error.code, 'browser_webdriver_rejected'); }
    await rejected(f.create('manual'));
    const status = (await f.send('GET', '/status', undefined, 'manual')).body.value;
    assert.equal(status.farmBrowserClosed, undefined);
    assert.equal(status.farmSessionId, undefined);
    assert.equal(status.ready, false);
    assert.equal(creations, 2);
    f.abort.abort();
  }
});
test('automation ownership, poisoned manual sessions and explicit DELETE are never reopened by status', async () => {
  for (const mode of ['automation', 'poisoned', 'ended']) {
    let probes = 0;
    const f = fixture(async (url, options) => {
      if (url.endsWith('/status')) return reply({ ready: true });
      if (url.endsWith('/session') && options.method === 'POST') return created();
      if (url.endsWith('/window')) { probes++; return Response.json({ value: { error: 'invalid session id' } }, { status: 404 }); }
      if (mode === 'poisoned') throw new Error('secret');
      return reply(null);
    });
    await f.create(mode === 'automation' ? undefined : 'manual');
    if (mode === 'poisoned') await rejected(f.send('GET', '/session/backend.1/title', undefined, 'manual'));
    if (mode === 'ended') await f.send('DELETE', '/session/backend.1', undefined, 'manual');
    for (const client of [undefined, 'manual']) {
      const status = (await f.send('GET', '/status', undefined, client)).body.value;
      assert.equal(status.ready, false);
      assert.equal(status.farmBrowserClosed, undefined);
    }
    await rejected(f.create('manual'));
    await rejected(f.create());
    assert.equal(probes, 0);
    f.abort.abort();
  }
});
test('a late closure response cannot retire a replacement lease after lifetime abort', async () => {
  const gate = deferred();
  let creations = 0, stalled = true;
  const f = fixture(async url => {
    if (url.endsWith('/session')) return reply({ sessionId: 'backend.' + ++creations, capabilities: { browserName: 'chrome' } });
    if (url.endsWith('/status')) return reply({ ready: true });
    return stalled ? gate.promise : reply('window-2');
  });
  await f.create('manual');
  const pending = f.send('GET', '/status', undefined, 'manual');
  await new Promise(resolve => setImmediate(resolve));
  f.abort.abort();
  await rejected(pending);
  const replacement = new AbortController();
  f.context.signal = replacement.signal;
  stalled = false;
  await f.create('manual');
  gate.resolve(Response.json({ value: { error: 'invalid session id' } }, { status: 404 }));
  await new Promise(resolve => setImmediate(resolve));
  const status = (await f.send('GET', '/status', undefined, 'manual')).body.value;
  assert.equal(status.farmSessionId, 'backend.2');
  assert.equal(status.farmBrowserClosed, undefined);
  replacement.abort();
});
test('session/resource/endpoint/signal bindings and dot-containing modern element IDs', async () => {
  const calls = [];
  const f = fixture(async (url, options) => { calls.push([url, options]); return url.endsWith('/session') ? created() : reply(null); });
  await f.create();
  for (const route of ['/element/f.ABC.d.DEF.e.12/text', '/element/f.ABC.d.DEF.e.12/shadow', '/window/handles']) await f.send('GET', '/session/backend.1' + route);
  await f.send('POST', '/session/backend.1/execute/sync', { script: 'return arguments[0] + 1', args: [2] });
  await rejected(f.send('GET', '/session/other/title'));
  for (const override of [{ sessionId: 'farm-2' }, { signal: new AbortController().signal }]) await rejected(f.gateway(endpoint, { method: 'GET', path: '/status' }, { ...f.context, ...override }));
  await rejected(f.gateway('http://127.0.0.1:4445', { method: 'GET', path: '/status' }, f.context));
  await rejected(f.gateway(endpoint, { method: 'GET', path: '/status' }, { ...f.context, resourceId: 'other' }));
  assert.ok(calls.every(([, options]) => options.redirect === 'error'));
  f.abort.abort();
});
test('creation acquisition is atomic; failed/unknown outcomes never permit a second POST', async () => {
  const gate = deferred();
  const f = fixture(() => gate.promise);
  const pending = f.create('manual');
  await rejected(f.create());
  await rejected(f.send('GET', '/status'));
  gate.resolve(Response.json({ value: { error: 'session not created', message: '/secret', stacktrace: 'secret' } }, { status: 500 }));
  const result = await pending;
  assert.equal(result.status, 500);
  assert.equal(JSON.stringify(result).includes('secret'), false);
  await rejected(f.create('manual'));
  f.abort.abort();
  for (const response of [() => { throw new Error('secret'); }, () => reply({ sessionId: '../bad', capabilities: {} }), () => new Response('bad')]) {
    const unknown = fixture(response);
    await rejected(unknown.create());
    await rejected(unknown.create());
    unknown.abort.abort();
  }
});
test('canonical endpoint, route and JSON-only input restrictions fail before transport', async () => {
  let calls = 0;
  const f = fixture(() => { calls++; return created(); });
  for (const bad of ['http://localhost:4444', 'https://127.0.0.1:4444', endpoint + '/', endpoint + '?x', 'http://u:p@127.0.0.1:4444', 'http://127.0.0.1:0', 'http://127.0.0.1:65536', 'http://127.0.0.1:04444']) await rejected(f.gateway(bad, { method: 'GET', path: '/status' }, f.context));
  for (const path of ['/sessions', '/shutdown', '/wd/hub/status', '/session/x/../status', '/session/x/url?q=x', '/session/x/%75rl', '/session/x/goog/cdp/execute', '/session/x/file', '/session/x//title']) await rejected(f.send('POST', path, {}));
  for (const params of [{ method: 'get', path: '/status' }, { method: 'GET', path: '/status', client: null }, { method: 'GET', path: '/status', extra: true }, { method: 'GET', path: '/status', headers: { Host: 'evil:1234' } }, { method: 'GET', path: '/status', body: {} }, { method: 'POST', path: '/session', body: { capabilities: {}, value: NaN } }]) await rejected(f.gateway(endpoint, params, f.context));
  const accessor = { method: 'GET', get path() { throw new Error('getter'); } };
  await rejected(f.gateway(endpoint, accessor, f.context));
  assert.equal(calls, 0);
  f.abort.abort();
});
test('all driver exchanges use a fixed trusted Host without changing the dynamic connection URL', async () => {
  const published = 'http://127.0.0.1:49152';
  for (const browserName of ['chromium', 'chrome', 'firefox', 'edge']) {
    const calls = [];
    const f = fixture(async (url, options) => {
      calls.push({ url, ...options });
      if (url.endsWith('/status')) return reply({ ready: true });
      if (url.endsWith('/session')) return created();
      if (url.endsWith('/name')) return reply('input');
      if (url.endsWith('/property/type')) return reply('text');
      return reply(null);
    });
    f.context.browserName = browserName;
    const send = (method, path, body) => f.gateway(published, { method, path, ...(body === undefined ? {} : { body }) }, f.context);
    await send('GET', '/status');
    await send('POST', '/session', { capabilities: {} });
    await send('POST', '/session/backend.1/element/element-1/value', { text: 'hello' });
    await send('DELETE', '/session/backend.1');
    assert.deepEqual(calls.map(call => call.url), ['/status', '/session', '/session/backend.1/element/element-1/name',
      '/session/backend.1/element/element-1/property/type', '/session/backend.1/element/element-1/value', '/session/backend.1'].map(path => published + path));
    for (const call of calls) {
      assert.equal(new Headers(call.headers).get('host'), 'localhost:4444');
      assert.equal(new Headers(call.headers).has('origin'), false);
      assert.equal(Object.keys(call.headers).some(name => name.toLowerCase().startsWith('sec-fetch-')), false);
      assert.equal(call.redirect, 'error');
    }
    f.abort.abort();
  }
});
test('Selenium capabilities merge alternatives, reject duplicates and pin sandboxed Chromium', async () => {
  let sent;
  const f = fixture(async (_url, options) => { sent = JSON.parse(options.body); return created(); });
  await f.send('POST', '/session', { capabilities: { alwaysMatch: { browserName: 'chromium', acceptInsecureCerts: true,
    'goog:chromeOptions': { args: [], extensions: [] } }, firstMatch: [{ pageLoadStrategy: 'eager' }, { timeouts: { pageLoad: 120000, script: 30000, implicit: 10000 }, unhandledPromptBehavior: 'dismiss' }] } });
  assert.deepEqual(sent.capabilities.alwaysMatch, { browserName: 'chrome', 'goog:chromeOptions': { binary: '/usr/bin/chromium', args: ['--window-size=1920,1080', '--window-position=0,0', '--start-maximized'] } });
  assert.equal(sent.capabilities.firstMatch.length, 2);
  assert.equal(sent.capabilities.firstMatch[0].acceptInsecureCerts, true);
  assert.deepEqual(sent.capabilities.firstMatch[0].timeouts, { script: 30000, pageLoad: 120000, implicit: 0 });
  assert.deepEqual(sent.capabilities.firstMatch[1].timeouts, { script: 30000, pageLoad: 120000, implicit: 10000 });
  f.abort.abort();
  const bad = [{ browserName: 'firefox' }, { proxy: {} }, { webSocketUrl: true }, { 'goog:chromeOptions': { binary: '/evil' } },
    ...['args', 'extensions', 'prefs', 'debuggerAddress', 'mobileEmulation'].map(key => ({ 'goog:chromeOptions': { [key]: key === 'args' ? ['--no-sandbox'] : ['evil'] } })),
    { timeouts: { script: 30001 } }, { timeouts: { pageLoad: 120001 } }, { timeouts: { implicit: 10001 } }, { timeouts: { script: null } }];
  for (const caps of bad) { const x = fixture(); await rejected(x.send('POST', '/session', { capabilities: { alwaysMatch: caps } })); x.abort.abort(); }
  for (const caps of [{ alwaysMatch: null }, { firstMatch: null }, { alwaysMatch: { browserName: 'chrome' }, firstMatch: [{ browserName: 'chrome' }] }, { firstMatch: [] }, { firstMatch: Array(17).fill({}) }, { firstMatch: [{}, { proxy: {} }] }]) {
    const x = fixture(); await rejected(x.send('POST', '/session', { capabilities: caps })); x.abort.abort();
  }
});
test('navigation, actions, script and upload policies', async () => {
  const f = fixture(); await f.create();
  for (const url of ['http://private.test/', 'https://127.0.0.1/', 'about:blank']) await f.send('POST', '/session/backend.1/url', { url });
  for (const url of ['file:///secret', 'data:text/html,evil', 'javascript:alert(1)', 'http://u:p@host/', 'about:config', 'http:\\evil']) await rejected(f.send('POST', '/session/backend.1/url', { url }));
  for (const script of ['mobile: shell', ' \n mobile :shell']) await rejected(f.send('POST', '/session/backend.1/execute/sync', { script, args: [] }));
  await f.send('POST', '/session/backend.1/actions', { actions: [{ type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' }, actions: [{ type: 'pointerMove', x: 1, y: 2 }, { type: 'pointerDown', button: 0 }] }] });
  for (const actions of [[{ type: 'file', id: 'x', actions: [] }], [{ type: 'key', id: 'x', actions: [{ type: 'keyDown', value: 'abc' }] }], [{ type: 'pointer', id: 'x', actions: [{ type: 'pointerMove', x: 0, y: 0, origin: 'file:///secret' }] }]]) await rejected(f.send('POST', '/session/backend.1/actions', { actions }));
  await rejected(f.send('POST', '/session/backend.1/file', { file: 'evil' }));
  f.abort.abort();
});
test('bounded requests, JSON responses, advertised and chunked response limits cancel bodies', async () => {
  const f = fixture();
  await rejected(f.send('POST', '/session', { capabilities: {}, huge: 'x'.repeat(2 * 1024 * 1024) }));
  for (const mode of ['length', 'chunks', 'mime', 'redirect', 'redirected', 'invalid-json']) {
    let cancelled = 0;
    const response = mode === 'invalid-json' ? new Response('{', { headers: { 'content-type': 'application/json' } }) : new Response(new ReadableStream({
      pull(controller) { controller.enqueue(new Uint8Array(1024 * 1024)); }, cancel() { cancelled++; },
    }), { status: mode === 'redirect' ? 302 : 200, headers: { 'content-type': mode === 'mime' ? 'text/html' : 'application/json', ...(mode === 'length' ? { 'content-length': String(6 * 1024 * 1024 + 1) } : {}) } });
    if (mode === 'redirected') Object.defineProperty(response, 'redirected', { value: true });
    const x = fixture(async () => response);
    await rejected(x.send('GET', '/status'));
    if (mode !== 'invalid-json') assert.equal(cancelled, 1);
    assert.equal(response.body.locked, false);
    x.abort.abort();
  }
  f.abort.abort();
});
test('timeout covers fetch AND stalled response consumption, including abort-ignoring fakes', async () => {
  for (const mode of ['fetch', 'body']) {
    let cancelled = 0;
    const f = fixture(async () => mode === 'fetch' ? new Promise(() => {}) : new Response(new ReadableStream({ cancel() { cancelled++; } }), { headers: { 'content-type': 'application/json' } }), { timeoutMs: 20 });
    await rejected(f.create());
    await rejected(f.create());
    if (mode === 'body') assert.equal(cancelled, 1);
    assert.equal(getEventListeners(f.context.signal, 'abort').length, 1);
    f.abort.abort();
    assert.equal(getEventListeners(f.context.signal, 'abort').length, 0);
  }
});
test('lease abort removes bindings/listeners; late responses cannot revive stale state', async () => {
  const gate = deferred(); let count = 0;
  const f = fixture(() => ++count === 1 ? gate.promise : created());
  const pending = f.create(); const failure = rejected(pending);
  f.abort.abort(new Error('secret'));
  await failure;
  gate.resolve(created());
  await rejected(f.create());
  for (let index = 0; index < 30; index++) {
    const abort = new AbortController();
    const context = { ...f.context, signal: abort.signal, resourceId: `resource-${index + 2}` };
    assert.equal((await f.gateway(endpoint, { method: 'POST', path: '/session', body: { capabilities: {} } }, context)).status, 200);
    abort.abort();
    assert.equal(getEventListeners(abort.signal, 'abort').length, 0);
  }
});
test('real local HTTP validates transport, chunking, redirects and response-read cancellation', async t => {
  let mode = 'redirect';
  const reading = deferred();
  const requests = [];
  const hosts = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    hosts.push(req.headers.host);
    if (mode === 'redirect') { res.writeHead(302, { location: 'http://127.0.0.1:1/secret' }); res.end(); return; }
    res.setHeader('content-type', 'application/json');
    if (mode === 'oversized') { res.write('{"value":"'); res.end('x'.repeat(6 * 1024 * 1024)); }
    else if (mode === 'stall') { res.write('{"value":'); reading.resolve(); }
    else { res.write('{"value":'); res.end('{"ready":true,"message":"secret"}}'); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}`;
  const abort = new AbortController();
  const context = { signal: abort.signal, sessionId: 'farm-1', resourceId: 'resource-1' };
  const gateway = createBrowserWebDriverGateway({ timeoutMs: 1000 });
  await rejected(gateway(url, { method: 'GET', path: '/status' }, context));
  mode = 'success';
  assert.equal((await gateway(url, { method: 'GET', path: '/status' }, context)).body.value.ready, true);
  mode = 'oversized';
  await rejected(gateway(url, { method: 'GET', path: '/status' }, context));
  mode = 'stall';
  const pending = rejected(gateway(url, { method: 'GET', path: '/status' }, context));
  await reading.promise;
  abort.abort();
  await pending;
  assert.deepEqual(requests, ['/status', '/status', '/status', '/status']);
  assert.deepEqual(hosts, Array(4).fill('localhost:4444'));
  assert.equal(getEventListeners(context.signal, 'abort').length, 0);
});
test('default HTTP transport preserves the worker Host and JSON bodies through a Firefox session', async t => {
  const requests = [];
  const server = createServer((req, res) => {
    assert.equal(req.headers.origin, undefined);
    assert.equal(Object.keys(req.headers).some(name => name.startsWith('sec-fetch-')), false);
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      requests.push({ method: req.method, path: req.url, host: req.headers.host, body: body ? JSON.parse(body) : undefined });
      const value = req.url === '/session' ? { sessionId: 'firefox-driver', capabilities: { browserName: 'firefox', browserVersion: '130.0' } } :
        req.url.endsWith('/name') ? 'input' : req.url.endsWith('/property/type') ? 'text' : null;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ value }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const abort = new AbortController();
  t.after(() => { abort.abort(); server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}`;
  const context = { signal: abort.signal, sessionId: 'farm-1', resourceId: 'resource-1', browserName: 'firefox', browserVersion: '130.0' };
  const gateway = createBrowserWebDriverGateway({ timeoutMs: 1000 });
  const send = (method, path, body) => gateway(url, { method, path, ...(body === undefined ? {} : { body }) }, context);
  const created = await send('POST', '/session', { capabilities: {} });
  assert.deepEqual(created.body.value, { sessionId: 'firefox-driver', capabilities: { browserName: 'firefox', browserVersion: '130.0' } });
  await send('POST', '/session/firefox-driver/element/element-1/value', { text: 'hello world' });
  await send('DELETE', '/session/firefox-driver');
  assert.deepEqual(requests.map(({ method, path, host }) => ({ method, path, host })), [
    ['POST', '/session'], ['GET', '/session/firefox-driver/element/element-1/name'],
    ['GET', '/session/firefox-driver/element/element-1/property/type'],
    ['POST', '/session/firefox-driver/element/element-1/value'], ['DELETE', '/session/firefox-driver'],
  ].map(([method, path]) => ({ method, path, host: 'localhost:4444' })));
  assert.equal(requests[0].body.capabilities.alwaysMatch.browserVersion, '130.0');
  assert.deepEqual(requests[3].body, { text: 'hello world' });
  assert.equal(requests[4].body, undefined);
});
test('a resource serializes reads as well as writes, while independent leases can proceed', async () => {
  const gate = deferred(); let blocked = false;
  const f = fixture(async url => blocked && url.endsWith('/title') ? gate.promise : url.endsWith('/session') ? created() : reply(null));
  await f.create(); blocked = true;
  const pending = f.send('GET', '/session/backend.1/title');
  await rejected(f.send('GET', '/session/backend.1/title'));
  const other = new AbortController();
  await f.gateway('http://127.0.0.1:4445', { method: 'POST', path: '/session', body: { capabilities: {} } }, { signal: other.signal, sessionId: 'farm-2', resourceId: 'resource-2' });
  gate.resolve(reply('title')); await pending;
  await f.send('POST', '/session/backend.1/back');
  f.abort.abort(); other.abort();
});
test('ordinary JavaScript results with an error property are not protocol errors', async () => {
  const f = fixture(async url => url.endsWith('/session') ? created() : reply({ error: 'application result' }));
  await f.create();
  assert.deepEqual((await f.send('POST', '/session/backend.1/execute/sync', { script: 'return {error:"application result"}', args: [] })).body.value, { error: 'application result' });
  f.abort.abort();
});
test('invalid/expired deadlines neither fetch nor acquire a controller or poison existing bindings', async () => {
  let calls = 0;
  const f = fixture(async url => { calls++; return url.endsWith('/session') ? created() : reply(url.endsWith('/status') ? { ready: true } : null); });
  for (const deadlineAt of [null, '123', NaN, Infinity, -Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1, Date.now() - 1, Date.now()]) {
    f.context.deadlineAt = deadlineAt; await rejected(f.create('manual'));
    assert.equal(calls, 0); assert.equal(getEventListeners(f.context.signal, 'abort').length, 0);
  }
  delete f.context.deadlineAt; assert.equal((await f.send('GET', '/status')).body.value.farmController, null);
  await f.create(); f.context.deadlineAt = Date.now() - 1; await rejected(f.send('GET', '/session/backend.1/title'));
  delete f.context.deadlineAt; await f.send('GET', '/session/backend.1/title'); f.abort.abort();
});
test('shorter command deadlines cover fetch, body and send-keys probes without ending the lease', { timeout: 2000 }, async () => {
  for (const mode of ['fetch', 'body', 'probe', 'status']) {
    let expired = false;
    const f = fixture(async url => {
      if (url.endsWith('/session')) return created();
      if (url.endsWith('/status') && (mode !== 'status' || expired)) return reply({ ready: true });
      if (mode === 'status' && expired) return reply(null);
      if (mode === 'probe' && url.endsWith('/name')) return reply('input');
      return mode === 'body' ? new Response(new ReadableStream(), { headers: { 'content-type': 'application/json' } }) : new Promise(() => {});
    }, { timeoutMs: 10000 });
    await f.create(); f.context.deadlineAt = Date.now() + 30;
    await rejected(f.send(mode === 'probe' ? 'POST' : 'GET', mode === 'status' ? '/status' : '/session/backend.1/' + (mode === 'probe' ? 'element/f.A.d.B.e.1/value' : 'title'), ...(mode === 'probe' ? [{ text: 'hello' }] : [])));
    expired = true; assert.equal(f.context.signal.aborted, false); f.context.deadlineAt = Date.now() + 1000;
    assert.equal((await f.send('GET', '/status')).body.value.farmSessionId, 'backend.1');
    if (mode === 'status') await f.send('GET', '/session/backend.1/title'); else await rejected(f.send('GET', '/session/backend.1/title'));
    f.abort.abort();
  }
});
test('send keys denies file inputs, fails closed on invalid probes, and preserves ordinary text', async () => {
  for (const [tag, type, status] of [['input', 'file', 400], ['INPUT', 'FiLe', 400], ['input', 'text', 200], ['textarea', null, 200], [null, null, null], ['', null, null], ['input', null, null], ['input', '', null]]) {
    let posts = 0;
    const f = fixture(async (url, options) => {
      if (url.endsWith('/session')) return created();
      if (url.endsWith('/name')) return reply(tag);
      if (url.endsWith('/property/type')) return reply(type);
      if (options.method === 'POST') { posts++; assert.equal(JSON.parse(options.body).text, '/etc/passwd\nordinary text'); }
      return reply(null);
    });
    await f.create(); const pending = f.send('POST', '/session/backend.1/element/f.A.d.B.e.1/value', { text: '/etc/passwd\nordinary text' });
    if (status === null) await rejected(pending); else assert.equal((await pending).status, status);
    if (status === 400) await f.send('GET', '/session/backend.1/title');
    assert.equal(posts, status === 200 ? 1 : 0); f.abort.abort();
  }
});
