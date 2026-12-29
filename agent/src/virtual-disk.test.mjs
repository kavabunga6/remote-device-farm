import test from 'node:test';
import { mkdtemp, readdir, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EmulatorSetupJournal } from './providers/emulator-setup-journal.mjs';
import { IDENTITY_LABEL, SETUP_LABEL, emulatorSerial } from './emulator-identity.mjs';
import { RADIO_LABEL, RADIO_VERSION } from './emulator-radios.mjs';
import assert from 'node:assert/strict';
import { stopWriter } from './virtual-disk.mjs';
import { AgentControl } from './agent-control.mjs';
import { validateProfile } from './config.mjs';
import { ControlClient, validateControlRequest } from './control-ipc.mjs';
import { DockerClient, sessionNetworks } from './docker.mjs';
import { EmulatorProvider } from './providers/emulator.mjs';
import { ProviderRegistry } from './providers/registry.mjs';

const repository = 'farm.test:8443/rdf-emulator';
const virtualDevice = {
  id: '47197501-3ef0-4dc8-9840-b722caf102aa', ownerId: '81877748-13e7-48d0-bcb0-34b0234258c4',
  imageDigest: 'sha256:' + 'b'.repeat(64),
};
const profile = {
  image: repository + '@' + virtualDevice.imageDigest, cpu: 2, memoryMb: 4096,
  deviceType: 'mobile', model: 'phone-qhd', form: 'phone', resolution: '1440x3200', density: 560, virtualDevice,
};
const config = { agentId: 'agent-1', slots: 2, ioContainerOverride: 'agent-io', allowedPrefixes: [], trustedPrefixes: [repository] };
const deletion = { op: 'virtualDeviceDelete', virtualDevice, confirmId: virtualDevice.id };
const start = (sessionId, requireExisting = false) => ({ op: 'start', sessionId, adbPublicKey: 'QUJDRA==',
  profile: { ...profile, virtualDevice: { ...virtualDevice, requireExisting } } });

test('profile validation and typed IPC preserve hardware, reject foreign pins, override paths and malformed identities', () => {
  const validated = validateProfile(profile, [], [repository]);
  const request = { ...start('session1'), profile: validated };
  assert.deepEqual(validateControlRequest(request).profile.virtualDevice, virtualDevice);
  assert.equal(validateControlRequest(request).profile.density, 560);
  assert.equal(validateControlRequest({ ...request, profile: { form: 'phone' } }).profile.form, 'phone');
  assert.throws(() => validateProfile(profile, [repository]));
  for (const patch of [
    { image: repository + ':latest' }, { emulatorParams: '-no-audio -wipe-data' },
    { containerEnv: { ANDROID_AVD_HOME: '/tmp' } }, { virtualDevice: null },
    { virtualDevice: { ...virtualDevice, imageDigest: 'sha256:' + 'c'.repeat(64) } },
  ]) assert.throws(() => validateProfile({ ...profile, ...patch }, [], [repository]));
  for (const bad of [false, null, {}, ['abc'], '../other', 'x'.repeat(512), virtualDevice.id.toUpperCase()]) {
    for (const field of ['id', 'ownerId', 'imageDigest', 'mount']) {
      const badDevice = { ...virtualDevice, [field]: bad };
      assert.throws(() => validateControlRequest({ ...deletion, virtualDevice: badDevice }));
      assert.throws(() => validateControlRequest({ ...request, profile: { ...validated, virtualDevice: badDevice } }));
    }
  }
  assert.throws(() => validateControlRequest({ ...deletion, confirmId: virtualDevice.ownerId }));
});

