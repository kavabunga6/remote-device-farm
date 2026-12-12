import { execFile, spawn } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { cleanTemplate, iosCacheDirectory, WDA_RUNNER } from '../ios-simulator-cache.mjs';
import { simulatorCrashes } from '../ios-crashes.mjs';
import { iosAppCommand } from '../ios-apps.mjs';
import { iosMediaCommand, startIosMedia } from '../ios-media.mjs';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { openIosCompanion, openIosPointer, leaseService } from '../ios-companion.mjs';
import { controlIosDevice, ensureManualDriver } from '../ios-control.mjs';
import { DeviceProvider } from './base.mjs';
import { QuarantineStore } from './quarantine-store.mjs';
import { createIosRuntimeCatalogue, installedIosRuntimes, IOS_IPHONE_DUO_TYPE, IOS_RUNTIME_RESOURCE } from '../ios-runtime-catalog.mjs';
import { assertIosDiskSpace, DEFAULT_IOS_DISK_RESERVE_GIB, readIosStorage } from '../ios-storage.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const portNumber = value => Number.isInteger(value) && value >= 1024 && value <= 65535;
const cleanReason = error => String(error?.message ?? error).replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 300);
const ROUTES = [
  ['GET', /^orientation$/],
  ['POST', /^orientation$/],
  ['GET', /^(?:url|title|source|screenshot|window|window\/handles|window\/rect|timeouts|alert\/text|cookie|element\/active)$/],
  ['POST', /^(?:url|back|forward|refresh|element|elements|window|window\/new|window\/rect|window\/maximize|window\/minimize|window\/fullscreen|frame|frame\/parent|actions|timeouts|alert\/accept|alert\/dismiss|alert\/text|cookie|execute\/sync|execute\/async)$/],
  ['DELETE', /^(?:actions|window|cookie)$/],
  ['GET', /^element\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,255}\/(?:text|name|rect|enabled|selected|displayed|screenshot|attribute\/[A-Za-z0-9_-]+|property\/[A-Za-z0-9_-]+|css\/[A-Za-z0-9_-]+)$/],
  ['POST', /^element\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,255}\/(?:click|clear|value|element|elements)$/],
  ['GET', /^cookie\/[A-Za-z0-9_-]+$/],
  ['DELETE', /^cookie\/[A-Za-z0-9_-]+$/],
];

/** Default runtime is macOS-only. workerRequest accepts {port, method, path, body, signal}
 * and returns {status, body} with a parsed JSON body. It must target 127.0.0.1,
 * honor cancellation/timeouts, bound response sizes and never follow redirects. */
