import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import net from 'node:net';
import test from 'node:test';
import { ScrcpyStream } from './scrcpy-stream.mjs';
import { MAX_PACKET_BYTES, SocketReader } from './scrcpy-reader.mjs';
import { connectVideoPortWithHandshake } from './scrcpy-sockets.mjs';

function fixture(overrides = {}) {
  const commands = [], sent = [];
  const stream = new ScrcpyStream({
    serial: 'local', sessionId: 'live', serverPath: new URL(import.meta.url),
    emit: event => sent.push(event),
    adb: {
      connect: async () => {},
      async run(_serial, args) {
        commands.push(args);
        return { exitCode: 0, stdout: '' };
      },
    },
    createProcess: () => assert.fail('an aborted stream must never launch a process'),
    ...overrides,
  });
  return { stream, commands, sent };
}

test('concurrent viewers cannot acquire a second ADB port for one stream', async () => {
  const { stream, commands } = fixture({ controlOnly: true });
  const forward = Promise.withResolvers(), proceed = Promise.withResolvers();
  const run = stream.adb.run;
  stream.adb.run = async (serial, args) => {
    const result = await run(serial, args);
    if (args[0] !== 'forward' || args[1] !== 'tcp:0') return result;
    forward.resolve();
    await proceed.promise;
    return { exitCode: 0, stdout: '27011' };
  };
  const callers = Array.from({ length: 10 }, () => assert.rejects(stream.start()));
  await forward.promise;
  const close = stream.close();
  proceed.resolve();
  await Promise.all([...callers, close]);
  assert.equal(commands.filter(args => args[0] === 'push').length, 1);
  assert.deepEqual(commands.filter(args => args[0] === 'forward').map(args => args[1]), ['tcp:0', '--remove']);
});

test('stop joins late forward allocation and never starts a cancelled control channel', async () => {
  for (const stage of ['push', 'forward']) for (const outcome of ['ok', 'error', 'reject']) {
    const { stream, commands } = fixture({ controlOnly: true });
    const waiting = Promise.withResolvers(), proceed = Promise.withResolvers();
    const run = stream.adb.run;
    stream.adb.run = async (serial, args) => {
      const result = await run(serial, args);
      if (args[0] !== stage || args[1] === '--remove') return result;
      waiting.resolve();
      await proceed.promise;
      if (outcome === 'reject') throw new Error('injected failure');
      return { exitCode: outcome === 'error' ? 1 : 0, stdout: '27011' };
    };
    const startup = assert.rejects(stream.start(), error => error.name !== 'AssertionError');
    await waiting.promise;
    const stop = stream.close();
    assert.equal(stream.close(), stop);
    assert.equal(stream.closed, true);
    assert.equal(commands.some(args => args[1] === '--remove' || args[1] === 'rm'), false);
    proceed.resolve();
    await Promise.all([startup, stop]);
    const released = commands.filter(args => args[1] === '--remove');
    assert.deepEqual(released, stage === 'forward' && outcome === 'ok' ? [['forward', '--remove', 'tcp:27011']] : []);
    assert.deepEqual(commands.filter(args => args[1] === 'rm'), [['shell', 'rm', '-f', commands[0][2]]]);
    if (stage === 'push') assert.equal(commands.some(args => args[0] === 'forward'), false);
    const count = commands.length;
    await assert.rejects(stream.start());
    assert.equal(commands.length, count);
  }
});

test('abort closes a local socket before the scrcpy handshake byte arrives', { timeout: 5000 }, async () => {
  const controller = new AbortController();
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  let socket;
  try {
    const opened = once(server, 'connection');
    const handshake = connectVideoPortWithHandshake(server.address().port, 15000, controller.signal);
    [socket] = await opened;
    const closed = once(socket, 'close');
    socket.resume();
    const cancelled = assert.rejects(handshake, /test abort/);
    controller.abort(new Error('test abort'));
    await Promise.all([cancelled, closed]);
  } finally {
    controller.abort();
    socket?.destroy();
    await new Promise(resolve => server.close(resolve));
  }
});

