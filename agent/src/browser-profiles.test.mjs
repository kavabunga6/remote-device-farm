import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { normalizeBrowserProfiles, browserProfileSlots } from './browser-profiles.mjs';

const profile = (overrides = {}) => ({ id: 'firefox-esr', browserName: 'firefox', image: 'lab/firefox:v1', slots: 2, ...overrides });

test('operator profiles normalize immutable snapshots with unambiguous slot IDs', () => {
  const input = [profile({ browserVersion: '128.5.0esr' }), profile({ id: 'chrome-123', browserName: 'chrome', image: 'lab/chrome:123', slots: 1 })];
  const profiles = normalizeBrowserProfiles(JSON.stringify(input));
  assert.deepEqual(profiles, input);
  assert.ok(Object.isFrozen(profiles));
  assert.ok(profiles.every(Object.isFrozen));
  const slots = browserProfileSlots(profiles);
  assert.deepEqual(slots, [
    { id: 'firefox-esr-1', browserName: 'firefox', browserVersion: '128.5.0esr', image: 'lab/firefox:v1', profileId: 'firefox-esr' },
    { id: 'firefox-esr-2', browserName: 'firefox', browserVersion: '128.5.0esr', image: 'lab/firefox:v1', profileId: 'firefox-esr' },
    { id: 'chrome-123-1', browserName: 'chrome', image: 'lab/chrome:123', profileId: 'chrome-123' },
  ]);
  assert.ok(Object.isFrozen(slots));
  assert.ok(slots.every(Object.isFrozen));
  input[0].image = 'evil:1';
  assert.equal(profiles[0].image, 'lab/firefox:v1');
});

test('legacy defaults preserve Chromium identity, slots and pinned image validation', () => {
  assert.deepEqual(normalizeBrowserProfiles(undefined, { image: 'worker:v1' }), [
    { id: 'chromium', browserName: 'chromium', image: 'worker:v1', slots: 1 },
  ]);
  const profiles = normalizeBrowserProfiles(undefined, { image: `lab/worker@sha256:${'a'.repeat(64)}`, slots: '16' });
  assert.equal(browserProfileSlots(profiles).at(-1).id, 'chromium-16');
  for (const name of ['chromium', 'chrome', 'firefox', 'edge']) assert.equal(normalizeBrowserProfiles([profile({ browserName: name })])[0].browserName, name);
  assert.equal(browserProfileSlots(normalizeBrowserProfiles([profile({ id: 'a'.repeat(40), slots: 16 })]))[15].id.length, 43);
});

test('invalid profiles, duplicate identities, excess capacity and mutable image tags fail closed', () => {
  for (const raw of ['', '{', 'null', '{}', '[]', null, {}, [], Array(17).fill(profile()),
    [profile(), profile()], [profile({ slots: 9 }), profile({ id: 'other', slots: 8 })],
    ...[null, [], {}, profile({ extra: true }),
      ...['', 'Upper', 'under_score', '-leading', 'trailing-', 'two--hyphens', 'x'.repeat(41), '../escape'].map(id => profile({ id })),
      ...['safari', 'MicrosoftEdge', null, '__proto__'].map(browserName => profile({ browserName })),
      ...['', '*', '128.*', '?', 'a'.repeat(101), '128\n', 128, null].map(browserVersion => profile({ browserVersion })),
      ...[0, 17, 1.5, '2', null, NaN].map(slots => profile({ slots })),
      ...[undefined, '', 'worker', 'host:5000/worker', 'worker:latest', 'worker:LATEST', `worker:latest@sha256:${'a'.repeat(64)}`, 'worker@sha256:abc', 'worker:v1 --privileged'].map(image => profile({ image })),
    ].map(value => [value])]) assert.throws(() => normalizeBrowserProfiles(raw), /browser_config_/);
  for (const legacy of [{ image: 'worker:v1' }, { slots: 1 }, { slots: '' }])
    assert.throws(() => normalizeBrowserProfiles([profile()], legacy), /profiles_legacy_conflict/);
});

test('Firefox worker recipe pins both official geckodriver archives and retains headed non-root execution', () => {
  const dockerfile = readFileSync(new URL('../browser-worker/Dockerfile.firefox', import.meta.url), 'utf8');
  assert.match(dockerfile, /^FROM debian:bookworm-slim/m);
  assert.match(dockerfile, /ARG TARGETARCH/);
  for (const [arch, archive, hash] of [
    ['amd64', 'linux64', 'e815130ea95983e162ae91843b48d3a3ce991735635fce83a647afde21e09f7e'],
    ['arm64', 'linux-aarch64', '8fd90b951422fbad5b56539fb344dff66eb3f986d615d8d6fde9f1f62dad610c'],
  ]) {
    assert.equal(hash.length, 64);
    assert.ok(dockerfile.includes(`${arch}) archive=${archive}; sha=${hash} ;;`));
  }
  assert.ok(dockerfile.includes('https://github.com/mozilla/geckodriver/releases/download/v0.37.1/geckodriver-v0.37.1-${archive}.tar.gz'));
  assert.ok(dockerfile.indexOf('sha256sum --check --strict') < dockerfile.indexOf('tar -xzf'));
  for (const pkg of ['firefox-esr', 'xvfb', 'openbox', 'ffmpeg', 'xdotool', 'python3', 'curl', 'ca-certificates', 'fonts-liberation'])
    assert.ok(dockerfile.includes(pkg));
  assert.match(dockerfile, /COPY --chmod=0555 entrypoint\.sh \/opt\/browser-worker\/entrypoint\.sh/);
  assert.match(dockerfile, /COPY --chmod=0444 \*\.py \/opt\/browser-worker\//);
  assert.match(dockerfile, /RDF_BROWSER_NAME=firefox DISPLAY=:99/);
  assert.match(dockerfile, /^USER 1200:1201$/m);
  assert.doesNotMatch(dockerfile, /--headless|--no-sandbox|MOZ_DISABLE_CONTENT_SANDBOX/);
});