export function createIosSimulatorRuntime({ appiumPath, workerRequest, appiumHome, workDir,
  idbPath, ffmpegPath, audioLoopback = false, commandTimeoutMs = 180000, startupTimeoutMs = 120000 } = {}) {
  if (typeof appiumPath !== 'string' || !path.posix.isAbsolute(appiumPath) || /[\x00-\x1f\x7f]/.test(appiumPath)) {
    throw new Error('A trusted absolute macOS Appium executable path is required');
  }
  if (typeof appiumHome !== 'string' || !path.posix.isAbsolute(appiumHome) ||
      typeof workDir !== 'string' || !path.posix.isAbsolute(workDir) ||
      /[\x00-\x1f\x7f]/.test(appiumHome + workDir)) {
    throw new Error('Dedicated absolute appiumHome and workDir paths are required');
  }
  if (typeof workerRequest !== 'function') throw new Error('workerRequest is required');
  if (![commandTimeoutMs, startupTimeoutMs].every(ms => Number.isSafeInteger(ms) && ms > 0)) throw new Error('Positive finite runtime timeouts are required');
  const env = { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: process.env.HOME,
    ...(process.env.DEVELOPER_DIR ? { DEVELOPER_DIR: process.env.DEVELOPER_DIR } : {}), APPIUM_HOME: appiumHome };
  const execute = (file, args, options = {}) => new Promise((resolve, reject) => {
    execFile(file, args, { shell: false, timeout: commandTimeoutMs, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024, env, ...options }, (error, stdout, stderr) => {
      if (error) {
        const failure = new Error(`${path.posix.basename(file)} failed: ${cleanReason(stderr || error)}`, { cause: error });
        failure.uncertain = Boolean(error.killed || error.signal || ['ETIMEDOUT', 'ABORT_ERR', 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'].includes(error.code));
        if (error.code === 'ENOSPC' || /\b(?:no space left on device|not enough disk space|insufficient disk space)\b/i.test(stderr + stdout)) {
          failure.code = 'ios_disk_space';
        }
        reject(failure);
        return;
      }
      resolve(stdout);
    });
  });
  const profileScript = fileURLToPath(new URL('../../scripts/ios-lightweight.py', import.meta.url));
  const lightweight = (action, udid) => execute('/usr/bin/python3', ['-I', profileScript, action, udid]);
  let versions = {};
  let simulatorSdk;
  let cacheDir, prebuiltWda;
  let installedRuntimes;
  let storage;
  const runtimeCatalogue = createIosRuntimeCatalogue(execute, () => ({ ...versions, sdk: simulatorSdk, architecture: process.arch }),
    runtimes => { installedRuntimes = runtimes; });
  const refreshStorage = async () => { storage = await readIosStorage(workDir); return storage; };
  let audioCheck, audioCheckedAt = 0;
  async function checkAudioRoute() {
    if (!audioLoopback || Date.now() - audioCheckedAt < 5000) return;
    audioCheck ??= (async () => {
      const report = JSON.parse(await execute('/usr/sbin/system_profiler', ['SPAudioDataType', '-json'], { timeout: 10000 }));
      const devices = report.SPAudioDataType?.flatMap(group => group._items ?? []) ?? [];
      const loopbacks = devices.filter(device => device._name === 'BlackHole 2ch');
      const defaults = devices.filter(device => device.coreaudio_default_audio_output_device === 'spaudio_yes' ||
        device.coreaudio_default_audio_system_device === 'spaudio_yes');
      if (loopbacks.length !== 1 || !defaults.length || defaults.includes(loopbacks[0]))
        throw new Error('The simulator needs a dedicated non-default audio output');
      audioCheckedAt = Date.now();
    })().finally(() => { audioCheck = null; });
    await audioCheck;
  }
  const list = async () => {
    const result = JSON.parse(await execute('/usr/bin/xcrun', ['simctl', 'list', 'devices', '--json']));
    if (!object(result.devices) || !Object.values(result.devices).every(Array.isArray)) throw new Error('Invalid simctl inventory');
    return Object.entries(result.devices).flatMap(([runtime, devices]) => {
      const version = /\.iOS-([0-9]+(?:-[0-9]+)*)$/.exec(runtime)?.[1];
      return version ? devices.map(device => ({ ...device, osVersion: version.replaceAll('-', '.') })) : [];
    });
  };
  const assertPortFree = port => new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', () => reject(new Error(`Appium port ${port} is unavailable; no process was killed`)));
    server.listen({ host: '127.0.0.1', port, exclusive: true }, () => server.close(error => error ? reject(error) : resolve()));
  });
  const groupExists = async pid => {
    try { process.kill(-pid, 0); return true; }
    catch (error) {
      if (error.code === 'ESRCH') return false;
      if (error.code !== 'EPERM') throw error;
      // A denied signal probe cannot prove that a group has exited. Verify against
      // the macOS process table; never send a signal on the strength of this list.
      const groups = (await execute('/bin/ps', ['-axo', 'pgid='])).trim().split(/\s+/);
      if (groups.some(group => !/^\d+$/.test(group)) || groups.includes(String(pid))) throw error;
      return false;
    }
  };
  return {
    get prebuiltWda() { return prebuiltWda; },
    get versions() { return versions; },
    get installedRuntimes() { return installedRuntimes; },
    get storage() { return storage; },
    refreshStorage,
    async refreshInstalledRuntimes() {
      try {
        const { runtimes } = JSON.parse(await execute('/usr/bin/xcrun', ['simctl', 'list', 'runtimes', '--json']));
        installedRuntimes = installedIosRuntimes(runtimes);
      } catch {
        installedRuntimes = undefined;
      }
    },
    async checkStorage(reserveGiB, runtimeInstallGiB) {
      assertIosDiskSpace(await refreshStorage(), reserveGiB, runtimeInstallGiB);
    },
    runtimeCatalogue,
    async validate() {
      if (process.platform !== 'darwin') throw new Error('iOS simulators require macOS');
      await access(appiumPath, constants.X_OK);
      if (idbPath && ffmpegPath) {
        await access(idbPath, constants.X_OK);
        await access(ffmpegPath, constants.X_OK);
        await checkAudioRoute();
      }
      await access('/usr/sbin/lsof', constants.X_OK);
      await access(appiumHome, constants.R_OK | constants.W_OK);
      await mkdir(workDir, { recursive: true, mode: 0o700 });
      await execute('/usr/bin/xcrun', ['--find', 'simctl']);
      const appium = (await execute(appiumPath, ['--version'], { cwd: workDir })).trim();
      const drivers = JSON.parse(await execute(appiumPath, ['driver', 'list', '--installed', '--json'], { cwd: workDir }));
      if (!object(drivers.xcuitest)) throw new Error('Appium XCUITest driver must be installed in appiumHome');
      const [xcodeOutput, macOS, sdk] = await Promise.all([
        execute('/usr/bin/xcrun', ['xcodebuild', '-version']),
        execute('/usr/bin/sw_vers', ['-productVersion']),
        execute('/usr/bin/xcrun', ['--sdk', 'iphonesimulator', '--show-sdk-version']).catch(() => ''),
      ]);
      const xcode = /^Xcode (\S+)/m.exec(xcodeOutput)?.[1];
      versions = { macOS: macOS.trim(), xcode, node: process.versions.node, appium, xcuitest: drivers.xcuitest.version };
      cacheDir = iosCacheDirectory(appiumHome, xcodeOutput, drivers.xcuitest.version);
      prebuiltWda = undefined;
      if (cacheDir) {
        const bundle = path.join(cacheDir, WDA_RUNNER);
        try { await access(path.join(bundle, 'Info.plist'), constants.R_OK); prebuiltWda = bundle; }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      simulatorSdk = sdk.trim() || (Number(xcode?.split('.')[0]) >= 26 ? xcode : undefined);
    },
    list,
    async downloadRuntime(resource, signal) {
      if (resource.id.match(IOS_RUNTIME_RESOURCE)?.[1] !== resource.version) throw new Error('Invalid iOS runtime');
      await execute('/usr/bin/xcrun', ['xcodebuild', '-downloadPlatform', 'iOS', '-buildVersion', resource.version],
        { timeout: 50 * 60_000, signal });
    },
    async createSimulator(name, resource) {
      let template;
      if (cacheDir) {
        let manifest;
        try { manifest = JSON.parse(await readFile(path.join(cacheDir, resource.runtimeId + '.json'), 'utf8')); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        if (manifest) {
          const build = installedRuntimes?.find(r => r.id === resource.runtimeId && r.available)?.build;
          template = cleanTemplate(manifest, resource, await list(), build);
        }
      }
      const command = template ? ['clone', template, name] : ['create', name, resource.deviceType, resource.runtimeId];
      const id = (await execute('/usr/bin/xcrun', ['simctl', ...command])).trim();
      if (!UUID.test(id)) throw new Error('CoreSimulator did not return a simulator UUID');
      return id.toUpperCase();
    },
    lightweight,
    async deleteSimulator(marker) {
      const devices = await list();
      const owned = devices.filter(device => device.name === marker.simulatorName);
      if (owned.length > 1 || owned.some(device => !UUID.test(device.udid) ||
          (marker.simulatorUdid && device.udid.toUpperCase() !== marker.simulatorUdid)) ||
          (marker.simulatorUdid && devices.some(device => device.udid?.toUpperCase() === marker.simulatorUdid && device.name !== marker.simulatorName)))
        throw new Error('Cannot verify simulator ownership');
      if (owned.length) {
        const [device] = owned;
        if (device.state !== 'Shutdown') await execute('/usr/bin/xcrun', ['simctl', 'shutdown', device.udid]);
        await execute('/usr/bin/xcrun', ['simctl', 'delete', device.udid]);
        if ((await list()).some(item => item.udid === device.udid || item.name === marker.simulatorName))
          throw new Error('Session simulator still exists after deletion');
      }
      if (marker.lightweight && marker.simulatorUdid) await lightweight('cleanup', marker.simulatorUdid);
    },
    assertPortFree,
    async shutdown(slot) {
      const device = (await list()).find(d => d.udid?.toUpperCase() === slot.udid);
      if (!device) throw new Error('Allowlisted simulator disappeared');
      if (device.state !== 'Shutdown') await execute('/usr/bin/xcrun', ['simctl', 'shutdown', slot.udid]);
      const after = (await list()).find(d => d.udid?.toUpperCase() === slot.udid);
      if (after?.state !== 'Shutdown') throw new Error('Simulator shutdown could not be verified');
    },
    async erase(slot) { await execute('/usr/bin/xcrun', ['simctl', 'erase', slot.udid]); },
    ...(idbPath && ffmpegPath && {
      audioLoopback, checkAudioRoute,
      openCompanion(slot, signal) { return openIosCompanion(slot.udid, idbPath, env, signal); },
      openPointer(slot, socket, signal) { return openIosPointer(slot.udid, socket, idbPath, env, signal); },
      startMedia(slot, signal, getSocket, onAccessUnit) { return startIosMedia(slot, { idbPath, ffmpegPath, audioLoopback, env, getSocket, onAccessUnit }, signal); },
    }),
    async installApp(slot, zip, dest, signal) {
      const validator = fileURLToPath(new URL('../../scripts/ios-simulator-app.py', import.meta.url));
      const app = JSON.parse(await execute('/usr/bin/python3', ['-I', validator, zip, dest], { signal, timeout: 90000 }));
      await execute('/usr/bin/xcrun', ['simctl', 'install', slot.udid, path.join(dest, app.bundle)], { signal });
      const container = (await execute('/usr/bin/xcrun', ['simctl', 'get_app_container', slot.udid, app.bundleId, 'app'], { signal })).trim();
      const containerId = path.basename(path.dirname(container)).toUpperCase();
      return { ...app, containerId: UUID.test(containerId) ? containerId : undefined, bundle: path.basename(container) };
    },
    async crashes(entry, incident, signal, archive) {
      return simulatorCrashes(entry, incident, signal, archive, execute);
    },
    async launchApp(slot, id, signal) {
      await execute('/usr/bin/xcrun', ['simctl', 'launch', slot.udid, id], { signal });
    },
    async deviceLogs(slot, signal, appNames = []) {
      const output = await execute('/usr/bin/xcrun', ['simctl', 'spawn', slot.udid, 'log', 'show',
        '--style', 'compact', '--last', '1m', '--predicate', 'process IN {' + ['SpringBoard', 'runningboardd', 'backboardd', ...appNames].map(name => JSON.stringify(name)).join(',') + '}'],
        { signal, timeout: 10000, maxBuffer: 1024 * 1024 });
      return { text: output.slice(-65536) };
    },
    async screenshot(slot, signal, getSocket) {
      const dir = await mkdtemp(path.posix.join(workDir, 'frame-'));
      const file = path.posix.join(dir, 'screen.png');
      try {
        const duo = slot.deviceType === IOS_IPHONE_DUO_TYPE;
        if (duo && idbPath) {
          // idb follows the active display, including changes in the Duo's posture.
          await execute(idbPath, ['--companion', await getSocket(), 'screenshot', file],
            { signal, timeout: 10000, env: { ...env, PATH: `${path.dirname(idbPath)}:${env.PATH}` } });
        } else {
          const display = duo ? ['--display=1'] : [];
          await execute('/usr/bin/xcrun', ['simctl', 'io', slot.udid, 'screenshot', '--type=png', ...display, file], { signal, timeout: 10000 });
        }
        if ((await stat(file)).size > 8 * 1024 * 1024) throw new Error('Simulator screenshot too large');
        return { mime: 'image/png', data: (await readFile(file, { signal })).toString('base64') };
      } finally { await rm(dir, { recursive: true, force: true }); }
    },
    async boot(slot) { await execute('/usr/bin/xcrun', ['simctl', 'boot', slot.udid]); },
    async bootstatus(slot) {
      await execute('/usr/bin/xcrun', ['simctl', 'bootstatus', slot.udid, '-b']);
      if (!(await list()).some(d => d.udid?.toUpperCase() === slot.udid && d.state === 'Booted')) throw new Error('Simulator did not boot');
    },
    // Never infer ownership from a port or kill a persisted PID that may have been reused.
    async recoverProcess(slot, marker) {
      if (marker?.appiumMayExist) throw new Error('Unverified Appium process after restart; operator recovery required');
      if (marker?.simulatorMayBeActive) throw new Error('Unverified simulator mutation after restart; operator recovery required');
      await assertPortFree(slot.port);
    },
    async startAppium(slot) {
      await assertPortFree(slot.port);
      const dir = await mkdtemp(path.posix.join(workDir, 'appium-'));
      try {
        await writeFile(path.posix.join(dir, 'appium.json'), '{}', { mode: 0o600 });
        const args = ['--address', '127.0.0.1', '--port', String(slot.port), '--base-path', '/',
          '--use-drivers', 'xcuitest', '--tmp', dir, '--config', path.posix.join(dir, 'appium.json')];
        // APPIUM_HOME holds the operator-installed driver, not session data. cwd is empty,
        // preventing Appium's automatic config discovery from loading an inherited config.
        const child = spawn(appiumPath, args, { detached: true, shell: false, cwd: dir, stdio: 'ignore',
          env: { ...env, TMPDIR: dir } });
        const handle = { child, dir, pid: child.pid, error: null,
          removeWorkDir: () => rm(dir, { recursive: true, force: true }) };
        child.on('error', error => { handle.error = error; });
        await new Promise((resolve, reject) => {
          child.once('spawn', resolve);
          child.once('error', reject);
        });
        return handle;
      } catch (error) {
        // Configuration and spawn failures cannot leave a running worker behind.
        await rm(dir, { recursive: true, force: true });
        error.appiumNotStarted = true;
        throw error;
      }
    },
    async waitAppium(handle, slot, signal) {
      const deadline = Date.now() + startupTimeoutMs;
      while (Date.now() < deadline) {
        signal?.throwIfAborted();
        if (handle.error) throw handle.error;
        if (!handle.pid || handle.child.exitCode !== null || handle.child.signalCode !== null) throw new Error('Appium exited during startup');
        try {
          const owners = await execute('/usr/sbin/lsof', ['-nP', '-a', `-iTCP:${slot.port}`, '-sTCP:LISTEN', '-Fp'], { timeout: 2000 });
          // macOS lsof also emits file-descriptor records with -Fp.
          const processes = owners.split('\n').filter(record => record.startsWith('p'));
          if (processes.length !== 1 || processes[0] !== `p${handle.pid}`) throw new Error('Appium listener is not owned by the spawned process');
          const response = await workerRequest({ port: slot.port, method: 'GET', path: '/status',
            signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(2000)]) });
          if (response.status === 200 && response.body?.value?.ready === true) return;
        } catch (error) { signal?.throwIfAborted(); }
        await delay(350, undefined, { signal });
      }
      throw Object.assign(new Error('Appium readiness timed out'), { code: 'ios_appium_timeout' });
    },
    async stopAppium(handle, { keepWorkDir = false } = {}) {
      if (!handle.pid) {
        if (!handle.error) throw new Error('Appium process ownership is unknown');
      } else {
        // An unreaped direct child pins the process-group identity. If its leader has
        // exited but descendants remain, quarantine instead of risking a reused PGID.
        if (await groupExists(handle.pid) && (handle.child.exitCode !== null || handle.child.signalCode !== null)) {
          throw new Error('Appium group leader exited with surviving processes; operator recovery required');
        }
        if (await groupExists(handle.pid)) {
          try { process.kill(-handle.pid, 'SIGTERM'); }
          catch (error) { if (error.code !== 'ESRCH') throw error; }
          const deadline = Date.now() + 5000;
          while (await groupExists(handle.pid) && Date.now() < deadline) await delay(50);
          if (await groupExists(handle.pid)) {
            if (handle.child.exitCode !== null || handle.child.signalCode !== null) throw new Error('Cannot verify Appium process-group ownership');
            try { process.kill(-handle.pid, 'SIGKILL'); }
            catch (error) { if (error.code !== 'ESRCH') throw error; }
            const killDeadline = Date.now() + 5000;
            while (await groupExists(handle.pid) && Date.now() < killDeadline) await delay(50);
          }
          if (await groupExists(handle.pid)) throw new Error('Appium process group is still running');
        }
      }
      if (!keepWorkDir) await handle.removeWorkDir();
    },
    request: workerRequest,
  };
}

