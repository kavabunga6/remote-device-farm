import { readFile, statfs } from 'node:fs/promises';

export class BuildResourceError extends Error {
  constructor(code) { super(code); this.code = code; }
}

function cpuMetrics(cpuText, previous) {
  const cpu = /^cpu\s+(.+)$/m.exec(cpuText)?.[1].trim().split(/\s+/).slice(0, 8).map(Number);
  if (!cpu || cpu.length !== 8 || cpu.some(value => !Number.isFinite(value))) throw new BuildResourceError('build_metrics_unavailable');
  const total = cpu.reduce((sum, value) => sum + value, 0), idle = cpu[3], wait = cpu[4];
  const delta = previous ? total - previous.total : 0;
  const busy = delta > 0 ? Math.max(0, Math.min(100, (delta - (idle - previous.idle) - (wait - previous.wait)) * 100 / delta)) : 0;
  return { cpuPercent: busy, total, idle, wait };
}

// The agent uses a quota-limited BuildKit worker. Neither catalog bootstrap
// nor regular jobs depend on host free space, MemAvailable or Linux I/O PSI.
export class AgentBuildGuard {
  constructor({ fs = { readFile, statfs }, now = () => performance.now(), intervalMs = 5000, pressureDurationMs = 15_000 } = {}) {
    Object.assign(this, { fs, now, intervalMs, pressureDurationMs });
  }

  async measure() {
    const cpu = await this.fs.readFile('/proc/stat', 'utf8');
    return cpuMetrics(cpu, this.previous);
  }

  async sample(start = false) {
    const metrics = await this.measure(start).catch(error => {
      if (error instanceof BuildResourceError) throw error;
      throw new BuildResourceError('build_metrics_unavailable');
    });
    this.previous = metrics;
    this.highSince = this.overloaded(metrics) ? this.highSince ?? this.now() : undefined;
    if (this.highSince !== undefined && this.now() - this.highSince >= this.pressureDurationMs) {
      throw new BuildResourceError('build_host_pressure');
    }
    return metrics;
  }

  overloaded(metrics) { return metrics.cpuPercent > 85; }

  async run(work, { signal, onSample = () => {} } = {}) {
    signal?.throwIfAborted();
    onSample(await this.sample(true));
    signal?.throwIfAborted();
    const controller = new AbortController(), combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    let timer, stopped = false, checking;
    const poll = () => {
      checking = this.sample().then(onSample).catch(error => controller.abort(error)).finally(() => { if (!stopped && !combined.aborted) timer = setTimeout(poll, this.intervalMs); });
    };
    timer = setTimeout(poll, this.intervalMs);
    try { const result = await work(combined); combined.throwIfAborted(); return result; }
    catch (error) { if (combined.aborted) throw combined.reason; throw error; }
    finally { stopped = true; clearTimeout(timer); await checking; }
  }
}

// The standalone build-local command has its own admission policy and logs
// all four measurements. It is not used by the agent.
export function parseBuildMetrics(cpuText, memoryText, pressureText, disk, previous) {
  const available = Number(/^MemAvailable:\s+(\d+) kB$/m.exec(memoryText)?.[1]);
  const pressure = Number(/^some .*?avg10=([\d.]+)/m.exec(pressureText)?.[1]);
  if (!Number.isFinite(available) || !Number.isFinite(pressure) || !disk || !Number.isFinite(disk.bavail * disk.bsize)) {
    throw new BuildResourceError('build_metrics_unavailable');
  }
  return { freeGiB: disk.bavail * disk.bsize / 1024 ** 3, availableGiB: available / 1024 ** 2, ioPressure: pressure,
    ...cpuMetrics(cpuText, previous) };
}

export class BuildResourceGuard extends AgentBuildGuard {
  constructor({ path, startDiskGiB = 35, stopDiskGiB = 20, startMemoryGiB = 12, stopMemoryGiB = 8, ...options } = {}) {
    super(options);
    Object.assign(this, { path, startDiskGiB, stopDiskGiB, startMemoryGiB, stopMemoryGiB });
  }

  async measure(start) {
    const [cpu, memory, pressure, disk] = await Promise.all([
      this.fs.readFile('/proc/stat', 'utf8'), this.fs.readFile('/proc/meminfo', 'utf8'), this.fs.readFile('/proc/pressure/io', 'utf8'), this.fs.statfs(this.path),
    ]);
    const metrics = parseBuildMetrics(cpu, memory, pressure, disk, this.previous);
    if (metrics.freeGiB < (start ? this.startDiskGiB : this.stopDiskGiB)) throw new BuildResourceError('build_disk_reserve');
    if (metrics.availableGiB < (start ? this.startMemoryGiB : this.stopMemoryGiB)) throw new BuildResourceError('build_memory_reserve');
    if (start && metrics.ioPressure > 15) throw new BuildResourceError('build_host_pressure');
    return metrics;
  }

  overloaded(metrics) { return super.overloaded(metrics) || metrics.ioPressure > 30; }
}
