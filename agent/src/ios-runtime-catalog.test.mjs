import assert from 'node:assert/strict';
import test from 'node:test';
import { cleanTemplate, prepareTemplate } from './ios-simulator-cache.mjs';
import { createIosRuntimeCatalogue, installedIosRuntimes, iosRuntimeOptions } from './ios-runtime-catalog.mjs';

test('only clones the prepared shutdown device for the exact runtime build', () => {
  const udid = 'AE455AA0-07BA-4E9A-8E21-BF20661F3403';
  const name = 'RDF Template ' + udid;
  const resource = { runtimeId: 'com.apple.CoreSimulator.SimRuntime.iOS-27-2', version: '27.2', deviceType: 'iPhone' };
  const manifest = { udid, name, runtimeId: resource.runtimeId, deviceType: resource.deviceType, runtimeBuild: '24B52' };
  const device = { udid, name, deviceTypeIdentifier: 'iPhone', isAvailable: true, state: 'Shutdown', osVersion: '27.2' };
  assert.equal(cleanTemplate(manifest, resource, [device], '24B52'), udid);
  for (const change of [{ state: 'Booted' }, { name: 'RDF Session ' + udid }, { osVersion: '27.1' },
    { isAvailable: false }, { deviceTypeIdentifier: 'iPad' }]) {
    assert.equal(cleanTemplate(manifest, resource, [{ ...device, ...change }], '24B52'), undefined);
  }
  assert.equal(cleanTemplate(manifest, resource, [device], '24B54'), undefined);
  assert.equal(cleanTemplate(null, resource, [device], '24B52'), undefined);
});

test('upgrading a legacy template settles the same device without orphaning it, even on failure', async () => {
  const udid = 'AE455AA0-07BA-4E9A-8E21-BF20661F3403';
  const name = 'RDF Template ' + udid;
  const resource = { runtimeId: 'com.apple.CoreSimulator.SimRuntime.iOS-27-2', version: '27.2', deviceType: 'iPhone' };
  const devices = [{ udid, name, deviceTypeIdentifier: 'iPhone', isAvailable: true, state: 'Shutdown', osVersion: '27.2' }];
  let manifest = { udid, name, runtimeId: resource.runtimeId, deviceType: resource.deviceType, runtimeBuild: '24B52' };
  const commands = [];
  const prepare = settlePosterBoard => prepareTemplate(manifest, resource, devices, '24B52', {
    xcrun: (...args) => commands.push(args), settlePosterBoard, save: next => { manifest = next; },
  });
  await assert.rejects(prepare(async () => { throw Error('unstable'); }), /unstable/);
  const expected = [['simctl', 'bootstatus', udid, '-b'], ['simctl', 'shutdown', udid]];
  assert.deepEqual(commands.splice(0), expected);
  assert.equal(manifest.posterBoardSettled, undefined);
  await prepare(async id => assert.equal(id, udid));
  assert.deepEqual(commands.splice(0), expected);
  assert.equal(manifest.posterBoardSettled, true);
  await prepare(async () => assert.fail('already prepared'));
  assert.deepEqual(commands, []);
});

