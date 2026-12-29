import test from 'node:test';
import { emulatorSerial } from './emulator-identity.mjs';
import { setImmediate } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { AgentControl } from './agent-control.mjs';
import { EmulatorProvider } from './providers/emulator.mjs';
import { SlotReservations } from './capacity.mjs';
import { waitForAndroidBoot } from './android-boot.mjs';

const profile = { image: 'us-docker.pkg.dev/android-emulator-268719/images/30-google-x64-no-metrics:30.1.2', cpu: 2, memoryMb: 4096, diskGb: 8, emulatorParams: '' };
const config = { agentId: 'agent-1', slots: 2, ioContainerOverride: 'io-container', allowedPrefixes: [], nvidiaXorgModuleDir: null };
const host = { kvm: true, slots: 2, cpuCores: 16, memoryTotalMb: 65536, memoryAvailableMb: 65536 };
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
function controlFixture(docker) {
  const control = new AgentControl(config, { listManaged: async () => [], removeSessionNetworks: async () => {}, ...docker });
  control.hostInfo = async () => ({ kvm: true, nvidiaRuntime: false });
  control.capacity = async () => ({ occupied: [], host });
  return control;
}

test('stop during Docker pull cancels work before create and keeps reservation until settlement', async () => {
  const entered = deferred(), aborted = deferred(), release = deferred(); let creates = 0;
  const control = controlFixture({
    ensureImage: async (image, progress, { signal }) => {
      progress({ stage: 'downloading', currentBytes: 2, totalBytes: 5 }); entered.resolve();
      signal.addEventListener('abort', () => aborted.resolve(), { once: true });
      await release.promise; signal.throwIfAborted();
    }, createEmulator: async () => { creates++; },
  });
  const start = control.handle({ op: 'start', sessionId: 'session-prepare', profile, adbPublicKey: 'QUJDRA==' });
  const rejected = assert.rejects(start, /cancelled/);
  await entered.promise; assert.equal(control.reservations.pending.size, 1);
  const stop = control.handle({ op: 'stop', sessionId: 'session-prepare' });
  await aborted.promise; assert.equal(control.reservations.pending.size, 1);
  release.resolve(); await rejected; await stop;
  assert.equal(creates, 0); assert.equal(control.reservations.pending.size, 0);
});

test('stop racing Docker create removes the new container before releasing its slot', async () => {
  const entered = deferred(), release = deferred(); let managed = [], removed = 0;
  const control = controlFixture({
    ensureImage: async () => {}, listManaged: async () => managed,
    createEmulator: async ({ sessionId }) => { entered.resolve(); await release.promise; managed = [{ Id: 'new-id', State: 'running', Labels: { 'remote-device-farm.session': sessionId } }]; return { containerId: 'new-id', name: 'rdf-' + sessionId }; },
    inspect: async id => {
      if (!managed.length) throw Object.assign(new Error('No such container'), { statusCode: 404 });
      return { Id: id, State: { Status: 'running' }, Config: { Labels: {
        'remote-device-farm.managed': 'true', 'remote-device-farm.agent': config.agentId, 'remote-device-farm.session': 'session-create',
      } } };
    },
    removeManaged: async () => { removed++; managed = []; },
  });
  const start = control.handle({ op: 'start', sessionId: 'session-create', profile, adbPublicKey: 'QUJDRA==' });
  const rejected = assert.rejects(start, /cancelled/);
  await entered.promise; const stop = control.handle({ op: 'stop', sessionId: 'session-create' });
  release.resolve(); await rejected; await stop;
  assert.equal(removed, 1); assert.deepEqual(managed, []); assert.equal(control.reservations.pending.size, 0);
});

