import assert from 'node:assert/strict';
import test from 'node:test';
import { cacheRemovalOrder, readCacheInventory } from '../src/image-cache-plan.js';
import type { CacheImage } from '../src/image-inventory.js';

const sha = (n: number) => 'sha256:' + n.toString(16).padStart(64, '0');
function image(id: number, parent?: number): CacheImage {
  return { id: sha(id), ...(parent != null ? { parentId: sha(parent) } : {}), tags: [], digests: [], sizeBytes: 5000 + id,
    package: 'system-images;android-36;default;x86_64', firstSeenAt: '2026-01-01T00:00:00Z', lastUsedAt: null, containers: [], blockers: [] };
}

test('cache graph is optional, strictly bounded and does not trust a parent marker from the wire', () => {
  const item = { ...image(1), intermediate: true, addedBytes: 200 };
  const legacy = readCacheInventory({ items: [item] }, [])!;
  assert.deepEqual(legacy.intermediates, []);
  assert.equal(legacy.items[0]?.intermediate, undefined);
  assert.equal(legacy.items[0]?.addedBytes, undefined);
  for (const bad of [null, 1, {}, { ...image(2), parentId: sha(2) }, { ...image(2), parentId: '../tag' },
    { ...image(2), containerDetails: [{ id: 'foreign', name: 'other', running: true, sharedXorg: false }] },
    { ...image(2), containers: ['x'], containerDetails: [{ id: 'x', name: 'name', running: true, sharedXorg: false, workload: 'arbitrary' }] },
    { ...image(2), containers: ['x'], containerDetails: [{ id: 'x', name: 'name', running: true, sharedXorg: true, workload: 'emulator' }] },
    { ...image(2), containers: ['x'], containerDetails: [{ id: 'x', name: 'bad/name', running: true, sharedXorg: false }] }]) {
    assert.equal(readCacheInventory({ items: [image(1)], intermediates: [bad] }, []), null);
  }
  assert.equal(readCacheInventory({ items: [image(1)], intermediates: [image(1)] }, []), null);
  assert.equal(readCacheInventory({ items: [image(1)], intermediates: Array(10_000).fill(image(2)) }, []), null);
});

test('one tagged base, two chains and two isolated leaves produce exactly ten local IDs, not ten full copies', () => {
  const items = [image(0), image(4, 3), image(5, 0), image(6, 0), image(10, 9)];
  items[0]!.tags.push('test/rdf-emulator:base');
  const intermediates = [1, 2, 3, 7, 8, 9].map(n => image(n, n === 7 ? 0 : n - 1));
  const graph = readCacheInventory({ items, intermediates }, [])!;
  assert.equal(graph.items.length, 5);
  const plan = cacheRemovalOrder(graph.items, graph.intermediates, new Set([4, 5, 6, 10].map(sha)));
  assert.deepEqual(plan.map(item => item.id), [4, 5, 6, 10, 3, 9, 2, 8, 1, 7].map(sha));
  assert.equal(plan.filter(item => item.intermediate).length, 6);
  assert.equal(plan.reduce((sum, item) => sum + item.addedBytes!, 0), 25);
  assert.deepEqual(cacheRemovalOrder(items, intermediates, new Set([sha(4)]), Date.parse('2025-01-01')).map(item => item.id), [sha(4)]);
  assert.deepEqual(cacheRemovalOrder(items, intermediates, new Set([sha(4)]), Date.parse('2026-02-01')).map(item => item.id), [4, 3, 2, 1].map(sha));
});

