import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentControl } from './agent-control.mjs';

const config = { agentId: 'agent-1', slots: 2, ioContainerOverride: 'io-container',
  allowedPrefixes: [], nvidiaXorgModuleDir: null };
const profile = { image: 'us-docker.pkg.dev/android-emulator-268719/images/30-google-x64-no-metrics:30.1.2', cpu: 2, memoryMb: 4096, diskGb: 8, emulatorParams: '' };
const key = 'QUJDRA== rdf@farm\n';

test('control validates profile before making Docker requests', async () => {
  const docker = { listManaged: async () => { throw new Error('Docker must not be called'); } };
  const control = new AgentControl(config, docker);
  await assert.rejects(control.start('session-1234', { ...profile, emulatorParams: 'x; rm /' }, key),
    /Invalid EMULATOR_PARAMS/);
  await assert.rejects(control.start('session-1234', { ...profile, cpu: 99 }, key), /Profile CPU/);
});

test('control admission counts existing managed Docker resources independently of I/O', async () => {
  let pulled = false;
  const docker = {
    listManaged: async () => [{ Id: 'existing-id', State: 'running',
      Labels: { 'remote-device-farm.session': 'session-old1' } }],
    inspect: async () => ({ HostConfig: { NanoCpus: 2_000_000_000, Memory: 4096 * 1024 * 1024 } }),
    request: async () => ({ NCPU: 8, MemTotal: 16 * 1024 * 1024 * 1024 }),
    ensureImage: async () => { pulled = true; },
  };
  const control = new AgentControl({ ...config, slots: 1 }, docker);
  control.hostInfo = async () => ({ kvm: true, nvidiaRuntime: false });
  await assert.rejects(control.start('session-new1', profile, key), /No free emulator slots/);
  assert.equal(pulled, false);
});

test('recovery keeps an existing emulator with network disabled and reattaches I/O only to management', async () => {
  const calls = [];
  const sessionId = 'session-1234';
  const management = 'rdf-m-' + sessionId;
  const container = { Id: 'running-id', State: 'running', Labels: { 'remote-device-farm.session': sessionId } };
  const docker = {
    listManaged: async () => [container],
    inspect: async () => ({ Id: container.Id, Config: { Labels: { ...container.Labels,
      'remote-device-farm.agent': config.agentId, 'remote-device-farm.managed': 'true' } },
      HostConfig: { NanoCpus: 2_000_000_000, Memory: 4096 * 1024 * 1024 },
      NetworkSettings: { Networks: { [management]: {} } } }),
    ensureNetwork: async (...args) => { calls.push(['ensureNetwork', ...args]); },
    connectAgentToManagement: async (...args) => { calls.push(['connectAgent', ...args]); },
    listManagedNetworks: async () => [{ Labels: { 'remote-device-farm.session': sessionId } }],
    removeManaged: async () => { throw new Error('Running emulator must survive recovery'); },
  };
  const recovered = await new AgentControl(config, docker).recover();
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].containerId, container.Id);
  assert.equal(recovered[0].serial, 'rdf-' + sessionId + ':5555');
  assert.equal(recovered[0].networkEnabled, false);
  assert.equal(recovered[0].cleanupPending, false);
  assert.deepEqual(calls.map((call) => call[0]), ['ensureNetwork', 'connectAgent']);
  assert.equal(calls[1][1], management);
  assert.equal(calls[1][2], 'io-container');
});

test('transient recovery failure never removes a running emulator', async () => {
  let removed = false;
  const sessionId = 'session-1234';
  const docker = {
    listManaged: async () => [{ Id: 'running-id', State: 'running', Labels: { 'remote-device-farm.session': sessionId } }],
    inspect: async () => ({ Id: 'running-id', Config: { Labels: { 'remote-device-farm.session': sessionId,
      'remote-device-farm.agent': config.agentId, 'remote-device-farm.managed': 'true' } },
      NetworkSettings: { Networks: { ['rdf-m-' + sessionId]: {} } } }),
    ensureNetwork: async () => { throw new Error('Docker daemon temporarily unavailable'); },
    removeManaged: async () => { removed = true; },
  };
  await assert.rejects(new AgentControl(config, docker).recover(), /temporarily unavailable/);
  assert.equal(removed, false);
});



