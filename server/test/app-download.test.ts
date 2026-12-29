import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { downloadToFile } from '../src/app-store.js';

test('following a redirect closes its response even when the source keeps streaming', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'rdf-download-'));
  let redirectClosed: Promise<unknown> | undefined;
  const server = createServer((req, res) => {
    if (req.url === '/redirect') {
      redirectClosed = once(req.socket, 'close');
      res.writeHead(302, { Location: '/app.apk' });
      res.write('unfinished redirect body');
    } else { res.end('downloaded'); }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    const port = (server.address() as { port: number }).port;
    const file = path.join(directory, 'app.apk');
    const result = await downloadToFile(`http://127.0.0.1:${port}/redirect`, file,
      { allowHttp: true, allowPrivate: true, maxFileBytes: 1024 }, 2000);
    assert.equal(result.size, 10);
    assert.equal(await readFile(file, 'utf8'), 'downloaded');
    assert.ok(redirectClosed);
    const closed = await Promise.race([redirectClosed.then(() => true), delay(1000, false)]);
    assert.equal(closed, true, 'the redirect connection must be released before its body ends');
  } finally {
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith('rdf-download-'));
    await rm(directory, { recursive: true, force: true });
  }
});

test('only the owner can write or remove a download, including timeouts and streamed size failures', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'rdf-download-'));
  const server = createServer((req, res) => {
    const [kind, value] = req.url!.slice(1).split('/');
    if (kind === 'loop') { res.writeHead(302, { Location: '/loop' }); res.end(); return; }
    if (kind === 'slow') { res.write('partial'); return; }
    if (kind === 'credentials') { res.writeHead(307, { Location: 'http://user:pass@example.invalid/app.apk' }); res.end(); return; }
    const size = Number(value);
    if (kind === 'sized') res.setHeader('content-length', size);
    for (let i = 0; i < size; i += 13) res.write(Buffer.alloc(Math.min(13, size - i), 1));
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const origin = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
    const file = path.join(directory, 'owned.apk');
    const options = { allowHttp: true, allowPrivate: true, maxFileBytes: 64 };
    const download = (route: string, timeout = 2000) => downloadToFile(origin + '/' + route, file, options, timeout);
    for (const kind of ['sized', 'streamed']) {
      for (const size of [0, 1, 63, 64, 65, 128, 4096]) {
        const route = kind + '/' + size;
        if (size <= options.maxFileBytes) {
          assert.equal((await download(route)).size, size);
          assert.equal((await readFile(file)).length, size);
          await rm(file);
        } else await assert.rejects(download(route), { code: 'app_too_large' });
        assert.deepEqual(await readdir(directory), []);
      }
    }
    await assert.rejects(download('loop'), { code: 'too_many_redirects' });
    await assert.rejects(download('credentials'), { code: 'url_credentials' });
    await assert.rejects(download('slow', 150), { code: 'download_timeout' });
    assert.deepEqual(await readdir(directory), []);
    const attempts = await Promise.allSettled([download('sized/23'), download('streamed/23')]);
    assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1);
    await assert.rejects(download('sized/65'), { code: 'EEXIST' });
    assert.deepEqual(await readFile(file), Buffer.alloc(23, 1));
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith('rdf-download-'));
    await rm(directory, { recursive: true, force: true });
  }
});
