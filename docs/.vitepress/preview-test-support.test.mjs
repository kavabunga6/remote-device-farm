import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { closePreview, startPreview } from './preview-test-support.mjs';

const badPort = () => new TypeError('fetch failed', { cause: new Error('bad port') });

function fixture(t) {
  const apps = [], events = [], requests = [];
  t.after(async () => { for (const app of apps) await closePreview(app); });
  const serveImpl = async options => {
    assert.deepEqual(options, { root: 'docs-root', port: 0 });
    assert.ok(apps.every(app => !app.server.listening), 'failed previews close before the next start');
    const server = createServer((req, res) => { requests.push(`${req.method} ${req.url}`); res.end(); });
    server.on('listening', () => events.push('listen'));
    server.on('close', () => events.push('close'));
    const app = { server };
    apps.push(app);
    server.listen(0, '127.0.0.1');
    return app;
  };
  return { apps, events, requests, serveImpl };
}

test('bound preview probes retry only bad ports and drain a successful response', async t => {
  const h = fixture(t), response = new Response(null);
  const drain = t.mock.method(response, 'arrayBuffer');
  let probes = 0;
  const preview = await startPreview('docs-root', { serveImpl: h.serveImpl, fetchImpl: async (url, options) => {
    assert.equal(url, `http://127.0.0.1:${h.apps.at(-1).server.address().port}`);
    assert.equal(options.method, 'HEAD'); assert.equal(options.redirect, 'error');
    assert.ok(options.signal instanceof AbortSignal);
    if (++probes < 3) throw badPort();
    return response;
  } });
  assert.equal(preview.app, h.apps[2]);
  assert.equal(preview.origin, `http://127.0.0.1:${preview.app.server.address().port}`);
  assert.equal(probes, 3); assert.equal(drain.mock.callCount(), 1);
  assert.deepEqual(h.events, ['listen', 'close', 'listen', 'close', 'listen']);
  await preview.close(); await preview.close();
  assert.ok(h.apps.every(app => !app.server.listening));
});

test('ten bad-port attempts fail with the original error and no remaining listener', async t => {
  const h = fixture(t), error = badPort();
  let probes = 0;
  await assert.rejects(startPreview('docs-root', { serveImpl: h.serveImpl, fetchImpl: async () => { probes++; throw error; } }), candidate => candidate === error);
  assert.equal(probes, 10); assert.equal(h.apps.length, 10);
  assert.equal(h.events.filter(event => event === 'close').length, 10);
  assert.ok(h.apps.every(app => !app.server.listening && app.server.address() === null));
});

test('unrelated errors and similar messages do not retry an owned preview', async t => {
  for (const error of [new TypeError('fetch failed', { cause: new Error('ECONNRESET') }), new Error('bad port'),
    new TypeError('fetch failed', { cause: new Error('bad port range') }), new DOMException('Probe timed out', 'TimeoutError')]) {
    const h = fixture(t);
    await assert.rejects(startPreview('docs-root', { serveImpl: h.serveImpl, fetchImpl: async () => { throw error; } }), candidate => candidate === error);
    assert.equal(h.apps.length, 1); assert.equal(h.apps[0].server.listening, false);
  }
  const error = badPort();
  let starts = 0;
  await assert.rejects(startPreview('docs-root', { serveImpl: async () => { starts++; throw error; } }), candidate => candidate === error);
  assert.equal(starts, 1, 'a bootstrap error is not a forbidden-port probe');
});

test('failed body reads and unexpected HTTP status are not retried', async t => {
  const h = fixture(t), response = new Response(null), error = badPort();
  t.mock.method(response, 'arrayBuffer', async () => { throw error; });
  await assert.rejects(startPreview('docs-root', { serveImpl: h.serveImpl, fetchImpl: async () => response }), candidate => candidate === error);
  assert.equal(h.apps.length, 1); assert.equal(h.apps[0].server.listening, false);
  const failed = fixture(t);
  await assert.rejects(startPreview('docs-root', { serveImpl: failed.serveImpl, fetchImpl: async () => new Response(null, { status: 503 }) }), /Docs preview returned HTTP 503/);
  assert.equal(failed.apps.length, 1); assert.equal(failed.apps[0].server.listening, false);
});

test('a native fetch forbidden-port rejection closes the injected preview before a real bound retry', async t => {
  const h = fixture(t);
  // Model only the first serve() result. Native fetch must reject this URL before TCP.
  const forbidden = { server: { listening: true, address: () => ({ port: 10080 }), closeAllConnections() {},
    close(callback) { this.listening = false; callback(); } } };
  let starts = 0;
  const preview = await startPreview('docs-root', { serveImpl: async options => {
    if (starts++ === 0) return forbidden;
    assert.equal(forbidden.server.listening, false);
    return h.serveImpl(options);
  } });
  t.after(() => preview.close());
  assert.ok(starts >= 2 && starts <= 10);
  assert.equal(preview.app.server.listening, true);
  assert.equal(preview.origin, `http://127.0.0.1:${preview.app.server.address().port}`);
  assert.deepEqual(h.requests, ['HEAD /']);
});
