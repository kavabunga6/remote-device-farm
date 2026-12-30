import { getLocale, t } from './i18n';
import { useEffect, useState } from 'react';
import type { Host } from './api';
import { heartbeatAge } from './node-capacity';
import { nodeGpuReady, reportedGpu } from './node-statistics';
import { hostSupportsGpu } from './launch-readiness';
import './NodeHealth.css';

function useNodeClock(sharedTime?: number) {
  const [time, setTime] = useState(Date.now);
  const ownTimer = sharedTime === undefined;
  useEffect(() => {
    if (!ownTimer) return;
    const timer = window.setInterval(() => setTime(Date.now()), 10_000);
    return () => window.clearInterval(timer);
  }, [ownTimer]);
  return sharedTime ?? time;
}

export function NodeFreshness({ lastSeenAt, now }: { lastSeenAt?: string | null; now?: number }) {
  const age = heartbeatAge(lastSeenAt, useNodeClock(now));
  return <span className={'node-freshness' + (age.stale ? ' stale' : '')} title={age.timestamp == null ? t('ui.1c465c50fc24') : t('copy.NodeHealth.603c8e1e', { p0: new Date(age.timestamp).toLocaleString(getLocale()) })}>
    {age.timestamp == null ? age.label : <time dateTime={lastSeenAt!}>{age.label}</time>}{age.stale && age.timestamp != null && <span> {t('ui.f8762914d8cd')}</span>}
  </span>;
}

function nodeGpuState(host: Host, now: number) {
  const stale = heartbeatAge(host.lastSeenAt, now).stale;
  const modes = (['cuda', 'gpu'] as const).filter(kind => hostSupportsGpu(host, kind));
  const ready = nodeGpuReady(host, now);
  const knownSupport = host.gpuCapabilities != null || host.nvidiaGpuAvailable != null || host.driGpuAvailable != null;
  const status = host.disabled ? t('ui.4ab1c66357c0') : host.status !== 'online' ? t('ui.6a25a71df7a0')
    : stale ? t('ui.81155bf59706') : ready ? t('copy.NodeHealth.904028bb', { p0: modes.join(' / ').toUpperCase() })
    : reportedGpu(host) === false ? t('ui.43687686a7cc') : knownSupport ? t('ui.8899a27ef6c1') : t('ui.76848548e29c');
  const telemetryFresh = host.status === 'online' && !host.disabled && !stale &&
    (!host.metricsSampledAt || !heartbeatAge(host.metricsSampledAt, now).stale);
  const samples = telemetryFresh ? host.gpuTelemetry ?? [] : [];
  return { ready, status, samples, modes, telemetryFresh };
}

function percent(value: number | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100 ? Math.round(value) : null;
}

export function HostMeter({ value, label }: { value: number; label: string }) {
  return <div className="host-meter" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={value}>
    <span style={{ width: value + '%' }}/></div>;
}

function remaining(free?: number, total?: number) {
  return free != null && Number.isFinite(free) && free >= 0 && (total == null || free <= total) ? free : undefined;
}

export function useNodeResources(host: Host) {
  const now = useNodeClock();
  const gpu = nodeGpuState(host, now);
  const availableMemory = gpu.telemetryFresh ? remaining(host.availableMemoryMb ?? host.freeMemoryMb, host.memoryMb || undefined) : undefined;
  const freeDisk = gpu.telemetryFresh ? remaining(host.diskFreeGb, host.diskTotalGb) : undefined;
  const cpuUsed = gpu.telemetryFresh ? percent(host.cpuUsagePercent) : null;
  const gpuLoads = gpu.samples.flatMap(sample => {
    const value = percent(sample.utilizationPercent);
    return value == null ? [] : [{ index: sample.index, value }];
  });
  const memoryUsed = host.memoryMb > 0 && availableMemory != null ? Math.round(Math.min(100, Math.max(0, (1 - availableMemory / host.memoryMb) * 100))) : null;
  const diskUsed = host.diskTotalGb && freeDisk != null ? Math.round(Math.min(100, Math.max(0, (1 - freeDisk / host.diskTotalGb) * 100))) : null;
  return { now, gpu, availableMemory, freeDisk, cpuUsed, gpuLoads, memoryUsed, diskUsed };
}

export type NodeResources = ReturnType<typeof useNodeResources>;
