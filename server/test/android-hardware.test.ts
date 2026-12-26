import assert from 'node:assert/strict';
import test from 'node:test';
import type { Pool } from 'pg';
import { ANDROID_HARDWARE } from '../src/generated/android-hardware.js';
import { profileJson } from '../src/http-common.js';
import { cleanAgentMetrics } from '../src/agent-report.js';
import { launchDisplay, profileHardwareModels } from '../src/profile-hardware.js';
import { profileForm, selectProfileId } from '../src/profile-selector.js';
import { assertHostLaunchOptions, mergeLaunchStorage, parseLaunchOptions, resolveLaunchOptions } from '../src/launch-options.js';

const base = { id: 'phone', name: 'Phone', cpu: 4, memory_mb: 6144, disk_gb: 8, device_type: 'mobile',
  device_model: 'Phone', resolution: '1080x2400', image: 'registry.example:8443/rdf-emulator:36-google_apis-x86_64' };

test('explicit form wins over every screen size including the 1200 boundary and both orientations', () => {
  const edges = [720, 1080, 1199, 1200, 1201, 1440, 1600, 2560, 3200];
  for (const width of edges) for (const height of edges) {
    const row = { ...base, resolution: width + 'x' + height };
    assert.equal(profileForm(row), 'phone');
    assert.equal(profileForm({ ...row, device_model: 'Tablet' }), 'tablet');
    assert.equal(profileForm({ ...row, device_type: 'tv' }), null);
    assert.deepEqual(launchDisplay(row), { form: 'phone', resolution: row.resolution });
    const legacy = { ...row, device_model: null };
    const qhd = Math.min(width, height) === 1440 && Math.max(width, height) === 3200;
    assert.equal(profileForm(legacy), !qhd && Math.min(width, height) >= 1200 ? 'tablet' : 'phone');
  }
});

test('generated launch, queue, replay and invalidation sequences preserve the preset and resource policy', () => {
  let seed = 0x170819;
  const next = () => (seed = Math.imul(1664525, seed) + 1013904223 >>> 0);
  assert.deepEqual(ANDROID_HARDWARE.map(item => item.id), ['phone-hd', 'phone-fhd', 'phone-qhd']);
  for (let i = 0; i < 180; i++) {
    const preset = ANDROID_HARDWARE[next() % ANDROID_HARDWARE.length]!;
    const expected = { model: preset.id, form: 'phone', resolution: preset.resolution, density: preset.density };
    const requested = { model: preset.id, cpu: 1 + next() % base.cpu };
    let snapshot = resolveLaunchOptions(base, requested);
    for (let step = 0; step < 8; step++) {
      const row = { ...base, resolution: step % 2 ? '1440x3200' : null };
      const replay = mergeLaunchStorage(JSON.parse(JSON.stringify(snapshot)));
      switch (next() % 5) {
        case 0:
          assert.throws(() => resolveLaunchOptions({ ...row, device_model: 'Tablet' }, replay));
          break;
        case 1:
          assert.throws(() => resolveLaunchOptions({ ...row, image: 'other:stable' }, replay));
          break;
        case 2:
          assert.throws(() => assertHostLaunchOptions(replay, cleanAgentMetrics({ androidHardwareModels: 'true' })));
          break;
        case 3:
          assert.throws(() => resolveLaunchOptions(row, { ...replay, cpu: 5 }));
          break;
        default:
          assertHostLaunchOptions(replay, cleanAgentMetrics({ androidHardwareModels: true }));
          snapshot = resolveLaunchOptions(row, replay);
      }
      assert.equal(snapshot.cpu, requested.cpu);
      assert.deepEqual(launchDisplay(row, snapshot.model), expected);
      assert.equal(base.resolution, '1080x2400');
    }
  }
  for (const model of [null, '', [], ['phone-hd'], 0, true, 'PHONE-HD', '__proto__', 'phone-qhd\n', {}, 'tablet']) {
    assert.throws(() => parseLaunchOptions({ model }));
  }
  for (const value of [{ form: 'phone' }, { resolution: '1440x3200' }, { density: 560 }]) {
    assert.throws(() => parseLaunchOptions(value));
  }
  assertHostLaunchOptions({}, {});
  assert.deepEqual(profileHardwareModels({ ...base, device_type: 'wear' }), []);
});

