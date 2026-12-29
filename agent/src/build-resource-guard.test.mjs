import test from 'node:test';
import assert from 'node:assert/strict';
import { BoundedImageBuilder } from './bounded-image-builder.mjs';
import { AgentBuildGuard, BuildResourceGuard, parseBuildMetrics } from './build-resource-guard.mjs';
const disk = free => ({ bavail: free * 1024, bsize: 1024 ** 2 });
const cpu = (busy, idle = 100) => `cpu ${busy} 0 0 ${idle} 0 0 0 0\n`;
const memory = available => `MemAvailable: ${available * 1024 ** 2} kB\n`;
const pressure = value => `some avg10=${value} avg60=0.00 avg300=0.00 total=0\n`;
function fixture() {
  const values = { cpu: cpu(100), memory: memory(16), pressure: pressure(0), disk: disk(50), now: 0 };
  const fs = { readFile: async path => path.endsWith('stat') ? values.cpu : path.endsWith('meminfo') ? values.memory : values.pressure, statfs: async () => values.disk };
  return { values, guard: new BuildResourceGuard({ path: '/', fs, now: () => values.now, intervalMs: 5 }) };
}
test('agent accepts tools and image builds across disk, memory and PSI boundaries without reading these metrics', async () => {
  const builder = new BoundedImageBuilder({ agentId: 'node-1' });
  const guard = builder.guard();
  assert.ok(guard instanceof AgentBuildGuard);
  const seen = new Set();
  let time = 0;
  guard.now = () => time;
  for (const free of [0, 19, 20, 34, 35, 188]) for (const ram of [0, 7, 8, 11, 12, 23.5]) {
    for (const io of [0, 15, 16, 30, 32, 100]) {
      guard.fs = {
        readFile: async path => {
          seen.add(path);
          return path === '/proc/stat' ? cpu(time, 3 * time) : path === '/proc/meminfo' ? memory(ram) : pressure(io);
        },
        statfs: async () => { seen.add('statfs'); return disk(free); },
      };
      time += 20_000;
      await guard.sample(true);
      time += 20_000;
      await guard.sample();
    }
  }
  assert.deepEqual([...seen], ['/proc/stat']);
  assert.equal(await guard.run(async signal => { signal.throwIfAborted(); return 'done'; }), 'done');
});

test('agent still honors cancellation and sustained CPU overload separately from I/O wait', async () => {
  let now = 0, stat = cpu(0);
  const guard = new AgentBuildGuard({ fs: { readFile: async () => stat }, now: () => now });
  await guard.sample(true);
  for (const t of [5_000, 10_000, 19_999]) {
    now = t; stat = cpu(t);
    await guard.sample();
  }
  now = 20_000; stat = cpu(now);
  await assert.rejects(guard.sample(), { code: 'build_host_pressure' });
  const controller = new AbortController();
  controller.abort(new Error('build_cancelled'));
  await assert.rejects(guard.run(() => assert.fail('cancelled build started'), { signal: controller.signal }), /build_cancelled/);
});

test('standalone disk and memory reserves are enforced before builds and during them', async () => {
  const { guard, values } = fixture(); await guard.sample(true);
  values.disk = disk(34); await assert.rejects(guard.sample(true), { code: 'build_disk_reserve' });
  await guard.sample(); values.disk = disk(19); await assert.rejects(guard.sample(), { code: 'build_disk_reserve' });
  values.disk = disk(50); values.memory = memory(11); await assert.rejects(guard.sample(true), { code: 'build_memory_reserve' });
  values.memory = memory(7); await assert.rejects(guard.sample(), { code: 'build_memory_reserve' });
});
test('CPU and I/O pressure need sustained overload; recovery clears the overload timer', async () => {
  const { guard, values } = fixture(); await guard.sample(true);
  values.cpu = cpu(1000); values.now = 5000; await guard.sample();
  values.cpu = cpu(2000); values.now = 15000; await guard.sample();
  values.cpu = cpu(2000, 1100); values.now = 20000; await guard.sample();
  values.pressure = pressure(40); values.now = 25000; await guard.sample();
  values.now = 40000; await assert.rejects(guard.sample(), { code: 'build_host_pressure' });
});
test('missing metrics stop admission and live reserve loss aborts the owned work', async () => {
  assert.throws(() => parseBuildMetrics('', memory(12), pressure(0), disk(50)), { code: 'build_metrics_unavailable' });
  const { guard, values } = fixture();
  await assert.rejects(guard.run(signal => new Promise((resolve, reject) => { values.memory = memory(6); signal.addEventListener('abort', () => reject(signal.reason), { once: true }); })), { code: 'build_memory_reserve' });
});

test('transport abort errors retain the resource guard reason', async () => {
  const { guard, values } = fixture();
  await assert.rejects(guard.run(signal => new Promise((resolve, reject) => {
    values.memory = memory(6);
    signal.addEventListener('abort', () => reject(Object.assign(new Error('The operation was aborted'), { code: 'ABORT_ERR' })), { once: true });
  })), { code: 'build_memory_reserve' });
});
