import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { BrowserH264Parser } from './browser-h264.mjs';

const nal = (...bytes) => Buffer.from([0, 0, 0, 1, ...bytes]);
const aud = nal(9, 0xf0);
const sps = nal(0x67, 0x42, 0, 0x1f, 0x80);
const pps = nal(0x68, 0x80);
const idr = nal(0x65, 0x80);
const delta = nal(0x41, 0x80);
const stream = Buffer.concat([aud, sps, pps, idr, aud, delta, aud, idr]);

function fixture() {
  const configs = [], frames = [];
  return { configs, frames, parser: new BrowserH264Parser({ onConfig: data => configs.push(data), onFrame: frame => frames.push(frame) }) };
}

test('Annex B accepts every byte boundary and emits SPS/PPS before complete AUD access units', () => {
  for (let split = 1; split < stream.length; split++) {
    const f = fixture();
    f.parser.push(stream.subarray(0, split));
    f.parser.push(stream.subarray(split));
    f.parser.end();
    assert.deepEqual(f.configs, [Buffer.concat([sps, pps])]);
    assert.deepEqual(f.frames.map(frame => frame.keyframe), [true, false, true]);
    assert.deepEqual(f.frames[0].data, Buffer.concat([aud, sps, pps, idr]));
  }
  const f = fixture();
  for (const byte of stream) f.parser.push(Buffer.from([byte]));
  f.parser.end();
  assert.equal(f.frames.length, 3);
});

test('Annex B supports three-byte prefixes and repeated headers without duplicate config', () => {
  const f = fixture();
  f.parser.push(Buffer.concat([stream, aud, sps, pps, idr, Buffer.from([0, 0, 1, 9, 0xf0]), delta]));
  f.parser.end();
  assert.equal(f.configs.length, 1);
  assert.equal(f.frames.length, 5);
});

test('malformed, partial, missing AUD/config and oversized NAL/access-unit queues fail closed', () => {
  for (const data of [Buffer.from('not h264'), Buffer.from([0, 0, 1]), nal(0x89, 0x80),
    Buffer.concat([aud, idr]), Buffer.concat([sps, pps, idr]), Buffer.concat([aud, nal(0x67, 0x80)]),
    Buffer.concat([aud, nal(0, 0x80)]), Buffer.concat([aud, nal(9)])]) {
    const f = fixture();
    assert.throws(() => { f.parser.push(data); f.parser.end(); }, /invalid_h264/);
  }
  assert.throws(() => fixture().parser.push(Buffer.alloc(4 * 1024 * 1024 + 1)), /invalid_h264/);
  const f = fixture();
  f.parser.push(Buffer.concat([aud, sps, pps, idr]));
  assert.throws(() => f.parser.push(Buffer.alloc(2 * 1024 * 1024, 0x80)), /invalid_h264/);
  const tiny = fixture();
  assert.throws(() => tiny.parser.push(Buffer.concat([aud, ...Array.from({ length: 4100 }, () => nal(12, 0x80))])), /invalid_h264/);
});

test('real FFmpeg moving testsrc H264 survives random chunks and emitted units decode to changing pixels', { timeout: 30_000 }, async t => {
  const { stdout } = await promisify(execFile)('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
    '-i', 'testsrc2=size=1920x1080:rate=60', '-frames:v', '75', '-an', '-c:v', 'libx264', '-preset', 'ultrafast',
    '-tune', 'zerolatency', '-threads', '2', '-crf', '18', '-maxrate', '12000000', '-bufsize', '6000000', '-pix_fmt', 'yuv420p', '-x264-params', 'aud=1:repeat-headers=1:keyint=30:min-keyint=30:scenecut=0',
    '-f', 'h264', 'pipe:1'], { encoding: 'buffer', maxBuffer: 16 * 1024 * 1024, windowsHide: true, timeout: 20_000 })
    .catch(error => { if (error.code === 'ENOENT') { t.skip('FFmpeg is not installed'); return {}; } throw error; });
  if (!stdout) return;
  const f = fixture();
  let seed = 23;
  for (let offset = 0; offset < stdout.length;) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const end = Math.min(stdout.length, offset + 1 + seed % 8192);
    f.parser.push(stdout.subarray(offset, end));
    offset = end;
  }
  f.parser.end();
  assert.equal(f.frames.length, 75);
  assert.deepEqual(f.frames.flatMap((frame, index) => frame.keyframe ? [index] : []), [0, 30, 60]);
  assert.equal(f.configs.length, 1);
  // The actual SPS advertises an HD60-capable level, never the old 720p level.
  assert.ok(f.configs[0][7] >= 42);
  const probe = spawnSync('ffprobe', ['-v', 'error', '-f', 'h264', '-count_frames', '-i', 'pipe:0', '-show_entries',
    'stream=width,height,coded_width,coded_height,level,nb_read_frames', '-of', 'json'], { input: stdout, timeout: 10_000, maxBuffer: 1024 * 1024, windowsHide: true });
  assert.ifError(probe.error); assert.equal(probe.status, 0);
  const [info] = JSON.parse(probe.stdout).streams;
  assert.equal(info.width, 1920); assert.equal(info.height, 1080); assert.equal(info.coded_width, 1920); assert.equal(info.coded_height, 1088); assert.ok(info.level >= 42);
  assert.equal(info.nb_read_frames, '75');
  const decoder = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'h264', '-i', 'pipe:0',
    '-vf', 'scale=32:18', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], { windowsHide: true });
  const pixels = [], errors = [];
  decoder.stdout.on('data', data => pixels.push(data));
  decoder.stderr.on('data', data => errors.push(data));
  const exited = new Promise((resolve, reject) => {
    decoder.on('error', reject);
    decoder.on('close', code => code === 0 ? resolve() : reject(new Error(Buffer.concat(errors).toString())));
    decoder.stdin.on('error', reject);
  });
  decoder.stdin.end(Buffer.concat([f.configs[0], ...f.frames.map(frame => frame.data)]));
  await exited;
  const raw = Buffer.concat(pixels), frameBytes = 32 * 18 * 3;
  assert.equal(raw.length, frameBytes * 75);
  assert.notDeepEqual(raw.subarray(0, frameBytes), raw.subarray(frameBytes * 40, frameBytes * 41));
});
