import test from 'node:test';
import assert from 'node:assert/strict';
import { validateLock, vendorUrls, baseImage, taggedImage } from './worker-lock.mjs';
import { fixtureLock, version } from './worker-test-support.mjs';

test('exact canonical vendor URLs only, no authority/path/query tricks', () => {
  for (const browser of ['chrome', 'edge']) {
    const lock = fixtureLock(browser);
    assert.equal(validateLock(lock, browser, version), lock);
    for (const key of ['browserUrl', 'driverUrl']) {
      for (const url of ['http://localhost/file', `${lock[key]}?token=secret`, `${lock[key]}#x`,
        lock[key].replace('https://', 'https://user:secret@'), lock[key].replace('.com/', '.com.evil/'),
        lock[key].replace(version, '143.0.3595.94'), lock[key].replace('https://', 'https://evil.example/../'), 'file:///archive']) {
        assert.throws(() => validateLock({ ...lock, [key]: url }, browser, version));
      }
    }
  }
});

test('strict fields, hashes, exact version and base digest', () => {
  const lock = fixtureLock();
  for (const change of [{ extra: true }, { browser: 'chrome' }, { version: 'latest' },
    { browserSha256: 'A'.repeat(64) }, { driverSha256: 'abc' }, { driverSha256: undefined },
    { baseImage: 'debian:latest' }, { baseImage: 'debian:bookworm-slim@sha256:bad' }]) {
    assert.throws(() => validateLock({ ...lock, ...change }, 'edge', version));
  }
  assert.ok(baseImage(`debian:bookworm-slim@sha256:${'a'.repeat(64)}`));
  assert.ok(validateLock({ ...lock, baseImage: `debian:bookworm-slim@sha256:${'a'.repeat(64)}` }, 'edge', version));
  for (const value of ['latest', '142', '142.0.*.1', '142.0.1', '0142.0.1.2', '142.0.1.2;id']) assert.throws(() => vendorUrls('edge', value));
});

test('build tags reject latest, shell syntax, digests and untagged references', () => {
  for (const value of ['worker:latest', 'worker:LATEST', 'worker', '--help', 'worker:1;id', 'worker:1\n', `worker@sha256:${'a'.repeat(64)}`]) assert.equal(taggedImage(value), false);
  for (const value of ['worker:142.0.1.2', 'registry.example:5000/lab/worker:142']) assert.ok(taggedImage(value));
});
