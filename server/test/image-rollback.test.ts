import test from 'node:test';
import assert from 'node:assert/strict';
import { rollbackOptions } from '../src/image-rollback.js';

const digest = (n: number) => 'sha256:' + n.toString(16).padStart(64, '0');
const check = { bootCompleted: true, adbSecure: true, unauthorizedAdb: true,
  rendererVerified: true, deviceVerified: true, resourcesVerified: true };
const ok: { version: number; checks: Record<string, typeof check> } = { version: 1, checks: { off: check } };
const repository = 'farm.local/rdf-emulator', tag = '36.1-google_apis-x86_64';
const pkg = 'system-images;android-36.1;google_apis;x86_64';
const base = repository + ':' + tag;
const item = (n: number) => ({ digest: digest(n), tags: n === 10 ? [tag] : [], package: pkg, children: [], sizeBytes: 1, createdAt: null });
const revision = (n: number) => ({
  package: pkg, tag, digest: digest(10), built_at: new Date(10), validation: ok,
  previous: digest(n), previous_at: new Date(n), previous_validation: ok,
});
const profile = { id: 'a', name: 'Android 16', image: base + '@' + digest(10) };

test('only the nearest older compatible build still present is offered for matching profiles', () => {
  let seed = 0x5c21af;
  const next = (n: number) => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % n);
  for (let i = 0; i < 128; i++) {
    const inventory = [item(10)], history = [];
    let wanted = 0;
    for (let n = 1; n <= 12; n++) {
      const mode = next(7), row = revision(n);
      if (mode === 0) row.previous_validation = { version: 1, checks: { off: { ...check, adbSecure: false } } };
      if (mode !== 1 && n !== 10) inventory.push({ ...item(n), package: mode === 2 ? 'other' : mode === 6 ? '' : pkg });
      if (mode === 3) row.tag += '-other';
      if (mode === 4) row.validation = { ...ok, checks: { off: check, nvidia: check } };
      if (mode === 5 && n < 10) wanted = n;
      history.splice(next(history.length + 1), 0, row);
    }
    const profiles = [profile, { ...profile, id: 'b', image: base }, { ...profile, id: 'c', image: base + '@' + digest(2) },
      { ...profile, id: 'd', image: 'foreign/' + profile.image }];
    const result = rollbackOptions(repository, inventory, history, profiles).get(digest(10));
    assert.equal(result?.digest, wanted ? digest(wanted) : undefined);
    if (result) {
      assert.deepEqual(result.profiles, ['a', 'b']);
      const reversed = rollbackOptions(repository, inventory, history.reverse(), profiles.reverse()).get(digest(10));
      assert.deepEqual(reversed, result);
    }
  }
});
