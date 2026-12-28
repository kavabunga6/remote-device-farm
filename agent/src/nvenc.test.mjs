import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { NvencPackets, splitIdr } from './nvenc-packets.mjs';
import { NvencStream } from './nvenc-stream.mjs';
import { StreamManager } from './scrcpy.mjs';

const sessionId = 'afe00440-0000-4040-8000-0123456789ab';
const serial = 'rdf-' + sessionId + ':5555';
const config = Buffer.from('000000016742c01f0000016801', 'hex');
const picture = Buffer.from('0000016588', 'hex');
const delta = Buffer.from('0000000141ab', 'hex');
function packet(pts, key, w = 576, h = 1280) {
  const b = Buffer.alloc(20), data = key ? Buffer.concat([config, picture]) : delta;
  b.writeUInt32BE(data.length); b.writeUInt16BE(w, 4); b.writeUInt16BE(h, 6);
  b.writeBigUInt64BE(BigInt(pts), 8); b.writeUInt32BE(+key, 16);
  return Buffer.concat([b, data]);
}
function rng(seed) { return () => (seed = Math.imul(1664525, seed) + 1013904223 >>> 0); }

test('generated NVENC fragmentation, dimensions, timestamp and Annex B boundaries', () => {
  for (let seed = 1; seed <= 80; seed++) {
    const random = rng(seed);
    const bytes = Buffer.concat(Array.from({ length: 60 }, (_, i) => packet(i, i % 7 === 0)));
    const out = [], reader = new NvencPackets(frame => out.push(frame), 1280);
    for (let pos = 0; pos < bytes.length;) {
      const n = random() % 129 + 1;
      reader.push(bytes.subarray(pos, pos + n)); pos += n;
    }
    assert.equal(out.length, 60);
    for (const [i, frame] of out.entries()) {
      assert.equal(frame.timestamp, i);
      if (frame.keyframe) assert.deepEqual(splitIdr(frame.data), { config: config.toString('base64'), data: picture });
      else assert.deepEqual(frame.data, delta);
    }
    assert.throws(() => reader.push(packet(seed % 60, true)));
  }
  for (const dim of [0, 1, 579, 1281, 65535]) {
    assert.throws(() => new NvencPackets(assert.fail, 1280).push(packet(0, true, dim)));
    assert.throws(() => new NvencPackets(assert.fail, 1280).push(packet(0, true, 720, dim)));
  }
  for (const [at, n] of [[0, 0], [0, 4194305], [0, 0xffffffff], [16, 8], [8, 0x200000]]) {
    const b = packet(1, true); b.writeUInt32BE(n, at);
    assert.throws(() => new NvencPackets(assert.fail, 1280).push(b));
  }
  for (const data of [config, picture, Buffer.from('0001', 'hex'), Buffer.concat([config, delta])])
    assert.throws(() => splitIdr(data));
});

test('requested caps enforce dimensions and pixel budget in both orientations', () => {
  const rand = rng(4674);
  const samples = [[1080, 2400], [2400, 1080], [1082, 2400], [2400, 2400], [2402, 2], [2400, 2], [1282, 720]];
  for (let i = 0; i < 400; i++) samples.push([rand() % 1300 * 2, rand() % 1300 * 2]);
  for (const [w, h] of samples) for (const side of [720, 960, 1280, 1600, 1920, 2340, 2400]) {
    const data = packet(1, true, w, h);
    const valid = w > 0 && h > 0 && Math.max(w, h) <= side && w * h <= 2592000;
    const out = [], reader = new NvencPackets(frame => out.push([frame.width, frame.height]), side);
    const split = 1 + rand() % 19;
    reader.push(data.subarray(0, split));
    if (valid) reader.push(data.subarray(split));
    else assert.throws(() => reader.push(data.subarray(split)));
    assert.deepEqual(out, valid ? [[w, h]] : []);
  }
});

function fixture(options = {}, expectedArgs = ['rdf-' + sessionId, '2400']) {
  const events = [], child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stdin: new PassThrough(), pid: 99, signalCode: null, exitCode: null,
    kill(signal) { this.signalCode = signal; this.emit('close', null); },
  });
  const control = { prepare: async () => ({ width: 1080, height: 2400 }), rpc: async () => {},
    releaseInput: async () => {}, close: async () => {} };
  const stream = new NvencStream({ sessionId, serial, createTouch: () => control, emit: event => events.push(event),
    launch: (path, args, opts) => {
      assert.equal(path, '/opt/rdf/rdf-nvenc'); assert.deepEqual(args, expectedArgs);
      assert.ok(!opts.env.AGENT_TOKEN); return child;
    }, ...options });
  return { stream, events, child };
}
const turn = () => new Promise(resolve => setImmediate(resolve));

