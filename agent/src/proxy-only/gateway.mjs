import net from 'node:net';
import dgram from 'node:dgram';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { validateProxy, proxyError } from './policy.mjs';
import { openTunnel, readPart } from './tunnel.mjs';
import { resolveDns, tcpDns } from './resolver.mjs';
import { ProxyNames } from './proxy-names.mjs';

const MAX_FLOWS = 192;
const HANDSHAKE_MS = 15_000;
const IDLE_MS = 120_000;

// A flow belongs to one generation, including pending handshakes and DNS
// responses. Close synchronously before publishing a different upstream.
class Flow {
  #controller = new AbortController();
  signal = this.#controller.signal;
  #timer = setTimeout(() => this.close(), HANDSHAKE_MS);
  #sockets = new Set();

  constructor(proxy, flows, names) {
    this.proxy = proxy;
    this.names = names;
    this.flows = flows;
    flows.add(this);
  }

  track(socket) {
    socket.on('error', () => this.close());
    if (this.signal.aborted) { socket.destroy(); throw proxyError(); }
    this.#sockets.add(socket);
    return socket;
  }

  relay(a, b) {
    if (this.signal.aborted) throw proxyError();
    clearTimeout(this.#timer);
    for (const socket of [a, b]) {
      socket.setTimeout(IDLE_MS, () => this.close());
      socket.once('close', () => this.close());
    }
    a.pipe(b);
    b.pipe(a);
  }

  close() {
    if (this.signal.aborted) return;
    this.#controller.abort();
    clearTimeout(this.#timer);
    for (const socket of this.#sockets) socket.destroy();
    this.flows.delete(this);
  }
}

// The emulator uses CONNECT for tunnels. Some versions send an absolute
// HTTP/1.x URI on port 80. Never pass local proxy credentials to an origin.
export function parseRequest(bytes, names) {
  const [first, ...headers] = bytes.toString('latin1').split('\r\n');
  const connect = /^CONNECT ([a-z0-9.-]+):([0-9]{1,5}) HTTP\/1\.[01]$/i.exec(first);
  if (connect) return { host: names?.lookup(connect[1]) ?? connect[1], port: Number(connect[2]) };
  const plain = /^([A-Z]+) (http:\/\/[^\s\\#]+|\/[^\s\\#]*) HTTP\/1\.[01]$/.exec(first);
  if (!plain || plain[1] === 'CONNECT') throw proxyError();
  const hosts = headers.filter(h => /^host:/i.test(h));
  if (hosts.length !== 1) throw proxyError();
  const authority = hosts[0].slice(5).trim();
  if (!/^[a-z0-9.-]+(?::\d{1,5})?$/i.test(authority)) throw proxyError();
  const url = new URL(plain[2], 'http://' + authority);
  const declared = new URL('http://' + authority);
  const mapped = names?.lookup(url.hostname);
  if (url.protocol !== 'http:' || url.username || url.password || url.port !== declared.port ||
      (url.hostname !== declared.hostname && mapped !== declared.hostname)) throw proxyError();
  if (mapped) url.hostname = mapped;
  const keep = headers.filter(h => h && !/^(?:proxy-[^:]*|connection|host):/i.test(h));
  if (keep.some(h => !/^[a-z0-9_-]+:[^\r\n\0]*$/i.test(h))) throw proxyError();
  const request = [plain[1] + ' ' + url.pathname + url.search + ' HTTP/1.1', 'Host: ' + url.host,
    ...keep, 'Connection: close', '', ''].join('\r\n');
  return { host: url.hostname, port: Number(url.port || 80), request };
}

async function serveTcp(flow, socket) {
  const { host, port, request } = parseRequest(await readPart(socket), flow.names);
  const destination = await openTunnel(flow, host, port);
  if (flow.signal.aborted) throw proxyError();
  if (request) destination.write(request, 'latin1');
  else socket.write('HTTP/1.1 200 Connection established\r\n\r\n');
  flow.relay(socket, destination);
}

export class ProxyGateway {
  #epoch = randomUUID();
  #flows = new Set();
  #names = new ProxyNames();
  #proxy;
  #listeners = [];

  status() {
    if (!this.#epoch) throw proxyError();
    return this.#proxy ? { configured: true, protocol: this.#proxy.protocol } : { configured: false };
  }

  clear() {
    if (!this.#epoch) throw proxyError();
    this.#proxy = undefined;
    this.#names.clear();
    this.#epoch = randomUUID();
    for (const flow of this.#flows) flow.close();
    return this.#epoch;
  }

  activate(epoch, value) {
    if (!this.#epoch || epoch !== this.#epoch || this.#proxy) throw proxyError();
    this.#proxy = validateProxy(value);
    this.#epoch = randomUUID();
    return this.status();
  }

  #flow() {
    if (!this.#proxy || this.#flows.size >= MAX_FLOWS) return null;
    return new Flow(this.#proxy, this.#flows, this.#names);
  }

  #accept(socket, handler) {
    const flow = this.#flow();
    if (!flow) return socket.destroy();
    socket.once('close', () => flow.close());
    handler(flow, flow.track(socket)).catch(() => flow.close());
  }

  async listen(host, port = 3128, dnsPort = 53) {
    if (!this.#epoch || this.#listeners.length || !net.isIPv4(host)) throw proxyError();
    const proxy = net.createServer(socket => this.#accept(socket, serveTcp));
    const dns = net.createServer(socket => this.#accept(socket, tcpDns));
    const udp = dgram.createSocket('udp4');
    this.#listeners = [proxy, dns, udp];
    udp.on('message', (packet, remote) => {
      const flow = this.#flow();
      if (!flow) return;
      try {
        const response = resolveDns(flow, packet);
        udp.send(response, remote.port, remote.address, () => {});
      } catch { /* Drop malformed queries without forwarding them. */ }
      finally { flow.close(); }
    });
    try {
      await Promise.all([once(proxy.listen(port, host), 'listening'), once(dns.listen(dnsPort, host), 'listening'),
        once(udp.bind(dnsPort, host), 'listening')]);
      for (const server of this.#listeners) server.once('error', () => this.close());
      return proxy.address().port;
    } catch (error) { this.close(); throw error; }
  }

  close() {
    if (!this.#epoch) return;
    this.clear();
    // The control socket can outlive a failed TCP/DNS listener. No new
    // generation can be issued or acknowledged on a permanently closed gateway.
    this.#epoch = null;
    for (const server of this.#listeners) {
      try { server.close(); } catch { /* not yet bound */ }
    }
    this.#listeners = [];
  }
}
