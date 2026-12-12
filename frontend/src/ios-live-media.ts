// The capture profile, H.264 level and presence of an AAC track depend on the Mac.
async function readInit(reader: ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>>) {
  let data: Uint8Array<ArrayBuffer> = new Uint8Array();
  let offset = 0;
  while (offset < 1024 * 1024) {
    const { done, value } = await reader.read();
    if (done || data.length + value.length > 8 * 1024 * 1024) throw Error('Missing MP4 initialization');
    const joined = new Uint8Array(data.length + value.length);
    joined.set(data); joined.set(value, data.length); data = joined;
    const view = new DataView(data.buffer);
    while (offset + 8 <= data.length) {
      const size = view.getUint32(offset);
      if (size < 8 || size > 1024 * 1024) throw Error('Invalid MP4 initialization');
      if (offset + size > data.length) break;
      if (view.getUint32(offset + 4) === 0x6d6f6f76) { // moov
        let avc = '', audio = false;
        for (let n = offset + 12; n + 8 < offset + size; n++) {
          const type = view.getUint32(n);
          if (type !== 0x61766343 && type !== 0x6d703461) continue; // avcC, mp4a
          const length = view.getUint32(n - 4);
          if (length < 12 || n - 4 + length > offset + size) continue;
          if (type === 0x6d703461) audio = true;
          else if (data[n + 4] === 1) avc = [...data.subarray(n + 5, n + 8)].map(b => b.toString(16).padStart(2, '0')).join('');
        }
        if (!avc) throw Error('Missing H.264 configuration');
        return { data, mime: 'video/mp4; codecs="avc1.' + avc + (audio ? ', mp4a.40.2"' : '"') };
      }
      offset += size;
    }
  }
  throw Error('MP4 initialization exceeds limit');
}

// A remote control viewer may skip to the newest buffered picture. Reading
// from the last range also recovers a viewer left behind a discontinuity.
export function followIosLiveEdge(player: HTMLVideoElement, ranges: TimeRanges) {
  if (!ranges.length || player.seeking) return;
  const last = ranges.length - 1;
  const end = ranges.end(last);
  const lag = end - player.currentTime;
  const target = Math.max(ranges.start(last), end - 0.12);
  // A new viewer of an ongoing capture can join after time zero. Autoplay
  // waits for data at the cursor, so it cannot leave that initial gap itself.
  if (player.currentTime < ranges.start(last)) {
    player.currentTime = target;
    if (player.paused) void player.play().catch(() => {});
    return;
  }
  if (player.paused) return;
  if (lag > 0.45 && player.seekable.length) {
    const range = player.seekable.length - 1;
    if (target >= player.seekable.start(range) && target <= player.seekable.end(range)) player.currentTime = target;
  }
  player.playbackRate = lag > 0.24 && lag <= 0.45 ? 1.12 : 1;
}

// Feed the authenticated fragmented MP4 to the player as it arrives. Keeping a
// short live buffer avoids the multi-second read-ahead of progressive downloads.
export function openIosMedia(player: HTMLVideoElement, url: string, onError: (decoderFailed?: boolean) => void): (() => void) | undefined {
  if (typeof MediaSource === 'undefined') return;
  if (!MediaSource.isTypeSupported('video/mp4; codecs="avc1.42E01E"')) return;
  const source = new MediaSource();
  const controller = new AbortController();
  const { signal } = controller;
  const objectUrl = URL.createObjectURL(source);

  async function pump() {
    try {
      const response = await fetch(url, { signal, credentials: 'same-origin', cache: 'no-store' });
      if (!response.ok || !response.body) throw Error('Video stream unavailable');
      const reader = response.body.getReader();
      const init = await readInit(reader);
      if (!MediaSource.isTypeSupported(init.mime)) { onError(true); return; }
      const buffer = source.addSourceBuffer(init.mime);
      function update(change: () => void) {
        return new Promise<void>((resolve, reject) => {
          const done = () => { cleanup(); resolve(); };
          const failed = () => { cleanup(); reject(Error('Video buffer closed')); };
          function cleanup() {
            buffer.removeEventListener('updateend', done);
            buffer.removeEventListener('error', failed);
            signal.removeEventListener('abort', failed);
          }
          signal.throwIfAborted();
          buffer.addEventListener('updateend', done);
          buffer.addEventListener('error', failed);
          signal.addEventListener('abort', failed, { once: true });
          try { change(); } catch (error) { cleanup(); reject(error); }
        });
      }
      await update(() => buffer.appendBuffer(init.data));
      followIosLiveEdge(player, buffer.buffered);
      while (!signal.aborted) {
        const { done, value } = await reader.read();
        if (done) {
          // Drain the final buffered frames. The player's ended event reopens
          // the live stream, including when a relay closes between fragments.
          source.endOfStream();
          return;
        }
        await update(() => buffer.appendBuffer(value));
        if (!buffer.buffered.length) continue;
        followIosLiveEdge(player, buffer.buffered);
        if (player.currentTime - buffer.buffered.start(0) > 25) {
          await update(() => buffer.remove(0, player.currentTime - 12));
        }
      }
    } catch { if (!signal.aborted) onError(); }
  }

  source.addEventListener('sourceopen', pump, { once: true });
  player.src = objectUrl;
  return () => {
    controller.abort();
    source.removeEventListener('sourceopen', pump);
    URL.revokeObjectURL(objectUrl);
  };
}
