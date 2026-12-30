import test from 'node:test';
import assert from 'node:assert/strict';
import { tarArchive } from './tar-archive.mjs';
import { archiveFile } from './docker-archive.mjs';
async function* chunks(data, step = 23) { for (let offset = 0; offset < data.length; offset += step) yield data.subarray(offset, offset + step); }
const collect = async (data, limit) => { const pieces = []; for await (const chunk of archiveFile(chunks(data), 'rdf-image.tar', limit)) pieces.push(chunk); return Buffer.concat(pieces); };
test('Docker archive extraction handles fragmented headers, payload and padding with backpressure', async () => {
  const data = Buffer.alloc(1400, 17), tar = tarArchive([{ name: 'rdf-image.tar', mode: 0o600, data }]);
  assert.deepEqual(await collect(tar), data);
});
test('archive extraction rejects wrong files, duplicates, oversized payloads, corruption and truncation', async () => {
  const file = { name: 'rdf-image.tar', mode: 0o600, data: Buffer.from('abc') }, valid = tarArchive([file]);
  for (const archive of [tarArchive([{ ...file, name: 'other.tar' }]), tarArchive([file, file]), valid.subarray(0, 514)]) await assert.rejects(collect(archive));
  await assert.rejects(collect(valid, 2));
  const corrupt = Buffer.from(valid); corrupt[2] ^= 1; await assert.rejects(collect(corrupt), /invalid_header/);
});

import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { DockerClient } from './docker.mjs';
async function transport(handler) {
  const socketPath = process.platform === 'win32' ? '\\\\.\\pipe\\rdf-image-import-' + randomUUID() : path.join(os.tmpdir(), 'rdf-image-import-' + randomUUID() + '.sock');
  const server = http.createServer((request, response) => {
    if (request.url.endsWith('/version')) { response.end(JSON.stringify({ ApiVersion: '1.54' })); return; }
    void handler(request, response);
  });
  await new Promise(resolve => server.listen(socketPath, resolve));
  return { docker: new DockerClient(socketPath), close: async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); } };
}
test('the real Docker transport streams only image contents into load and verifies final JSON progress', async () => {
  const payload = Buffer.alloc(2 * 1024 ** 2, 27), archive = tarArchive([{ name: 'rdf-image.tar', mode: 0o600, data: payload }]);
  let received = 0;
  const fixture = await transport(async (request, response) => {
    if (request.url.includes('/archive?')) { response.writeHead(200); response.end(archive); return; }
    assert.equal(request.url, '/v1.54/images/load?quiet=1');
    assert.equal(request.headers['content-type'], 'application/x-tar');
    for await (const chunk of request) { assert.ok(chunk.every(byte => byte === 27)); received += chunk.length; }
    response.end('{"stream":"Loaded image"}\n');
  });
  try { await fixture.docker.importImageArchive('worker'); assert.equal(received, payload.length); }
  finally { await fixture.close(); }
});
test('abort stops both the archive producer and load request while output is incomplete', { timeout: 5000 }, async () => {
  const controller = new AbortController(); let producerClosed, consumerClosed;
  const producer = new Promise(resolve => { producerClosed = resolve; }), consumer = new Promise(resolve => { consumerClosed = resolve; });
  const full = tarArchive([{ name: 'rdf-image.tar', mode: 0o600, data: Buffer.alloc(1024 ** 2, 17) }]);
  const fixture = await transport(async (request, response) => {
    if (request.url.includes('/archive?')) { response.on('close', producerClosed); response.writeHead(200); response.write(full.subarray(0, 1536)); return; }
    request.on('close', consumerClosed); request.on('data', () => controller.abort(new Error('test cancellation')));
  });
  try { await assert.rejects(fixture.docker.importImageArchive('worker', { signal: controller.signal }), /test cancellation/); await Promise.all([producer, consumer]); }
  finally { await fixture.close(); }
});

test('slow Docker loads can pause reads without a separate archive socket timeout', { timeout: 10000 }, async t => {
  const get = http.get;
  const idleTimers = [];
  t.mock.method(http, 'get', (options, callback) => {
    const request = get(options, callback);
    if (options.path.includes('/archive?')) {
      idleTimers.push(t.mock.method(request, 'setTimeout'));
      assert.ok(options.signal instanceof AbortSignal);
    }
    return request;
  });
  let archive, producer, received;
  const fixture = await transport(async (request, response) => {
    if (request.url.includes('/archive?')) {
      // Wait until load consumes a byte before completing the source. A
      // buffering importer would deadlock even on the smallest test case.
      producer = response;
      response.write(archive.subarray(0, 513));
      return;
    }
    for await (const chunk of request) {
      // Respect producer backpressure too. One large write inside the
      // consumer's read loop can block a Windows named pipe.
      if (!received.length) Readable.from(chunks(archive.subarray(513), 16_384)).pipe(producer);
      received.push(chunk);
    }
    response.end('{"stream":"Loaded image"}\n');
  });
  try {
    for (const size of [1, 511, 512, 513, 65535, 65536, 65537, 1024 ** 2 + 1]) {
      const data = Buffer.allocUnsafe(size);
      for (let i = 0; i < size; i++) data[i] = (i * 73 + size) & 255;
      archive = tarArchive([{ name: 'rdf-image.tar', mode: 0o600, data }]);
      received = [];
      await fixture.docker.importImageArchive('worker');
      assert.deepEqual(Buffer.concat(received), data);
    }
    assert.equal(idleTimers.length, 8);
    for (const timer of idleTimers) assert.equal(timer.mock.callCount(), 0);
  } finally { await fixture.close(); }
});

for (const failure of ['deadline', 'disconnect', 'early reply', 'docker error']) {
  test('an interrupted load closes both directions without retry: ' + failure, { timeout: 5000 }, async t => {
    const deadline = new AbortController();
    t.mock.method(AbortSignal, 'timeout', ms => {
      assert.equal(ms, 30 * 60_000);
      return deadline.signal;
    });
    const archive = tarArchive([{ name: 'rdf-image.tar', mode: 0o600, data: Buffer.alloc(4096, 42) }]);
    const requests = [];
    let producer, producerClosed, consumerClosed;
    const fixture = await transport((request, response) => {
      requests.push(request.method);
      if (request.url.includes('/archive?')) {
        producer = response;
        producerClosed = new Promise(resolve => response.once('close', resolve));
        response.write(archive.subarray(0, 1024));
        return;
      }
      consumerClosed = new Promise(resolve => response.once('close', resolve));
      request.once('data', () => {
        if (failure === 'deadline') deadline.abort();
        if (failure === 'disconnect') producer.destroy();
        if (failure === 'early reply') response.end('{"stream":"Loaded image"}\n');
        if (failure === 'docker error') response.end('{"error":"load rejected"}');
      });
    });
    try {
      const expected = {
        deadline: /build_import_timeout/, disconnect: /build_import_interrupted/,
        'early reply': /build_archive_incomplete/, 'docker error': /load rejected/,
      };
      await assert.rejects(fixture.docker.importImageArchive('worker'), expected[failure]);
      await Promise.all([producerClosed, consumerClosed]);
      assert.deepEqual(requests, ['GET', 'POST']);
    } finally { await fixture.close(); }
  });
}
