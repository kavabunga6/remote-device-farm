import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentControl } from '../agent-control.mjs';
import { EmulatorProvider } from '../providers/emulator.mjs';
import { managementBridgeName } from '../docker-networks.mjs';
import { recoverGuardWorkers } from './guard-worker.mjs';
import { verifyGuard } from './guard-gate.mjs';
import { DockerClient } from '../docker.mjs';
import { validateControlRequest } from '../control-ipc.mjs';
import { ensureSessionAttachments, sessionAttachments } from '../session-recovery.mjs';
import { gatewayOperation, gatewaySpec, PROXY_ONLY, proxyNetwork, removeGateway } from './container.mjs';

const session = 'session-001', agent = 'agent-1';
const guestId = 'c'.repeat(64), helperId = 'd'.repeat(64), execId = 'e'.repeat(64);
const image = 'sha256:' + 'b'.repeat(64);
const management = 'rdf-m-' + session, egress = 'rdf-e-' + session, link = proxyNetwork(session);
const ip = '172.26.0.2';
const workerId = 'a'.repeat(64), ioId = '1'.repeat(64);
const guardNonce = 'net:[17652] 47e132fb-8365-43d8-a33d-350769b83da7';
const proxy = { protocol: 'socks5', host: '8.8.8.8', port: 1080, username: 'test-user', password: 'secret-for-test' };
const input = {
  sessionId: session, agentId: agent, selfContainerId: 'io', controlContainerId: 'control',
  profile: { proxyOnly: true, image: 'example/android:1', cpu: 2, memoryMb: 4096, diskGb: 8, emulatorParams: '' },
  adbPublicKey: 'public-key',
};

function stdout(data) {
  const body = Buffer.from(typeof data === 'string' ? data : JSON.stringify(data));
  const header = Buffer.alloc(8);
  header[0] = 1;
  header.writeUInt32BE(body.length, 4);
  return Buffer.concat([header, body]);
}

// Exercise Docker's HTTP Upgrade framing on a real local pipe. The test
// daemon records exec metadata and stdin independently, like Docker does.
async function execPipe(t, docker, reply) {
  const socketPath = process.platform === 'win32' ? '\\\\.\\pipe\\rdf-' + randomUUID() : join(tmpdir(), 'rdf-' + randomUUID());
  const server = createServer();
  const inputs = [];
  server.on('upgrade', (req, socket, head) => {
    assert.equal(req.url, '/v1.50/exec/' + execId + '/start');
    const size = Number(req.headers['content-length']);
    let buffer = head, ready = false;
    function consume(chunk) {
      buffer = Buffer.concat([buffer, chunk]);
      if (!ready && buffer.length >= size) {
        assert.deepEqual(JSON.parse(buffer.subarray(0, size).toString()), { Detach: false, Tty: false });
        socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n');
        buffer = buffer.subarray(size);
        ready = true;
      }
      if (ready && buffer.at(-1) === 10) {
        inputs.push(JSON.parse(buffer.toString()));
        socket.end(stdout(reply));
      }
    }
    socket.on('data', consume);
    consume(Buffer.alloc(0));
  });
  await once(server.listen(socketPath), 'listening');
  t.after(() => server.close());
  docker.socketPath = socketPath;
  docker.apiPrefix = '/v1.50';
  return inputs;
}

