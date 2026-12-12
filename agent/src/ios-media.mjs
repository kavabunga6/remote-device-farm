import { spawn } from 'node:child_process';
import { dirname, delimiter, posix } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { IOS_BINARY, IOS_CHUNK_BYTES, IOS_READ_AHEAD } from './ios-video-relay.mjs';
import { mp4Length, nativeLength, videoPackets } from './ios-video-packets.mjs';

const VIDEO_FPS = '60';

// Capture only the explicitly leased UDID. No display, microphone, or default
// audio device is opened. Audio is opt-in on a dedicated simulator loopback.
export function startIosMedia(slot, options, signal, launch = spawn) {
  const lifetime = new AbortController();
  const active = AbortSignal.any([signal, lifetime.signal]);
  active.throwIfAborted();
  const native = Boolean(options.env.APPIUM_HOME && !options.audioLoopback);
  let pipeline;
  const start = (native, socket) => captureMp4(slot, options, active, launch, native, socket);
  if (native) pipeline = start(true);
  const fragments = Readable.from((async function* () {
    if (native) {
      let complete = false;
      const timer = setTimeout(() => { if (!complete) pipeline.stop(); }, options.firstFragmentTimeoutMs ?? 9000);
      try {
        for await (const frame of mp4Fragments(pipeline.stream)) {
          complete = true;
          clearTimeout(timer);
          yield frame;
        }
      } catch (error) {
        if (complete) throw error;
      } finally { clearTimeout(timer); }
      if (complete || active.aborted) return;
      options.onAccessUnit?.(null);
      pipeline.stop(); await pipeline.closed;
      pipeline = undefined;
    }
    active.throwIfAborted();
    if (!pipeline) {
      const socket = await options.getSocket?.();
      active.throwIfAborted();
      if (typeof socket !== 'string' || !posix.isAbsolute(socket)) throw new Error('Missing lease companion socket');
      pipeline = start(false, socket);
    }
    yield* mp4Fragments(pipeline.stream);
  })(), { objectMode: true, highWaterMark: 1 });
  const stop = () => { lifetime.abort(); pipeline?.stop(); fragments.destroy(); };
  const closed = finished(fragments, { cleanup: true }).catch(() => {}).then(() => pipeline?.closed);
  return { fragments, stop, closed, nativeFrames: native && Boolean(options.onAccessUnit),
    touch: () => pipeline?.touch(),
    audience: (mp4, joined) => pipeline?.audience(mp4, joined) };
}

// Strip the local frame header for FFmpeg. Interactive readers receive the
// same access unit before the MP4 muxer has accumulated a complete fragment.
async function* unpackNative(stream, deliver) {
  for await (const packet of videoPackets(stream, nativeLength)) {
    deliver(packet, packet.readUInt32BE() >= 0x80000000);
    yield packet.subarray(12);
  }
}

