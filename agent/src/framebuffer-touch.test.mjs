import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { FramebufferTouch, fingerPoint, matchesDigitizer } from './framebuffer-touch.mjs';
import { EmulatorFramebuffer } from './emulator-framebuffer.mjs';
import { protoBytes } from './emulator-rtc-signaling.mjs';
import { readTouchGeometry } from './touch-geometry.mjs';
import { ScrcpyStream } from './scrcpy-stream.mjs';

const sessionId = '2700cf86-5eda-498f-bbf7-f1c92296ca43';
const serial = 'rdf-' + sessionId + ':5555';
const screen = { width: 1080, height: 2400 };
const input = 'Sources: KEYBOARD | TOUCHSCREEN | STYLUS\n' +
  '  Viewport INTERNAL: displayId=0, orientation=0, logicalFrame=[0,0,1080,2400], ' +
  'physicalFrame=[0,0,1080,2400], deviceSize=[1080,2400]';
const gesture = (action, pointerId = 0) => ({ action, pointerId, x: 287, y: 639, width: 576, height: 1280 });
const status = protoBytes(5, Buffer.concat(Object.entries(screen).map(([name, value]) => protoBytes(1,
  Buffer.concat([protoBytes(1, Buffer.from('hw.lcd.' + name)), protoBytes(2, Buffer.from(String(value)))])
))));

function mockControl(stream, writes) {
  const socket = Object.assign(new EventEmitter(), {
    destroyed: false, writableLength: 0,
    write(bytes) {
      writes.push(bytes);
      if (bytes[0] === 9) this.emit('data', Buffer.concat([Buffer.of(1), bytes.subarray(1, 9)]));
    },
    destroy() { this.destroyed = true; },
  });
  stream.bindControl(socket);
}

function fixture({ stdout = input, start, createFinger, adb } = {}) {
  const calls = [], writes = [];
  const client = Object.assign(new EventEmitter(), { close() {}, destroy() {} });
  const control = new FramebufferTouch({ sessionId, serial,
    connect: () => client, serverPath: fileURLToPath(import.meta.url),
    adb: adb ?? { run: async () => ({ exitCode: 0, stdout }) },
    createFinger: createFinger ?? (args => {
      const finger = new ScrcpyStream(args);
      finger.start = async options => {
        await start?.(options);
        mockControl(finger, writes);
      };
      return finger;
    }) });
  control.rpc = async (method, bytes) => {
    if (method === 'getStatus') return status;
    if (bytes.length > 0) calls.push(method);
  };
  return { control, calls, writes };
}

test('hybrid detection requires both sources on one device and a full-size logical display', async () => {
  for (const [info, expected] of [[input, true], [input.replace(' | STYLUS', ''), false],
    [input.replace(' | STYLUS', '\nSources: STYLUS'), false],
    [input.replace('physicalFrame=[0', 'physicalFrame=[10'), false],
    [input.replace('logicalFrame=[0,0,1080', 'logicalFrame=[0,0,720'), false],
    ['SurfaceOrientation: 0', false]]) {
    const display = await readTouchGeometry({ run: async () => ({ exitCode: 0, stdout: info }) }, serial);
    assert.equal(matchesDigitizer(screen, display), expected);
    const { control } = fixture({ stdout: info });
    await control.prepare();
    assert.equal(Boolean(control.usingFinger), expected);
    await control.close();
  }
  const { control } = fixture({ stdout: input, start: async () => { throw new Error('device offline'); } });
  await control.prepare();
  assert.equal(control.finger.closed, true);
  assert.equal(control.ready, true);
  await control.close();
});

