import { isIPv4 } from 'node:net';
import { guardImage } from './guard-worker.mjs';
import { sendProxy } from './exec-input.mjs';
import { execInContainer } from '../emu-console.mjs';
import { MANAGEMENT_INTERFACE, PROXY_INTERFACE, proxyCommand, proxyError } from './policy.mjs';

const LABEL = 'remote-device-farm.proxy-gateway';
export const PROXY_ONLY = 'remote-device-farm.proxy-only';
const NAME = id => 'rdf-gateway-' + id;
const CLI = ['/usr/local/bin/node', '/app/src/proxy-only/control.mjs'];
const TMP = '/run/rdf-proxy';
const ID = /^[a-f0-9]{64}$/;
export const proxyNetwork = id => 'rdf-p-' + id;

function labels(session, agent) {
  if (!/^[a-zA-Z0-9-]{8,64}$/.test(session) || !/^[a-zA-Z0-9_-]{1,64}$/.test(agent)) throw proxyError();
  return { [LABEL]: '1', 'remote-device-farm.session': session, 'remote-device-farm.agent': agent };
}

export function gatewaySpec(image, session, agent) {
  if (!/^sha256:[a-f0-9]{64}$/.test(image)) throw proxyError();
  return {
    Image: image, User: '10001:10001', Labels: labels(session, agent),
    Entrypoint: ['/usr/bin/env', '-i', ...CLI], Cmd: ['serve'],
    HostConfig: {
      NetworkMode: proxyNetwork(session), ReadonlyRootfs: true, CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges:true'], Init: true, PidsLimit: 48,
      Memory: 128 * 1024 ** 2, MemorySwap: 128 * 1024 ** 2, NanoCpus: 500_000_000,
      RestartPolicy: { Name: 'no' }, LogConfig: { Type: 'none' },
      Sysctls: { 'net.ipv4.ip_forward': '0', 'net.ipv4.ip_unprivileged_port_start': '53', 'net.ipv6.conf.all.disable_ipv6': '1' },
      Dns: ['127.0.0.1'], Tmpfs: { [TMP]: 'rw,noexec,nosuid,nodev,size=1m,mode=0700,uid=10001,gid=10001' },
    },
  };
}

async function inspectGateway(docker, session, agent, signal) {
  const expected = labels(session, agent);
  const current = await docker.inspect(NAME(session), { timeoutMs: 5000, signal });
  if (!ID.test(current?.Id) || current.HostConfig?.NetworkMode !== proxyNetwork(session) ||
      Object.entries(expected).some(([k, v]) => current.Config?.Labels?.[k] !== v)) throw proxyError();
  return current;
}

// One bounded inventory per maintenance sweep, independent of the number
// of Android sessions. Never adopt a replacement with a recycled name.
export async function runningGateways(docker, agent, signal) {
  const filters = encodeURIComponent(JSON.stringify({ label: [LABEL + '=1', 'remote-device-farm.agent=' + agent] }));
  const items = await docker.request('GET', '/containers/json?filters=' + filters, undefined, { timeoutMs: 3000, signal });
  return new Map(items.filter(item => ID.test(item?.Id) && item.State === 'running' &&
    item.Labels?.[LABEL] === '1' && item.Labels['remote-device-farm.agent'] === agent)
    .map(item => [item.Id, item.Labels['remote-device-farm.session']]));
}

export async function removeGateway(docker, session, agent) {
  let current;
  try { current = await inspectGateway(docker, session, agent); }
  catch (error) { if (error.statusCode === 404) return; throw error; }
  try { await docker.request('DELETE', '/containers/' + current.Id + '?force=true&v=true', undefined, { timeoutMs: 10000 }); }
  catch (error) { if (error.statusCode !== 404) throw error; }
}

async function command(docker, id, action) {
  const r = await execInContainer(docker, id, [...CLI, action], [], 6000, 512);
  if (r.exitCode !== 0 || r.truncated || r.stderr) throw proxyError();
  const value = JSON.parse(r.stdout);
  if (value.configured === false) return { configured: false, ...(action === 'clear' && {
    epoch: value.epoch, remoteDns: value.remoteDns === true,
  }) };
  if (value.configured === true && ['http', 'socks5'].includes(value.protocol)) {
    return { configured: true, protocol: value.protocol };
  }
  throw proxyError();
}

function confinedGateway(detail) {
  const host = detail.HostConfig;
  return detail.Config?.User === '10001:10001' && host?.Privileged === false &&
    host.ReadonlyRootfs === true && host.CapDrop?.join() === 'ALL' && !host.CapAdd?.length &&
    host.SecurityOpt?.includes('no-new-privileges:true') && host.RestartPolicy?.Name === 'no' &&
    host.Sysctls?.['net.ipv4.ip_forward'] === '0' && host.Sysctls['net.ipv6.conf.all.disable_ipv6'] === '1';
}

