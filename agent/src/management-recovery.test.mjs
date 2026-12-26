import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentControl } from './agent-control.mjs';
import { DockerClient, managementBridgeName } from './docker.mjs';
import { MANAGEMENT_AGENT_MAC, MANAGEMENT_ENDPOINT_PROGRAM } from './network-policy.mjs';

const sid = 'session-1234';
const name = 'rdf-m-' + sid;
const agentId = 'agent-1';
const io = 'a'.repeat(64), emulator = 'b'.repeat(64), networkId = 'c'.repeat(64);
const assigned = '4e:01:02:03:04:05';

function fixture() {
  const docker = new DockerClient('/unused');
  docker.apiPrefix = '/v1.52';
  const network = {
    Name: name, Id: networkId, Driver: 'bridge', Internal: true, EnableIPv6: false, Containers: {},
    Labels: { 'remote-device-farm.managed': 'true', 'remote-device-farm.agent': agentId,
      'remote-device-farm.session': sid, 'remote-device-farm.purpose': 'management' },
    Options: { 'com.docker.network.bridge.gateway_mode_ipv4': 'isolated',
      'com.docker.network.bridge.name': managementBridgeName(sid), 'com.docker.network.bridge.enable_icc': 'false' },
  };
  const make = Id => ({ Id, State: { Running: true, Status: 'running', StartedAt: 'boot' }, NetworkSettings: { Networks: {} } });
  const self = make(io), device = make(emulator);
  device.Config = { Labels: { 'remote-device-farm.session': sid, 'remote-device-farm.agent': agentId,
    'remote-device-farm.managed': 'true' } };
  const control = new AgentControl({ agentId, slots: 2, ioContainerOverride: io }, docker);
  const state = { self, device, network, control, docker, actions: [], removed: 0 };
  let serial = 0;
  function attach(container, ip, mac) {
    const EndpointID = (++serial).toString(16).padStart(64, '0');
    network.Containers[container.Id] = { EndpointID, IPv4Address: ip + '/24', MacAddress: mac };
    container.NetworkSettings.Networks[name] = { NetworkID: networkId, EndpointID, IPAddress: ip, MacAddress: mac };
  }
  attach(device, '172.26.0.3', '02:00:00:00:00:03');
  device.NetworkSettings.Networks[name].Aliases = ['rdf-' + sid];
  state.reset = () => {
    attach(self, '172.26.0.2', assigned);
    state.actual = assigned;
    state.fresh = false;
  };
  state.reset();
  docker.listManaged = async () => [{ Id: emulator, State: 'running', Labels: { 'remote-device-farm.session': sid } }];
  docker.listManagedNetworks = async () => [network];
  docker.inspectNetwork = async id => {
    assert.ok([networkId, name].includes(id));
    return structuredClone(network);
  };
  docker.inspect = async id => {
    assert.ok([io, emulator].includes(id));
    return structuredClone(id === io ? self : device);
  };
  docker.removeManaged = async () => { state.removed++; };
  docker.removeSessionNetworks = async () => { state.removed++; };
  let exit;
  docker.requestRaw = async (method, path) => {
    assert.equal(method, 'POST');
    assert.equal(path, '/exec/probe/start');
  };
  docker.request = async (method, path, body) => {
    if (method === 'POST' && path === '/containers/' + io + '/exec') {
      assert.equal(body.Cmd[3], MANAGEMENT_ENDPOINT_PROGRAM);
      assert.equal(body.Cmd[4], self.NetworkSettings.Networks[name].IPAddress);
      assert.equal(body.Cmd[5], MANAGEMENT_AGENT_MAC);
      assert.equal(body.Privileged, body.Cmd[6] === 'yes');
      if (body.Privileged) {
        assert.equal(state.fresh, true, 'never elevate on a pre-existing endpoint');
        state.fresh = false;
        state.actual = MANAGEMENT_AGENT_MAC;
      }
      state.actions.push(body.Privileged ? 'initialize' : 'probe');
      exit = Object.hasOwn(state, 'exit') ? state.exit : (state.actual === MANAGEMENT_AGENT_MAC ? 0 : state.actual === body.Cmd[7] ? 42 : 1);
      return { Id: 'probe' };
    }
    if (method === 'GET' && path === '/exec/probe/json') {
      state.afterProbe?.();
      return { Running: false, ExitCode: exit };
    }
    assert.equal(method, 'POST');
    assert.equal(body.Container, io);
    if (path === '/networks/' + networkId + '/disconnect') {
      assert.deepEqual(body, { Container: io, Force: false });
      state.actions.push('disconnect');
      delete network.Containers[io];
      delete self.NetworkSettings.Networks[name];
      state.afterDisconnect?.();
    } else {
      assert.equal(path, '/networks/' + networkId + '/connect');
      assert.deepEqual(body.EndpointConfig, { MacAddress: MANAGEMENT_AGENT_MAC });
      assert.equal(network.Containers[io], undefined);
      state.actions.push('connect');
      state.reset();
      state.fresh = true;
      state.afterConnect?.();
    }
  };
  return state;
}

