import assert from 'node:assert/strict';
import test from 'node:test';
import type { Pool } from 'pg';
import { ANDROID_HARDWARE } from '../src/generated/android-hardware.js';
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

test('model request filters selector candidates without dropping API, ABI or image flavor', async () => {
  const phone = { ...base, api_level: 36, abi: 'x86_64', image_flavor: 'google_apis' };
  const rows = [{ ...phone, id: 'tablet', device_model: 'Tablet', recommended: true },
    { ...phone, id: 'wrong-abi', abi: 'arm64-v8a', recommended: true }, phone];
  const pool = { query: async () => ({ rows }) } as unknown as Pool;
  const user = { id: 'a', role: 'admin' };
  const selector = { api: 36, flavor: 'google_apis', abi: 'x86_64' } as const;
  assert.equal(await selectProfileId(pool, user, selector), 'tablet');
  assert.equal(await selectProfileId(pool, user, selector, 'phone-qhd'), phone.id);
  for (const change of [{ api: 35 }, { flavor: 'google_play' }, { form: 'tablet' }] as const) {
    await assert.rejects(selectProfileId(pool, user, { ...selector, ...change }, 'phone-qhd'), { code: 'no_matching_profile' });
  }
});