function captureMp4(slot, options, signal, launch, native, socket) {
  const { idbPath, ffmpegPath, audioLoopback, env } = options;
  signal.throwIfAborted();
  const spawnOptions = { shell: false, env: { ...env, PATH: [dirname(idbPath), dirname(ffmpegPath), env.PATH].join(delimiter) } };
  const captureArgs = native
    ? [fileURLToPath(new URL('./ios-native-video.mjs', import.meta.url)), slot.udid, ...(options.onAccessUnit ? ['--framed'] : [])]
    : ['--companion', socket, 'video-stream', '--format', 'mjpeg', '--fps', VIDEO_FPS, '--compression-quality', '0.9'];
  const capture = launch(native ? process.execPath : idbPath, captureArgs,
    { ...spawnOptions, stdio: [native && options.onAccessUnit ? 'pipe' : 'ignore', 'pipe', 'ignore'] });
  const audio = audioLoopback ? ['-f','avfoundation','-i',':BlackHole 2ch',
    '-map','0:v:0','-map','1:a:0','-c:a','aac','-b:a','128k'] : ['-map','0:v:0','-an'];
  const encoder = native ? ['-c:v', 'copy'] : [
    '-vf','pad=ceil(iw/2)*2:ceil(ih/2)*2','-r',VIDEO_FPS,
    '-c:v','h264_videotoolbox','-realtime','1','-pix_fmt','yuv420p','-b:v','8M','-g','24','-bf','0'];
  let mux;
  try {
    mux = launch(ffmpegPath, ['-nostdin','-hide_banner','-loglevel','error','-fflags','+genpts',
      '-probesize',native ? '32' : '64k','-analyzeduration',native ? '1' : '100000','-use_wallclock_as_timestamps','1',
      '-framerate',VIDEO_FPS,'-f',native ? 'h264' : 'mjpeg','-i','pipe:0', ...audio, ...encoder,
      '-movflags','empty_moov+default_base_moof+frag_keyframe',
      '-flush_packets','1','-f','mp4','pipe:1'], { ...spawnOptions, stdio: ['pipe','pipe','ignore'] });
  } catch (error) {
    capture.once('error', () => {});
    capture.stdin?.destroy();
    capture.stdout?.destroy();
    if (capture.pid && capture.exitCode === null && capture.signalCode === null) capture.kill('SIGKILL');
    throw error;
  }
  const children = [capture, mux];
  const input = native && options.onAccessUnit ? Readable.from(unpackNative(capture.stdout, options.onAccessUnit)) : capture.stdout;
  const closed = Promise.all(children.map(child => new Promise(resolve => child.once('close', resolve))));
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    // A companion spawned by idb can inherit a pipe. Close our ends before
    // awaiting child 'close', even when a viewer leaves before the first frame.
    input.unpipe(mux.stdin);
    input.destroy();
    capture.stdin?.destroy();
    capture.stdout.destroy();
    mux.stdin.destroy();
    mux.stdout.destroy();
    for (const child of children) {
      if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  };
  for (const child of children) { child.once('error', stop); child.once('exit', stop); }
  capture.stdin?.on('error', stop);
  mux.stdin.on('error', stop);
  if (input !== capture.stdout) capture.stdout.on('error', stop);
  input.on('error', stop);
  input.pipe(mux.stdin);
  signal.addEventListener('abort', stop, { once: true });
  void closed.then(() => signal.removeEventListener('abort', stop));
  function audience(mp4, joined) {
    if (stopping || !capture.stdin?.writable) return;
    const mode = mp4 ? 'm' : 'l';
    capture.stdin.write(joined ? mode.toUpperCase() : mode);
  }
  let lastTouch = -Infinity;
  function touch() {
    const now = performance.now();
    if (stopping || !capture.stdin?.writable || capture.stdin.writableNeedDrain || now - lastTouch < 100) return;
    lastTouch = now;
    capture.stdin.write('t');
  }
  return { stream: mux.stdout, stop, closed, audience, touch };
}

// Each viewer and recording starts with the MP4 initialization and a fresh keyframe.
// A slow reader drops out independently. All readers share one encoder per lease.
async function* mp4Fragments(stream) {
  let init = Buffer.alloc(0), fragment;
  for await (const box of videoPackets(stream, mp4Length)) {
    const type = box.toString('ascii', 4, 8);
    if (type === 'ftyp' || type === 'moov') {
      if (init.length + box.length > 1024 * 1024) throw new Error('Invalid MP4 header');
      init = Buffer.concat([init, box]);
    } else if (type === 'moof') fragment = box;
    else if (type === 'mdat' && fragment && init.length) {
      yield { init, fragment, box };
      fragment = undefined;
    }
  }
}

async function broadcast(source, readers) {
  for await (const { init, fragment, box } of source.fragments) {
    for (const reader of readers.values()) {
      if (reader.nativeFrames) continue;
      if (reader.output.readableLength + reader.output.writableLength > 4 * 1024 * 1024) { reader.close(); continue; }
      if (!reader.started) { reader.output.write(init); reader.started = true; }
      reader.output.write(fragment); reader.output.write(box);
    }
  }
}

// Each push is one complete access unit. Bytes already handed to the relay,
// including a split packet in reader.rest, must finish before the next IDR.
function pushNative(reader, packet, key) {
  if (!packet) { reader.close(); return; }
  const { output } = reader;
  const now = performance.now();
  if (output.readableLength >= 4 * 1024 * 1024 ||
      (key && output.readableLength && now - reader.queuedAt > 160)) {
    output.read();
    reader.started = false;
  }
  if (!reader.started && !key) return;
  if (!output.readableLength) reader.queuedAt = now;
  reader.started = true;
  output.push(packet);
}

