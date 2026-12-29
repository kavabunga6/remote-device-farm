// Run on a disposable Linux CI runner after building the agent image. Two
// internal bridges, no published ports, host mounts, KVM or Android process.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DockerClient, sessionNetworks } from '../../agent/src/docker.mjs';
import { execInContainer } from '../../agent/src/emu-console.mjs';
import { configureProtectedEmulator, proxyNetwork } from '../../agent/src/proxy-only/container.mjs';
import { checkGate, gateCommand, sealGuest, verifyGuard } from '../../agent/src/proxy-only/guard-gate.mjs';
import { guardImage } from '../../agent/src/proxy-only/guard-worker.mjs';

const docker = new DockerClient('/var/run/docker.sock');
const agent = 'guard-ci-' + randomUUID();
const session = randomUUID();
const { management } = sessionNetworks(session);
const link = proxyNetwork(session);
const containers = [], networks = [];
const image = (await docker.request('GET', '/images/rdf-agent-ci/json')).Id;
assert.match(image, /^sha256:[a-f0-9]{64}$/);

function spec(network, entrypoint) {
  return {
    Image: image, Entrypoint: entrypoint, Cmd: [], Env: ['RDF_EXTRA_ARGS='],
    Labels: { 'remote-device-farm.agent': agent, 'remote-device-farm.session': session, 'remote-device-farm.managed': 'true' },
    NetworkingConfig: { EndpointsConfig: { [network]: {} } },
    HostConfig: {
      NetworkMode: network, ReadonlyRootfs: true, CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges:true'],
      PidsLimit: 64, Memory: 192 * 1024 ** 2,
      Tmpfs: { '/rdf-network': 'rw,noexec,nosuid,nodev,size=1m,mode=0700' },
      Sysctls: { 'net.ipv4.ip_unprivileged_port_start': '53' },
    },
  };
}

async function start(body, beforeStart) {
  const { Id } = await docker.request('POST', '/containers/create', body);
  assert.match(Id, /^[a-f0-9]{64}$/);
  containers.push(Id);
  const created = await docker.inspect(Id);
  assert.equal(created.Config.Labels['remote-device-farm.agent'], agent);
  beforeStart?.(created, Id);
  await docker.request('POST', '/containers/' + Id + '/start');
  return docker.inspect(Id);
}

// A reachable control port proves that the later timeout is caused by the
// policy, not by a failed listener. No public names or addresses are used.
const listen = `
  const net = require('node:net');
  for (const port of [53, 3128, 8080]) net.createServer(s => s.end('ok')).listen(port, '0.0.0.0');
  const dns = require('node:dgram').createSocket('udp4');
  dns.on('message', (_, peer) => dns.send('ok', peer.port, peer.address));
  dns.bind(53, '0.0.0.0');
`;
const probe = `
  const host = process.argv[1];
  function tcp(port) {
    return new Promise(resolve => {
      const sock = require('node:net').connect({ host, port });
      const done = v => { sock.destroy(); resolve(v); };
      sock.on('data', data => done(String(data) === 'ok'));
      sock.on('error', () => done(false));
      sock.setTimeout(800, () => done(false));
    });
  }
  function udp() {
    return new Promise(resolve => {
      const sock = require('node:dgram').createSocket('udp4');
      const timer = setTimeout(() => { sock.close(); resolve(false); }, 800);
      sock.once('message', data => { clearTimeout(timer); sock.close(); resolve(String(data) === 'ok'); });
      sock.send('ping', 53, host);
    });
  }
  Promise.all([tcp(53), udp(), tcp(3128), tcp(8080)]).then(values => console.log(JSON.stringify(values)));
`;

try {
  for (const [name, purpose] of [[management, 'management'], [link, 'proxy']]) {
    const bridge = await docker.ensureNetwork(name, session, agent, purpose);
    assert.match(bridge.Id, /^[a-f0-9]{64}$/);
    networks.push(bridge.Id);
    assert.equal(bridge.Internal, true);
  }
  const peer = await start(spec(link, ['node', '-e', listen]));
  assert.equal(await guardImage(docker, peer.Id), image);
  const gateway = { id: peer.Id, ip: peer.NetworkSettings.Networks[link].IPAddress, network: link };
  const body = spec(management, ['/bin/sleep', '75']);
  configureProtectedEmulator(body, gateway);
  gateCommand(body, {}, gateway);
  const guest = await start(body, (row, id) => checkGate(row, session, agent, id, body));
  const ports = async () => {
    const reply = await execInContainer(docker, guest.Id, ['node', '-e', probe, gateway.ip], [], 5000, 2048);
    assert.equal(reply.exitCode, 0, reply.stderr);
    return JSON.parse(reply.stdout);
  };
  assert.deepEqual(await ports(), [true, true, true, true]);
  const release = await sealGuest(docker, guest, session, agent, body, image);
  assert.deepEqual(await ports(), [true, true, true, false]);
  await release();
  await verifyGuard(docker, await docker.inspect(guest.Id), session, agent, peer.Id);
  assert.deepEqual(await ports(), [true, true, true, false]);
  console.log('Verified the boot gate, DNS, gateway, blocked extra TCP port and reconnect on ' + docker.apiPrefix);
} finally {
  const errors = [];
  for (const id of containers.reverse()) {
    await docker.request('DELETE', '/containers/' + id + '?force=true&v=false').catch(error => errors.push(error));
  }
  for (const id of networks.reverse()) {
    await docker.request('DELETE', '/networks/' + id).catch(error => errors.push(error));
  }
  if (errors.length) throw new AggregateError(errors, 'Guard test cleanup failed');
}
