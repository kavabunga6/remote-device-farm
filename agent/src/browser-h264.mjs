const FRAME_LIMIT = 2 * 1024 * 1024;
const QUEUE_LIMIT = 4 * 1024 * 1024;
const prefix = Buffer.from([0, 0, 0, 1]);
const invalid = () => new Error('browser_invalid_h264');

// AUD-delimited Annex B only. No slice-header guessing or JPEG fallback.
export class BrowserH264Parser {
  constructor({ onConfig, onFrame }) {
    Object.assign(this, { onConfig, onFrame, buffer: Buffer.alloc(0), scan: 0,
      nals: [], size: 0, vcl: false, keyframe: false, aud: false });
  }

  push(chunk) {
    if (!(chunk instanceof Uint8Array) || this.buffer.length + chunk.length + this.size > QUEUE_LIMIT) throw invalid();
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (let i = this.scan; i + 2 < this.buffer.length; i++) {
      if (this.buffer[i] || this.buffer[i + 1]) continue;
      const length = this.buffer[i + 2] === 1 ? 3 :
        this.buffer[i + 2] === 0 && this.buffer[i + 3] === 1 ? 4 : 0;
      if (!length) continue;
      if (this.prefixLength === undefined) {
        if (i !== 0) throw invalid();
        this.prefixLength = length;
        i += length - 1;
        continue;
      }
      this.nal(this.buffer.subarray(this.prefixLength, i));
      this.buffer = this.buffer.subarray(i);
      this.prefixLength = length;
      i = length - 1;
    }
    this.scan = Math.max(this.prefixLength ?? 0, this.buffer.length - 3);
    if ((this.prefixLength === undefined && this.buffer.length > 4) || this.buffer.length + this.size > FRAME_LIMIT) throw invalid();
  }

  nal(bytes) {
    // Annex B permits trailing_zero_8bits between NAL units.
    while (bytes.length && bytes.at(-1) === 0) bytes = bytes.subarray(0, -1);
    const type = bytes[0] & 31;
    if (bytes.length < 2 || bytes[0] & 128 || ![1, 5, 6, 7, 8, 9, 10, 11, 12].includes(type)) throw invalid();
    if (type === 7 && bytes.length < 4) throw invalid();
    if ((type === 7 || type === 8) && bytes.length > 65536) throw invalid();
    if (type === 9) {
      this.flush();
      this.aud = true;
    } else if (!this.aud) throw invalid();
    const nal = Buffer.concat([prefix, bytes]);
    if (type === 7 || type === 8) {
      if (this.vcl) throw invalid();
      const key = type === 7 ? 'sps' : 'pps';
      if (!this[key]?.equals(nal)) { this[key] = nal; this.changed = true; }
    }
    if (type === 1 || type === 5) {
      if (!this.sps || !this.pps) throw invalid();
      if (this.vcl && this.keyframe !== (type === 5)) throw invalid();
      if (this.changed) {
        this.onConfig(Buffer.concat([this.sps, this.pps]));
        this.changed = false;
      }
      this.vcl = true;
      this.keyframe ||= type === 5;
    }
    this.size += nal.length;
    if (this.size > FRAME_LIMIT || this.nals.length >= 4096) throw invalid();
    this.nals.push(nal);
  }

  flush() {
    if (this.vcl) this.onFrame({ data: Buffer.concat(this.nals, this.size), keyframe: this.keyframe });
    this.nals = [];
    this.size = 0;
    this.vcl = false;
    this.keyframe = false;
  }

  end() {
    if (this.buffer.length) {
      if (this.prefixLength === undefined || this.buffer.length <= this.prefixLength) throw invalid();
      this.nal(this.buffer.subarray(this.prefixLength));
    }
    this.flush();
    this.buffer = Buffer.alloc(0);
    this.scan = 0;
    this.prefixLength = undefined;
  }
}