test('control serializes concurrent starts and applies its own slot limit after the first create', async () => {
  const managed = [];
  let releasePull;
  let enteredPull;
  const pulling = new Promise((resolve) => { enteredPull = resolve; });
  const pullGate = new Promise((resolve) => { releasePull = resolve; });
  let creates = 0;
  const docker = {
    listManaged: async () => managed,
    ensureImage: async () => { enteredPull(); await pullGate; },
    createEmulator: async ({ sessionId }) => {
      creates++;
      managed.push({ Id: 'created-' + sessionId, State: 'running',
        Labels: { 'remote-device-farm.session': sessionId } });
      return { containerId: 'created-' + sessionId, name: 'rdf-' + sessionId };
    },
  };
  const control = new AgentControl({ ...config, slots: 1 }, docker);
  control.hostInfo = async () => ({ kvm: true, nvidiaRuntime: false });
  control.capacity = async () => ({
    occupied: managed.map(() => ({ cpu: 2, memoryMb: 4096 })),
    host: { slots: 1, cpuCores: 8, memoryTotalMb: 16384, memoryAvailableMb: 16384 },
  });
  const first = control.serialStart('session-first1', profile, key);
  const second = control.serialStart('session-second2', profile, key);
  await pulling;
  releasePull();
  assert.equal((await first).containerId, 'created-session-first1');
  await assert.rejects(second, /No free emulator slots/);
  assert.equal(creates, 1);
});

test('runtime policy expands slots and shrink does not evict running containers', async () => {
  const managed = [{ Id: 'existing-id', State: 'running', Labels: { 'remote-device-farm.session': 'session-old1' } }];
  const docker = {
    listManaged: async () => managed,
    ensureImage: async () => {},
    createEmulator: async ({ sessionId }) => {
      managed.push({ Id: 'created-' + sessionId, State: 'running', Labels: { 'remote-device-farm.session': sessionId } });
      return { containerId: 'created-' + sessionId, name: 'rdf-' + sessionId };
    },
  };
  const control = new AgentControl({ ...config, slots: 1 }, docker);
  control.hostInfo = async () => ({ kvm: true, nvidiaRuntime: false });
  control.capacity = async () => ({
    occupied: managed.map(() => ({ cpu: 2, memoryMb: 4096 })),
    host: { slots: control.policy.slots, cpuCores: 16, memoryTotalMb: 65536, memoryAvailableMb: 65536 },
  });
  assert.deepEqual(await control.serialPolicy({ revision: 1, slots: 3, slotCpu: 4, slotMemoryMb: 8192 }),
    { revision: 1, slots: 3, slotCpu: 4, slotMemoryMb: 8192 });
  await control.serialStart('session-new1', profile, key);
  await control.serialStart('session-new2', profile, key);
  assert.equal(managed.length, 3);
  await control.serialPolicy({ revision: 2, slots: 1, slotCpu: 4, slotMemoryMb: 8192 });
  assert.equal(managed.length, 3);
  await assert.rejects(control.serialStart('session-new3', profile, key), /No free emulator slots/);
  await assert.rejects(control.serialStart('session-new4', { ...profile, cpu: 5 }, key), /per-slot limit/);
  assert.equal(managed.length, 3);
});


test('control uses the node GPU backend without requiring GPU profile metadata', async () => {
  for (const [gpuCapabilities, requested, expected] of [
    [['cuda', 'gpu'], undefined, 'cuda'], [['gpu'], undefined, 'gpu'],
    [['cuda', 'gpu'], 'gpu', 'gpu'],
  ]) {
    let createdProfile;
    const docker = {
      listManaged: async () => [], ensureImage: async () => {},
      createEmulator: async ({ profile: launchProfile }) => {
        createdProfile = launchProfile;
        return { containerId: 'created', name: 'rdf-session-gpu1' };
      },
    };
    const control = new AgentControl(config, docker);
    control.hostInfo = async () => ({ kvm: true, gpuCapabilities });
    control.capacity = async () => ({ occupied: [], host: {
      slots: 2, cpuCores: 8, memoryTotalMb: 16384, memoryAvailableMb: 16384,
    } });
    await control.start('session-gpu1', { ...profile, gpuMode: 'nvidia', gpuBackend: requested }, key);
    assert.equal(createdProfile.gpuBackend, expected);
    assert.equal(createdProfile.image, profile.image);
    assert.equal(createdProfile.memoryMb, profile.memoryMb);
  }
});

test('control rejects a backend that became unavailable before pulling or creating', async () => {
  let pulled = false;
  const docker = { listManaged: async () => [], ensureImage: async () => { pulled = true; } };
  const control = new AgentControl(config, docker);
  control.hostInfo = async () => ({ kvm: true, gpuCapabilities: ['gpu'] });
  control.capacity = async () => ({ occupied: [], host: {} });
  await assert.rejects(control.start('session-gpu1', { ...profile, gpuMode: 'nvidia', gpuBackend: 'cuda' }, key), /not available on this node/);
  assert.equal(pulled, false);
});