test('recovery serializes retries and replaces only the I/O endpoint, once', async () => {
  const f = fixture();
  const snapshots = await Promise.all([f.control.recover(), f.control.recover()]);
  for (const [entry] of snapshots) {
    assert.equal(entry.containerId, emulator);
    assert.equal(entry.serial, 'rdf-' + sid + ':5555');
  }
  assert.deepEqual(f.actions, ['probe', 'disconnect', 'connect', 'initialize', 'probe']);
  assert.equal(f.removed, 0);
});

test('a concurrent start is rechecked before removing a stale container or orphan network', async () => {
  for (const initial of ['created', 'absent']) {
    const f = fixture();
    const list = f.docker.listManaged;
    f.docker.listManaged = async (_, id) => {
      if (id) return list();
      return initial === 'created' ? [{ ...(await list())[0], State: 'created' }] : [];
    };
    const [entry] = await f.control.recover();
    assert.equal(entry.containerId, emulator);
    assert.equal(f.removed, 0);
  }
});

test('unproven identity, altered network or failed verification deny recovery and preserve Android', async () => {
  for (const change of [
    f => { f.actual = '02:00:00:01:02:03'; },
    f => { f.docker.apiPrefix = '/v1.54'; },
    f => { f.exit = 1; },
    f => { f.exit = null; },
    f => { f.network.Containers['d'.repeat(64)] = {}; },
    f => { f.device.NetworkSettings.Networks[name].Aliases = []; },
    f => { f.network.Containers[io].EndpointID = 'e'.repeat(64); },
    f => { f.afterProbe = () => { f.network.Id = 'f'.repeat(64); }; },
    f => { f.afterProbe = () => { f.self.State.StartedAt = 'replacement'; }; },
    f => { f.afterProbe = () => { f.network.Options['com.docker.network.bridge.enable_icc'] = 'true'; }; },
    f => { f.afterDisconnect = () => { f.network.Labels['remote-device-farm.agent'] = 'another'; }; },
    f => { f.afterDisconnect = () => { delete f.network.Containers[emulator]; }; },
    f => { f.afterConnect = () => {
      delete f.network.Containers[io].MacAddress;
      delete f.self.NetworkSettings.Networks[name].MacAddress;
    }; },
    f => { f.afterConnect = () => { f.network.Id = 'd'.repeat(64); }; },
  ]) {
    const f = fixture();
    change(f);
    await assert.rejects(f.control.recover(), /unsafe settings|unrelated Docker network/);
    assert.equal(f.removed, 0);
    assert.ok(!f.actions.includes('initialize'));
  }
  const f = fixture();
  f.afterConnect = () => { f.exit = 1; };
  await assert.rejects(f.control.recover(), /unsafe settings/);
  assert.equal(f.removed, 0);
});

test('generated restarts, lost acknowledgements and retries keep one writer and authenticate every recovery', async () => {
  let seed = 0x7d5039;
  for (let run = 0; run < 12; run++) {
    const f = fixture();
    const writer = structuredClone(f.network.Containers[emulator]);
    for (let step = 0; step < 20; step++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const action = seed % 5;
      if (action !== 0) f.reset();
      const lost = () => { throw new Error('lost response'); };
      if (action === 1) f.afterDisconnect = lost;
      if (action === 2) f.afterConnect = lost;
      if (action === 3) f.afterProbe = lost;
      if (action >= 1 && action <= 3) {
        await assert.rejects(f.control.recover(), /lost response/);
        assert.equal(f.removed, 0);
        assert.deepEqual(f.network.Containers[emulator], writer);
        f.afterDisconnect = f.afterConnect = f.afterProbe = undefined;
        f.fresh = false;
      }
      const result = await f.control.recover();
      assert.equal(result.length, 1);
      assert.equal(result[0].containerId, emulator);
      assert.equal(f.actual, MANAGEMENT_AGENT_MAC);
      assert.equal(Object.keys(f.network.Containers).length, 2);
      assert.deepEqual(f.network.Containers[emulator], writer);
      assert.equal(f.removed, 0);
    }
  }
});
