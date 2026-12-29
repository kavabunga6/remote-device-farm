import { ApiError } from './http-common.js';
import { uiMessage } from './messages.js';
import type { GpuMode } from './gpu-modes.js';

export type AndroidBoot = {
  quickBoot?: true;
  snapshots?: true;
  // Only an explicit start of an existing disk may supply a snapshot name.
  snapshot?: string;
};

export function snapshotName(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(value);
}

function invalid(): never {
  throw new ApiError(400, 'invalid_launch_options', uiMessage('avd.bootInvalid'));
}

export function incompatibleBoot(): never {
  throw new ApiError(409, 'snapshot_unavailable', uiMessage('vd.incompatible'));
}

function parseChoice(input: Record<string, unknown>) {
  const { quickBoot, snapshot } = input;
  if (quickBoot !== undefined && typeof quickBoot !== 'boolean') invalid();
  if (snapshot !== undefined && (quickBoot || !snapshotName(snapshot))) invalid();
  return { ...(quickBoot ? { quickBoot: true as const } : {}), ...(snapshot !== undefined ? { snapshot } : {}) };
}

export function parseAndroidBoot(input: Record<string, unknown>): AndroidBoot {
  const choice = parseChoice(input);
  if (input.snapshots !== undefined && typeof input.snapshots !== 'boolean') invalid();
  if (choice.snapshot && !input.snapshots) invalid();
  return { ...choice, ...(input.snapshots ? { snapshots: true } : {}) };
}

export function wantsSnapshots(options: AndroidBoot) {
  return Boolean(options.quickBoot || options.snapshots);
}

export function assertBootCompatible(options: AndroidBoot & { proxyOnly?: boolean; privileged?: boolean; emulatorParams?: string }) {
  if (!wantsSnapshots(options)) return;
  // Existing images bind Quick Boot and snapshots to the emulator command
  // line. The isolated bridge (including its DNS address) is new on each run.
  if (options.proxyOnly) throw new ApiError(400, 'invalid_launch_options', uiMessage('androidProxy.conflict'));
  if (options.privileged || options.emulatorParams?.split(/\s+/).some(flag =>
    ['-no-snapshot', '-no-snapshot-save', '-no-snapshot-load', '-wipe-data', '-change-language', '-change-country'].includes(flag))) {
    throw new ApiError(400, 'invalid_launch_options', uiMessage('boot.conflict'));
  }
}

export function assertFreshBoot(options: AndroidBoot, saveOnStop: boolean) {
  if (options.snapshot || (wantsSnapshots(options) && !saveOnStop)) invalid();
}

// The saved card remembers capabilities and the GPU backend, never an instruction
// to restore a particular point in time. Keep that choice on the individual queue row.
export function diskOptions<T extends AndroidBoot>(options: T, gpuMode: GpuMode) {
  return wantsSnapshots(options) ? { ...options, snapshotGpuMode: gpuMode } : options;
}

export function savedBoot(stored: Record<string, unknown>, input: Record<string, unknown>, persistent: boolean) {
  const choice = parseChoice(input);
  const { quickBoot, snapshotGpuMode, ...options } = stored;
  if ((choice.quickBoot && quickBoot !== true) || (choice.snapshot && options.snapshots !== true)) incompatibleBoot();
  const enabled = quickBoot === true || options.snapshots === true;
  if (enabled && (options.proxyOnly || !persistent || (snapshotGpuMode !== 'software' && snapshotGpuMode !== 'nvidia'))) incompatibleBoot();
  const gpuMode = snapshotGpuMode === 'software' || snapshotGpuMode === 'nvidia' ? snapshotGpuMode : undefined;
  return { options: { ...options, ...choice }, gpuMode, choice } as const;
}
