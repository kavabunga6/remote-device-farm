import assert from 'node:assert/strict';
import test from 'node:test';
import { DockerTransport } from './docker-transport.mjs';
import { ImageCache } from './image-cache.mjs';
import { confirmCacheRemoval } from './image-cache-inventory.mjs';

const sha = n => 'sha256:' + n.toString(16).padStart(64, '0');
const labels = { 'remote-device-farm.contract': 'emulator-v1', 'remote-device-farm.system-image': 'package' };
const missing = id => Object.assign(Error('No such image: ' + id), { statusCode: 404 });

function fixture(tree, version = '1.52') {
  const images = tree.map((n, i) => ({
    Id: sha(i), ParentId: n == null ? '' : sha(n), Size: 10000 + i, Labels: labels,
    RepoTags: i === 0 ? ['foreign:base'] : [], RepoDigests: [],
  }));
  const daemon = new DockerTransport('unused');
  const containers = [], inspected = [], deleted = [];
  const stats = { full: 0, visible: 0, pending: 0, peak: 0 };
  const expose = image => image.RepoTags.length || image.RepoDigests.length || !images.some(other => other.ParentId === image.Id);
  daemon._request = async (method, path, _, options) => {
    if (path === '/version') return { ApiVersion: version };
    const { pathname, searchParams } = new URL(path, 'http://docker');
    const endpoint = pathname.slice(version.length + 2);
    if (endpoint === '/containers/json') return structuredClone(containers);
    if (endpoint === '/images/json') {
      const full = searchParams.get('all') === 'true';
      stats[full ? 'full' : 'visible']++;
      assert.deepEqual(JSON.parse(searchParams.get('filters')), { label: ['remote-device-farm.contract=emulator-v1'] });
      return structuredClone(images.filter(i => full || expose(i)));
    }
    const id = decodeURIComponent(endpoint.split('/')[2]);
    assert.match(id, /^sha256:[0-9a-f]{64}$/);
    const index = images.findIndex(row => row.Id === id);
    if (method === 'DELETE') {
      assert.equal(searchParams.get('force'), 'false');
      assert.equal(searchParams.get('noprune'), 'true');
      assert.ok(index >= 0);
      deleted.push(id);
      if (!daemon.keep) images.splice(index, 1);
      return [{ Deleted: id }];
    }
    assert.equal(method, 'GET');
    assert.equal(searchParams.get('manifests'), 'true');
    assert.ok(options.timeoutMs > 0);
    inspected.push(id);
    stats.peak = Math.max(stats.peak, ++stats.pending);
    try {
      await Promise.resolve();
      if (daemon.override) return await daemon.override(id, options.signal);
      if (index < 0) throw missing(id);
      const r = images[index];
      return { Id: id, Size: 4000, Parent: r.ParentId, Config: { Labels: r.Labels }, RepoTags: r.RepoTags,
        RepoDigests: r.RepoDigests, Manifests: [{ Size: { Total: r.Size, Content: 4000 } }] };
    } finally { stats.pending--; }
  };
  return { daemon, images, inspected, containers, stats, deleted, cache: new ImageCache(daemon, undefined, () => 1) };
}

const ordered = ({ items, intermediates = [] }) => ({ items, intermediates: intermediates.sort((a,b) => a.id.localeCompare(b.id)) });

