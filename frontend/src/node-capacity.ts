import { availableSlots, HOST_HEARTBEAT_MS } from './host-availability';
import { t } from './i18n';
import type { Host, NodeSettingsInput, Profile } from './api';

const boundedInteger = (value: unknown, min: number, max: number) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max ? value : null;

const afterReserve = (cpu: number) => Math.max(0, cpu - Math.max(1, Math.ceil(cpu * .2)));

function cpuTotal(host: Host, dynamic: boolean) {
  const cores = boundedInteger(host.cpuCores, 1, 4096);
  const allocatable = boundedInteger(host.cpuAllocatableCores, 1, 4096);
  if (dynamic && host.cpuAllocatableCores != null && allocatable === null) return 0;
  return cores && allocatable ? Math.min(cores, allocatable) : allocatable ?? cores;
}

// Use the server's admission budget when available. Older inventories only
// report totals. Missing telemetry must not turn a working node into a zero.
export function emulatorCpu(host: Host, mode = host.slotMode) {
  if (host.cpuBudget === null || (host.providers?.length && !host.providers.some(p => p.kind === 'emulator'))) return null;
  const total = cpuTotal(host, mode === 'dynamic');
  const published = mode === host.slotMode ? boundedInteger(host.cpuBudget, 0, 4096) : null;
  const budget = published ?? (total === null ? null : afterReserve(total));
  if (budget === null) return null;
  const used = boundedInteger(host.allocatedCpu, 0, 65536);
  return { total, budget, used, free: Math.max(0, budget - (used ?? 0)) };
}

export function cpuCapacityLabel(cpu: NonNullable<ReturnType<typeof emulatorCpu>>) {
  const { total, budget, used, free } = cpu;
  const summary = total && afterReserve(total) === budget
    ? t('cpu.capacity', { total, reserved: total - budget, budget })
    : t('cpu.budget', { budget });
  return used ? summary + ' ' + t('cpu.free', { used, free }) : summary;
}

export function nodeSlotLimit(host: Host, dynamic: boolean) {
  const maximum = boundedInteger(host.maxNodeSlots, 1, 128) ?? 32;
  return dynamic ? Math.min(maximum, boundedInteger(host.dynamicSlotLimit, 1, 128) ?? 32) : maximum;
}

export function previewNodeCapacity(host: Host, settings: Partial<NodeSettingsInput>, now = Date.now()) {
  // Mirrors desiredNodePolicy on the server. Use total allocatable capacity,
  // not the changing free memory figure; existing sessions are never evicted.
  const dynamic = (settings.slotMode ?? host.slotMode) === 'dynamic';
  const cpu = cpuTotal(host, dynamic) ?? 0;
  const memoryMb = boundedInteger(host.memoryAllocatableMb ?? host.memoryMb, 1024, 1_000_000_000) ?? 0;
  const cpuBudget = afterReserve(cpu);
  const memoryBudgetMb = Math.max(0, memoryMb - Math.ceil(memoryMb * .2));
  const slotCpu = boundedInteger(settings.slotCpu ?? host.slotCpu, 1, 16);
  const slotMemoryMb = boundedInteger(settings.slotMemoryMb ?? host.slotMemoryMb, 1024, 65536);
  const manualSlots = boundedInteger(settings.manualSlots ?? host.manualSlots, 0, nodeSlotLimit(host, false));
  if (slotCpu === null || slotMemoryMb === null || (!dynamic && manualSlots === null)) return null;
  const cpuSlots = Math.floor(cpuBudget / slotCpu);
  const memorySlots = Math.floor(memoryBudgetMb / slotMemoryMb);
  const cap = nodeSlotLimit(host, true);
  let slots = dynamic ? Math.min(cpuSlots, memorySlots, cap) : manualSlots!;
  const limit: string[] = dynamic
    ? [...(cpuSlots <= Math.min(memorySlots, cap) ? ['CPU'] : []),
      ...(memorySlots <= Math.min(cpuSlots, cap) ? [t('ui.63e0c823d377')] : []),
      ...(cap <= Math.min(cpuSlots, memorySlots) ? [t('ui.06bc36ec9298', { p0: cap })] : [])]
    : [t('ui.79915b2878e8')];
  // Legacy agents cannot grow beyond their reported capacity or stored slot cap.
  if (!host.policySupported) {
    const cap = Math.max(0, Math.min(host.reportedSlots, host.slotCap ?? host.reportedSlots));
    if (cap < slots) limit.push(t('ui.e25fbadadc9a'));
    slots = Math.min(slots, cap);
  }
  const disabled = settings.disabled ?? host.disabled;
  // A manual slot is a ceiling. The broker charges actual profile CPU, so a
  // full-load warning must never reduce the configured slot count.
  const budget = !dynamic && slots > 0 ? emulatorCpu(host, 'manual')?.budget : undefined;
  const cpuShortfall = budget != null && slots * slotCpu > budget
    ? { required: slots * slotCpu, budget, perSlot: Math.floor(budget / slots) }
    : null;
  return { slots: disabled ? 0 : slots, capacity: slots, cpuBudget, memoryBudgetMb, cpuShortfall,
    cpuSlots, memorySlots, limit, dynamic, disabled,
    free: availableSlots({ ...host, disabled, maxSessions: slots }, now) };
}

export function profilesExceedingSlot(profiles: Profile[], slotCpu: number, slotMemoryMb: number) {
  return profiles.filter(profile => profile.enabled !== false).flatMap(profile => {
    const reasons: string[] = [];
    if (profile.cpu != null && profile.cpu > slotCpu) reasons.push('CPU: ' + profile.cpu + ' > ' + slotCpu);
    if (profile.memoryMb != null && profile.memoryMb > slotMemoryMb) reasons.push(t('copy.node-capacity.7c4f5033', { p0: profile.memoryMb, p1: slotMemoryMb }));
    return reasons.length ? [{ profile, reasons }] : [];
  });
}

export function heartbeatAge(lastSeenAt: string | null | undefined, now = Date.now()) {
  const timestamp = lastSeenAt ? Date.parse(lastSeenAt) : NaN;
  if (!Number.isFinite(timestamp)) return { label: t('ui.ff5511447db5'), stale: true, timestamp: null };
  const seconds = Math.max(0, Math.floor((now - timestamp) / 1000));
  const label = seconds < 60 ? t('copy.node-capacity.db46f868', { p0: seconds }) : seconds < 3600 ? t('copy.node-capacity.618d1529', { p0: Math.floor(seconds / 60) }) : seconds < 86400 ? t('copy.node-capacity.8221ea8c', { p0: Math.floor(seconds / 3600) }) : t('copy.node-capacity.b4a581de', { p0: Math.floor(seconds / 86400) });
  return { label: seconds < 5 ? t('ui.5e8dcd6b1ed9') : t('node.respondedAgo', { p0: label }), stale: now - timestamp > HOST_HEARTBEAT_MS, timestamp };
}
