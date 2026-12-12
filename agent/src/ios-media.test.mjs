import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import test from 'node:test';
import { startIosMedia, iosMediaCommand, stopIosMedia } from './ios-media.mjs';

import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';

test('a late interactive viewer starts at a keyframe while existing viewers keep receiving deltas', async () => {
  const entry = { slot: { udid: 'lease' }, controller: new AbortController(), operations: new Set() };
  const fragments = new PassThrough({ objectMode: true });
  let deliver;
  const runtime = { startMedia(_slot, _signal, _socket, onAccessUnit) {
    deliver = onAccessUnit;
    return { fragments, nativeFrames: true, stop: () => fragments.end(), closed: Promise.resolve() };
  } };
  const open = () => iosMediaCommand(entry, 'ios-media-open', { format: 'h264' }, runtime);
  const read = async reader => Buffer.from((await iosMediaCommand(entry, 'ios-media-read', reader, runtime)).data, 'base64').toString();
  try {
    const first = await open();
    assert.equal(first.format, 'h264');
    deliver(Buffer.from('key1'), true);
    assert.equal(await read(first), 'key1');
    const second = await open();
    deliver(Buffer.from('delta'), false);
    assert.equal(await read(first), 'delta');
    deliver(Buffer.from('key2'), true);
    assert.equal(await read(second), 'key2');
    const pending = Array.from({ length: 3 }, () => read(second));
    await assert.rejects(read(second), /Invalid media request/);
    // Crossing a read boundary must keep both the remainder and its order.
    const large = Buffer.alloc(256 * 1024 + 1, 'x');
    large[large.length - 1] = 'y'.charCodeAt(0);
    deliver(large, false);
    assert.equal(await pending[0], 'x'.repeat(256 * 1024));
    assert.equal(await pending[1], 'y');
    deliver(Buffer.from('delta3'), false);
    assert.equal(await pending[2], 'delta3');
  } finally { entry.controller.abort(); await Promise.allSettled([...entry.operations]); }
});

test('a stalled H264 viewer catches up at a keyframe without truncating an in-flight packet', async () => {
  const entry = { slot: { udid: 'lease' }, controller: new AbortController(), operations: new Set() };
  const fragments = new PassThrough({ objectMode: true });
  let deliver;
  const runtime = { startMedia(_slot, _signal, _socket, onAccessUnit) {
    deliver = onAccessUnit;
    return { fragments, nativeFrames: true, stop: () => fragments.end(), closed: Promise.resolve() };
  } };
  const open = () => iosMediaCommand(entry, 'ios-media-open', { format: 'h264' }, runtime);
  const read = async reader => Buffer.from((await iosMediaCommand(entry, 'ios-media-read', reader, runtime)).data, 'base64');
  try {
    const slow = await open();
    const large = Buffer.alloc(256 * 1024 + 1, 44);
    deliver(large, true);
    assert.deepEqual(await read(slow), large.subarray(0, -1));
    deliver(Buffer.from('obsolete'), false);
    const fast = await open();
    await new Promise(resolve => setTimeout(resolve, 210));
    deliver(Buffer.from('sync'), true);
    deliver(Buffer.from('delta'), false);
    assert.equal((await read(fast)).toString(), 'syncdelta');
    assert.deepEqual(await read(slow), large.subarray(-1));
    assert.equal((await read(slow)).toString(), 'syncdelta');
    deliver(Buffer.alloc(4 * 1024 * 1024), false);
    deliver(Buffer.from('cannot-decode'), false);
    deliver(Buffer.from('new-key'), true);
    assert.equal((await read(slow)).toString(), 'new-key');
  } finally { entry.controller.abort(); await Promise.allSettled([...entry.operations]); }
});

test('disconnect and immediate reconnect cannot share a retiring capture', async () => {
  const entry = { slot: { udid: 'lease' }, controller: new AbortController(), operations: new Set() };
  const exit = Promise.withResolvers();
  let starts = 0, stops = 0;
  const runtime = { startMedia() {
    const fragments = new PassThrough({ objectMode: true });
    return { fragments, closed: ++starts === 1 ? exit.promise : Promise.resolve(),
      stop() { stops++; fragments.end(); } };
  } };
  const open = () => iosMediaCommand(entry, 'ios-media-open', {}, runtime);
  try {
    const first = await open();
    stopIosMedia(entry.media);
    stopIosMedia(entry.media);
    const next = open();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stops, 1);
    assert.equal(starts, 1);
    assert.equal(entry.mediaReaders.size, 0);
    exit.resolve();
    const second = await next;
    assert.equal(starts, 2);
    assert.notEqual(second.reader, first.reader);
    assert.ok(entry.mediaReaders.has(second.reader));
  } finally { exit.resolve(); entry.controller.abort(); await Promise.allSettled([...entry.operations]); }
  assert.equal(stops, 2);
  assert.equal(entry.operations.size, 0);
});