export class IosSimulatorProvider extends DeviceProvider {
  /** allowlist: UUID strings; ports: optional parallel array, otherwise basePort + index.
   * wdaBasePort/mjpegBasePort each reserve a parallel contiguous port range.
   * webdriver(entry, params, context) is the trusted validating gateway. Its context
   * supplies request({method,path,body,signal}) and prepareCapabilities(w3cCapabilities).
   * It also supplies a lease-scoped signal/resourceId for gateway bindings and a
   * requestSignal for invocation cancellation. The gateway
   * must validate command bodies, navigation and scripts; raw HTTP forwarding is not a gateway.
   * Runtime and store injection are trusted operator/test dependencies, never client input.
   * One agent process must exclusively own this allowlist, port range and state directory. */
  constructor({ managed = false, allowlist, basePort = 4723, ports, wdaBasePort = 8100, mjpegBasePort = 9100,
    store, stateDir, runtime, webdriver, ...runtimeOptions } = {}) {
    super({ kind: 'ios-simulator', platform: 'ios' });
    this.managed = managed;
    const ids = this.managed ? [null] : allowlist instanceof Set ? [...allowlist] : allowlist;
    if (!Array.isArray(ids) || !ids.length || !this.managed && ids.some(id => typeof id !== 'string' || !UUID.test(id))) throw new Error('An explicit strict UUID simulator allowlist is required');
    const normalized = ids.map(id => id?.toUpperCase() ?? null);
    if (new Set(normalized).size !== normalized.length) throw new Error('Duplicate simulator UDID');
    if (ports !== undefined && (!Array.isArray(ports) || ports.length !== ids.length)) throw new Error('One dedicated port per simulator is required');
    if (!portNumber(basePort)) throw new Error('Invalid Appium base port');
    if (!portNumber(wdaBasePort) || !portNumber(mjpegBasePort)) throw new Error('Invalid XCUITest base ports');
    this.slots = normalized.map((udid, i) => ({ udid, port: ports?.[i] ?? basePort + i,
      wdaPort: wdaBasePort + i, mjpegPort: mjpegBasePort + i, state: 'unverified', generation: 0 }));
    const allPorts = this.slots.flatMap(s => [s.port, s.wdaPort, s.mjpegPort]);
    if (allPorts.some(p => !portNumber(p)) || new Set(allPorts).size !== allPorts.length) throw new Error('Invalid or duplicate Appium/XCUITest ports');
    if (!store && (typeof stateDir !== 'string' || !path.isAbsolute(stateDir))) throw new Error('A durable store or absolute stateDir is required');
    if (typeof webdriver !== 'function') throw new Error('A validating WebDriver handler is required');
    this.store = store ?? new QuarantineStore(stateDir, 'ios-simulator-state.json');
    this.runtime = runtime ?? createIosSimulatorRuntime(runtimeOptions);
    for (const name of ['validate', 'list', 'assertPortFree', 'shutdown', 'erase', 'boot', 'bootstatus', 'recoverProcess', 'startAppium', 'waitAppium', 'stopAppium', 'request']) {
      if (typeof this.runtime[name] !== 'function') throw new Error(`Missing simulator runtime method: ${name}`);
    }
    if (this.managed) for (const name of ['runtimeCatalogue', 'downloadRuntime', 'createSimulator', 'deleteSimulator']) {
      if (typeof this.runtime[name] !== 'function') throw new Error(`Missing managed simulator runtime method: ${name}`);
    }
    this.runtimeOptions = [];
    this.catalogueRefreshAt = 0;
    this.webdriver = webdriver;
    this.initialized = false;
    this.recovering = null;
  }

