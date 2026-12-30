import { mkdtempSync, readFileSync, writeFileSync, unlinkSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { ImageCache } from './image-cache.mjs';
import { AgentControl } from './agent-control.mjs';
import { validateControlRequest } from './control-ipc.mjs';
const id = 'sha256:' + 'a'.repeat(64), digest = 'sha256:' + 'b'.repeat(64);
function fixture() {
  let images = [{ Id: id, Labels: { 'remote-device-farm.contract': 'emulator-v1', 'remote-device-farm.system-image': 'system-images;android-36;default;x86_64' }, RepoTags: ['registry/rdf-emulator:one'], RepoDigests: ['registry/rdf-emulator@' + digest], Size: 1000 }];
  let containers = [], calls = [];
  const docker = {
    request: async (method, path) => {
      if (method === 'DELETE') { calls.push(path); images = []; return []; }
      if (path.startsWith('/images/json')) return images;
      if (path.startsWith('/containers/json')) return containers;
      if (path.endsWith('/json')) return { ...images[0], Id: id };
      throw Error('Unexpected call');
    }
  };
  const cache = new ImageCache(docker, undefined, () => Date.parse('2026-10-08T00:00:00Z'));
  return { cache, docker, calls, images, setContainers: value => containers = value };
}
test('local cache lists only contract images and records first discovery rather than image creation', async () => {
  const f = fixture(); f.images.push({ Id: 'other', Labels: {}, Size: 200 });
  const listed = await f.cache.list(); assert.equal(listed.items.length, 1); assert.equal(listed.items[0].firstSeenAt, '2026-10-08T00:00:00.000Z');
});
test('all containers, digest-pinned profiles and foreign aliases protect local images', async () => {
  const f = fixture(); f.setContainers([{ Id: 'stopped', ImageID: id }]); assert.deepEqual((await f.cache.list()).items[0].blockers, ['container']);
  await assert.rejects(f.cache.remove([id], [])); assert.equal(f.calls.length, 0);
  f.setContainers([]); assert.deepEqual((await f.cache.list(['registry/rdf-emulator:one@' + digest])).items[0].blockers, ['reference']);
  f.images[0].RepoTags.push('other/app:latest'); assert.ok((await f.cache.list()).items[0].blockers.includes('foreignAlias'));
});
test('addressed deletion never uses force or Docker-wide prune', async () => {
  const f = fixture(); assert.deepEqual(await f.cache.remove([id], []), { removed: [id], failed: [] });
  assert.equal(f.calls.length, 3); assert.ok(f.calls.every(path => path.includes('force=false&noprune=true')));
  await assert.rejects(f.cache.remove(['../../all'], []));
});
test('IPC rejects arbitrary deletion payloads and control refuses during preparation/build/pull', async () => {
  assert.throws(() => validateControlRequest({ op: 'imageCacheRemove', ids: ['anything'], protectedRefs: [] }));
  assert.throws(() => validateControlRequest({ op: 'imageCache', protectedRefs: [], force: true }));
  const f = fixture(), control = new AgentControl({ agentId: 'test-agent', slots: 1, allowedPrefixes: [] }, f.docker);
  control.preparing.set('pending', {}); await assert.rejects(control.removeCachedImages([id], []), /image_cache_busy/);
  control.preparing.clear(); control.cachePulls = 1; await assert.rejects(control.removeCachedImages([id], []), /image_cache_busy/);
});


test('usage tracking failure leaves session startup available and refuses destructive cleanup', async () => {
  const f = fixture(); f.cache.file = 'unused'; f.cache.persist = () => { throw Error('disk unavailable'); };
  await f.cache.touch('registry/rdf-emulator:one');
  await assert.rejects(f.cache.list(), /image_cache_tracking_failed/);
  await assert.rejects(f.cache.remove([id], []), /image_cache_tracking_failed/);
  assert.equal(f.calls.length, 0);
});


test('a corrupt usage ledger disables cache maintenance without preventing agent construction', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'rdf-cache-test-'));
  try {
    writeFileSync(join(directory, 'cache-usage.json'), 'invalid json');
    const f = fixture(), cache = new ImageCache(f.docker, directory);
    await cache.touch('registry/rdf-emulator:one');
    assert.equal(readFileSync(join(directory, 'cache-usage.json'), 'utf8'), 'invalid json');
    await assert.rejects(cache.list(), /image_cache_tracking_failed/);
    assert.equal(f.calls.length, 0);
  } finally { unlinkSync(join(directory, 'cache-usage.json')); rmdirSync(directory); }
});


