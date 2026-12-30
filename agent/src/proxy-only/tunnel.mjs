import net from 'node:net';
import { once } from 'node:events';
import { isProxyAddress, proxyError } from './policy.mjs';

// The socket remains paused during the handshake. Leave any bytes sent
// immediately after the final response for the caller (TLS, SSH, etc.).
export async function readPart(socket, length, limit = 16_384) {
  const end = Buffer.from('\r\n\r\n');
  let buf = Buffer.alloc(0);
  for (;;) {
    const next = socket.read();
    if (next === null) {
      if (socket.destroyed || socket.readableEnded) throw proxyError();
      await waitReadable(socket);
      continue;
    }
    buf = Buffer.concat([buf, next]);
    const split = length ? length : buf.indexOf(end) + end.length;
    if (length ? buf.length >= length : split >= end.length) {
      if (split > limit) throw proxyError();
      if (buf.length > split) socket.unshift(buf.subarray(split));
      return buf.subarray(0, split);
    }
    if (buf.length >= limit) throw proxyError();
  }
}

function waitReadable(socket) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      socket.off('readable', ready);
      socket.off('end', closed);
      socket.off('close', closed);
    };
    const ready = () => { cleanup(); resolve(); };
    const closed = () => { cleanup(); reject(proxyError()); };
    socket.once('readable', ready);
    socket.once('end', closed);
    socket.once('close', closed);
  });
}

function httpAuth(proxy) {
  if (!proxy.username) return '';
  const token = Buffer.from(proxy.username + ':' + proxy.password).toString('base64');
  return 'Proxy-Authorization: Basic ' + token + '\r\n';
}

async function httpConnect(socket, proxy, host, port) {
  const target = host + ':' + port;
  socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${httpAuth(proxy)}\r\n`);
  if (!/^HTTP\/1\.[01] 200(?:[ \r])/.test((await readPart(socket)).toString('latin1'))) throw proxyError();
}

function field(value) {
  const bytes = Buffer.from(value);
  return Buffer.concat([Buffer.from([bytes.length]), bytes]);
}

async function socksConnect(socket, proxy, host, port) {
  const method = proxy.username ? 2 : 0;
  socket.write(Buffer.from([5, 1, method]));
  const hello = await readPart(socket, 2);
  if (hello[0] !== 5 || hello[1] !== method) throw proxyError();
  if (method) {
    socket.write(Buffer.concat([Buffer.from([1]), field(proxy.username), field(proxy.password)]));
    const reply = await readPart(socket, 2);
    if (reply[0] !== 1 || reply[1] !== 0) throw proxyError();
  }
  const address = net.isIPv4(host)
    ? Buffer.from([1, ...host.split('.').map(Number)]) : Buffer.concat([Buffer.from([3]), field(host)]);
  socket.write(Buffer.concat([Buffer.from([5, 1, 0]), address, Buffer.from([port >> 8, port & 255])]));
  const reply = await readPart(socket, 4);
  if (reply[0] !== 5 || reply[1] !== 0 || reply[2] !== 0) throw proxyError();
  const bytes = reply[3] === 1 ? 4 : reply[3] === 4 ? 16 : reply[3] === 3 ? (await readPart(socket, 1))[0] : 0;
  if (!bytes) throw proxyError();
  await readPart(socket, bytes + 2);
}

export function isDestinationName(host) {
  return typeof host === 'string' && host.length <= 253 &&
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/i.test(host);
}

export function validDestination(host, port) {
  return Number.isInteger(port) && port > 0 && port <= 65535 && (isProxyAddress(host) || isDestinationName(host));
}

// The sole outbound dial site. Neither the requested destination nor the
// resolver is ever passed to net.connect. No system proxy, PAC or NO_PROXY.
export async function openTunnel(flow, host, port) {
  const proxy = flow.proxy;
  if (!validDestination(host, port) || !isProxyAddress(proxy.host)) throw proxyError();
  const socket = flow.track(new net.Socket());
  socket.setNoDelay(true);
  socket.connect({ host: proxy.host, port: proxy.port, family: 4 });
  await once(socket, 'connect', { signal: flow.signal });
  if (proxy.protocol === 'http') await httpConnect(socket, proxy, host, port);
  else if (proxy.protocol === 'socks5') await socksConnect(socket, proxy, host, port);
  else throw proxyError();
  return socket;
}
