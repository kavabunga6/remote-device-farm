import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

async function loadModule(path) {
  const result = await build({ entryPoints: [fileURLToPath(new URL(path, import.meta.url))], bundle: true, write: false, format: 'esm', platform: 'node', logLevel: 'silent', define: { 'import.meta.url': JSON.stringify(new URL(path, import.meta.url).href) } });
  return import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].contents).toString('base64'));
}
const { previewNodeCapacity, profilesExceedingSlot, heartbeatAge } = await loadModule('./src/node-capacity.ts');
const { desiredNodePolicy } = await loadModule('../server/src/node-policy.ts');
const { nodeSlots, nodePoolStats } = await loadModule('./src/node-statistics.ts');

test('pool counts actual rentable slots, not iOS versions or unrelated Android limits', () => {
  const platforms = ['android', 'web', 'ios'];
  const now = Date.now();
  const fresh = new Date(now).toISOString();
  const provider = kind => ({ kind, status: 'ready' });
  const device = (kind, platform, id, state, extra = {}) => ({ kind, platform, id, state, capabilities: ['webdriver'], ...extra });
  const base = { status: 'online', lastSeenAt: fresh, maxSessions: 32, activeSessions: 0, devices: [] };
  const ios = { ...base, providers: [provider('ios-simulator')], devices:
    ['installed', 'downloadable', 'downloadable'].map((runtimeStatus, i) => device('ios-simulator', 'ios', String(i), 'free', { runtimeStatus })) };
  assert.deepEqual(nodeSlots(ios, platforms, now), { free: 1, total: 1 });
  assert.deepEqual(nodeSlots({ ...ios, iosActiveSessions: 1 }, platforms, now), { free: 0, total: 1 });
  const fixed = { ...ios, devices: [device('ios-simulator', 'ios', 'A', 'busy'), device('ios-simulator', 'ios', 'B', 'free')] };
  assert.deepEqual(nodeSlots(fixed, platforms, now), { free: 1, total: 2 });
  const android = { ...base, maxSessions: 2, activeSessions: 1, providers: [provider('emulator'), provider('usb-android')],
    gpuPresent: true, gpuCapabilities: ['cuda','gpu'], devices: [device('usb-android','android','phone','free')] };
  const browser = { ...base, providers: [provider('browser')], devices: [
    ...['free','busy','cleaning','quarantined','unverified'].map(state => device('browser','web',state,state)),
    device('browser','web','no-driver','free', { capabilities: [] })] };
  const offline = { ...android, lastSeenAt: new Date(now - 46_000).toISOString(), gpuPresent: false, gpuCapabilities: [] };
  assert.deepEqual(nodePoolStats([android, browser, ios, offline], platforms, now), {
    online: 3, offline: 1, disabled: 0, free: 4, total: 7, gpuDetected: 1, gpuReady: 1, gpuUnknown: 2 });
  assert.deepEqual(nodeSlots({ ...browser, disabled: true }, platforms, now), { free: 0, total: 0 });
  assert.deepEqual(nodeSlots(browser, ['android','ios'], now), { free: 0, total: 0 });
  assert.deepEqual(nodeSlots({ ...ios, providers: [{kind:'ios-simulator',status:'unavailable'}] }, platforms, now), { free: 0, total: 0 });
  assert.equal(nodePoolStats([android], ['ios','web'], now).gpuReady, 0);
  assert.equal(nodePoolStats([{ ...android, gpuCapabilities: [] }], platforms, now).gpuDetected, 1);
  assert.equal(nodePoolStats([{ ...android, gpuCapabilities: [] }], platforms, now).gpuReady, 0);
});
const host = { cpuCores: 28, memoryMb: 32768, policySupported: true, status: 'online', disabled: false, reportedSlots: 1, slotCap: null, slotMode: 'dynamic', slotCpu: 4, slotMemoryMb: 4096, manualSlots: 1, activeSessions: 2 };

test('preview matches server policy across reservation, capacity and cap boundaries', () => {
  for (const cpu of [0, 1, 4, 5, 8, 28, 64, 256]) for (const memory of [0, 1024, 4096, 8192, 32768, 1_000_000]) {
    for (const slotCpu of [1, 4, 16]) for (const slotMemoryMb of [1024, 4096, 6144, 65536]) {
      const current = { ...host, cpuAllocatableCores: cpu, memoryAllocatableMb: memory };
      const expected = desiredNodePolicy({ slot_mode: 'dynamic', slot_cpu: slotCpu, slot_memory_mb: slotMemoryMb, disabled: false, metrics: { cpuAllocatableCores: cpu, memoryAllocatableMb: memory }, policy_revision: 0 }).slots;
      assert.equal(previewNodeCapacity(current, { slotCpu, slotMemoryMb }).slots, expected, JSON.stringify({ cpu, memory, slotCpu, slotMemoryMb }));
    }
  }
});

test('uses daemon ceiling and ignores free memory / old slot cap for modern policy', () => {
  const result = previewNodeCapacity({ ...host, cpuAllocatableCores: 8, memoryAllocatableMb: 8192, availableMemoryMb: 0, slotCap: 0 }, {});
  assert.equal(result.slots, 1);
  assert.equal(result.cpuBudget, 6);
  assert.equal(result.memoryBudgetMb, 6553);
  assert.equal(result.free, 0);
  assert.deepEqual(result.limit, ['CPU', 'память']);
});

