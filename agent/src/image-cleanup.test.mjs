import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentControl } from './agent-control.mjs';
import { ControlClient, createControlServer, validateControlRequest } from './control-ipc.mjs';
import { dispatchNodeAction } from './command-dispatch.mjs';
import { ProviderRegistry } from './providers/registry.mjs';
import { EmulatorProvider } from './providers/emulator.mjs';
import {
  CACHE_CLEANUP_TIMEOUT_MS, CACHE_CLEANUP_IPC_MS, CACHE_CLEANUP_RPC_MS,
  CACHE_LIST_DOCKER_MS, CACHE_LIST_IPC_MS, CACHE_LIST_RPC_MS, CACHE_LIST_HTTP_MS,
} from './generated/image-cleanup-timeouts.mjs';

const day = 24 * 60 * 60_000;
const config = { agentId: 'cache-test', slots: 1, allowedPrefixes: [] };

function fixture(count, onDelete) {
  const ids = Array.from({ length: count }, (_, n) => 'sha256:' + n.toString(16).padStart(64, '0'));
  const images = ids.map(Id => ({ Id, Labels: { 'remote-device-farm.contract': 'emulator-v1' }, Size: 128 * 1024 ** 3 }));
  const reads = [], deletes = [];
  const control = new AgentControl(config, {
    async request(method, path, _, { timeoutMs }) {
      if (method === 'GET') {
        reads.push(timeoutMs);
        return path.startsWith('/images/') ? images : [];
      }
      const id = decodeURIComponent(path.split('/')[2].split('?')[0]);
      deletes.push({ id, timeoutMs });
      await onDelete(deletes.length - 1, images);
      images.splice(images.findIndex(row => row.Id === id), 1);
      return [];
    },
  });
  return { control, ids, reads, deletes };
}

test('slow inventory filters by the farm label and still protects foreign stopped containers', async () => {
  const f = fixture(1, () => assert.fail('protected image'));
  const calls = [];
  f.control.cache.docker.request = async (method, path, _, { timeoutMs }) => {
    calls.push({ method, path, timeoutMs });
    if (path.startsWith('/images/json')) return [
      { Id: f.ids[0], Labels: { 'remote-device-farm.contract': 'emulator-v1' }, Size: 1 },
      { Id: 'foreign', Labels: {}, Size: 2 },
    ];
    return [{ Id: 'foreign-stopped', ImageID: f.ids[0], State: 'exited' }];
  };
  const { items } = await f.control.cache.list();
  assert.equal(items.length, 1);
  assert.deepEqual(items[0].blockers, ['container']);
  const query = new URL(calls[0].path, 'http://docker').searchParams;
  assert.deepEqual(JSON.parse(query.get('filters')), { label: ['remote-device-farm.contract=emulator-v1'] });
  assert.equal(calls[1].path, '/containers/json?all=true');
  assert.ok(calls.every(call => call.method === 'GET' && call.timeoutMs === CACHE_LIST_DOCKER_MS));
  assert.ok(CACHE_LIST_DOCKER_MS > 40_000 && 2 * CACHE_LIST_DOCKER_MS < CACHE_LIST_IPC_MS);
  assert.ok(CACHE_LIST_IPC_MS < CACHE_LIST_RPC_MS && CACHE_LIST_RPC_MS < CACHE_LIST_HTTP_MS);
});

test('22 large images can take hours, with just one deadline for all rechecks and deletes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed);
  const step = 60 * 60_000;
  const f = fixture(22, () => { elapsed += step; t.mock.timers.tick(step); });
  await f.control.cache.list();
  assert.deepEqual(f.reads.splice(0), [CACHE_LIST_DOCKER_MS, CACHE_LIST_DOCKER_MS]);
  assert.deepEqual(await f.control.removeCachedImages(f.ids, []), { removed: f.ids, failed: [] });
  // One initial inventory, then an inventory plus an all-images confirmation per ID.
  assert.equal(f.reads.length, 2 + 3 * f.ids.length);
  assert.ok(f.reads.every(ms => ms >= 60_000 && ms < day));
  assert.deepEqual(f.deletes, f.ids.map((id, i) => ({ id, timeoutMs: day - i * step })));
  assert.equal(f.control.cacheCleanup, false);
});

test('the cleanup deadline stops new work without releasing the lock during an outstanding delete', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const f = fixture(2, () => { entered.resolve(); return release.promise; });
  const work = f.control.removeCachedImages(f.ids, []);
  await entered.promise;
  const settled = f.control.cacheCleanup.done;
  t.mock.timers.tick(day - 1);
  assert.ok(f.control.cacheCleanup);
  t.mock.timers.tick(1);
  try {
    await assert.rejects(work, /image_cache_timeout/);
    await assert.rejects(f.control.removeCachedImages(f.ids, []), /image_cache_busy/);
  } finally { release.resolve(); }
  await settled;
  assert.equal(f.deletes.length, 1);
  assert.equal(f.control.cacheCleanup, false);
});

test('an ambiguous Docker 404 does not confirm removal of a still listed ID', async () => {
  const f = fixture(2, () => { throw Object.assign(new Error('missing route'), { statusCode: 404 }); });
  assert.deepEqual(await f.control.removeCachedImages(f.ids, []), { removed: [], failed: f.ids });
  assert.equal(f.deletes.length, 1);
});

