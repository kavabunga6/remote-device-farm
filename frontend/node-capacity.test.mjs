import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

async function loadModule(path) {
  const result = await build({ entryPoints: [fileURLToPath(new URL(path, import.meta.url))], bundle: true, write: false, format: 'esm', platform: 'node', logLevel: 'silent', define: { 'import.meta.url': JSON.stringify(new URL(path, import.meta.url).href) } });
  return import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].contents).toString('base64'));
}
const { emulatorCpu, previewNodeCapacity, profilesExceedingSlot, heartbeatAge } = await loadModule('./src/node-capacity.ts');
const { desiredNodePolicy } = await loadModule('../server/src/node-policy.ts');
const host = { cpuCores: 28, memoryMb: 32768, policySupported: true, status: 'online', disabled: false, reportedSlots: 1, slotCap: null, slotMode: 'dynamic', slotCpu: 4, slotMemoryMb: 4096, manualSlots: 1, activeSessions: 2 };

test('emulator CPU supports hidden metrics, old agents, explicit zero and policy changes', () => {
  const node = { ...host, cpuCores: 12, cpuAllocatableCores: 16 };
  assert.deepEqual(emulatorCpu(node), { total: 12, budget: 9, used: null, free: 9 });
  assert.deepEqual(emulatorCpu({ cpuCores: 0, cpuBudget: 9, allocatedCpu: 6 }), { total: null, budget: 9, used: 6, free: 3 });
  assert.equal(emulatorCpu({ ...node, cpuBudget: null }), null);
  assert.equal(emulatorCpu({ ...node, providers: [{ kind: 'usb-android' }] }), null);
  assert.equal(emulatorCpu({}), null);
  const capped = { ...node, cpuAllocatableCores: 0, cpuBudget: 0 };
  assert.equal(emulatorCpu(capped).budget, 0);
  assert.equal(emulatorCpu(capped, 'manual').budget, 9);
});