test('prewarm validates pinned trusted images and serializes pulls without allocating containers', async () => {
  const image = profile.image + '@sha256:' + 'a'.repeat(64);
  const calls = [];
  let release;
  const barrier = new Promise(resolve => { release = resolve; });
  const docker = { ensureImage: async (value, _progress, { signal }) => {
    signal.throwIfAborted(); calls.push(value);
    if (calls.length === 1) await barrier;
  } };
  const control = new AgentControl(config, docker);
  await assert.rejects(control.prewarmImage(profile.image, null), /pinned digest/);
  await assert.rejects(control.prewarmImage('evil.example.com/image@sha256:' + 'a'.repeat(64), null), /Only published/);
  const first = control.prewarmImage(image, null);
  const second = control.prewarmImage(image.replace(/a{64}$/, 'b'.repeat(64)), null);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 1);
  release();
  assert.equal((await first).ready, true);
  assert.equal((await second).ready, true);
  assert.equal(calls.length, 2);
});

test('a cancelled or failed prewarm releases the serial pull queue', async () => {
  const image = profile.image + '@sha256:' + 'a'.repeat(64);
  let attempts = 0;
  const control = new AgentControl(config, { ensureImage: async () => { if (++attempts === 1) throw new Error('registry unreachable'); } });
  const cancelled = new AbortController(); cancelled.abort(new Error('stopped'));
  await assert.rejects(control.prewarmImage(image, null, { signal: cancelled.signal }), /stopped/);
  await assert.rejects(control.prewarmImage(image, null), /registry unreachable/);
  assert.equal((await control.prewarmImage(image, null)).ready, true);
});


test('image cancellation delegates only the selected build ledger job', async () => {
  const control = new AgentControl(config, { request: () => assert.fail('Cancellation must not issue arbitrary Docker commands') });
  const calls = [];
  control.images = { cancel: id => { calls.push(id); return { jobs: [{ id, state: 'cancelled' }] }; } };
  assert.deepEqual(await control.handle({ op: 'emulatorCancel', jobId: 'queued-build' }), { jobs: [{ id: 'queued-build', state: 'cancelled' }] });
  assert.deepEqual(calls, ['queued-build']);
});

test('I/O discovery ignores containers inheriting Compose image labels',async()=>{
  const labels={'com.docker.compose.project':'farm','com.docker.compose.service':'agent-control','com.docker.compose.container-number':'1'};
  const docker={inspect:async()=>({Config:{Labels:labels}}),request:async()=>[
    {Id:'maintenance',State:'running',Labels:{'com.docker.compose.project':'farm','com.docker.compose.service':'agent'}},
    {Id:'actual-io',State:'running',Labels:{'com.docker.compose.project':'farm','com.docker.compose.service':'agent','com.docker.compose.container-number':'1'}},
  ]};
  const control=new AgentControl({...config,ioContainerOverride:null,selfContainerId:'control'},docker);
  assert.equal(await control.ioContainerId(),'actual-io');
  delete labels['com.docker.compose.container-number'];await assert.rejects(control.ioContainerId(),/Cannot identify/);
});

test('cancel after Docker create does not wait for image inventory or another boot log snapshot', async () => {
  const sessionId = 'cancel-while-booting', id = 'a'.repeat(64);
  let removed = false;
  const calls = [];
  const control = new AgentControl(config, {
    listManaged: async () => { throw new Error('Docker image inventory is stalled'); },
    inspect: async key => {
      assert.equal(key, id);
      if (removed) throw Object.assign(new Error('gone'), { statusCode: 404 });
      return { Id: id, Config: { Labels: { 'remote-device-farm.session': sessionId,
        'remote-device-farm.agent': config.agentId, 'remote-device-farm.managed': 'true' } }, State: { Status: 'running' } };
    },
    captureDiagnostics: async () => { throw new Error('diagnostics must not delay cancellation'); },
    removeManaged: async (target, session, agent) => { assert.deepEqual([target, session, agent], [id, sessionId, config.agentId]); removed = true; calls.push('container'); },
    removeSessionNetworks: async () => { calls.push('networks'); },
  });
  control.knownContainers.set(sessionId, { id, disk: false });
  const done = await control.handle({ op: 'stop', sessionId, captureDiagnostics: false });
  assert.equal(done.removedContainerId, id);
  assert.deepEqual(calls, ['container', 'networks']);
  assert.equal(control.knownContainers.size, 0);
});

