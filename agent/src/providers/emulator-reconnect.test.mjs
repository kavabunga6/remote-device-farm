import assert from 'node:assert/strict';
import test from 'node:test';
import { EmulatorProvider } from './emulator.mjs';
import { ProviderRegistry } from './registry.mjs';
import { validateControlRequest } from '../control-ipc.mjs';

const sessionId = 'session-12345', containerId = 'c'.repeat(64);
const virtualDevice = {
  id: '47197501-3ef0-4dc8-9840-b722caf102aa', ownerId: '81877748-13e7-48d0-bcb0-34b0234258c4',
  imageDigest: 'sha256:' + 'b'.repeat(64),
};

function fixture() {
  const calls = [];
  let fault = 0;
  const control = {
    async verifyRecovery(id, cid) {
      assert.equal(id, sessionId);
      assert.equal(cid, containerId);
      calls.push('docker');
      if (fault === 1) throw new Error('docker unavailable');
      const disk = { ...virtualDevice };
      if (fault === 2) disk.ownerId = disk.id;
      if (fault === 3) disk.imageDigest = 'sha256:' + 'a'.repeat(64);
      if (fault === 4) disk.id = disk.ownerId;
      return { containerId: fault === 5 ? 'd'.repeat(64) : cid, virtualDevice: disk, networkEnabled: true };
    },
    async inventory({ sessionId: id }) {
      assert.equal(id, sessionId);
      return [{ containerId, running: fault !== 8 }];
    },
    async stop() { calls.push('stop'); if (fault === 9) throw new Error('lost response'); },
  };
  const adb = {
    async connect() { calls.push('adb'); if (fault === 6) throw new Error('adb unavailable'); },
    async run(_, args) {
      return { exitCode: 0, stdout: args.length === 2 ? '[ro.build.version.sdk]: [37]' : (fault === 7 ? '0' : '1') };
    },
  };
  const provider = new EmulatorProvider({ control, adb, streams: {}, appTransfers: {}, config: { slots: 1 } });
  provider.sessions.set(sessionId, { virtualDevice, sessionId, containerId, serial: 'rdf-' + sessionId + ':5555', bootReady: true });
  const registry = new ProviderRegistry([provider]);
  return { provider, registry, control, calls, setFault: value => { fault = value; } };
}

test('recovery IPC accepts only an immutable container ID and the original session', () => {
  const request = { op: 'verifyRecovery', sessionId, containerId };
  assert.deepEqual(validateControlRequest(request), request);
  for (const bad of [null, 1, 'a'.repeat(63), 'F'.repeat(64), 'c'.repeat(65), 'd'.repeat(63) + '/', [containerId]]) {
    assert.throws(() => validateControlRequest({ ...request, containerId: bad }));
  }
  assert.throws(() => validateControlRequest({ ...request, trusted: true }));
});

test('generated reconnects deny access until Docker, disk identity, ADB and final inventory agree', async () => {
  let state = 0x8744;
  for (let trial = 0; trial < 16; trial++) {
    const { registry, provider, setFault, calls } = fixture();
    for (let step = 0; step < 24; step++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      const fault = step === 23 ? 0 : state % 9;
      calls.length = 0;
      setFault(fault);
      provider.beginReconnect();
      assert.equal(registry.activeSessions()[0].recoveryPending, true);
      assert.throws(() => registry.require(sessionId));
      await Promise.all([provider.maintain(), provider.maintain()]);
      const [report] = registry.activeSessions();
      assert.equal(report.bootReady, fault === 0);
      assert.equal(report.preparing, fault !== 0);
      assert.deepEqual(report.virtualDevice, virtualDevice);
      assert.deepEqual(calls, fault >= 1 && fault <= 5 ? ['docker'] : ['docker', 'adb']);
      if (fault === 0) assert.equal(registry.require(sessionId).session.containerId, containerId);
      else assert.throws(() => registry.require(sessionId));
    }
    await assert.rejects(registry.start(sessionId, { profile: { virtualDevice: { ...virtualDevice, ownerId: virtualDevice.id } } }),
      { code: 'device_session_conflict' });
  }
});

test('a protected session needs a verified control response before ADB, including mixed-version reconnects', async () => {
  const { registry, provider, control, calls } = fixture();
  const entry = provider.sessions.get(sessionId);
  entry.proxyOnly = true;
  const original = control.verifyRecovery;
  for (const marker of [undefined, 'nft-v1', null, true, 'nft-v0', {}, 'nft-v1']) {
    control.verifyRecovery = async (...args) => ({ ...await original(...args), proxyOnly: true, proxyGuard: marker });
    provider.beginReconnect();
    assert.equal(registry.activeSessions()[0].proxyGuard, undefined);
    // Cold start with a legacy control process has no revalidate flag.
    if (marker === undefined) delete entry.revalidate;
    calls.length = 0;
    await provider.maintain();
    const [report] = registry.activeSessions();
    assert.equal(report.bootReady, marker === 'nft-v1');
    assert.equal(report.proxyGuard, marker === 'nft-v1' ? marker : undefined);
    assert.deepEqual(calls, marker === 'nft-v1' ? ['docker', 'adb'] : ['docker']);
  }
});

