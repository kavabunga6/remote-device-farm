import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import test from 'node:test';
import { startIosMedia, iosMediaCommand } from './ios-media.mjs';

import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';

test('abandoning a viewer before the first frame releases pipes and admits a new viewer', async () => {
  const processes = [];
  function launch(_file, _args, options) {
    const child = new EventEmitter();
    child.stdin = options.stdio[0] === 'pipe' ? new PassThrough() : null;
    child.stdout = new PassThrough();
    child.exitCode = null;
    child.signalCode = null;
    child.kill = signal => {
      child.signalCode = signal;
      child.emit('exit', null, signal);
      // A pipe inherited by a descendant does not produce EOF when its parent exits.
      if (child.stdout.destroyed && (!child.stdin || child.stdin.destroyed)) child.emit('close');
    };
    processes.push(child);
    return child;
  }
  const entry = { slot: { udid: 'lease' }, controller: new AbortController(), operations: new Set() };
  const runtime = { startMedia: (slot, signal) => startIosMedia(slot, {
    idbPath: '/tools/idb', ffmpegPath: '/tools/ffmpeg', env: { PATH: '/bin' }
  }, signal, launch) };
  const open = () => iosMediaCommand(entry, 'ios-media-open', {}, runtime);
  const first = await open();
  const read = iosMediaCommand(entry, 'ios-media-read', first, runtime);
  const rejected = assert.rejects(read);
  await iosMediaCommand(entry, 'ios-media-close', first, runtime);
  const second = await open();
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

const hasCodecs = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0 &&
  spawnSync('ffprobe', ['-version'], { stdio: 'ignore' }).status === 0;

test('one capture feeds video and audio to independent playable MP4 readers', { skip: !hasCodecs, timeout: 25000 }, async () => {
  const udid = '01234567-89AB-CDEF-0123-456789ABCDEF';
  let sources = 0;
  // Replace only the OS-bound sources/encoder: real JPEG, PCM, H.264, AAC, fragmented MP4, pipes and lifecycle.
  const launch = (exe, args, options) => {
    if (exe === '/tools/idb') {
      assert.deepEqual(args.slice(0, 3), ['video-stream', '--udid', udid]); sources++;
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
    env: process.env, audioLoopback: true }, signal, launch) };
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
