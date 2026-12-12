// Prepare operator-owned artifacts. The template is never handed out as a session.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { prepareTemplate, iosCacheDirectory, WDA_RUNNER } from '../src/ios-simulator-cache.mjs';
import { iosRuntimeOptions } from '../src/ios-runtime-catalog.mjs';
import { assertIosDiskSpace, DEFAULT_IOS_DISK_RESERVE_GIB, readIosStorage } from '../src/ios-storage.mjs';

// bootstatus can finish while PosterBoard is still creating its first store.
// Do this once on a clean template, outside the user's session startup.
async function settlePosterBoard(udid) {
  let lastPid, stableSince;
  const deadline = performance.now() + 300_000;
  while (performance.now() < deadline) {
    const jobs = xcrun('simctl', 'spawn', udid, 'launchctl', 'list');
    const job = jobs.split('\n').map(line => line.trim().split(/\s+/))
      .find(([, , label]) => label === 'com.apple.PosterBoard' || label?.startsWith('UIKitApplication:com.apple.PosterBoard['));
    const pid = job && /^\d+$/.test(job[0]) ? job[0] : undefined;
    if (!pid || pid !== lastPid) stableSince = undefined;
    if (pid) {
      stableSince ??= performance.now();
      if (performance.now() - stableSince >= 90_000) return;
    }
    lastPid = pid;
    await delay(3000);
  }
  throw Error('PosterBoard did not settle on the clean simulator template');
}

process.umask(0o077);
const home = process.env.APPIUM_HOME;
const version = process.argv[2];
if (process.platform !== 'darwin' || !home || !path.isAbsolute(home)) throw Error('A macOS Appium installation is required');
const driver = path.join(home, 'node_modules', 'appium-xcuitest-driver', 'package.json');
const driverVersion = JSON.parse(readFileSync(driver)).version;
const req = createRequire(driver);
const project = path.join(path.dirname(req.resolve('appium-webdriveragent/package.json')), 'WebDriverAgent.xcodeproj');
const xcrun = (...args) => execFileSync('/usr/bin/xcrun', args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }).trim();
const cache = iosCacheDirectory(home, xcrun('xcodebuild', '-version'), driverVersion);
if (!cache) throw Error('Unknown Xcode build or architecture');
assertIosDiskSpace(await readIosStorage(home), DEFAULT_IOS_DISK_RESERVE_GIB);
mkdirSync(cache, { recursive: true, mode: 0o700 });
const staging = mkdtempSync(path.join(cache, '.prepare-'));
try {
  if (!existsSync(path.join(cache, WDA_RUNNER, 'Info.plist'))) {
    execFileSync('/usr/bin/xcrun', ['xcodebuild', '-quiet', '-project', project, '-scheme', 'WebDriverAgentRunner', '-configuration', 'Debug',
      '-destination', 'generic/platform=iOS Simulator', '-derivedDataPath', staging, 'ARCHS=' + (process.arch === 'arm64' ? 'arm64' : 'x86_64'), 'build-for-testing'], {
      stdio: 'inherit', env: { HOME: process.env.HOME, PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
        ...(process.env.DEVELOPER_DIR && { DEVELOPER_DIR: process.env.DEVELOPER_DIR }) },
    });
    renameSync(path.join(staging, 'Build', 'Products', 'Debug-iphonesimulator', WDA_RUNNER), path.join(cache, WDA_RUNNER));
  }
  if (version) {
    const inventory = JSON.parse(xcrun('simctl', 'list', '--json'));
    const resource = iosRuntimeOptions(inventory, [], {}).find(item => item.version === version);
    if (!resource) throw Error('The requested simulator runtime is unavailable');
    const runtime = inventory.runtimes.find(item => item.identifier === resource.runtimeId);
    const runtimeBuild = runtime.buildversion || runtime.buildVersion;
    if (!runtimeBuild) throw Error('Unknown simulator runtime build');
    const file = path.join(cache, resource.runtimeId + '.json');
    const existing = existsSync(file) && JSON.parse(readFileSync(file, 'utf8'));
    const devices = (inventory.devices[resource.runtimeId] ?? []).map(item => ({ ...item, osVersion: version }));
    await prepareTemplate(existing, resource, devices, runtimeBuild, {
      xcrun, settlePosterBoard,
      save(manifest) {
        const staged = path.join(staging, 'template.json');
        writeFileSync(staged, JSON.stringify(manifest), { mode: 0o600 });
        renameSync(staged, file);
      },
    });
  }
  console.log(version ? 'Simulator template and WebDriverAgent are ready' : 'WebDriverAgent is ready');
} finally { rmSync(staging, { recursive: true, force: true }); }