  get capabilities() { return [...(this.runtime.installApp ? ['install'] : []), ...(this.runtime.startMedia ? ['video'] : []),
    ...(this.runtime.audioLoopback && this.runtime.startMedia ? ['audio'] : []), 'webdriver', 'touch', 'keys', 'rotate', 'ui', ...(this.runtime.crashes ? ['crash-reports'] : []), ...(this.runtime.screenshot ? ['screenshot'] : []), ...(this.runtime.deviceLogs ? ['logs'] : [])]; }
  capabilityMap() { return new Map([['install', ['ios-app-list','ios-app-begin','ios-app-chunk','ios-app-install','ios-app-abort','ios-app-launch']],
    ['ui', ['ios-inspect']], ['crash-reports', ['ios-crashes']],
    ['video', ['ios-media-open','ios-media-read','ios-media-close']], ['audio', ['ios-media-open']], ['webdriver', ['webdriver']], ['touch', ['ios-control']], ['keys', ['ios-control']], ['rotate', ['ios-control']], ['screenshot', ['screenshot']], ['logs', ['ios-logs']]]); }
  async readSimulator(entry, signal, read) {
    if (!this.describe(entry).ready) throw new Error('Simulator session is not running');
    const active = signal ? AbortSignal.any([entry.controller.signal, signal]) : entry.controller.signal;
    active.throwIfAborted();
    const pending = read(entry.slot, active);
    entry.operations.add(pending);
    try { const result = await pending; active.throwIfAborted(); return result; }
    finally { entry.operations.delete(pending); }
  }
  get ops() {
    const companion = entry => leaseService(entry, 'localCompanion', () => this.runtime.openCompanion(entry.slot, entry.controller.signal));
    const socket = async entry => (await companion(entry)).socket;
    const pointer = entry => leaseService(entry, 'localPointer', async () => this.runtime.openPointer(entry.slot, await socket(entry), entry.controller.signal));
    return {
      ...Object.fromEntries((this.runtime.installApp ? ['ios-app-list','ios-app-begin','ios-app-chunk','ios-app-install','ios-app-abort','ios-app-launch'] : [])
        .map(action => [action, (entry, params, ctx) => this.readSimulator(entry, ctx.signal,
          (_slot, signal) => iosAppCommand(entry, action, params, signal, this.runtime))])),
      ...Object.fromEntries((this.runtime.startMedia ? ['ios-media-open','ios-media-read','ios-media-close'] : [])
        .map(action => [action, (entry, params, ctx) => this.readSimulator(entry, ctx.signal,
          () => iosMediaCommand(entry, action, params, this.runtime, () => socket(entry)))])),
      'ios-inspect': (entry, _params, ctx) => this.readSimulator(entry, ctx.signal, async (_slot, signal) => {
        await ensureManualDriver(entry, command => this.request(entry, { ...command, signal }));
        signal.throwIfAborted();
        if (entry.driverClient !== 'device' || !entry.backendSession || entry.driverEnded || entry.driverFailed)
          throw new Error('Manual device control required');
        const result = await this.request(entry, { method: 'GET', path: '/session/' + entry.backendSession + '/source', signal });
        const xml = result.body?.value;
        if (result.status !== 200 || typeof xml !== 'string' || Buffer.byteLength(xml) > 1024 * 1024 || /<!DOCTYPE|<!ENTITY/i.test(xml))
          throw new Error('Invalid accessibility snapshot');
        return { xml };
      }),
      ...(this.runtime.crashes && { 'ios-crashes': (entry, params, ctx) => this.readSimulator(entry, ctx.signal,
        (_slot, signal) => this.runtime.crashes(entry, params.incident, signal)) }),
      'ios-control': (entry, params, context = {}) => this.readSimulator(entry, context.signal, (_slot, signal) =>
        controlIosDevice(entry, params, signal, command => this.request(entry, { ...command, signal }),
          this.runtime.openPointer && entry.slot.deviceType !== IOS_IPHONE_DUO_TYPE ? () => pointer(entry) : undefined,
          Boolean(this.managed && this.runtime.prebuiltWda && Number.parseInt(entry.slot.osVersion, 10) >= 17))),
      ...(this.runtime.screenshot && { screenshot: (entry, _params, context = {}) => this.readSimulator(entry, context.signal, (slot, signal) => this.runtime.screenshot(slot, signal, () => socket(entry))) }),
      ...(this.runtime.deviceLogs && { 'ios-logs': (entry, _params, context = {}) => this.readSimulator(entry, context.signal, (slot, signal) => this.runtime.deviceLogs(slot, signal, [...(entry.installedApps?.values() ?? [])].map(app => app.executable))) }),
      webdriver: async (entry, params, context = {}) => {
      if (!this.describe(entry).ready) throw new Error('Simulator session is not running');
      const signal = context.signal ? AbortSignal.any([context.signal, entry.controller.signal]) : entry.controller.signal;
      const pending = Promise.resolve().then(async () => {
        signal.throwIfAborted();
        if (!this.describe(entry).ready) throw new Error('Simulator session is not running');
        const result = await this.webdriver(entry, params, { ...context,
          signal: entry.controller.signal, requestSignal: signal, resourceId: entry.resourceId,
          prepareCapabilities: caps => this.prepareCapabilities(entry, caps),
          request: (command = {}) => this.request(entry, { ...command,
            signal: command.signal ? AbortSignal.any([command.signal, signal]) : signal }),
        });
        if (!this.describe(entry).ready) throw new Error('Simulator session is not running');
        signal.throwIfAborted();
        return result;
      });
      entry.operations.add(pending);
      try { return await pending; } finally { entry.operations.delete(pending); }
    } };
  }
  key(slot) { return `${this.kind}:${this.managed ? 'managed' : slot.udid}`; }
  describe(entry) {
    const osVersion = entry.slot.osVersion ?? entry.runtimeResource?.version;
    return { deviceSerial: entry.runtimeResource?.id ?? entry.slot.udid, platform: this.platform,
      ...(osVersion && { osVersion }), capabilities: this.capabilities,
      ready: this.store.ready && !entry.startupPending && !entry.cleanupPending && !entry.controller.signal.aborted &&
        !entry.handle?.error && !(entry.handle?.child && (entry.handle.child.exitCode !== null || entry.handle.child.signalCode !== null)) &&
        [...this.sessions.values()].includes(entry), preparing: entry.startupPending === true && !entry.cleanupPending };
  }

