import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import express from 'express';
import { ApiError, route } from '../src/http-common.js';
import { configureBodyDeadline, sessionUpload } from '../src/session-upload.js';
import { sendSessionFile, TRANSFER_CHUNK_BYTES } from '../src/session-transfer.js';
import type { ServerContext } from '../src/server-context.js';
import { listenHttp } from './support/listen-http.js';
import { AppTransfers } from '../../agent/src/app-transfer.mjs';
import { sha256File } from '../src/app-store.js';

const endpoint = '/api/sessions/11111111-aaaa-4bbb-8ccc-000000000001/files';
const MiB = 1024 * 1024;

async function harness(t: test.TestContext, free?: () => Promise<bigint>) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'upload-http-'));
  const stage = path.join(root, '_session-uploads');
  const volume = path.join(root, 'agent');
  await mkdir(volume);
  const state = { old: false, failChunk: false, rejectFinish: false, revoked: false };
  const writes: { command: string; devicePath: string; sha: string }[] = [];
  const actions: string[] = [];
  const chunks: number[] = [];
  const transfers = new AppTransfers({
    connect: async () => {},
    run: async (_serial: string, args: string[]) => {
      const file = args[0] === 'push' ? args[1] : args[2];
      writes.push({ command: args[0], devicePath: args[2], sha: await sha256File(file) });
      return { exitCode: 0, stdout: 'Success' };
    },
  }, { tmpRoot: volume });
  const auth = { user: { id: 'tester', role: 'admin' }, via: 'token' };
  const context = {
    auth: { authenticate: async () => state.revoked ? null : auth },
    current: () => auth,
    config: { apps: { dir: root } },
    activity: { touch() {} },
    ownedSession: async (id: string) => ({ id, hostId: 'host', state: 'running' }),
    hub: { command: async (_host: string, id: string, action: string, args: any) => {
      actions.push(action);
      switch (action) {
        case 'app-begin': {
          const result = await transfers.begin(id, args);
          return state.old ? { transferId: result.transferId } : result;
        }
        case 'app-chunk': {
          chunks.push(Buffer.byteLength(args.contentBase64, 'base64'));
          if (state.failChunk) throw new ApiError(507, 'upload_storage_full', 'No space');
          if (state.rejectFinish) state.revoked = true;
          return transfers.chunk(id, args);
        }
        case 'app-finish': return transfers.finish(id, 'device', args);
        case 'app-abort': return transfers.abort(id, args.transferId);
        case 'file': return { installed: args.install };
        default: throw new Error('unexpected command');
      }
    } },
  } as unknown as ServerContext;
  const app = express();
  app.post('/api/sessions/:id/files', route(sessionUpload(context, free)));
  app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (!(err instanceof ApiError)) console.error(err);
    res.status(err instanceof ApiError ? err.status : 500).json({ code: err instanceof ApiError ? err.code : 'unexpected' });
  });
  const server = createServer(app);
  configureBodyDeadline(server);
  const base = await listenHttp(server);
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { force: true, recursive: true });
  });
  function upload(payload: Buffer, name: string, declared?: number, install?: boolean) {
    const body = new FormData();
    body.set('file', new Blob([payload]), name);
    if (install !== undefined) body.set('install', String(install));
    const headers = declared === undefined ? {} : { 'x-rdf-file-size': String(declared) };
    return fetch(base + endpoint, { method: 'POST', headers, body, signal: AbortSignal.timeout(60000) });
  }
  async function clean() {
    for (let n = 0; n < 100; n++) {
      if (!(await readdir(stage)).length && !(await readdir(volume)).length && !transfers.active.size) return;
      await wait(10);
    }
    assert.fail('upload left files or active transfers');
  }
  return { upload, clean, state, chunks, writes, actions, stage, base };
}

test('multipart > 50 MiB reaches Android in bounded chunks with exact filename and checksum', async t => {
  const h = await harness(t);
  const bytes = Buffer.alloc(51 * MiB + 17, 0x42);
  const name = 'Документ (2).bin';
  const response = await h.upload(bytes, name, bytes.length);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).result.installed, false);
  assert.deepEqual(h.writes, [{ command: 'push', devicePath: '/sdcard/Download/' + name,
    sha: createHash('sha256').update(bytes).digest('hex') }]);
  assert.equal(h.chunks.length, Math.ceil(bytes.length / TRANSFER_CHUNK_BYTES));
  assert.ok(h.chunks.every(n => n <= TRANSFER_CHUNK_BYTES));
  assert.equal(h.chunks.reduce((sum, n) => sum + n, 0), bytes.length);
  await h.clean();
  const responseApk = await h.upload(Buffer.alloc(5 * MiB), 'Example (2).apk');
  assert.equal(responseApk.status, 200);
  assert.equal((await responseApk.json()).result.installed, true);
  assert.equal(h.writes[1].command, 'install');
  await h.clean();
});

