import { proxyError } from './policy.mjs';
import { isDestinationName, readPart } from './tunnel.mjs';

const MAX_DNS = 4096;
const TTL_SECONDS = 15;

// One uncompressed IN question. Accept one EDNS OPT, but never echo client
// options (such as subnet information) or copy bytes into a CONNECT request.
function question(packet) {
  if (packet.readUInt32BE(6) !== 0 || packet.readUInt16BE(10) > 1) throw proxyError();
  const labels = [];
  let pos = 12;
  while (packet[pos]) {
    const len = packet[pos++];
    if (len > 63 || pos + len > 266) throw proxyError();
    const label = packet.toString('latin1', pos, pos + len);
    if (!/^[a-z0-9_-]+$/i.test(label)) throw proxyError();
    labels.push(label);
    pos += len;
  }
  const end = pos + 5;
  if (packet.length < end || packet.readUInt16BE(pos + 3) !== 1) throw proxyError();
  const edns = packet[11] === 1;
  if (edns) {
    if (packet.length < end + 11 || packet[end] !== 0 || packet.readUInt16BE(end + 1) !== 41 ||
        packet[end + 6] !== 0 || packet.length !== end + 11 + packet.readUInt16BE(end + 9)) throw proxyError();
  } else if (packet.length !== end) throw proxyError();
  return { name: labels.join('.').toLowerCase(), type: packet.readUInt16BE(pos + 1), end, edns };
}

// Never forward a DNS packet. A failed or unsupported query stays local
// regardless of the protocol or authentication used by the upstream.
export function resolveDns(flow, packet) {
  if (flow.signal.aborted || !['http', 'socks5'].includes(flow.proxy.protocol) ||
      packet.length < 17 || packet.length > MAX_DNS || (packet[2] & 0xf8) ||
      packet.readUInt16BE(4) !== 1) throw proxyError();
  const { name, type, end, edns } = question(packet);
  // The emulator has an IPv4-only gateway. AAAA, HTTPS and other record
  // types must not trigger a second, external resolver.
  const eligible = type === 1 && isDestinationName(name);
  const ip = eligible && flow.names.address(name);
  const response = Buffer.alloc(end + (ip ? 16 : 0) + (edns ? 11 : 0));
  packet.copy(response, 0, 0, end);
  response[2] = 0x80 | (packet[2] & 1); // QR, preserve RD
  response[3] = 0x80 | (packet[3] & 0x10) | (eligible && !ip ? 2 : 0); // RA, CD, SERVFAIL if full
  if (ip) {
    response[7] = 1;
    response.set([0xc0, 12, 0, 1, 0, 1, 0, 0, 0, TTL_SECONDS, 0, 4, ...ip.split('.').map(Number)], end);
  }
  if (edns) response.set([0, 0, 41, 16, 0, 0, 0, packet[end + 7] & 0x80, 0, 0, 0], response.length - 11);
  return response;
}

export async function tcpDns(flow, socket) {
  const size = (await readPart(socket, 2)).readUInt16BE(0);
  if (!size || size > MAX_DNS) throw proxyError();
  const response = resolveDns(flow, await readPart(socket, size));
  const prefix = Buffer.alloc(2);
  prefix.writeUInt16BE(response.length);
  socket.end(Buffer.concat([prefix, response]));
}