// Mark the capture unavailable synchronously, including on broker disconnect.
// A reconnect must wait for process exit before attaching a new reader.
export function stopIosMedia(source) {
  if (!source || source.stopping) return;
  source.stopping = true;
  source.stop();
}

function startCapture(entry, readers, runtime, getSocket) {
  let source;
  const accessUnit = (packet, key) => {
    if (!source || entry.media !== source || source.stopping) return;
    if (!packet) source.nativeFrames = false;
    for (const reader of readers.values()) if (reader.nativeFrames) pushNative(reader, packet, key);
  };
  source = runtime.startMedia(entry.slot, entry.controller.signal, getSocket, accessUnit);
  entry.media = source;
  const done = broadcast(source, readers).catch(() => {}).finally(async () => {
    try {
      stopIosMedia(source);
      for (const reader of readers.values()) reader.close();
      await source.closed;
    } finally {
      if (entry.media === source) entry.media = null;
    }
  });
  source.finished = done;
  entry.operations.add(done);
  const remove = () => entry.operations.delete(done);
  void done.then(remove, remove);
}

export async function iosMediaCommand(entry, action, params, runtime, getSocket) {
  const readers = entry.mediaReaders ??= new Map();
  if (runtime.audioLoopback && action !== 'ios-media-close') {
    try { await runtime.checkAudioRoute(); }
    catch (error) { stopIosMedia(entry.media); throw error; }
    entry.controller.signal.throwIfAborted();
  }
  if (action === 'ios-media-open') {
    while (entry.media?.stopping) await entry.media.finished;
    entry.controller.signal.throwIfAborted();
    if (readers.size >= 4) throw new Error('Too many media viewers');
    if (!entry.media) startCapture(entry, readers, runtime, getSocket);
    const id = randomUUID();
    const nativeFrames = params.format === 'h264' && entry.media.nativeFrames === true;
    const output = nativeFrames ? new Readable({ read() {} }) : new PassThrough({ highWaterMark: 256 * 1024 });
    function updateAudience(joined) {
      if (entry.media?.nativeFrames && !entry.media.stopping) {
        entry.media.audience?.([...readers.values()].some(r => !r.nativeFrames), joined);
      }
    }
    const close = () => {
      if (!readers.delete(id)) return;
      clearTimeout(reader.timer);
      entry.controller.signal.removeEventListener('abort', close);
      output.destroy();
      if (readers.size) updateAudience(false);
      else stopIosMedia(entry.media);
    };
    const binary = nativeFrames && params.transport === IOS_BINARY;
    const readAhead = nativeFrames ? (binary ? IOS_READ_AHEAD : 3) : 1;
    const reader = { output, close, nativeFrames, binary, readAhead, started: false, pending: 0, tail: Promise.resolve(), rest: null,
      iterator: output[Symbol.asyncIterator](), timer: setTimeout(close, 20000) };
    readers.set(id, reader);
    updateAudience(readers.size > 1);
    entry.controller.signal.addEventListener('abort', close, { once: true });
    return { reader: id, ...(nativeFrames && { format: 'h264', readAhead }), ...(binary && { transport: IOS_BINARY }) };
  }
  const reader = readers.get(params.reader);
  if (!reader) throw new Error('Unknown media reader');
  if (action === 'ios-media-close') { reader.close(); return {}; }
  if (action !== 'ios-media-read' || reader.pending >= reader.readAhead ||
      (reader.binary !== (params.transport === IOS_BINARY))) throw new Error('Invalid media request');
  reader.pending++;
  reader.timer.refresh();
  const pending = reader.tail.then(async () => {
    const bytes = reader.rest ?? (await reader.iterator.next()).value;
    if (!bytes?.length) throw new Error('Media ended');
    const end = Math.min(IOS_CHUNK_BYTES, bytes.length);
    reader.rest = end < bytes.length ? bytes.subarray(end) : null;
    const chunk = bytes.subarray(0, end);
    return { data: reader.binary ? chunk : chunk.toString('base64') };
  });
  reader.tail = pending.then(() => {}, () => {});
  try { return await pending; } finally { reader.pending--; }
}