test('a failed capture frees pending readers and a reconnect waits for process exit', async () => {
  const entry = { slot: { udid: 'lease' }, controller: new AbortController(), operations: new Set() };
  const captures = [];
  const exit = Promise.withResolvers();
  const runtime = { startMedia(_slot, _signal, _socket, deliver) {
    const fragments = new PassThrough({ objectMode: true });
    const capture = { fragments, deliver, nativeFrames: true, stopped: 0,
      stop() { this.stopped++; fragments.destroy(); }, closed: captures.length ? Promise.resolve() : exit.promise };
    captures.push(capture);
    return capture;
  } };
  const open = () => iosMediaCommand(entry, 'ios-media-open', { format: 'h264' }, runtime);
  const read = reader => iosMediaCommand(entry, 'ios-media-read', reader, runtime);
  const first = await open();
  const pending = assert.rejects(read(first));
  captures[0].fragments.destroy(Error('capture stopped'));
  await pending;
  assert.equal(entry.mediaReaders.size, 0);
  const reconnect = open();
  assert.equal(entry.mediaReaders.size, 0);
  assert.equal(captures.length, 1);
  exit.resolve();
  const second = await reconnect;
  assert.equal(captures.length, 2);
  assert.equal(captures[0].stopped, 1);
  captures[0].deliver(Buffer.from('stale'), true);
  captures[1].deliver(Buffer.from('fresh'), true);
  assert.equal(Buffer.from((await read(second)).data, 'base64').toString(), 'fresh');
  entry.controller.abort();
  await Promise.all([...entry.operations]);
  assert.equal(captures[1].stopped, 1);
  assert.equal(entry.operations.size, 0);
  assert.equal(entry.mediaReaders.size, 0);
  await assert.rejects(open(), { name: 'AbortError' });
});

test('synchronous mux startup failure does not orphan the simulator capture', () => {
  const capture = Object.assign(new EventEmitter(), { stdout: new PassThrough(), pid: 1,
    exitCode: null, signalCode: null, kill(signal) { this.signalCode = signal; } });
  let calls = 0;
  assert.throws(() => startIosMedia({ udid: 'test' }, { env: { APPIUM_HOME: '/test' },
    idbPath: '/idb', ffmpegPath: '/ffmpeg' }, new AbortController().signal, () => {
    if (calls++) throw Error('mux launch failed');
    return capture;
  }), /mux launch failed/);
  assert.equal(capture.stdout.destroyed, true);
  assert.equal(capture.signalCode, 'SIGKILL');
});

test('abandoning a viewer before the first frame releases pipes and admits a new viewer', async () => {
  const processes = [];
  const started = [Promise.withResolvers(), Promise.withResolvers()];
  function launch(_file, _args, options) {
    const child = new EventEmitter();
    child.stdin = options.stdio[0] === 'pipe' ? new PassThrough() : null;
    child.stdout = new PassThrough();
    child.pid = 123;
    child.exitCode = null;
    child.signalCode = null;
    child.kill = signal => {
      child.signalCode = signal;
      child.emit('exit', null, signal);
      // A pipe inherited by a descendant does not produce EOF when its parent exits.
      if (child.stdout.destroyed && (!child.stdin || child.stdin.destroyed)) child.emit('close');
    };
    processes.push(child);
    if (processes.length % 2 === 0) started[processes.length / 2 - 1].resolve();
    return child;
  }
  const entry = { slot: { udid: 'lease' }, controller: new AbortController(), operations: new Set() };
  const runtime = { startMedia: (slot, signal) => startIosMedia(slot, {
    idbPath: '/tools/idb', ffmpegPath: '/tools/ffmpeg', env: { PATH: '/bin' }, getSocket: async () => '/private/lease.sock',
  }, signal, launch) };
  const open = () => iosMediaCommand(entry, 'ios-media-open', {}, runtime);
  const first = await open();
  await started[0].promise;
  const read = iosMediaCommand(entry, 'ios-media-read', first, runtime);
  const rejected = assert.rejects(read);
  await iosMediaCommand(entry, 'ios-media-close', first, runtime);
  const second = await open();
  await started[1].promise;
  assert.notEqual(first.reader, second.reader);
  const pending = iosMediaCommand(entry, 'ios-media-read', second, runtime);
  const cancelled = assert.rejects(pending);
  entry.controller.abort();
  await Promise.all([cancelled, rejected, ...entry.operations]);
  assert.equal(entry.mediaReaders.size, 0);
  assert.equal(entry.operations.size, 0);
  assert.equal(processes.length, 4);
  assert.ok(processes.every(child => child.stdout.destroyed && child.signalCode === 'SIGKILL'));
});