test('provider reports ready only after sys.boot_completed and holds the slot during boot', async () => {
  const entered = deferred(), boot = deferred(), events = [], settings = [], timings = []; const slots = new SlotReservations();
  const provider = new EmulatorProvider({ config, slotReservations: slots, metrics: async () => host,
    streams: {}, appTransfers: {}, envTools: {},
    control: { start: async (id, p, key, report) => { report({ stage: 'creating' }); return { containerId: 'created', name: 'rdf-' + id, networkEnabled: true }; }, inventory: async () => [{ containerId: 'created', running: true }], stop: async () => {} },
    adb: { publicKey: async () => 'QUJDRA==', connect: async () => {}, run: async (serial, argv) => {
      if (argv[1] === 'settings') {
        settings.push(argv);
        return { exitCode: 0, stdout: argv[4] === 'get' ? emulatorSerial('session-booting') : '' };
      }
      if (argv[1] === 'getprop' && argv.length === 2) return { exitCode: 0, stdout: '[ro.build.version.sdk]: [37]' };
      assert.deepEqual(argv, ['shell', 'getprop', 'sys.boot_completed']);
      entered.resolve();
      return boot.promise;
    } },
  });
  const start = provider.start('session-booting', { profile }, { onProgress: event => events.push(event.stage),
    onLog: event => { if (event.code === 'session.startup_timing') timings.push(JSON.parse(event.message)); } });
  await entered.promise; assert.equal(slots.pending.size, 1); assert.equal(provider.sessions.get('session-booting').startupPending, true);
  assert.deepEqual(events, ['creating', 'booting']); assert.deepEqual(await provider.reconcile(), []);
  assert.equal(provider.activeSessions()[0].preparing, true);
  boot.resolve({ exitCode: 0, stdout: '1\n' }); await start;
  assert.equal(events.at(-1), 'ready'); assert.equal(slots.pending.size, 0); assert.equal(provider.sessions.get('session-booting').startupPending, false);
  assert.equal(provider.activeSessions()[0].preparing, false);
  assert.deepEqual(timings.map(value => value.phase), ['preparation', 'android_boot']);
  assert.ok(timings.every(value => Number.isSafeInteger(value.durationMs) && value.durationMs >= 0));
  assert.deepEqual(settings, [
    ['shell', 'settings', '--user', 'current', 'put', 'system', 'screen_off_timeout', '2147483647'],
    ['shell', 'settings', '--user', 'current', 'put', 'system', 'show_touches', '1'],
    ['shell', 'settings', '--user', 'current', 'put', 'global', 'device_name', emulatorSerial('session-booting')],
    ['shell', 'settings', '--user', 'current', 'get', 'global', 'device_name'],
  ]);
});

test('post-boot ADB tasks overlap and settle before ready or cancelled teardown in every completion order', { timeout: 5000 }, async t => {
  const warnings = t.mock.method(console, 'warn', () => {});
  const tasks = ['screen_off_timeout', 'show_touches', 'device_name', 'getprop'];
  const permutations = rest => !rest.length ? [[]] : rest.flatMap(first =>
    permutations(rest.filter(t => t !== first)).map(tail => [first, ...tail]));
  const orders = permutations(tasks);
  orders.push(['getprop']); // Existing disks preserve all user settings, including a custom name.
  for (const order of orders) for (const mode of ['success', 'failure', 'cancel']) {
    const existingDisk = order.length === 1, identityWarnings = [];
    const slots = new SlotReservations(), events = [], calls = new Map(), controller = new AbortController();
    const provider = new EmulatorProvider({
      config, slotReservations: slots, metrics: async () => host, streams: {}, appTransfers: {},
      control: {
        start: async () => ({ containerId: 'cid', name: 'device', existingDisk }),
        inventory: async () => [{ containerId: 'cid', running: true }],
        stop: async () => { events.push('cleanup'); },
      },
      adb: {
        publicKey: async () => 'QUJDRA==', connect: async () => {},
        run: async (serial, args, options) => {
          if (args[2] === 'sys.boot_completed') return { exitCode: 0, stdout: '1' };
          if (args[1] === 'settings' && args[4] === 'get') return { exitCode: 0, stdout: emulatorSerial('session-parallel') };
          const task = args[1] === 'settings' ? args[6] : args[1];
          const call = deferred();
          calls.set(task, { ...call, options });
          return call.promise;
        },
      },
    });
    const start = provider.start('session-parallel', { profile }, {
      signal: controller.signal, onProgress: event => events.push(event.stage),
      onLog: event => {
        if (event.code === 'session.android_ready') events.push('android_ready');
        if (event.code === 'session.android_identity_unconfirmed') identityWarnings.push(event.message);
      },
    });
    const result = mode === 'cancel' ? assert.rejects(start, /cancelled boot/) : start;
    await setImmediate();
    assert.deepEqual([...calls.keys()].sort(), [...order].sort());
    if (mode === 'cancel') controller.abort(new Error('cancelled boot'));
    for (const task of order) {
      const { options, resolve, reject } = calls.get(task);
      assert.equal(options.signal, controller.signal);
      assert.equal(options.timeoutMs, task === 'getprop' ? 3000 : 5000);
      assert.deepEqual(events, ['booting']);
      assert.equal(slots.pending.size, 1);
      assert.equal(provider.activeSessions()[0].bootReady, false);
      if (mode === 'cancel' && task === order[0]) reject(controller.signal.reason);
      else if (mode === 'failure' && task === order[0]) {
        if (task === 'show_touches') resolve({ exitCode: 1 });
        else reject(new Error('unavailable'));
      }
      else resolve({ exitCode: 0, stdout: '[ro.build.version.sdk]: [37]' });
      await setImmediate();
    }
    const device = await result;
    const rejectedName = mode === 'failure' && order[0] === 'device_name';
    assert.equal(identityWarnings.length, rejectedName ? 1 : 0);
    if (rejectedName) assert.match(identityWarnings[0], /device_name/);
    assert.equal(slots.pending.size, 0);
    if (mode === 'cancel') {
      assert.deepEqual(events, ['booting', 'cleanup']);
      assert.equal(provider.sessions.size, 0);
    } else {
      assert.deepEqual(events, ['booting', 'android_ready', 'ready']);
      assert.equal(device.sdkLevel, mode === 'failure' && order[0] === 'getprop' ? null : 37);
    }
  }
  assert.equal(warnings.mock.callCount(), 12); // The six device-name rejections go to the session journal.
});