test('generated inventory and stop retries preserve the pinned ID until verified removal', async () => {
  for (let seed = 1; seed <= 12; seed++) {
    const sessionId = 'session-' + seed, id = seed.toString(16).repeat(64);
    let state = seed, fault, exists = true;
    const mutations = [];
    const control = new AgentControl(config, {
      listManaged: async () => assert.fail('cached operations must not scan unrelated images'),
      inspect: async target => {
        assert.equal(target, id);
        if (!exists) throw Object.assign(new Error('missing'), { statusCode: 404 });
        if (fault === 0) throw Object.assign(new Error('upstream failure 404'), { statusCode: 500 });
        const labels = { 'remote-device-farm.session': sessionId, 'remote-device-farm.agent': config.agentId, 'remote-device-farm.managed': 'true' };
        if (fault >= 1 && fault <= 3) labels[Object.keys(labels)[fault - 1]] = 'foreign';
        return { Id: fault === 4 ? 'other' : id, Config: { Labels: labels }, State: { Status: 'running' } };
      },
      removeManaged: async target => {
        assert.equal(target, id);
        mutations.push('remove');
        if (fault === 5) throw new Error('removal failed');
        if (fault !== 6) exists = false;
      },
      removeSessionNetworks: async () => {
        mutations.push('networks');
        if (fault === 7) throw new Error('network failure');
      },
    });
    control.knownContainers.set(sessionId, { id, disk: false });
    const stop = () => control.handle({ op: 'stop', sessionId, captureDiagnostics: false });
    for (let step = 0; step < 16; step++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      fault = step === 15 ? 7 : state % 7;
      const before = mutations.length;
      const inventory = control.handle({ op: 'inventory', sessionId });
      if (fault < 5) await assert.rejects(inventory, /upstream failure|not owned/);
      else assert.deepEqual(await inventory, [{ sessionId, containerId: id, running: true }]);
      await assert.rejects(stop(), /upstream failure|not owned|removal failed|still exists|network failure/);
      if (fault < 5) assert.equal(mutations.length, before, 'foreign or uncertain target');
      assert.equal(control.knownContainers.get(sessionId)?.id, id);
      assert.equal(exists, fault !== 7);
    }
    fault = null;
    assert.equal((await stop()).removedContainerId, id);
    assert.equal(control.knownContainers.size, 0);
  }
});

test('a stale disk holder cannot acknowledge another writer on the same lease', async () => {
  const sessionId = 'disk-stop', id = 'a'.repeat(64);
  const labels = { 'remote-device-farm.managed': 'true', 'remote-device-farm.agent': config.agentId,
    'remote-device-farm.session': sessionId, 'remote-device-farm.virtual-device': 'disk' };
  const control = new AgentControl(config, {
    inspect: async () => ({ Id: id, Config: { Labels: labels }, State: { Status: 'running' } }),
    removeManaged: async () => {}, removeSessionNetworks: async () => {},
    listManaged: async (agent, session) => {
      assert.equal(session, sessionId);
      assert.equal(agent, config.agentId);
      return [{ Id: 'b'.repeat(64), State: 'running', Labels: labels }];
    },
  });
  control.knownContainers.set(sessionId, { id, disk: true });
  await assert.rejects(control.handle({ op: 'stop', sessionId, captureDiagnostics: false }), /still exists/);
  assert.equal(control.knownContainers.size, 0);
});

test('a missing cached writer never proves disk cleanup after a partial stop', async () => {
  for (const failNetworks of [false, true]) {
    const sessionId = 'retry-disk-stop', id = 'a'.repeat(64);
    const labels = { 'remote-device-farm.managed': 'true', 'remote-device-farm.agent': config.agentId,
      'remote-device-farm.session': sessionId, 'remote-device-farm.virtual-device': 'disk' };
    let exists = failNetworks, attempts = 0;
    const control = new AgentControl(config, {
      inspect: async () => {
        if (!exists) throw Object.assign(new Error('gone'), { statusCode: 404 });
        return { Id: id, Config: { Labels: labels }, State: { Status: 'running' } };
      },
      removeManaged: async target => { assert.equal(target, id); exists = false; },
      removeSessionNetworks: async () => {
        if (failNetworks && !attempts++) throw new Error('network failure');
      },
      listManaged: async () => [{ Id: 'b'.repeat(64), State: 'running', Labels: labels }],
    });
    control.knownContainers.set(sessionId, { id, disk: true });
    const stop = () => control.handle({ op: 'stop', sessionId, captureDiagnostics: false });
    if (failNetworks) await assert.rejects(stop(), /network failure/);
    await assert.rejects(stop(), /still exists/);
    assert.equal(control.knownContainers.size, 0);
  }
});
