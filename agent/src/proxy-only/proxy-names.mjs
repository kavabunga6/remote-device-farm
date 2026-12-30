import { randomInt } from 'node:crypto';

// Both proxies resolve the name at CONNECT. Give Android a short-lived handle
// from 198.18.0.0/15, which is already forbidden as an upstream IP.
const ADDRESSES = 2 * 256 * 254;
const MAX_NAMES = 8192;
const KEEP_MS = 300_000; // Allow time for clients that cache beyond the DNS TTL.

export class ProxyNames {
  #first = randomInt(ADDRESSES);
  #issued = 0;
  #byName = new Map();
  #byAddress = new Map();

  clear() {
    this.#byName.clear();
    this.#byAddress.clear();
    // Never reassign a cached address to another site, even after a proxy change.
  }

  lookup(ip) {
    const entry = this.#byAddress.get(ip);
    if (entry && entry.until > performance.now()) return entry.name;
  }

  address(name) {
    const now = performance.now();
    for (const [key, entry] of this.#byName) {
      if (entry.until > now) break;
      this.#byName.delete(key);
      this.#byAddress.delete(entry.ip);
    }
    let entry = this.#byName.get(name);
    if (entry) {
      this.#byName.delete(name); // move renewed entries to the end of the expiry queue
    } else {
      if (this.#byName.size >= MAX_NAMES || this.#issued >= ADDRESSES) return;
      const n = (this.#first + this.#issued++) % ADDRESSES;
      const subnet = Math.floor(n / 254);
      const ip = '198.' + (18 + (subnet >> 8)) + '.' + (subnet & 255) + '.' + (1 + n % 254);
      entry = { name, ip };
      this.#byAddress.set(ip, entry);
    }
    entry.until = now + KEEP_MS;
    this.#byName.set(name, entry);
    return entry.ip;
  }
}