// Exercise the real control admission, recovery, Docker request generation and cleanup against a
// single-device engine model. The disk, unlike the agent process, survives each simulated reboot.
function engine(expectedDensity = 560) {
  const docker = new DockerClient('/unused');
  docker.image = { Id: 'sha256:' + '1'.repeat(64), RepoDigests: [profile.image], Config: { Labels: {
    'remote-device-farm.contract': 'emulator-v1', 'remote-device-farm.persistence': 'avd-v1',
    'remote-device-farm.system-image': 'system-images;android-34;google_apis;x86_64',
  } } };
  docker.listManaged = async (_, sessionId) => {
    const c = docker.writer;
    if (!c || (sessionId && sessionId !== c.Config.Labels['remote-device-farm.session'])) return [];
    return [{ Id: c.Id, State: c.State.Running ? 'running' : 'exited', Labels: c.Config.Labels }];
  };
  docker.listManagedNetworks = async () => [];
  docker.ensureSessionNetworks = async id => sessionNetworks(id);
  docker.ensureNetwork = docker.connectAgentToManagement = docker.captureDiagnostics = async () => {};
  docker.removeSessionNetworks = async id => { docker.released = id; };
  docker.request = async (method, path, body, options) => {
    if (path.startsWith('/images/')) return docker.image;
    if (path === '/volumes/create') {
      assert.equal(docker.disk, undefined);
      return docker.disk = { ...body, Scope: 'local' };
    }
    if (path.startsWith('/volumes/')) {
      assert.equal(path, '/volumes/rdf-avd-' + virtualDevice.id);
      if (docker.unreachable) throw new Error('connection lost');
      if (!docker.disk) throw Object.assign(new Error('missing'), { statusCode: 404 });
      if (method === 'DELETE') {
        assert.equal(docker.writer, undefined);
        delete docker.disk;
      }
      return docker.disk;
    }
    if (path.startsWith('/containers/json?')) {
      return decodeURIComponent(path).includes('"volume"') && docker.writer ? [docker.writer, ...(docker.otherHolders ?? [])] : [];
    }
    if (path.startsWith('/containers/create?')) {
      assert.equal(docker.writer, undefined);
      assert.equal(body.Image, docker.image.Id);
      assert.equal(path, '/containers/create?name=rdf-writer-' + virtualDevice.id);
      assert.deepEqual(body.HostConfig.Mounts, [{ Type: 'volume', Target: '/rdf-data', Source: docker.disk.Name, VolumeOptions: { NoCopy: true } }]);
      assert.ok(body.Env.includes('RDF_PERSISTENCE=avd-v1'));
      assert.ok(body.Env.includes('RDF_DENSITY=' + expectedDensity));
      docker.writer = { Id: 'cid', Image: body.Image, Name: '/' + path.split('=')[1], Config: body, State: { Running: false },
        NetworkSettings: { Networks: body.NetworkingConfig.EndpointsConfig },
        Mounts: [{ Type: 'volume', Destination: '/rdf-data', Name: docker.disk.Name, RW: true }] };
      if (docker.loseCreate) throw new Error('connection lost');
      return { Id: 'cid' };
    }
    if (path.endsWith('/json')) {
      if (!docker.writer) throw Object.assign(new Error('missing container'), { statusCode: 404 });
      return { ...docker.writer, State: { ...docker.writer.State, Status: docker.writer.State.Running ? 'running' : 'exited' } };
    }
    if (path.endsWith('/start')) { docker.writer.State.Running = true; return; }
    if (path.endsWith('/connect')) return;
    if (path.endsWith('/kill?signal=SIGTERM')) {
      assert.equal(options.timeoutMs, docker.expectedWait ?? (docker.writer.Config.Env.includes('RDF_QUICK_BOOT=1') ? 115_000 : 30_000));
      docker.writer.terminating = true;
      docker.waitBudget = options.timeoutMs;
      return;
    }
    if (path.endsWith('/wait?condition=not-running')) {
      assert.ok(docker.writer.terminating);
      assert.ok(options.timeoutMs > 0 && options.timeoutMs <= docker.waitBudget);
      if (docker.stuck) throw new Error('shutdown timed out');
      docker.writer.State.Running = false;
      return { StatusCode: 143 };
    }
    if (method === 'DELETE' && path === '/containers/cid?force=false&v=false') {
      assert.equal(docker.writer.State.Running, false);
      delete docker.writer;
      return;
    }
    assert.fail(method + ' ' + path);
  };
  return docker;
}