test('preview matches server policy across reservation, capacity and cap boundaries', () => {
  for (const cpu of [0, 1, 4, 5, 8, 28, 64, 256]) for (const memory of [0, 1024, 4096, 8192, 32768, 1_000_000]) {
    for (const slotCpu of [1, 4, 16]) for (const slotMemoryMb of [1024, 4096, 6144, 65536]) {
      const current = { ...host, cpuCores: cpu, cpuAllocatableCores: cpu, memoryAllocatableMb: memory };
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

test('manual limits keep their slots and only suggest a safe, smaller whole CPU limit', () => {
  for (const budget of [null, 0, 1, 2, 9, 15, 16, 22, 32, 63, 128, 4096]) {
    for (const count of [0, 1, 2, 3, 5, 16, 31, 32, 33, 127, 128]) {
      for (let cpu = 1; cpu <= 16; cpu++) {
        const node = Object.freeze({ ...host, cpuBudget: budget, slotMode: 'manual', maxNodeSlots: 128 });
        const draft = Object.freeze({ manualSlots: count, slotCpu: cpu });
        const result = previewNodeCapacity(node, draft);
        assert.equal(result.capacity, count);
        if (budget === null || count * cpu <= budget) {
          assert.equal(result.cpuShortfall, null);
          continue;
        }
        const { required, budget: reported, perSlot } = result.cpuShortfall;
        assert.equal(reported, budget);
        assert.equal(required, count * cpu);
        assert.ok(perSlot >= 0 && perSlot < cpu && Number.isInteger(perSlot));
        assert.ok(perSlot * count <= budget && (perSlot + 1) * count > budget);
        if (perSlot) assert.equal(previewNodeCapacity(node, { ...draft, slotCpu: perSlot }).cpuShortfall, null);
      }
    }
  }
  const legacy = { ...host, policySupported: false, reportedSlots: 1, cpuCores: 28 };
  assert.equal(previewNodeCapacity(legacy, { slotMode: 'manual', manualSlots: 2, slotCpu: 12 }).cpuShortfall, null);
  for (const invalid of [NaN, Infinity, -1, 1.5, 129]) {
    assert.equal(previewNodeCapacity(host, { slotMode: 'manual', manualSlots: invalid }), null);
  }
});

test('preview follows occupancy and provider changes during a sequence of edits and outages', () => {
  const now = Date.parse('2026-01-02T03:04:05Z');
  const node = { ...host, lastSeenAt: new Date(now).toISOString(), slotMode: 'manual' };
  const draft = { manualSlots: 2 };
  let seed = 12032;
  const next = n => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % n);
  for (let step = 0; step < 1000; step++) {
    switch (next(7)) {
      case 0: node.disabled = !node.disabled; break;
      case 1: node.activeSessions = next(6); break;
      case 2: node.lastSeenAt = new Date(now - [0, 45000, 45001][next(3)]).toISOString(); break;
      case 3: node.providers = [{ kind: next(2) ? 'emulator' : 'usb-android', status: 'unavailable' }]; break;
      case 4: draft.manualSlots = next(10); break;
      case 5: draft.slotMode = next(2) ? 'manual' : 'dynamic'; break;
      case 6: node.providers = []; break;
    }
    const result = previewNodeCapacity(node, draft, now);
    const blocked = node.disabled || Date.parse(node.lastSeenAt) < now - 45000 || node.providers?.[0]?.kind === 'emulator';
    assert.equal(result.free, blocked ? 0 : Math.max(0, result.capacity - node.activeSessions), 'step ' + step);
    if (result.dynamic) assert.equal(result.cpuShortfall, null);
  }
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
  assert.equal(heartbeatAge(new Date(now - 45000).toISOString(), now).stale, false);
  assert.equal(heartbeatAge(new Date(now - 45001).toISOString(), now).stale, true);
  assert.equal(heartbeatAge(new Date(now - 46000).toISOString(), now).stale, true);
  assert.equal(heartbeatAge(new Date(now + 5000).toISOString(), now).label, 'Ответ только что');
});

const { availableSlots, hostState, hostUnresponsive } = await loadModule('./src/host-availability.ts');
test('stale or missing heartbeats never advertise free capacity, and red escalation starts after 15 minutes', () => {
  const now = Date.now(); const node = { ...host, maxSessions: 4, activeSessions: 1, lastSeenAt: new Date(now).toISOString() };
  assert.equal(availableSlots(node, now), 3);
  for (const lastSeenAt of [undefined, 'invalid', new Date(now - 46_000).toISOString()]) assert.equal(availableSlots({ ...node, lastSeenAt }, now), 0);
  assert.equal(hostState({ ...node, lastSeenAt: new Date(now - 46_000).toISOString() }, now), 'offline');
  assert.equal(hostUnresponsive({ ...node, lastSeenAt: new Date(now - 900_000).toISOString() }, now), false);
  assert.equal(hostUnresponsive({ ...node, lastSeenAt: new Date(now - 900_001).toISOString() }, now), true);
});

test('an emulator provider failure blocks capacity without treating a USB-only outage as an emulator outage', () => {
  const node = { ...host, maxSessions: 4, activeSessions: 1, lastSeenAt: new Date().toISOString() };
  assert.equal(availableSlots({ ...node, providers: [{ kind: 'emulator', status: 'unavailable' }] }), 0);
  assert.equal(availableSlots({ ...node, providers: [{ kind: 'usb-android', status: 'unavailable' }] }), 3);
  assert.equal(availableSlots({ ...node, providers: [{ kind: 'emulator', status: 'ready' }] }), 3);
  assert.equal(previewNodeCapacity({ ...node, lastSeenAt: new Date(Date.now() - 60_000).toISOString() }, { slotMode: 'manual', manualSlots: 4 }).free, 0);
});

test('preview and broker observe the same explicit node limits and defaults after an upgrade', () => {
  for (const maxNodeSlots of [undefined, 0, 32, 128, 129]) {
    for (const dynamicSlotLimit of [undefined, 0, 31, 32, 33, 64, 128, 129]) {
      const metrics = { maxNodeSlots, dynamicSlotLimit, cpuCores: 640, cpuAllocatableCores: 640, memoryAllocatableMb: 1_000_000 };
      const current = { ...host, ...metrics, lastSeenAt: new Date().toISOString() };
      const limit = maxNodeSlots === 128 ? 128 : 32;
      for (let count = 0; count <= 129; count++) {
        const manual = previewNodeCapacity(current, { slotMode: 'manual', manualSlots: count });
        if (count > limit) assert.equal(manual, null);
        else assert.equal(manual.slots, count);
      }
      const preview = previewNodeCapacity(current, {});
      const policy = desiredNodePolicy({ metrics, slot_mode: 'dynamic', slot_cpu: 4, slot_memory_mb: 4096 });
      assert.equal(preview.slots, Math.min(limit, dynamicSlotLimit > 0 && dynamicSlotLimit <= 128 ? dynamicSlotLimit : 32));
      assert.equal(preview.slots, policy.slots);
      assert.equal(preview.free, Math.max(0, policy.slots - host.activeSessions));
    }
  }
});

const { nodePoolStats, nodeSlots } = await loadModule('./src/node-statistics.ts');
test('reported GPU, readiness and free Android slots obey the same per-node and pool rules', () => {
  const now = 1776000000000;
  const nodes = [];
  for (const slots of [0, 1, 31, 32, 33, 128]) for (const used of [0, 1, slots, slots + 1]) {
    for (const age of [0, 45000, 45001]) for (const disabled of [true, false]) {
      for (const state of ['free', 'busy', 'cleaning', 'offline', 'quarantined']) {
        const phone = { kind: 'usb-android', id: 'one', state };
        const host = { maxSessions: slots, activeSessions: used, devices: [phone, phone], gpuCapabilities: ['gpu'],
          status: 'online', lastSeenAt: new Date(now - age).toISOString(), disabled };
        const live = !disabled && age <= 45000;
        const total = live ? slots + Number(['free', 'busy', 'cleaning'].includes(state)) : 0;
        const free = live ? Math.max(0, slots - used) + Number(state === 'free') : 0;
        assert.deepEqual(nodeSlots(host, now), { total, free });
        assert.equal(nodePoolStats([host], now).gpuReady, Number(live && slots > 0));
        nodes.push(host);
      }
    }
  }
  const pool = nodePoolStats(nodes, now);
  assert.equal(pool.gpuDetected, nodes.length);
  assert.equal(pool.online + pool.offline + pool.disabled, nodes.length);
  assert.equal(pool.free, nodes.reduce((sum, host) => sum + nodeSlots(host, now).free, 0));
  assert.ok(pool.free <= pool.total);
});
