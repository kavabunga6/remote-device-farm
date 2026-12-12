import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parseWebDriverCapabilities } from '../src/webdriver-capabilities.js';
import { resourceFixture } from './support/resource-fixture.js';
import { AgentHub } from '../src/agent.js';
import { uiMessage } from '../src/messages.js';

test('only explicit iOS Safari requests acquire simulator slots', () => {
  const parse = (caps: object) => parseWebDriverCapabilities({ capabilities: { alwaysMatch: caps } })[0];
  const safari = { browserName: 'safari', platformName: 'iOS' };
  assert.equal(parse(safari).selector.kind, 'ios-simulator');
  assert.equal(parse({ ...safari, 'rdf:options': { osVersion: '18.0', queueTimeoutMs: 600_000 } }).selector.osVersion, '18.0');
  for (const extra of [{ platformName: 'macOS' }, { browserVersion: '17' }, { 'appium:udid': 'another-device' },
    { 'rdf:options': { recordVideo: true } }, { 'rdf:options': { browserProfile: 'desktop' } }, { 'rdf:options': { osVersion: 'https://other.invalid' } }]) {
    assert.throws(() => parse({ ...safari, ...extra }));
  }
});

test('Safari allocation, agent lifecycle, exclusive manual control and verified release', async () => {
  const loadAgent = (name: string) => import(new URL('../../agent/src/' + name + '.mjs', import.meta.url).href);
  const { IosSimulatorProvider } = await loadAgent('providers/ios-simulator');
  const { iosWebDriver } = await loadAgent('ios-webdriver');
  const { createIosAgent } = await loadAgent('ios-agent');
  const { assertIosDiskSpace } = await loadAgent('ios-storage');
  const f = await resourceFixture();
  const dir = await mkdtemp(join(tmpdir(), 'rdf-ios-contract-'));
  let udid: string | null = null, name = '', state = 'Shutdown', field = '', output = '';
  const createdSimulators: string[] = [], deletedSimulators: string[] = [];
  const closedDrivers: string[] = [];
  let downloads = 0;
  let releaseDownload!: () => void;
  const downloadGate = new Promise<void>(resolve => { releaseDownload = resolve; });
  const iosVersion = '27.2', resourceId = 'ios-runtime:' + iosVersion;
  const versions = { macOS: '15.5', xcode: '16.4', node: '24.22.3', appium: '4.1.0', xcuitest: '13.9.1' };
  const hostId = f.context.config.bootstrapAgentId;
  const installed = { id: 'com.apple.CoreSimulator.SimRuntime.iOS-17-5', version: '17.5', build: '21F79', available: true };
  const unavailable = { id: 'com.apple.CoreSimulator.SimRuntime.iOS-17-5-Special', version: '17.5', build: '21F11', available: false };
  const storage = { runtimeFreeGiB: 25, runtimeTotalGiB: 256, sessionFreeGiB: 20 };
  const diskChecks: Array<[number, number]> = [];
  let lowAtStart = false;
  const inputs: string[] = [];
  let driverId = randomUUID();
  const mediaBox = (name: string, value: string) => {
    const bytes = Buffer.from('0000' + name + value); bytes.writeUInt32BE(bytes.length); return bytes;
  };
  const incident = randomUUID();
  const crashSummary = { incident, bundleId: 'org.example.QA', when: new Date().toISOString(), thread: 0, exception: 'EXC_CRASH' };
  const xml = '<XCUIElementTypeApplication><XCUIElementTypeButton name="done"/></XCUIElementTypeApplication>';
  let captures = 0;
  const accessUnit = Buffer.alloc(300_000, 0xad);
  const profileActions: string[] = [];
  const runtime = {
    async lightweight(action: string, device: string) {
      assert.equal(device, udid);
      profileActions.push(action);
    },
    startMedia(_slot: unknown, signal: AbortSignal, _socket: unknown, deliver: (packet: Buffer, key: boolean) => void) {
      captures++;
      const stream = new PassThrough({ objectMode: true });
      const closed = new Promise<void>(resolve => stream.once('close', resolve));
      const init = Buffer.concat([mediaBox('ftyp', 'isom'), mediaBox('moov', 'fixture')]);
      const timer = setInterval(() => {
        stream.write({ init, fragment: mediaBox('moof', 'fragment'), box: mediaBox('mdat', 'frame') });
        deliver(accessUnit, true);
      }, 40);
      const stop = () => { clearInterval(timer); stream.destroy(); };
      signal.addEventListener('abort', stop, {once:true});
      void closed.then(() => signal.removeEventListener('abort', stop));
      return { fragments: stream, closed, stop, nativeFrames: true };
    },
    async installApp(_slot: unknown, zip: string) {
      assert.equal((await readFile(zip)).toString(), 'app upload fixture');
      return { bundleId: 'org.example.QA', executable: 'QA' };
    },
    async crashes(entry: any, requested: string | undefined, _signal: AbortSignal, archive?: { zip: string }) {
      assert.ok(entry.installedApps.has(crashSummary.bundleId));
      if (!requested) return { reports: [crashSummary] };
      assert.equal(requested, incident);
      if (archive) assert.equal((await readFile(archive.zip)).toString(), 'dSYM fixture');
      return { ...crashSummary, frames: [], ...(archive && { matched: true, resolved: 0 }) };
    },
    async launchApp(_slot: unknown, id: string) { inputs.push(id); },
    versions: { ...versions, ignored: '/private/tools' },
    storage,
    get installedRuntimes() {
      return [{ ...installed, root: '/private/fixture' }, unavailable, { id: '/invalid', version: '17.5', available: true },
        ...(downloads ? [{ id: 'com.apple.CoreSimulator.SimRuntime.iOS-18-0', version: iosVersion, available: true }] : [])];
    },
    async checkStorage(reserve: number, install = 0) {
      diskChecks.push([reserve, install]);
      assertIosDiskSpace(lowAtStart ? { ...storage, sessionFreeGiB: 0 } : storage, reserve, install);
    },
    async runtimeCatalogue() {
      return [{ id: resourceId, version: iosVersion, model: 'iPhone', status: downloads ? 'installed' : 'downloadable', runtimeInstallGiB: downloads ? 0 : 16 },
        { id: 'ios-runtime:17.5', version: '17.5', model: 'iPhone', status: 'installed' }];
    },
    async downloadRuntime(resource: { id: string }) {
      assert.equal(resource.id, resourceId);
      await downloadGate;
      downloads++;
    },
    async createSimulator(simulatorName: string) {
      assert.equal(udid, null);
      name = simulatorName;
      udid = randomUUID().toUpperCase();
      createdSimulators.push(udid);
      return udid;
    },
    async deleteSimulator(marker: { simulatorName: string; simulatorUdid: string }) {
      assert.equal(marker.simulatorUdid, udid);
      assert.equal(marker.simulatorName, name);
      deletedSimulators.push(udid!);
      udid = null; state = 'Shutdown'; field = ''; output = '';
    },
    async validate() {}, async list() { return udid ? [{ udid, state, isAvailable: true, name, osVersion: iosVersion }] : []; },
    async assertPortFree() {}, async recoverProcess() {}, async shutdown() { state = 'Shutdown'; },
    async erase() { assert.fail('Managed simulators must be deleted, not recycled'); },
    async boot() { state = 'Booted'; }, async bootstatus() {}, async startAppium() { return { pid: 123, dir }; },
    async waitAppium() {}, async stopAppium() {},
    async deviceLogs() { return { text: 'Simulator log fixture' }; },
    async screenshot() { return { mime: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==' }; },
    async request({ method, path, body }: { method: string; path: string; body: any }) {
      let value: unknown = null;
      if (path === '/session') {
        driverId = randomUUID();
        const caps = body.capabilities.alwaysMatch;
        assert.equal(caps['appium:udid'], udid);
        assert.equal(caps['appium:prebuildWDA'], true);
        assert.equal(caps['appium:useNewWDA'], true);
        assert.equal(caps['appium:webviewConnectTimeout'], caps.browserName === 'Safari' ? 30_000 : undefined);
        inputs.push(caps.browserName ?? 'native');
        if (!caps.browserName) { assert.equal(caps['appium:bundleId'], undefined); assert.equal(caps['appium:safariInitialUrl'], undefined); }
        value = { sessionId: driverId, capabilities: { browserName: caps.browserName ?? '', platformName: 'iOS' } };
      } else if (method === 'DELETE' && path === '/session/' + driverId) {
        assert.ok(udid);
        closedDrivers.push(udid);
      } else if (body?.script?.startsWith('mobile:')) inputs.push(body.script);
      else if (path.endsWith('/source')) value = xml;
      else if (path.endsWith('/title')) value = 'Farm Safari';
      else if (path.endsWith('/orientation')) value = body ? null : 'PORTRAIT';
      else if (path.endsWith('/name')) value = 'input';
      else if (path.endsWith('/property/type')) value = 'text';
      else if (path.endsWith('/element')) value = { 'element-6066-11e4-a52e-4f735466cecf': 'element-1' };
      else if (path.endsWith('/value')) field = body.text;
      else if (path.endsWith('/click')) output = field;
      else if (path.endsWith('/text')) value = output;
      return { status: 200, body: { value } };
    },
  };
  const provider = new IosSimulatorProvider({ managed: true, stateDir: dir, webdriver: iosWebDriver, runtime });
  const agent = createIosAgent({ agentId: hostId, name: 'Simulator test node',
    token: f.context.config.agentToken, brokerUrl: f.url.replace('http:', 'ws:') + '/agent/connect',
    reconnectMs: 200, disconnectGraceMs: 3000, registrationTimeoutMs: 5000, shutdownTimeoutMs: 10000,
    maxPending: 64, heartbeatMs: 1000, maintenanceMs: 200 }, provider);
  try {
    // Exercise the real authenticated socket, inventory normalization and command deadlines.
    f.hub.command = AgentHub.prototype.command.bind(f.hub);
    f.hub.supportsNodePolicy = AgentHub.prototype.supportsNodePolicy.bind(f.hub);
    await agent.start();
    await f.wait(async () => agent.connected);
    const catalogue = async () => (await (await f.request('GET', '/api/resources')).json() as
      { resources: { deviceId: string; runtimeStatus?: string; runtimeInstallGiB?: number; diskSpaceBlocked?: boolean; state: string }[] }).resources;
    const runtimeOption = async () => (await catalogue()).find(row => row.deviceId === resourceId);
    const hostInfo = async (auth = f.admin) => (await (await f.request('GET', '/api/hosts', undefined, auth)).json() as any).hosts.find((host: { id: string }) => host.id === hostId);
    assert.equal((await runtimeOption())?.runtimeStatus, 'downloadable');
    assert.equal((await runtimeOption())?.runtimeInstallGiB, 16);
    assert.equal((await runtimeOption())?.supportsLightweight, true);
    assert.equal((await runtimeOption())?.selector.iosLightweight, undefined);
    assert.equal((await runtimeOption())?.diskSpaceBlocked, true);
    assert.equal((await runtimeOption())?.state, 'unverified');
    assert.equal((await catalogue()).find(row => row.deviceId === 'ios-runtime:17.5')?.state, 'free');
    const mac = await hostInfo();
    assert.equal(mac.iosDiskReserveGiB, 10);
    assert.deepEqual(mac.metrics.iosDependencies, versions);
    assert.deepEqual(mac.metrics.iosStorage, storage);
    assert.deepEqual(mac.metrics.iosRuntimes, [installed, unavailable]);
    assert.equal((await hostInfo(f.cookie)).metrics.iosStorage, undefined);
    const direct = (deviceId = resourceId) => f.request('POST', '/api/sessions', { hostId, deviceId, deviceKind: 'ios-simulator' });
    const rejected = await direct();
    assert.equal(rejected.status, 409);
    assert.equal((await rejected.json() as any).error.code, 'ios_disk_space');
    const queued = await f.request('POST', '/api/resource-requests', { selector: { kind: 'ios-simulator', deviceId: resourceId, hostId } });
    const queuedPath = '/api/resource-requests/' + (await queued.json() as any).request.id;
    await f.dispatch();
    assert.equal((await (await f.request('GET', queuedPath)).json() as any).request.state, 'waiting');
    assert.equal(downloads, 0);
    assert.equal((await f.request('DELETE', queuedPath)).status, 200);
    storage.runtimeFreeGiB = 26;
    await f.wait(async () => (await runtimeOption())?.state === 'free');
    storage.runtimeFreeGiB = 25;
    await f.wait(async () => (await runtimeOption())?.diskSpaceBlocked === true);
    const settings = (body: object) => f.request('PATCH', '/api/admin/hosts/' + hostId + '/settings', body, f.admin);
    assert.equal((await settings({ iosDiskReserveGiB: -1 })).status, 400);
    const saved = await settings({ displayName: 'iOS test Mac', iosDiskReserveGiB: 8, disabled: true });
    assert.equal(saved.status, 200, await saved.clone().text());
    const savedSettings = await saved.json() as any;
    assert.equal(savedSettings.host.iosDiskReserveGiB, 8);
    assert.equal(savedSettings.policyError, null);
    assert.equal(await runtimeOption(), undefined);
    assert.equal((await settings({ disabled: false })).status, 200);
    assert.equal((await runtimeOption())?.state, 'free');
    f.automate();
    const opening = f.request('POST', '/wd/hub/session', { capabilities: { alwaysMatch: { browserName: 'Safari', platformName: 'iOS', 'rdf:options': { osVersion: iosVersion, queueTimeoutMs: 15000 } } } });
    try {
      await f.wait(async () => (await catalogue()).find(row => row.deviceId === resourceId)?.runtimeStatus === 'downloading');
      assert.equal((await catalogue()).find(row => row.deviceId === 'ios-runtime:17.5')?.state, 'busy');
    } finally { releaseDownload(); }
    const start = await opening;
    const created = await start.json() as any;
    assert.equal(start.status, 200, JSON.stringify(created));
    assert.equal(created.value.sessionId, driverId);
    assert.equal(downloads, 1);
    assert.deepEqual(diskChecks.slice(0, 2), [[8, 16], [8, 0]]);
    await f.wait(async () => (await hostInfo()).metrics.iosRuntimes.some((runtime: { version: string }) => runtime.version === iosVersion));
    await f.wait(async () => (await catalogue()).find(row => row.deviceId === resourceId)?.runtimeStatus === 'installed');
    assert.equal((await catalogue()).find(row => row.deviceId === 'ios-runtime:17.5')?.state, 'busy');
    const sessionId = (await f.pool.query('SELECT id FROM sessions')).rows[0].id;
    assert.equal((await hostInfo()).iosActiveSessions, 1);
    const occupancy = await f.request('GET', '/api/admin/hosts/' + hostId + '/slots', undefined, f.admin);
    const { occupants } = await occupancy.json() as any;
    assert.deepEqual(occupants.map((item: any) => [item.sessionId, item.slotIndex]), [[sessionId, null]]);
    assert.equal((await settings({ disabled: true })).status, 200);
    assert.equal((await hostInfo()).iosActiveSessions, 1);
    const logs = await f.request('GET', '/api/sessions/' + sessionId + '/ios/logs');
    assert.deepEqual(await logs.json(), { text: 'Simulator log fixture' });
    const capture = await f.request('GET', '/api/sessions/' + sessionId + '/screenshot');
    assert.equal(capture.headers.get('content-type'), 'image/png');
    assert.ok((await capture.arrayBuffer()).byteLength > 24);
    const busy = await f.request('POST', '/api/sessions/' + sessionId + '/ios/control', { action: 'connect' });
    assert.equal(busy.status, 409);
    const title = await f.request('GET', '/wd/hub/session/' + driverId + '/title');
    assert.deepEqual(await title.json(), { value: 'Farm Safari' });
    const orientation = '/wd/hub/session/' + driverId + '/orientation';
    assert.deepEqual(await (await f.request('GET', orientation)).json(), { value: 'PORTRAIT' });
    assert.equal((await f.request('POST', orientation, { orientation: 'LANDSCAPE' })).status, 200);
    assert.equal((await f.request('POST', orientation, { orientation: 'invalid' })).status, 400);
    const quit = await f.request('DELETE', '/wd/hub/session/' + driverId);
    assert.equal(quit.status, 200, await quit.text());
    assert.equal((await settings({ disabled: false })).status, 200);
    assert.deepEqual(deletedSimulators, createdSimulators);
    if (process.env.RDF_TEST_PYTHON) {
      const issued = await f.request('POST', '/api/tokens', { name: 'Safari contract test' });
      assert.equal(issued.status, 201);
      const { token } = await issued.json() as { token: string };
      const script = fileURLToPath(new URL('../../examples/browser/python/remote_ios_safari.py', import.meta.url));
      const env = { ...process.env };
      for (const key of ['RDF_HOST_ID', 'RDF_DEVICE_ID', 'RDF_CA_CERTS', 'TEST_URL', 'TEST_SELECTOR', 'TEST_TITLE', 'SCREENSHOT_PATH', 'BROWSER_VERSION']) delete env[key];
      const { stdout } = await promisify(execFile)(process.env.RDF_TEST_PYTHON, [script], {
        timeout: 30000, env: { ...env, RDF_URL: f.url, RDF_TOKEN: token },
      });
      assert.match(stdout, /Safari form test passed/);
    }
    assert.deepEqual(profileActions, []);
    const requested = await f.request('POST', '/api/resource-requests', { selector: { kind: 'ios-simulator', iosLightweight: true, deviceId: resourceId, hostId: f.context.config.bootstrapAgentId } });
    assert.equal(requested.status, 201, await requested.clone().text());
    const nativeId = (await requested.json() as any).request.id;
    await f.wait(async () => (await f.pool.query("SELECT id FROM sessions WHERE id=$1 AND state='running'", [nativeId])).rowCount === 1);
    assert.deepEqual(profileActions, ['prepare', 'verify']);
    const invalid = await f.request('POST', '/api/sessions/' + nativeId + '/ios/control', { action: 'home', bundleId: 'other' });
    assert.equal(invalid.status, 400);
    for (const action of ['connect', 'home', 'settings']) {
      const result = await f.request('POST', '/api/sessions/' + nativeId + '/ios/control', { action });
      assert.equal(result.status, 200, await result.text());
    }
    assert.deepEqual(inputs.slice(-4), ['native', 'mobile: deviceScreenInfo', 'mobile: pressButton', 'mobile: launchApp']);
    const base = '/api/sessions/' + nativeId;
    const upload = await fetch(f.url + base + '/ios/apps', { method: 'POST', headers: {
      origin: f.url, cookie: f.cookie, 'content-type': 'application/zip' }, body: Buffer.from('app upload fixture') });
    assert.equal(upload.status, 201, await upload.clone().text());
    assert.deepEqual(await upload.json(), { bundleId: 'org.example.QA' });
    assert.deepEqual(await (await f.request('GET', base + '/ios/apps')).json(), { bundleIds: ['org.example.QA'] });
    assert.equal((await f.request('POST', base + '/ios/apps/launch', { bundleId: 'org.example.QA' })).status, 200);
    assert.equal(inputs.at(-1), 'org.example.QA');

    assert.deepEqual(await (await f.request('GET', base + '/ios/inspector')).json(), { xml });
    assert.deepEqual(await (await f.request('GET', base + '/ios/crashes')).json(), { reports: [crashSummary] });
    const target = base + '/ios/crashes/' + incident;
    assert.deepEqual(await (await f.request('GET', target)).json(), { ...crashSummary, frames: [] });
    assert.equal((await f.request('GET', base + '/ios/crashes/invalid')).status, 400);
    const symbols = await fetch(f.url + target + '/symbolicate', { method: 'POST', headers: {
      origin: f.url, cookie: f.cookie, 'content-type': 'application/zip' }, body: Buffer.from('dSYM fixture') });
    assert.equal(symbols.status, 200, await symbols.clone().text());
    assert.equal((await symbols.json() as { matched: boolean }).matched, true);
    assert.equal((await fetch(f.url + target)).status, 401);

    const video = await fetch(f.url + base + '/ios/media', { headers: { cookie: f.cookie } });
    assert.equal(video.headers.get('content-type'), 'video/mp4');
    const viewer = video.body!.getReader();
    const first = await viewer.read();
    assert.ok(Buffer.from(first.value!).includes(Buffer.from('ftyp')));
    const nativeUrl = f.url + base + '/ios/media?format=h264';
    assert.equal((await fetch(nativeUrl)).status, 401);
    const native = await fetch(nativeUrl, { headers: { cookie: f.cookie }, signal: AbortSignal.timeout(6000) });
    assert.equal(native.headers.get('content-type'), 'application/vnd.rdf.h264');
    const liveReader = native.body!.getReader();
    const packets: Buffer[] = [];
    let total = 0;
    while (total < accessUnit.length) {
      const chunk = await liveReader.read();
      assert.equal(chunk.done, false);
      packets.push(Buffer.from(chunk.value!));
      total += chunk.value!.length;
    }
    await liveReader.cancel();
    assert.deepEqual(Buffer.concat(packets).subarray(0, accessUnit.length), accessUnit);
    const recording = await f.request('POST', base + '/artifacts/video/start', {});
    assert.equal(recording.status, 202, await recording.clone().text());
    const artifactId = (await recording.json() as {artifactId: string}).artifactId;
    await new Promise(resolve => setTimeout(resolve, 300));
    const stopped = await f.request('POST', base + '/artifacts/video/stop', {});
    assert.equal(stopped.status, 200, await stopped.clone().text());
    const download = await f.request('GET', '/api/artifacts/' + artifactId + '/download');
    assert.equal(download.status, 200, download.status === 200 ? '' : await download.text());
    assert.ok(Buffer.from(await download.arrayBuffer()).includes(Buffer.from('mdatframe')));
    assert.equal(captures, 1, 'recording and live view share the same simulator capture');
    await viewer.cancel();
    await f.wait(async () => provider.sessions.get(nativeId)?.mediaReaders?.size === 0);
    await f.wait(async () => provider.sessions.get(nativeId)?.media === null);
    const hijack = await f.request('POST', '/api/sessions/' + nativeId + '/webdriver/session', { capabilities: { alwaysMatch: { browserName: 'Safari' } } });
    assert.ok(hijack.status >= 400);
    const solo = await f.request('POST', base + '/artifacts/video/start', {});
    assert.equal(solo.status, 202);
    const soloId = (await solo.json() as {artifactId: string}).artifactId;
    await new Promise(resolve => setTimeout(resolve, 300));
    const released = await f.request('DELETE', '/api/sessions/' + nativeId);
    assert.ok(released.ok, await released.text());
    await f.wait(async () => (await f.pool.query('SELECT id FROM sessions')).rowCount === 0);
    await f.wait(async () => (await f.pool.query("SELECT state FROM session_artifacts WHERE id=$1", [soloId])).rows[0]?.state === 'ready');
    assert.equal(downloads, 1);
    assert.equal(new Set(createdSimulators).size, createdSimulators.length);
    assert.ok(createdSimulators.length >= 2);
    assert.deepEqual(deletedSimulators, createdSimulators);
    assert.deepEqual(closedDrivers, createdSimulators);
    assert.equal(udid, null);
    assert.equal((await provider.inventory())[0].state, 'free');
    assert.equal((await f.pool.query('SELECT id FROM sessions')).rowCount, 0);
    assert.equal((await hostInfo()).iosActiveSessions, 0);
    await f.wait(async () => (await runtimeOption())?.state === 'free');
    lowAtStart = true;
    const raced = await direct();
    assert.equal(raced.status, 202, await raced.clone().text());
    const racedId = (await raced.json() as any).session.id;
    await f.wait(async () => (await f.pool.query("SELECT body FROM notifications WHERE session_id=$1 AND kind='session.failed'", [racedId])).rows[0]?.body === uiMessage('ios.storage.blocked'));
    await f.wait(async () => (await f.pool.query('SELECT id FROM sessions WHERE id=$1', [racedId])).rowCount === 0);
    assert.equal((await provider.inventory())[0].state, 'free');
    assert.deepEqual(deletedSimulators, createdSimulators);
  } finally { try { assert.equal((await agent.stop()).exitCode, 0); } finally { await f.close(); await rm(dir, { recursive: true, force: true }); } }
});
