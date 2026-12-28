import assert from 'node:assert/strict';
import test from 'node:test';
import { SlotReservations } from './capacity.mjs';
import { NvencStream } from './nvenc-stream.mjs';
import { androidOps } from './providers/android-ops.mjs';
import { EmulatorProvider } from './providers/emulator.mjs';
import { ProviderRegistry } from './providers/registry.mjs';
import { ScrcpyStream, StreamManager, scrcpyServerArgs } from './scrcpy.mjs';

const sizes = [undefined, 0, 720, 960, 1280, 1600, 1920, 2400];
const id = '11111111-1111-4111-8111-111111111111';
const serial = 'rdf-' + id + ':5555';
const args = (size, audio = false) => scrcpyServerArgs(serial, '/tmp/test.jar', 1, 'opus', audio, 60, size);

test('scrcpy distinguishes Auto, explicit native and allowed bounds without shell coercion', async () => {
  for (const size of sizes) {
    const video = args(size);
    assert.deepEqual(video.filter(arg => arg.startsWith('max_size=')), ['max_size=' + (size ?? 0)]);
    assert.equal(video.includes('downsize_on_error=false'), size !== undefined);
    assert.equal(args(size, true).some(arg => /^(max_size|downsize_on_error)=/.test(arg)), false);
  }
  const provider = new EmulatorProvider({ config: { slots: 1 }, metrics: () => assert.fail('requested metrics') });
  for (const value of [null, true, '720', '0;exit', {}, [720], Infinity, NaN, 720.5, ...sizes.slice(1).flatMap(n => [n - 1, n + 1])]) {
    assert.throws(() => args(value), /invalid_stream_max_size/);
    await assert.rejects(provider.start(id, { streamMaxSize: value }), /invalid_stream_max_size/);
  }
  assert.equal(provider.sessions.size, 0);
});

test('a session owns its video setting through NVENC, rotation, scrcpy and reconnect, outside its docker profile', async () => {
  class Native extends NvencStream {
    async start() {}
    async close() { this.closed = true; }
  }
  class Display extends ScrcpyStream {
    async start() {}
    async close() { this.closed = true; }
  }
  const streams = new StreamManager({
    createNativeStream: opts => new Native(opts), createScrcpyStream: opts => new Display(opts),
  });
  const control = {
    start: async (sessionId, profile) => {
      assert.equal(Object.hasOwn(profile, 'streamMaxSize'), false);
      return { containerId: 'created', name: 'rdf-' + sessionId };
    },
    inventory: async () => [{ containerId: 'created', running: true }],
    stop: async () => ({ removedContainerId: 'created' }),
  };
  const provider = new EmulatorProvider({
    streams, control, slotReservations: new SlotReservations(), config: { slots: 1, allowedPrefixes: [] },
    metrics: async () => ({ kvm: true, slots: 1, cpuCores: 16, memoryTotalMb: 65536, memoryAvailableMb: 65536 }),
    adb: { publicKey: async () => 'QUJDRA==', connect: async () => {},
      run: async (_, argv) => ({ exitCode: 0, stdout: argv.length === 2 ? '[ro.build.version.sdk]: [37]' : '1' }) },
  });
  const registry = new ProviderRegistry([provider]);
  const profile = { image: 'us-docker.pkg.dev/android-emulator-268719/images/30-google-x64-no-metrics:30.1.2',
    cpu: 2, memoryMb: 4096, diskGb: 8, emulatorParams: '' };
  for (const streamMaxSize of sizes) {
    await registry.start(id, { profile, streamMaxSize });
    const limit = () => streams.streams.get(id).streamMaxSize;
    assert.equal((await registry.execute('stream-start', id, {})).mode, 'nvenc');
    assert.equal(limit(), streamMaxSize);
    const conflict = { streamMaxSize: streamMaxSize === 0 ? 720 : 0 };
    await assert.rejects(registry.start(id, conflict), { code: 'device_session_conflict' });
    assert.throws(() => registry.execute('stream-start', id, conflict), { code: 'device_session_conflict' });
    await streams.captureRotatedDisplay(id, serial);
    assert.ok(streams.streams.get(id) instanceof Display);
    assert.equal(limit(), streamMaxSize);
    await streams.stop(id);
    assert.equal((await registry.execute('stream-start', id, { source: 'scrcpy' })).mode, 'scrcpy');
    assert.equal(limit(), streamMaxSize);
    await streams.dispose(id);
    await registry.stop(id);
    assert.equal(provider.sessions.size, 0);
  }
});

test('a recovered lease restores the broker limit regardless of audio or video joining first', async () => {
  const starts = [];
  const ops = androidOps({ streams: { streams: new Map(), setAudio: async () => {},
    start: async (id, _, options) => starts.push([id, options.streamMaxSize]) } });
  for (const [i, streamMaxSize] of sizes.entries()) {
    const session = { serial, captureDisplay: true };
    const ctx = { sessionId: String(i) };
    const [first, second] = i % 2 ? ['audio', 'stream-start'] : ['stream-start', 'audio'];
    await ops[first](session, { enabled: true, streamMaxSize }, ctx);
    await ops[second](session, { enabled: true }, ctx);
    assert.deepEqual(starts.splice(0), [[String(i), streamMaxSize], [String(i), streamMaxSize]]);
  }
});