test('a cancelled cleanup stops issuing deletes and releases session admission', async () => {
  const f = fixture(), controller = new AbortController(), control = new AgentControl({ agentId: 'test-agent', slots: 1, allowedPrefixes: [] }, f.docker);
  let started;
  const entered = new Promise(resolve => started = resolve);
  control.cache.remove = async (_ids, _refs, signal) => { started(); await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })); };
  const work = control.removeCachedImages([id], [], controller.signal); await entered; controller.abort(new Error('cancelled'));
  await assert.rejects(work, /cancelled/); assert.equal(control.cacheCleanup, false);
  await control.startQueue;
  await assert.rejects(f.cache.remove([id], [], controller.signal), /cancelled/); assert.equal(f.calls.length, 0);
});


test('a conflict containing hexadecimal 404 is never mistaken for a missing image', async () => {
  const f = fixture(), request = f.docker.request; let attempts = 0;
  f.docker.request = async (method, ...args) => { if (method === 'DELETE') { attempts++; throw Error('conflict: image sha256:abcd404ef is in use'); } return request(method, ...args); };
  assert.deepEqual(await f.cache.remove([id], []), { removed: [], failed: [id] }); assert.equal(attempts, 1);
});

test('generated inventory changes match exact references, mirror pins and all container states in order', async () => {
  const f = fixture();
  const base = f.images[0];
  const sha = n => 'sha256:' + n.toString(16).padStart(64, '0');
  let seed = 0x7ae328;
  const next = n => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 0x100000000 * n);
  };
  const registry = 'farm.test:5443/team/rdf-emulator';
  const images = Array.from({ length: 32 }, (_, i) => ({
    ...base, Id: sha(i), RepoTags: [registry + ':v' + i, ...(i % 7 ? [] : ['foreign:latest'])],
    RepoDigests: i % 4 ? [registry + '@' + sha(100 + i)] : [],
  }));
  for (let step = 0; step < 80; step++) {
    f.images.splice(0, f.images.length, ...images.filter(() => next(3) > 0));
    const containers = Array.from({ length: next(36) }, (_, i) =>
      ({ Id: 'container-' + i, ImageID: sha(next(32)), State: next(2) ? 'running' : 'exited' }));
    f.setContainers(containers);
    const refs = Array.from({ length: next(50) }, () => {
      const i = next(32);
      return [sha(i), registry + ':v' + i, registry + '@' + sha(100 + i), 'other/mirror:v@' + sha(100 + i)][next(4)];
    });
    const { items } = await f.cache.list(refs);
    assert.deepEqual(items.map(item => item.id), f.images.map(image => image.Id));
    for (const [i, item] of items.entries()) {
      const image = f.images[i];
      const used = containers.filter(c => c.ImageID === image.Id).map(c => c.Id);
      const pinned = refs.some(ref => ref === image.Id || image.RepoTags.includes(ref) || image.RepoDigests.includes(ref)
        || (ref.includes('@') && image.RepoDigests.some(pin => pin.split('@')[1] === ref.split('@')[1])));
      assert.deepEqual(item.containers, used);
      assert.deepEqual(item.blockers, [
        ...(used.length ? ['container'] : []), ...(pinned ? ['reference'] : []),
        ...(image.RepoTags.includes('foreign:latest') ? ['foreignAlias'] : []),
      ], 'step ' + step);
    }
    assert.deepEqual(new Set(Object.keys(f.cache.usage)), new Set(items.map(item => item.id)));
  }
});

