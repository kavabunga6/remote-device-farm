import test from 'node:test';
import assert from 'node:assert/strict';
import { readCacheInventory } from '../src/image-cache-plan.js';
import { cacheTagRequest, executeCacheTag, previewCacheTag, tagConfirmation, tagJobId } from '../src/image-cache-tag.js';

const id = 'sha256:' + '1'.repeat(64), other = 'sha256:' + '2'.repeat(64);
const tag = 'qa-staging:boot-36', base = 'local.example/rdf-emulator@' + id;
const revision = 'a'.repeat(64);
const image = () => ({ id, tags: [tag, base], digests: [], sizeBytes: 12345, package: null,
  firstSeenAt: '2026-01-02T00:00:00Z', lastUsedAt: null, containers: [] as string[],
  blockers: ['foreignAlias'], tagRemoval: { tags: [tag], revision } });
const request = { scope: 'cache', action: 'untag', hostId: 'node', tag, ids: [id] };

test('only an exact named tag of one visible managed cache image is eligible', () => {
  for (const change of [{ scope: 'registry' }, { hostId: '' }, { ids: [id, other] }, { ids: [] }, { ids: [1] },
    { digests: [id] }, { removeProfiles: false }, ...['', './img:tag', '../tag', 'name@' + id, base, id, 'name:tag?force=true',
      'name:tag#', [], undefined, 'repo:' + 't'.repeat(129)].map(tag => ({ tag }))]) {
    assert.throws(() => cacheTagRequest({ ...request, ...change }), { code: 'invalid' });
  }
  const input = cacheTagRequest(request);
  assert.throws(() => previewCacheTag(input, []), { code: 'changed' });
  assert.throws(() => previewCacheTag(input, [{ ...image(), tagRemoval: undefined }]), { code: 'protected' });
  for (const extra of [{ tags: [tag, tag], revision }, { tags: [base], revision }, { tags: ['alien:v'], revision },
    { tags: [tag], revision: 'broken' }, { tags: [], revision }]) {
    assert.equal(readCacheInventory({ items: [{ ...image(), tagRemoval: extra }] }, []), null);
  }
  const graph = readCacheInventory({ items: [image()] }, [{ kind: 'session', id: 's', name: 'S', image: base }])!;
  assert.equal(graph.items[0]?.tagRemoval, undefined);
  assert.throws(() => previewCacheTag(input, graph.items), { code: 'protected' });
  for (const name of ['docker.io/library/' + tag, 'library/' + tag, 'docker.io/' + tag]) {
    const refs = [{ kind: 'profile', id: 'named', name, image: name }];
    const state = readCacheInventory({ items: [image()] }, refs)!;
    assert.deepEqual(state.items[0]?.uses, refs);
    assert.throws(() => previewCacheTag(input, state.items), { code: 'protected' });
  }
});

test('generated approval tokens bind one host, ID, alias and version of all names, regardless of inventory ordering', () => {
  const input = cacheTagRequest(request);
  let seed = 0xcac947;
  const next = () => seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  for (let run = 0; run < 120; run++) {
    const item = image(), another = 'qa:' + next();
    item.tags.push(another);
    item.tagRemoval.tags.push(another);
    const original = previewCacheTag(input, [item]).token;
    item.tags.reverse();
    assert.equal(previewCacheTag(input, [item]).token, original);
    assert.notEqual(previewCacheTag({ ...input, hostId: 'node-' + next() }, [item]).token, original);
    assert.notEqual(previewCacheTag({ ...input, id: other }, [{ ...item, id: other }]).token, original);
    assert.notEqual(previewCacheTag({ ...input, tag: another }, [item]).token, original);
    assert.notEqual(previewCacheTag(input, [{ ...item, tags: [...item.tags, 'changed:v'] }]).token, original);
    item.tagRemoval.revision = 'b'.repeat(64);
    assert.notEqual(previewCacheTag(input, [item]).token, original);
    item.containers.push('holder');
    assert.throws(() => previewCacheTag(input, [item]), { code: 'protected' });
  }
});

test('tag confirmations bind one actor and snapshot, expire in ten minutes and reserve distinct job IDs', () => {
  const start = 1_800_000_000_000;
  const tokens = new Set<string>();
  for (let n = 0; n < 36; n++) {
    const actor = 'user' + n;
    const token = tagConfirmation(revision, actor, start);
    const job = tagJobId(token, revision, actor, start);
    assert.ok(!tokens.has(job));
    tokens.add(job);
    assert.equal(tagJobId(token, revision, actor, start + 599_999), job);
    for (const time of [start + 600_000, start + 600_001, start - 1]) {
      assert.throws(() => tagJobId(token, revision, actor, time), { code: 'changed' });
    }
    assert.throws(() => tagJobId(token, revision, 'other', start), { code: 'changed' });
    assert.throws(() => tagJobId(token, 'other', actor, start), { code: 'changed' });
    assert.throws(() => tagJobId(token + '.extra', revision, actor, start), { code: 'changed' });
  }
});

test('a late dependency prevents dispatch, and uncertain replies never count as a successful untag', async () => {
  const good = { status: 'ok', tag, id, removed: false };
  for (const reply of [{}, { ...good, id: other }, { ...good, tag: 'other:t' }, { ...good, removed: 'false' }, { ...good, removed: true }, null]) {
    let calls = 0;
    const hub = { async command() { calls++; if (!reply) throw Error('lost'); return reply; } };
    await assert.rejects(executeCacheTag(hub, 'node', image(), tag, [{ kind: 'profile', id: 'p', name: 'p', image: tag }]), { code: 'protected' });
    assert.equal(calls, 0);
    await assert.rejects(executeCacheTag(hub, 'node', image(), tag, []), { code: 'tagUnconfirmed' });
    assert.equal(calls, 1);
  }
  for (const removed of [true, false]) {
    const hub = { command: async () => ({ ...good, removed }) };
    assert.deepEqual(await executeCacheTag(hub, 'node', removed ? { ...image(), tags: [tag] } : image(), tag, []), { removed: removed ? [id] : [], failed: [], untagged: true });
  }
});
