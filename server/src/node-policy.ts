import { normalizeProviderStatuses } from './generated/device-contract.js';
import { uiMessage } from './messages.js';
import { ApiError } from './http-common.js';

export const MAX_NODE_SLOTS = 128;
export type SlotMode = 'manual' | 'dynamic';
export type NodePolicy = { revision: number; slots: number; slotCpu: number; slotMemoryMb: number };

type HostRow = Record<string, unknown>;

function boundedInteger(value: unknown, min: number, max: number): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max ? value : null;
}

// The agent reserves whole logical CPUs, rounded up. An explicit zero from
// a bounded daemon disables dynamic slots but is not a measured CPU count.
function cpuAfterReserve(metrics: HostRow, dynamic = false): number | null {
  const reported = boundedInteger(metrics.cpuCores, 1, 4096);
  const ceiling = boundedInteger(metrics.cpuAllocatableCores, 1, 4096);
  if (dynamic && metrics.cpuAllocatableCores != null && ceiling === null) return 0;
  const cpu = reported && ceiling ? Math.min(reported, ceiling) : reported ?? ceiling;
  return cpu === null ? null : cpu - Math.max(1, Math.ceil(cpu * 0.2));
}

export function emulatorCpuBudget(row: HostRow): number | null {
  const providers = normalizeProviderStatuses(row.provider_status);
  // Agents predating provider reports can still run emulators.
  if (providers.length && !providers.some(provider => provider.kind === 'emulator')) return null;
  return cpuAfterReserve((row.metrics ?? {}) as HostRow, row.slot_mode === 'dynamic');
}

// Both the host list and admission use the frozen launch allocation. Older
// sessions without a CPU override use the profile's limit.
export const allocatedCpuSql = `SELECT COALESCE(SUM(
    CASE WHEN (s.launch_options->>'cpu') ~ '^([1-9]|1[0-6])$' THEN (s.launch_options->>'cpu')::integer ELSE p.cpu END
  ),0)
  FROM sessions s JOIN profiles p ON p.id=s.profile_id
  WHERE s.device_kind='emulator' AND s.state IN ('starting','running','stopping')`;

export function assertEmulatorCpu(row: HostRow, requested: number, allocated = 0): void {
  const budget = emulatorCpuBudget(row);
  if (budget === null) return;
  if (requested > budget) {
    throw new ApiError(409, 'host_cpu_exceeded', uiMessage('api.host_cpu_exceeded', { p0: budget }, 'en'));
  }
  const available = Math.max(0, budget - allocated);
  if (requested > available) {
    throw new ApiError(409, 'no_free_slots', uiMessage('api.host_cpu_busy', { p0: available }, 'en'));
  }
}

export function parseNodeSettings(input: Record<string, unknown>, current: HostRow) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => !['displayName', 'slotMode', 'manualSlots', 'slotCpu', 'slotMemoryMb', 'disabled'].includes(key))) {
    throw new ApiError(400, 'invalid_node_settings', uiMessage('ui.87e5d1d05b5c', {}, 'en'));
  }
  const displayName = input.displayName === undefined ? current.display_name : input.displayName;
  const mode = input.slotMode === undefined ? current.slot_mode : input.slotMode;
  const manualSlots = boundedInteger(input.manualSlots === undefined ? current.manual_slots : input.manualSlots, 0, MAX_NODE_SLOTS);
  const slotCpu = boundedInteger(input.slotCpu === undefined ? current.slot_cpu : input.slotCpu, 1, 16);
  const slotMemoryMb = boundedInteger(input.slotMemoryMb === undefined ? current.slot_memory_mb : input.slotMemoryMb, 1024, 65536);
  const disabled = input.disabled === undefined ? current.disabled : input.disabled;
  if ((displayName !== null && (typeof displayName !== 'string' || displayName.trim().length > 120 ||
      /[\x00-\x1f\x7f]/.test(displayName))) ||
      (mode !== 'manual' && mode !== 'dynamic') || manualSlots === null || slotCpu === null ||
      slotMemoryMb === null || typeof disabled !== 'boolean') {
    throw new ApiError(400, 'invalid_node_settings', uiMessage('ui.87e5d1d05b5c', {}, 'en'));
  }
  if (slotCpu !== current.slot_cpu) assertEmulatorCpu({ ...current, slot_mode: mode }, slotCpu);
  return { displayName: typeof displayName === 'string' ? displayName.trim() || null : null,
    slotMode: mode as SlotMode, manualSlots, slotCpu, slotMemoryMb, disabled };
}

// A v1 policy agent without a reported limit accepts at most 32 slots.
export function nodeSlotLimit(row: HostRow, dynamic: boolean): number {
  const metrics = row.metrics as HostRow | undefined;
  const maximum = boundedInteger(metrics?.maxNodeSlots, 1, MAX_NODE_SLOTS) ?? 32;
  return dynamic ? Math.min(maximum, boundedInteger(metrics?.dynamicSlotLimit, 1, MAX_NODE_SLOTS) ?? 32) : maximum;
}

export function desiredNodePolicy(row: HostRow): NodePolicy {
  const slotCpu = boundedInteger(row.slot_cpu, 1, 16) ?? 4;
  const slotMemoryMb = boundedInteger(row.slot_memory_mb, 1024, 65536) ?? 4096;
  let slots = 0;
  if (row.disabled !== true && row.removed_at == null) {
    if (row.slot_mode === 'dynamic') {
      const metrics = (row.metrics && typeof row.metrics === 'object' ? row.metrics : {}) as Record<string, unknown>;
      const cpuForFarm = cpuAfterReserve(metrics, true) ?? 0;
      const memoryMb = boundedInteger(metrics.memoryAllocatableMb ?? metrics.memoryTotalMb, 1024, 1_000_000_000) ?? 0;
      const memoryForFarm = Math.max(0, memoryMb - Math.ceil(memoryMb * 0.2));
      slots = Math.min(Math.floor(cpuForFarm / slotCpu), Math.floor(memoryForFarm / slotMemoryMb), nodeSlotLimit(row, true));
    } else slots = Math.min(boundedInteger(row.manual_slots, 0, MAX_NODE_SLOTS) ?? 1, nodeSlotLimit(row, false));
  }
  return { revision: boundedInteger(row.policy_revision, 0, 1_000_000_000) ?? 0,
    slots, slotCpu, slotMemoryMb };
}

export function assertProfileFitsNode(row: HostRow, profile: HostRow): void {
  const policy = desiredNodePolicy(row);
  if (Number(profile.cpu) > policy.slotCpu || Number(profile.memory_mb) > policy.slotMemoryMb) {
    throw new ApiError(409, 'profile_exceeds_node_slot', uiMessage('ui.2782688df570', {}, 'en'));
  }
}
