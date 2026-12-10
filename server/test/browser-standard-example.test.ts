import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { resourceFixture } from './support/resource-fixture.js';
import { listenHttp } from './support/listen-http.js';
import { once } from 'node:events';

const script = fileURLToPath(new URL('../../examples/browser/standard-selenium.mjs', import.meta.url));
const run = promisify(execFile);
function cliEnvironment(base: string, token: string): NodeJS.ProcessEnv {
  const env = { ...process.env, RDF_URL: base, RDF_TOKEN: token, BROWSER_NAME: 'chrome', BROWSER_VERSION: '123.0',
    RDF_WEBDRIVER_PATH: '/wd/hub',
    TEST_URL: 'https://example.invalid/authorized?secret=synthetic-query', TEST_TITLE: 'Synthetic title',
    SELENIUM_REMOTE_URL: 'http://127.0.0.1:9/unsafe?token=synthetic-override', SELENIUM_BROWSER: 'safari' };
  for (const name of ['RDF_HOST_ID', 'RDF_DEVICE_ID', 'SCREENSHOT_PATH', 'TEST_SELECTOR', 'NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_EXTRA_CA_CERTS']) delete env[name];
  return env;
}
const safeOutput = (text: string, token: string) => {
  assert.ok(!text.includes(token));
  assert.doesNotMatch(text, /synthetic-query|synthetic-override|private provider|private stack/);
};

test('standard-entry CLI uses real Builder, HTTP/auth/SQL and managed quit without pre-allocating a farm lease', async () => {
  const f = await resourceFixture(); f.automate();
  const incoming: Array<{ method?: string; url?: string; authorization?: string }> = [];
  let mode = '', truncatedCreations = 0;
  const server = createServer((req, res) => {
    incoming.push({ method: req.method, url: req.url, authorization: req.headers.authorization });
    const end = res.end;
    res.end = ((...args: any[]) => {
      if (mode === 'truncated' && req.method === 'POST' && /\/session$/.test(req.url || '') && res.statusCode === 200) {
        truncatedCreations++;
        res.setHeader('content-length', 100); res.flushHeaders(); res.write('{"value":');
        setTimeout(() => res.destroy(), 5);
        return res;
      }
      return Reflect.apply(end, res, args);
    }) as typeof res.end;
    f.app(req, res);
  });
  let failedCreationAttempts = 0;
  const command = f.hub.command.bind(f.hub);
  f.hub.command = async (...args) => {
    const [, , action, params] = args;
    if (action === 'webdriver' && mode === 'creation' && params.method === 'POST' && params.path === '/session') {
      failedCreationAttempts++;
      return { status: 500, body: { value: { error: 'unknown error', message: 'private provider token', stacktrace: 'private stack' } } };
    }
    if (action === 'webdriver' && ((mode === 'navigation' && String(params.path).endsWith('/url'))
      || (mode === 'quit' && params.method === 'DELETE'))) {
      return { status: 500, body: { value: { error: 'unknown error', message: 'private provider token', stacktrace: 'private stack' } } };
    }
    return command(...args);
  };
  try {
    const issued = await f.request('POST', '/api/tokens', { name: 'Synthetic standard CLI integration' });
    assert.equal(issued.status, 201);
    const token = (await issued.json() as { token: string }).token;
    const base = await listenHttp(server); incoming.length = 0;
    for (const entryPath of ['', '/wd/hub']) {
      const result = await run(process.execPath, [script], { env: { ...cliEnvironment(base, token), RDF_WEBDRIVER_PATH: entryPath }, timeout: 20_000 });
      assert.match(result.stdout, /Standard Selenium navigation/);
      assert.equal(result.stderr, '');
      safeOutput(result.stdout, token);
      assert.equal((await f.pool.query('SELECT id FROM sessions')).rowCount, 0);
      assert.equal((await f.pool.query('SELECT driver_id FROM webdriver_bindings WHERE session_id IS NOT NULL')).rowCount, 0);
    }
    assert.ok(incoming.length >= 8);
    assert.ok(incoming.every(req => /^\/(?:wd\/hub\/)?session(?:\/|$)/.test(req.url || '')));
    assert.ok(incoming.every(req => req.authorization === 'Bearer ' + token));
    assert.equal(incoming.filter(req => req.method === 'POST' && /\/session$/.test(req.url || '')).length, 2);
    assert.equal(f.calls.filter(call => call.action === 'start').length, 2);
    for (const failure of ['title', 'navigation', 'creation', 'truncated', 'quit']) {
      mode = failure;
      await assert.rejects(run(process.execPath, [script], { env: { ...cliEnvironment(base, token), RDF_WEBDRIVER_PATH: '/wd/hub',
        ...(failure === 'title' ? { TEST_TITLE: 'Different title' } : {}) }, timeout: 20_000 }), (error: any) => {
        assert.equal(error.code, 1);
        safeOutput(error.stdout + error.stderr, token);
        if (failure === 'creation' || failure === 'truncated') assert.match(error.stderr, /Session creation was not confirmed/);
        if (failure === 'quit') assert.match(error.stderr, /quit was not confirmed/);
        return true;
      });
      if (failure === 'quit') {
        const sessions = (await f.pool.query<{ id: string }>('SELECT id FROM sessions')).rows;
        assert.equal(sessions.length, 1, 'failed quit must not claim a released allocation');
        const release = await f.request('DELETE', '/api/sessions/' + sessions[0].id);
        assert.ok(release.ok); await release.arrayBuffer();
        await f.wait(async () => (await f.pool.query('SELECT id FROM sessions')).rowCount === 0);
      } else {
        await f.wait(async () => (await f.pool.query('SELECT id FROM sessions')).rowCount === 0);
      }
    }
    assert.equal(failedCreationAttempts, 1, 'a failed creation must never replay');
    assert.equal(truncatedCreations, 1, 'a truncated creation response must never replay');
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    await f.close();
  }
});

