import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { scrcpyDisplayFps, scrcpyServerArgs, SocketReader } from './scrcpy-protocol.mjs';

test('uses 120 Hz when the primary display supports it at the active resolution', () => {
  const primary = 'Display id 0: DisplayInfo{"Built-in Screen", displayId 0, mode 1, renderFrameRate 60.0, '
    + 'supportedModes [{id=1, width=1080, height=2400, fps=60.0, alternativeRefreshRates=[90.0]}, '
    + '{id=2, width=1080, height=2400, fps=119.9999}]}';
  assert.equal(scrcpyDisplayFps(primary), 120);
  assert.equal(scrcpyDisplayFps(primary.replace('Display id 0: ', '  mBaseDisplayInfo=').replace('supportedModes', 'modes')), 120);
  assert.equal(scrcpyDisplayFps(primary.replace('id=2, width=1080', 'id=2, width=1440')), 60);
  assert.equal(scrcpyDisplayFps(primary.replace('fps=119.9999', 'fps=90.0')), 60);
  const external = primary.replace('Display id 0:', 'Display id 1:').replace('displayId 0', 'displayId 1');
  assert.equal(scrcpyDisplayFps(`${external}\n${primary.replace('fps=119.9999', 'fps=60.0')}`), 60);
  assert.equal(scrcpyDisplayFps(external), null);
  assert.equal(scrcpyDisplayFps('Unknown command: get-displays'), null);
});

test('passes the detected FPS limit only to video sessions', () => {
  const args = ['device', '/data/local/tmp/test.jar', 1, 'opus'];
  assert.ok(scrcpyServerArgs(...args).includes('max_fps=60'));
  assert.ok(scrcpyServerArgs(...args, false, 120).includes('max_fps=120'));
  assert.equal(scrcpyServerArgs(...args, true, 120).some(arg => arg.startsWith('max_fps=')), false);
});
test('fragmented headers and coalesced payloads preserve byte order; close rejects pending readers', async () => {
  const socket = new EventEmitter(), reader = new SocketReader(socket);
  const first = reader.read(4), second = reader.read(2), third = reader.read(1);
  socket.emit('data', Buffer.from([1, 2]));
  socket.emit('data', Buffer.from([3, 4, 5, 6]));
  assert.deepEqual(await first, Buffer.from([1, 2, 3, 4]));
  assert.deepEqual(await second, Buffer.from([5, 6]));
  const closed = assert.rejects(third, /socket closed/);
  socket.emit('close'); await closed;
  assert.equal(reader.waiting.length, 0);
});
test('invalid packet sizes cannot leave an unresolvable pending read', () => {
  const reader = new SocketReader(new EventEmitter());
  for (const value of [NaN, Infinity, -1, 0.5, 17 * 1024 * 1024]) assert.throws(() => reader.read(value), /Invalid/);
  assert.equal(reader.waiting.length, 0);
});

test('generated reads preserve bytes across splits, shared chunks, empty reads and end-of-stream', async () => {
  let seed = 0xfe631d;
  const rand = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  for (let trial = 0; trial < 48; trial++) {
    const socket = new EventEmitter(), reader = new SocketReader(socket);
    const total = 1000 + rand() % 8000;
    const source = Buffer.from(Array.from({ length: total }, () => rand() >>> 24));
    let sent = 0, requested = 0, consumed = 0;
    const pending = [], delivered = [];
    while (sent < total || requested < total) {
      if (sent === total || (requested < total && rand() % 3)) {
        const size = Math.min(total - requested, 1 + (rand() >>> 10) % 512);
        if (rand() % 3 === 0) pending.push({ result: reader.read(0), end: requested });
        requested += size;
        pending.push({ result: reader.read(size), end: requested });
      } else {
        const end = Math.min(total, sent + 1 + (rand() >>> 10) % 128);
        socket.emit('data', Buffer.from(source.subarray(sent, end)));
        sent = end;
      }
      while (pending.length && pending[0].end <= sent) {
        const { result, end } = pending.shift();
        const part = await result;
        assert.deepEqual(part, source.subarray(consumed, end));
        delivered.push(part);
        consumed = end;
      }
      assert.equal(reader.waiting.length, pending.length);
    }
    const last = assert.rejects(reader.read(2), trial % 2 ? /lost/ : /socket closed/);
    socket.emit('data', Buffer.of(1));
    if (trial % 2) socket.emit('error', new Error('lost'));
    socket.emit('close');
    socket.emit('data', Buffer.of(2));
    await last;
    assert.equal(reader.waiting.length, 0);
    assert.deepEqual(Buffer.concat(delivered), source, 'later reads must not overwrite previously returned slices');
  }
});

test('partitioned reads enforce the control buffer limit, including one excess byte', async () => {
  for (const limit of [1, 9, 255, 1024]) {
    const socket = new EventEmitter(), reader = new SocketReader(socket);
    reader.maxBufferBytes = limit;
    socket.destroy = error => socket.emit('error', error);
    assert.throws(() => reader.read(limit + 1), /Invalid/);
    for (let i = 0; i < limit; i++) socket.emit('data', Buffer.of(i));
    assert.deepEqual(await reader.read(limit), Buffer.from(Array.from({ length: limit }, (_, i) => i)));
    const overflow = assert.rejects(reader.read(limit));
    socket.emit('data', Buffer.alloc(limit - 1));
    socket.emit('data', Buffer.alloc(2));
    await overflow;
    assert.equal(reader.waiting.length, 0);
    assert.equal(reader.ended, true);
  }
  const reader = new SocketReader(new EventEmitter());
  const max = 16 * 1024 * 1024;
  assert.throws(() => reader.read(max + 1), /Invalid/);
  const last = assert.rejects(reader.read(max), /socket closed/);
  reader.socket.emit('close');
  await last;
});