test('switching from finger to SDK input refreshes the marker without switching the encoder', async () => {
  const { stream, events, child } = fixture();
  const ready = stream.start();
  await turn();
  const control = stream.touchControl;
  control.usingFinger = true;
  control.setGeometry = () => {};
  control.sendTouch = () => { control.usingFinger = false; return true; };
  child.stdout.write(packet(1, true));
  await ready;
  await stream.touch({ action: 'down', x: 10, y: 30, viewportWidth: 576, viewportHeight: 1280 });
  await stream.touch({ action: 'up', x: 10, y: 30, viewportWidth: 576, viewportHeight: 1280 });
  assert.deepEqual(events.filter(e => e.type === 'video-config').map(e => [e.encoder, e.nativeTouches, e.touchViewport]),
    [['nvenc', false, true], ['nvenc', true, true]]);
  assert.equal(child.signalCode, null);
  await stream.close();
});

test('generated frame loss/requests/reconnect never forward broken chains or frames after close', async () => {
  for (let seed = 0; seed < 32; seed++) {
    const random = rng(seed);
    let send = true, needIdr = true, time = 0;
    const { stream, events, child } = fixture({ canEmitVideo: () => send, now: () => time });
    const ready = stream.start(); await turn();
    for (let i = 0; i < 80; i++) {
      const action = random() % 9;
      if (action === 0) send = !send;
      if (action === 1) stream.resendConfig(true);
      time += 17;
      const key = !i || action === 3;
      const before = events.length;
      child.stdout.write(packet(time, key));
      const frames = events.slice(before).filter(e => e.type === 'video-frame');
      if (!send) needIdr = true;
      else if (key) needIdr = false;
      assert.equal(frames.length, needIdr ? 0 : 1);
      if (frames.length) assert.deepEqual(frames[0].data, key ? picture : delta);
    }
    await ready;
    const first = events.find(e => e.type === 'video-config');
    assert.equal(first.encoder, 'nvenc'); assert.equal(first.data, config.toString('base64'));
    await Promise.all([stream.close(), stream.close()]);
    const count = events.length;
    child.stdout.write(packet(9999, true)); stream.resendConfig(true);
    assert.equal(events.length, count); assert.equal(child.signalCode, 'SIGTERM');
  }
});

test('missing helper, cancelled startup, foreign serial and late errors clean up safely', async () => {
  const foreign = fixture({ serial: serial.replace('afe0','aaa0') });
  await assert.rejects(foreign.stream.start()); assert.equal(foreign.stream.child, undefined);
  for (const action of ['error','stop','bad packet','timeout']) {
    const { stream, child } = fixture({ startTimeoutMs: 60 });
    const ready = assert.rejects(stream.start()); await turn();
    if (action === 'error') child.emit('error', new Error('test'));
    if (action === 'stop') void stream.close();
    if (action === 'bad packet') child.stdout.write(Buffer.alloc(20));
    await ready; await stream.close();
    child.stdin.emit('error', new Error('late'));
    assert.equal(child.signalCode, 'SIGTERM');
  }
});

test('source switch, rotation or encoder failure retires one NVENC process and starts scrcpy', async () => {
  for (const action of ['switch', 'rotate', 'failure', 'unavailable']) {
    let child, starts = 0;
    const manager = new StreamManager({
      createNativeStream: opts => {
        if (action === 'unavailable') return null;
        const f = fixture(opts); child = f.child;
        setImmediate(() => child.stdout.write(packet(10, true))); return f.stream;
      },
      createScrcpyStream: () => ({ start: async () => { starts++; }, close: async () => {} }),
      emit: () => {},
    });
    const started = await manager.start(sessionId, serial);
    if (action !== 'unavailable') assert.equal(started.mode, 'nvenc');
    if (action === 'switch') await manager.start(sessionId, serial, { captureDisplay: true });
    if (action === 'rotate') await manager.captureRotatedDisplay(sessionId, serial);
    if (action === 'failure') { child.stdout.emit('error', new Error('closed')); await turn(); }
    assert.equal(starts, 1);
    if (child) assert.equal(child.signalCode, 'SIGTERM');
    await manager.dispose(sessionId);
  }
});

