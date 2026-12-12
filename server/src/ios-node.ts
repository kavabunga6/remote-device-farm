import { normalizeProviderStatuses } from './generated/device-contract.js';

export const DEFAULT_IOS_DISK_RESERVE_GIB = 10;

export function isIosOnlyNode(row: Record<string, unknown>) {
  const providers = normalizeProviderStatuses(row.provider_status);
  return providers.some(provider => provider.kind === 'ios-simulator') && !providers.some(provider => provider.kind === 'emulator');
}

export function supportsLightweightIos(host: Record<string, unknown>, device: Record<string, unknown>) {
  const metrics = host.metrics as { iosLightweight?: boolean } | undefined;
  return device.kind === 'ios-simulator' && !!device.runtimeStatus && metrics?.iosLightweight === true &&
    Number(String(device.osVersion).split('.')[0]) >= 26;
}

export function iosDiskSpaceBlocked(row: Record<string, unknown>, device: Record<string, unknown>) {
  if (device.kind !== 'ios-simulator') return false;
  const metrics = row.metrics as { iosStorage?: { sessionFreeGiB?: number; runtimeFreeGiB?: number } } | undefined;
  const storage = metrics?.iosStorage;
  if (!storage) return false;
  const reserve = Number(row.ios_disk_reserve_gib ?? DEFAULT_IOS_DISK_RESERVE_GIB);
  const install = device.runtimeStatus === 'downloadable' ? Number(device.runtimeInstallGiB ?? 20) : 0;
  return (storage.sessionFreeGiB != null && storage.sessionFreeGiB < reserve) ||
    (storage.runtimeFreeGiB != null && storage.runtimeFreeGiB < reserve + install);
}
