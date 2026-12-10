import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { browserContainerHttp } from '../browser-container-http.mjs';
import { code } from './browser-test-support.mjs';

const entry = { mediaEndpoint: 'http://127.0.0.1:49153' };

test('input deadline and Host headers come only from trusted context and cap lifetime at five seconds', async t => {
  const now = 1_800_000_000_000;
  t.mock.method(Date, 'now', () => now);
  const headers = [];
  const runtime = browserContainerHttp(async (_url, init) => {
    headers.push(init.headers);
    return Response.json({ ok: true });
  });
  const payload = { kind: 'key', key: 'Enter', deadlineAt: now + 90_000,
    headers: { 'X-RDF-Deadline-At': String(now + 90_000), Host: 'attacker:1' } };
  for (const deadlineAt of [undefined, now + 20_000, now + 1000]) {
    await runtime.desktopInput(entry, payload, { deadlineAt });
  }
  assert.deepEqual(headers.map(value => value['X-RDF-Deadline-At']), [String(now + 5000), String(now + 5000), String(now + 1000)]);
  assert.ok(headers.every(value => value.Host === 'localhost:9000'));
});

test('input rechecks deadline after serialization and does not send expired work', async t => {
  let now = 1_800_000_000_000, calls = 0;
  t.mock.method(Date, 'now', () => now);
  const runtime = browserContainerHttp(async () => { calls++; return Response.json({ ok: true }); });
  await assert.rejects(runtime.desktopInput(entry, { toJSON() { now += 6000; return { kind: 'key', key: 'Enter' }; } }), code('browser_input_deadline'));
  assert.equal(calls, 0);
});

test('only exact pre-execution status and error pairs are safe rejections', async () => {
  for (const [status, error, expected] of [
    [400, 'input_rejected', 'browser_input_rejected'],
    [408, 'input_expired', 'browser_input_deadline'],
    [409, 'input_busy', 'browser_input_rejected'],
    [400, 'input_expired', 'browser_input_outcome_unknown'],
    [408, 'input_rejected', 'browser_input_outcome_unknown'],
    [409, 'input_rejected', 'browser_input_outcome_unknown'],
    [500, 'input_rejected', 'browser_input_outcome_unknown'],
    [503, 'input_busy', 'browser_input_outcome_unknown'],
  ]) {
    const runtime = browserContainerHttp(async () => Response.json({ code: error }, { status }));
    await assert.rejects(runtime.desktopInput(entry, {}), code(expected));
  }
  const spoofed = browserContainerHttp(async () => { throw Object.assign(new Error('transport'), { code: 'browser_input_rejected' }); });
  await assert.rejects(spoofed.desktopInput(entry, {}), code('browser_input_outcome_unknown'));
});

test('unreadable, oversized and stalled rejection bodies retain unknown outcome semantics', async () => {
  for (const response of [
    () => new Response('not json', { status: 400, headers: { 'content-type': 'application/json' } }),
    () => new Response('{"code":"input_rejected"}', { status: 400 }),
    () => Response.json({ code: 'input_rejected' }, { status: 400, headers: { 'content-length': '65537' } }),
    () => Response.json({ code: 'input_rejected', text: 'x'.repeat(65536) }, { status: 400 }),
    () => new Response(new ReadableStream({}), { status: 400, headers: { 'content-type': 'application/json' } }),
  ]) {
    const runtime = browserContainerHttp(async () => response());
    await assert.rejects(runtime.desktopInput(entry, {}, { deadlineAt: Date.now() + 100 }), code('browser_input_outcome_unknown'));
  }
});

test('native transport parses known rejection bodies with the actual HTTP status', async t => {
  let status = 400, error = 'input_rejected';
  const worker = http.createServer(async (request, response) => {
    assert.equal(request.url, '/input');
    assert.equal(request.headers.host, 'localhost:9000');
    assert.equal(request.headers.origin, undefined);
    assert.equal(Object.keys(request.headers).some(name => name.startsWith('sec-fetch-')), false);
    assert.ok(Number(request.headers['x-rdf-deadline-at']) > Date.now());
    assert.ok(Number(request.headers['content-length']) > 0);
    assert.equal(request.headers['transfer-encoding'], undefined);
    for await (const _chunk of request) { /* Drain the bounded JSON input. */ }
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ code: error }));
  });
  await new Promise(resolve => worker.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { worker.closeAllConnections(); worker.close(resolve); }));
  const runtime = browserContainerHttp();
  const resource = { mediaEndpoint: `http://127.0.0.1:${worker.address().port}` };
  for (const [nextStatus, nextError, expected] of [
    [400, 'input_rejected', 'browser_input_rejected'], [408, 'input_expired', 'browser_input_deadline'],
    [409, 'input_busy', 'browser_input_rejected'], [500, 'input_rejected', 'browser_input_outcome_unknown'],
  ]) {
    status = nextStatus; error = nextError;
    await assert.rejects(runtime.desktopInput(resource, { kind: 'text', text: 'x'.repeat(1001) }), code(expected));
  }
});
