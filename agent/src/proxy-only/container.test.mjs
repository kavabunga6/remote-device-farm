import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentControl } from '../agent-control.mjs';
import { EmulatorProvider } from '../providers/emulator.mjs';
import { DockerClient } from '../docker.mjs';
import { validateControlRequest } from '../control-ipc.mjs';
import { ensureSessionAttachments, sessionAttachments } from '../session-recovery.mjs';
import { gatewayOperation, gatewaySpec, PROXY_ONLY, proxyNetwork, removeGateway } from './container.mjs';

const session = 'session-001', agent = 'agent-1';
const guestId = 'c'.repeat(64), helperId = 'd'.repeat(64), execId = 'e'.repeat(64);
const image = 'sha256:' + 'b'.repeat(64);
const management = 'rdf-m-' + session, egress = 'rdf-e-' + session, link = proxyNetwork(session);
const ip = '172.26.0.2';
const proxy = { protocol: 'socks5', host: '8.8.8.8', port: 1080, username: 'test-user', password: 'secret-for-test' };
const input = {
  sessionId: session, agentId: agent, selfContainerId: 'io', controlContainerId: 'control',
  profile: { proxyOnly: true, image: 'example/android:1', cpu: 2, memoryMb: 4096, diskGb: 8, emulatorParams: '' },
  adbPublicKey: 'public-key',
};

function stdout(data) {
  const body = Buffer.from(JSON.stringify(data));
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

function fixture() {
  const docker = new DockerClient('/unused');
  const calls = [];
  const state = { configured: false };
  const helper = { Id: helperId, Config: { Labels: gatewaySpec(image, session, agent).Labels },
    HostConfig: { NetworkMode: link }, State: { Running: true },
    NetworkSettings: { Networks: { [link]: { IPAddress: ip } } } };
  const bridge = {
    Internal: true, Driver: 'bridge', EnableIPv6: false, Containers: {},
    Options: { 'com.docker.network.bridge.gateway_mode_ipv4': 'isolated', 'com.docker.network.bridge.enable_icc': 'true' },
    Labels: { 'remote-device-farm.agent': agent, 'remote-device-farm.session': session,
      'remote-device-farm.purpose': 'proxy', 'remote-device-farm.managed': 'true' },
  };
  const guest = { Id: guestId, NetworkSettings: { Networks: {} } };
  const epoch = randomUUID();
  let action;
  docker.ensureSessionNetworks = async () => ({ management, egress });
  docker.inspectNetwork = async name => {
    if (name === link) return bridge;
    throw Object.assign(new Error('404'), { statusCode: 404 });
  };
  docker.inspect = async id => {
    if (id === 'control') return { Image: image };
    if (id === guestId) return guest;
    if (id === 'rdf-gateway-' + session) return helper;
    throw new Error('unexpected inspect');
  };
  docker.requestRaw = async () => stdout(action === 'clear' ? { configured: false, epoch } : state);
  docker.request = async (method, path, body) => {
    calls.push({ method, path, body });
    if (path === '/images/' + encodeURIComponent(image) + '/json') return { Id: image, Config: { Labels: { 'remote-device-farm.proxy-gateway': '1' } } };
    if (path.startsWith('/images/')) return { Config: { Labels: { 'remote-device-farm.contract': 'emulator-v1' } } };
    if (path.startsWith('/containers/create?name=rdf-gateway-')) return { Id: helperId };
    if (path.startsWith('/containers/create?name=rdf-')) {
      guest.Config = body;
      guest.NetworkSettings.Networks = structuredClone(body.NetworkingConfig.EndpointsConfig);
      return { Id: guestId };
    }
    if (path === '/networks/' + egress + '/connect') helper.NetworkSettings.Networks[egress] = {};
    if (path.endsWith('/exec')) { action = body.Cmd[2]; return { Id: execId }; }
    if (path === '/exec/' + execId + '/json') return { Running: false, ExitCode: 0 };
    if (path.startsWith('/containers/json?')) return [];
    return {};
  };
  return { docker, calls, state, bridge, helper, guest };
}

test('a protected launch has no direct route at any step, even with no proxy selected', async () => {
  const { docker, calls, guest } = fixture();
  await docker.createEmulator(input);
  const created = calls.filter(c => c.path.startsWith('/containers/create'));
  assert.equal(created.length, 2);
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

test('a set cancelled while waiting on a lock or inspect cannot open an outbound connection', async () => {
  for (const step of ['expired', 'lock', 'container', 'bridge', 'helper', 'clear', 'exec']) {
    const { docker, calls, guest, helper, bridge } = fixture();
    const abort = new AbortController();
    const control = Object.assign(Object.create(AgentControl.prototype), {
      docker, config: { agentId: agent }, sessionLocks: new Map(),
      runningContainerId: async () => guestId,
    });
    const cancelAt = stage => { if (step === stage) abort.abort(); };
    helper.NetworkSettings.Networks[egress] = {};
    guest.Config = { Labels: { [PROXY_ONLY]: helperId, 'remote-device-farm.agent': agent, 'remote-device-farm.session': session } };
    guest.NetworkSettings.Networks = { [management]: {}, [link]: {} };
    bridge.Containers = { [guestId]: {}, [helperId]: {} };
    const inspect = docker.inspect, request = docker.request, raw = docker.requestRaw;
    docker.inspect = async id => { cancelAt(id === guestId ? 'container' : 'helper'); return inspect(id); };
    docker.inspectNetwork = async () => { cancelAt('bridge'); return bridge; };
    docker.requestRaw = async (...args) => { cancelAt('clear'); return raw(...args); };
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
    if (!['clear', 'exec'].includes(step)) assert.deepEqual(calls, [], step);
    else assert.equal(calls.at(-1)?.path, '/containers/' + helperId + '/kill');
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
