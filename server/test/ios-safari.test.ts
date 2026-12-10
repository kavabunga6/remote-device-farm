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

test('only explicit iOS Safari requests acquire simulator slots', () => {
  const parse = (caps: object) => parseWebDriverCapabilities({ capabilities: { alwaysMatch: caps } })[0];
  const safari = { browserName: 'safari', platformName: 'iOS' };
  assert.equal(parse(safari).selector.kind, 'ios-simulator');
  for (const extra of [{ platformName: 'macOS' }, { browserVersion: '17' }, { 'appium:udid': 'another-device' },
    { 'rdf:options': { recordVideo: true } }, { 'rdf:options': { browserProfile: 'desktop' } }]) {
    assert.throws(() => parse({ ...safari, ...extra }));
  }
});

test('Safari allocation, agent lifecycle, exclusive manual control and verified release', async () => {
  const loadAgent = (name: string) => import(new URL('../../agent/src/' + name + '.mjs', import.meta.url).href);
  const { IosSimulatorProvider } = await loadAgent('providers/ios-simulator');
  const { iosWebDriver } = await loadAgent('ios-webdriver');
  const { createIosAgent } = await loadAgent('ios-agent');
  const f = await resourceFixture();
  const dir = await mkdtemp(join(tmpdir(), 'rdf-ios-contract-'));
  const udid = randomUUID().toUpperCase();
  let state = 'Shutdown', wipes = 0, field = '', output = '';
  const inputs: string[] = [];
  let driverId = randomUUID();
  const mediaBox = (name: string, value: string) => {
    const bytes = Buffer.from('0000' + name + value); bytes.writeUInt32BE(bytes.length); return bytes;
  };
  const incident = randomUUID();
  const crashSummary = { incident, bundleId: 'org.example.QA', when: new Date().toISOString(), thread: 0, exception: 'EXC_CRASH' };
  const xml = '<XCUIElementTypeApplication><XCUIElementTypeButton name="done"/></XCUIElementTypeApplication>';
  let captures = 0;
  const runtime = {
    startMedia(_slot: unknown, signal: AbortSignal) {
      captures++;
      const stream = new PassThrough();
      const closed = new Promise<void>(resolve => stream.once('close', resolve));
      stream.write(mediaBox('ftyp', 'isom')); stream.write(mediaBox('moov', 'fixture'));
      const timer = setInterval(() => stream.write(Buffer.concat([mediaBox('moof', 'fragment'), mediaBox('mdat', 'frame')])), 40);
      const stop = () => { clearInterval(timer); stream.destroy(); };
      signal.addEventListener('abort', stop, {once:true});
      void closed.then(() => signal.removeEventListener('abort', stop));
      return { stream, closed, stop };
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
    async validate() {}, async list() { return [{ udid, state, isAvailable: true, name: 'iPhone', osVersion: '18.0' }]; },
    async assertPortFree() {}, async recoverProcess() {}, async shutdown() { state = 'Shutdown'; },
    async erase() { assert.equal(state, 'Shutdown'); wipes++; field = ''; output = ''; },
    async boot() { state = 'Booted'; }, async bootstatus() {}, async startAppium() { return { pid: 123, dir }; },
    async waitAppium() {}, async stopAppium() {},
    async deviceLogs() { return { text: 'Simulator log fixture' }; },
    async screenshot() { return { mime: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==' }; },
    async request({ path, body }: { path: string; body: any }) {
      let value: unknown = null;
      if (path === '/session') {
        driverId = randomUUID();
        const caps = body.capabilities.alwaysMatch;
        assert.equal(caps['appium:udid'], udid);
        inputs.push(caps.browserName ?? 'native');
        if (!caps.browserName) { assert.equal(caps['appium:bundleId'], undefined); assert.equal(caps['appium:safariInitialUrl'], undefined); }
        value = { sessionId: driverId, capabilities: { browserName: caps.browserName ?? '', platformName: 'iOS' } };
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
  const provider = new IosSimulatorProvider({ allowlist: [udid], stateDir: dir, webdriver: iosWebDriver, runtime });
  const agent = createIosAgent({ agentId: f.context.config.bootstrapAgentId, name: 'Simulator test node',
    token: f.context.config.agentToken, brokerUrl: f.url.replace('http:', 'ws:') + '/agent/connect',
    reconnectMs: 200, disconnectGraceMs: 3000, registrationTimeoutMs: 5000, shutdownTimeoutMs: 10000,
    maxPending: 64, heartbeatMs: 1000, maintenanceMs: 200 }, provider);
  try {
    // Exercise the real authenticated socket, inventory normalization and command deadlines.
    f.hub.command = AgentHub.prototype.command.bind(f.hub);
    await agent.start();
    await f.wait(async () => agent.connected);
    f.automate();
    const start = await f.request('POST', '/wd/hub/session', { capabilities: { alwaysMatch: { browserName: 'Safari', platformName: 'iOS', 'rdf:options': { queueTimeoutMs: 5000 } } } });
    const created = await start.json() as any;
    assert.equal(start.status, 200, JSON.stringify(created));
    assert.equal(created.value.sessionId, driverId);
    const sessionId = (await f.pool.query('SELECT id FROM sessions')).rows[0].id;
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
    const requested = await f.request('POST', '/api/resource-requests', { selector: { kind: 'ios-simulator', deviceId: udid, hostId: f.context.config.bootstrapAgentId } });
    assert.equal(requested.status, 201, await requested.clone().text());
    const nativeId = (await requested.json() as any).request.id;
    await f.wait(async () => (await f.pool.query("SELECT id FROM sessions WHERE id=$1 AND state='running'", [nativeId])).rowCount === 1);
    const invalid = await f.request('POST', '/api/sessions/' + nativeId + '/ios/control', { action: 'home', bundleId: 'other' });
    assert.equal(invalid.status, 400);
    for (const action of ['connect', 'home', 'settings']) {
      const result = await f.request('POST', '/api/sessions/' + nativeId + '/ios/control', { action });
      assert.equal(result.status, 200, await result.text());
    }
    assert.deepEqual(inputs.slice(-3), ['native', 'mobile: pressButton', 'mobile: launchApp']);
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
    assert.ok(wipes >= 3); assert.equal(state, 'Shutdown');
    assert.equal((await provider.inventory())[0].state, 'free');
    assert.equal((await f.pool.query('SELECT id FROM sessions')).rowCount, 0);
  } finally { try { assert.equal((await agent.stop()).exitCode, 0); } finally { await f.close(); await rm(dir, { recursive: true, force: true }); } }
});