function control(docker) {
  const agent = new AgentControl(config, docker);
  agent.capacity = async () => ({ occupied: [], host: { slots: 2, cpuCores: 8, memoryTotalMb: 16384, memoryAvailableMb: 16384 } });
  agent.hostInfo = async () => ({ kvm: true });
  agent.cache.touch = async () => {};
  return agent;
}

test('node actions pass explicit deletion and compatibility checks through both agent layers', async () => {
  const docker = engine(), agent = control(docker), client = new ControlClient();
  client.request = (op, params) => agent.handle(validateControlRequest({ op, ...params }));
  const registry = new ProviderRegistry([new EmulatorProvider({ control: client, config })]);
  assert.deepEqual(await registry.nodeAction('virtual-device-status', {}), { supported: true, version: 'avd-v1', repository });
  const isolated = new AgentControl({ ...config, trustedPrefixes: [] }, docker);
  assert.deepEqual(await isolated.handle({ op: 'virtualDeviceStatus' }), { supported: false, version: 'avd-v1', repository: null });
  assert.throws(() => validateControlRequest({ ...deletion, force: true }));
  await assert.rejects(registry.nodeAction('virtual-device-delete', { virtualDevice }));
  assert.deepEqual(await registry.nodeAction('virtual-device-delete', { virtualDevice, confirmId: virtualDevice.id }), { deleted: true });
});

test('a saved tablet keeps its custom screen and disk across agent restart', async () => {
  const docker = engine(375);
  docker.image.Config.Labels[RADIO_LABEL] = RADIO_VERSION;
  let disk;
  for (const [sessionId, existing] of [['session1', false], ['session2', true]]) {
    const agent = control(docker);
    const request = start(sessionId, existing);
    delete request.profile.model;
    Object.assign(request.profile, { customDisplay: true, form: 'tablet', resolution: '1152x768', density: 375 });
    const created = await agent.handle(validateControlRequest(request));
    assert.equal(created.androidSerial, emulatorSerial(virtualDevice.id));
    assert.equal(created.firstBoot, !existing);
    assert.ok(docker.writer.Config.Env.some(x => x.startsWith('RDF_EXTRA_ARGS=-android-serialno ' + created.androidSerial + ' ')));
    if (existing) assert.equal(docker.disk, disk);
    else disk = docker.disk;
    for (const value of ['RDF_DEVICE=tablet', 'RDF_SCREEN=1152x768', 'RDF_DENSITY=375', 'RDF_REQUIRE_EXISTING=' + Number(existing)]) {
      assert.ok(docker.writer.Config.Env.includes(value), value);
    }
    await agent.handle({ op: 'stop', sessionId });
    assert.equal(docker.writer, undefined);
    assert.equal(docker.disk, disk);
  }
});

