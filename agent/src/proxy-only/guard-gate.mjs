import { isIPv4 } from 'node:net';
import { isDeepStrictEqual } from 'node:util';
import { execInContainer } from '../emu-console.mjs';
import { proxyError } from './policy.mjs';
import { checkGuard, guardImage } from './guard-worker.mjs';

const ID = /^[0-9a-f]{64}$/;
const GATEWAY_IP = 'remote-device-farm.guard-address';
const PREFIX = ['/bin/sh', '-ec'];
const WAIT = [
  'umask 077',
  'token=$(cat /proc/sys/kernel/random/uuid)',
  'test -n "$token"',
  'printf "%s" "$token" > /rdf-network/nft-nonce',
  'n=0',
  'until test -s /rdf-network/nft-ready && test "$(cat /rdf-network/nft-ready)" = "$token"; do',
  '  n=$((n+1)); test "$n" -lt 600 || exit 1; sleep 0.1',
  'done',
  'umask 022',
  'exec "$@"',
].join('\n');

const PROBE = [
  'n=0',
  'until test -s /rdf-network/nft-nonce; do n=$((n+1)); test "$n" -lt 30 || exit 1; sleep 0.05; done',
  'while read -r key value; do case "$key" in CapEff:) caps=$value;; NoNewPrivs:) nnp=$value;; esac; done < /proc/self/status',
  'test "$caps" = 0000000000000000 && test "$nnp" = 1 || exit 1',
  'token=$(cat /rdf-network/nft-nonce)',
  'if test "$1" = verify; then test "$(cat /rdf-network/nft-ready)" = "$token"; fi',
  'printf "%s %s" "$(readlink /proc/self/ns/net)" "$token"',
].join('\n');

const OPEN = [
  'test "$(readlink /proc/self/ns/net)" = "$1"',
  'test "$(cat /rdf-network/nft-nonce)" = "$2"',
  'umask 077; printf "%s" "$2" > /rdf-network/nft-ready',
].join('\n');

export function gateCommand(body, image, gateway) {
  const cmd = [...(body.Entrypoint ?? image.Config?.Entrypoint ?? []), ...(body.Cmd ?? image.Config?.Cmd ?? [])];
  if (!cmd.length || !cmd.every(part => typeof part === 'string') || !isIPv4(gateway.ip)) throw proxyError();
  body.Entrypoint = [...PREFIX, WAIT, 'rdf-network-gate', ...cmd];
  body.Cmd = [];
  body.Healthcheck = { Test: ['NONE'] };
  body.HostConfig.RestartPolicy = { Name: 'no' };
  body.Labels[GATEWAY_IP] = gateway.ip;
}

// Both checks are mandatory. Never infer a safe setting from an absent or
// differently typed Docker field after an Engine or API upgrade.
export function checkGate(detail, session, agent, id, expected) {
  const host = detail?.HostConfig, config = detail?.Config;
  const networks = detail?.NetworkSettings?.Networks;
  const labels = config?.Labels;
  const management = 'rdf-m-' + session, link = 'rdf-p-' + session;
  const gateway = labels?.['remote-device-farm.proxy-only'];
  if (!ID.test(id) || detail?.Id !== id || !ID.test(gateway) || gateway === id ||
      labels['remote-device-farm.session'] !== session || labels['remote-device-farm.agent'] !== agent ||
      labels['remote-device-farm.managed'] !== 'true' || !isIPv4(labels[GATEWAY_IP]) ||
      host?.NetworkMode !== management || host.Privileged !== false || host.RestartPolicy?.Name !== 'no' ||
      host.CapDrop?.join() !== 'ALL' || host.CapAdd?.length || host.PublishAllPorts !== false ||
      Object.keys(host.PortBindings ?? {}).length || host.SecurityOpt?.includes('no-new-privileges:true') !== true ||
      host.Sysctls?.['net.ipv4.ip_forward'] !== '0' || host.Sysctls['net.ipv6.conf.all.disable_ipv6'] !== '1' ||
      host.Dns?.join() !== '127.0.0.1' || !host.Tmpfs?.['/rdf-network'] ||
      !isDeepStrictEqual(config.Healthcheck?.Test, ['NONE']) ||
      !isDeepStrictEqual(config.Entrypoint?.slice(0, 4), [...PREFIX, WAIT, 'rdf-network-gate']) ||
      !networks?.[management] || !networks[link] || Object.keys(networks).length !== 2) throw proxyError();
  if (expected && (!isDeepStrictEqual(config.Entrypoint, expected.Entrypoint) ||
      labels[GATEWAY_IP] !== expected.Labels[GATEWAY_IP] || gateway !== expected.Labels['remote-device-farm.proxy-only'])) throw proxyError();
  return { management, link, gateway, address: labels[GATEWAY_IP] };
}

