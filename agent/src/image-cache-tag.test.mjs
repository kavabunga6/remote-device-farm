import assert from 'node:assert/strict';
import test from 'node:test';
import { AgentControl } from './agent-control.mjs';
import { validateControlRequest } from './control-ipc.mjs';
import { EmulatorProvider } from './providers/emulator.mjs';
import { ProviderRegistry } from './providers/registry.mjs';
import { dispatchNodeAction } from './command-dispatch.mjs';
import { CACHE_CLEANUP_TIMEOUT_MS as timeoutMs } from './generated/image-cleanup-timeouts.mjs';

const id = 'sha256:' + 'a'.repeat(64), other = 'sha256:' + 'b'.repeat(64);
const tag = 'qa-staging:boot-36.1', base = 'local.example:8443/rdf-emulator:36.1';
const digest = 'local.example:8443/rdf-emulator@' + id;
const config = { agentId: 'cache-tags', slots: 1, allowedPrefixes: [] };

async function fixture(tags = [tag, base]) {
  const Labels = { 'remote-device-farm.contract': 'emulator-v1' };
  const row = { Id: id, Labels, RepoTags: tags.slice(), RepoDigests: ['qa-staging@' + id], Size: 1024 };
  const containers = [], deletes = [];
  let exists = true;
  const docker = {
    async request(method, path, _, options) {
      if (path === '/containers/json?all=true') return containers;
      if (path.startsWith('/images/json?')) {
        if (!exists && docker.hidden && path.includes('all=true')) return [structuredClone(row)];
        return exists ? [structuredClone(row)] : [];
      }
      const ref = decodeURIComponent(path.split('/')[2].split('?')[0]);
      if (method === 'GET') {
        if (docker.onInspect) docker.onInspect(ref);
        if (!exists || (ref !== id && !row.RepoTags.includes(ref))) throw Object.assign(Error('no image'), { statusCode: 404 });
        return { Id: row.Id, Config: { Labels: row.Labels }, RepoTags: [...row.RepoTags].reverse(),
          RepoDigests: [...row.RepoDigests, docker.extraPin ?? digest] };
      }
      assert.equal(method, 'DELETE');
      assert.ok(path.endsWith('?force=false&noprune=true'));
      assert.equal(options.signal, undefined);
      assert.ok(options.timeoutMs > 0 && options.timeoutMs <= timeoutMs);
      assert.ok(row.RepoTags.includes(ref));
      deletes.push(ref);
      if (docker.onDelete) await docker.onDelete();
      if (!docker.keep) {
        row.RepoTags = row.RepoTags.filter(name => name !== ref);
        row.RepoDigests = [];
        exists = !!row.RepoTags.length;
      }
      return docker.receipt ?? [{ Untagged: ref }];
    },
  };
  const control = new AgentControl(config, docker);
  const ipc = { imageCacheUntag: async (target, protectedRefs, options) => {
    const req = { op: 'imageCacheUntag', target, protectedRefs, timeoutMs: options.timeoutMs };
    validateControlRequest(req);
    return control.handle(req, { signal: options.signal });
  } };
  const registry = new ProviderRegistry([new EmulatorProvider({ control: ipc, config })]);
  const [image] = (await control.cache.list()).items;
  const target = { tag, id, revision: image.tagRemoval?.revision };
  const send = (targetOverride = {}, protectedRefs = [], signal) => dispatchNodeAction('image-cache-untag', {
    target: { ...target, ...targetOverride }, protectedRefs, timeoutMs,
  }, { registry, signal });
  return { row, target, send, image, deletes, containers, docker, control };
}

test('removing a named alias preserves primary tags and digest pins, including an escaped registry path', async () => {
  for (const keep of [[base], [digest], [base, digest], []]) {
    const f = await fixture([tag, ...keep]);
    assert.deepEqual(f.image.tagRemoval.tags, [tag]);
    assert.deepEqual(await f.send(), { status: 'ok', tag, id, removed: keep.length === 0 });
    assert.deepEqual(f.deletes, [tag]);
    assert.deepEqual(f.row.RepoTags, keep);
    assert.equal(Boolean(f.control.cache.usage[id]), keep.length > 0);
    assert.equal(f.control.cacheCleanup, false);
    assert.equal((await f.send()).status, 'changed');
    assert.deepEqual(f.deletes, [tag]);
  }
  const fullName = await fixture();
  fullName.docker.receipt = [{ Untagged: 'docker.io/library/' + tag }];
  assert.equal((await fullName.send()).status, 'ok');
  assert.deepEqual(fullName.deletes, [tag]);
  const names = [base, 'local.example:8443/rdf-emulator:old'];
  const multi = await fixture(names);
  multi.row.RepoDigests = [];
  const [item] = (await multi.control.cache.list()).items;
  assert.deepEqual(item.tagRemoval.tags, names);
  await multi.send({ tag: names[1], revision: item.tagRemoval.revision });
  assert.deepEqual(multi.deletes, [names[1]]);
  assert.deepEqual(multi.row.RepoTags, [base]);
});

