import { t } from './i18n';
import type { Host } from './api';
import { normalizeProviderStatuses, type DevicePlatform } from './generated/device-contract';

/** Capacity that can accept a new session now. */
export function availableSlots(host: Pick<Host, 'status' | 'disabled' | 'maxSessions' | 'activeSessions' | 'providers' | 'lastSeenAt'>, now = Date.now()): number {
  if (!emulatorAvailable(host, now)) return 0;
  return Math.max(0, host.maxSessions - host.activeSessions);
}

export function emulatorAvailable(host: Pick<Host, 'status' | 'disabled' | 'lastSeenAt' | 'providers'>, now = Date.now()): boolean {
  return hostState(host, now) === 'online' && emulatorProviderAvailable(host);
}

export function emulatorProviderAvailable(host: Pick<Host, 'providers'>): boolean {
  const providers = normalizeProviderStatuses(host.providers);
  return !providers.length || providers.some(provider => provider.kind === 'emulator' && provider.status === 'ready');
}

export function hasLaunchAgent(hosts: Host[], platform: DevicePlatform): boolean {
  if (platform === 'android') return hosts.some(host => emulatorAvailable(host) && host.maxSessions > 0);
  const kind = platform === 'ios' ? 'ios-simulator' : 'browser';
  return hosts.some(host => hostState(host) === 'online' &&
    host.providers?.some(provider => provider.kind === kind && provider.status === 'ready') &&
    host.devices.some(device => device.kind === kind && (device.state === 'free' || device.state === 'busy' || device.state === 'cleaning')));
}

type HostLiveness = Pick<Host, 'status' | 'disabled' | 'lastSeenAt'>;
export function hostUnresponsive(host: Pick<Host, 'lastSeenAt'>, now = Date.now()): boolean {
  const timestamp = Date.parse(host.lastSeenAt ?? '');
  return !Number.isFinite(timestamp) || now - timestamp > 15 * 60_000;
}
export function hostState(host: HostLiveness, now = Date.now()): 'online' | 'disabled' | 'offline' {
  if (host.disabled) return 'disabled';
  const timestamp = Date.parse(host.lastSeenAt ?? '');
  return host.status === 'online' && Number.isFinite(timestamp) && now - timestamp <= 45_000 ? 'online' : 'offline';
}

export const HOST_STATE_LABEL = { get online() { return t('ui.dabf46d05e58'); }, get disabled() { return t('ui.a3fbed94428e'); }, get offline() { return t('ui.624ac1030b6e'); } };

/** Occupancy thresholds use the exact ratio, before display rounding. */
export function slotOccupancyLevel(occupied: number, total: number): 'available' | 'busy' | 'full' | 'unavailable' {
  if (total <= 0) return 'unavailable';
  if (occupied >= total) return 'full';
  return occupied / total > 0.7 ? 'busy' : 'available';
}
