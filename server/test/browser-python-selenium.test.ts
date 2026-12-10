import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { createBrowserWebDriverGateway } from '../../agent/src/browser-webdriver.mjs';
import { resourceFixture } from './support/resource-fixture.js';
import { listenHttp } from './support/listen-http.js';

const run = promisify(execFile);
const root = fileURLToPath(new URL('../../', import.meta.url));

test('stock Python Selenium creates and quits through real HTTP/auth/SQL and the agent capability policy', { timeout: 45_000 }, async t => {
  const python = process.env.RDF_TEST_PYTHON;
  if (!python) { t.skip('Set RDF_TEST_PYTHON to the interpreter with examples/browser/python requirements installed'); return; }
  const installed = await run(python, ['-c', 'import selenium; print(selenium.__version__)'], { timeout: 5000, windowsHide: true });
  assert.equal(installed.stdout.trim(), '4.54.0');
  const f = await resourceFixture();
  const leases = new Map<string, AbortController>();
  const forwarded: Array<Record<string, any>> = [];
  const incoming: Array<{ status: number; authenticated: boolean; capabilities?: any }> = [];
  const version = '123.0';
  let token = '';
  const gateway = createBrowserWebDriverGateway({ fetchImpl: async (url: string, options: any) => {
    if (options.method === 'POST' && url.endsWith('/session')) {
      forwarded.push(JSON.parse(options.body));
      return Response.json({ value: { sessionId: 'python-driver', capabilities: { browserName: 'chrome', browserVersion: version } } });
    }
    return Response.json({ value: options.method === 'GET' && url.endsWith('/title') ? 'Synthetic title' : null });
  } });
  const command = f.hub.command.bind(f.hub);
  f.hub.command = async (host, session, action, params, timeout, input, signal, deadlineAt) => {
    if (action === 'start') leases.set(session, new AbortController());
    if (action === 'stop' || action === 'kill') { leases.get(session)?.abort(); leases.delete(session); }
    if (action !== 'webdriver') return command(host, session, action, params, timeout, input, signal, deadlineAt);
    const lease = leases.get(session); assert.ok(lease);
    return gateway('http://127.0.0.1:4444', params, { signal: lease.signal, sessionId: session, resourceId: session,
      browserName: 'chromium', browserVersion: version, ...(deadlineAt === undefined ? {} : { deadlineAt }) });
  };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []; let bytes = 0;
    req.on('data', chunk => { bytes += chunk.length; if (bytes <= 65536) chunks.push(chunk); });
    res.once('finish', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
      incoming.push({ status: res.statusCode, authenticated: req.headers.authorization === 'Bearer ' + token,
        ...(body?.capabilities ? { capabilities: body.capabilities } : {}) });
    });
    f.app(req, res);
  });
  try {
    await f.pool.query('UPDATE hosts SET devices=$1', [JSON.stringify(f.devices.map(d => d.id === 'chrome' ? { ...d, browserName: 'chromium' } : d))]);
    f.automate();
    const issued = await f.request('POST', '/api/tokens', { name: 'Synthetic Python integration' });
    assert.equal(issued.status, 201); token = (await issued.json() as { token: string }).token;
    const base = await listenHttp(server); incoming.length = 0;
    const env = Object.fromEntries(['SystemRoot', 'WINDIR', 'PATH', 'TEMP', 'TMP'].filter(k => process.env[k] !== undefined).map(k => [k, process.env[k]!])) as NodeJS.ProcessEnv;
    Object.assign(env, { PYTHONPATH: root, PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1', RDF_URL: base, RDF_TOKEN: token, BROWSER_VERSION: version });
    const snippet = `from examples.browser.python.remote_chrome import remote_session,settings\nwith remote_session(settings(require_target=False)) as driver:\n assert driver.title == 'Synthetic title'\nprint('Python create/title/quit completed')\n`;
    const child = await run(python, ['-c', snippet], { cwd: root, env, timeout: 25_000, maxBuffer: 16_384, windowsHide: true });
    assert.equal(child.stdout.trim(), 'Python create/title/quit completed'); assert.equal(child.stderr, '');
    assert.equal(incoming.length, 3); assert.ok(incoming.every(r => r.authenticated && r.status === 200));
    assert.equal(incoming[0].capabilities.alwaysMatch['se:remoteUrl'], base + '/wd/hub', 'stock client metadata must reach the server');
    assert.equal(forwarded.length, 1);
    assert.equal(forwarded[0].capabilities.alwaysMatch['goog:chromeOptions'].binary, '/usr/bin/chromium');
    assert.ok(!JSON.stringify(forwarded).includes('se:remoteUrl'));
    assert.equal((await f.pool.query('SELECT id FROM sessions')).rowCount, 0);
    assert.equal((await f.pool.query('SELECT driver_id FROM webdriver_bindings WHERE session_id IS NOT NULL')).rowCount, 0);
  } finally {
    for (const controller of leases.values()) controller.abort();
    server.closeAllConnections();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    await f.close();
  }
});