test('standard-entry CLI verifies TLS and accepts a configured private CA without a verification bypass', async t => {
  if (spawnSync('openssl', ['version'], { stdio: 'ignore' }).status !== 0) {
    t.skip('OpenSSL is required to create the ephemeral TLS test certificate'); return;
  }
  const directory = await mkdtemp(path.join(os.tmpdir(), 'rdf-standard-tls-'));
  const certificate = path.join(directory, 'ca.pem'), key = path.join(directory, 'key.pem');
  const made = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '1',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost', '-keyout', key, '-out', certificate], { stdio: 'ignore' });
  assert.equal(made.status, 0, 'ephemeral TLS fixture creation failed');
  const f = await resourceFixture(); f.automate();
  let requests = 0;
  const server = createTlsServer({ key: await readFile(key), cert: await readFile(certificate) }, (req, res) => {
    requests++; f.app(req, res);
  });
  try {
    const issued = await f.request('POST', '/api/tokens', { name: 'Synthetic standard TLS integration' });
    assert.equal(issued.status, 201);
    const token = (await issued.json() as { token: string }).token;
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const address = server.address(); assert.ok(address && typeof address !== 'string');
    const env = cliEnvironment(`https://127.0.0.1:${address.port}`, token);
    await assert.rejects(run(process.execPath, [script], { env, timeout: 20_000 }), (error: any) => {
      assert.equal(error.code, 1); safeOutput(error.stderr, token); return true;
    });
    assert.equal(requests, 0, 'untrusted TLS must fail before authenticated HTTP');
    assert.equal(f.calls.filter(call => call.action === 'start').length, 0);
    const result = await run(process.execPath, [script], { env: { ...env, NODE_EXTRA_CA_CERTS: certificate }, timeout: 20_000 });
    assert.equal(result.stderr, ''); assert.match(result.stdout, /Standard Selenium navigation/);
    assert.ok(requests >= 3);
    assert.equal((await f.pool.query('SELECT id FROM sessions')).rowCount, 0);
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    await f.close();
    await rm(directory, { recursive: true, force: true });
  }
});