test('reject racing starts and deletes, tolerate a lost response and refuse to release a hung writer', async () => {
  const docker = engine(), agent = control(docker);
  await assert.rejects(agent.handle(start('session1', true)), /volume_missing/);
  docker.image.Config.Labels['remote-device-farm.persistence'] = 'old';
  await assert.rejects(agent.handle(start('session1')), /image_incompatible/);
  assert.equal(docker.disk, undefined);
  docker.image.Config.Labels['remote-device-farm.persistence'] = 'avd-v1';
  docker.loseCreate = true;
  await assert.rejects(agent.handle(start('session1')), /connection lost/);
  const disk = docker.disk;
  assert.ok(disk);
  assert.equal(docker.writer, undefined);
  docker.loseCreate = false;
  const [first, second, remove] = await Promise.allSettled([agent.handle(start('session2')), agent.handle(start('session3')), agent.handle(deletion)]);
  assert.equal(first.status, 'fulfilled');
  assert.equal(first.value.existingDisk, true);
  assert.equal(first.value.firstBoot, true); // Allocation succeeded, but Android never ran.
  for (const result of [second, remove]) assert.match(result.reason.message, /disk_busy/);
  const stop = { op: 'stop', sessionId: 'session2' };
  docker.stuck = true;
  await assert.rejects(agent.handle(stop), /timed out/);
  assert.equal(docker.released, 'session1');
  await assert.rejects(control(docker).handle(deletion), /disk_busy/);
  docker.stuck = false;
  await agent.handle(stop);
  assert.equal(docker.released, 'session2');
  assert.equal(disk, docker.disk);
  for (const field of ['agent', 'role', 'owner', 'image-digest', 'virtual-device', 'managed']) {
    const key = 'remote-device-farm.' + field, original = disk.Labels[key];
    disk.Labels[key] = 'foreign';
    await assert.rejects(agent.handle(start('session3')), /volume_mismatch/);
    await assert.rejects(agent.handle(deletion), /volume_mismatch/);
    disk.Labels[key] = original;
  }
  docker.unreachable = true;
  await assert.rejects(agent.handle(deletion), /connection lost/);
  assert.equal(disk, docker.disk);
});

test('recovery distinguishes a disconnected daemon from a confirmed mount mismatch', async () => {
  const docker = engine();
  await control(docker).handle(start('session1'));
  const disk = docker.disk;
  docker.unreachable = true;
  await assert.rejects(control(docker).recover(), /connection lost/);
  assert.equal(docker.writer.State.Running, true);
  docker.unreachable = false;
  docker.writer.Mounts[0].Name = 'wrong-volume';
  assert.deepEqual(await control(docker).recover(), []);
  assert.equal(docker.released, 'session1');
  assert.equal(docker.writer, undefined);
  assert.equal(docker.disk, disk);
});

test('generated starts, stops, disconnects, retries and deletes retain exactly one writer and preserve disk identity', async () => {
  for (let seed = 1; seed <= 10; seed++) {
    const docker = engine();
    let agent = control(docker), active, disk, state = seed;
    for (let step = 0; step < 50; step++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      const op = state % 6, sessionId = 'session-' + step;
      if (op <= 1) {
        const run = agent.handle(start(sessionId, Boolean(disk)));
        if (active) await assert.rejects(run, /disk_busy/);
        else {
          assert.equal((await run).existingDisk, Boolean(disk));
          active = sessionId;
          disk ??= docker.disk;
        }
      } else if (op === 2) {
        await agent.handle({ op: 'stop', sessionId: active ?? sessionId });
        active = undefined;
      } else if (op === 3) {
        agent = control(docker);
        assert.deepEqual((await agent.handle({ op: 'recover' })).map(entry => entry.sessionId), active ? [active] : []);
      } else if (op === 4) {
        if (active) await assert.rejects(agent.handle(deletion), /disk_busy/);
        else {
          assert.deepEqual(await agent.handle(deletion), { deleted: true });
          disk = undefined;
        }
      } else {
        await assert.rejects(agent.handle({ ...deletion, confirmId: 'wrong' }), /confirmation_required/);
      }
      assert.equal(docker.writer?.Config.Labels['remote-device-farm.session'], active);
      assert.equal(docker.disk, disk);
      assert.equal(agent.busyDisks.size, 0);
    }
  }
});