test('a static screen after relay backpressure recovers once without another delta', async () => {
  let available = false;
  const { stream, events, child } = fixture({ canEmitVideo: () => available });
  const ready = stream.start(); await turn();
  child.stdout.write(packet(1, true)); await ready;
  assert.deepEqual(events.map(x => x.type), ['video-config']);
  const timer = stream.retryTimer;
  for (let i = 0; i < 50; i++) stream.requestKeyframe();
  assert.ok(timer); assert.equal(stream.retryTimer, timer);
  const resumed = new Promise(resolve => child.stdin.once('data', resolve));
  available = true;
  await Promise.race([resumed, new Promise(resolve => setTimeout(resolve, 600))]);
  assert.ok(Number.isFinite(stream.lastRequest));
  child.stdout.write(packet(2, true));
  assert.equal(events.at(-1).type, 'video-frame');
  assert.equal(stream.retryTimer, null);
  await stream.close();
});

test('automatic capture retires each helper before the next, ignores late exits and preserves input', async () => {
  for (const cancel of [true, false]) {
    const captures = [];
    let release;
    const { stream, events } = fixture({ launch: (_path, [, side]) => {
      assert.equal(captures.filter(c => !c.signalCode).length, 0);
      const child = fixture().child;
      captures.push(Object.assign(child, { side }));
      if (cancel) child.kill = () => { release = () => child.emit('close', null); };
      return child;
    } });
    const ready = stream.start(); await turn();
    let pts = 0;
    for (const side of [2400, 1920, 1600]) {
      const current = captures.at(-1);
      assert.equal(current.side, String(side));
      for (let i = 0; i < 36; i++) {
        const b = packet(pts += 30000, i === 0, side * 0.45, side);
        b.writeUInt16BE(27000, 16);
        current.stdout.write(b);
      }
      await ready;
      if (cancel) {
        const closed = stream.close();
        release();
        await closed;
        assert.equal(captures.length, 1);
        break;
      }
      await turn();
      assert.equal(stream.hasControl(), true);
      const n = events.length;
      current.stdout.write(packet(++pts, true));
      current.stdout.emit('error', new Error('retired'));
      assert.equal(events.length, n);
    }
    if (!cancel) {
      assert.deepEqual(captures.map(c => c.side), ['2400', '1920', '1600', '1280']);
      const child = captures.at(-1);
      child.stdout.write(packet(pts += 16667, false));
      assert.equal(stream.videoConfig.height, 1600);
      child.stdout.write(packet(pts += 16667, true));
      assert.deepEqual(events.filter(e => e.type === 'video-config').map(e => e.height), [2400, 1920, 1600, 1280]);
      await stream.close();
    }
  }
});

test('native, intermediate steps, manual caps and pixel limits reach the helper', async () => {
  for (const [width, height, streamMaxSize, expected] of [[1080, 2400, 0, 2400], [2400, 1080, 1600, 1600],
    [1440, 3200, undefined, 2400], [576, 1280, 1920, 1280], [1700, 1700, 0, 1600], [1080, 2340, undefined, 2340]]) {
    const { stream, child } = fixture({ streamMaxSize, createTouch: () => ({
      prepare: async () => ({ width, height }), rpc: async () => {},
      releaseInput: async () => {}, close: async () => {},
    }) }, ['rdf-' + sessionId, String(expected)]);
    const ready = stream.start(); await turn();
    child.stdout.write(packet(1, true, width > height ? expected : 576, width > height ? 576 : expected));
    await ready;
    assert.equal(Math.max(stream.videoConfig.width, stream.videoConfig.height), expected);
    await stream.close();
  }
});

test('each NVENC orientation maps touch using the last delivered frame, without a new screenshot', async () => {
  let rotation;
  const { stream, child } = fixture({ createTouch: () => ({
    prepare: async () => ({ width: 1080, height: 2400 }),
    rpc: async method => assert.equal(method, 'sendKey'),
    setGeometry: geometry => { rotation = geometry.rotation; }, sendTouch: () => true,
    releaseInput: async () => {}, close: async () => {},
  }) });
  const ready = stream.start(); await turn();
  for (let i = 0; i < 12; i++) {
    const next = packet(i, true);
    next.writeUInt32BE(((i % 4) << 1) | 1, 16);
    child.stdout.write(next);
    await ready;
    await stream.touch({ action: 'down', x: 1, y: 1 });
    assert.equal(rotation, i % 4);
    await stream.touch({ action: 'up', x: 1, y: 1 });
  }
  await stream.close();
});