async function probe(docker, id, mode) {
  const result = await execInContainer(docker, id, [...PREFIX, PROBE, 'rdf-probe', mode], [], 4000, 256);
  if (result.exitCode !== 0 || result.truncated || result.stderr ||
      !/^net:\[\d+\] [a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(result.stdout)) throw proxyError();
  return result.stdout.split(' ');
}

async function topology(docker, detail, session, agent, expected, signal) {
  const { management, link, gateway, address } = checkGate(detail, session, agent, detail.Id, expected);
  if (detail.State?.Running !== true) throw proxyError();
  const networks = detail.NetworkSettings.Networks;
  for (const [name, purpose] of [[management, 'management'], [link, 'proxy']]) {
    const endpoint = networks[name];
    const bridge = await docker.inspectNetwork(name, { signal, timeoutMs: 4000 });
    docker.validateNetwork(bridge, name, session, agent, purpose);
    const members = bridge.Containers;
    if (bridge.Name !== name || !ID.test(bridge.Id) || bridge.Id !== endpoint.NetworkID ||
        bridge.Internal !== true || bridge.EnableIPv6 !== false || endpoint.Gateway !== '' ||
        endpoint.GlobalIPv6Address !== '' || endpoint.IPv6Gateway !== '' || !isIPv4(endpoint.IPAddress) ||
        members?.[detail.Id]?.IPv4Address?.split('/')[0] !== endpoint.IPAddress ||
        Object.keys(members).length > 2) throw proxyError();
    if (name === link && (expected || members[gateway] || Object.keys(members).length === 2) &&
        members[gateway]?.IPv4Address?.split('/')[0] !== address) throw proxyError();
  }
  return { management: networks[management].IPAddress, proxy: networks[link].IPAddress, gateway: address };
}

export async function sealGuest(docker, detail, session, agent, expected, image, signal) {
  const target = await topology(docker, detail, session, agent, expected, signal);
  const [namespace, token] = await probe(docker, detail.Id, 'install');
  await checkGuard(docker, image, detail.Id, { ...target, namespace }, 'install', agent, signal);
  return async () => {
    const current = await docker.inspect(detail.Id, { timeoutMs: 4000, signal });
    if (current.Id !== detail.Id || !isDeepStrictEqual(target,
      await topology(docker, current, session, agent, expected, signal))) throw proxyError();
    signal?.throwIfAborted();
    const res = await execInContainer(docker, detail.Id, [...PREFIX, OPEN, 'rdf-open', namespace, token], [], 4000, 256);
    if (res.exitCode !== 0 || res.truncated || res.stdout || res.stderr) throw proxyError();
  };
}

export async function verifyGuard(docker, detail, session, agent, self, signal) {
  const target = await topology(docker, detail, session, agent, null, signal);
  const [namespace] = await probe(docker, detail.Id, 'verify');
  await checkGuard(docker, await guardImage(docker, self, signal), detail.Id, { ...target, namespace }, 'verify', agent, signal);
}