test('protected recovery registers first and limits simultaneous Docker checks without starving healthy leases', async () => {
  for (const count of [1, 2, 3, 24, 31, 32, 33]) {
    const { provider, registry, control } = fixture();
    provider.sessions.clear();
    const leases = Array.from({ length: count }, (_, i) => ({
      sessionId: 'session-' + i, name: 'rdf-session-' + i, containerId: (i + 1).toString(16).padStart(64, '0'),
      proxyOnly: true, networkEnabled: null, revalidate: true,
    }));
    const stalled = new Set(leases.slice(0, Math.min(2, count - 1)).map(x => x.sessionId));
    const attempted = new Set(), adb = [];
    let active = 0, peak = 0;
    control.recover = async () => leases;
    control.verifyRecovery = async (id, cid) => {
      peak = Math.max(peak, ++active);
      attempted.add(id);
      await new Promise(resolve => setImmediate(resolve));
      active--;
      if (stalled.has(id)) throw Error('guard timed out');
      return { proxyOnly: true, proxyGuard: 'nft-v1', networkEnabled: false, containerId: cid };
    };
    control.inventory = async ({ sessionId: id }) => [{
      containerId: leases.find(item => item.sessionId === id).containerId, running: true,
    }];
    provider.setupJournal = { recover: async () => new Set() };
    provider.inspector = { command: async () => {} };
    provider.adb.connect = async serial => adb.push(serial);
    await provider.recover();
    assert.equal(attempted.size, 0);
    assert.deepEqual(adb, []);
    assert.equal(registry.activeSessions().length, count);
    for (let pass = 0; pass < Math.ceil(count / 2); pass++) {
      await Promise.all([provider.maintain(), provider.maintain()]);
      assert.ok(peak <= 2);
      for (const item of registry.activeSessions()) {
        const ready = attempted.has(item.sessionId) && !stalled.has(item.sessionId);
        assert.equal(item.bootReady, ready);
        assert.equal(item.proxyGuard, ready ? 'nft-v1' : undefined);
        if (!ready) assert.throws(() => registry.require(item.sessionId));
      }
    }
    assert.equal(attempted.size, count);
    assert.equal(adb.length, count - stalled.size);
    stalled.clear();
    await provider.maintain();
    assert.ok(registry.activeSessions().every(item => item.bootReady && item.proxyGuard === 'nft-v1'));
    assert.equal(adb.length, count);
  }
});

test('stop with no in-memory owner still requires Docker confirmation', async () => {
  const { provider, registry, setFault, calls } = fixture();
  provider.sessions.clear();
  setFault(9);
  await assert.rejects(registry.stop(sessionId), /lost response/);
  setFault(0);
  await registry.stop(sessionId);
  assert.deepEqual(calls, ['stop', 'stop']);
});

test('a late Docker result cannot restore access after a stop or another reconnect', { timeout: 5000 }, async () => {
  for (const phase of ['verifyRecovery', 'inventory']) {
    for (const action of ['stop', 'reconnect']) {
      const { registry, provider, control } = fixture();
      const entry = provider.sessions.get(sessionId);
      const reached = Promise.withResolvers();
      const resume = Promise.withResolvers();
      const original = control[phase];
      control[phase] = async (...args) => {
        reached.resolve();
        await resume.promise;
        return original(...args);
      };
      control.stop = async () => ({ removedContainerId: containerId });
      provider.beginReconnect();
      const pending = provider.maintain();
      await reached.promise;
      if (action === 'stop') await registry.stop(sessionId);
      else provider.beginReconnect();
      resume.resolve();
      await pending;
      assert.equal(entry.bootReady, false);
      assert.throws(() => registry.require(sessionId));
      if (action === 'stop') {
        assert.equal(provider.sessions.has(sessionId), false);
      } else {
        await provider.maintain();
        assert.equal(registry.require(sessionId).session, entry);
      }
    }
  }
});

test('an inventory taken before startup completes never tears down a new or replaced lease', async () => {
  const { provider, control } = fixture();
  const scan = Promise.withResolvers();
  control.inventory = () => scan.promise;
  const starting = { startupPending: true };
  provider.sessions.set('starting', starting);
  provider.sessions.set('stopped', { containerId: 'stopped' });
  const result = provider.reconcile();
  starting.startupPending = false;
  starting.containerId = 'starting';
  provider.sessions.set('new', { containerId: 'new' });
  provider.sessions.set(sessionId, { containerId: 'replacement' });
  scan.resolve([]);
  assert.deepEqual(await result, ['stopped']);
});