test('boot keeps a healthy ADB transport and reconnects only after failed probes', async () => {
  for (let mask = 0; mask < 16; mask++) {
    let calls = 0, reconnects = 0, expected = 1;
    await waitForAndroidBoot({
      connect: async () => { reconnects++; },
      run: async () => {
        assert.equal(reconnects, expected);
        if (calls === 4) return { exitCode: 0, stdout: '1\n' };
        if ((mask >> calls++) & 1) {
          expected++;
          if (calls % 2) throw new Error('offline');
          return { exitCode: 1, stdout: '1', stderr: 'offline' };
        }
        return { exitCode: 0, stdout: calls % 2 ? '' : '0' };
      },
    }, 'device:5555', { pollMs: 1, timeoutMs: 2000 });
    assert.equal(calls, 4);
    assert.equal(reconnects, expected);
  }
});

test('boot timeout is a failure and cancellation cleans up rather than emitting ready', async () => {
  await assert.rejects(waitForAndroidBoot({ connect: async () => {}, run: async () => ({ exitCode: 0, stdout: '0' }) }, 'device:5555', { timeoutMs: 25, pollMs: 2 }), /did not finish booting/);
  const entered = deferred(), controller = new AbortController(), events = []; let stops = 0;
  const slots = new SlotReservations();
  const provider = new EmulatorProvider({ config, slotReservations: slots, metrics: async () => host,
    streams: {}, appTransfers: {}, envTools: {},
    control: { start: async () => ({ containerId: 'created', name: 'device' }), stop: async () => { stops++; } },
    adb: { publicKey: async () => 'QUJDRA==', connect: async () => {}, run: async (serial, argv, { signal }) => { entered.resolve(); return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })); } },
  });
  const start = provider.start('session-cancelboot', { profile }, { signal: controller.signal, onProgress: event => events.push(event.stage) });
  const rejected = assert.rejects(start, /cancel test/); await entered.promise; controller.abort(new Error('cancel test')); await rejected;
  assert.equal(stops, 1); assert.equal(events.includes('ready'), false); assert.equal(provider.sessions.size, 0); assert.equal(slots.pending.size, 0);
});



