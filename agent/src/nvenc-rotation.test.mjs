import assert from 'node:assert/strict';
import test from 'node:test';
import { EmulatorProvider } from './providers/emulator.mjs';
import { emulatorStreamFactories } from './emulator-streams.mjs';
import { protoFields } from './emulator-rtc-signaling.mjs';
import { alignedFrame, lockedRotation, rotationCommand } from './nvenc-rotation.mjs';

const serial = 'rdf-afe00440-0000-4040-8000-0123456789ab:5555';
const config = { emulatorStream: 'nvenc', slots: 1 };
function viewport(width, height, rotation) {
  return { exitCode: 0, stdout: 'Viewport displayId=0, orientation=' + rotation +
    ', deviceSize=[' + width + ',' + height + '], physicalFrame=[0,0,' + width + ',' + height + ']' };
}

test('generated verified display locks use the actual orientation even on landscape-native devices', async () => {
  let seed = 0x7ac1401;
  const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  for (const wide of [false, true]) {
    const w = wide ? 2560 : 1080, h = wide ? 1440 : 2400;
    const session = { serial, frameMapped: true, gpuBackend: 'cuda' };
    const events = [];
    let actual;
    const adb = {
      rotate: async (target, orientation, options) => {
        assert.equal(target, serial);
        assert.equal(options.emulator, true);
        events.push(orientation);
        return { orientation };
      },
      run: async (target, args, { signal }) => {
        assert.equal(target, serial); assert.deepEqual(args, ['shell', 'dumpsys', 'input']);
        assert.equal(signal.aborted, false);
        return actual;
      },
    };
    const streams = { controlStream: () => null, captureRotatedDisplay: async (...args) => events.push(args) };
    const provider = new EmulatorProvider({ config, adb, streams });
    for (let i = 0; i < 80; i++) {
      const rotation = (next() >>> 16) % 4;
      const [width, height] = rotation % 2 ? [h, w] : [w, h];
      const orientation = width > height ? 'landscape' : 'portrait';
      actual = viewport(width, height, rotation);
      assert.deepEqual(await provider.ops.rotate(session, { orientation }, { sessionId: 'mine' }), { orientation });
      assert.deepEqual(events.splice(0), [orientation, ['mine', serial, rotation]]);
      assert.equal(session.captureDisplay, undefined);
      const reconnect = emulatorStreamFactories(config, () => session).createNativeStream({ sessionId: 'mine' });
      assert.equal(reconnect.displayRotation, rotation);
      assert.ok(alignedFrame({ width: w, height: h }, rotation, { width, height, rotation }));
      assert.ok(!alignedFrame({ width: w, height: h }, rotation, { width: height, height: width, rotation }));
      assert.ok(!alignedFrame({ width: w, height: h }, rotation, { width, height, rotation: rotation ^ 2 }));
      const command = protoFields(rotationCommand(rotation));
      assert.equal(command.get(1), 1); assert.equal(command.get(4), 1);
      const xyz = protoFields(command.get(3)).get(1);
      assert.deepEqual([0, 4, 8].map(i => xyz.readFloatLE(i)), [0, 0, [0, 90, 180, -90][rotation]]);
    }
  }
  for (const bad of [-1, 4, 1.5, '1', null, NaN, undefined]) assert.throws(() => rotationCommand(bad));
});

test('read back an asynchronous lock and fail safely on unverified rotation or a failed Android command', async () => {
  let calls = 0;
  const adb = { run: async () => ++calls === 1 ? viewport(720, 1280, 0) : viewport(1280, 720, 3) };
  assert.equal(await lockedRotation(adb, serial, 'landscape'), 3);
  assert.equal(calls, 2);
  await assert.rejects(lockedRotation(adb, serial, 'auto'));
  for (const entry of [{ exitCode: 1 }, { exitCode: 0, stdout: 'SurfaceOrientation: 1' }, viewport(600, 600, 0),
    { exitCode: 0, stdout: '' }]) {
    const session = { serial, frameMapped: true, gpuBackend: 'cuda', displayRotation: 3 };
    const delivered = [];
    const streams = { controlStream: () => null, captureRotatedDisplay: async (...args) => delivered.push(args) };
    const provider = new EmulatorProvider({ config, streams, adb: {
      rotate: async () => ({ orientation: 'portrait' }), run: async () => entry,
    } });
    await provider.ops.rotate(session, { orientation: 'portrait' }, { sessionId: 'mine' });
    assert.equal(session.captureDisplay, true);
    assert.equal(session.displayRotation, undefined);
    assert.deepEqual(delivered, [['mine', serial, undefined]]);
  }
  const session = { serial, frameMapped: true, gpuBackend: 'cuda', displayRotation: 1 };
  const timeline = [];
  const active = { pauseForRotation: async () => { timeline.push('pause'); return () => timeline.push('resume'); } };
  const provider = new EmulatorProvider({ config, streams: { controlStream: () => active, captureRotatedDisplay: assert.fail },
    adb: { rotate: async () => { timeline.push('Android'); throw new Error('device gone'); }, run: assert.fail } });
  await assert.rejects(provider.ops.rotate(session, { orientation: 'portrait' }, { sessionId: 'mine' }), /device gone/);
  assert.deepEqual(timeline, ['pause', 'Android', 'resume']);
  assert.equal(session.displayRotation, 1);
  assert.equal(session.captureDisplay, undefined);
});

test('manual scrcpy, legacy capture, unavailable mapping and non-CUDA profiles never manipulate the sensor', async () => {
  for (const overrides of [{ captureDisplay: true }, { frameMapped: false }, { gpuBackend: 'gpu' }, { gpuBackend: null },
    { emulatorStream: 'scrcpy' }, { emulatorStream: 'native' }]) {
    const session = { serial, frameMapped: true, gpuBackend: 'cuda', ...overrides };
    const events = [];
    const provider = new EmulatorProvider({ config: { ...config, ...overrides },
      streams: { captureRotatedDisplay: async (...args) => events.push(args) },
      adb: { rotate: async () => events.push('rotate'), run: assert.fail } });
    await provider.ops.rotate(session, { orientation: 'landscape' }, { sessionId: 'mine' });
    assert.deepEqual(events, [['mine', serial], 'rotate']);
    assert.equal(session.captureDisplay, true);
  }
});
