import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, readFile, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { config } from './config.mjs';
import { createClient, commandValue, MAX_RESPONSE_BYTES } from './client.mjs';
import { selectResource } from './inventory.mjs';
import { screenshotArtifact } from './artifact.mjs';
import { withLease } from './lease.mjs';

const env = { RDF_URL: 'http://127.0.0.1:4444', RDF_TOKEN: 'synthetic-token', TEST_URL: 'https://example.invalid/' };
const id = '11111111-1111-4111-8111-111111111111';
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';
const json = value => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });

test('config enforces root URLs, exact loopback, bounded tokens and portable artifact paths', () => {
  for (const RDF_URL of ['http://localhost:80', 'http://127.0.0.1', 'http://[::1]:8080', 'https://farm.invalid']) {
    assert.ok(config({ ...env, RDF_URL }));
  }
  for (const RDF_URL of ['http://127.1', 'http://127.0.0.2', 'http://localhost.evil', 'http://farm.invalid',
    'https://u:p@farm.invalid', 'https://farm.invalid/path', 'https://farm.invalid/?q', 'https://farm.invalid/#',
    'https://farm.invalid/#x', ' https://farm.invalid', 'file:///tmp']) {
    assert.throws(() => config({ ...env, RDF_URL }), /RDF_URL/);
  }
  assert.ok(config({ ...env, RDF_URL: 'http://farm.invalid', RDF_ALLOW_INSECURE_HTTP: '1' }));
  for (const RDF_TOKEN of ['x\r\nx', 'x x', 'x'.repeat(4097), '\u00e9']) {
    assert.throws(() => config({ ...env, RDF_TOKEN }), /RDF_TOKEN/);
  }
  for (const SCREENSHOT_PATH of ['../escape.png', 'a\\..\\x.png', 'C:\\x.png', '\\x.png', '/x.png', 'x.jpg', 'x.png:stream']) {
    assert.throws(() => config({ ...env, SCREENSHOT_PATH }), /SCREENSHOT_PATH/);
  }
  assert.throws(() => config({ ...env, RDF_HOST_ID: 'only-one' }), /both/);
});

test('HTTP 200 application error objects are values; malformed W3C failures remain errors', () => {
  for (const value of [{ error: 'application error' }, { error: 'unknown error' }, { error: 'custom', message: '', stacktrace: '' }]) {
    assert.deepEqual(commandValue({ value }), value);
  }
  const value = { error: 'unknown error', message: 'private', stacktrace: 'private' };
  assert.throws(() => commandValue({ value }), /WebDriver command failed/);
  assert.deepEqual(commandValue({ value }, { scriptResult: true }), value);
  assert.throws(() => commandValue({}), /Invalid W3C/);
});

test('inventory uses exact metadata, authoritative explicit IDs and no profile invention', async () => {
  let requests = 0;
  const client = { request: async () => { requests++; return { hosts: [{ id: 'host', status: 'online', devices: [
    { kind: 'browser', id: 'busy', state: 'busy', browserName: 'firefox', browserVersion: '140', capabilities: ['webdriver'] },
    { kind: 'browser', id: 'free', state: 'free', browserName: 'firefox', browserVersion: '140', capabilities: ['webdriver'] },
  ] }] }; } };
  const settings = { browserName: 'firefox', browserVersion: '140' };
  assert.deepEqual(await selectResource(client, settings), { hostId: 'host', deviceId: 'free' });
  await assert.rejects(selectResource(client, { ...settings, browserVersion: '140.*' }), /No free/);
  await assert.rejects(selectResource(client, { ...settings, browserName: 'chrome' }), /No free/);
  assert.deepEqual(await selectResource(client, { hostId: 'explicit', deviceId: 'explicit' }), { hostId: 'explicit', deviceId: 'explicit' });
  assert.equal(requests, 3);
});