  prepareCapabilities(entry, capabilities = {}) {
    if (!entry?.slot || !this.slots.includes(entry.slot)) throw new Error('Unknown simulator slot');
    if (!object(capabilities) || Object.keys(capabilities).some(key => !['alwaysMatch', 'firstMatch'].includes(key))) throw new Error('W3C capabilities required');
    const always = capabilities.alwaysMatch ?? {};
    const first = capabilities.firstMatch ?? [{}];
    if (!object(always) || !Array.isArray(first) || !first.length || first.length > 16 || first.some(c => !object(c))) throw new Error('Invalid W3C capabilities');
    const safari = entry.driverClient !== 'device' && first.every(caps => (always.browserName ?? caps.browserName) === 'Safari');
    const pinned = { platformName: 'iOS', 'appium:automationName': 'XCUITest',
      ...(safari ? { browserName: 'Safari', 'appium:safariInitialUrl': 'about:blank' } : { 'appium:newCommandTimeout': 0 }),
      ...(entry.driverClient === 'device' ? { 'appium:waitForIdleTimeout': 0 } : {}),
      'appium:udid': entry.slot.udid, 'appium:wdaBindingIP': '127.0.0.1',
      'appium:wdaLocalPort': entry.slot.wdaPort, 'appium:mjpegServerPort': entry.slot.mjpegPort };
    if (this.managed) {
      // Start the listener timeout after compilation and stop this lease's WDA on quit.
      if (this.runtime.prebuiltWda && Number.parseInt(entry.slot.osVersion, 10) >= 17) {
        pinned['appium:usePreinstalledWDA'] = true;
        pinned['appium:prebuiltWDAPath'] = this.runtime.prebuiltWda;
      } else {
        pinned['appium:prebuildWDA'] = true;
      }
      pinned['appium:useNewWDA'] = true;
      if (safari) pinned['appium:webviewConnectTimeout'] = 30_000;
    }
    if (entry.handle?.dir) pinned['appium:derivedDataPath'] = path.posix.join(entry.handle.dir, 'DerivedData');
    const validate = caps => {
      for (const [key, value] of Object.entries(caps)) {
        if (!Object.hasOwn(pinned, key) || value !== pinned[key]) throw new Error(`Unsupported or mismatched managed capability: ${key}`);
      }
    };
    validate(always);
    for (const alternative of first) {
      validate(alternative);
      if (Object.keys(alternative).some(key => Object.hasOwn(always, key))) throw new Error('Duplicate W3C capability');
    }
    return { alwaysMatch: pinned, firstMatch: [{}] };
  }