test('restart recovery waits for verified Android boot while holding existing slot capacity', async () => {
  let booted = false, probes = 0, started = 0;
  const slots = new SlotReservations();
  const entry = { sessionId: 'recovered-session', containerId: 'existing', name: 'rdf-recovered', cpu: 2, memoryMb: 4096, networkEnabled: true };
  const provider = new EmulatorProvider({ config: { ...config, slots: 1 }, slotReservations: slots, metrics: async () => host,
    streams: {}, appTransfers: {}, envTools: {},
    control: { recover: async () => [entry], inventory: async () => [{ containerId: 'existing', running: true }], start: async () => { started++; } },
    adb: { connect: async () => {}, run: async (serial, argv, options) => {
      if (argv.length === 2) return { exitCode: 0, stdout: '[ro.build.version.sdk]: [36]' };
      if (argv.includes('settings')) { assert.deepEqual(argv, ['shell', 'settings', 'get', 'global', 'http_proxy']); return { exitCode: 0, stdout: ':0' }; }
      probes++; assert.equal(serial, 'rdf-recovered:5555'); assert.deepEqual(argv, ['shell', 'getprop', 'sys.boot_completed']);
      assert.equal(options.timeoutMs, 3000); assert.ok(options.signal);
      return { exitCode: 0, stdout: booted ? '1\n' : '0\n' };
    } },
  });
  await provider.recover();
  assert.equal(provider.activeSessions()[0].preparing, true);
  assert.equal(provider.activeSessions()[0].bootReady, false);
  assert.deepEqual(await provider.reconcile(), []);
  assert.equal(slots.pending.size, 0);
  await assert.rejects(provider.start('new-session', { profile }), /No free emulator slots/);
  assert.equal(started, 0);
  booted = true; await provider.maintain();
  assert.equal(provider.activeSessions()[0].preparing, false);
  assert.equal(provider.activeSessions()[0].bootReady, true);
  await provider.maintain(); assert.equal(probes, 2);
});

test('recovery never publishes ready after a stop races its boot probe', async () => {
  const entered = deferred(), boot = deferred(); let exists = true;
  const provider = new EmulatorProvider({ config, slotReservations: new SlotReservations(), metrics: async () => host,
    streams: {}, appTransfers: {}, envTools: {},
    control: { recover: async () => [{ sessionId: 'recover-stop', name: 'rdf-recover-stop', containerId: 'existing', cpu: 2, memoryMb: 4096 }],
      stop: async () => { exists = false; }, inventory: async () => exists ? [{ containerId: 'existing', running: true }] : [] },
    adb: { connect: async () => {}, run: async () => { entered.resolve(); return boot.promise; } },
  });
  const recovery = provider.recover(); await entered.promise;
  const entry = provider.sessions.get('recover-stop');
  await provider.stop('recover-stop');
  boot.resolve({ exitCode: 0, stdout: '1' }); await recovery;
  assert.equal(entry.bootReady, false); assert.deepEqual(provider.activeSessions(), []);
});

test('failed recovery probes remain preparing and vanished or quarantined containers are cleaned up', async () => {
  let attempts = 0;
  const provider = new EmulatorProvider({ config, slotReservations: new SlotReservations(), metrics: async () => host,
    streams: {}, appTransfers: {}, envTools: {},
    control: { recover: async () => [
      { sessionId: 'not-booted', name: 'not-booted', containerId: 'gone' },
      { sessionId: 'unsafe', name: 'unsafe', containerId: 'unsafe', cleanupPending: true },
    ], inventory: async () => [] },
    adb: { connect: async () => { attempts++; throw new Error('device unavailable'); } },
  });
  await provider.recover(); await provider.maintain();
  assert.equal(attempts, 2);
  assert.ok(provider.activeSessions().every(entry => entry.preparing && !entry.bootReady));
  assert.deepEqual(await provider.reconcile(), ['not-booted', 'unsafe']);
});


test('boot probes detect a stopped container even while ADB connect keeps retrying', { timeout: 2000 }, async () => {
  let inventoryCalls = 0, connects = 0, adbCancelled = false;
  await assert.rejects(waitForAndroidBoot({
    connect: async (_serial, { signal }) => {
      connects++;
      await new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => { adbCancelled = true; reject(signal.reason); }, { once: true });
      });
    },
    run: async () => { throw new Error('ADB should never become ready'); },
  }, 'device:5555', {
    timeoutMs: 1000, pollMs: 2, probeTimeoutMs: 10,
    isRunning: async ({ signal }) => { assert.ok(signal); inventoryCalls++; return inventoryCalls === 1; },
  }), { message: 'Emulator container stopped before Android finished booting' });
  assert.equal(inventoryCalls, 2);
  assert.equal(connects, 1);
  assert.equal(adbCancelled, true);
});

