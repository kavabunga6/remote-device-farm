const tiers = [2400, 1920, 1600, 1280, 960, 720];
const pixelLimit = 1080 * 2400;
const budgetUs = 1_000_000 / 60;
const windowFrames = 36;
const remembered = new Map();
const ttlMs = 10 * 60_000;

export function isStreamMaxSize(value) {
  return value === 0 || tiers.includes(value);
}

// Fit the display into a landscape or portrait SD box. scrcpy aligns its
// longest edge to 8. Without a trusted shape, use only the long-edge limit.
export function sdStreamSide({ width, height } = {}) {
  const maxLong = 848, maxShort = 480;
  if (![width, height].every(value => Number.isSafeInteger(value) && value > 0)) return maxLong;
  const long = Math.max(width, height), short = Math.min(width, height);
  if (long <= maxLong && short <= maxShort) return long;
  return Math.floor(Math.min(maxLong, long * maxShort / short) / 8) * 8;
}

export function fitsFullFrame(width, height) {
  return Number.isInteger(width) && Number.isInteger(height) && width >= 2 && height >= 2 &&
    Math.max(width, height) <= tiers[0] && width * height <= pixelLimit;
}

// The cap is applied to the framebuffer request, never to the Android display.
// Keep the native size even if it is between two steps, e.g. 2340 or 1440.
function initialSide(long, short, limit) {
  const preferred = Math.min(long, limit || long);
  const safe = side => fitsFullFrame(side, Math.ceil(short * side / long));
  return safe(preferred) ? preferred : tiers.find(side => side < preferred && safe(side));
}

// One controller per NVENC capture. A bounded, process-local hint is shared only
// by equal display geometries and startup tiers. Manual requests bypass it.
export class NvencResolution {
  constructor({ width, height, predictSd = false }, limit, now = Date.now, cache = remembered) {
    const long = Math.max(width, height), short = Math.min(width, height);
    if (![width, height].every(Number.isSafeInteger) || long < 128 || short < 2 ||
        (limit !== undefined && !isStreamMaxSize(limit))) throw new RangeError('streamMaxSize');
    this.auto = limit === undefined;
    this.cache = cache;
    this.now = now;
    const sd = this.auto && predictSd;
    this.key = (sd ? 'sd:' : '') + long + 'x' + short;
    this.side = initialSide(long, short, sd ? sdStreamSide({ width, height }) : limit);
    if (!this.side) throw new RangeError('streamMaxSize');
    const hint = this.auto && cache.get(this.key);
    if (hint && hint.until > now()) this.side = Math.min(this.side, hint.side);
    this.reset();
  }

  reset() {
    this.first = this.last = 0;
    this.count = this.slow = 0;
    this.stable = 0;
  }

  observe(timestamp, costUs) {
    if (!this.auto || !costUs) return false;
    if (timestamp <= this.last || timestamp - this.last > 250_000) this.reset();
    if (!this.count) this.first = timestamp;
    this.last = timestamp;
    if (costUs > budgetUs) this.slow++;
    if (++this.count < windowFrames) return false;
    const fps = (windowFrames - 1) * 1_000_000 / (timestamp - this.first);
    // Fewer frames can mean an idle or 24/30 Hz app. Only the time spent
    // receiving actual bytes or encoding counts as evidence of saturation.
    const overloaded = fps < 57 && this.slow >= windowFrames * 0.6;
    this.count = this.slow = 0;
    const next = tiers.find(side => side < this.side);
    if (overloaded && next) {
      this.side = next;
      this.reduced = true;
      this.reset();
      return true;
    }
    this.stable = fps >= 57 ? this.stable + 1 : 0;
    if (this.reduced && this.stable === 3) {
      if (!this.cache.has(this.key) && this.cache.size >= 32) this.cache.delete(this.cache.keys().next().value);
      this.cache.set(this.key, { side: this.side, until: this.now() + ttlMs });
    }
    return false;
  }
}
