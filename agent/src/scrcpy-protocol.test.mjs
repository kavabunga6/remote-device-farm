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