test('the SDK keeps ownership on a stale or unconfirmed Android display, including half turns', async () => {
  let snapshot = input, queries = 0;
  const { control, writes, calls } = fixture({ adb: { run: async () => {
    queries++;
    return { exitCode: 0, stdout: snapshot };
  } } });
  await control.prepare();
  assert.equal(queries, 1);
  for (const [info, expectFinger] of [
    [input.replace('orientation=0', 'orientation=2'), false],
    [input.replace('orientation=0', 'orientation=1').replaceAll('1080,2400', '2400,1080'), false],
    [input.replace('logicalFrame=[0,0,1080', 'logicalFrame=[0,0,720'), false],
    ['', false], [input, true],
  ]) {
    snapshot = info;
    await control.selectFinger(0);
    assert.equal(control.usingFinger, expectFinger);
    const previous = queries;
    control.setGeometry({ ...screen, rotation: 0 });
    for (const action of ['down', 'move', 'up']) {
      assert.equal(control.sendTouch(gesture(action)), true);
      if (action === 'down') await control.selectFinger(2);
      assert.equal(control.usingFinger, expectFinger);
    }
    assert.equal(queries, previous);
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(queries, 6);
  assert.equal(calls.length, 12);
  assert.equal(writes.length, 3);
  await control.close();
});

test('generated scaled touches keep endpoints, rotation and a single owner on release or lost socket', async () => {
  let seed = 0x1742f;
  const rnd = n => (seed = Math.imul(1664525, seed) + 1013904223 >>> 0) % n;
  for (let i = 0; i < 80; i++) {
    const { control, calls, writes } = fixture();
    await control.prepare();
    const rotation = i % 4;
    control.setGeometry({ ...screen, rotation });
    const [w, h] = rotation % 2 ? [2400, 1080] : [1080, 2400];
    const [width, height] = rotation % 2 ? [1280, 576] : [576, 1280];
    const steps = 2 + rnd(12);
    const mode = rnd(3);
    const id = rnd(10);
    for (let j = 0; j < steps; j++) {
      const action = j === 0 ? 'down' : j === steps - 1 ? 'up' : 'move';
      const x = j === 0 ? 0 : j === 1 ? width - 1 : rnd(width);
      const y = j === 0 ? height - 1 : j === 1 ? 0 : rnd(height);
      const value = { action, pointerId: id, width, height, x, y };
      if (j === 1 && mode === 1) {
        await control.releaseInput();
        assert.equal(writes.length, 2);
        assert.equal(writes[1][1], 1);
        assert.equal(control.ownedPointers.size, 0);
        break;
      }
      if (j === 1 && mode === 2) control.finger.controlSocket.destroy();
      assert.equal(control.sendTouch(value), true);
      assert.equal(control.ownedPointers.size, action === 'up' ? 0 : 1);
      assert.deepEqual(calls, []);
      if (mode === 2 && j > 0) { assert.equal(writes.length, 1); continue; }
      const msg = writes[j];
      assert.equal(msg[0], 2);
      assert.equal(msg[1], { down: 0, up: 1, move: 2 }[action]);
      assert.equal(msg.readBigUInt64BE(2), BigInt(id));
      assert.equal(msg.readUInt16BE(18), w);
      assert.equal(msg.readUInt16BE(20), h);
      assert.ok(Math.abs(msg.readInt32BE(10) - x / (width - 1) * (w - 1)) <= .500001);
      assert.ok(Math.abs(msg.readInt32BE(14) - y / (height - 1) * (h - 1)) <= .500001);
    }
    assert.equal(control.ownedPointers.size, 0);
    if (mode === 2) {
      assert.equal(control.sendTouch(gesture('down')), true);
      assert.equal(control.sendTouch(gesture('up')), true);
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(calls, ['sendTouch', 'sendTouch']);
    }
    await Promise.all([control.close(), control.close()]);
    assert.equal(control.finger.closed, true);
  }
  for (const bad of [{ x: -1 }, { y: 1280 }, { width: 1 }, { height: 8193 }, { x: .1 }, { y: NaN }]) {
    assert.throws(() => fingerPoint({ ...gesture('down'), ...bad }, { ...screen, rotation: 0 }));
  }
});

test('keyboard uses one ordered guest channel with no replay on failure, reset or expiration', async t => {
  const { control, calls, writes } = fixture();
  const stream = new EmulatorFramebuffer({ sessionId, serial, now: () => 10 });
  stream.touchControl = control;
  t.after(() => control.close());
  await control.prepare();
  let seed = 0x726466;
  const texts = ['a', '!', ' ', 'Привет, Ёж!', '🚀', 'ё'.repeat(1000)];
  for (let i = 0; i < 160; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const mode = seed % 9;
    const event = mode === 0 ? { kind: 'key', keyCode: 67 } : { kind: 'text', text: texts[(seed >>> 12) % texts.length] };
    const count = writes.length;
    if (mode === 1) {
      await assert.rejects(stream.input({ ...event, inputDeadline: 10 }));
    } else if (mode === 2) {
      const canceled = stream.input(event);
      await Promise.all([assert.rejects(canceled), stream.releaseInput()]);
    } else if (mode === 3) {
      await assert.rejects(stream.input({ kind: 'key', keyCode: 164 }));
    } else if (mode === 4) {
      control.finger.controlSocket.writableLength = 128 * 1024;
      await assert.rejects(stream.input(event));
      control.finger.controlSocket.writableLength = 0;
    } else {
      assert.deepEqual(await stream.input(event), { ok: true });
      const packet = writes[count];
      if (event.kind === 'key') {
        assert.equal(packet[0], 0);
        assert.equal(packet.readUInt32BE(2), 67);
      } else {
        const paste = !/^[ -~]$/.test(event.text);
        assert.equal(packet[0], paste ? 9 : 1);
        assert.equal(packet.subarray(paste ? 14 : 5).toString(), event.text);
      }
    }
    assert.equal(writes.length - count, mode >= 1 && mode <= 4 ? 0 : 1);
    assert.deepEqual(calls, []);
  }
  const count = writes.length;
  control.finger.controlSocket.write = message => {
    writes.push(message);
    throw new Error('partial write');
  };
  await assert.rejects(stream.input({ kind: 'text', text: 'мир' }), /partial write/);
  assert.equal(writes.length, count + 1);
  assert.deepEqual(calls, []);
  control.finger.controlSocket.destroy();
  await stream.input({ kind: 'key', keyCode: 67 });
  assert.deepEqual(calls, ['sendKey']);
});

test('keyboard cannot overtake a pending SDK contact or outlive the epoch while waiting', async () => {
  for (const nativeVideo of [true, false]) for (const mode of ['ok', 'expired', 'released', 'failed']) {
    const { control, writes } = fixture();
    await control.prepare();
    control.setGeometry({ ...screen, rotation: 0 });
    control.usingFinger = false;
    let now = 0, ack, count = 0;
    const options = { sessionId, serial, now: () => now };
    const stream = nativeVideo ? new EmulatorFramebuffer(options) : new ScrcpyStream(options);
    if (nativeVideo) stream.touchControl = control;
    else {
      stream.nativeTouch = control;
      mockControl(stream, writes);
    }
    control.rpc = async method => {
      assert.equal(method, 'sendTouch');
      if (++count === 1) {
        await new Promise(resolve => { ack = resolve; });
        if (mode === 'failed') throw new Error('device lost');
      }
    };
    assert.ok(control.sendTouch(gesture('down')));
    assert.ok(control.sendTouch(gesture('up')));
    const input = stream.input({ kind: 'text', text: 'Ю', inputDeadline: 40 });
    const check = mode === 'ok' ? input : assert.rejects(input);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(writes.length, 0);
    assert.equal(count, 1);
    if (mode === 'expired') now = 40;
    const release = mode === 'released' ? stream.releaseInput() : null;
    ack();
    await Promise.all([check, release]);
    assert.equal(writes.length, mode === 'ok' ? 1 : 0);
    if (mode === 'ok') assert.equal(count, 2);
    assert.equal(control.idleWaiters.length, 0);
    await control.close();
  }
});

test('control-only handshake opens one socket, no media, and cleans up even if stopped during forward', async t => {
  for (const cancel of [false, true]) {
    const server = net.createServer(socket => {
      socket.on('error', () => {});
      socket.write(Buffer.from([0]));
      let packet = Buffer.alloc(0);
      const size = 14 + Buffer.byteLength('ёж');
      socket.on('data', bytes => {
        if (packet.length >= size) return;
        packet = Buffer.concat([packet, bytes]);
        if (packet.length < size) return;
        assert.equal(packet[0], 9);
        assert.equal(packet.subarray(14, size).toString(), 'ёж');
        socket.write(Buffer.concat([Buffer.of(1), packet.subarray(1, 9)]));
      });
    });
    t.after(() => server.close());
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = server.address().port;
    let launched = 0, release, forwarded;
    const pending = new Promise(resolve => { forwarded = resolve; });
    const commands = [];
    const adb = { connect: async () => {}, run: async (target, args) => {
      assert.equal(target, serial);
      commands.push(args);
      if (args[1] === 'tcp:0') {
        forwarded();
        if (cancel) await new Promise(resolve => { release = resolve; });
        return { exitCode: 0, stdout: String(port) };
      }
      return { exitCode: 0, stdout: input };
    } };
    const { control } = fixture({ adb, createFinger: options => {
      const channel = new ScrcpyStream({ ...options, createEmulatorTouch: assert.fail, emit: assert.fail });
      channel.launchServer = args => {
        launched++;
        for (const flag of ['video=false', 'audio=false', 'control=true', 'clipboard_autosync=false', 'power_on=false']) {
          assert.ok(args.includes(flag));
        }
      };
      return channel;
    } });
    t.after(() => control.close());
    const starting = control.prepare();
    await pending;
    if (cancel) {
      const stopped = control.close();
      release();
      await assert.rejects(starting, { name: 'AbortError' });
      await stopped;
    } else {
      await starting;
      assert.equal(control.usingFinger, true);
      assert.equal(control.finger.videoSocket, undefined);
      assert.equal(control.finger.audioSocket, undefined);
      assert.equal(control.finger.requestKeyframe(), false);
      assert.equal(control.finger.controlSocket.listenerCount('data'), 1);
      assert.deepEqual(await control.sendKeyboard({ kind: 'text', text: 'ёж' }), { ok: true });
      control.setGeometry({ ...screen, rotation: 0 });
      assert.equal(control.sendTouch(gesture('down')), true);
      await control.close();
    }
    assert.equal(launched, cancel ? 0 : 1);
    assert.deepEqual(commands.filter(cmd => cmd[1] === '--remove'), [['forward', '--remove', 'tcp:' + port]]);
    assert.deepEqual(commands.filter(cmd => cmd[1] === 'rm'), [['shell', 'rm', '-f', control.finger.deviceServerPath]]);
    assert.equal(control.finger.closed, true);
  }
});