  async request(entry, { method, path: route, body, signal } = {}) {
    if (!this.describe(entry).ready) throw new Error('Simulator session is not running');
    const combined = signal ? AbortSignal.any([signal, entry.controller.signal]) : entry.controller.signal;
    combined.throwIfAborted();
    if (entry.requestPending) throw new Error('A WebDriver request is already in progress');
    let payload = body;
    if (method === 'POST' && route === '/session') {
      if (entry.backendSession || entry.sessionAttempted) throw new Error('Only one WebDriver session is permitted per lease');
      if (!object(body) || Object.keys(body).some(key => key !== 'capabilities')) throw new Error('W3C session body required');
      payload = { capabilities: this.prepareCapabilities(entry, body.capabilities) };
    } else {
      const prefix = `/session/${entry.backendSession}`;
      if (!entry.backendSession || typeof route !== 'string' || (route !== prefix && !route.startsWith(`${prefix}/`))) throw new Error('WebDriver session path is not assigned to this lease');
      const suffix = route.slice(prefix.length + 1);
      if (!(route === prefix && method === 'DELETE') && !ROUTES.some(([verb, regex]) => method === verb && regex.test(suffix))) throw new Error('Unsupported WebDriver route');
    }
    if (method === 'POST' && route === '/session') entry.sessionAttempted = true;
    const pending = Promise.resolve().then(async () => {
      combined.throwIfAborted();
      if (!this.describe(entry).ready) throw new Error('Simulator session is not running');
      const response = await this.runtime.request({ port: entry.slot.port, method, path: route, body: payload,
        signal: combined });
      combined.throwIfAborted();
      if (method === 'POST' && route === '/session' && response.status >= 200 && response.status < 300) {
        const id = response.body?.value?.sessionId;
        if (typeof id !== 'string' || !/^[A-Za-z0-9-]{1,128}$/.test(id)) throw new Error('Invalid Appium session ID');
        entry.backendSession = id;
      }
      return response;
    });
    entry.requestPending = pending;
    try { return await pending; } finally { entry.requestPending = null; }
  }

  async inventory() {
    if (this.managed) {
      // Reconcile still verifies the running UDID on every tick. Avoid a
      // second simctl scan for all devices and runtimes while the sole slot
      // is busy. An idle slot and every new lease always read a fresh catalogue.
      if (this.sessions.size && this.runtimeOptions.length && performance.now() < this.catalogueRefreshAt) {
        await this.runtime.refreshStorage?.();
      } else {
        [this.runtimeOptions] = await Promise.all([this.runtime.runtimeCatalogue(), this.runtime.refreshStorage?.()]);
        this.catalogueRefreshAt = performance.now() + 30_000;
      }
      const [slot] = this.slots;
      return this.runtimeOptions.map(resource => ({ id: resource.id, kind: this.kind, platform: this.platform,
        model: resource.model, osVersion: resource.version,
        runtimeStatus: slot.downloading === resource.id && resource.status !== 'installed' ? 'downloading' : resource.status,
        ...(resource.runtimeInstallGiB != null && { runtimeInstallGiB: resource.runtimeInstallGiB }),
        state: this.store.ready ? slot.state : 'unverified', reason: this.store.reason(this.key(slot)), capabilities: this.capabilities }));
    }
    await Promise.all([this.runtime.refreshStorage?.(), this.runtime.refreshInstalledRuntimes?.()]);
    return this.slots.map(slot => ({ id: slot.udid, kind: this.kind, platform: this.platform,
      model: slot.model ?? null, ...(slot.osVersion ? { osVersion: slot.osVersion } : {}),
      state: !this.store.ready ? 'unverified' : slot.state,
      reason: this.store.ready ? this.store.reason(this.key(slot)) : null, capabilities: this.capabilities }));
  }

  async quarantine(slot, error) {
    slot.state = 'quarantined';
    await this.store.quarantine(this.key(slot), cleanReason(error));
  }

  async recover() {
    if (this.initialized) return [];
    if (this.recovering) return this.recovering;
    this.recovering = (async () => {
      if (!this.store.ready) await this.store.load();
      await this.runtime.validate();
      if (this.managed) {
        const [slot] = this.slots;
        const key = this.key(slot);
        try {
          await this.runtime.assertPortFree(slot.port);
          if (this.store.isDirty(key)) {
            const marker = this.store.canaryOf(key);
            if (!/^RDF Session [a-f0-9-]{36}$/.test(marker?.simulatorName ?? '') ||
                marker.simulatorUdid != null && !UUID.test(marker.simulatorUdid)) throw new Error('Unverified managed simulator');
            await this.runtime.deleteSimulator(marker);
          }
          await this.runtime.assertPortFree(slot.wdaPort);
          await this.runtime.assertPortFree(slot.mjpegPort);
          await this.store.markClean(key);
          slot.state = 'free';
        } catch (error) { await this.quarantine(slot, error); }
        this.initialized = true;
        return [];
      }
      const devices = await this.runtime.list();
      // Only simctl inventory is consulted, never physical-device discovery tools.
      if (!Array.isArray(devices) || this.slots.some(slot => !devices.some(d => d.udid?.toUpperCase() === slot.udid && d.isAvailable === true))) throw new Error('Every allowlisted UUID must be an available precreated simulator');
      for (const slot of this.slots) {
        const device = devices.find(d => d.udid?.toUpperCase() === slot.udid);
        slot.model = device.name;
        slot.osVersion = device.osVersion;
        slot.deviceType = device.deviceTypeIdentifier;
        slot.state = 'cleaning';
        try {
          if (this.store.isQuarantined(this.key(slot))) throw new Error(this.store.reason(this.key(slot)) || 'Simulator is quarantined; operator recovery required');
          const marker = this.store.canaryOf(this.key(slot));
          if (this.store.isDirty(this.key(slot)) && !marker?.appiumMayExist && !marker?.simulatorMayBeActive) throw new Error('Unverified dirty simulator; operator recovery required');
          await this.runtime.recoverProcess(slot, marker);
          await this.store.markDirty(this.key(slot), null, { canary: { simulatorMayBeActive: true } });
          await this.runtime.shutdown(slot);
          await this.runtime.assertPortFree(slot.wdaPort);
          await this.runtime.assertPortFree(slot.mjpegPort);
          await this.runtime.erase(slot);
          await this.store.markClean(this.key(slot));
          slot.state = 'free';
        } catch (error) { await this.quarantine(slot, error); }
      }
      this.initialized = true;
      return [];
    })();
    try { return await this.recovering; } finally { this.recovering = null; }
  }