function fixture(clearReply = { remoteDns: true }) {
  const docker = new DockerClient('/unused');
  const calls = [];
  const state = { configured: false };
  const spec = gatewaySpec(image, session, agent);
  const helper = { Id: helperId, Image: image, Config: spec,
    HostConfig: { ...spec.HostConfig, Privileged: false }, State: { Running: true },
    NetworkSettings: { Networks: { [link]: { IPAddress: ip, NetworkID: '7'.repeat(64) } } } };
  const bridge = {
    Name: link, Id: '7'.repeat(64), Internal: true, Driver: 'bridge', EnableIPv6: false, Containers: {},
    Options: { 'com.docker.network.bridge.gateway_mode_ipv4': 'isolated', 'com.docker.network.bridge.enable_icc': 'true' },
    Labels: { 'remote-device-farm.agent': agent, 'remote-device-farm.session': session,
      'remote-device-farm.purpose': 'proxy', 'remote-device-farm.managed': 'true' },
  };
  const mgmt = { ...bridge, Name: management, Id: '8'.repeat(64),
    Options: { ...bridge.Options, 'com.docker.network.bridge.enable_icc': 'false',
      'com.docker.network.bridge.name': managementBridgeName(session) },
    Labels: { ...bridge.Labels, 'remote-device-farm.purpose': 'management' },
    Containers: { [ioId]: { IPv4Address: '172.27.0.2/16' } },
  };
  const worker = { Id: workerId, Image: image };
  const guest = { Id: guestId, State: { Running: true }, NetworkSettings: { Networks: {} } };
  const epoch = randomUUID();
  let action;
  docker.ensureSessionNetworks = async () => ({ management, egress });
  docker.inspectNetwork = async name => {
    if (name === link) return bridge;
    if (name === management) return mgmt;
    throw Object.assign(new Error('404'), { statusCode: 404 });
  };
  docker.inspect = async id => {
    if (id === 'io') return { Id: ioId, NetworkSettings: { Networks: { [management]: {} } } };
    if (id === 'control') return { Image: image };
    if (id === guestId) return guest;
    if (id === workerId) return worker;
    if (id === 'rdf-gateway-' + session) return helper;
    throw new Error('unexpected inspect');
  };
  docker.requestRaw = async () => {
    if (action === 'rdf-probe') return stdout(guardNonce);
    if (action === 'rdf-open') return Buffer.alloc(0);
    if (action === 'guard') return stdout('verified');
    return stdout(action === 'clear' ? { configured: false, epoch, ...clearReply } : state);
  };
  docker.request = async (method, path, body) => {
    calls.push({ method, path, body });
    if (path === '/images/' + encodeURIComponent(image) + '/json') return { Id: image, Config: { Labels: { 'remote-device-farm.proxy-gateway': '1', 'remote-device-farm.session-guard': '1' } } };
    if (path.startsWith('/images/')) return { Config: { Entrypoint: ['/start'], Cmd: ['arg with spaces'], Labels: { 'remote-device-farm.contract': 'emulator-v1' } } };
    if (path.startsWith('/containers/create?name=rdf-gateway-')) {
      bridge.Containers[helperId] = { IPv4Address: ip + '/16' };
      return { Id: helperId };
    }
    if (path.startsWith('/containers/create?name=rdf-guard-')) {
      worker.Config = body;
      worker.Name = '/' + path.split('name=')[1];
      worker.State = { Running: false, Status: 'created' };
      worker.HostConfig = { ...body.HostConfig, Privileged: false };
      return { Id: workerId };
    }
    if (path.startsWith('/containers/create?name=rdf-')) {
      guest.Config = body;
      guest.HostConfig = { ...body.HostConfig, Privileged: false, PublishAllPorts: false };
      guest.NetworkSettings.Networks = structuredClone(body.NetworkingConfig.EndpointsConfig);
      for (const [net, addr] of [[mgmt, '172.27.0.3'], [bridge, '172.26.0.3']]) {
        net.Containers[guestId] = { IPv4Address: addr + '/16' };
        Object.assign(guest.NetworkSettings.Networks[net.Name], { NetworkID: net.Id, IPAddress: addr, Gateway: '', IPv6Gateway: '', GlobalIPv6Address: '' });
      }
      return { Id: guestId };
    }
    if (path === '/containers/' + workerId + '/start') worker.State = { Running: true, Status: 'running' };
    if (path === '/networks/' + egress + '/connect') helper.NetworkSettings.Networks[egress] = {};
    if (path.endsWith('/exec')) {
      if (path.includes(workerId)) action = 'guard';
      else if (path.includes(guestId)) action = body.Cmd[3];
      else action = body.Cmd[2];
      return { Id: execId };
    }
    if (path === '/exec/' + execId + '/json') return { Running: false, ExitCode: 0 };
    if (path.startsWith('/containers/json?')) return [];
    return {};
  };
  return { docker, calls, state, bridge, helper, guest, worker, mgmt };
}