test('recovery cannot adopt a substituted disk, untrusted image or a second disk attachment', async () => {
  const docker = engine(), agent = control(docker);
  await agent.handle(start('session1'));
  const writer = docker.writer, image = docker.image;
  const recover = () => control(docker).recover();
  const verify = () => control(docker).handle({ op: 'verifyRecovery', sessionId: 'session1', containerId: writer.Id });
  const heldBy = () => docker.writer?.Id;
  for (const mutate of [
    () => { docker.otherHolders = [{ Id: 'foreign' }]; },
    () => { docker.image = { ...image, Id: 'sha256:' + '7'.repeat(64) }; },
    () => { docker.image = { ...image, RepoDigests: ['other/farm@' + virtualDevice.imageDigest] }; },
    () => { docker.writer = { ...writer, Image: 'sha256:' + '0'.repeat(64) }; },
  ]) {
    mutate();
    await assert.rejects(verify(), /disk_busy|image_incompatible/);
    await assert.rejects(recover(), /disk_busy|image_incompatible/);
    assert.equal(heldBy(), writer.Id);
    assert.equal(docker.writer.State.Running, true);
    docker.otherHolders = [];
    docker.writer = writer;
    docker.image = image;
    const [lease] = await recover();
    assert.deepEqual(lease.virtualDevice, virtualDevice);
    assert.deepEqual((await verify()).virtualDevice, virtualDevice);
  }
  for (const field of ['managed', 'session', 'agent']) {
    const key = 'remote-device-farm.' + field, prior = writer.Config.Labels[key];
    writer.Config.Labels[key] = 'foreign';
    await assert.rejects(verify(), /not owned/);
    assert.equal(heldBy(), writer.Id);
    writer.Config.Labels[key] = prior;
  }
  await assert.rejects(control(docker).handle({
    ...start('session1', true),
    profile: { ...profile, virtualDevice: { ...virtualDevice, ownerId: virtualDevice.id } },
  }), /mount_mismatch/);
  assert.equal(heldBy(), writer.Id);
});

test('a second attachment racing Docker create prevents all writes and preserves the disk', async () => {
  const docker = engine();
  docker.otherHolders = [{ Id: 'some-other-process' }];
  await assert.rejects(control(docker).handle(start('session1')), /disk_busy/);
  assert.equal(docker.writer, undefined);
  assert.ok(docker.disk);
  docker.otherHolders = [];
  await control(docker).handle(start('session2', true));
  assert.equal(docker.writer.State.Running, true);
});

test('delivery of SIGTERM consumes the writer wait budget', async t => {
  let now = 100;
  t.mock.method(Date, 'now', () => now);
  for (const delay of [0, 1, 999, 1000, 1001]) {
    const calls = [];
    const engine = { async request(method, path, body, options) {
      calls.push([path, options.timeoutMs]);
      now += delay;
      return { StatusCode: 143 };
    } };
    const stop = stopWriter(engine, 'cid', 1000);
    const expected = [['/containers/cid/kill?signal=SIGTERM', 1000]];
    if (delay < 1000) {
      await stop;
      expected.push(['/containers/cid/wait?condition=not-running', 1000 - delay]);
    } else await assert.rejects(stop, /virtual_device_shutdown_unconfirmed/);
    assert.deepEqual(calls, expected);
  }
});

test('slow snapshot shutdown keeps the disk and writer until a bounded wait succeeds', async () => {
  for (const quickBoot of [false, true]) {
    const docker = engine(), agent = control(docker);
    docker.image.Config.Labels['remote-device-farm.snapshots'] = 'avd-snapshots-v1';
    const run = start('session1');
    if (quickBoot) run.profile.quickBoot = true;
    await agent.handle(validateControlRequest(run));
    const { writer, disk } = docker;
    docker.stuck = true;
    for (const timeoutMs of [1, 29_999, 30_000, 30_001, 90_000, 114_999, 115_000, 115_001, undefined]) {
      docker.expectedWait = Math.min(timeoutMs ?? Infinity, quickBoot ? 115_000 : 30_000);
      await assert.rejects(docker.removeManaged(writer.Id, run.sessionId, config.agentId, { timeoutMs }), /shutdown timed out|virtual_device_shutdown_unconfirmed/);
      assert.equal(docker.writer, writer);
      assert.ok(writer.State.Running);
      assert.equal(docker.disk, disk);
    }
    docker.stuck = false;
    await agent.handle({ op: 'stop', sessionId: run.sessionId });
    assert.equal(docker.writer, undefined);
    assert.equal(docker.disk, disk);
  }
});