async function isolateGateway(docker, id, egress) {
  try { await docker.request('POST', '/containers/' + id + '/kill', undefined, { timeoutMs: 5000 }); }
  catch {
    // If the daemon rejected the stop, isolate this exact helper. Never
    // report success to the user on an ambiguous mutation.
    await docker.request('POST', '/networks/' + egress + '/disconnect',
      { Container: id, Force: false }, { timeoutMs: 5000 }).catch(() => {});
  }
}

export async function gatewayOperation(docker, session, agent, expectedId, request, budget = {}) {
  const params = proxyCommand(request);
  budget.signal?.throwIfAborted();
  const helper = await inspectGateway(docker, session, agent, budget.signal);
  budget.signal?.throwIfAborted();
  if (budget.deadline <= Date.now() || helper.Id !== expectedId || helper.State?.Running !== true) throw proxyError();
  const nets = helper.NetworkSettings?.Networks;
  const egress = 'rdf-e-' + session;
  const confined = nets?.[proxyNetwork(session)] && nets[egress] && Object.keys(nets).length === 2 && confinedGateway(helper);
  if (params.op === 'status') {
    if (!confined) throw proxyError();
    try { return await command(docker, helper.Id, 'status'); } catch { throw proxyError(); }
  }

  // Revoke the old route and every open tunnel BEFORE touching a potentially
  // slow Docker guard. A single-use epoch prevents a late apply after reset.
  let offline = false;
  try {
    const { epoch, remoteDns } = await command(docker, helper.Id, 'clear');
    if (!/^[a-f0-9-]{36}$/.test(epoch)) throw proxyError();
    if (params.op === 'clear') return { configured: false };
    offline = true;
    // A gateway created before an agent upgrade may still forward DNS to a
    // public resolver. It may be cleared, but must never receive a new proxy.
    if (!confined || !remoteDns) throw proxyError();
    budget.signal?.throwIfAborted();
    await budget.verify?.();
    budget.signal?.throwIfAborted();
    if (budget.deadline <= Date.now()) throw proxyError();
    offline = false;
    const result = await sendProxy(docker, helper.Id, CLI, epoch, params.proxy, budget);
    budget.signal?.throwIfAborted();
    return result;
  } catch {
    // If the only failure was verification after an acknowledged reset,
    // the gateway is safely offline and can accept a subsequent retry.
    if (!offline) await isolateGateway(docker, helper.Id, egress);
    throw proxyError();
  }
}

export async function startGateway(docker, session, agent, self, egress) {
  const network = proxyNetwork(session);
  const bridge = await docker.ensureNetwork(network, session, agent, 'proxy');
  if (bridge.Name !== network || !ID.test(bridge.Id) || !bridge.Containers || Object.keys(bridge.Containers).length) throw proxyError();
  const image = await guardImage(docker, self);
  const created = await docker.request('POST', '/containers/create?name=' + NAME(session), gatewaySpec(image, session, agent));
  if (!ID.test(created.Id)) throw proxyError();
  const id = created.Id;
  await docker.request('POST', '/containers/' + id + '/start');
  const current = await inspectGateway(docker, session, agent);
  const ip = current.NetworkSettings?.Networks?.[network]?.IPAddress;
  if (current.Id !== id || current.Image !== image || !isIPv4(ip) ||
      current.NetworkSettings.Networks[network].NetworkID !== bridge.Id ||
      Object.keys(current.NetworkSettings.Networks).length !== 1 || !confinedGateway(current) ||
      (await command(docker, id, 'status')).configured !== false) throw proxyError();
  await docker.request('POST', '/networks/' + encodeURIComponent(egress) + '/connect', { Container: id });
  return { id, ip, network, image };
}

export function configureProtectedEmulator(body, gateway) {
  const args = body.Env.findIndex(item => item.startsWith('RDF_EXTRA_ARGS='));
  if (args < 0 || args !== body.Env.findLastIndex(item => item.startsWith('RDF_EXTRA_ARGS=')) ||
      /(?:^|[=\s])-(?:http-proxy|dns-server)(?=[=\s]|$)/.test(body.Env[args]) ||
      !isIPv4(gateway.ip) || !ID.test(gateway.id)) throw proxyError();
  body.Env[args] += ` -http-proxy http://${gateway.ip}:3128 -dns-server ${gateway.ip}`;
  body.Labels[PROXY_ONLY] = gateway.id;
  body.HostConfig.Dns = ['127.0.0.1'];
  body.HostConfig.Sysctls = { ...body.HostConfig.Sysctls, 'net.ipv6.conf.all.disable_ipv6': '1', 'net.ipv4.ip_forward': '0' };
  // Docker does not guarantee attachment order at creation. Pin both names
  // so an automatically assigned interface cannot claim the management name.
  const endpoints = body.NetworkingConfig.EndpointsConfig;
  const management = endpoints[body.HostConfig.NetworkMode];
  if (!management || endpoints[gateway.network] || Object.keys(endpoints).length !== 1) throw proxyError();
  const ifname = 'com.docker.network.endpoint.ifname';
  management.DriverOpts = { ...management.DriverOpts, [ifname]: MANAGEMENT_INTERFACE };
  endpoints[gateway.network] = { DriverOpts: { [ifname]: PROXY_INTERFACE } };
}
