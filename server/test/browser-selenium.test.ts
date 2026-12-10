import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { apiFixture, memberCredentials } from './support/api-fixture.js';
import { listenHttp } from './support/listen-http.js';

test('official Selenium 4.40 runs through farm HTTP/auth/SQL/gateway, default controller and failure cleanup', async () => {
  const f = await apiFixture();
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rdf-browser-selenium-'));
  const incoming: Array<{ method?: string; url?: string; authorization?: string; client?: string | string[] }> = [];
  // A second listener serves the same production app, recording actual client headers.
  const server = createServer((req, res) => {
    incoming.push({ method: req.method, url: req.url, authorization: req.headers.authorization,
      client: req.headers['x-rdf-webdriver-client'] });
    f.app(req, res);
  });
  const calls: Array<Record<string, unknown>> = [];
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';
  let failureAt = '', controller: string | null = null, driverActive = false;
  try {
    const login = await fetch(f.url + '/api/login', { method: 'POST', headers: { origin: f.url, 'content-type': 'application/json' }, body: JSON.stringify(memberCredentials) });
    assert.equal(login.status, 200); await login.arrayBuffer();
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    const issued = await fetch(f.url + '/api/tokens', { method: 'POST', headers: { origin: f.url, cookie, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Synthetic Selenium example' }) });
    assert.equal(issued.status, 201);
    const token = (await issued.json() as any).token;
    await f.pool.query("UPDATE hosts SET devices=$1,provider_status=$2,provider_capabilities=$3 WHERE id='contract-node'", [
      JSON.stringify([{ kind: 'browser', id: 'chromium-1', state: 'free', capabilities: ['webdriver'], browserName: 'chromium', browserVersion: '140.0' }]),
      JSON.stringify([{ kind: 'browser', platform: 'web', status: 'ready' }]), JSON.stringify({ browser: ['webdriver'] }),
    ]);
    f.hub.command = async (_host, _session, action, params) => {
      if (action === 'start') { controller = null; driverActive = false; return { ready: true, capabilities: ['webdriver'] }; }
      if (action === 'stop' || action === 'kill') { controller = null; driverActive = false; return {}; }
      assert.equal(action, 'webdriver');
      assert.equal(params.client, 'automation');
      assert.deepEqual(Object.keys(params).sort(), (params.method === 'POST' ? ['body', 'client', 'method', 'path'] : ['client', 'method', 'path']));
      assert.doesNotMatch(JSON.stringify(params), new RegExp(token));
      calls.push(params);
      let value: unknown = null;
      if (params.path === '/status') value = { ready: true, message: 'Ready', farmController: controller };
      else if (params.path === '/session') {
        assert.deepEqual(params.body, { capabilities: { firstMatch: [{}], alwaysMatch: { browserName: 'chrome', browserVersion: '140.0' } } });
        controller = 'automation'; driverActive = true;
        value = failureAt === 'malformed-session' ? { sessionId: '../private-path', capabilities: {} }
          : { sessionId: 'official-driver', capabilities: { browserName: 'chrome', browserVersion: '140.0' } };
      } else {
        assert.equal(controller, 'automation');
        assert.equal(driverActive, true);
        if ((failureAt.startsWith('navigation') && String(params.path).endsWith('/url')) ||
            (failureAt.startsWith('delete') && params.method === 'DELETE')) {
          return { status: failureAt.endsWith('http') ? 500 : 200,
            body: { value: { error: 'unknown error', message: 'private provider credential', stacktrace: 'private provider path' } } };
        }
        if (String(params.path).endsWith('/url')) assert.deepEqual(params.body, { url: 'https://example.invalid/authorized-test' });
        else if (String(params.path).endsWith('/title')) value = 'Authorized Test';
        else if (String(params.path).endsWith('/element')) {
          assert.deepEqual(params.body, { using: 'css selector', value: '#authorized-fixture' });
          value = { 'element-6066-11e4-a52e-4f735466cecf': 'element.1' };
        } else if (String(params.path).endsWith('/screenshot')) value = png;
        else if (params.method === 'DELETE') driverActive = false;
        else assert.fail('Unexpected Selenium command');
      }
      return { status: 200, body: { value } };
    };
    const url = await listenHttp(server);
    incoming.length = 0;
    const env: NodeJS.ProcessEnv = { ...process.env, RDF_URL: url, RDF_TOKEN: token, BROWSER_NAME: 'chrome', BROWSER_VERSION: '140.0',
      TEST_URL: 'https://example.invalid/authorized-test', TEST_SELECTOR: '#authorized-fixture', TEST_TITLE: 'Authorized Test' };
    // Exercise inventory selection, not an invented server-side selector.
    delete env.RDF_HOST_ID; delete env.RDF_DEVICE_ID; delete env.SCREENSHOT_PATH;
    const script = fileURLToPath(new URL('../../examples/browser/selenium.mjs', import.meta.url));
    for (const output of [undefined, 'selenium.png']) {
      const result = await promisify(execFile)(process.execPath, [script], { cwd: dir, env: { ...env, ...(output ? { SCREENSHOT_PATH: output } : {}) }, timeout: 20_000 });
      assert.equal(result.stderr, '');
      assert.deepEqual(await readdir(dir), output ? ['selenium.png'] : []);
      if (output) assert.equal((await readFile(path.join(dir, output))).toString('base64'), png);
      assert.equal((await f.pool.query('SELECT id FROM sessions')).rows.length, 0);
    }
    assert.equal(calls.filter(call => String(call.path).endsWith('/screenshot')).length, 1, 'Selenium screenshot is opt-in');
    assert.equal(calls.filter(call => call.method === 'DELETE').length, 2);
    assert.ok(incoming.some(req => req.url === '/api/hosts'));
    const commands = incoming.filter(req => req.url?.includes('/webdriver'));
    assert.ok(commands.some(req => req.method === 'POST' && req.url?.endsWith('/webdriver/session') && req.client === undefined), 'official commands use default automation controller');
    assert.ok(incoming.length > commands.length);
    for (const req of incoming) assert.equal(req.authorization, `Bearer ${token}`);
    for (const mode of ['navigation-http', 'navigation-protocol', 'delete-http', 'delete-protocol', 'malformed-session', 'title']) {
      failureAt = mode;
      await assert.rejects(promisify(execFile)(process.execPath, [script], { cwd: dir,
        env: { ...env, ...(mode === 'title' ? { TEST_TITLE: 'Wrong title' } : {}) }, timeout: 20_000 }), (error: any) => {
        assert.equal(error.code, 1);
        assert.doesNotMatch(error.stderr, /private provider|credential|private-path/);
        assert.ok(!error.stderr.includes(token));
        if (mode.startsWith('delete')) assert.match(error.stderr, /Driver deletion was not confirmed/);
        return true;
      });
      assert.equal((await f.pool.query('SELECT id FROM sessions')).rows.length, 0, mode + ' must release the farm lease');
    }
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    await f.close();
    await rm(dir, { recursive: true, force: true });
  }
});