test('IPC rejects a bare ID, digest, path, invalid revision, force flag and ambiguous target', async () => {
  const f = await fixture();
  for (const value of ['sha256:abc', '../image:tag', 'repo', 'repo:tag?force=true', 'repo:tag#x', 'a:tag/x',
    'repository@' + id, 'a:' + 'a'.repeat(129), null, 2, ['a:tag'], 'repo:x\n']) {
    await assert.rejects(f.send({ tag: value }));
  }
  for (const extra of [{ id: 'bad' }, { revision: 'bad' }, { force: true }, { tag: undefined }]) {
    await assert.rejects(f.send(extra));
  }
  assert.throws(() => validateControlRequest({ op: 'imageCacheUntag', target: f.target, protectedRefs: [], timeoutMs, force: true }));
  assert.equal((await f.send({ tag: base })).status, 'protected');
  assert.equal((await f.send({ id: other })).status, 'changed');
  assert.deepEqual(f.deletes, []);
});

test('generated late references and name changes block mutation at the agent and at the final tag lookup', async () => {
  let seed = 0x170ca;
  const next = n => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % n;
  for (let run = 0; run < 90; run++) {
    const f = await fixture();
    const refs = [];
    const sequence = [
      () => f.containers.push({ Id: 'holder', ImageID: id, State: next(2) ? 'running' : 'exited' }),
      () => { f.row.Id = other; },
      () => { f.row.RepoTags.push('another:v' + run); },
      () => { f.row.Labels = {}; },
      () => { f.row.RepoDigests.push('test@' + other); },
      () => refs.push([tag, base, 'elsewhere@' + id][next(3)]),
      () => { f.docker.onInspect = () => { f.row.Id = other; }; },
      () => { f.docker.onInspect = () => { f.row.RepoTags = [tag]; }; },
      () => { f.docker.onInspect = () => { f.row.Labels = {}; }; },
    ];
    sequence[run % sequence.length]();
    const result = await f.send({}, refs);
    assert.ok(['changed', 'protected'].includes(result.status));
    assert.deepEqual(f.deletes, []);
    assert.equal(f.control.cacheCleanup, false);
  }
});

test('inspect-only digest pins and normalized Docker Hub aliases prevent removal', async () => {
  for (const ref of ['mirror.example/other@' + other, 'docker.io/library/' + tag, 'index.docker.io/' + tag, 'library/' + tag]) {
    const f = await fixture([tag]);
    f.docker.extraPin = 'qa-staging@' + other;
    assert.equal((await f.send({}, [ref])).status, 'protected');
    assert.deepEqual(f.deletes, []);
  }
  const f = await fixture(['team/demo:v1', base]);
  assert.equal((await f.send({ tag: 'team/demo:v1' }, ['docker.io/team/demo:v1'])).status, 'protected');
  assert.deepEqual(f.deletes, []);
});

test('a 404 on the last name and ID does not prove a hidden local parent disappeared', async () => {
  const f = await fixture([tag]);
  f.docker.hidden = true;
  await assert.rejects(f.send(), /image_cache_unconfirmed/);
  assert.deepEqual(f.deletes, [tag]);
  assert.ok(f.control.cache.usage[id]);
});

test('an uncertain reply, conflict or missing confirmation never retries or falls back to the ID', async () => {
  for (const mode of ['held', 'conflict', 'timeout', 'lost-link', 'empty', 'wrong-name']) {
    const f = await fixture();
    if (mode === 'held') f.docker.keep = true;
    if (mode === 'empty') f.docker.receipt = [];
    if (mode === 'wrong-name') f.docker.receipt = [{ Untagged: 'another:tag' }];
    if (mode === 'lost-link') f.docker.onDelete = () => { f.docker.onInspect = () => { throw Error('disconnected'); }; };
    if (mode === 'timeout' || mode === 'conflict') f.docker.onDelete = () => { throw Error(mode); };
    await assert.rejects(f.send());
    assert.deepEqual(f.deletes, [tag]);
    assert.equal(f.control.cacheCleanup, false);
  }
});

test('tag changes share admission, cancellation and pending-DELETE protections with image cleanup', async () => {
  const f = await fixture(), entered = Promise.withResolvers(), release = Promise.withResolvers();
  f.control.cachePulls = 1;
  await assert.rejects(f.send(), /image_cache_busy/);
  f.control.cachePulls = 0;
  const cancel = new AbortController();
  f.docker.onDelete = () => { entered.resolve(); return release.promise; };
  const pending = f.send({}, [], cancel.signal);
  await entered.promise;
  const operation = f.control.cacheCleanup.done;
  cancel.abort(Error('connection lost'));
  await assert.rejects(pending, /connection lost/);
  try {
    await assert.rejects(f.send(), /image_cache_busy/);
    await assert.rejects(f.control.removeCachedImages([id], []), /image_cache_busy/);
  } finally { release.resolve(); }
  await assert.rejects(operation, /connection lost/);
  assert.equal(f.control.cacheCleanup, false);
  assert.deepEqual(f.deletes, [tag]);
});
