import { iosRuntimeInstallGiB } from './ios-storage.mjs';

const INDEX = 'https://devimages-cdn.apple.com/downloads/xcode/simulators/index2.dvtdownloadableindex';
export const IOS_VERSION = /^\d{1,2}\.\d{1,2}(?:\.\d{1,2})?$/;
export const IOS_RUNTIME_RESOURCE = /^ios-runtime:(\d{1,2}\.\d{1,2}(?:\.\d{1,2})?)$/;
const RUNTIME_ID = /^com\.apple\.CoreSimulator\.SimRuntime\.iOS-\d{1,2}-\d{1,2}(?:-\d{1,2})?$/;
const INSTALLED_RUNTIME_ID = /^com\.apple\.CoreSimulator\.SimRuntime\.iOS-[\dA-Za-z-]{1,72}$/;
const IPHONE_TYPE = /^com\.apple\.CoreSimulator\.SimDeviceType\.iPhone-[\w-]+$/;
export const IOS_IPHONE_DUO_TYPE = 'com.apple.CoreSimulator.SimDeviceType.iPhone-Duo';
const COMPONENT_VERSION = /^\d{1,3}(?:\.\d{1,3}){0,3}$/;

function versionNumber(version) {
  const [major = 0, minor = 0, patch = 0, build = 0] = String(version).split('.').map(Number);
  return ((major * 1000 + minor) * 1000 + patch) * 1000 + build;
}

function inRange(version, min, max) {
  return (!min || version >= versionNumber(min)) && (!max || version <= versionNumber(max));
}

export function iosRuntimeOptions({ runtimes, devicetypes }, downloads, { sdk, xcode, macOS, architecture }) {
  if (!Array.isArray(runtimes) || !Array.isArray(devicetypes)) throw new Error('Invalid CoreSimulator runtime inventory');
  // Capture and input use the default display. Prefer a single-display iPhone.
  const iphones = devicetypes.filter(device => IPHONE_TYPE.test(device?.identifier) && typeof device.name === 'string')
    .sort((left, right) => Number(left.identifier === IOS_IPHONE_DUO_TYPE) - Number(right.identifier === IOS_IPHONE_DUO_TYPE));
  const appleArchitecture = architecture === 'x64' ? 'x86_64' : architecture;
  const sdkRelease = versionNumber(String(sdk).split('.').slice(0, 2).join('.'));
  const options = new Map();
  const add = (version, status, runtime, runtimeInstallGiB) => {
    if (!IOS_VERSION.test(version) || options.has(version)) return;
    const compatible = Array.isArray(runtime?.supportedDeviceTypes) ? runtime.supportedDeviceTypes : [];
    const type = iphones.find(device =>
      (!compatible?.length || compatible.some(item => item?.identifier === device.identifier || item === device.identifier)) &&
      inRange(versionNumber(version), device.minRuntimeVersionString, device.maxRuntimeVersionString));
    if (!type) return;
    options.set(version, { id: 'ios-runtime:' + version, version, status, model: type.name, runtimeInstallGiB,
      deviceType: type.identifier, ...(runtime ? { runtimeId: runtime.identifier } : {}) });
  };
  for (const runtime of runtimes)
    if (runtime?.isAvailable === true && RUNTIME_ID.test(runtime.identifier)) add(runtime.version, 'installed', runtime, 0);
  for (const item of downloads) {
    const version = item?.simulatorVersion?.version;
    if (!IOS_VERSION.test(version) || item.platform !== 'com.apple.platform.iphoneos' ||
        item.contentType !== 'cryptexDiskImage' || item.name !== `iOS ${version} Simulator Runtime` ||
        !COMPONENT_VERSION.test(sdk) || versionNumber(version.split('.').slice(0, 2).join('.')) > sdkRelease ||
        (Array.isArray(item.architectures) && !item.architectures.includes(appleArchitecture))) continue;
    const { minHostVersion, maxHostVersion, minXcodeVersion, maxXcodeVersion } = item.hostRequirements ?? {};
    if (!inRange(versionNumber(macOS), minHostVersion, maxHostVersion) ||
        !inRange(versionNumber(xcode), minXcodeVersion, maxXcodeVersion)) continue;
    add(version, 'downloadable', undefined, iosRuntimeInstallGiB(item.fileSize));
  }
  return [...options.values()].sort((left, right) => Number(right.status === 'installed') - Number(left.status === 'installed') ||
    versionNumber(right.version) - versionNumber(left.version));
}

export function installedIosRuntimes(runtimes) {
  if (!Array.isArray(runtimes)) return undefined;
  return runtimes.filter(runtime => INSTALLED_RUNTIME_ID.test(runtime?.identifier) && IOS_VERSION.test(runtime.version))
    .map(runtime => {
      const build = runtime.buildversion ?? runtime.buildVersion;
      return { id: runtime.identifier, version: runtime.version, available: runtime.isAvailable === true,
        ...(/^[A-Za-z0-9.-]{1,32}$/.test(build ?? '') && { build }) };
    });
}

export function createIosRuntimeCatalogue(run, host, reportInstalled) {
  let downloads = [];
  let refreshAfter = 0;
  return async () => {
    const inventory = JSON.parse(await run('/usr/bin/xcrun', ['simctl', 'list', '--json']));
    if (Date.now() >= refreshAfter) {
      try {
        const data = await run('/usr/bin/python3', ['-I', '-c', [
          'import json, plistlib, sys, urllib.request',
          'with urllib.request.urlopen(sys.argv[1], timeout=6) as response:',
          '    index = plistlib.loads(response.read(4 * 1024 * 1024))',
          'print(json.dumps(index["downloadables"]))',
        ].join('\n'), INDEX], { timeout: 8000 });
        const current = JSON.parse(data);
        if (!Array.isArray(current)) throw new Error('Invalid Apple simulator index');
        downloads = current;
        refreshAfter = Date.now() + 15 * 60_000;
      } catch {
        // A CDN failure must not stop already installed runtimes from being leased.
        refreshAfter = Date.now() + 60_000;
      }
    }
    const options = iosRuntimeOptions(inventory, downloads, host());
    reportInstalled(installedIosRuntimes(inventory.runtimes));
    return options;
  };
}