test('an error closing touch control does not orphan sockets, the process or ADB resources', async () => {
  const { stream, commands } = fixture();
  const closed = [];
  stream.nativeTouch = {
    releaseInput() { throw new Error('lost input'); },
    close: async () => { throw new Error('close failed'); },
  };
  stream.deviceServerPath = '/data/local/tmp/test.jar';
  stream.port = 24567;
  for (const name of ['controlSocket', 'audioSocket', 'videoSocket']) {
    stream[name] = Object.assign(new EventEmitter(), { destroy() { closed.push(name); } });
  }
  stream.process = { kill: signal => closed.push(signal) };
  await assert.rejects(stream.close(), /close failed/);
  assert.deepEqual(closed.sort(), ['SIGTERM', 'audioSocket', 'controlSocket', 'videoSocket']);
  assert.deepEqual(commands, [['forward', '--remove', 'tcp:24567'], ['shell', 'rm', '-f', stream.deviceServerPath]]);
});

test('media arriving after stop cannot revive a retired stream at any packet boundary', async () => {
  for (const kind of ['readVideo', 'readAudio']) for (const phase of ['header', 'payload']) {
    for (const flag of [1n << 61n, 1n << 62n]) {
      const { stream, sent } = fixture({ audioEnabled: true });
      const packet = Buffer.alloc(12);
      packet.writeBigUInt64BE(flag);
      packet.writeUInt32BE(3, 8);
      const waiting = Promise.withResolvers(), late = Promise.withResolvers();
      stream.videoConfig = { data: 'old' };
      const read = stream[kind]({ read: async length => {
        if (length === 12 && phase === 'payload') return packet;
        waiting.resolve();
        return late.promise;
      } });
      await waiting.promise;
      await stream.close();
      const count = sent.length;
      late.resolve(phase === 'header' ? packet : Buffer.of(1, 2, 3));
      await read;
      stream.resendConfig(true);
      stream.forwardVideoFrame({ keyframe: true }, Buffer.of(1));
      assert.equal(sent.length, count);
      assert.equal(stream.hasControl(), false);
      assert.throws(() => stream.setAudio(true));
    }
  }
});

test('a standard external abort during ADB forward releases the port and preserves its read-only reason', async () => {
  for (const reason of [undefined, new DOMException('timeout', 'TimeoutError'), null]) {
    const { stream, commands } = fixture({ controlOnly: true });
    const abort = new AbortController();
    const run = stream.adb.run;
    stream.adb.run = async (serial, args) => {
      const result = await run(serial, args);
      if (args[1] !== 'tcp:0') return result;
      abort.abort(reason);
      return { exitCode: 0, stdout: '27011' };
    };
    await assert.rejects(stream.start({ signal: abort.signal }), error => error === abort.signal.reason);
    assert.equal(stream.closed, true);
    assert.deepEqual(commands.slice(-2), [
      ['forward', '--remove', 'tcp:27011'], ['shell', 'rm', '-f', commands[0][2]],
    ]);
  }
});

test('failed audio drops partial data and closes the socket without interrupting video', async () => {
  for (const mode of ['truncated', 'malformed', 'io-error']) {
    let failures = 0;
    const { stream, sent } = fixture({ audioEnabled: true, onAudioFailure: () => failures++ });
    const socket = Object.assign(new EventEmitter(), {
      destroyed: false, destroy() { this.destroyed = true; this.emit('close'); },
    });
    const reader = new SocketReader(socket);
    stream.audioSocket = socket;
    const opening = stream.openAudio(reader, new AbortController().signal);
    socket.emit('data', Buffer.from('opus'));
    await opening;
    const rejected = assert.rejects(stream.audioTask);
    const header = Buffer.alloc(12);
    header.writeUInt32BE(mode === 'malformed' ? MAX_PACKET_BYTES + 1 : MAX_PACKET_BYTES, 8);
    socket.emit('data', header);
    await Promise.resolve();
    socket.emit('data', Buffer.of(1));
    socket.emit('data', Buffer.of(2));
    if (mode === 'truncated') socket.emit('close');
    if (mode === 'io-error') socket.emit('error', new Error('injected read error'));
    await rejected;
    assert.equal(socket.destroyed, true);
    assert.equal(stream.audioSocket, undefined);
    assert.equal(stream.audioAvailable, false);
    assert.equal(stream.audioEnabled, false);
    assert.equal(failures, 1);
    socket.emit('data', Buffer.of(3));
    await assert.rejects(reader.read(1));
    assert.equal(reader.waiting.length, 0);
    stream.videoConfig = { type: 'video-config', data: 'config' };
    stream.forwardVideoFrame({ keyframe: true }, Buffer.of(1));
    assert.equal(sent.at(-1).type, 'video-frame');
    await stream.close();
  }
});
