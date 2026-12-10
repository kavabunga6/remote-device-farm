import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { Builder } from 'selenium-webdriver';
import { MAX_RESPONSE_BYTES } from './client.mjs';
import { standardConfig, standardTransport } from './standard-transport.mjs';

const token = 'synthetic-standard-entry-token';
const environment = { RDF_URL: 'http://127.0.0.1:4444', RDF_TOKEN: token, TEST_URL: 'https://example.invalid/' };
async function listener(handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return { base: `http://127.0.0.1:${server.address().port}`, close: async () => {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  } };
}
const build = (settings, transport) => new Builder().disableEnvironmentOverrides()
  .usingServer(settings.base + settings.entryPath).usingHttpAgent(transport.agent)
  .withCapabilities({ browserName: 'chrome' }).build();
const reply = (res, value) => res.end(JSON.stringify({ value }));
const bounded = (pending, ms = 1000) => {
  let timer;
  return Promise.race([pending, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Local test boundary exceeded')), ms);
  })]).finally(() => clearTimeout(timer));
};

test('standard config preserves strict shared validation and disallows TLS/plaintext bypasses', () => {
  assert.equal(standardConfig(environment).entryPath, '/wd/hub');
  assert.equal(standardConfig({ ...environment, RDF_WEBDRIVER_PATH: '' }).entryPath, '');
  for (const RDF_WEBDRIVER_PATH of ['/other', '/wd/hub?token=x', 'http://other.invalid']) {
    assert.throws(() => standardConfig({ ...environment, RDF_WEBDRIVER_PATH }), /RDF_WEBDRIVER_PATH/);
  }
  assert.throws(() => standardConfig({ ...environment, NODE_TLS_REJECT_UNAUTHORIZED: '0' }), /TLS verification/);
  assert.throws(() => standardConfig({ ...environment, RDF_URL: 'http://farm.invalid', RDF_ALLOW_INSECURE_HTTP: '1' }), /HTTPS/);
});

test('stock Builder authenticates every request and cleanup still works after work cancellation', async () => {
  const calls = [];
  let entered;
  const navigation = new Promise(resolve => { entered = resolve; });
  const server = await listener((req, res) => {
    calls.push({ method: req.method, path: req.url, authorization: req.headers.authorization });
    if (req.method === 'POST' && req.url === '/wd/hub/session') reply(res, { sessionId: 'native-driver', capabilities: {} });
    else if (req.url.endsWith('/url')) entered();
    else reply(res, null);
  });
  const controller = new AbortController();
  const settings = { base: server.base, token, entryPath: '/wd/hub' };
  const transport = standardTransport(settings, controller.signal, { commandMs: 200, cleanupMs: 200 });
  try {
    const driver = await build(settings, transport);
    transport.ready();
    const pending = driver.get('https://example.invalid/');
    await navigation;
    controller.abort();
    await assert.rejects(pending, /interrupted/);
    transport.cleanup();
    await driver.quit();
    assert.deepEqual(calls.map(c => c.method), ['POST', 'POST', 'DELETE']);
    assert.ok(calls.every(c => c.authorization === 'Bearer ' + token));
  } finally { transport.close(); await server.close(); }
});

test('redirects and ambiguous resets are not followed or retried by stock Selenium', async () => {
  let redirected = 0;
  const other = await listener((_req, res) => { redirected++; reply(res, null); });
  try {
    for (const mode of ['redirect', 'reset', 'server-error', 'unauthorized']) {
      let requests = 0;
      const server = await listener((req, res) => {
        requests++;
        if (mode === 'reset') req.socket.destroy();
        else if (mode === 'server-error' || mode === 'unauthorized') {
          res.writeHead(mode === 'server-error' ? 500 : 401); res.end('private provider details');
        }
        else { res.writeHead(302, { location: other.base + '/private?token=synthetic-private' }); res.end(); }
      });
      const settings = { base: server.base, token, entryPath: '' };
      const transport = standardTransport(settings, new AbortController().signal);
      try {
        await assert.rejects(build(settings, transport), /redirects|unavailable|HTTP 500|HTTP 401/);
        await delay(50);
        assert.equal(requests, 1, 'a command with unknown outcome must never replay');
        assert.equal(redirected, 0);
        assert.equal(transport.creationUncertain, mode !== 'unauthorized');
      } finally { transport.close(); await server.close(); }
    }
  } finally { await other.close(); }
});

test('absolute request deadlines and response limits bound headers and streamed bodies', async () => {
  for (const mode of ['headers', 'body', 'length', 'chunked']) {
    const server = await listener((_req, res) => {
      if (mode === 'headers') return;
      if (mode === 'body') { res.writeHead(200); res.write('{'); return; }
      if (mode === 'length') res.writeHead(200, { 'content-length': MAX_RESPONSE_BYTES + 1 });
      res.end('x'.repeat(MAX_RESPONSE_BYTES + 1));
    });
    const settings = { base: server.base, token, entryPath: '' };
    const transport = standardTransport(settings, new AbortController().signal, { creationMs: 200 });
    const start = Date.now();
    try {
      await assert.rejects(build(settings, transport), /deadline|too large/);
      assert.ok(Date.now() - start < 2000);
    } finally { transport.close(); await server.close(); }
  }
});

test('quit has an independent bounded budget after work cancellation', async () => {
  let deletes = 0;
  const server = await listener((req, res) => {
    if (req.method === 'POST') reply(res, { sessionId: 'native-driver', capabilities: {} });
    else deletes++;
  });
  const controller = new AbortController();
  const settings = { base: server.base, token, entryPath: '' };
  const transport = standardTransport(settings, controller.signal, { cleanupMs: 80 });
  try {
    const driver = await build(settings, transport);
    transport.ready(); controller.abort(); transport.cleanup();
    const start = Date.now();
    await assert.rejects(driver.quit(), /deadline/);
    assert.equal(deletes, 1);
    assert.ok(Date.now() - start < 1000);
  } finally { transport.close(); await server.close(); }
});

test('truncated 2xx bodies reject stock Builder instead of surviving their absolute deadline', async () => {
  for (const length of [undefined, 100]) {
    const server = await listener((_req, res) => {
      res.writeHead(200, length ? { 'content-length': length } : {}); res.flushHeaders();
      res.write('{"value":');
      setTimeout(() => res.destroy(), 5);
    });
    const settings = { base: server.base, token, entryPath: '' };
    const transport = standardTransport(settings, new AbortController().signal, { creationMs: 80 });
    try {
      await assert.rejects(bounded(build(settings, transport)), /interrupted|deadline/);
      assert.equal(transport.creationUncertain, true);
    } finally { transport.close(); await server.close(); }
  }
});

test('foreign destinations and oversized bodies are rejected before authentication or transmission', async () => {
  let requests = 0;
  const server = await listener((_req, res) => { requests++; reply(res, null); });
  const other = await listener((_req, res) => { requests++; reply(res, null); });
  const settings = { base: server.base, token, entryPath: '' };
  try {
    for (const mode of ['destination', 'body']) {
      const transport = standardTransport(settings, new AbortController().signal);
      try {
        const builder = new Builder().disableEnvironmentOverrides()
          .usingServer(mode === 'destination' ? other.base : server.base).usingHttpAgent(transport.agent)
          .withCapabilities({ browserName: 'chrome', ...(mode === 'body' ? { 'synthetic:large': 'x'.repeat(2 * 1024 * 1024) } : {}) });
        await assert.rejects(builder.build(), /Unexpected WebDriver destination|body too large/);
        assert.equal(requests, 0);
      } finally { transport.close(); }
    }
  } finally { await server.close(); await other.close(); }
});
