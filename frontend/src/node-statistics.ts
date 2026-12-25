import type { Host } from './api';
import { emulatorAvailable, hostState } from './host-availability';
import { hostGpuBackend } from './launch-readiness';

/** Emulator reservations and physical Android devices use separate pools. */
export function nodeSlots(host: Host, now = Date.now()) {
  if (hostState(host, now) !== 'online') return { free: 0, total: 0 };
  let total = emulatorAvailable(host, now) ? host.maxSessions : 0;
  let free = Math.max(0, total - host.activeSessions);
  if (!host.providers?.some(p => p.kind === 'usb-android' && p.status === 'unavailable')) {
    const seen = new Set<string>();
    for (const device of host.devices) {
      if (device.kind !== 'usb-android' || seen.has(device.id)) continue;
      if (!['free', 'busy', 'cleaning'].includes(device.state)) continue;
      seen.add(device.id);
      total++;
      if (device.state === 'free') free++;
    }
  }
  return { free, total };
}

export function reportedGpu(host: Host): boolean | undefined {
  if (host.gpuModel || host.gpuVendor || host.gpuTelemetry?.length || hostGpuBackend(host)) return true;
  return host.gpuPresent;
}

export function nodeGpuReady(host: Host, now = Date.now()): boolean {
  return emulatorAvailable(host, now) && host.maxSessions > 0 && hostGpuBackend(host) !== null;
}

export function nodePoolStats(hosts: Host[], now = Date.now()) {
  const stats = { online: 0, offline: 0, disabled: 0, free: 0, total: 0, gpuDetected: 0, gpuUnknown: 0, gpuReady: 0 };
  for (const host of hosts) {
    stats[hostState(host, now)]++;
    const slots = nodeSlots(host, now);
    stats.free += slots.free;
    stats.total += slots.total;
    const gpu = reportedGpu(host);
    if (gpu) stats.gpuDetected++;
    if (gpu === undefined) stats.gpuUnknown++;
    if (nodeGpuReady(host, now)) stats.gpuReady++;
  }
  return stats;
}