test('manifest ID, tag with digest, attached container, package change and pinned ancestor protect the whole branch above', () => {
  const refs = [{ id: 'p', kind: 'profile', name: 'linked', image: 'mirror/rdf-emulator:old@' + sha(1) }];
  const tagged = { ...image(10), tags: ['old/rdf-emulator@' + sha(1)] };
  assert.deepEqual(readCacheInventory({ items: [tagged] }, refs)?.items[0]?.blockers, ['reference']);
  for (const extra of [{}, { tags: ['test/rdf-emulator:now'] }, { digests: ['test/rdf-emulator@' + sha(17)] },
    { containers: ['holder'] }, { blockers: ['unknown'] }, { package: 'another' }]) {
    const { items, intermediates } = readCacheInventory({ items: [image(2, 1)], intermediates: [{ ...image(1, 0), ...extra }, image(0)] },
      Object.keys(extra).length ? [] : refs)!;
    assert.deepEqual(cacheRemovalOrder(items, intermediates, new Set([sha(2)])).map(item => item.id), [sha(2)]);
  }
});

test('generated shared branches are removed once, after all descendants and only if every descendant qualifies', () => {
  let seed = 0x5ca1ab1e;
  const next = (n: number) => Math.floor(((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32) * n);
  for (let run = 0; run < 150; run++) {
    const rows = Array.from({ length: 5 + next(80) }, (_, n) => image(n, n > 0 ? next(n) : undefined));
    const visible: CacheImage[] = [], hidden: CacheImage[] = [], ids = new Set<string>();
    for (const row of rows) {
      if (rows.some(child => child.parentId === row.id)) {
        hidden.push(row);
        if (!next(8)) row.blockers.push('container');
        if (!next(8)) row.tags.push('other/app:tag');
      } else {
        visible.push(row);
        if (next(4)) ids.add(row.id);
      }
    }
    const plan = cacheRemovalOrder(visible, hidden, ids);
    const expected = new Set(ids);
    for (const item of hidden.slice().reverse()) {
      if (!item.blockers.length && !item.tags.length && rows.filter(child => child.parentId === item.id).every(child => expected.has(child.id))) expected.add(item.id);
    }
    const removed = new Set<string>();
    for (const item of plan) {
      assert.ok(!removed.has(item.id));
      assert.ok(rows.filter(child => child.parentId === item.id).every(child => removed.has(child.id)));
      removed.add(item.id);
    }
    assert.deepEqual(removed, expected, 'run ' + run);
    assert.deepEqual(cacheRemovalOrder(visible, hidden.reverse(), ids), plan);
  }
});

test('visible named parents wait for selected children and are blocked by retained branches', () => {
  const parent = { ...image(0), tags: ['registry/rdf-emulator:old'] };
  const branch = [image(1, 0)];
  const visible = [parent, image(2, 1), image(3, 0)];
  const all = cacheRemovalOrder(visible, branch, new Set([0, 2, 3].map(sha)));
  assert.deepEqual(all.map(item => item.id), [2, 3, 1, 0].map(sha));
  assert.deepEqual(all.filter(item => item.intermediate).map(item => item.id), [sha(1)]);
  const partial = cacheRemovalOrder(visible, branch, new Set([0, 2].map(sha)));
  assert.deepEqual(partial.at(-1)?.blockers, ['cacheChild']);
  assert.deepEqual(partial.at(-1)?.dependentIds, [sha(3)]);
  const automatic = cacheRemovalOrder(visible, branch, new Set([0, 2].map(sha)), Date.parse('2026-02-01'));
  assert.deepEqual(automatic.map(item => item.id), [sha(2), sha(1)]);
  assert.deepEqual(cacheRemovalOrder([image(2, 1)], [{ ...image(1), package: null }], new Set([sha(2)])).map(item => item.id), [sha(2)]);
});

test('cycles are not followed and a long parent chain respects the 100 ID batch limit', () => {
  const hidden = Array.from({ length: 105 }, (_, index) => image(index, index ? index - 1 : undefined));
  const selected = new Set([sha(105)]);
  const result = cacheRemovalOrder([image(105, 104)], hidden, selected);
  assert.equal(result.length, 100);
  assert.equal(result.at(-1)?.id, sha(6));
  assert.equal(cacheRemovalOrder([image(105, 2)], [image(2, 3), image(3, 2)], selected).length, 1);
});
