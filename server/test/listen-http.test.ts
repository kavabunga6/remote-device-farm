import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import type { Pool } from 'pg';
import { AgentHub } from '../src/agent.js';
import { apiFixture } from './support/api-fixture.js';
import { listenHttp } from './support/listen-http.js';
import { unprobedHttpListeners } from './support/http-fixture-sources.mjs';

const badPort = () => new TypeError('fetch failed', { cause: new Error('bad port') });

test('HTTP fixture guard catches direct and chained binds but preserves other transports', () => {
  const header = "import { createServer } from 'node:http';\n";
  assert.deepEqual(unprobedHttpListeners(header + "const server = createServer(); server.listen(0, '127.0.0.1');\nfetch(url);"), [2]);
  assert.deepEqual(unprobedHttpListeners(header + "createServer().listen(0, '127.0.0.1'); globalThis.fetch(url);"), [2]);
  assert.deepEqual(unprobedHttpListeners(header + "await listenHttp(server); fetch(url);"), []);
  assert.deepEqual(unprobedHttpListeners("import { createServer } from 'node:net';\nserver.listen(0); fetch(url);"), []);
  assert.deepEqual(unprobedHttpListeners(header + "server.listen(0); request(url);"), []);
  assert.deepEqual(unprobedHttpListeners(header + "// node-http-only: download origin uses the native client\norigin.listen(0);\nfetch(otherUrl);"), []);
  assert.deepEqual(unprobedHttpListeners(header + "// node-http-only: first origin\norigin.listen(0);\nother.listen(0); fetch(url);"), [4]);
  assert.deepEqual(unprobedHttpListeners(header + "const sample = 'server.listen(0); fetch(url)';"), []);
});

test('fetch-backed HTTP fixtures use bound-listener readiness before making requests', async () => {
  const directory = new URL('./', import.meta.url);
  const failures: string[] = [];
  for (const name of (await readdir(directory)).filter(name => name.endsWith('.test.ts')).sort()) {
    const source = await readFile(new URL(name, directory), 'utf8');
    for (const line of unprobedHttpListeners(source)) failures.push(`${name}:${line}`);
  }
  assert.deepEqual(failures, [], 'Use listenHttp for fetch-backed ephemeral HTTP listeners');
});

test('ephemeral listeners retry only bad-port probes, close before rebinding, and drain the successful probe', async t => {
  const server = createServer();
  t.after(() => { server.closeAllConnections(); server.close(); });
  const listen = t.mock.method(server, 'listen');
  const events: string[] = [];
  server.on('listening', () => events.push('listen'));
  server.on('close', () => events.push('close'));
  const response = new Response(null);
  const drain = t.mock.method(response, 'arrayBuffer');
  let probes = 0;
  const url = await listenHttp(server, 0, async (input, options) => {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    assert.equal(input, `http://127.0.0.1:${address.port}/api/config`);
    assert.equal(options?.method, 'HEAD');
    assert.equal(options?.redirect, 'error');
    assert.ok(options?.signal instanceof AbortSignal);
    if (++probes < 3) throw badPort();
    return response;
  });
  assert.match(url, /^http:\/\/127\.0\.0\.1:[0-9]+$/);
  assert.deepEqual(events, ['listen', 'close', 'listen', 'close', 'listen']);
  assert.equal(drain.mock.callCount(), 1);
  assert.equal(server.listening, true);
  assert.equal(listen.mock.callCount(), 3);
  for (const call of listen.mock.calls) assert.deepEqual(call.arguments, [0, '127.0.0.1']);
});

test('bad-port exhaustion makes exactly ten attempts and leaves no listener', async () => {
  const server = createServer();
  const error = badPort();
  let probes = 0;
  let closes = 0;
  server.on('close', () => closes++);
  await assert.rejects(listenHttp(server, 0, async () => { probes++; throw error; }), candidate => candidate === error);
  assert.equal(probes, 10);
  assert.equal(closes, 10);
  assert.equal(server.listening, false);
  assert.equal(server.address(), null);
});

test('explicit requested ports fail bad-port probes without fallback', async t => {
  const server = createServer();
  const listen = server.listen.bind(server);
  // Keep the explicit-port branch deterministic without claiming a particular OS port.
  const requestedPort = 6667;
  const calls = t.mock.method(server, 'listen', ((port: number, host: string) => {
    assert.equal(port, requestedPort);
    return listen(0, host);
  }) as typeof server.listen);
  const error = badPort();
  await assert.rejects(listenHttp(server, requestedPort, async () => { throw error; }), candidate => candidate === error);
  assert.equal(calls.mock.callCount(), 1);
  assert.equal(server.listening, false);
});

test('unrelated network errors, similar text and body failures are never retried', async t => {
  for (const error of [new TypeError('fetch failed', { cause: new Error('ECONNRESET') }),
    new Error('bad port'), new TypeError('fetch failed', { cause: new Error('bad port range') }),
    new DOMException('Probe timed out', 'TimeoutError')]) {
    const server = createServer();
    let probes = 0;
    await assert.rejects(listenHttp(server, 0, async () => { probes++; throw error; }), candidate => candidate === error);
    assert.equal(probes, 1);
    assert.equal(server.listening, false);
  }
  const server = createServer();
  const response = new Response(null);
  const error = new Error('body failed');
  t.mock.method(response, 'arrayBuffer', async () => { throw error; });
  let probes = 0;
  await assert.rejects(listenHttp(server, 0, async () => { probes++; return response; }), candidate => candidate === error);
  assert.equal(probes, 1);
  assert.equal(server.listening, false);
});

test('a real loopback HEAD probe succeeds and returns the still-bound listener', async t => {
  const requests: string[] = [];
  const server = createServer((req, res) => { requests.push(`${req.method} ${req.url}`); res.end(); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = await listenHttp(server);
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  assert.equal(url, `http://127.0.0.1:${address.port}`);
  assert.deepEqual(requests, ['HEAD /api/config']);
});

test('fixture exhaustion also disposes application services and closes its database pool', async t => {
  const error = badPort();
  const probe = t.mock.method(globalThis, 'fetch', async () => { throw error; });
  const dispose = t.mock.method(AgentHub.prototype, 'dispose');
  await assert.rejects(apiFixture(), candidate => candidate === error);
  assert.equal(probe.mock.callCount(), 10);
  assert.equal(dispose.mock.callCount(), 1);
  const hub = dispose.mock.calls[0]!.this as unknown as { pool: Pool };
  await assert.rejects(hub.pool.query('SELECT 1'));
});