test('idb never auto-spawns a detached companion when the lease socket is missing', async () => {
  for (const getSocket of [undefined, async () => undefined, async () => 'localhost:10882']) {
    let calls = 0;
    const source = startIosMedia({ udid: 'lease' }, {
      idbPath: '/tools/idb', ffmpegPath: '/tools/ffmpeg', env: { PATH: '' }, getSocket,
    }, new AbortController().signal, () => { calls++; throw Error('Unexpected spawn'); });
    try {
      await assert.rejects(source.fragments[Symbol.asyncIterator]().next(), /Missing lease companion socket/);
      assert.equal(calls, 0);
    } finally { source.stop(); await source.closed; }
  }
});

test('a header-only native capture switches sources inside the first viewer', { timeout: 5000 }, async () => {
  const box = (type, payload) => {
    const data = Buffer.alloc(8 + payload.length);
    data.writeUInt32BE(data.length); data.write(type, 4); data.write(payload, 8);
    return data;
  };
  const calls = [];
  let muxes = 0;
  const launch = (exe, args, options) => {
    calls.push({ exe, args });
    const child = new EventEmitter();
    child.stdin = options.stdio[0] === 'pipe' ? new PassThrough() : null;
    child.stdout = new PassThrough();
    Object.assign(child, { pid: 123, exitCode: null, signalCode: null });
    child.kill = signal => { child.signalCode = signal; child.emit('exit', null, signal); child.emit('close'); };
    if (exe === '/tools/ffmpeg') {
      const first = ++muxes === 1;
      child.stdout.write(box('ftyp', first ? 'obsolete' : 'active'));
      child.stdout.write(box('moov', 'init'));
      if (!first) { child.stdout.write(box('moof', 'fragment')); child.stdout.write(box('mdat', 'frame')); }
    }
    return child;
  };
  const entry = { slot: { udid: 'lease' }, controller: new AbortController(), operations: new Set() };
  const runtime = { startMedia: (slot, signal) => startIosMedia(slot, {
    idbPath: '/tools/idb', ffmpegPath: '/tools/ffmpeg', env: { APPIUM_HOME: '/driver', PATH: '' },
    getSocket: async () => '/private/lease.sock', firstFragmentTimeoutMs: 30,
  }, signal, launch) };
  try {
    const reader = await iosMediaCommand(entry, 'ios-media-open', {}, runtime);
    const parts = [];
    while (!Buffer.concat(parts).includes(Buffer.from('frame'))) {
      const { data } = await iosMediaCommand(entry, 'ios-media-read', reader, runtime);
      parts.push(Buffer.from(data, 'base64'));
    }
    assert.ok(!Buffer.concat(parts).includes(Buffer.from('obsolete')));
    assert.equal(muxes, 2);
    assert.deepEqual(calls.find(c => c.exe === '/tools/idb').args.slice(0, 3), ['--companion', '/private/lease.sock', 'video-stream']);
  } finally { entry.controller.abort(); await Promise.allSettled([...entry.operations]); }
});

const hasCodecs = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0 &&
  spawnSync('ffprobe', ['-version'], { stdio: 'ignore' }).status === 0;

