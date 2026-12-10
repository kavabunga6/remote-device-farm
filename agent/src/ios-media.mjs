import { spawn } from 'node:child_process';
import { dirname, delimiter } from 'node:path';
import { PassThrough } from 'node:stream';
import { randomUUID } from 'node:crypto';

const VIDEO_FPS = '60';

// Capture only the explicitly leased UDID. No display, microphone, or default
// audio device is opened. Audio is opt-in on a dedicated simulator loopback.
export function startIosMedia(slot, options, signal, launch = spawn) {
  const { idbPath, ffmpegPath, audioLoopback, env } = options;
  signal.throwIfAborted();
  const spawnOptions = { shell: false, env: { ...env, PATH: [dirname(idbPath), dirname(ffmpegPath), env.PATH].join(delimiter) } };
  const capture = launch(idbPath, ['video-stream', '--udid', slot.udid, '--format', 'mjpeg', '--fps', VIDEO_FPS, '--compression-quality', '0.9'],
    { ...spawnOptions, stdio: ['ignore', 'pipe', 'ignore'] });
  const audio = audioLoopback ? ['-thread_queue_size','64','-f','avfoundation','-i',':BlackHole 2ch',
    '-map','0:v:0','-map','1:a:0','-c:a','aac','-b:a','128k'] : ['-map','0:v:0','-an'];
  const mux = launch(ffmpegPath, ['-nostdin','-hide_banner','-loglevel','error','-fflags','+genpts',
    '-probesize','64k','-analyzeduration','100000','-use_wallclock_as_timestamps','1','-framerate',VIDEO_FPS,'-f','mjpeg','-i','pipe:0', ...audio,
    '-vf','pad=ceil(iw/2)*2:ceil(ih/2)*2','-r',VIDEO_FPS,
    '-c:v','h264_videotoolbox','-realtime','1','-pix_fmt','yuv420p','-b:v','8M','-g','24','-bf','0','-movflags','empty_moov+default_base_moof+frag_keyframe',
    '-flush_packets','1','-f','mp4','pipe:1'], { ...spawnOptions, stdio: ['pipe','pipe','ignore'] });
  const children = [capture, mux];
  const closed = Promise.all(children.map(child => new Promise(resolve => child.once('close', resolve))));
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    // A companion spawned by idb can inherit a pipe. Close our ends before
    // awaiting child 'close', even when a viewer leaves before the first frame.
    capture.stdout.unpipe(mux.stdin);
    capture.stdout.destroy();
    mux.stdin.destroy();
    mux.stdout.destroy();
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  };
  for (const child of children) { child.once('error', stop); child.once('exit', stop); }
  mux.stdin.on('error', stop);
  capture.stdout.on('error', stop);
  capture.stdout.pipe(mux.stdin);
  signal.addEventListener('abort', stop, { once: true });
  void closed.then(() => signal.removeEventListener('abort', stop));
  return { stream: mux.stdout, stop, closed };
}

// Each viewer and recording starts with the MP4 initialization and a fresh keyframe.
// A slow reader drops out independently. All readers share one encoder per lease.
async function broadcast(source, readers) {
  let pending = Buffer.alloc(0), init = Buffer.alloc(0), fragment;
  for await (const chunk of source.stream) {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 8) {
      const size = pending.readUInt32BE();
      if (size < 8 || size > 8 * 1024 * 1024) throw new Error('Invalid MP4 box');
      if (pending.length < size) break;
      const box = pending.subarray(0, size), type = box.toString('ascii', 4, 8);
      pending = pending.subarray(size);
      if (type === 'ftyp' || type === 'moov') {
        init = Buffer.concat([init, box]);
        if (init.length > 1024 * 1024) throw new Error('Invalid MP4 header');
      } else if (type === 'moof') fragment = box;
      else if (type === 'mdat' && fragment && init.length) {
        for (const reader of readers.values()) {
          if (reader.output.readableLength + reader.output.writableLength > 4 * 1024 * 1024) { reader.close(); continue; }
          if (!reader.started) { reader.output.write(init); reader.started = true; }
          reader.output.write(fragment); reader.output.write(box);
        }
        fragment = undefined;
      }
    }
  }
}

export async function iosMediaCommand(entry, action, params, runtime) {
  const readers = entry.mediaReaders ??= new Map();
  if (runtime.audioLoopback && action !== 'ios-media-close') {
    try { await runtime.checkAudioRoute(); }
    catch (error) { entry.media?.stop(); throw error; }
    entry.controller.signal.throwIfAborted();
  }
  if (action === 'ios-media-open') {
    if (entry.media?.stopping) {
      await entry.media.finished;
      entry.controller.signal.throwIfAborted();
    }
    if (readers.size >= 4) throw new Error('Too many media viewers');
    if (!entry.media) {
      const source = runtime.startMedia(entry.slot, entry.controller.signal);
      entry.media = source;
      const done = broadcast(source, readers).catch(() => {}).finally(async () => {
        source.stop(); await source.closed;
        for (const reader of readers.values()) reader.close();
        entry.media = null;
      });
      source.finished = done;
      entry.operations.add(done);
      void done.finally(() => entry.operations.delete(done));
    }
    const id = randomUUID();
    const output = new PassThrough({ highWaterMark: 256 * 1024 });
    const close = () => {
      if (!readers.delete(id)) return;
      clearTimeout(reader.timer);
      entry.controller.signal.removeEventListener('abort', close);
      output.destroy();
      if (!readers.size && entry.media) { entry.media.stopping = true; entry.media.stop(); }
    };
    const reader = { output, close, started: false, pending: false, rest: null,
      iterator: output[Symbol.asyncIterator](), timer: setTimeout(close, 20000) };
    readers.set(id, reader);
    entry.controller.signal.addEventListener('abort', close, { once: true });
    return { reader: id };
  }
  const reader = readers.get(params.reader);
  if (!reader) throw new Error('Unknown media reader');
  if (action === 'ios-media-close') { reader.close(); return {}; }
  if (action !== 'ios-media-read' || reader.pending) throw new Error('Invalid media request');
  reader.pending = true;
  reader.timer.refresh();
  try {
    const bytes = reader.rest ?? (await reader.iterator.next()).value;
    if (!bytes?.length) throw new Error('Media ended');
    const end = Math.min(256 * 1024, bytes.length);
    reader.rest = end < bytes.length ? bytes.subarray(end) : null;
    return { data: bytes.subarray(0, end).toString('base64') };
  } finally { reader.pending = false; }
}
