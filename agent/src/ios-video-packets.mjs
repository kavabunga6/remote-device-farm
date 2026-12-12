// Both the capture and the MP4 mux write length-prefixed packets. A large
// keyframe can span many pipe reads. Copy each byte at most once into the
// validated packet, and pass complete packets through without copying.
export async function* videoPackets(stream, packetLength) {
  const header = Buffer.alloc(4);
  let packet, used = 0;
  for await (const chunk of stream) {
    let offset = 0;
    while (offset < chunk.length) {
      if (!packet) {
        if (!used && chunk.length - offset >= header.length) {
          const length = packetLength(chunk.readUInt32BE(offset));
          if (length <= chunk.length - offset) {
            yield chunk.subarray(offset, offset + length);
            offset += length;
            continue;
          }
          packet = Buffer.allocUnsafe(length);
        } else {
          const count = chunk.copy(header, used, offset, offset + header.length - used);
          used += count;
          offset += count;
          if (used < header.length) continue;
          packet = Buffer.allocUnsafe(packetLength(header.readUInt32BE()));
          header.copy(packet);
        }
      }
      const count = chunk.copy(packet, used, offset, offset + packet.length - used);
      used += count;
      offset += count;
      if (used === packet.length) {
        yield packet;
        packet = undefined;
        used = 0;
      }
    }
  }
  if (used) throw Error('Truncated video packet');
}

export function nativeLength(field) {
  const size = field & 0x7fffffff;
  if (!size || size > 8 * 1024 * 1024) throw Error('Invalid simulator video frame');
  return size + 12;
}

export function mp4Length(size) {
  if (size < 8 || size > 8 * 1024 * 1024) throw Error('Invalid MP4 box');
  return size;
}
