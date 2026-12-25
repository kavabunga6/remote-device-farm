// RDFV + flags + timestamp (unsigned microseconds, BE) + session UUID +
// optional generation UUID + one encoded access unit. Config stays JSON.
export const VIDEO_PROTOCOL = 'rdf.video.v1';
const MAGIC = 0x52444656, HEADER = 49, LIMIT = 9_000_000;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const wire = new WeakMap();

export function encodeVideoFrame(event) {
  if (event.type !== 'video-frame') return;
  const cached = wire.get(event);
  if (cached) return cached;
  const { sessionId, generation, timestamp, keyframe, codec, data } = event;
  if (typeof sessionId !== 'string' || !uuid.test(sessionId) ||
      (generation !== undefined && (typeof generation !== 'string' || !uuid.test(generation))) ||
      typeof keyframe !== 'boolean' || !Number.isSafeInteger(timestamp) || timestamp < 0 ||
      (codec !== undefined && codec !== 'h264' && codec !== 'vp8')) return;
  const payload = Buffer.isBuffer(data) ? data :
    typeof data === 'string' && data.length <= 12_000_000 && data.length % 4 === 0 &&
      /^[A-Za-z0-9+/]+={0,2}$/.test(data) ? Buffer.from(data, 'base64') : undefined;
  if (!payload?.length || payload.length > LIMIT) return;
  const offset = generation ? HEADER + 36 : HEADER;
  const packet = Buffer.allocUnsafe(offset + payload.length);
  packet.writeUInt32BE(MAGIC);
  packet[4] = (keyframe ? 1 : 0) | (codec === 'vp8' ? 2 : 0) | (generation ? 4 : 0);
  packet.writeBigUInt64BE(BigInt(timestamp), 5);
  packet.write(sessionId, 13, 36, 'latin1');
  if (generation) packet.write(generation, HEADER, 36, 'latin1');
  payload.copy(packet, offset);
  return packet;
}

export function decodeVideoFrame(packet) {
  if (packet.length <= HEADER || packet.readUInt32BE() !== MAGIC || packet[4] > 7) return;
  const flags = packet[4], offset = flags & 4 ? HEADER + 36 : HEADER;
  if (packet.length <= offset || packet.length - offset > LIMIT) return;
  const sessionId = packet.toString('latin1', 13, HEADER);
  const generation = flags & 4 ? packet.toString('latin1', HEADER, offset) : undefined;
  const timestamp = Number(packet.readBigUInt64BE(5));
  if (!uuid.test(sessionId) || (generation !== undefined && !uuid.test(generation)) || !Number.isSafeInteger(timestamp)) return;
  const frame = Object.freeze({ type: 'video-frame', sessionId, generation, timestamp, keyframe: Boolean(flags & 1),
    codec: flags & 2 ? 'vp8' : 'h264', data: packet.subarray(offset) });
  // Forward the same validated packet to binary viewers without copying video.
  wire.set(frame, packet);
  return frame;
}

export function legacyVideoJson(event) {
  return JSON.stringify(event.type === 'video-frame' && Buffer.isBuffer(event.data)
    ? { ...event, data: event.data.toString('base64') } : event);
}