test('custom display snapshots keep the original form across generated retries, JSON storage and host changes', () => {
  let seed = 0x916da2;
  const next = () => (seed = Math.imul(1664525, seed) + 1013904223 >>> 0);
  const supported = cleanAgentMetrics({ androidCustomDisplay: true });
  const legacy = cleanAgentMetrics({ androidHardwareModels: true, androidCustomDisplay: 'true' });
  assertHostLaunchOptions({ model: 'phone-qhd' }, legacy);
  for (const form of ['phone', 'tablet'] as const) {
    const row = { ...base, device_model: form, resolution: null };
    assert.deepEqual(profileJson(row).displayDefaults, form === 'phone'
      ? { width: 1080, height: 2400, dpi: 420 }
      : { width: 2560, height: 1600, dpi: 320 });
    for (let i = 0; i < 96; i++) {
      const width = [320, 4096][i] ?? 320 + next() % 3777;
      const height = [4096, 320][i] ?? 320 + next() % 3777;
      const dpi = [120, 640][i] ?? 120 + next() % 521;
      const display = { width, height, dpi };
      const expected = { customDisplay: true, form, resolution: width + 'x' + height, density: dpi };
      let snapshot = resolveLaunchOptions(row, { display: { dpi, height, width } });
      for (let step = 0; step < 6; step++) {
        const replay = mergeLaunchStorage(JSON.parse(JSON.stringify(snapshot)));
        switch (next() % 4) {
          case 0:
            assert.throws(() => assertHostLaunchOptions(replay, legacy), { code: 'display_unavailable' });
            break;
          case 1:
            assert.throws(() => resolveLaunchOptions({ ...row, device_type: 'tv' }, replay));
            break;
          default:
            assertHostLaunchOptions(replay, supported);
            snapshot = resolveLaunchOptions({ ...row, resolution: '1920x1080' }, replay);
        }
        assert.deepEqual(snapshot.display, display);
        assert.deepEqual(launchDisplay(row, snapshot.model, snapshot.display), expected);
      }
    }
  }
});

test('display overrides require an exact bounded triple and a compatible profile', async () => {
  const display = { width: 1440, height: 3200, dpi: 480 };
  assert.deepEqual(profileJson({ ...base, resolution: '1440x3200' }).displayDefaults, { ...display, dpi: 420 });
  assert.throws(() => parseLaunchOptions({ model: 'phone-hd', display }));
  for (const bad of [null, [], {}, true, '1440x3200', { ...display, density: 480 }, { ...display, form: 'tablet' }])
    assert.throws(() => parseLaunchOptions({ display: bad }));
  for (const [field, min, max] of [['width', 320, 4096], ['height', 320, 4096], ['dpi', 120, 640]] as const) {
    for (const value of [undefined, null, false, min - 1, max + 1, min + 0.5, String(max), NaN, Infinity])
      assert.throws(() => parseLaunchOptions({ display: { ...display, [field]: value } }));
  }
  const unsupported = [{ image: 'other:stable' }, { device_type: 'tv' }, { device_type: 'wear' }, { resolution: 'bad' }]
    .map((change, i) => ({ ...base, id: 'excluded-' + i, ...change, recommended: true }));
  for (const row of unsupported) {
    assert.equal(profileJson(row).displayDefaults, undefined);
    assert.throws(() => resolveLaunchOptions(row, { display }), { code: 'invalid_launch_options' });
  }
  const pool = { query: async () => ({ rows: [...unsupported, base] }) } as unknown as Pool;
  assert.equal(await selectProfileId(pool, { id: 'a', role: 'admin' }, {}, { display }), base.id);
});

test('model request filters selector candidates without dropping API, ABI or image flavor', async () => {
  const phone = { ...base, api_level: 36, abi: 'x86_64', image_flavor: 'google_apis' };
  const rows = [{ ...phone, id: 'tablet', device_model: 'Tablet', recommended: true },
    { ...phone, id: 'wrong-abi', abi: 'arm64-v8a', recommended: true }, phone];
  const pool = { query: async () => ({ rows }) } as unknown as Pool;
  const user = { id: 'a', role: 'admin' };
  const selector = { api: 36, flavor: 'google_apis', abi: 'x86_64' } as const;
  assert.equal(await selectProfileId(pool, user, selector), 'tablet');
  assert.equal(await selectProfileId(pool, user, selector, { model: 'phone-qhd' }), phone.id);
  for (const change of [{ api: 35 }, { flavor: 'google_play' }, { form: 'tablet' }] as const) {
    await assert.rejects(selectProfileId(pool, user, { ...selector, ...change }, { model: 'phone-qhd' }), { code: 'no_matching_profile' });
  }
});
