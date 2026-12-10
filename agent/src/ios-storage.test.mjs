import assert from 'node:assert/strict';
import test from 'node:test';
import { assertIosDiskSpace, iosRuntimeInstallGiB, readIosStorage } from './ios-storage.mjs';

test('reports available GiB for the runtime and the fullest session volume', async () => {
  const GiB = 1024 ** 3;
  const stat = async directory => {
    if (directory === '/Library/Developer/CoreSimulator') return { bsize: 4096, bavail: 25 * GiB / 4096, blocks: 256 * GiB / 4096 };
    if (directory === '/simulator-home/Library/Developer/CoreSimulator/Devices') return { bsize: 4096, bavail: 30 * GiB / 4096, blocks: 512 * GiB / 4096 };
    if (directory === '/work') return { bsize: 4096, bavail: 9.5 * GiB / 4096, blocks: 256 * GiB / 4096 };
    throw Object.assign(new Error('missing directory'), { code: 'ENOENT' });
  };
  assert.deepEqual(await readIosStorage('/work/not-created', { stat, home: '/simulator-home' }), {
    runtimeFreeGiB: 25, runtimeTotalGiB: 256, sessionFreeGiB: 9,
  });
});

test('keeps the reserve for cached runtimes and adds installation space for downloads', () => {
  const storage = { runtimeFreeGiB: 25, sessionFreeGiB: 10 };
  const install = iosRuntimeInstallGiB(7.5 * 1024 ** 3);
  assert.equal(install, 15);
  assert.equal(iosRuntimeInstallGiB(undefined), 20);
  assert.doesNotThrow(() => assertIosDiskSpace(storage, 10, install));
  assert.doesNotThrow(() => assertIosDiskSpace({ ...storage, runtimeFreeGiB: 10 }, 10));
  assert.throws(() => assertIosDiskSpace({ ...storage, runtimeFreeGiB: 24 }, 10, install), { code: 'ios_disk_space' });
  assert.throws(() => assertIosDiskSpace({ ...storage, sessionFreeGiB: 9 }, 10), { code: 'ios_disk_space' });
});

test('a known full session volume blocks a launch even if the other volume cannot be read', async t => {
  const work = '/session-work';
  const devices = '/simulator-home/Library/Developer/CoreSimulator/Devices';
  for (const availablePath of [work, devices]) {
    await t.test(availablePath === work ? 'only the work volume is readable' : 'only the device volume is readable', async () => {
      const stat = async directory => {
        if (directory === availablePath) return { bsize: 4096, bavail: 0, blocks: 262_144 };
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      };
      const storage = await readIosStorage(work, { stat, home: '/simulator-home' });
      assert.deepEqual(storage, { sessionFreeGiB: 0 });
      assert.throws(() => assertIosDiskSpace(storage, 10), { code: 'ios_disk_space' });
      assert.doesNotThrow(() => assertIosDiskSpace(storage, 0), 'zero is a valid administrator reserve');
    });
  }
});

test('storage read errors never invent telemetry or walk up a path with denied access', async () => {
  const calls = [];
  const stat = async directory => {
    calls.push(directory);
    throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
  };
  assert.deepEqual(await readIosStorage('/session-work', { stat, home: '/simulator-home' }), {});
  assert.deepEqual(calls, ['/Library/Developer/CoreSimulator', '/simulator-home/Library/Developer/CoreSimulator/Devices', '/session-work']);
  for (const bytes of [0, -1, '4294967296', Number.POSITIVE_INFINITY, 100 * 1024 ** 3 + 1]) {
    assert.equal(iosRuntimeInstallGiB(bytes), 20);
  }
  assert.equal(iosRuntimeInstallGiB(100 * 1024 ** 3), 200);
});
