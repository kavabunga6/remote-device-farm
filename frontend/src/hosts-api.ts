import { normalizeProviderStatuses, type DeviceProviderStatus, type DeviceDescriptor,
  type PhysicalDeviceKind, type DeviceAvailability } from './generated/device-contract';
import { physicalDevices } from './devices';
import type { SessionStatus } from './sessions-api';
import { apiRequest, jsonBody } from './api-request';

export interface GpuTelemetry {
  index: number;
  utilizationPercent?: number;
  memoryUsedMb?: number;
  memoryTotalMb?: number;
}

export interface LiveHostTelemetry {
  agentVersion?: string;
  agentBuild?: string;
  metricsSampledAt?: string;
  cpuUsagePercent?: number;
  cpuSampleSeconds?: number;
  gpuTelemetry?: GpuTelemetry[];
}

export type DeviceKind = PhysicalDeviceKind;
export type DeviceState = DeviceAvailability | string;
export type HostDevice = DeviceDescriptor;

export interface Host extends LiveHostTelemetry {
  providers?: DeviceProviderStatus[];
  privilegedEmulatorsAllowed?: boolean;
  androidHardwareModels?: boolean;
  androidCustomDisplay?: boolean;
  androidSnapshots?: boolean;
  androidImages?: boolean;
  androidProxyOnly?: boolean;
  devices: HostDevice[];
  id: string;
  name: string;
  status: 'online' | 'offline';
  cpuCores: number;
  cpuPhysicalCores?: number;
  cpuThreads?: number;
  cpuModel?: string;
  memoryMb: number;
  freeMemoryMb?: number;
  availableMemoryMb?: number;
  gpuPresent?: boolean;
  gpuModel?: string;
  gpuVendor?: string;
  environmentType?: 'bare-metal' | 'virtual-machine' | 'kubernetes-pod' | 'unknown';
  virtualizationType?: string;
  agentRuntime?: 'kubernetes-pod' | 'container' | 'process';
  hostIp?: string;
  diskTotalGb?: number;
  diskFreeGb?: number;
  maxNodeSlots?: number;
  dynamicSlotLimit?: number;
  cpuAllocatableCores?: number;
  cpuBudget?: number | null;
  allocatedCpu?: number;
  memoryAllocatableMb?: number;
  agentCpuLimitCores?: number;
  agentMemoryLimitMb?: number;
  slotMode: 'manual' | 'dynamic';
  manualSlots: number;
  slotCpu: number;
  slotMemoryMb: number;
  disabled: boolean;
  policySupported: boolean;
  policyPending: boolean;
  /** This node builds farm emulator images and pushes them to the registry. */
  imageBuilder?: boolean;
  maxSessions: number;
  reportedSlots: number;
  slotCap: number | null;
  agentName: string;
  displayName: string | null;
  activeSessions: number;
  architecture?: string;
  gpuCapabilities?: ('cuda' | 'gpu')[];
  nvidiaGpuAvailable?: boolean;
  driGpuAvailable?: boolean;
  lastSeenAt?: string;
}

interface HostPayload {
  cpuBudget?: number | null;
  allocatedCpu?: number;
  providers?: unknown;
  devices?: unknown;
  id: string;
  name: string;
  agentName: string;
  displayName: string | null;
  status: Host['status'];
  slots: number;
  slotMode: 'manual' | 'dynamic';
  manualSlots: number;
  slotCpu: number;
  slotMemoryMb: number;
  disabled: boolean;
  policySupported: boolean;
  policyPending: boolean;
  imageBuilder?: boolean;
  reportedSlots: number;
  slotCap: number | null;
  usedSlots: number;
  metrics?: LiveHostTelemetry & {
    privilegedEmulatorsAllowed?: boolean;
    androidHardwareModels?: boolean;
    androidCustomDisplay?: boolean;
    androidSnapshots?: boolean;
    androidImages?: boolean;
    androidProxyOnly?: boolean;
    cpuCores?: number;
    maxNodeSlots?: number;
    dynamicSlotLimit?: number;
    cpuAllocatableCores?: number;
    agentCpuLimitCores?: number;
    agentMemoryLimitMb?: number;
    memoryAllocatableMb?: number;
    diskTotalGb?: number;
    diskFreeGb?: number;
    hostIp?: string;
    cpuPhysicalCores?: number;
    cpuThreads?: number;
    cpuModel?: string;
    memoryTotalMb?: number;
    memoryFreeMb?: number;
    memoryAvailableMb?: number;
    gpuPresent?: boolean;
    gpuModel?: string;
    gpuVendor?: string;
    gpuCapabilities?: ('cuda' | 'gpu')[];
    nvidiaGpuAvailable?: boolean;
    driGpuAvailable?: boolean;
    architecture?: string;
    environmentType?: Host['environmentType'];
    virtualizationType?: string;
    agentRuntime?: Host['agentRuntime'];
  };
  lastSeenAt?: string;
}