test('a protected launch has no direct route at any step, even with no proxy selected', async () => {
  const { docker, calls, guest } = fixture();
  const result = await docker.createEmulator(input);
  assert.equal(result.proxyGuard, 'nft-v1');
  const created = calls.filter(c => c.path.startsWith('/containers/create'));
  assert.equal(created.length, 3);
  assert.equal(created[2].body.HostConfig.NetworkMode, 'container:' + guestId);
  assert.deepEqual(created[2].body.HostConfig.CapAdd, ['NET_ADMIN']);
  assert.deepEqual(created[2].body.HostConfig.CapDrop, ['ALL']);
  assert.equal(created[2].body.HostConfig.AutoRemove, true);
  assert.equal(created[2].body.HostConfig.Binds, undefined);
  assert.deepEqual(guest.Config.Entrypoint.slice(-2), ['/start', 'arg with spaces']);
  assert.equal(guest.HostConfig.CapAdd, undefined);
  const workerCleanup = calls.findIndex(c => c.method === 'DELETE' && c.path.includes(workerId));
  assert.ok(workerCleanup > 0 && workerCleanup < calls.findIndex(c => c.body?.Cmd?.[3] === 'rdf-open'));
  const gateway = created[0].body;
  assert.equal(gateway.Image, image);
  assert.equal(gateway.HostConfig.NetworkMode, link);
  assert.equal(gateway.HostConfig.Sysctls['net.ipv4.ip_forward'], '0');
  assert.deepEqual(gateway.HostConfig.CapDrop, ['ALL']);
  assert.equal(gateway.HostConfig.ReadonlyRootfs, true);
  assert.equal(gateway.User, '10001:10001');
  assert.equal(guest.Config.Labels[PROXY_ONLY], helperId);
  assert.equal(guest.Config.HostConfig.NetworkMode, management);
  assert.deepEqual(Object.keys(guest.NetworkSettings.Networks), [management, link]);
  const endpoints = guest.Config.NetworkingConfig.EndpointsConfig;
  const ifname = 'com.docker.network.endpoint.ifname';
  assert.deepEqual(endpoints[management].Aliases, ['rdf-' + session]);
  assert.equal(endpoints[management].DriverOpts[ifname], 'eth0');
  assert.equal(endpoints[link].DriverOpts[ifname], 'eth1');
  assert.deepEqual(guest.Config.HostConfig.Dns, ['127.0.0.1']);
  assert.ok(guest.Config.Env.some(x => x.endsWith('-http-proxy http://' + ip + ':3128 -dns-server ' + ip)));
  assert.deepEqual(calls.filter(c => c.path.endsWith('/connect')).map(c => [c.path, c.body.Container]),
    [['/networks/' + egress + '/connect', helperId]]);
  for (const enabled of [true, false]) await assert.rejects(docker.setEgress(guestId, session, agent, enabled), /android_proxy_locked/);
  const attachments = sessionAttachments(guest, session);
  assert.equal(attachments.gateway, helperId);
  guest.NetworkSettings.Networks[egress] = {};
  assert.equal(sessionAttachments(guest, session), null);
  await docker.removeSessionNetworks(session, agent, 'io');
  assert.ok(calls.some(c => c.path === '/containers/' + helperId + '?force=true&v=true'));
  assert.ok(calls.some(c => c.method === 'DELETE' && c.path === '/networks/' + link));
});

test('protected launch keeps endpoint and credentials exclusively on exec stdin', { timeout: 8000 }, async t => {
  const { docker, calls, guest, helper } = fixture();
  const inputs = await execPipe(t, docker, { configured: true, protocol: 'socks5' });
  await docker.createEmulator({ ...input, profile: { ...input.profile, proxy } });
  assert.deepEqual(inputs, [proxy]);
  assert.doesNotMatch(JSON.stringify(calls), /secret-for-test|test-user|8\.8\.8\.8/);
  const clear = await gatewayOperation(docker, session, agent, helperId, { op: 'clear' });
  assert.deepEqual(clear, { configured: false });
  const attachments = sessionAttachments(guest, session);
  docker.ensureNetwork = async name => { assert.equal(name, management); return {}; };
  helper.State.Running = false;
  await ensureSessionAttachments(docker, session, agent, attachments);
  assert.equal(attachments.networkEnabled, null);
  assert.equal(calls.filter(c => c.path.endsWith('/connect')).length, 1);
});

test('a legacy gateway can be cleared but never receives another proxy or its credentials', async () => {
  for (const protocol of ['http', 'socks5']) {
    for (const reply of [{}, { remoteDns: false }, { remoteDns: 'true' }, { remoteDns: 1 }]) {
      const { docker, calls, helper } = fixture(reply);
      helper.NetworkSettings.Networks[egress] = {};
      const request = { op: 'set', proxy: { ...proxy, protocol } };
      await assert.rejects(gatewayOperation(docker, session, agent, helperId, request), /android_proxy_unavailable/);
      assert.deepEqual(await gatewayOperation(docker, session, agent, helperId, { op: 'clear' }), { configured: false });
      assert.deepEqual(calls.filter(c => c.path.endsWith('/exec')).map(c => c.body.Cmd[2]), ['clear', 'clear']);
      assert.ok(!calls.some(c => c.path.endsWith('/kill') || c.path.endsWith('/disconnect')));
    }
  }
});

