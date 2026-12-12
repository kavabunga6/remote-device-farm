// The simulator supplies Annex B H.264 with SPS/PPS on each keyframe. The
// capture timestamp, frame boundaries and sync flag survive the farm relay.
export type IosRotationHint = { current: { landscape: boolean; expires: number; matchingSince?: number } | null };
export function openIosFrames(canvas: HTMLCanvasElement, url: string, painted: () => void, fallback: (retryable: boolean) => void, hint: IosRotationHint) {
  if (typeof VideoDecoder === 'undefined') return;
  const context = canvas.getContext('2d', { alpha: false, desynchronized: true });
  if (!context) return;
  const controller = new AbortController();
  let outstanding = 0;
  let lastPaint = -Infinity;
  let newestTimestamp = 0;
  let lastDecodedTimestamp: number | undefined;
  let needKey = true;
  let retryable = true;
  let decoder: VideoDecoder;
  const timer = window.setTimeout(fail, 7000);
  function close() {
    if (controller.signal.aborted) return;
    controller.abort();
    window.clearTimeout(timer);
    if (decoder && decoder.state !== 'closed') decoder.close();
  }
  function fail() {
    if (controller.signal.aborted) return;
    close();
    fallback(retryable);
  }
  decoder = new VideoDecoder({ error: fail, output(frame) {
    try {
      if (controller.signal.aborted) return;
      outstanding = Math.max(0, outstanding - 1);
      lastDecodedTimestamp = frame.timestamp;
      const w = frame.displayWidth, h = frame.displayHeight;
      const observed = hint.current;
      const now = performance.now();
      // Decode all references but avoid painting an entire network burst in
      // the same display interval. Always paint the last decoded picture.
      // A software decode burst can cost an entire refresh per canvas copy.
      // Keep references, skip obsolete copies and never suppress the tail.
      const behind = newestTimestamp - frame.timestamp > 50_000;
      if (outstanding && now - lastPaint < (behind ? 34 : 12)) return;
      lastPaint = now;
      if (observed) {
        if (observed.landscape === (w > h)) observed.matchingSince ??= now;
        else observed.matchingSince = undefined;
        // CoreSimulator can briefly send the right geometry and then return
        // to the old one until the next encoder orientation poll.
        if (now >= observed.expires || (observed.matchingSince !== undefined && now - observed.matchingSince >= 8000)) hint.current = null;
      }
      const turn = hint.current && hint.current.landscape !== (w > h) ? hint.current : null;
      if (canvas.width !== (turn ? h : w)) canvas.width = turn ? h : w;
      if (canvas.height !== (turn ? w : h)) canvas.height = turn ? w : h;
      if (turn?.landscape) context.setTransform(0, -1, 1, 0, 0, w);
      else if (turn) context.setTransform(0, 1, -1, 0, h, 0);
      else context.resetTransform();
      context.drawImage(frame, 0, 0);
      window.clearTimeout(timer);
      painted();
    } catch { fail(); }
    finally { frame.close(); }
  } });
  async function pump() {
    const res = await fetch(url + '?format=h264', { credentials: 'same-origin', cache: 'no-store', signal: controller.signal });
    // Older agents and captures with audio explicitly decline H.264.
    if (res.status >= 400 && res.status < 500) retryable = false;
    if (!res.ok || !res.body || res.headers.get('Content-Type')?.split(';')[0] !== 'application/vnd.rdf.h264') throw Error('Capture unavailable');
    const reader = res.body.getReader();
    let remaining: Uint8Array<ArrayBuffer> = new Uint8Array();
    async function read(count: number) {
      if (remaining.length >= count) {
        const bytes = remaining.subarray(0, count);
        remaining = remaining.subarray(count);
        return bytes;
      }
      const out = new Uint8Array(count);
      let n = 0;
      while (n < count) {
        if (!remaining.length) {
          const part = await reader.read();
          if (part.done) throw Error('Capture ended');
          remaining = part.value;
        }
        const take = Math.min(count - n, remaining.length);
        out.set(remaining.subarray(0, take), n);
        remaining = remaining.subarray(take);
        n += take;
      }
      return out;
    }
    while (!controller.signal.aborted) {
      const bytes = await read(12);
      const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const field = header.getUint32(0), size = field & 0x7fffffff;
      const key = field >= 0x80000000, timestamp = header.getFloat64(4);
      if (!size || size > 8 * 1024 * 1024 || !Number.isSafeInteger(timestamp) || timestamp < 0) throw Error('Invalid capture frame');
      const data = await read(size);
      // Several pictures often arrive in one HTTP read. Dropping the fifth
      // delta would discard the remainder of the GOP even on a fast decoder.
      // Catch up at a decodable boundary, with a hard cap for stalled clients.
      if (outstanding >= 32 || (key && outstanding >= 5 && lastDecodedTimestamp !== undefined &&
          timestamp - lastDecodedTimestamp > 160_000)) needKey = true;
      if (needKey && !key) continue;
      if (needKey) {
        // The three bytes after the SPS NAL header are AVC profile, constraints and level.
        let codec = '';
        for (let i = 0; i + 6 < data.length; i++) {
          if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1 && (data[i + 3] & 31) === 7) {
            codec = 'avc1.' + [...data.subarray(i + 4, i + 7)].map(n => n.toString(16).padStart(2, '0')).join('');
            break;
          }
        }
        if (!codec) throw Error('Missing capture configuration');
        if (decoder.state === 'configured') decoder.reset();
        outstanding = 0;
        lastDecodedTimestamp = undefined;
        // Some platform AVC decoders release an entire GOP at the next IDR.
        // Interactive input needs each reference frame as soon as it arrives.
        decoder.configure({ codec, optimizeForLatency: true, hardwareAcceleration: 'prefer-software' });
        needKey = false;
      }
      newestTimestamp = timestamp;
      outstanding++;
      decoder.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp, data }));
    }
  }
  void pump().catch(fail);
  return close;
}
