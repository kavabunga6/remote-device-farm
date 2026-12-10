import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { apiFixture, memberCredentials } from './support/api-fixture.js';

test('browser fetch example runs through real HTTP with fake RPC, optional output and confirmed release', async () => {
  const f = await apiFixture();
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rdf-browser-example-'));
  const calls: Array<{ action: string; params: Record<string, unknown> }> = [];
  const screenshot = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';
  let failureAt = '';
  try {
    const login = await fetch(f.url + '/api/login', { method: 'POST', headers: { origin: f.url, 'content-type': 'application/json' }, body: JSON.stringify(memberCredentials) });
    assert.equal(login.status, 200); await login.arrayBuffer();
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    const issued = await fetch(f.url + '/api/tokens', { method: 'POST', headers: { origin: f.url, cookie, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Synthetic browser example' }) });
    assert.equal(issued.status, 201);
    const token = (await issued.json() as any).token;
    await f.pool.query("UPDATE hosts SET devices=$1,provider_status=$2,provider_capabilities=$3 WHERE id='contract-node'", [
      JSON.stringify([{ kind: 'browser', id: 'chromium-1', state: 'free', capabilities: ['webdriver'] }]),
      JSON.stringify([{ kind: 'browser', platform: 'web', status: 'ready' }]), JSON.stringify({ browser: ['webdriver'] }),
    ]);
    f.hub.command = async (_host, _session, action, params) => {
      calls.push({ action, params });
      if (action === 'start') {
        await new Promise(resolve => setTimeout(resolve, 100));
        return { ready: true, capabilities: ['webdriver'] };
      }
      if (action === 'stop' || action === 'kill') return {};
      assert.equal(action, 'webdriver');
      assert.equal(params.client, 'automation');
      if ((failureAt.startsWith('navigation') && String(params.path).endsWith('/url')) ||
          (failureAt.startsWith('delete') && params.method === 'DELETE')) {
        return { status: failureAt.endsWith('http') ? 500 : 200,
          body: { value: { error: 'unknown error', message: 'private provider URL and credential', stacktrace: 'private host path' } } };
      }
      return { status: 200, body: { value: params.path === '/session' ? { sessionId: 'synthetic-driver', capabilities: {} }
        : String(params.path).endsWith('/screenshot') ? screenshot : null } };
    };
    const env: NodeJS.ProcessEnv = { ...process.env, RDF_URL: f.url, RDF_TOKEN: token, RDF_HOST_ID: 'contract-node', RDF_DEVICE_ID: 'chromium-1', TEST_URL: 'https://example.invalid/authorized-test' };
    delete env.SCREENSHOT_PATH;
    const script = fileURLToPath(new URL('../../examples/browser/webdriver.mjs', import.meta.url));
    for (const output of [undefined, 'requested.png']) {
      const result = await promisify(execFile)(process.execPath, [script], { cwd: dir, env: { ...env, ...(output ? { SCREENSHOT_PATH: output } : {}) }, timeout: 20_000 });
      assert.equal(result.stderr, '');
      assert.equal((await f.pool.query('SELECT id FROM sessions')).rows.length, 0);
      assert.deepEqual(await readdir(dir), output ? ['requested.png'] : []);
      if (output) assert.equal((await readFile(path.join(dir, output))).toString('base64'), screenshot);
    }
    assert.ok(calls.some(call => call.params.path === '/session/synthetic-driver/url' &&
      (call.params.body as any).url === env.TEST_URL));
    assert.equal(calls.filter(call => call.params.method === 'DELETE' && call.params.path === '/session/synthetic-driver').length, 2);
    for (const mode of ['navigation-http', 'navigation-protocol', 'delete-http', 'delete-protocol']) {
      failureAt = mode;
      await assert.rejects(promisify(execFile)(process.execPath, [script], { cwd: dir, env, timeout: 20_000 }), (error: any) => {
        assert.equal(error.code, 1);
        assert.doesNotMatch(error.stderr, /private provider|credential|private host/);
        assert.match(error.stderr, mode.startsWith('delete') ? /Driver deletion was not confirmed/ : /Farm request failed|WebDriver command failed/);
        return true;
      });
      assert.equal((await f.pool.query('SELECT id FROM sessions')).rows.length, 0, mode + ' must still release the farm session');
    }
    await assert.rejects(promisify(execFile)(process.execPath, [script], { cwd: dir, env: { ...env, SCREENSHOT_PATH: '../escape.png' }, timeout: 5000 }));
    assert.equal((await f.pool.query('SELECT id FROM sessions')).rows.length, 0);
  } finally { await f.close(); await rm(dir, { recursive: true, force: true }); }
});
