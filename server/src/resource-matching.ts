import type { ResourceSelector } from './resource-selector.js';

// Structural boundary: matching does not depend on how the catalogue is queried.
export type MatchResource = {
  id: string; kind: string; hostId: string; platform?: string; deviceId?: string;
  supportsLightweight?: boolean;
  profileId?: string; state: string; capabilities?: readonly string[];
  browserName?: string | null; browserVersion?: string | null; browserProfile?: string | null;
  osVersion?: string | null; model?: string | null; deviceType?: string | null;
};

const exactFields = ['platform', 'hostId', 'deviceId', 'profileId', 'browserName',
  'browserVersion', 'browserProfile', 'osVersion', 'model', 'deviceType'] as const;

export function matchesResource(selector: ResourceSelector, resource: MatchResource): boolean {
  if (selector.kind !== resource.kind) return false;
  if (selector.iosLightweight && !resource.supportsLightweight) return false;
  for (const field of exactFields) {
    if (selector[field] !== undefined && selector[field] !== resource[field]) return false;
  }
  return (selector.capabilities ?? []).every(capability => resource.capabilities?.includes(capability));
}

export function resourceKey(resource: MatchResource): string {
  // Inventory does not consume host_slots. Physical CPU/quota unification is future work.
  return JSON.stringify([resource.hostId, resource.kind, resource.kind === 'emulator' ? null : resource.deviceId ?? resource.id]);
}

export type PositionEntry = {
  id: string; hostId: string | null; resourceKind?: string;
  selector?: Partial<ResourceSelector>; resourceSelector?: Partial<ResourceSelector>;
};

function positionSelector(entry: PositionEntry): Partial<ResourceSelector> {
  return { kind: (entry.resourceKind ?? 'emulator') as ResourceSelector['kind'],
    ...(entry.hostId ? { hostId: entry.hostId } : {}), ...entry.selector, ...entry.resourceSelector };
}

// A relative contention count, not a unique position across partially overlapping pools.
export function queuePosition(waiting: PositionEntry[], entryId: string): number {
  const index = waiting.findIndex(entry => entry.id === entryId);
  if (index < 0) return 0;
  const mine = positionSelector(waiting[index]!);
  let position = 1;
  for (const entry of waiting.slice(0, index)) {
    const other = positionSelector(entry);
    if (mine.kind !== other.kind) continue;
    if (exactFields.some(field => mine[field] !== undefined && other[field] !== undefined && mine[field] !== other[field])) continue;
    position++;
  }
  return position;
}