test('unexpected replies shut down only the verified helper, never the guest', { timeout: 8000 }, async t => {
  const { docker, calls, helper } = fixture();
  helper.NetworkSettings.Networks[egress] = {};
  const inputs = await execPipe(t, docker, { configured: true, protocol: 'http' });
  await assert.rejects(gatewayOperation(docker, session, agent, helperId, { op: 'set', proxy }), /android_proxy_unavailable/);
  assert.deepEqual(inputs, [proxy]);
  assert.deepEqual(calls.filter(c => c.path.endsWith('/kill')).map(c => c.path), ['/containers/' + helperId + '/kill']);
  helper.Config.Labels['remote-device-farm.agent'] = 'another-agent';
  await assert.rejects(removeGateway(docker, session, agent));
  await assert.rejects(gatewayOperation(docker, session, agent, helperId, { op: 'clear' }));
  assert.equal(calls.at(-1).path, '/containers/' + helperId + '/kill');
});

test('reject unsupported images, injected credentials and malformed private bridges before attaching a guest', async () => {
  const { docker, bridge, calls } = fixture();
  for (const diff of [{ Internal: false }, { Options: {} }, { EnableIPv6: true }, { Labels: {} }, { Driver: 'host' }]) {
    assert.throws(() => docker.validateNetwork({ ...bridge, ...diff }, link, session, agent, 'proxy'));
  }
  validateControlRequest({ op: 'androidProxy', deadline: Date.now() + 20000, sessionId: session, params: { op: 'set', proxy } });
  assert.throws(() => validateControlRequest({ op: 'androidProxy', deadline: Date.now() + 20000, sessionId: session, params: { op: 'set', proxy: { ...proxy, host: 'localhost' } } }));
  assert.throws(() => validateControlRequest({ op: 'androidProxy', deadline: Date.now() + 20000, sessionId: session, params: { op: 'clear' }, proxy }));
  await assert.rejects(docker.createEmulator({ ...input, profile: { ...input.profile, privileged: true } }));
  docker.request = async () => ({ Config: {} });
  await assert.rejects(docker.createEmulator(input), /android_proxy_unavailable/);
  assert.equal(calls.filter(c => c.path.includes('create')).length, 0);
});

test('switching a route revokes old tunnels before checking the bridge or waiting on Docker', async t => {
  for (const stage of ['guest', 'bridge', 'namespace', 'worker-timeout', 'worker-reply', 'success', 'stale-helper']) {
    const { docker, calls, state, bridge, guest, helper } = fixture();
    await docker.createEmulator(input);
    Object.assign(state, { configured: true, protocol: 'http' });
    const control = Object.assign(Object.create(AgentControl.prototype), {
      docker, config: { agentId: agent, selfContainerId: 'control' }, sessionLocks: new Map(),
      runningContainerId: async () => guestId,
    });
    const request = docker.request, raw = docker.requestRaw;
    const steps = [];
    const inputs = await execPipe(t, docker, { configured: true, protocol: 'socks5' });
    if (stage === 'guest') guest.NetworkSettings.Networks[egress] = {};
    if (stage === 'bridge') bridge.Internal = false;
    if (stage === 'stale-helper') helper.Id = 'f'.repeat(64);
    calls.length = 0;
    docker.request = async (method, path, ...args) => {
      if (path.startsWith('/containers/create?name=rdf-guard-')) {
        steps.push('verify');
        if (stage === 'worker-timeout') throw Object.assign(Error('late'), { statusCode: 504 });
      }
      return request(method, path, ...args);
    };
    docker.requestRaw = async (...args) => {
      const cmd = calls.at(-1)?.body?.Cmd;
      if (cmd?.[2] === 'clear') {
        steps.push('clear');
        state.configured = false;
      }
      if (stage === 'namespace' && cmd?.[3] === 'rdf-probe') return stdout('invalid');
      if (stage === 'worker-reply' && cmd?.[3]?.endsWith('guard-cli.mjs')) return stdout('no proof');
      return raw(...args);
    };
    const pending = control.handle({ op: 'androidProxy', sessionId: session, params: { op: 'set', proxy }, deadline: Date.now() + 20000 });
    if (stage === 'success') {
      assert.deepEqual(await pending, { configured: true, protocol: 'socks5' });
      assert.deepEqual(inputs, [proxy]);
    } else {
      await assert.rejects(pending, /android_proxy_unavailable/, stage);
      assert.deepEqual(inputs, [], stage);
      assert.equal(calls.some(c => c.body?.Cmd?.[2] === 'apply'), false, stage);
    }
    assert.equal(state.configured, stage === 'stale-helper');
    assert.deepEqual(steps, stage === 'stale-helper' ? [] : ['worker-timeout', 'worker-reply', 'success'].includes(stage)
      ? ['clear', 'verify'] : ['clear'], stage);
    assert.equal(calls.some(c => c.path.endsWith('/kill') || c.path.endsWith('/connect')), false);
  }
});

