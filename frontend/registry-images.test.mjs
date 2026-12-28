import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

const result = await build({ entryPoints: [fileURLToPath(new URL('./src/registry-images.ts', import.meta.url))],
  bundle: true, write: false, format: 'esm', platform: 'node' });
const { profileImageReference, profileImageChoices, matchingImages } =
  await import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].contents).toString('base64'));

const repository = 'registry.test:5000/rdf-emulator';
const digest = n => 'sha256:' + n.toString(16).padStart(64, '0');
const image = (n, current) => ({
  digest: digest(n), tags: ['tag-' + n], package: 'system-images;android-36.1;google_apis;x86_64',
  uses: current ? [{ kind: 'catalog', image: repository + ':tag-' + n + '@' + digest(n) }] : [],
});
const registry = items => ({ supported: true, repository, items, maintenance: false });

test('only pullable manifests can be picked, never a cache ID, a stale alias or a truncated digest', () => {
  const valid = image(1, true);
  const local = { ...valid, id: valid.digest, digest: undefined };
  assert.equal(profileImageReference(repository, local), null);
  assert.deepEqual(profileImageChoices(registry([local, { ...valid, digest: 'sha256:ff' }])), []);
  assert.deepEqual(profileImageChoices({ ...registry([valid]), supported: false }), []);
  assert.deepEqual(profileImageChoices({ ...registry([valid]), repository: null }), []);
  for (const address of [repository + ':alias@' + digest(2), 'other.test/rdf-emulator:alias@' + digest(1)]) {
    const stale = { ...valid, uses: [{ kind: 'catalog', image: address }] };
    assert.equal(profileImageReference(repository, stale), repository + '@' + digest(1));
    assert.equal(profileImageChoices(registry([stale]))[0].current, false);
  }
  for (const size of [254, 255, 256]) {
    const address = 'a'.repeat(size - 1 - valid.digest.length);
    const results = profileImageChoices({ ...registry([valid]), repository: address });
    assert.deepEqual(results.map(item => item.reference), size <= 255 ? [address + '@' + valid.digest] : []);
  }
  const longTag = { ...valid, uses: [{ kind: 'catalog', image: repository + ':' + 'z'.repeat(160) + '@' + digest(1) }] };
  assert.equal(profileImageReference(repository, longTag), repository + '@' + digest(1));
});

test('generated inventories preserve manifest identity, stable order and search across revisions', () => {
  let seed = 142983;
  const random = () => (seed = seed * 16807 % 2147483647);
  for (let run = 0; run < 128; run++) {
    const items = Array.from({ length: random() % 38 }, (_, index) => image(index + 1, random() % 3 === 0));
    const input = registry([...items, ...items.slice(0, random() % 10)]);
    const before = JSON.stringify(input);
    const options = profileImageChoices(input);
    const expected = [...items.filter(item => item.uses.length), ...items.filter(item => !item.uses.length)];
    assert.deepEqual(options.map(row => row.reference), expected.map(item =>
      item.uses.length ? item.uses[0].image : repository + '@' + item.digest));
    assert.deepEqual(matchingImages(options, '  X86_64   36.1 Google '), options);
    for (const item of items) {
      assert.deepEqual(matchingImages(options, item.digest).map(row => row.digest), [item.digest]);
      assert.ok(matchingImages(options, item.tags[0].toUpperCase()).some(row => row.digest === item.digest));
    }
    assert.equal(JSON.stringify(input), before);
  }
});
