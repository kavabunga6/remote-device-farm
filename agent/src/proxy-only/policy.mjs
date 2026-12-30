import { isIPv4 } from 'node:net';

// This runs in both agent processes and inside the gateway. Only the pinned
// public IP may be dialled. Names would require a separate bootstrap resolver.
export function isProxyAddress(address) {
  if (!isIPv4(address)) return false;
  const [a, b, c] = address.split('.').map(Number);
  return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b < 32) || (a === 192 && (b === 168 ||
      (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113));
}

export function proxyError() {
  return new Error('android_proxy_unavailable');
}

export function validateProxy(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(k => !['protocol', 'host', 'port', 'username', 'password'].includes(k))) throw proxyError();
  const { protocol, host, port, username = '', password = '' } = value;
  if (!['http', 'socks5'].includes(protocol) || !isProxyAddress(host) ||
      !Number.isInteger(port) || port < 1 || port > 65535 ||
      [username, password].some(v => typeof v !== 'string' || Buffer.byteLength(v) > 255 || /[\x00-\x1f\x7f]/.test(v)) ||
      (protocol === 'http' && username.includes(':')) || (!!username !== !!password)) throw proxyError();
  return { protocol, host, port, ...(username && { username, password }) };
}

export const SESSION_GUARD = 'nft-v1';
// Existing emulator images bind ADB and gRPC to eth0.
export const MANAGEMENT_INTERFACE = 'eth0';
export const PROXY_INTERFACE = 'eth1';

export function proxyOptions(profile) {
  if (profile.proxyOnly === undefined && profile.proxy === undefined) return {};
  if (profile.proxyOnly !== true || profile.privileged || profile.quickBoot || profile.snapshots || profile.snapshot) throw proxyError();
  return { proxyOnly: true, proxyGuard: SESSION_GUARD, ...(profile.proxy !== undefined && { proxy: validateProxy(profile.proxy) }) };
}

export function proxyCommand(params) {
  if (params && typeof params === 'object' && !Array.isArray(params)) {
    if (['status', 'clear'].includes(params.op) && Object.keys(params).length === 1) return { op: params.op };
    if (params.op === 'set' && Object.keys(params).length === 2) return { op: 'set', proxy: validateProxy(params.proxy) };
  }
  throw proxyError();
}