test('a busy cleanup does not take a session or disk lock and policy changes still complete', { timeout: 5000 }, async () => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const f = fixture(1, () => { entered.resolve(); return release.promise; });
  const control = f.control;
  const work = control.removeCachedImages(f.ids, []);
  await entered.promise;
  const sessionId = 'session-cleanup';
  const policy = { revision: 1, slots: 2, slotCpu: 4, slotMemoryMb: 4096 };
  const stopped = [];
  control.stop = async id => { stopped.push(id); };
  try {
    await assert.rejects(control.handle({ op: 'start', sessionId, profile: { virtualDevice: {} } }), /image_cache_busy/);
    assert.equal(control.busyDisks.size, 0);
    assert.equal(control.preparing.size, 0);
    assert.equal(control.sessionLocks.size, 0);
    await control.handle({ op: 'stop', sessionId });
    assert.deepEqual(stopped, [sessionId]);
    assert.deepEqual(await control.handle({ op: 'setPolicy', policy }), policy);
  } finally { release.resolve(); await work; }
  assert.equal(control.cacheCleanup, false);
});

test('cache IPC defaults to a day and refuses invalid or oversized cleanup durations', () => {
  const request = { op: 'imageCacheRemove', ids: ['sha256:' + 'b'.repeat(64)], protectedRefs: [] };
  for (const timeoutMs of [0, -1, null, 1.5, '100', NaN, day + 1, 2 ** 31]) {
    assert.throws(() => validateControlRequest({ ...request, timeoutMs }), /image_cache_timeout/);
  }
  for (const timeoutMs of [1, day - 1, day]) assert.doesNotThrow(() => validateControlRequest({ ...request, timeoutMs }));
  assert.doesNotThrow(() => validateControlRequest(request));
});

test('generated conflicts, missing aliases, transport loss and cancellations never replay an ID', async () => {
  let seed = 0xdec30;
  const next = n => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % n);
  for (const count of [1, 2, 22, 99, 100]) for (let run = 0; run < 10; run++) {
    const abort = new AbortController();
    const removed = [], failed = [];
    const stop = run < 2 ? count : next(count);
    const outcomes = Array.from({ length: count }, () => [200, 409, 404][next(3)]);
    const f = fixture(count, (i, images) => {
      if (i === stop) {
        if (run % 2) abort.abort(new Error('cancelled'));
        throw new Error('lost Docker response');
      }
      const statusCode = outcomes[i];
      if (statusCode === 404) images.splice(images.findIndex(row => row.Id === f.ids[i]), 1);
      if (statusCode !== 200) throw Object.assign(new Error('docker'), { statusCode });
    });
    for (const [i, id] of f.ids.entries()) (i >= stop || outcomes[i] === 409 ? failed : removed).push(id);
    const result = await f.control.cache.remove(f.ids, [], abort.signal);
    assert.deepEqual(result, { removed, failed });
    assert.deepEqual(f.deletes.map(x => x.id), f.ids.slice(0, stop + 1));
  }
});

test('legacy brokers without a batch deadline still receive a reply inside their one-minute limit', async () => {
  const calls = [];
  const control = { imageCacheRemove: async (ids, refs, { timeoutMs }) => { calls.push(timeoutMs); return {}; } };
  const registry = new ProviderRegistry([new EmulatorProvider({ control, config })]);
  await dispatchNodeAction('image-cache-remove', { ids: [], protectedRefs: [] }, { registry });
  assert.deepEqual(calls, [50_000]);
});

test('the broker connection owns cache removal through the provider and both IPC endpoints', { timeout: 10_000 }, async () => {
  assert.equal(CACHE_CLEANUP_TIMEOUT_MS, day);
  assert.ok(day < CACHE_CLEANUP_IPC_MS && CACHE_CLEANUP_IPC_MS < CACHE_CLEANUP_RPC_MS && CACHE_CLEANUP_RPC_MS < 2 ** 31);
  const path = process.platform === 'win32' ? '\\\\.\\pipe\\cache-' + randomUUID() : join(tmpdir(), 'cache-' + randomUUID() + '.sock');
  const entered = Promise.withResolvers(), closed = Promise.withResolvers(), release = Promise.withResolvers();
  const f = fixture(2, () => { entered.resolve(); return release.promise; });
  const server = await createControlServer(f.control, path);
  let socket;
  server.once('connection', accepted => {
    socket = accepted;
    socket.once('close', closed.resolve);
  });
  const client = new ControlClient(path);
  const request = client.request.bind(client);
  let clientTimeout;
  client.request = (...args) => { clientTimeout = args[2]; return request(...args); };
  const registry = new ProviderRegistry([new EmulatorProvider({ control: client, config })]);
  const broker = new AbortController();
  const work = dispatchNodeAction('image-cache-remove', { ids: f.ids, protectedRefs: [], timeoutMs: day - 5000 }, { registry, signal: broker.signal });
  try {
    await Promise.race([entered.promise, work]);
    assert.equal(clientTimeout, CACHE_CLEANUP_IPC_MS - 5000);
    assert.equal(socket.timeout, clientTimeout);
    assert.ok(f.deletes[0].timeoutMs <= day - 5000);
    broker.abort(new Error('broker closed'));
    await assert.rejects(work, /broker closed/);
    await closed.promise;
    assert.ok(f.control.cacheCleanup);
  } finally {
    release.resolve();
    await Promise.allSettled([work, f.control.cacheCleanup?.done]);
    await new Promise(resolve => server.close(resolve));
  }
  assert.equal(f.deletes.length, 1);
  assert.equal(f.control.cacheCleanup, false);
});