test('PNG artifacts require signature, bounded encoding and exclusive private creation', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'rdf-artifact-'));
  const output = path.join(dir, 'shot.png');
  try {
    await assert.rejects(screenshotArtifact(Buffer.from('not PNG').toString('base64'), output), /PNG/);
    await assert.rejects(screenshotArtifact('A'.repeat(MAX_RESPONSE_BYTES), output), /Invalid screenshot/);
    await screenshotArtifact(png, output);
    await assert.rejects(screenshotArtifact(png, output), /exclusively/);
    assert.equal((await readFile(output)).toString('base64'), png);
    if (process.platform !== 'win32') assert.equal((await stat(output)).mode & 0o777, 0o600);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('transport bounds chunked bodies and single-call deadlines, rejects redirects and hides server errors', async () => {
  const server = createServer((req, res) => {
    if (req.url === '/api/large') { res.writeHead(200); res.end('x'.repeat(MAX_RESPONSE_BYTES + 1)); }
    else if (req.url === '/api/hang') { res.writeHead(200); res.write('{'); }
    else if (req.url === '/api/redirect') { res.writeHead(302, { location: '/api/ok' }); res.end(); }
    else if (req.url === '/api/failure') { res.writeHead(500); res.end('private-provider-token'); }
    else res.end('not JSON');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const client = createClient({ ...config(env), base }, new AbortController());
  try {
    await assert.rejects(client.request('GET', '/api/large'), /too large/);
    await assert.rejects(client.request('GET', '/api/redirect'), /unavailable/);
    await assert.rejects(client.request('GET', '/api/failure'), /^Error: Farm request failed \(HTTP 500\)$/);
    await assert.rejects(client.request('GET', '/api/invalid'), /Invalid farm JSON/);
    await assert.rejects(client.request('POST', '/api/oversized', { value: 'x'.repeat(2 * 1024 * 1024) }), /body too large/);
    const start = Date.now();
    await assert.rejects(client.request('GET', '/api/hang', undefined, { deadline: start + 80 }), /timed out/);
    assert.ok(Date.now() - start < 1000);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('a deadline cancels a stalled response reader after headers arrive', { timeout: 2000 }, async () => {
  let cancelled = false;
  const stream = new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode('{')); },
    cancel() { cancelled = true; },
  });
  const client = createClient(config(env), new AbortController(), { fetchImpl: async () => new Response(stream) });
  await assert.rejects(client.request('GET', '/api/sessions', undefined, { deadline: Date.now() + 50 }), /timed out/);
  assert.equal(cancelled, true);
});

test('renewal is single-flight during startup and work; failure aborts work and joins before release', async () => {
  let active = 0, maxActive = 0, renewals = 0, reads = 0, released = 0;
  const signals = new EventEmitter();
  const fetchImpl = async (url, options) => {
    if (url.endsWith('/keepalive')) {
      active++; maxActive = Math.max(active, maxActive);
      await delay(12); active--; renewals++;
      if (renewals === 4) return new Response('{}', { status: 500 });
      return json({});
    }
    if (options.method === 'POST') return json({ session: { id } });
    if (options.method === 'DELETE') { assert.equal(active, 0); released++; return json({ released: true }); }
    if (url.includes('/webdriver')) {
      await delay(5000, undefined, { signal: options.signal });
      return json({ value: null });
    }
    reads++;
    return json({ session: { state: renewals >= 1 ? 'running' : 'starting' } });
  };
  let worked = false;
  await assert.rejects(withLease({ ...config(env), hostId: 'h', deviceId: 'd' }, async ({ client, sessionId }) => {
    worked = true;
    await client.command(sessionId, 'GET', '/session/driver/title');
  }, { signals, renewMs: 8, pollMs: 2, clientOptions: { fetchImpl } }), /Lease renewal failed/);
  assert.equal(worked, true);
  assert.ok(reads > 1, 'renewed while starting');
  assert.equal(maxActive, 1);
  assert.equal(released, 1);
  assert.equal(signals.listenerCount('SIGINT') + signals.listenerCount('SIGTERM'), 0);
  const count = renewals;
  await delay(30);
  assert.equal(renewals, count);
});

test('cleanup total budget bounds hanging individual HTTP calls and still attempts farm release', async () => {
  const calls = [];
  const server = createServer((req, res) => {
    calls.push(req.method + ' ' + req.url);
    if (req.method === 'POST') res.end(JSON.stringify({ session: { id } }));
    else if (req.method === 'GET') res.end(JSON.stringify({ session: { state: 'running' } }));
    // Both driver deletion and farm release deliberately never reply.
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const settings = { ...config(env), base: `http://127.0.0.1:${server.address().port}`, hostId: 'h', deviceId: 'd' };
  const start = Date.now();
  try {
    await assert.rejects(withLease(settings, async ({ client, sessionId, setDriverCleanup }) => {
      setDriverCleanup(options => client.command(sessionId, 'DELETE', '/session/driver', undefined, options));
    }, { cleanupMs: 160 }), /Driver deletion failed/);
    assert.ok(calls.includes(`DELETE /api/sessions/${id}`));
    assert.ok(Date.now() - start < 1500);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('readiness deadline cancels a hanging read while renewal remains independent', async () => {
  let renewals = 0, released = 0;
  const server = createServer((req, res) => {
    if (req.url.endsWith('/keepalive')) { renewals++; res.end('{}'); }
    else if (req.method === 'POST') res.end(JSON.stringify({ session: { id } }));
    else if (req.method === 'DELETE') { released++; res.end('{"released":true}'); }
    // Startup GET hangs beyond the total readiness budget.
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const start = Date.now();
  try {
    await assert.rejects(withLease({ ...config(env), base: `http://127.0.0.1:${server.address().port}`, hostId: 'h', deviceId: 'd' },
      async () => assert.fail('must not become ready'), { startupMs: 150, renewMs: 10 }), /timed out/);
    assert.ok(renewals > 0);
    assert.equal(released, 1);
    assert.ok(Date.now() - start < 1500);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('SIGINT and SIGTERM cancel commands, release leases and remove signal handlers', async () => {
  for (const name of ['SIGINT', 'SIGTERM']) {
    const signals = new EventEmitter();
    let released = 0;
    const fetchImpl = async (_url, options) => {
      if (options.method === 'POST') return json({ session: { id } });
      if (options.method === 'DELETE') { released++; return json({ released: true }); }
      return json({ session: { state: 'running' } });
    };
    await assert.rejects(withLease({ ...config(env), hostId: 'h', deviceId: 'd' }, async ({ signal }) => {
      signals.emit(name);
      await delay(5000, undefined, { signal });
    }, { signals, clientOptions: { fetchImpl } }), /Interrupted/);
    assert.equal(released, 1);
    assert.equal(signals.listenerCount('SIGINT') + signals.listenerCount('SIGTERM'), 0);
  }
});

test('cancellation before creation never posts; ambiguous accepted creation never retries', async t => {
  const logs = [];
  t.mock.method(console, 'error', (...args) => logs.push(args.join(' ')));
  for (const before of [true, false]) {
    const signals = new EventEmitter();
    let posts = 0;
    const fetchImpl = async (url, options) => {
      if (url.endsWith('/hosts')) {
        if (before) signals.emit('SIGINT');
        return json({ hosts: [{ id: 'h', status: 'online', devices: [
          { id: 'd', kind: 'browser', state: 'free', browserName: 'chrome', capabilities: ['webdriver'] },
        ] }] });
      }
      assert.equal(options.method, 'POST');
      posts++;
      // The server may have accepted allocation, but no response ID arrives.
      signals.emit('SIGTERM');
      throw new Error('private network URL and credential');
    };
    await assert.rejects(withLease(config(env), () => assert.fail(), { signals, clientOptions: { fetchImpl } }), /Interrupted/);
    assert.equal(posts, before ? 0 : 1);
    assert.equal(signals.listenerCount('SIGINT') + signals.listenerCount('SIGTERM'), 0);
  }
  assert.equal(logs.length, 1);
  assert.match(logs[0], /outcome unknown.*lease expiry/);
  assert.doesNotMatch(logs[0], /private network|credential/);
});

test('automatic selection retries only explicit 409, at most three times with the same exact criteria', async () => {
  let listings = 0, posts = 0;
  const fetchImpl = async (url, options) => {
    if (url.endsWith('/hosts')) {
      listings++;
      return json({ hosts: [{ id: 'h', status: 'online', devices: [
        { id: 'd', kind: 'browser', state: 'free', browserName: 'firefox', browserVersion: '140', capabilities: ['webdriver'] },
      ] }] });
    }
    posts++;
    assert.deepEqual(JSON.parse(options.body), { hostId: 'h', deviceId: 'd', deviceKind: 'browser', leaseTtlSeconds: 120 });
    return new Response('{}', { status: 409 });
  };
  await assert.rejects(withLease({ ...config(env), browserName: 'firefox', browserVersion: '140' }, () => assert.fail(),
    { clientOptions: { fetchImpl } }), /HTTP 409/);
  assert.equal(listings, 3);
  assert.equal(posts, 3);
});
