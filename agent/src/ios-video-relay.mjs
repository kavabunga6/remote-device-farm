// A successful H.264 read can use a binary WebSocket reply on the existing
// authenticated agent link. The request ID still belongs to the broker RPC.
// All errors, control messages, MP4 reads and legacy peers retain JSON.
export const IOS_BINARY = 'ios-h264-v1';
export const IOS_CHUNK_BYTES = 256 * 1024;
export const IOS_READ_AHEAD = 6;
const magic = Buffer.from('RDF1');
const header = magic.length + 36;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function encodeIosReply(message, result) {
  if (message.action !== 'ios-media-read' || message.params?.transport !== IOS_BINARY || !Buffer.isBuffer(result?.data)) return;
  if (!uuid.test(message.id) || !result.data.length || result.data.length > IOS_CHUNK_BYTES) throw Error('Invalid video reply');
  const packet = Buffer.allocUnsafe(header + result.data.length);
  magic.copy(packet);
  packet.write(message.id, magic.length, 36, 'latin1');
  result.data.copy(packet, header);
  return packet;
}

export function decodeIosReply(packet) {
  if (packet.length <= header || packet.length > header + IOS_CHUNK_BYTES || !packet.subarray(0, magic.length).equals(magic)) return;
  const id = packet.toString('latin1', magic.length, header);
  if (!uuid.test(id)) return;
  return { id, data: packet.subarray(header) };
}