test('an unavailable control API is not treated as an exited emulator', async () => {
  let checks = 0;
  await waitForAndroidBoot({ connect: async () => {}, run: async () => ({ exitCode: 0, stdout: '1' }) }, 'device:5555', {
    timeoutMs: 1000,
    isRunning: async () => { checks++; throw new Error('internal control failure with private details'); },
  });
  assert.equal(checks, 2);
});

test('container exit racing the ready probe never reports Android ready', async () => {
  let checks = 0;
  await assert.rejects(waitForAndroidBoot({ connect: async () => {}, run: async () => ({ exitCode: 0, stdout: '1' }) }, 'device:5555', {
    timeoutMs: 1000,
    isRunning: async () => ++checks === 1,
  }), { message: 'Emulator container stopped before Android finished booting' });
  assert.equal(checks, 2);
});

for (const cleanupFails of [false, true]) {
  test(`exited boot container triggers teardown and ${cleanupFails ? 'keeps a failed cleanup slot blocked' : 'releases the slot only after cleanup'}`, async () => {
    const cleanupEntered = deferred(), cleanupRelease = deferred(), events = [];
    const slots = new SlotReservations(); let connects = 0;
    const provider = new EmulatorProvider({ config: { ...config, slots: 1 }, slotReservations: slots, metrics: async () => host,
      streams: {}, appTransfers: {}, envTools: {},
      control: {
        start: async () => ({ containerId: 'exited', name: 'device' }),
        inventory: async () => [{ containerId: 'unrelated', running: true }, { containerId: 'exited', running: false }],
        stop: async () => { cleanupEntered.resolve(); await cleanupRelease.promise; if (cleanupFails) throw new Error('cleanup failed'); },
      },
      adb: { publicKey: async () => 'QUJDRA==', connect: async () => { connects++; } },
    });
    const start = provider.start('session-exited', { profile }, { onProgress: event => events.push(event.stage) });
    const rejected = assert.rejects(start, { message: 'Emulator container stopped before Android finished booting' });
    await cleanupEntered.promise;
    assert.equal(slots.pending.size, 1);
    assert.equal(provider.sessions.has('session-exited'), true);
    assert.equal(events.includes('ready'), false);
    assert.equal(connects, 0);
    cleanupRelease.resolve(); await rejected;
    assert.equal(slots.pending.size, 0);
    if (cleanupFails) {
      assert.equal(provider.sessions.get('session-exited').cleanupPending, true);
      const [report] = provider.activeSessions();
      assert.equal(report.preparing, true);
      assert.equal(report.bootReady, false);
      await assert.rejects(provider.start('another-session', { profile }), /No free emulator slots/);
    } else assert.equal(provider.sessions.size, 0);
  });
}


test('active session readiness stays false throughout startup or cleanup, including stale boot probes', () => {
  const provider = new EmulatorProvider({ config, adb: {}, streams: {}, appTransfers: {} });
  for (const startupPending of [false, true]) {
    for (const cleanupPending of [false, true]) {
      for (const bootReady of [false, true]) {
        provider.sessions.set('test', { startupPending, cleanupPending, bootReady });
        const [report] = provider.activeSessions();
        assert.equal(report.preparing, startupPending || cleanupPending);
        assert.equal(report.bootReady, bootReady && !startupPending && !cleanupPending);
      }
    }
  }
});

test('a delayed persistent start cannot race a delete before reaching agent-control', async () => {
  const repository = 'farm.test/rdf-emulator';
  const virtualDevice = { id: '47197501-3ef0-4dc8-9840-b722caf102aa', ownerId: '81877748-13e7-48d0-bcb0-34b0234258c4',
    imageDigest: 'sha256:' + 'b'.repeat(64) };
  const persistent = { profile: { ...profile, virtualDevice, image: repository + '@' + virtualDevice.imageDigest } };
  for (const delay of ['metrics', 'key', 'delete']) {
    const entered = deferred(), release = deferred(), calls = [];
    async function pause(stage) {
      if (stage === delay) { entered.resolve(); await release.promise; }
    }
    const provider = new EmulatorProvider({
      config: { ...config, trustedPrefixes: [repository] }, slotReservations: new SlotReservations(),
      metrics: async () => { await pause('metrics'); return host; },
      adb: { publicKey: async () => { await pause('key'); return 'QUJDRA=='; } },
      streams: {}, appTransfers: {},
      control: {
        start: async () => { calls.push('start'); throw new Error('test failure'); },
        stop: async () => {},
        virtualDeviceDelete: async () => { calls.push('delete'); await pause('delete'); return { deleted: true }; },
      },
    });
    const remove = () => provider.nodeOps['virtual-device-delete']({ virtualDevice, confirmId: virtualDevice.id });
    const start = () => provider.start('session-delayed', persistent);
    const pending = delay === 'delete' ? remove() : assert.rejects(start(), /test failure/);
    await entered.promise;
    await assert.rejects(delay === 'delete' ? start() : remove(), /virtual_device_disk_busy/);
    release.resolve();
    await pending;
    assert.deepEqual(calls, delay === 'delete' ? ['delete'] : ['start']);
    assert.deepEqual(await remove(), { deleted: true });
  }
});