test('downshift waits for release and maps delayed events against the displayed frame only', async () => {
  const ownedPointers = new Set(), points = [];
  let latest;
  const { stream } = fixture({
    launch: () => (latest = fixture().child),
    createTouch: () => ({
      prepare: async () => ({ width: 1080, height: 2400 }), rpc: async () => {},
      releaseInput: async () => {}, close: async () => {}, setGeometry() {}, ownedPointers,
      sendTouch(p) {
        points.push([p.width, p.height]);
        if (p.action === 'down') ownedPointers.add(0);
        if (p.action === 'up') ownedPointers.delete(0);
        return true;
      },
    }),
  });
  const ready = stream.start(); await turn();
  const first = latest;
  first.stdout.write(packet(1, true, 1080, 2400));
  await ready;
  const old = { x: 900, y: 2000, viewportWidth: 1080, viewportHeight: 2400 };
  await stream.touch({ action: 'down', ...old });
  for (let i = 1; i <= 40; i++) {
    const b = packet(i * 30000, false, 1080, 2400);
    b.writeUInt16BE(22000, 16);
    first.stdout.write(b);
  }
  await turn();
  assert.equal(first.signalCode, null);
  await stream.touch({ action: 'up', ...old });
  first.stdout.write(packet(1300000, false, 1080, 2400));
  await turn();
  assert.notEqual(latest, first);
  await stream.touch({ action: 'down', ...old });
  latest.stdout.write(packet(1500000, true, 864, 1920));
  await stream.touch({ action: 'move', ...old });
  await stream.touch({ action: 'up', x: 720, y: 1600, viewportWidth: 864, viewportHeight: 1920 });
  assert.deepEqual(points, [[1080, 2400], [1080, 2400], [1080, 2400], [1080, 2400], [864, 1920]]);
  await assert.rejects(stream.touch({ action: 'down', ...old, viewportHeight: 2399 }));
  await stream.close();
});

test('NVENC filters the old angle, waits for an IDR and keeps the encoder and correct touch space', async () => {
  const { stream, child, events } = fixture();
  const start = stream.start(); await turn();
  child.stdout.write(packet(1, true, 1080, 2400)); await start;
  let released = 0, timestamp = 1;
  stream.touchControl.releaseInput = async () => { released++; };
  const rotations = [], geometry = [];
  stream.touchControl.rpc = async method => rotations.push(method);
  stream.touchControl.setGeometry = point => geometry.push(point);
  stream.touchControl.sendTouch = () => true;
  const frame = (rotation, key) => {
    const [w, h] = rotation % 2 ? [2400, 1080] : [1080, 2400];
    const b = packet(++timestamp, key, w, h);
    b.writeUInt16BE((rotation << 1) | +key, 18); child.stdout.write(b);
  };
  let before = 0;
  const random = rng(0x41819);
  for (let i = 0; i < 16; i++) {
    const next = (before + 1 + ((random() >>> 16) % 3)) % 4;
    const aligning = stream.alignDisplay(next);
    await turn();
    const at = events.length;
    frame(before, true); frame(next, false);
    assert.equal(events.length, at, 'stale frames and orphan deltas are not paintable');
    assert.ok((await stream.touch({ action: 'down', x: 15, y: 30, pointerId: 0 })).ignored);
    frame(next, true); await aligning;
    assert.equal(stream.rotation, next);
    assert.equal(events.at(-1).type, 'video-frame');
    assert.equal(events.at(-1).keyframe, true);
    assert.equal(child.signalCode, null);
    assert.equal(released, i + 1);
    assert.equal(rotations[i], 'setPhysicalModel');
    await stream.touch({ action: 'down', x: 15, y: 30, pointerId: 0 });
    assert.equal(geometry.at(-1).rotation, next);
    if ((next ^ before) & 1) {
      assert.ok((await stream.touch({ action: 'down', x: 15, y: 30, pointerId: 0,
        viewportWidth: stream.videoConfig.height, viewportHeight: stream.videoConfig.width })).ignored);
      assert.ok((await stream.touch({ action: 'up', x: 15, y: 30, pointerId: 0 })).ignored);
    }
    before = next;
  }
  await stream.close();
});

