import { fitsFullFrame } from './stream-resolution.mjs';
import { diagnostic } from './diagnostics.mjs';

const HEADER = 20;
const MAX_PACKET = 4 * 1024 * 1024;
const invalid = () => new Error(diagnostic('nvenc.packet'));

// Each child owns its own parser. No part of a previous stream can be reused
// after rotation, fallback or reconnect.
export class NvencPackets {
  constructor(accept, maxSide) {
    this.maxSide = maxSide;
    this.accept = accept;
    this.header = Buffer.alloc(HEADER);
    this.offset = 0;
    this.packet = null;
    this.lastTimestamp = -1;
  }

  push(chunk) {
    let pos = 0;
    while (pos < chunk.length) {
      const target = this.packet?.data ?? this.header;
      const n = Math.min(target.length - this.offset, chunk.length - pos);
      chunk.copy(target, this.offset, pos, pos + n);
      pos += n;
      this.offset += n;
      if (this.offset < target.length) continue;
      this.offset = 0;
      if (!this.packet) {
        const size = target.readUInt32BE(0);
        const width = target.readUInt16BE(4), height = target.readUInt16BE(6);
        const timestamp = Number(target.readBigUInt64BE(8)), costUs = target.readUInt16BE(16), flags = target.readUInt16BE(18);
        if (!size || size > MAX_PACKET || !fitsFullFrame(width, height) ||
            Math.max(width, height) > this.maxSide ||
            width % 2 || height % 2 || flags > 7 || !Number.isSafeInteger(timestamp) ||
            timestamp <= this.lastTimestamp) throw invalid();
        this.packet = { width, height, timestamp, costUs, rotation: flags >> 1, keyframe: Boolean(flags & 1), data: Buffer.allocUnsafe(size) };
      } else {
        const packet = this.packet;
        this.packet = null;
        this.lastTimestamp = packet.timestamp;
        this.accept(packet);
      }
    }
  }
}

// Desktop WebCodecs and RTP already prefix IDRs with the current parameter
// sets. Extract them once, preserving any other Annex B units in order.
export function splitIdr(data) {
  const marker = Buffer.from([0, 0, 1]);
  const params = [], picture = [];
  let sps = false, pps = false, idr = false;
  let pos = data.indexOf(marker);
  if (pos < 0 || pos > 1 || (pos === 1 && data[0] !== 0)) throw invalid();
  let start = 0;
  while (pos >= 0) {
    if (pos + 3 >= data.length || params.length + picture.length >= 256) throw invalid();
    const type = data[pos + 3] & 31;
    const next = data.indexOf(marker, pos + 4);
    const end = next < 0 ? data.length : data[next - 1] === 0 ? next - 1 : next;
    if (type === 7) sps = true;
    if (type === 8) pps = true;
    if (type === 5) idr = true;
    (type === 7 || type === 8 ? params : picture).push(data.subarray(start, end));
    start = end;
    pos = next;
  }
  if (!sps || !pps || !idr || params.reduce((sum, p) => sum + p.length, 0) > 65536) throw invalid();
  return { config: Buffer.concat(params).toString('base64'), data: Buffer.concat(picture) };
}
