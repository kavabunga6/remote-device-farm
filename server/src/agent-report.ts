import { devicePlatform, normalizeCapabilities, normalizeDeviceMetadata, type DeviceDescriptor } from './generated/device-contract.js';
import { cleanLiveTelemetry } from './live-telemetry.js';

// Untrusted agent payload normalization; transport and persistence belong to AgentHub.
export type ActiveSessionReport = { containerId: string; networkEnabled: boolean | null; preparing: boolean; bootReady: boolean; ready: boolean; details?: Partial<DeviceDescriptor> };

export function parseActiveSessions(input: unknown[]): Map<string, ActiveSessionReport> {
  const sessions = new Map<string, ActiveSessionReport>();
  for (const item of input) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const sessionId = String(record.sessionId || '');
    const containerId = String(record.containerId || '');
    if (/^[a-f0-9-]{36}$/i.test(sessionId) && containerId.length <= 128) sessions.set(sessionId, {
      containerId, preparing: record.preparing === true, bootReady: record.bootReady === true, ready: record.ready === true,
      ...(Array.isArray(record.capabilities) ? { details: normalizeDeviceMetadata(record) } : {}),
      networkEnabled: typeof record.networkEnabled === 'boolean' ? record.networkEnabled : null,
    });
  }
  return sessions;
}


export function cleanProviderCapabilities(input: unknown): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  if (!Array.isArray(input)) return result;
  for (const provider of input.slice(0, 8)) {
    const record = provider as Record<string, unknown> | null;
    if (!record || record.status === 'unavailable' || !devicePlatform(record.kind) || typeof record.kind !== 'string' || !Array.isArray(record.capabilities)) continue;
    result[record.kind] = normalizeCapabilities(record.capabilities);
  }
  return result;
}


export function cleanAgentMetrics(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const source = input as Record<string, unknown>;
  const result: Record<string, unknown> = cleanLiveTelemetry(source);
  const numbers = ['cpuCores', 'cpuThreads', 'cpuPhysicalCores', 'memoryTotalMb',
    'memoryFreeMb', 'memoryAvailableMb', 'diskFreeGb', 'diskTotalGb',
    'cpuAllocatableCores', 'memoryAllocatableMb', 'agentCpuLimitCores', 'agentMemoryLimitMb'];
  const booleans = ['iosLightweight', 'kvm', 'nvidiaGpuAvailable', 'driGpuAvailable', 'gpuPresent', 'privilegedEmulatorsAllowed'];
  const strings = ['cpuModel', 'architecture', 'gpuModel', 'gpuVendor', 'virtualizationType', 'hostIp'];
  if (Array.isArray(source.gpuCapabilities)) result.gpuCapabilities = [...new Set(source.gpuCapabilities.filter(value => value === 'cuda' || value === 'gpu'))];
  for (const key of numbers) {
    const value = source[key];
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000_000) result[key] = value;
  }
  for (const key of booleans) {
    if (typeof source[key] === 'boolean') result[key] = source[key];
  }
  for (const key of strings) {
    const value = source[key];
    if (typeof value === 'string' && value.length > 0 && value.length <= 200 && !/[\x00-\x1f\x7f]/.test(value)) result[key] = value;
  }
  if (['bare-metal', 'virtual-machine', 'kubernetes-pod', 'unknown'].includes(String(source.environmentType))) {
    result.environmentType = source.environmentType;
  }
  if (['container', 'kubernetes-pod', 'process'].includes(String(source.agentRuntime))) {
    result.agentRuntime = source.agentRuntime;
  }
  if (source.iosDependencies && typeof source.iosDependencies === 'object' && !Array.isArray(source.iosDependencies)) {
    const versions = source.iosDependencies as Record<string, unknown>;
    const accepted = Object.fromEntries(['macOS', 'xcode', 'node', 'appium', 'xcuitest'].flatMap(key => {
      const value = versions[key];
      return typeof value === 'string' && value.length <= 40 && /^\d+(?:\.\d+){1,3}(?:[-+][\da-z.-]+)?$/i.test(value) ? [[key, value]] : [];
    }));
    if (Object.keys(accepted).length) result.iosDependencies = accepted;
  }
  if (source.iosStorage && typeof source.iosStorage === 'object' && !Array.isArray(source.iosStorage)) {
    const storage = source.iosStorage as Record<string, unknown>;
    const accepted = Object.fromEntries(['runtimeFreeGiB', 'runtimeTotalGiB', 'sessionFreeGiB'].flatMap(key => {
      const value = storage[key];
      return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000 ? [[key, value]] : [];
    }));
    if (accepted.runtimeFreeGiB != null && accepted.runtimeTotalGiB != null &&
        accepted.runtimeFreeGiB > accepted.runtimeTotalGiB) delete accepted.runtimeFreeGiB;
    if (Object.keys(accepted).length) result.iosStorage = accepted;
  }
  if (Array.isArray(source.iosRuntimes)) {
    const accepted = new Map<string, Record<string, unknown>>();
    for (const runtime of source.iosRuntimes.slice(0, 100)) {
      if (!runtime || typeof runtime !== 'object') continue;
      const { id, version, build, available } = runtime;
      if (typeof id !== 'string' || !/^com\.apple\.CoreSimulator\.SimRuntime\.iOS-[\dA-Za-z-]{1,72}$/.test(id) ||
          typeof version !== 'string' || !/^\d{1,2}\.\d{1,2}(?:\.\d{1,2})?$/.test(version) || typeof available !== 'boolean') continue;
      accepted.set(id, { id, version, available, ...(typeof build === 'string' && /^[A-Za-z0-9.-]{1,32}$/.test(build) && { build }) });
    }
    result.iosRuntimes = [...accepted.values()];
  }
  return result;
}