test('cold, Quick Boot and named restores keep separate choices on the same AVD', async () => {
  const docker = engine(), agent = control(docker);
  const old = start('session1');
  old.profile.snapshots = true;
  await assert.rejects(agent.handle(old), /snapshot_unavailable/);
  assert.equal(docker.disk, undefined);
  const label = 'remote-device-farm.snapshots';
  docker.image.Config.Labels[label] = 'avd-snapshots-v1';
  docker.image.Config.Env = ['RDF_QUICK_BOOT=1'];
  await assert.rejects(agent.handle(start('session1')), /snapshot_invalid/);
  assert.equal(docker.disk, undefined);
  delete docker.image.Config.Env;
  const cases = [
    [{ quickBoot: true, snapshots: true }, ['RDF_QUICK_BOOT=1', 'RDF_SNAPSHOTS=1']],
    [{ snapshots: true, snapshot: 's1' }, ['RDF_SNAPSHOTS=1', 'RDF_SNAPSHOT=s1']],
    [{}, []],
    [{ quickBoot: true }, ['RDF_QUICK_BOOT=1']],
    [{ snapshots: true }, ['RDF_SNAPSHOTS=1']],
  ];
  for (const [index, [options, expected]] of cases.entries()) {
    const sessionId = 'session' + index;
    const run = start(sessionId, index > 0);
    run.profile = validateProfile({ ...run.profile, ...options }, [], [repository]);
    await agent.handle(validateControlRequest(run));
    assert.deepEqual(docker.writer.Config.Env.filter(value => /^RDF_(QUICK_BOOT|SNAPSHOTS?)=/.test(value)), expected);
    if (!options.snapshots) {
      await assert.rejects(agent.handle({ op: 'androidSnapshots', sessionId, containerId: docker.writer.Id, virtualDevice, params: { action: 'list' } }), /snapshot_unavailable/);
    } else {
      delete docker.image.Config.Labels[label];
      await assert.rejects(control(docker).recover(), /snapshot_unavailable/);
      docker.image.Config.Labels[label] = 'avd-snapshots-v1';
    }
    await agent.handle({ op: 'stop', sessionId });
  }
});

test('reject invalid flags, names and launch combinations before storage or emulator access', () => {
  const run = start('session1', true);
  const invalid = [
    { virtualDevice: undefined }, { deviceType: 'tv' }, { snapshot: 'one', quickBoot: true },
    { snapshot: 'one', virtualDevice }, { privileged: true }, { quickBoot: 'true' },
    ...['-wipe-data','-no-snapshot','-no-snapshot-load','-no-snapshot-save','-change-language ru','-change-country RU']
      .map(flag => ({ emulatorParams: '-verbose ' + flag })),
    ...['RDF_QUICK_BOOT','RDF_SNAPSHOT','rdf_snapshots'].map(key => ({ containerEnv: { [key]: '1' } })),
    ...['', '.', 'a b', '-boot', 'проба', 'A'.repeat(33), 'a\r', 'a\nkill', 'a/../b', null, 5, []]
      .map(snapshot => ({ snapshot })),
  ];
  for (const patch of invalid) {
    const profile = { ...run.profile, snapshots: true, ...patch };
    assert.throws(() => validateProfile(profile, [], [repository]));
    assert.throws(() => validateControlRequest({ ...run, profile }));
  }
  assert.throws(() => validateProfile({ ...run.profile, snapshot: 'one' }, [], [repository]));
  assert.throws(() => validateProfile({ ...run.profile, emulatorParams: '-snapshot rdf_fake' }, [], [repository]));
  assert.throws(() => validateProfile({ ...run.profile, containerEnv: { RDF_SNAPSHOT: 'attack' } }, [], [repository]));
});

