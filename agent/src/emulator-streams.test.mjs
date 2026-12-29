import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { emulatorStreamFactories } from './emulator-streams.mjs';
import { recoveredEntry } from './session-recovery.mjs';
import { StreamManager } from './scrcpy.mjs';

const sessionId = '2700cf86-5eda-498f-bbf7-f1c92296ca43';
const serial = 'rdf-' + sessionId + ':5555';
const options = { sessionId, serial };

test('only an explicit software marker survives recovery, without exposing other environment values', () => {
  const recover = Env => recoveredEntry(sessionId, { Id: 'container' }, { Config: { Env } });
  assert.equal(recover(['RDF_GPU=off']).gpuBackend, null);
  for (const env of [undefined, 'RDF_GPU=off', [], ['RDF_GPU=nvidia'], ['RDF_GPU=dri'], ['RDF_GPU=offx']]) {
    assert.equal(recover(env).gpuBackend, undefined);
  }
  assert.deepEqual(recover(['RDF_GPU=off', 'OTHER=value']), recover(['RDF_GPU=off']));
});

test('software, hardware, unknown and USB captures keep the requested size separate from predictions', () => {
  for (const emulatorStream of ['native', 'scrcpy', 'nvenc']) {
    for (const emulatorStreamTier of ['low', 'auto']) {
      let session;
      const factories = emulatorStreamFactories({ emulatorStream, emulatorStreamTier }, () => session);
      for (session of [undefined, {}, { gpuBackend: null }, { gpuBackend: 'cuda' },
        { gpuBackend: 'cuda', frameMapped: 'true' }, { gpuBackend: 'cuda', frameMapped: true }, { gpuBackend: 'gpu', frameMapped: true }]) {
        for (const streamMaxSize of [undefined, 0, 720, 960, 1280, 1600, 1920, 2400]) {
          const opts = { ...options, serial: session ? serial : 'physical', streamMaxSize };
          const sd = !!session && streamMaxSize === undefined && (session.gpuBackend === null || emulatorStreamTier === 'low');
          const display = factories.createScrcpyStream(opts);
          assert.equal(display.predictSd, sd);
          assert.equal(display.streamMaxSize, streamMaxSize);
          if (!session) continue;
          const native = factories.createNativeStream?.(opts);
          if (emulatorStream === 'nvenc' && session.gpuBackend === 'cuda' && session.frameMapped === true) {
            assert.equal(native.mode, 'nvenc');
            native.naturalSize = { width: 1080, height: 2400 };
            native.capture = () => {};
            native.startVideo();
            assert.equal(native.quality.side, sd ? 848 : (streamMaxSize || 2400));
          } else if (emulatorStream === 'native' && !sd && !streamMaxSize) {
            assert.equal(native.mode, 'emulator-rtc');
          } else assert.ok(!native);
        }
      }
    }
  }
});

test('capture uses the existing display probe before launching scrcpy, even on a forced FPS retry', async () => {
  const factory = emulatorStreamFactories({ emulatorStream: 'scrcpy' }, () => ({ gpuBackend: null }));
  for (const maxFps of [undefined, 60]) {
    for (const [info, expected] of [
      ['mode 1, supportedModes [{id=1, width=1600, height=1200, fps=120.0}]', 640],
      ['real 1200 x 1600, renderFrameRate 120.0', 640],
      ['real 1200 x 1600, mode 1, supportedModes [{id=1, width=1080, height=2400, fps=120.0}]', 640],
      ['real 2400 x 1080, mode 1, supportedModes [{id=1, width=1600, height=1200, fps=120.0}]', 848],
      ['renderFrameRate 120.0', 848],
      ['real 411 x 721, renderFrameRate 120.0', 0],
    ]) {
      let probes = 0;
      const stream = factory.createScrcpyStream({ ...options, maxFps, serverPath: fileURLToPath(import.meta.url),
        adb: { connect: async () => {}, run: async (_, cmd) => {
          if (cmd[0] === 'shell' && cmd[1] !== 'rm') {
            probes++;
            return { exitCode: 0, stdout: 'Display id 0: DisplayInfo{display, ' + info + '}' };
          }
          return { exitCode: 0, stdout: '4000' };
        } } });
      stream.startNativeTouch = () => {};
      stream.launchServer = args => {
        assert.ok(args.includes('max_size=' + expected));
        assert.ok(args.includes('max_fps=' + (maxFps ?? 120)));
        assert.ok(!args.includes('downsize_on_error=false'));
        throw new Error('test intercept before launch');
      };
      await assert.rejects(stream.start(), /test intercept before launch/);
      assert.equal(probes, 1);
    }
  }
});

test('generated rotation, failure, reconnect and lease changes recompute SD without altering the request', async () => {
  let seed = 937, session, fail;
  const rand = () => (seed = Math.imul(1664525, seed) + 1013904223 >>> 0);
  const factories = emulatorStreamFactories({ emulatorStream: 'nvenc', emulatorStreamTier: 'low' }, () => session);
  const streams = new StreamManager({
    createNativeStream(opts) {
      const stream = factories.createNativeStream(opts);
      if (!stream) return null;
      stream.start = async () => { if (fail) throw new Error('simulated capture failure'); };
      stream.close = async () => { stream.closed = true; };
      return stream;
    },
    createScrcpyStream(opts) {
      const stream = factories.createScrcpyStream(opts);
      stream.start = async () => {};
      stream.close = async () => { stream.closed = true; };
      return stream;
    },
  });
  for (let i = 0; i < 32; i++) {
    const streamMaxSize = [undefined, 0, 720, 1920][i % 4];
    session = { gpuBackend: 'cuda', frameMapped: true };
    for (let j = 0; j < 8; j++) {
      const action = rand() % 7;
      if (action < 3) await streams.stop(sessionId);
      fail = action === 0;
      await streams.start(sessionId, serial, { streamMaxSize });
      if (action === 3) await streams.captureRotatedDisplay(sessionId, serial);
      const current = streams.streams.get(sessionId);
      if (action === 3 || fail) assert.notEqual(current.mode, 'nvenc');
      assert.equal(current.predictSd, streamMaxSize === undefined);
      assert.equal(current.streamMaxSize, streamMaxSize);
    }
    await streams.dispose(sessionId);
    assert.equal(streams.streams.size, 0);
  }
});
