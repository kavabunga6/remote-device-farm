import { normalizePhysicalDevices, type DeviceCapability } from './generated/device-contract';
import { hostState } from './host-availability';
import { t } from './i18n';
import type { DeviceKind, DeviceSession, DeviceState, Host, HostDevice } from './api';

export type Capability = DeviceCapability;

export function hasCapability(session: Pick<DeviceSession, 'capabilities'> | null | undefined, capability: Capability): boolean {
  return Array.isArray(session?.capabilities) && session.capabilities.includes(capability);
}

export const DEVICE_KIND_LABEL: Record<DeviceKind, string> = {
  get 'usb-android'() { return t('ui.d6371a43262b'); },
  get browser() { return t('devices.kind.browser'); },
  get 'ios-simulator'() { return t('devices.kind.iosSimulator'); },
};

export const DEVICE_STATE_LABEL: Record<string, string> = {
  get free() { return t('ui.e12e9dbb8eef'); }, get busy() { return t('ui.7475b13d966d'); }, get cleaning() { return t('ui.24c0edd7580d'); }, get unverified() { return t('ui.bc02a339e798'); }, get quarantined() { return t('ui.372ad83b072d'); },
  get unauthorized() { return t('ui.c617bb37a2ff'); }, get offline() { return t('ui.b528560dd90f'); },
};
export const deviceStateLabel = (state: DeviceState): string => DEVICE_STATE_LABEL[state] ?? state;
const runtimeLabels = { installed: 'ios.runtime.installed', downloadable: 'ios.runtime.downloadable', downloading: 'ios.runtime.downloading' } as const;
export const runtimeStatusLabel = (status: HostDevice['runtimeStatus']) => status && t(runtimeLabels[status]);

/** Ignore provider capacity records and normalize inventory-backed resources. */
export function physicalDevices(value: unknown): HostDevice[] {
  return normalizePhysicalDevices(value);
}

export interface RentableDevice { host: Host; device: HostDevice }

function deviceProviderAvailable(host: Host, kind: DeviceKind): boolean {
  return hostState(host) === 'online' && (kind === 'usb-android'
    ? !host.providers?.some(p => p.kind === kind && p.status === 'unavailable')
    : host.providers?.some(p => p.kind === kind && p.status === 'ready') === true);
}

export function inventoryDeviceState(host: Host, device: HostDevice): DeviceState {
  return device.state === 'free' && !deviceProviderAvailable(host, device.kind) ? 'offline' : device.state;
}

// Devices a user can rent right now: on an online, enabled host and reported free.
export function rentableDevices(hosts: Host[]): RentableDevice[] {
  return hosts.flatMap(host => physicalDevices(host.devices)
    .filter(device => inventoryDeviceState(host, device) === 'free').map(device => ({ host, device })));
}