test('conflicting image defaults are rejected before creating a disk or a writer', async () => {
  const docker = engine();
  docker.image.Config.Labels[RADIO_LABEL] = RADIO_VERSION;
  docker.image.Config.Env = ['RDF_RADIO_ADB_PORT=5555'];
  await assert.rejects(control(docker).handle(start('first')), /invalid_emulator_id/);
  assert.equal(docker.disk, undefined);
  assert.equal(docker.writer, undefined);
});

test('radio identity is attached to a new disk even if the first writer fails, never to an older volume', async () => {
  for (const legacy of [false, true]) {
    const docker = engine();
    docker.image.Config.Labels[RADIO_LABEL] = RADIO_VERSION;
    docker.loseCreate = true;
    await assert.rejects(control(docker).handle(validateControlRequest(start('initial-session'))), /connection lost/);
    assert.equal(docker.writer, undefined);
    assert.equal(docker.disk.Labels[RADIO_LABEL], RADIO_VERSION);
    if (legacy) delete docker.disk.Labels[RADIO_LABEL];
    docker.loseCreate = false;
    let previous;
    for (let i = 0; i < 4; i++) {
      const agent = control(docker), id = 'radio-session-' + i;
      const result = await agent.handle(validateControlRequest(start(id, i > 0)));
      assert.equal(result.firstBoot, i === 0);
      const current = docker.writer.Config.Env.filter(value => value.startsWith('RDF_RADIO_'));
      assert.equal(current.length, legacy ? 0 : 3);
      assert.equal(result.androidSerial, emulatorSerial(virtualDevice.id));
      if (previous) assert.deepEqual(current, previous);
      previous = current;
      await agent.handle({ op: 'stop', sessionId: id });
    }
    docker.disk.Labels[RADIO_LABEL] = 'future';
    await assert.rejects(control(docker).handle(start('future-version', true)), /virtual_device_volume_mismatch/);
    docker.disk.Labels[RADIO_LABEL] = RADIO_VERSION;
    delete docker.disk.Labels[IDENTITY_LABEL];
    await assert.rejects(control(docker).handle(start('partial-disk', true)), /virtual_device_volume_mismatch/);
    assert.equal(docker.writer, undefined);
  }
});

test('existing pre-upgrade AVDs retain their original CLI and unfamiliar identity labels never start a writer', async () => {
  const docker = engine(), agent = control(docker);
  const first = await agent.handle(start('session1'));
  assert.equal(first.androidSerial, undefined);
  assert.ok(!Object.hasOwn(docker.disk.Labels, IDENTITY_LABEL));
  assert.ok(!Object.hasOwn(docker.disk.Labels, RADIO_LABEL));
  await agent.handle({ op: 'stop', sessionId: 'session1' });
  assert.equal((await agent.handle(start('saved-disk', true))).firstBoot, false);
  await agent.handle({ op: 'stop', sessionId: 'saved-disk' });
  docker.disk.Labels[SETUP_LABEL] = 'future';
  await assert.rejects(agent.handle(start('unknown-setup')), /virtual_device_volume_mismatch/);
  delete docker.disk.Labels[SETUP_LABEL];
  const old = await agent.handle(start('session2', false));
  assert.equal(old.firstBoot, false);
  assert.equal(old.androidSerial, undefined);
  assert.ok(docker.writer.Config.Env.includes('RDF_EXTRA_ARGS=-adb-path /bin/false'));
  await agent.handle({ op: 'stop', sessionId: 'session2' });
  docker.disk.Labels[IDENTITY_LABEL] = 'v1';
  const marked = await agent.handle(start('session-marked', true));
  assert.equal(marked.androidSerial, emulatorSerial(virtualDevice.id));
  assert.ok(docker.writer.Config.Env.includes('RDF_EXTRA_ARGS=-android-serialno ' + marked.androidSerial + ' -adb-path /bin/false'));
  assert.ok(!docker.writer.Config.Env.some(x => x.startsWith('RDF_RADIO_')));
  await agent.handle({ op: 'stop', sessionId: 'session-marked' });
  docker.disk.Labels[IDENTITY_LABEL] = 'future';
  await assert.rejects(agent.handle(start('session3', true)), /virtual_device_volume_mismatch/);
  assert.equal(docker.writer, undefined);
});

