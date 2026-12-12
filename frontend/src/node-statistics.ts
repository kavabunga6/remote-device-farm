import type { Host } from './api';
import type { DevicePlatform } from './generated/device-contract';
import { emulatorAvailable, hostState } from './host-availability';
import { hostGpuBackend } from './launch-readiness';

/** Free and occupied session capacity, across the providers enabled on this node. */
export function nodeSlots(host: Host, platforms: readonly DevicePlatform[], now = Date.now()) {
  if (hostState(host, now) !== 'online') return { free: 0, total: 0 };
  let total = platforms.includes('android') && emulatorAvailable(host, now) ? host.maxSessions : 0;
  let free = Math.max(0, total - host.activeSessions);
  const ready = new Set(host.providers?.filter(provider => provider.status === 'ready').map(provider => provider.kind));
  const slots = new Map<string, boolean>();
  for (const device of host.devices) {
    if (!platforms.includes(device.platform) || !ready.has(device.kind)) continue;
    if (device.state !== 'free' && device.state !== 'busy' && device.state !== 'cleaning') continue;
    if (device.kind !== 'usb-android' && !device.capabilities?.includes('webdriver')) continue;
    // Managed iOS versions are alternative launch targets for the same Mac slot.
    // Precreated simulators, browser instances and USB phones each have their own slot.
    const managed = device.kind === 'ios-simulator' && !!device.runtimeStatus;
    const key = managed ? 'ios-runtime' : device.kind + '/' + device.id;
    const available = device.state === 'free' && !(managed && host.iosActiveSessions);
    slots.set(key, slots.get(key) === true || available);
  }
  total += slots.size;
  for (const available of slots.values()) if (available) free++;
  return { free, total };
}

export function reportedGpu(host: Host): boolean | undefined {
  if (host.gpuModel || host.gpuVendor || host.gpuTelemetry?.length || hostGpuBackend(host)) return true;
  return host.gpuPresent;
}

export function nodeGpuReady(host: Host, platforms: readonly DevicePlatform[], now = Date.now()): boolean {
  return platforms.includes('android') && emulatorAvailable(host, now) && host.maxSessions > 0 && hostGpuBackend(host) !== null;
}

export function nodePoolStats(hosts: Host[], platforms: readonly DevicePlatform[], now = Date.now()) {
  const stats = { online: 0, offline: 0, disabled: 0, free: 0, total: 0, gpuDetected: 0, gpuUnknown: 0, gpuReady: 0 };
  for (const host of hosts) {
    stats[hostState(host, now)]++;
    const slots = nodeSlots(host, platforms, now);
    stats.free += slots.free;
    stats.total += slots.total;
    const gpu = reportedGpu(host);
    if (gpu) stats.gpuDetected++;
    if (gpu === undefined) stats.gpuUnknown++;
    if (nodeGpuReady(host, platforms, now)) stats.gpuReady++;
  }
  return stats;
}