function hostFromPayload(host: HostPayload): Host {
  return {
    id: host.id, name: host.name, agentName: host.agentName, devices: physicalDevices(host.devices), providers: normalizeProviderStatuses(host.providers),
    displayName: host.displayName, status: host.status,
    cpuCores: host.metrics?.cpuCores ?? 0,
    cpuPhysicalCores: host.metrics?.cpuPhysicalCores, cpuThreads: host.metrics?.cpuThreads,
    cpuModel: host.metrics?.cpuModel,
    agentVersion: host.metrics?.agentVersion, agentBuild: host.metrics?.agentBuild,
    metricsSampledAt: host.metrics?.metricsSampledAt, cpuUsagePercent: host.metrics?.cpuUsagePercent,
    cpuSampleSeconds: host.metrics?.cpuSampleSeconds, gpuTelemetry: host.metrics?.gpuTelemetry,
    memoryMb: host.metrics?.memoryTotalMb ?? 0,
    freeMemoryMb: host.metrics?.memoryFreeMb,
    availableMemoryMb: host.metrics?.memoryAvailableMb,
    gpuPresent: host.metrics?.gpuPresent, gpuModel: host.metrics?.gpuModel,
    gpuVendor: host.metrics?.gpuVendor,
    environmentType: host.metrics?.environmentType,
    virtualizationType: host.metrics?.virtualizationType,
    agentRuntime: host.metrics?.agentRuntime,
    hostIp: host.metrics?.hostIp,
    androidHardwareModels: host.metrics?.androidHardwareModels === true,
    androidCustomDisplay: host.metrics?.androidCustomDisplay === true,
    androidImages: host.metrics?.androidImages,
    androidProxyOnly: host.metrics?.androidProxyOnly === true,
    androidSnapshots: host.metrics?.androidSnapshots === true,
    privilegedEmulatorsAllowed: host.metrics?.privilegedEmulatorsAllowed === true,
    diskTotalGb: host.metrics?.diskTotalGb, diskFreeGb: host.metrics?.diskFreeGb,
    maxNodeSlots: host.metrics?.maxNodeSlots, dynamicSlotLimit: host.metrics?.dynamicSlotLimit,
    cpuAllocatableCores: host.metrics?.cpuAllocatableCores,
    cpuBudget: host.cpuBudget, allocatedCpu: host.allocatedCpu,
    agentCpuLimitCores: host.metrics?.agentCpuLimitCores, agentMemoryLimitMb: host.metrics?.agentMemoryLimitMb,
    memoryAllocatableMb: host.metrics?.memoryAllocatableMb,
    slotMode: host.slotMode, manualSlots: host.manualSlots, slotCpu: host.slotCpu,
    slotMemoryMb: host.slotMemoryMb, disabled: host.disabled, imageBuilder: host.imageBuilder === true,
    policySupported: host.policySupported, policyPending: host.policyPending,
    maxSessions: host.slots,
    reportedSlots: host.reportedSlots, slotCap: host.slotCap,
    activeSessions: host.usedSlots, architecture: host.metrics?.architecture,
    gpuCapabilities: host.metrics?.gpuCapabilities,
    nvidiaGpuAvailable: host.metrics?.nvidiaGpuAvailable, driGpuAvailable: host.metrics?.driGpuAvailable, lastSeenAt: host.lastSeenAt,
  };
}

export interface NodeOccupant {
  slotIndex: number;
  sessionId: string;
  state: SessionStatus;
  startedAt: string | null;
  ownerId: string;
  ownerName: string;
  profileName: string;
}

export interface AgentBundleInfo {
  version: string;
  filename: string;
  sha256: string;
  sizeBytes: number;
}

export interface NodeSettingsInput {
  displayName: string | null;
  slotMode: 'manual' | 'dynamic';
  manualSlots: number;
  slotCpu: number;
  slotMemoryMb: number;
  disabled: boolean;
}

export interface AgentCredential {
  hostId: string;
  createdAt: string;
  name?: string;
  status?: string;
  lastSeenAt?: string | null;
  source?: 'environment' | 'registered';
  canRevoke?: boolean;
}

export const hostsApi = {
  removeHost: (id: string, unassignBuilder = false) => apiRequest<{ ok: true }>(
    '/admin/hosts/' + encodeURIComponent(id) + (unassignBuilder ? '?unassignBuilder=true' : ''), { method: 'DELETE' }),
  async hosts(signal?: AbortSignal): Promise<Host[]> {
    const result = await apiRequest<{ hosts: HostPayload[] }>('/hosts', { signal });
    return result.hosts.map(hostFromPayload);
  },
  sanitizeDevice: (hostId: string, kind: DeviceKind, deviceId: string) =>
    apiRequest<{ clean: boolean }>('/admin/hosts/' + encodeURIComponent(hostId) + '/devices/sanitize', { method: 'POST', body: jsonBody({ kind, deviceId }) }),
  async updateHostSettings(id: string, settings: Partial<NodeSettingsInput>): Promise<{ host: Host; policyError: string | null }> {
    const result = await apiRequest<{ host: HostPayload; policyError: string | null }>('/admin/hosts/' + encodeURIComponent(id) + '/settings', { method: 'PATCH', body: jsonBody(settings) });
    return { host: hostFromPayload(result.host), policyError: result.policyError };
  },
  async hostOccupants(id: string, signal?: AbortSignal): Promise<NodeOccupant[]> {
    const result = await apiRequest<{ occupants: NodeOccupant[] }>(`/admin/hosts/${encodeURIComponent(id)}/slots`, { signal });
    return result.occupants;
  },
  async agentBundleInfo(): Promise<AgentBundleInfo> {
    return apiRequest<AgentBundleInfo>('/downloads/agent/info');
  },
  async agents(): Promise<AgentCredential[]> {
    const result = await apiRequest<{ agents: AgentCredential[] }>('/admin/agents');
    return result.agents;
  },
  createAgent: (hostId?: string) => apiRequest<{ token: string; agent: AgentCredential }>('/admin/agents', { method: 'POST', body: jsonBody(hostId === undefined ? {} : { hostId }) }),
  revokeAgent: (hostId: string) => apiRequest<void>(`/admin/agents/${encodeURIComponent(hostId)}`, { method: 'DELETE' }),
};