test('recovery resumes only interrupted first boots, including a preallocated disk, without losing a later rename', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'rdf-setup-'));
  const journal = new EmulatorSetupJournal(stateDir);
  t.after(async () => {
    await journal.recover([]);
    await rmdir(journal.dir);
    await rmdir(stateDir);
  });
  const expected = emulatorSerial(virtualDevice.id);
  for (const stage of ['allocated', 'booting', 'setting', 'ready', 'restored', 'legacy', 'unrelated']) {
    const docker = engine(), agent = control(docker);
    if (stage !== 'legacy') docker.image.Config.Labels[RADIO_LABEL] = RADIO_VERSION;
    const id = 'session-' + stage;
    const wasSaved = stage === 'restored' || stage === 'legacy';
    if (wasSaved) {
      await agent.handle(start('session-prior'));
      await agent.handle({ op: 'stop', sessionId: 'session-prior' });
      if (stage === 'legacy') delete docker.disk.Labels[IDENTITY_LABEL];
    }
    await journal.begin('abandoned-session');
    if (stage !== 'unrelated') await journal.begin(id);
    if (stage === 'allocated') {
      docker.loseCreate = true;
      await assert.rejects(agent.handle(start('session-failed')), /connection lost/);
      docker.loseCreate = false;
    }
    await agent.handle(start(id, wasSaved));
    if (stage === 'ready') await journal.complete(id);
    const interrupted = ['allocated', 'booting', 'setting'].includes(stage);
    const writes = [];
    let name = interrupted ? stage === 'setting' ? expected : 'initial' : 'custom';
    let booted = stage !== 'booting';
    async function recover() {
      const afterRestart = control(docker);
      const provider = new EmulatorProvider({
        config: { ...config, stateDir }, streams: {}, appTransfers: {},
        control: {
          recover: () => afterRestart.recover(),
          inventory: ({ sessionId }) => afterRestart.inventory(sessionId),
        },
        adb: {
          connect: async () => {},
          run: async (_target, args) => {
            if (args[2] === 'sys.boot_completed') return { exitCode: 0, stdout: booted ? '1' : '0' };
            if (args[1] === 'getprop') return { exitCode: 0, stdout: '[ro.serialno]: [' + expected + ']' };
            if (args[4] === 'put') {
              writes.push(args[6]);
              if (args[6] === 'device_name') name = args[7];
            }
            return { exitCode: 0, stdout: name };
          },
        },
      });
      provider.inspector.command = async () => {};
      await provider.recover();
      const entry = provider.sessions.get(id);
      assert.equal(entry.androidSerial, stage === 'legacy' ? undefined : expected);
      if (!booted) {
        assert.equal(entry.bootReady, false);
        assert.equal(writes.length, 0);
        assert.equal((await readdir(journal.dir)).length, 1);
        booted = true;
        await provider.maintain();
      }
      assert.equal(entry.bootReady, true);
      assert.deepEqual(await readdir(journal.dir), []);
    }
    await recover();
    assert.equal(name, interrupted ? expected : 'custom', stage);
    assert.equal(writes.length, interrupted ? 3 : 0, stage);
    name = 'renamed';
    writes.length = 0;
    await recover();
    assert.equal(name, 'renamed');
    assert.equal(writes.length, 0);
    await agent.handle({ op: 'stop', sessionId: id });
  }
});