test('a set cancelled while waiting on a lock or inspect cannot open an outbound connection', async () => {
  for (const step of ['expired', 'lock', 'container', 'bridge', 'helper', 'clear', 'exec']) {
    const { docker, calls, guest, helper, bridge } = fixture();
    const abort = new AbortController();
    const control = Object.assign(Object.create(AgentControl.prototype), {
      docker, config: { agentId: agent }, sessionLocks: new Map(),
      runningContainerId: async () => guestId,
    });
    const cancelAt = stage => { if (step === stage) abort.abort(); };
    await docker.createEmulator(input);
    control.config.selfContainerId = 'control';
    calls.length = 0;
    const inspect = docker.inspect, request = docker.request, raw = docker.requestRaw;
    docker.inspect = async id => {
      if (id === guestId) cancelAt('container');
      if (id === 'rdf-gateway-' + session) cancelAt('helper');
      return inspect(id);
    };
    const network = docker.inspectNetwork;
    docker.inspectNetwork = async name => { cancelAt('bridge'); return network(name); };
    docker.requestRaw = async (...args) => {
      if (calls.at(-1)?.body?.Cmd?.[2] === 'clear') cancelAt('clear');
      return raw(...args);
    };
    docker.request = async (...args) => {
      if (args[2]?.Cmd?.[2] === 'apply') cancelAt('exec');
      return request(...args);
    };
    const req = { op: 'androidProxy', sessionId: session, params: { op: 'set', proxy }, deadline: Date.now() + (step === 'expired' ? -1 : 10000) };
    if (step === 'expired') assert.throws(() => validateControlRequest(req));
    const blocker = control.withSessionLock(session, () => cancelAt('lock'));
    await assert.rejects(control.handle(req, { signal: abort.signal }));
    await blocker;
    assert.ok(abort.signal.aborted || step === 'expired', step);
    assert.equal(calls.some(c => c.body?.Cmd?.[2] === 'apply'), step === 'exec');
    if (['bridge', 'clear'].includes(step)) {
      assert.deepEqual(calls.filter(c => c.body?.Cmd).map(c => c.body.Cmd[2]), ['clear'], step);
      assert.ok(!calls.some(c => c.path.endsWith('/kill') || c.path.endsWith('/connect')), step);
    } else if (step === 'exec') assert.equal(calls.at(-1)?.path, '/containers/' + helperId + '/kill');
    else assert.deepEqual(calls, [], step);
  }
});

