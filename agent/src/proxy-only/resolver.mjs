import http from 'node:http';
import tls from 'node:tls';
import { once } from 'node:events';
import { proxyError } from './policy.mjs';
import { openTunnel, readPart } from './tunnel.mjs';

const RESOLVER = 'dns.google';
const MAX_DNS = 4096;

// RFC 8484 over the *already connected* tunnel, with ordinary TLS verification.
// A dedicated Agent prevents pooling across policy changes and disallows redials.
async function doh(flow, query) {
  const tunnel = await openTunnel(flow, RESOLVER, 443);
  const channel = flow.track(tls.connect({ socket: tunnel, servername: RESOLVER, rejectUnauthorized: true }));
  await once(channel, 'secureConnect', { signal: flow.signal });
  const agent = new http.Agent({ keepAlive: false });
  agent.createConnection = () => channel;
  try {
    const req = http.request({
      agent, method: 'POST', host: RESOLVER, port: 443, path: '/dns-query', signal: flow.signal,
      headers: { Host: RESOLVER, 'Content-Type': 'application/dns-message', Accept: 'application/dns-message',
        'Content-Length': query.length, Connection: 'close' },
    });
    req.on('error', () => flow.close());
    const response = once(req, 'response', { signal: flow.signal });
    req.end(query);
    const [res] = await response;
    if (res.statusCode !== 200 || res.headers['content-type']?.split(';')[0] !== 'application/dns-message') throw proxyError();
    const chunks = [];
    let size = 0;
    for await (const chunk of res) {
      size += chunk.length;
      if (size > MAX_DNS) throw proxyError();
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  } finally { agent.destroy(); }
}

export async function resolveDns(flow, packet, exchange = doh) {
  if (packet.length < 17 || packet.length > MAX_DNS || (packet[2] & 0xf8) || packet.readUInt16BE(4) !== 1) throw proxyError();
  const response = await exchange(flow, packet);
  if (response.length < 12 || response.length > MAX_DNS || !(response[2] & 0x80) ||
      response.readUInt16BE(0) !== packet.readUInt16BE(0) || flow.signal.aborted) throw proxyError();
  return response;
}

export async function tcpDns(flow, socket) {
  const size = (await readPart(socket, 2)).readUInt16BE(0);
  if (!size || size > MAX_DNS) throw proxyError();
  const response = await resolveDns(flow, await readPart(socket, size));
  const prefix = Buffer.alloc(2);
  prefix.writeUInt16BE(response.length);
  socket.end(Buffer.concat([prefix, response]));
}