test('session uploads check actual space and size, and release admission after rejection', async t => {
  const h = await harness(t, async () => 2048n);
  const bytes = Buffer.alloc(1024);
  for (const [size, status] of [[5 * 1024 ** 3, 413], [2049, 507], [0, 400], [512, 400], [1025, 400]]) {
    const response = await h.upload(bytes, 'test.bin', size);
    assert.equal(response.status, status, 'declared size ' + size);
    if (status === 507) assert.equal((await response.json()).code, 'upload_storage_full');
  }
  assert.equal((await h.upload(Buffer.alloc(0), 'empty')).status, 400);
  assert.equal((await h.upload(Buffer.alloc(8192), 'unknown-size.bin')).status, 507);
  assert.equal(h.actions.length, 0);
  assert.equal((await h.upload(bytes, 'ok.bin')).status, 200);
  await h.clean();
});

test('incompatible agent, storage failure or revoked session cancels the exact transfer before install', async t => {
  const h = await harness(t);
  const bytes = Buffer.alloc(5 * MiB);
  h.state.old = true;
  const rejected = await h.upload(bytes, 'optional.apk', undefined, false);
  assert.equal(rejected.status, 409);
  assert.equal((await rejected.json()).code, 'upload_agent_upgrade_required');
  assert.deepEqual(h.actions, ['app-begin', 'app-abort']);
  await h.clean();
  h.state.old = false;
  h.state.failChunk = true;
  assert.equal((await h.upload(bytes, 'test.apk')).status, 507);
  assert.equal(h.actions.at(-1), 'app-abort');
  await h.clean();
  h.state.failChunk = false;
  h.state.rejectFinish = true;
  assert.equal((await h.upload(bytes, 'test.apk')).status, 401);
  assert.equal(h.actions.at(-1), 'app-abort');
  assert.equal(h.writes.length, 0);
  await h.clean();
});

test('a disconnected multipart request releases the staging file and host slot', async t => {
  const h = await harness(t);
  const req = request(h.base + endpoint, { method: 'POST', headers: {
    'content-type': 'multipart/form-data; boundary=testing',
  } });
  req.on('error', () => {});
  req.write('--testing\r\nContent-Disposition: form-data; name="file"; filename="interrupted.apk"\r\n\r\n');
  req.write(Buffer.alloc(256 * 1024));
  for (let n = 0; n < 100; n++) {
    if ((await readdir(h.stage).catch(() => [])).length) break;
    await wait(10);
  }
  assert.equal((await readdir(h.stage)).length, 1);
  assert.equal((await h.upload(Buffer.from('busy'), 'busy.bin')).status, 429);
  req.destroy();
  await h.clean();
  assert.equal(h.actions.length, 0);
  assert.equal((await h.upload(Buffer.from('ok'), 'ok.bin')).status, 200);
});

test('file dispatch requires a valid lease at every commit point and aborts only the admitted transfer', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rdf-upload-guard-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'test.apk');
  const session = { id: 'one', hostId: 'host' } as Parameters<typeof sendSessionFile>[1];
  for (const size of [1, TRANSFER_CHUNK_BYTES - 1, TRANSFER_CHUNK_BYTES, TRANSFER_CHUNK_BYTES + 1]) {
    const data = Buffer.alloc(size, 17);
    await writeFile(file, data);
    const sha256 = createHash('sha256').update(data).digest('hex');
    for (const fail of ['before', 'revoked', 'ack', 'cancel', 'none']) {
      const commands: string[] = [];
      const abort = new AbortController();
      let checks = 0;
      const hub = { command: async (host: string, id: string, action: string, args: Record<string, unknown>) => {
        assert.equal(host, session.hostId); assert.equal(id, session.id);
        commands.push(action);
        if (action === 'app-begin') return { transferId: 'mine', install: true };
        if (action !== 'file') assert.equal(args.transferId, 'mine');
        if (action === 'app-chunk' && fail === 'ack') return { received: 0 };
        if (action === 'app-chunk' && fail === 'cancel') abort.abort();
        return {};
      } } as unknown as Parameters<typeof sendSessionFile>[0];
      const task = sendSessionFile(hub, session, { name: 'test.apk', file, size, sha256, install: true, signal: abort.signal,
        revalidate: async () => {
          checks++;
          if (fail === 'before' || (checks === 2 && fail === 'revoked')) throw new Error('expired');
        },
      });
      if (fail === 'before') { await assert.rejects(task, /expired/); assert.deepEqual(commands, []); }
      else if (size <= TRANSFER_CHUNK_BYTES) { await task; assert.deepEqual(commands, ['file']); }
      else if (fail === 'none') {
        await task; assert.deepEqual(commands, ['app-begin', 'app-chunk', 'app-chunk', 'app-finish']);
      } else {
        await assert.rejects(task); assert.equal(commands.at(-1), 'app-abort');
        assert.equal(commands.includes('app-finish'), false);
        assert.equal(commands.filter(cmd => cmd === 'app-abort').length, 1);
      }
    }
  }
});
