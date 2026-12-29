import { agentMessage } from './messages.mjs';

export const MAX_PACKET_BYTES = 16 * 1024 * 1024;
const MAX_BUFFER_BYTES = 32 * 1024 * 1024;
const MAX_READ_AHEAD = 256 * 1024;
const EMPTY = Buffer.alloc(0);

/** Ordered reads over scrcpy's TCP sockets. A complete packet in one chunk needs no copy. */
export class SocketReader {
  #bytes = EMPTY;
  #start = 0;
  #end = 0;

  constructor(socket, maxBufferBytes = MAX_BUFFER_BYTES) {
    this.socket = socket;
    this.maxBufferBytes = maxBufferBytes;
    this.waiting = [];
    this.ended = false;
    this.error = null;
    socket.on('data', data => this.#append(data));
    socket.on('close', () => { this.ended = true; this.flush(); });
    socket.on('error', error => { this.error = error; this.ended = true; this.flush(); });
  }

  dispose() {
    this.ended = true;
    this.#bytes = EMPTY;
    this.#start = this.#end = 0;
    this.flush();
    if (!this.socket.destroyed) this.socket.destroy();
  }

  #append(data) {
    if (this.ended || !data.length) return;
    const pending = this.#end - this.#start;
    const needed = pending + data.length;
    if (needed > this.maxBufferBytes) {
      this.socket.destroy(new Error(agentMessage('agent.802d346781b7')));
      return;
    }
    if (!pending) {
      this.#bytes = data;
      this.#end = data.length;
    } else {
      if (this.#end + data.length > this.#bytes.length) {
        // Reserve a small packet once. A large declared length alone must not
        // reserve megabytes until enough fragments have actually arrived.
        const growth = pending * 2;
        const requested = this.waiting[0]?.length ?? growth;
        const reserve = Math.min(requested, Math.max(MAX_READ_AHEAD, growth));
        const capacity = Math.min(this.maxBufferBytes, Math.max(needed, reserve));
        const bytes = Buffer.alloc(capacity);
        this.#bytes.copy(bytes, 0, this.#start, this.#end);
        this.#bytes = bytes;
        this.#start = 0;
        this.#end = pending;
      }
      data.copy(this.#bytes, this.#end);
      this.#end += data.length;
    }
    this.flush();
  }

  flush() {
    while (this.waiting.length) {
      const { length, resolve, reject } = this.waiting[0];
      if (this.#end - this.#start >= length) {
        this.waiting.shift();
        // Returned slices can outlive subsequent reads. Never overwrite consumed bytes.
        const value = this.#bytes.subarray(this.#start, this.#start + length);
        this.#start += length;
        if (this.#start === this.#end) {
          this.#bytes = EMPTY;
          this.#start = this.#end = 0;
        }
        resolve(value);
      } else if (this.ended) {
        this.waiting.shift();
        reject(this.error || new Error(agentMessage('agent.91b23cf76718')));
      } else break;
    }
  }

  read(length) {
    if (!Number.isInteger(length) || length < 0 || length > MAX_PACKET_BYTES || length > this.maxBufferBytes) {
      throw new Error(agentMessage('agent.b437662d8b65'));
    }
    return new Promise((resolve, reject) => {
      this.waiting.push({ length, resolve, reject });
      this.flush();
    });
  }
}
