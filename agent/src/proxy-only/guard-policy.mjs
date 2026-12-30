import { isIPv4 } from 'node:net';
import { isDeepStrictEqual } from 'node:util';
import { MANAGEMENT_AGENT_MAC } from '../network-policy.mjs';
import { MANAGEMENT_INTERFACE, PROXY_INTERFACE, proxyError } from './policy.mjs';

const table = { family: 'inet', name: 'rdf_session' };
const base = { family: table.family, table: table.name };
const chain = name => ({ ...base, name, type: 'filter', hook: name, prio: -190, policy: 'drop' });
const accept = (name, ...matches) => ({ rule: { ...base, chain: name, expr: [...matches, { accept: null }] } });
const match = (left, right, op = '==') => ({ match: { op, left, right } });
const net = (direction, name) => match({ meta: { key: direction + 'ifname' } }, name);
const addr = (field, ip) => match({ payload: { protocol: 'ip', field } }, ip);
const reply = [
  match({ ct: { key: 'direction' } }, 'reply'),
  match({ ct: { key: 'state' } }, 'established', 'in'),
];

// The helper joins the already running gate. Refuse even to write a table
// unless the kernel sees that exact namespace, both interfaces and no exit.
export function guardRules(target, actual, mode = 'verify') {
  const { namespace, management, proxy, gateway } = target;
  if (!/^net:\[\d+\]$/.test(namespace) || namespace !== actual.namespace ||
      actual.forward !== '0' || actual.ipv6Disabled !== '1' ||
      ![management, proxy, gateway].every(ip => isIPv4(ip) && !/^(?:0|127|169\.254|22[4-9]|23\d|24\d|25\d)\./.test(ip)) ||
      new Set([management, proxy, gateway]).size !== 3) throw proxyError();

  const addresses = Object.entries(actual.interfaces).flatMap(([name, list]) =>
    list.map(a => ({ ...a, name })));
  const iface = ip => addresses.find(a => a.family === 'IPv4' && !a.internal && a.address === ip)?.name;
  const m = iface(management), p = iface(proxy);
  // Check the kernel's assignments before releasing the boot gate. Recovery
  // still verifies the exact installed rules on older, already running leases.
  if (mode === 'install' && (m !== MANAGEMENT_INTERFACE || p !== PROXY_INTERFACE)) throw proxyError();
  if (!m || !p || m === p || ![m, p].every(name => /^[a-zA-Z0-9_.-]{1,15}$/.test(name) && name !== 'lo') ||
      addresses.length !== 3 || !addresses.some(a => a.name === 'lo' && a.internal && a.address === '127.0.0.1')) throw proxyError();
  const routes = actual.routes.trim().split('\n').slice(1).map(row => row.trim().split(/\s+/));
  if (routes.length !== 2 || ![m, p].every(name => routes.some(([dev, dest, via, flags]) =>
    dev === name && /^[0-9a-f]{8}$/i.test(dest) && dest !== '00000000' && via === '00000000' && flags === '0001'))) throw proxyError();

  // OUTPUT runs after conntrack (-200) but before Docker's DNS DNAT (-100).
  // In particular, 127.0.0.11 is not covered by the loopback exception.
  const local = [addr('saddr', '127.0.0.1'), addr('daddr', '127.0.0.1')];
  const toGateway = (protocol, port) => accept('output', net('o', p), addr('saddr', proxy), addr('daddr', gateway),
    match({ payload: { protocol, field: 'dport' } }, port));
  return [
    { table }, { chain: chain('input') }, { chain: chain('output') }, { chain: chain('forward') },
    accept('input', net('i', 'lo'), ...local),
    accept('input', net('i', m), match({ payload: { protocol: 'ether', field: 'saddr' } }, MANAGEMENT_AGENT_MAC), addr('daddr', management)),
    accept('input', net('i', p), addr('saddr', gateway), addr('daddr', proxy), ...reply),
    accept('output', net('o', 'lo'), ...local),
    accept('output', net('o', m), addr('saddr', management), ...reply),
    toGateway('tcp', 3128), toGateway('udp', 53), toGateway('tcp', 53),
  ];
}

export function verifyRules(expected, result) {
  const rows = result?.nftables;
  if (!Array.isArray(rows) || rows[0]?.metainfo?.json_schema_version !== 1) throw proxyError();
  const rules = rows.slice(1).map(row => {
    const [kind] = Object.keys(row);
    if (Object.keys(row).length !== 1 || !['table', 'chain', 'rule'].includes(kind)) throw proxyError();
    const { handle, ...body } = row[kind];
    return { [kind]: body };
  });
  if (!isDeepStrictEqual(expected, rules)) throw proxyError();
}