test('generated graphs and mutations agree with the complete scan, without caching protectors or double-reading shared parents', async () => {
  let seed = 0x6bb2af;
  const next = n => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % n;
  for (const count of [1, 2, 4, 10, 31, 32, 33, 40]) {
    const tree = Array.from({ length: count }, (_, i) => i ? next(i) : null);
    const quick = fixture(tree), full = fixture(tree, '1.44');
    for (let step = 0; step < 32; step++) {
      const i = next(count), action = next(6), ref = sha(next(count));
      for (const f of [quick, full]) {
        if (action === 0) f.containers.push({ ImageID: sha(i), Id: 'container-' + step, State: 'exited' });
        if (action === 1) f.containers.shift();
        if (action === 2) f.images[i].RepoTags = ['registry/rdf-emulator:v' + i];
        if (action === 3) f.images[i].RepoTags = [];
        if (action === 4) f.images[i].RepoDigests = ['local/rdf-emulator@' + sha(1000 + step)];
        if (action === 5) f.images[i].RepoDigests = [];
      }
      quick.inspected.length = 0;
      const snapshot = await quick.cache.list([ref]);
      assert.deepEqual(ordered(snapshot), ordered(await full.cache.list([ref])), 'tree ' + count + ', step ' + step);
      assert.equal(quick.inspected.length, new Set(quick.inspected).size);
      assert.ok(quick.stats.peak <= 4);
      assert.deepEqual(quick.cache.usage, full.cache.usage);
    }
    assert.equal(quick.stats.full, 0);
    assert.deepEqual(full.inspected, []);
  }
});

test('missing ancestors stop at the exact ID and missing data or excessive depth falls back as a whole', async () => {
  const f = fixture([null, 100]);
  assert.equal((await f.cache.list()).items.length, 2);
  assert.equal(f.stats.full, 0);
  assert.deepEqual(f.inspected, [sha(100)]);
  for (const n of [31, 32, 33, 90]) {
    const chain = fixture(Array.from({ length: n + 2 }, (_, i) => i ? i - 1 : null));
    const data = await chain.cache.list();
    assert.equal(data.intermediates.length, n);
    assert.equal(chain.stats.full, Number(n > 32));
    assert.ok(chain.inspected.length <= 32);
  }
  for (const read of [
    () => null, () => ({}), () => ({ Id: sha(1), Size: 4000, Config: { Labels: labels } }),
    () => { throw missing(sha(999)); }, () => { throw Error('read failed'); },
    () => ({ Id: sha(1), Config: { Labels: labels }, RepoTags: [], RepoDigests: [], Manifests: [{}, {}] }),
  ]) {
    const fix = fixture([null, 0, 1]);
    fix.daemon.override = read;
    assert.equal((await fix.cache.list()).intermediates[0].sizeBytes, 10001);
    assert.equal(fix.stats.full, 1);
  }
});

test('the last read must confirm the immutable ID is absent, even when DELETE returns success', async () => {
  for (const mode of ['removed', 'still-present', 'null', 'wrong-id', 'unknown-route', 'network']) {
    const f = fixture([null, 0]);
    f.daemon.keep = mode === 'still-present';
    if (mode === 'null') f.daemon.override = () => null;
    if (mode === 'wrong-id') f.daemon.override = () => { throw missing(sha(2)); };
    if (mode === 'unknown-route') f.daemon.override = () => { throw Object.assign(Error('unknown route'), { statusCode: 404 }); };
    if (mode === 'network') f.daemon.override = () => { throw Error('reset'); };
    const result = await f.cache.remove([sha(1)], []);
    const ok = mode === 'removed';
    assert.deepEqual(result, { removed: ok ? [sha(1)] : [], failed: ok ? [] : [sha(1)] });
    assert.equal(f.stats.visible, 2);
    assert.equal(f.stats.full, 0);
    assert.deepEqual(f.inspected, [sha(1)]);
    assert.deepEqual(f.deleted, [sha(1)]);
    assert.equal(!!f.cache.usage[sha(1)], !ok);
  }
});

test('aborting a parent or confirmation read never starts an inventory fallback', async () => {
  for (const confirm of [true, false]) {
    const f = fixture([null, 0, 1]);
    await f.daemon.request('GET', '/containers/json?all=true');
    const ctrl = new AbortController();
    f.daemon.override = id => { ctrl.abort(Error('cancelled')); throw missing(id); };
    const task = confirm ? confirmCacheRemoval(f.daemon, sha(1), ctrl.signal, 1000) : f.cache.list([], ctrl.signal);
    await assert.rejects(task, /cancelled/);
    assert.equal(f.stats.full, 0);
    assert.deepEqual(f.deleted, []);
  }
});
