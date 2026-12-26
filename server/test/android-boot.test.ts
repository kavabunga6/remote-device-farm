import test from 'node:test';
import assert from 'node:assert/strict';
import { assertFreshBoot, diskOptions, parseAndroidBoot, savedBoot, snapshotName } from '../src/android-boot.js';
import { assertHostLaunchOptions, parseLaunchOptions, resolveLaunchOptions } from '../src/launch-options.js';

test('new launches are cold by default and cannot select a prior snapshot', () => {
  for (const value of [undefined, false]) {
    const options = parseLaunchOptions({ snapshots: value, quickBoot: value });
    assert.deepEqual(options, {});
    assertFreshBoot(options, false);
    assert.deepEqual(diskOptions(options, 'nvidia'), {});
  }
  for (const value of [null, 1, 0, 'true', [], {}, NaN]) {
    for (const field of ['quickBoot', 'snapshots']) assert.throws(() => parseLaunchOptions({ [field]: value }));
  }
  for (const options of [{ quickBoot: true }, { snapshots: true }, { snapshots: true, quickBoot: true }] as const) {
    assert.throws(() => assertFreshBoot(options, false));
    assert.throws(() => assertHostLaunchOptions(options, {}));
    assertHostLaunchOptions(options, { androidSnapshots: true });
    for (const emulatorParams of ['-no-snapshot', '-no-snapshot-save', '-wipe-data', '-no-snapshot-load',
      '-change-language ru', '-change-country RU']) {
      assert.throws(() => parseLaunchOptions({ ...options, emulatorParams }));
      assert.throws(() => resolveLaunchOptions({ cpu: 2, memory_mb: 4096, disk_gb: 8, emulator_params: emulatorParams }, options),
        { code: 'invalid_launch_options' });
    }
  }
  assert.throws(() => assertFreshBoot({ snapshots: true, snapshot: 'named' }, true));
  assert.throws(() => parseLaunchOptions({ snapshotGpuMode: 'nvidia' }));
});

test('generated replay sequences isolate explicit choices from saved capabilities and reject stale/invalid input', () => {
  let seed = 924517;
  const pick = (n: number) => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % n);
  const alphabet = '0xAb3_-. $/\\\n\t;~+а';
  for (const quickBoot of [false, true]) for (const snapshots of [false, true]) {
    const opts = parseAndroidBoot({ quickBoot, snapshots });
    for (const gpu of ['software', 'nvidia'] as const) {
      const stored = Object.freeze(diskOptions(opts, gpu));
      for (let i = 0; i < 160; i++) {
        const name = ['ok', 'A'.repeat(32), 'B'.repeat(33), '', 'a\n', null, 0, 'a/b',
          Array.from({ length: pick(36) }, () => alphabet[pick(alphabet.length)]).join('')][i % 9];
        const good = typeof name === 'string' && name.length >= 1 && name.length <= 32 &&
          !/[^0-9A-Za-z_-]/.test(name) && !/^[-_]/.test(name);
        assert.equal(snapshotName(name), good);
        const quick = pick(3) === 0;
        const request = i % 4 === 0 ? { quickBoot: quick } : { quickBoot: quick, snapshot: name };
        const named = 'snapshot' in request;
        if ((quick && (!quickBoot || named)) || (named && (!good || !snapshots))) {
          assert.throws(() => savedBoot(stored, request, true));
        } else {
          const start = savedBoot(stored, request, true);
          assert.equal(start.gpuMode, snapshots || quickBoot ? gpu : undefined);
          assert.equal(Boolean(start.options.quickBoot), quick);
          assert.equal(start.options.snapshot, named ? name : undefined);
        }
        // No success, failure, or retry can make the next ordinary request restore RAM.
        assert.deepEqual(savedBoot(stored, {}, true).options, snapshots ? { snapshots: true } : {});
        assert.deepEqual(stored, diskOptions(opts, gpu));
        if (quickBoot || snapshots) assert.throws(() => savedBoot(stored, {}, false));
      }
    }
  }
});
