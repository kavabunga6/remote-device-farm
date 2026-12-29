import assert from 'node:assert/strict';
import test from 'node:test';
import { linkCatalogImages } from '../src/image-catalog.js';
import { attachCacheUses, referencedChildren, registryItems, type CacheImage } from '../src/image-inventory.js';
import { defaultPolicy, planToken, registryCandidates, type ImageUse } from '../src/image-retention.js';

const repository = 'registry.test:5443/team/rdf-emulator';
const digest = (id: number) => 'sha256:' + id.toString(16).padStart(64, '0');
const created = new Date('2024-01-01T00:00:00Z');

function generator(seed: number) {
  return (bound: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 0x100000000 * bound);
  };
}

function references(seed: number): ImageUse[] {
  const next = generator(seed);
  return Array.from({ length: next(95) + seed % 7 }, (_, i) => {
    const tag = ':v' + next(9), pin = '@' + digest(next(15));
    const ref = [repository + tag, repository + tag + pin, repository + pin,
      'mirror/rdf-emulator' + pin, 'mirror/rdf-emulator' + tag, 'foreign/image' + pin,
      repository + ':latest', repository + ':v90' + pin][next(8)]!;
    return { kind: ['session', 'profile', 'prewarm', 'queue', 'catalog', 'device'][next(6)]!,
      id: 'id' + next(3), name: 'ref-' + i, image: ref };
  });
}

test('catalog preserves profile order, equality of bare pins, stale tagged pins and empty packages', () => {
  for (let seed = 0; seed < 100; seed++) {
    const published = Array.from({ length: seed % 17 }, (_, i) => ({
      package: 'p' + i, digest: digest(i % 11), tag: 'v' + i % 8, size_mb: i, built_at: created, validation: null,
    }));
    const profiles = references(seed).map(({ id, name, image }, i) => ({ id, name, image, enabled: i % 3 !== 0 }));
    const images = Array.from({ length: 18 }, (_, i) => ({ package: 'p' + (17 - i), tag: 'default' }));
    const expected = images.map(image => {
      const row = published.find(item => item.package === image.package);
      const base = repository + ':' + row?.tag, pin = repository + '@' + row?.digest;
      const linked = row ? profiles.filter(p => p.image === base || p.image === pin || p.image.startsWith(base + '@'))
        .map(p => ({ id: p.id, name: p.name, enabled: p.enabled, current: p.image === pin || p.image === base + '@' + row.digest })) : [];
      return { ...image, tag: row?.tag ?? image.tag, built: !!row, digest: row?.digest ?? null,
        builtAt: row?.built_at ?? null, sizeMb: row?.size_mb ?? null, validated: false, profiles: linked,
        updateAvailable: linked.some(p => !p.current) };
    });
    assert.deepEqual(linkCatalogImages(images, repository, published, profiles), expected, 'seed ' + seed);
  }
  assert.deepEqual(linkCatalogImages([], null, [], []), []);
});

const compareUses = (a: ImageUse, b: ImageUse) => (a.kind + a.id).localeCompare(b.kind + b.id);

test('indexed registry and cache produce the same ordered plans as independent per-image scans', () => {
  for (let seed = 0; seed < 100; seed++) {
    const next = generator(seed + 501), refs = references(seed);
    const shared = seed % 3 === 0;
    const items = Array.from({ length: 15 }, (_, i) => ({
      digest: digest(i), package: 'p' + i % 3, tags: ['v' + i % 8, i % 2 ? 'latest' : 'v' + i % 8],
      createdAt: i % 4 ? created.toISOString() : null, children: [digest(next(15)), digest(next(15))], sizeBytes: i,
    }));
    const known = new Set(items.slice(1).map(item => item.digest));
    const selected = new Set(items.filter(() => next(2)).map(item => item.digest));
    const protectedChildren = referencedChildren(items, selected);
    const expected = items.map(item => {
      const uses = refs.filter(({ image }) => {
        if (!image.includes('@')) return item.tags.some(tag => image === repository + ':' + tag);
        return (image.startsWith(repository) || image.startsWith('mirror/rdf-emulator@')) && image.endsWith('@' + item.digest);
      }).sort(compareUses);
      const blockers = uses.filter(use => ['device', 'session', 'prewarm', 'queue'].includes(use.kind)).map(use => use.kind);
      const parents = items.filter(p => p !== item && p.children.includes(item.digest));
      if (parents.length) blockers.push('index');
      if (shared) blockers.push('sharedRegistry');
      assert.equal(protectedChildren.has(item.digest), parents.some(p => !selected.has(p.digest)));
      return { ...item, known: known.has(item.digest), uses, blockers: [...new Set(blockers)] };
    }).sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? '') || a.digest.localeCompare(b.digest));
    const actual = registryItems({ items, repositories: [], maintenance: false }, repository, refs, known, shared);
    assert.deepEqual(actual, expected, 'seed ' + seed);
    assert.equal(planToken('registry', actual), planToken('registry', expected));

    const cache: CacheImage[] = items.map(item => ({ id: item.digest, tags: item.tags.map(tag => repository + ':' + tag),
      digests: [repository + '@' + item.digest], package: item.package, sizeBytes: item.sizeBytes,
      firstSeenAt: created.toISOString(), lastUsedAt: null, containers: [], blockers: next(2) ? ['container'] : [] }));
    const old = structuredClone(cache);
    attachCacheUses(cache, refs);
    attachCacheUses(cache, refs);
    for (const [i, image] of cache.entries()) {
      const uses = refs.filter(ref => image.tags.includes(ref.image) || image.digests.includes(ref.image)
        || (ref.image.includes('@') && image.digests.some(pin => pin.split('@')[1] === ref.image.split('@')[1]))).sort(compareUses);
      assert.deepEqual(image.uses, uses);
      assert.deepEqual(image.blockers, [...old[i]!.blockers, ...(uses.length ? ['reference'] : [])]);
    }
  }
});

test('retained images protect deep descendants and cycles, even in reverse traversal order', () => {
  const items = Array.from({ length: 4096 }, (_, i) => ({
    digest: digest(i), package: 'group', createdAt: created.toISOString(), known: true, tags: [], sizeBytes: 1,
    uses: [], blockers: i === 4094 ? ['session'] : [], children: i === 4095 ? [] : [digest(i ? i - 1 : 4094)],
  }));
  const result = registryCandidates(items, { ...defaultPolicy, registryKeep: 0 }, Date.parse('2026-01-01T00:00:00Z'));
  assert.deepEqual(result, [items[4095]]);
});