test('manual, disabled, offline, legacy cap and invalid draft values are explicit', () => {
  assert.equal(previewNodeCapacity(host, { slotMode: 'manual', manualSlots: 12 }).slots, 12);
  assert.equal(previewNodeCapacity({ ...host, status: 'offline' }, {}).free, 0);
  assert.equal(previewNodeCapacity(host, { disabled: true }).slots, 0);
  assert.equal(previewNodeCapacity({ ...host, policySupported: false, reportedSlots: 8, slotCap: 3 }, { slotMode: 'manual', manualSlots: 6 }).slots, 3);
  assert.equal(previewNodeCapacity({ ...host, cpuAllocatableCores: 0 }, {}).slots, 0);
  assert.equal(previewNodeCapacity(host, { slotCpu: 0 }), null);
  assert.equal(previewNodeCapacity(host, { slotMemoryMb: 1 }), null);
  assert.equal(previewNodeCapacity(host, { manualSlots: 99, slotMode: 'manual' }), null);
});

test('profile fit uses container limits and ignores disabled profiles and guest limits', () => {
  const results = profilesExceedingSlot([
    { id: 'fits', cpu: 4, memoryMb: 4096, guestCores: 8, guestMemoryMb: 6000 },
    { id: 'cpu', cpu: 8, memoryMb: 4096 },
    { id: 'ram', cpu: 4, memoryMb: 6144 },
    { id: 'off', cpu: 16, memoryMb: 65536, enabled: false },
  ], 4, 4096);
  assert.deepEqual(results.map(item => item.profile.id), ['cpu', 'ram']);
  assert.match(results[1].reasons[0], /6144 > 4096/);
});

test('heartbeat distinguishes absent, fresh and stale data without negative ages', () => {
  const now = Date.parse('2026-10-03T12:00:00Z');
  assert.equal(heartbeatAge(null, now).timestamp, null);
  assert.equal(heartbeatAge('invalid', now).timestamp, null);
  assert.equal(heartbeatAge(new Date(now - 5000).toISOString(), now).label, 'Ответил 5 с назад');
  assert.equal(heartbeatAge(new Date(now - 46000).toISOString(), now).stale, true);
  assert.equal(heartbeatAge(new Date(now + 5000).toISOString(), now).label, 'Ответ только что');
});

const { availableSlots, emulatorAvailable, hostState, hostUnresponsive } = await loadModule('./src/host-availability.ts');
test('stale or missing heartbeats never advertise free capacity, and red escalation starts after 15 minutes', () => {
  const now = Date.now(); const node = { ...host, maxSessions: 4, activeSessions: 1, lastSeenAt: new Date(now).toISOString() };
  assert.equal(availableSlots(node, now), 3);
  for (const lastSeenAt of [undefined, 'invalid', new Date(now - 46_000).toISOString()]) assert.equal(availableSlots({ ...node, lastSeenAt }, now), 0);
  assert.equal(hostState({ ...node, lastSeenAt: new Date(now - 46_000).toISOString() }, now), 'offline');
  assert.equal(hostUnresponsive({ ...node, lastSeenAt: new Date(now - 900_000).toISOString() }, now), false);
  assert.equal(hostUnresponsive({ ...node, lastSeenAt: new Date(now - 900_001).toISOString() }, now), true);
});

test('explicit providers require a ready emulator without letting a USB outage disable a ready emulator', () => {
  const node = { ...host, maxSessions: 4, activeSessions: 1, lastSeenAt: new Date().toISOString() };
  assert.equal(availableSlots({ ...node, providers: [{ kind: 'emulator', status: 'unavailable' }] }), 0);
  assert.equal(availableSlots({ ...node, providers: [{ kind: 'usb-android', status: 'unavailable' }] }), 0);
  assert.equal(availableSlots({ ...node, providers: [{ kind: 'emulator', status: 'ready' }, { kind: 'usb-android', status: 'unavailable' }] }), 3);
  assert.equal(availableSlots({ ...node, providers: [{ kind: 'emulator', status: 'ready' }] }), 3);
  assert.equal(previewNodeCapacity({ ...node, lastSeenAt: new Date(Date.now() - 60_000).toISOString() }, { slotMode: 'manual', manualSlots: 4 }).free, 0);
});

test('browser and iOS-only reports cannot advertise Android capacity; normalized legacy reports keep compatibility', () => {
  const now = Date.now(), node = { ...host, maxSessions: 32, activeSessions: 0, lastSeenAt: new Date(now).toISOString() };
  for (const kind of ['browser', 'ios-simulator', 'usb-android']) for (const status of ['ready', 'unknown', 'unavailable']) {
    const current = { ...node, providers: [{ kind, status }] };
    assert.equal(emulatorAvailable(current, now), false, kind + ':' + status);
    assert.equal(availableSlots(current, now), 0);
  }
  for (const providers of [undefined, [], null, [{ kind: 'unsupported', status: 'ready' }], [{ kind: 'emulator', platform: 'web', status: 'ready' }]]) {
    assert.equal(availableSlots({ ...node, providers }, now), 32);
  }
  assert.equal(emulatorAvailable({ ...node, providers: [{ kind: 'emulator', status: 'unknown' }] }, now), false);
  assert.equal(availableSlots({ ...node, providers: [{ kind: 'browser', status: 'ready' }, { kind: 'emulator', status: 'ready' }] }, now), 32);
});