  async start(sessionId, params = {}, { signal } = {}) {
    if (!this.initialized || !this.store.ready) throw new Error('Simulator recovery and a durable state store are required');
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('Invalid session ID');
    if (!object(params) || Object.keys(params).some(key => !['kind', 'deviceSerial', 'iosDiskReserveGiB', 'iosLightweight'].includes(key)) || (params.kind !== undefined && params.kind !== this.kind)) throw new Error('Client simulator capabilities and executable paths are not permitted');
    if (params.iosLightweight !== undefined && (!this.managed || typeof params.iosLightweight !== 'boolean'))
      throw new Error('Invalid lightweight simulator option');
    const lightweight = params.iosLightweight === true;
    const reserveGiB = params.iosDiskReserveGiB ?? DEFAULT_IOS_DISK_RESERVE_GIB;
    if (!Number.isSafeInteger(reserveGiB) || reserveGiB < 0 || reserveGiB > 1024) throw new Error('Invalid iOS disk reserve');
    if (params.deviceSerial !== undefined && (typeof params.deviceSerial !== 'string' ||
        !(this.managed ? IOS_RUNTIME_RESOURCE : UUID).test(params.deviceSerial)))
      throw new Error(this.managed ? 'Invalid iOS runtime resource ID' : 'A strict UUID simulator deviceSerial is required');
    const requested = this.managed ? params.deviceSerial : params.deviceSerial?.toUpperCase();
    signal?.throwIfAborted();
    const existing = this.sessions.get(sessionId);
    if (existing) {
      if (existing.lightweight !== lightweight) throw new Error('Simulator profile mismatch');
      if (requested !== undefined && requested !== (existing.runtimeResource?.id ?? existing.slot.udid)) throw new Error('Simulator session target mismatch');
      if (!this.describe(existing).ready) throw new Error('Invalid or duplicate session start: simulator session is not running');
      return this.describe(existing);
    }
    const runtimeResource = this.managed ? this.runtimeOptions.find(resource => !requested || resource.id === requested) : undefined;
    if (this.managed && !runtimeResource) throw new Error('Requested iOS runtime is unknown or unavailable');
    const slot = this.slots.find(s => !this.managed && requested !== undefined ? s.udid === requested : s.state === 'free' && this.store.isClean(this.key(s)));
    if (!slot || slot.state !== 'free' || !this.store.isClean(this.key(slot))) throw new Error(requested !== undefined ? 'Requested iOS simulator is unknown or unavailable' : 'No free iOS simulators');
    if (lightweight && (!this.runtime.lightweight || !(Number(runtimeResource.version.split('.')[0]) >= 26)))
      throw new Error('Unsupported lightweight simulator runtime');
    // Reserve synchronously, before the first await, against concurrent starts/stops.
    slot.state = 'busy';
    slot.generation++;
    const entry = { slot, lightweight, resourceId: randomUUID(), startupPending: true, cleanupPending: false,
      controller: new AbortController(), handle: null, operations: new Set(), runtimeResource };
    this.sessions.set(sessionId, entry);
    const combined = signal ? AbortSignal.any([signal, entry.controller.signal]) : entry.controller.signal;
    const starting = (async () => {
      let stage = 'ios_prepare_failed';
      try {
        if (runtimeResource) await this.prepareManagedSimulator(entry, sessionId, combined, reserveGiB);
        else {
          await this.runtime.checkStorage?.(reserveGiB);
          combined.throwIfAborted();
          entry.mutationAttempted = true;
          await this.store.markDirty(this.key(slot), sessionId, { canary: { simulatorMayBeActive: true } });
          entry.mutationRecorded = true;
          combined.throwIfAborted();
          await this.runtime.assertPortFree(slot.port);
          await this.runtime.shutdown(slot);
          await this.runtime.assertPortFree(slot.wdaPort);
          await this.runtime.assertPortFree(slot.mjpegPort);
          await this.runtime.erase(slot);
        }
        combined.throwIfAborted();
        stage = 'ios_boot_failed';
        await this.runtime.boot(slot);
        combined.throwIfAborted();
        // Persist launch intent BEFORE spawning, including the crash-before-PID window.
        await this.store.markDirty(this.key(slot), sessionId, { canary: { simulatorMayBeActive: true, ...entry.simulator, appiumMayExist: true } });
        combined.throwIfAborted();
        // Appium's loopback listener can initialize while CoreSimulator finishes booting.
        // Settle both operations before cleanup can destroy the device or its worker.
        const [boot, appium] = await Promise.allSettled([
          this.runtime.bootstatus(slot),
          (async () => {
            entry.launchAttempted = true;
            entry.handle = await this.runtime.startAppium(slot);
            await this.runtime.waitAppium(entry.handle, slot, combined);
          })(),
        ]);
        if (appium.status === 'rejected' && !entry.handle && appium.reason.appiumNotStarted) entry.launchAttempted = false;
        if (boot.status === 'rejected') throw boot.reason;
        combined.throwIfAborted();
        if (lightweight) await this.runtime.lightweight('verify', slot.udid);
        stage = 'ios_appium_start_failed';
        if (appium.status === 'rejected') throw appium.reason;
        combined.throwIfAborted();
        entry.startupPending = false;
        if (!this.describe(entry).ready) throw new Error('Appium exited during startup');
        return this.describe(entry);
      } catch (error) {
        const startCode = error.code === 'ios_disk_space' || error.code === 'ENOSPC' ? 'ios_disk_space'
          : error.code === 'ios_appium_timeout' ? error.code : stage;
        if (error.code === 'ios_disk_space' && !entry.mutationAttempted) {
          slot.state = 'free';
          this.sessions.delete(sessionId);
          throw error;
        }
        entry.startupPending = true;
        if (!entry.handle && error.appiumNotStarted === true) entry.launchAttempted = false;
        entry.mutationUncertain = error.uncertain === true && (!this.managed || entry.mutationRecorded);
        entry.cleanupPending = true;
        try { await this.cleanup(sessionId, entry); }
        catch (cleanupError) {
          throw Object.assign(new AggregateError([error, cleanupError], 'Simulator start and cleanup failed'), { code: startCode });
        }
        throw Object.assign(new Error(error.message, { cause: error }), { code: startCode });
      }
    })();
    entry.starting = starting;
    return starting;
  }