test('unchanged lists skip disk writes, failed writes retry and concurrent use survives stale snapshots', async () => {
  const f = fixture();
  let writes = 0;
  f.cache.file = 'in-memory';
  f.cache.persist = () => { if (++writes === 1) throw Error('unavailable'); };
  await assert.rejects(f.cache.list(), /unavailable/);
  for (let i = 0; i < 10; i++) await f.cache.list();
  assert.equal(writes, 2);
  const request = f.docker.request;
  f.docker.request = async (method, path, ...args) => {
    if (path.startsWith('/images/json')) return [];
    if (path.startsWith('/containers/json')) await f.cache.touch('registry/rdf-emulator:one');
    return request(method, path, ...args);
  };
  await f.cache.list();
  assert.equal(f.cache.usage[id].lastUsedAt, '2026-10-08T00:00:00.000Z');
  assert.equal(writes, 3);
  f.images.length = 0;
  f.docker.request = request;
  await f.cache.list();
  assert.deepEqual(f.cache.usage, {});
  assert.equal(writes, 4);
});

test('a container arriving during confirmation blocks deletion, abort prevents further alias removals', async () => {
  const f = fixture();
  const request = f.docker.request;
  let checks = 0;
  f.docker.request = async (method, path, ...args) => {
    if (path.startsWith('/containers/json') && ++checks === 2) return [{ Id: 'new', ImageID: id }];
    return request(method, path, ...args);
  };
  assert.deepEqual(await f.cache.remove([id], []), { removed: [], failed: [id] });
  assert.equal(f.calls.length, 0);
  const cancel = new AbortController();
  f.docker.request = async (method, ...args) => {
    if (method === 'DELETE') cancel.abort();
    return request(method, ...args);
  };
  assert.deepEqual(await f.cache.remove([id], [], cancel.signal), { removed: [], failed: [id] });
  assert.equal(f.calls.length, 1);
});

test('a failed admission releases the queue and cache cleanup waits for confirmed build cancellation', async () => {
  const f = fixture();
  const control = new AgentControl({ agentId: 'test-agent', slots: 1, allowedPrefixes: [] }, f.docker);
  for (const state of ['queued', 'building', 'validating', 'pushing', 'cancelling']) {
    control.images.jobs = [{ state }];
    await assert.rejects(control.removeCachedImages([id], []), /image_cache_busy/);
  }
  assert.equal(f.calls.length, 0);
  control.images.jobs = [{ state: 'cancelled' }];
  const failed = control.removeCachedImages([id], [id]);
  await assert.rejects(failed);
  assert.equal(control.cacheCleanup, false);
  assert.deepEqual(await control.removeCachedImages([id], []), { removed: [id], failed: [] });
});

test('cancel returns promptly but a pending Docker delete still excludes builds and pulls', async () => {
  const f = fixture();
  const control = new AgentControl({ agentId: 'test-agent', slots: 1, allowedPrefixes: [] }, f.docker);
  const abort = new AbortController();
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const request = f.docker.request;
  let deletes = 0;
  f.docker.request = async (method, path, body, options) => {
    if (method !== 'DELETE') return request(method, path, body, options);
    deletes++;
    entered.resolve(options);
    await release.promise;
  };
  const pending = control.removeCachedImages([id], [], abort.signal);
  const options = await entered.promise;
  const settled = control.cacheCleanup.done;
  abort.abort(new Error('cancelled'));
  await assert.rejects(pending, /cancelled/);
  try {
    assert.equal(options.signal, undefined);
    assert.ok(options.timeoutMs > 23 * 60 * 60_000 && options.timeoutMs <= 24 * 60 * 60_000);
    await assert.rejects(control.prewarmImage('unset', null), /image_cache_busy/);
    await assert.rejects(control.handle({ op: 'emulatorBuild' }), /image_cache_busy/);
    await assert.rejects(control.removeCachedImages([id], []), /image_cache_busy/);
  } finally { release.resolve(); }
  await settled;
  assert.equal(deletes, 1);
  assert.equal(control.cacheCleanup, false);
});