test('a failed change reports uncertainty and a later check cannot overwrite a newer successful reset', async () => {
  const entry = { proxyOnly: true, networkEnabled: true };
  const provider = Object.assign(Object.create(EmulatorProvider.prototype), {
    sessions: new Map([[session, entry]]),
    control: { async androidProxy() { throw new Error('test shutdown'); } },
  });
  await assert.rejects(provider.changeProxy(session, entry, { op: 'set', proxy }));
  assert.equal(entry.networkEnabled, null);
  let reply, count = 0;
  provider.control.androidProxy = async (_, { op }) => {
    if (op === 'clear') return { configured: false };
    count++;
    return new Promise(resolve => { reply = resolve; });
  };
  await provider.maintain();
  await provider.maintain();
  assert.equal(count, 1);
  await provider.changeProxy(session, entry, { op: 'clear' });
  reply({ configured: true, protocol: 'socks5' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(entry.networkEnabled, false);
});

test('a Docker compatibility or verification failure never opens the boot gate or sets a proxy', async () => {
  for (const stage of ['guest-privileged', 'guest-caps', 'guest-gate', 'guest-options', 'no-marker',
    'management-drift', 'extra-interface', 'default-route', 'ipv6', 'wrong-bridge', 'wrong-peer',
    'namespace', 'worker-host', 'worker-start-drift', 'worker-unconfined', 'worker-failure', 'worker-cleanup', 'race']) {
    const { docker, calls, bridge } = fixture();
    const inspect = docker.inspect, raw = docker.requestRaw, request = docker.request;
    let count = 0;
    docker.inspect = async id => {
      const row = structuredClone(await inspect(id));
      if (id === guestId) {
        count++;
        const nets = row.NetworkSettings.Networks;
        if (stage === 'guest-privileged') row.HostConfig.Privileged = true;
        if (stage === 'guest-caps') row.HostConfig.CapAdd = ['NET_RAW'];
        if (stage === 'guest-gate') row.Config.Entrypoint = ['/start'];
        if (stage === 'guest-options') delete row.HostConfig.Sysctls;
        if (stage === 'no-marker') delete row.Config.Labels[PROXY_ONLY];
        if (stage === 'management-drift') nets[management].NetworkID = '6'.repeat(64);
        if (stage === 'extra-interface' || (stage === 'race' && count >= 3)) nets[egress] = {};
        if (stage === 'default-route') nets[link].Gateway = '172.26.0.1';
        if (stage === 'ipv6') delete nets[management].IPv6Gateway;
        if (stage === 'wrong-bridge') bridge.EnableIPv6 = undefined;
        if (stage === 'wrong-peer') bridge.Containers[helperId].IPv4Address = '172.26.0.66/16';
      }
      if (id === workerId && stage === 'worker-host') row.HostConfig.NetworkMode = 'host';
      if (id === workerId && stage === 'worker-start-drift' && row.State.Running) row.HostConfig.NetworkMode = 'host';
      if (id === workerId && stage === 'worker-unconfined') row.HostConfig.Privileged = true;
      return row;
    };
    docker.requestRaw = async (...args) => {
      const cmd = calls.at(-1)?.body?.Cmd;
      if (stage === 'namespace' && cmd?.[3] === 'rdf-probe') return stdout('unknown');
      if (stage === 'worker-failure' && cmd?.[3]?.endsWith('guard-cli.mjs')) return stdout('error');
      return raw(...args);
    };
    docker.request = async (method, path, body) => {
      if (method === 'DELETE' && path.includes(workerId) && stage === 'worker-cleanup') throw Error('timeout');
      return request(method, path, body);
    };
    await assert.rejects(docker.createEmulator(input), stage);
    assert.ok(!calls.some(c => c.body?.Cmd?.[3] === 'rdf-open' || c.body?.Cmd?.[2] === 'apply'), stage);
    assert.ok(!calls.some(c => c.path.endsWith('/connect') && c.body.Container === guestId), stage);
    if (stage.startsWith('guest-') || stage === 'no-marker') {
      assert.ok(!calls.some(c => c.path === '/containers/' + guestId + '/start'), stage);
    }
    if (stage === 'worker-start-drift') assert.ok(!calls.some(c => c.body?.Cmd?.[3]?.endsWith('guard-cli.mjs')));
    if (stage === 'worker-host' || stage === 'worker-unconfined') {
      assert.ok(!calls.some(c => c.path === '/containers/' + workerId + '/start'), stage);
    }
  }
});

test('an interrupted guard create can only be collected by its owner and only before start', async () => {
  const { docker, calls, worker } = fixture();
  await docker.createEmulator(input);
  const original = { ...worker, State: { Status: 'created', Running: false } };
  const dead = { Id: workerId, ImageID: image, State: 'created', Labels: worker.Config.Labels };
  const request = docker.request;
  docker.request = async (method, path, body) => method === 'GET' && path.startsWith('/containers/json?')
    ? [dead] : request(method, path, body);
  calls.length = 0;
  for (const change of [
    row => { row.Name += '-other'; },
    row => { row.Config.Labels['remote-device-farm.agent'] = 'another'; },
    row => { row.State = { Status: 'running', Running: true }; },
    row => { row.HostConfig.NetworkMode = 'host'; },
    row => { row.Config.Entrypoint = ['/bin/other']; },
    row => { row.Mounts = [{ Type: 'bind' }]; },
    row => { row.Image = 'sha256:' + '8'.repeat(64); },
    row => { row.Id = guestId; },
  ]) {
    const row = structuredClone(original);
    change(row);
    docker.inspect = async () => row;
    await recoverGuardWorkers(docker, agent);
  }
  docker.inspect = async () => original;
  await recoverGuardWorkers(docker, 'another');
  assert.equal(calls.length, 0);
  await recoverGuardWorkers(docker, agent);
  assert.deepEqual(calls.map(c => [c.method, c.path]), [['DELETE', '/containers/' + workerId + '?force=false&v=false']]);
});

test('recovery cannot open the boot gate again, replace missing rules or grant egress', async () => {
  const { docker, calls, guest } = fixture();
  await docker.createEmulator(input);
  calls.length = 0;
  await verifyGuard(docker, guest, session, agent, 'control');
  assert.equal(calls.find(c => c.body?.Cmd?.[3]?.endsWith('guard-cli.mjs'))?.body.Cmd[4], 'verify');
  const raw = docker.requestRaw;
  docker.requestRaw = async (...args) => calls.at(-1)?.body?.Cmd?.[4] === 'verify' &&
    calls.at(-1).body.Cmd[3] !== 'rdf-probe' ? stdout('rejected') : raw(...args);
  await assert.rejects(verifyGuard(docker, guest, session, agent, 'control'));
  assert.ok(!calls.some(c => c.body?.Cmd?.[3] === 'rdf-open' || c.path.endsWith('/connect')));
  assert.equal(calls.filter(c => c.method === 'DELETE' && c.path.includes(workerId)).length, 2);
});

test('a protected inventory defers per-lease verification and never attaches ADB during discovery', async () => {
  const { docker, calls, guest } = fixture();
  await docker.createEmulator(input);
  guest.State.Status = 'running';
  const control = new AgentControl({ agentId: agent, slots: 2, selfContainerId: 'control', ioContainerOverride: 'io' }, docker);
  docker.listManaged = async () => [{ Id: guest.Id, State: 'running', Labels: guest.Config.Labels }];
  docker.listManagedNetworks = async () => [];
  const attached = [];
  docker.connectAgentToManagement = async name => attached.push(name);
  docker.ensureNetwork = async () => ({});
  calls.length = 0;
  const [reservation] = await control.handle({ op: 'recover' });
  assert.equal(reservation.revalidate, true);
  assert.equal(reservation.proxyGuard, undefined);
  assert.equal(reservation.networkEnabled, null);
  assert.deepEqual(calls, []);
  assert.deepEqual(attached, []);
  const proof = await control.handle({ op: 'verifyRecovery', sessionId: session, containerId: guestId });
  assert.equal(proof.proxyGuard, 'nft-v1');
  assert.deepEqual(attached, [management]);
  assert.equal(calls.filter(c => c.path.startsWith('/containers/create?name=rdf-guard-')).length, 1);
});

test('retrying a disconnected inventory cannot overlap the first pass or continue adopting guests', async () => {
  const { docker, guest } = fixture();
  await docker.createEmulator(input);
  const control = new AgentControl({ agentId: agent, slots: 2, selfContainerId: 'control', ioContainerOverride: 'io' }, docker);
  const cancel = new AbortController();
  const hold = Promise.withResolvers(), entered = Promise.withResolvers();
  let active = 0, peak = 0, calls = 0;
  docker.listManaged = async () => {
    peak = Math.max(peak, ++active);
    if (++calls === 1) { entered.resolve(); await hold.promise; }
    active--;
    return [{ Id: guest.Id, State: 'running', Labels: guest.Config.Labels }];
  };
  docker.listManagedNetworks = async () => [];
  const first = control.handle({ op: 'recover' }, { signal: cancel.signal });
  await entered.promise;
  cancel.abort();
  const second = control.handle({ op: 'recover' });
  hold.resolve();
  await assert.rejects(first, { name: 'AbortError' });
  assert.equal((await second)[0].revalidate, true);
  assert.equal(peak, 1);
  assert.equal(calls, 2);
});

test('an old protected container stays pending without blocking another lease or losing a disk', async () => {
  const { docker, calls, guest } = fixture();
  await docker.createEmulator(input);
  const control = new AgentControl({ agentId: agent, slots: 2, selfContainerId: 'control', ioContainerOverride: 'io' }, docker);
  const other = 'session-002', otherId = '9'.repeat(64);
  guest.State.Status = 'running';
  const original = guest.Config.Entrypoint;
  guest.Config.Entrypoint = ['/start'];
  const plain = { Id: otherId, State: guest.State, Config: { Labels: {
    'remote-device-farm.managed': 'true', 'remote-device-farm.session': other, 'remote-device-farm.agent': agent,
  } }, NetworkSettings: { Networks: { ['rdf-m-' + other]: {} } } };
  const inspect = docker.inspect, attached = [];
  docker.inspect = async id => id === otherId ? plain : inspect(id);
  docker.listManaged = async (_, id) => [guest, plain].map(c => ({ Id: c.Id, State: 'running', Labels: c.Config.Labels }))
    .filter(c => !id || c.Labels['remote-device-farm.session'] === id);
  docker.listManagedNetworks = async () => [];
  docker.ensureNetwork = async () => ({});
  docker.connectAgentToManagement = async name => attached.push(name);
  calls.length = 0;
  const [blocked, ready] = await control.recover();
  assert.equal(blocked.proxyOnly, true);
  assert.equal(blocked.proxyGuard, undefined);
  assert.equal(blocked.networkEnabled, null);
  assert.equal(blocked.revalidate, true);
  assert.equal(blocked.cleanupPending, false);
  assert.equal(ready.containerId, otherId);
  assert.deepEqual(attached, ['rdf-m-' + other]);
  assert.ok(calls.some(c => c.body?.Cmd?.[2] === 'clear' && c.path.includes(helperId)));
  assert.ok(!control.knownContainers.has(session));
  await assert.rejects(control.handle({ op: 'verifyRecovery', sessionId: session, containerId: guestId }), /android_proxy_unavailable/);
  assert.ok(!calls.some(c => c.method === 'DELETE' || c.path.endsWith('/connect')));
  guest.Config.Entrypoint = original;
  const proof = await control.handle({ op: 'verifyRecovery', sessionId: session, containerId: guestId });
  assert.equal(proof.proxyGuard, 'nft-v1');
  assert.equal(attached.at(-1), management);
});

test('one Docker sweep invalidates stale network status without releasing any running guests', async () => {
  const count = 33;
  const sessions = new Map(), guests = [], healthy = [];
  for (let i = 0; i < count; i++) {
    const id = 'session-' + i;
    const containerId = (i + 1).toString(16).padStart(64, '0');
    const gateway = (i + 101).toString(16).padStart(64, '0');
    const labels = { 'remote-device-farm.agent': agent, 'remote-device-farm.session': id };
    sessions.set(id, { sessionId: id, containerId, proxyOnly: true, networkEnabled: true });
    guests.push({ Id: containerId, State: 'running', Labels: { ...labels, [PROXY_ONLY]: gateway } });
    healthy.push({ Id: gateway, State: 'running', Labels: { ...labels, 'remote-device-farm.proxy-gateway': '1' } });
  }
  let helpers = healthy, inspections = 0;
  const control = new AgentControl({ agentId: agent, slots: count }, {
    listManaged: async () => guests,
    request: async (method, path, _, { timeoutMs }) => {
      inspections++;
      assert.equal(method, 'GET');
      assert.ok(timeoutMs <= 3000);
      assert.match(decodeURIComponent(path), /remote-device-farm\.proxy-gateway=1/);
      if (!helpers) throw Error('engine unavailable');
      return helpers;
    },
  });
  const provider = new EmulatorProvider({ control, config: { slots: count } });
  provider.sessions = sessions;
  const target = sessions.get('session-0');
  for (const issue of ['missing', 'id', 'owner', 'other-session', 'exited', 'failure']) {
    helpers = structuredClone(healthy);
    if (issue === 'missing') helpers.shift();
    if (issue === 'id') helpers[0].Id = 'a'.repeat(64);
    if (issue === 'owner') helpers[0].Labels['remote-device-farm.agent'] = 'another';
    if (issue === 'other-session') helpers[0].Labels['remote-device-farm.session'] = 'other';
    if (issue === 'exited') helpers[0].State = 'exited';
    if (issue === 'failure') helpers = null;
    let reply;
    control.androidProxy = async () => new Promise(resolve => { reply = resolve; });
    const slow = provider.changeProxy('session-0', target, { op: 'status' });
    const before = inspections;
    assert.deepEqual(await provider.reconcile(), []);
    assert.equal(inspections, before + 1);
    reply({ configured: true, protocol: 'http' });
    await slow;
    assert.equal(target.networkEnabled, null, issue);
    assert.equal(sessions.get('session-1').networkEnabled, issue === 'failure' ? null : true);
    assert.equal(sessions.size, count);
    helpers = healthy;
    assert.deepEqual(await provider.reconcile(), []);
    assert.equal(target.networkEnabled, null);
    control.androidProxy = async () => ({ configured: true, protocol: 'http' });
    await provider.maintain();
    assert.equal(target.networkEnabled, true);
  }
  for (const guest of guests) delete guest.Labels[PROXY_ONLY];
  const before = inspections;
  await control.inventory();
  assert.equal(inspections, before);
});