test('NVENC reconnect applies the lock before capture and waits for a verified landscape key', async () => {
  const { stream, child, events } = fixture({ displayRotation: 1 });
  const start = stream.start(); await turn();
  child.stdout.write(packet(1, true, 1080, 2400));
  assert.deepEqual(events, []);
  const key = packet(2, true, 2400, 1080); key.writeUInt16BE(3, 18);
  child.stdout.write(key); await start;
  assert.equal(stream.rotation, 1);
  assert.equal(events[0].encoder, 'nvenc');
  assert.equal(events[0].width, 2400);
  await stream.close();
});

test('rejected sensor commands fall back once and a disconnected or replaced viewer never starts scrcpy', async () => {
  for (const action of ['fallback', 'switch', 'stop', 'stop-after-rpc']) {
    let source, startCount = 0, resolve;
    const manager = new StreamManager({
      createNativeStream(options) {
        source = fixture(options);
        setImmediate(() => source.child.stdout.write(packet(1, true)));
        return source.stream;
      },
      createScrcpyStream: () => ({ start: async () => { startCount++; }, close: async () => {} }),
      emit() {},
    });
    await manager.start(sessionId, serial);
    source.stream.touchControl.rpc = () => new Promise(done => { resolve = done; });
    const align = manager.captureRotatedDisplay(sessionId, serial, 1);
    await turn(); assert.equal(typeof resolve, 'function');
    if (action === 'stop-after-rpc') { resolve(); await turn(); }
    if (action === 'switch') await manager.start(sessionId, serial, { captureDisplay: true });
    else if (action.startsWith('stop')) await manager.stop(sessionId);
    if (action === 'fallback') resolve(Promise.reject(new Error('unsupported sensor')));
    else resolve();
    await align;
    assert.equal(startCount, action.startsWith('stop') ? 0 : 1);
    assert.equal(source.child.signalCode, 'SIGTERM');
    await manager.dispose(sessionId);
  }
});

test('rotation with paused relay still confirms the angle, drops stale touches and resumes on an IDR', async () => {
  let allowed = true, releases = 0;
  const points = [], ownedPointers = new Set();
  const { stream, child, events } = fixture({ canEmitVideo: () => allowed });
  const start = stream.start(); await turn();
  child.stdout.write(packet(1, true, 1080, 2400)); await start;
  Object.assign(stream.touchControl, {
    ownedPointers, setGeometry() {},
    sendTouch(p) {
      if (p.action === 'down') ownedPointers.add(0);
      if (p.action === 'up') ownedPointers.delete(0);
      points.push(p.action); return true;
    },
    releaseInput: async () => { ownedPointers.clear(); releases++; },
  });
  const point = (action, w = 1080, h = 2400) => stream.touch({ action, x: 10, y: 20,
    pointerId: 0, viewportWidth: w, viewportHeight: h });
  await point('down');
  const resume = await stream.pauseForRotation();
  assert.equal(ownedPointers.size, 0); assert.equal(releases, 1);
  assert.ok((await point('move')).ignored);
  allowed = false;
  const aligned = stream.alignDisplay(1); await turn();
  const landscape = (i, key) => {
    const b = packet(i, key, 2400, 1080);
    b.writeUInt16BE(2 | +key, 18);
    child.stdout.write(b);
  };
  landscape(2, true); await aligned; resume();
  assert.equal(stream.rotation, 1); assert.equal(stream.needsKey, true);
  assert.equal(releases, 1); assert.ok((await point('up', 2400, 1080)).ignored);
  assert.ok((await point('down')).ignored);
  assert.ok((await point('move', 2400, 1080)).ignored);
  assert.ok((await point('up')).ignored);
  assert.deepEqual(points, ['down']);
  await assert.rejects(point('down', 1080, 2398));
  allowed = true; landscape(3, false);
  assert.equal(events.filter(x => x.type === 'video-frame').length, 1);
  landscape(4, true); landscape(5, false);
  assert.deepEqual(events.filter(x => x.type === 'video-frame').map(x => x.timestamp), [1, 4, 5]);
  await point('down', 2400, 1080); await point('up', 2400, 1080);
  assert.deepEqual(points, ['down', 'down', 'up']);
  await stream.close();
});