test('combines installed iOS runtimes and compatible stable Apple downloads', () => {
  const iphone = { name: 'iPhone', identifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-16', minRuntimeVersionString: '18.0' };
  const installed = { identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-18-0', version: '18.0', isAvailable: true };
  const download = (version, overrides = {}) => ({ platform: 'com.apple.platform.iphoneos', contentType: 'cryptexDiskImage',
    name: `iOS ${version} Simulator Runtime`, simulatorVersion: { version }, architectures: ['arm64'], ...overrides });
  const result = iosRuntimeOptions({ runtimes: [installed, { ...installed, version: '18.3', isAvailable: false }], devicetypes: [iphone] }, [
    download('18.0'), download('18.1'), download('18.2', { architectures: ['x86_64'] }),
    download('18.3', { name: 'iOS 18.3 beta Simulator Runtime' }),
    download('18.4', { hostRequirements: { minXcodeVersion: '17.0' } }),
    download('18.5', { hostRequirements: { minHostVersion: '16.0' } }), download('26.0'),
    download('17.5'), download('18.3', { platform: 'com.apple.platform.appletvos' }),
  ], { sdk: '18.5', macOS: '15.5', xcode: '16.4', architecture: 'arm64' });
  assert.deepEqual(result.map(({ id, status }) => [id, status]), [
    ['ios-runtime:18.0', 'installed'], ['ios-runtime:18.1', 'downloadable'],
  ]);
});

test('prefers a compatible single-display iPhone for capture even when iPhone Duo is listed first', () => {
  const duo = { name: 'iPhone Duo', identifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-Duo' };
  const iphone = { name: 'iPhone 17 Pro', identifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro' };
  const installed = { identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-27-1', version: '27.1', isAvailable: true,
    supportedDeviceTypes: [duo, iphone] };
  const download = { platform: 'com.apple.platform.iphoneos', contentType: 'cryptexDiskImage',
    name: 'iOS 27.2 Simulator Runtime', simulatorVersion: { version: '27.2' } };
  const host = { sdk: '27.2', macOS: '27.2.1', xcode: '27.2', architecture: 'arm64' };
  const options = iosRuntimeOptions({ runtimes: [installed], devicetypes: [duo, iphone] }, [download], host);
  assert.deepEqual(options.map(resource => resource.deviceType), [iphone.identifier, iphone.identifier]);
});

test('reports every installed iOS build, including device-specific and unavailable builds', () => {
  const standard = 'com.apple.CoreSimulator.SimRuntime.iOS-27-2';
  const duo = standard + '-iPhone19-4';
  assert.deepEqual(installedIosRuntimes([
    { identifier: standard, version: '27.2', buildversion: '24B101', isAvailable: true },
    { identifier: duo, version: '27.2', buildversion: '24B1234a', isAvailable: false },
    { identifier: 'com.apple.CoreSimulator.SimRuntime.tvOS-27-2', version: '27.2', isAvailable: true },
  ]), [
    { id: standard, version: '27.2', build: '24B101', available: true },
    { id: duo, version: '27.2', build: '24B1234a', available: false },
  ]);
});

test('a failed Apple catalogue preserves installed and cached runtimes and retries on schedule', async t => {
  let now = 100_000, attempts = 0;
  t.mock.method(Date, 'now', () => now);
  const iPhone = { identifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro', name: 'iPhone 17 Pro' };
  const runtime = {
    identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-27-1', version: '27.1', buildversion: '24A1234', isAvailable: true,
  };
  const download = { platform: 'com.apple.platform.iphoneos', contentType: 'cryptexDiskImage',
    name: 'iOS 27.2 Simulator Runtime', simulatorVersion: { version: '27.2' }, fileSize: 8 * 1024 ** 3 };
  let local = [runtime];
  const observed = [];
  const catalogue = createIosRuntimeCatalogue(async file => {
    if (file === '/usr/bin/xcrun') return JSON.stringify({ runtimes: local, devicetypes: [iPhone] });
    assert.equal(file, '/usr/bin/python3');
    attempts++;
    if (attempts === 1) throw new Error('CDN unavailable');
    if (attempts === 3) return '{"unexpected":"index format"}';
    return JSON.stringify(attempts === 2 ? [download] : []);
  }, () => ({ sdk: '27.2', xcode: '27.2', macOS: '27.2.1', architecture: 'arm64' }), rows => observed.push(rows));
  const summary = async () => (await catalogue()).map(({ version, status, runtimeInstallGiB }) => [version, status, runtimeInstallGiB]);
  assert.deepEqual(await summary(), [['27.1', 'installed', 0]]);
  assert.equal(attempts, 1);
  now += 59_999;
  assert.deepEqual(await summary(), [['27.1', 'installed', 0]]);
  assert.equal(attempts, 1);
  now++;
  assert.deepEqual(await summary(), [['27.1', 'installed', 0], ['27.2', 'downloadable', 16]]);
  assert.equal(attempts, 2);

  local = [{ ...runtime, isAvailable: false }];
  now += 15 * 60_000 - 1;
  assert.deepEqual(await summary(), [['27.2', 'downloadable', 16]]);
  assert.equal(attempts, 2, 'the Apple index is cached but local availability is read every time');
  assert.deepEqual(observed.at(-1), [{ id: runtime.identifier, version: '27.1', build: '24A1234', available: false }]);
  now++;
  assert.deepEqual(await summary(), [['27.2', 'downloadable', 16]]);
  assert.equal(attempts, 3, 'a malformed index does not discard the last valid index');
  now += 60_000;
  assert.deepEqual(await summary(), []);
  assert.equal(attempts, 4, 'a valid empty index removes old offers');
});