  async prepareManagedSimulator(entry, sessionId, signal, reserveGiB) {
    const { slot, runtimeResource } = entry;
    for (const port of [slot.port, slot.wdaPort, slot.mjpegPort]) await this.runtime.assertPortFree(port);
    this.runtimeOptions = await this.runtime.runtimeCatalogue();
    let resource = this.runtimeOptions.find(item => item.id === runtimeResource.id);
    if (resource?.status === 'downloadable') {
      await this.runtime.checkStorage?.(reserveGiB, resource.runtimeInstallGiB);
      signal.throwIfAborted();
      slot.downloading = resource.id;
      try { await this.runtime.downloadRuntime(resource, signal); }
      finally { slot.downloading = undefined; }
      this.runtimeOptions = await this.runtime.runtimeCatalogue();
      resource = this.runtimeOptions.find(item => item.id === runtimeResource.id);
    }
    if (resource?.status !== 'installed') throw new Error('Requested iOS runtime is not installed');
    await this.runtime.checkStorage?.(reserveGiB);
    signal.throwIfAborted();
    entry.simulator = { simulatorName: 'RDF Session ' + entry.resourceId };
    // The unique name makes crash recovery possible even if simctl created the
    // device before its UUID could be read and persisted.
    entry.mutationAttempted = true;
    await this.store.markDirty(this.key(slot), sessionId, { canary: entry.simulator });
    entry.mutationRecorded = true;
    signal.throwIfAborted();
    slot.udid = await this.runtime.createSimulator(entry.simulator.simulatorName, resource);
    entry.simulator = { ...entry.simulator, simulatorUdid: slot.udid, ...(entry.lightweight && { lightweight: true }) };
    slot.osVersion = resource.version;
    slot.deviceType = resource.deviceType;
    await this.store.markDirty(this.key(slot), sessionId, { canary: entry.simulator });
    signal.throwIfAborted();
    if (entry.lightweight) await this.runtime.lightweight('prepare', slot.udid);
  }

  async cleanup(sessionId, entry) {
    const slot = entry.slot;
    entry.cleanupPending = true;
    entry.controller.abort(new Error('Simulator session is being cleaned'));
    slot.state = 'cleaning';
    try {
      // All in-flight gateway requests settle before process teardown and device erasure.
      await Promise.allSettled([...entry.operations]);
      await entry.requestPending?.catch(() => {});
      if (!entry.mutationRecorded && !this.managed) throw new Error('Simulator mutation intent was not durably recorded');
      if (!this.store.ready) throw new Error('Simulator state store is unavailable');
      if (this.managed && entry.backendSession && !entry.driverEnded) {
        // Appium owns the detached xcodebuild process. Give it a chance to stop
        // the runner and flush Xcode's session files before deleting the work directory.
        await this.runtime.request({ port: slot.port, method: 'DELETE', path: `/session/${entry.backendSession}`,
          signal: AbortSignal.timeout(15000) }).catch(() => {});
      }
      if (entry.handle) {
        if (!entry.appiumStopped) {
          await this.runtime.stopAppium(entry.handle, { keepWorkDir: this.managed });
          entry.appiumStopped = true;
        }
      } else if (entry.launchAttempted) throw new Error('Appium launch outcome is unknown; operator recovery required');
      if (entry.mutationUncertain) throw new Error('Simulator mutation outcome is unknown; operator recovery required');
      await this.runtime.assertPortFree(slot.port);
      if (this.managed) {
        if (entry.mutationRecorded) await this.runtime.deleteSimulator(entry.simulator);
        slot.udid = null;
        slot.osVersion = undefined;
        slot.deviceType = undefined;
      } else await this.runtime.shutdown(slot);
      // WDA runs inside the simulator, outside the Appium process group. Its
      // listeners need not disappear until the assigned simulator is shut down.
      await this.runtime.assertPortFree(slot.wdaPort);
      await this.runtime.assertPortFree(slot.mjpegPort);
      if (!this.managed) await this.runtime.erase(slot);
      if (this.managed) await entry.handle?.removeWorkDir?.();
      await this.store.markClean(this.key(slot));
      slot.state = 'free';
      this.sessions.delete(sessionId);
    } catch (error) {
      await this.quarantine(slot, error);
      throw error;
    }
  }

  async stop(sessionId) {
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    if (entry.stopping) return entry.stopping;
    entry.cleanupPending = true;
    entry.stopping = Promise.resolve().then(async () => {
      if (entry.startupPending) {
        await entry.starting?.catch(() => {});
        if (!this.sessions.has(sessionId)) return;
      }
      await this.cleanup(sessionId, entry);
    }).finally(() => { entry.stopping = undefined; });
    entry.controller.abort(new Error('Simulator session stopped'));
    return entry.stopping;
  }

  async reconcile() {
    const candidates = [...this.sessions].filter(([, entry]) => !entry.startupPending && !entry.cleanupPending);
    const idle = this.managed ? [] : this.slots.filter(slot => slot.state === 'free').map(slot => ({ slot, generation: slot.generation }));
    if (!candidates.length && !idle.length) return [];
    const devices = await this.runtime.list();
    for (const { slot, generation } of idle) {
      if (slot.state !== 'free' || slot.generation !== generation) continue;
      if (!devices.some(d => d.udid?.toUpperCase() === slot.udid && d.isAvailable && d.state === 'Shutdown')) {
        await this.quarantine(slot, new Error('Idle simulator unavailable or unexpectedly booted'));
      }
    }
    return candidates.filter(([id, entry]) => {
      if (this.sessions.get(id) !== entry || entry.startupPending || entry.cleanupPending) return false;
      if (this.describe(entry).ready && devices.some(d => d.udid?.toUpperCase() === entry.slot.udid && d.isAvailable === true && d.state === 'Booted')) return false;
      entry.cleanupPending = true;
      entry.controller.abort(new Error('Simulator worker unavailable'));
      return true;
    }).map(([id]) => id);
  }
}