test('native simulator H.264 is muxed without re-encoding and an unavailable source falls back', { skip: !hasCodecs, timeout: 20000 }, async () => {
  for (const available of [true, false]) {
    const calls = [];
    const launch = (exe, args, options) => {
      if (exe === process.execPath) {
        assert.match(args[0], /ios-native-video\.mjs$/);
        assert.equal(args[1], 'leased-udid');
        calls.push('native');
        if (!available) return spawn(process.execPath, ['-e', 'process.exit(1)'], options);
        return spawn('ffmpeg', ['-v','error','-re','-f','lavfi','-i','testsrc2=size=128x192:rate=30',
          '-c:v','libx264','-preset','ultrafast','-g','6','-bf','0','-f','h264','pipe:1'], options);
      }
      if (exe === '/tools/idb') {
        calls.push('idb');
        return spawn('ffmpeg', ['-v','error','-re','-f','lavfi','-i','testsrc2=size=128x192:rate=60','-threads','1','-f','mjpeg','pipe:1'], options);
      }
      if (args.includes('h264_videotoolbox')) args.splice(args.indexOf('h264_videotoolbox'), 3, 'libx264','-preset','ultrafast');
      else assert.equal(args[args.indexOf('-c:v') + 1], 'copy');
      return spawn('ffmpeg', args, options);
    };
    const entry = { slot: { udid: 'leased-udid' }, controller: new AbortController(), operations: new Set() };
    const runtime = { startMedia: (slot, signal) => startIosMedia(slot, {
      idbPath: '/tools/idb', ffmpegPath: '/tools/ffmpeg', env: { ...process.env, PATH: process.env.PATH, APPIUM_HOME: '/driver' },
      getSocket: async () => '/private/lease.sock',
    }, signal, launch) };
    try {
      const reader = await iosMediaCommand(entry, 'ios-media-open', {}, runtime);
      const parts = [];
      while (!Buffer.concat(parts).includes(Buffer.from('mdat'))) {
        const { data } = await iosMediaCommand(entry, 'ios-media-read', reader, runtime);
        parts.push(Buffer.from(data, 'base64'));
      }
      const probe = spawnSync('ffprobe', ['-v','error','-show_entries','stream=codec_name','-of','csv=p=0','pipe:0'], { input: Buffer.concat(parts) });
      assert.equal(probe.stdout.toString().trim(), 'h264');
      assert.deepEqual(calls, available ? ['native'] : ['native','idb']);
    } finally { entry.controller.abort(); await Promise.allSettled([...entry.operations]); }
  }
});

test('one capture feeds video and audio to independent playable MP4 readers', { skip: !hasCodecs, timeout: 25000 }, async () => {
  const udid = '01234567-89AB-CDEF-0123-456789ABCDEF';
  let sources = 0;
  // Replace only the OS-bound sources/encoder: real JPEG, PCM, H.264, AAC, fragmented MP4, pipes and lifecycle.
  const launch = (exe, args, options) => {
    if (exe === '/tools/idb') {
      assert.deepEqual(args.slice(0, 3), ['--companion', '/private/lease.sock', 'video-stream']); sources++;
      assert.equal(args[args.indexOf('--fps') + 1], '60');
      return spawn('ffmpeg', ['-v','error','-re','-f','lavfi','-i','testsrc2=size=160x240:rate=60','-c:v','mjpeg','-threads','1','-f','mjpeg','pipe:1'], options);
    }
    const audio = args.indexOf('avfoundation');
    assert.equal(args[audio + 2], ':BlackHole 2ch');
    args.splice(audio, 3, 'lavfi','-re','-i','sine=frequency=440:sample_rate=48000');
    args.splice(args.indexOf('h264_videotoolbox'), 3, 'libx264', '-preset','ultrafast');
    return spawn('ffmpeg', args, options);
  };
  const entry = { slot: { udid }, controller: new AbortController(), operations: new Set() };
  const runtime = { startMedia: (slot, signal) => startIosMedia(slot, { idbPath: '/tools/idb', ffmpegPath: '/tools/ffmpeg',
    env: process.env, audioLoopback: true, getSocket: async () => '/private/lease.sock' }, signal, launch) };
  const open = async () => (await iosMediaCommand(entry, 'ios-media-open', {}, runtime)).reader;
  const read = reader => iosMediaCommand(entry, 'ios-media-read', { reader }, runtime);
  async function sample(reader) {
    const parts = [];
    while (true) {
      parts.push(Buffer.from((await read(reader)).data, 'base64'));
      const data = Buffer.concat(parts);
      let offset = 0, fragments = 0;
      while (offset + 8 <= data.length) {
        const size = data.readUInt32BE(offset);
        if (offset + size > data.length) break;
        if (data.toString('ascii', offset + 4, offset + 8) === 'mdat' && ++fragments === 2) return data.subarray(0, offset + size);
        offset += size;
      }
    }
  }
  try {
    const first = await open();
    const original = await sample(first);
    const second = await open();
    const joined = await sample(second);
    for (const data of [original, joined]) {
      const probe = spawnSync('ffprobe', ['-v','error','-count_frames','-show_entries','stream=codec_name,nb_read_frames,r_frame_rate','-of','json','pipe:0'], { input: data });
      assert.equal(probe.status, 0, probe.stderr.toString());
      const { streams } = JSON.parse(probe.stdout);
      assert.deepEqual(streams.map(s => s.codec_name), ['h264','aac']);
      assert.equal(streams[0].r_frame_rate, '60/1');
      assert.ok(streams.every(s => Number(s.nb_read_frames) > 1));
    }
    assert.equal(sources, 1);
    await iosMediaCommand(entry, 'ios-media-close', { reader: first }, runtime);
    assert.ok((await read(second)).data.length);
  } finally { entry.controller.abort(); await Promise.allSettled([...entry.operations]); }
  assert.equal(entry.mediaReaders.size, 0);
});