test('a timed-out container status probe does not consume the following ADB readiness budget', { timeout: 2000 }, async () => {
  let statusTimeouts = 0, connects = 0, reads = 0;
  await waitForAndroidBoot({
    connect: async (_serial, { signal }) => { signal.throwIfAborted(); connects++; },
    run: async (_serial, _argv, { signal }) => { signal.throwIfAborted(); reads++; return { exitCode: 0, stdout: '1' }; },
  }, 'device:5555', {
    timeoutMs: 1000, probeTimeoutMs: 10, pollMs: 2,
    isRunning: async ({ signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => { statusTimeouts++; reject(signal.reason); }, { once: true });
    }),
  });
  assert.equal(statusTimeouts, 2);
  assert.equal(connects, 1);
  assert.equal(reads, 1);
});

test('generated boot cancellations abort probes and hold the slot until cleanup settles', { timeout: 5000 }, async () => {
  for (const stage of ['inventory', 'connect', 'getprop', 'snapshot', 'final-inventory', 'settings']) {
    for (const failedRemoval of [false, true]) {
      const sessionId = 'cancel-' + stage, controller = new AbortController();
      const entered = deferred(), removing = deferred(), finish = deferred();
      const slots = new SlotReservations(), events = [];
      let inventories = 0, snapshots = 0, diagnostics;
      async function checkpoint(name, signal) {
        if (name !== stage) return;
        entered.resolve();
        await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      }
      const provider = new EmulatorProvider({
        config, slotReservations: slots, metrics: async () => host, streams: {}, appTransfers: {},
        control: {
          start: async () => ({ containerId: 'cid', name: 'device' }),
          inventory: async options => {
            assert.equal(options.sessionId, sessionId);
            await checkpoint(inventories++ ? 'final-inventory' : 'inventory', options.signal);
            return [{ containerId: 'cid', running: true }];
          },
          diagnostics: async (id, log, signal) => { snapshots++; await checkpoint('snapshot', signal); },
          stop: async (id, options) => {
            diagnostics = options.captureDiagnostics;
            removing.resolve();
            await finish.promise;
            if (failedRemoval) throw Object.assign(new Error('pending'), { code: 'container_removal_pending' });
          },
        },
        adb: {
          publicKey: async () => 'QUJDRA==',
          connect: async (serial, options) => checkpoint('connect', options.signal),
          run: async (serial, args, options) => { await checkpoint(args[1], options.signal); return { exitCode: 0, stdout: '1' }; },
        },
      });
      const result = assert.rejects(provider.start(sessionId, { profile }, {
        signal: controller.signal, onProgress: event => events.push(event.stage),
      }), /cancelled boot/);
      await entered.promise;
      controller.abort(new Error('cancelled boot'));
      await removing.promise;
      assert.equal(diagnostics, false);
      assert.equal(snapshots, ['inventory', 'connect', 'getprop'].includes(stage) ? 0 : 1);
      assert.equal(slots.pending.size, 1);
      assert.equal(provider.activeSessions()[0].bootReady, false);
      finish.resolve();
      await result;
      assert.equal(slots.pending.size, 0);
      assert.equal(provider.sessions.has(sessionId), failedRemoval);
      if (failedRemoval) {
        assert.equal(provider.sessions.get(sessionId).cleanupFailures, 0);
        assert.equal(provider.activeSessions()[0].preparing, true);
      }
      assert.equal(events.includes('ready'), false);
    }
  }
});
