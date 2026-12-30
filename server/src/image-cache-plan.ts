import { attachCacheUses, type CacheImage } from './image-inventory.js';
import { validDigest, type ImageUse } from './image-retention.js';

const strings = (values: unknown): values is string[] => Array.isArray(values) && values.length <= 1_000 &&
  values.every(value => typeof value === 'string' && value.length <= 512);

function validItem(item: CacheImage) {
  if (!item || !validDigest(item.id) || !Number.isSafeInteger(item.sizeBytes) || item.sizeBytes < 0 ||
    !Number.isFinite(Date.parse(item.firstSeenAt)) || (item.lastUsedAt !== null && !Number.isFinite(Date.parse(item.lastUsedAt))) ||
    ![item.blockers, item.tags, item.digests, item.containers].every(strings) ||
    (item.package !== null && (typeof item.package !== 'string' || item.package.length > 512)) ||
    (item.parentId !== undefined && (!validDigest(item.parentId) || item.parentId === item.id))) return false;
  const capability = item.tagRemoval;
  if (item.removalRevision !== undefined &&
    (typeof item.removalRevision !== 'string' || !/^[a-f0-9]{64}$/.test(item.removalRevision))) return false;
  if (capability !== undefined) {
    if (!capability || typeof capability.revision !== 'string' || !/^[a-f0-9]{64}$/.test(capability.revision)
      || !strings(capability.tags) || !capability.tags.length) return false;
    const available = new Set(item.tags);
    if (!capability.tags.every(ref => available.delete(ref) && !ref.includes('@'))) return false;
  }
  const details = item.containerDetails;
  if (details === undefined) return true;
  if (!Array.isArray(details) || details.length !== item.containers.length) return false;
  const ids = new Set(item.containers);
  return details.every(entry => entry && ids.delete(entry.id) && typeof entry.running === 'boolean' &&
    (entry.workload === undefined || (!entry.sharedXorg && ['emulator', 'image-validation', 'read-ahead'].includes(entry.workload))) &&
    typeof entry.sharedXorg === 'boolean' && (entry.name === null || (typeof entry.name === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,254}$/.test(entry.name))));
}

// Only the agent can identify a hidden Docker parent. Older agents return visible items only.
export function readCacheInventory(reply: { items?: unknown; intermediates?: unknown } | null, refs: ImageUse[]) {
  const items = reply?.items;
  const intermediates = reply?.intermediates === undefined ? [] : reply.intermediates;
  if (!Array.isArray(items) || !Array.isArray(intermediates) || items.length + intermediates.length > 10_000) return null;
  const rows: CacheImage[] = [...items, ...intermediates];
  if (!rows.every(validItem) || new Set(rows.map(item => item.id)).size !== rows.length) return null;
  const all = rows.map(item => ({ ...item, blockers: [...item.blockers] }));
  attachCacheUses(all, refs);
  for (const item of all) {
    if (item.containers.length && !item.blockers.includes('container')) item.blockers.push('container');
    if (item.blockers.length !== 1 || item.blockers[0] !== 'foreignAlias') delete item.tagRemoval;
    delete item.intermediate;
    delete item.dependentIds;
    delete item.addedBytes;
  }
  const byId = new Map(all.map(item => [item.id, item]));
  for (const item of all) {
    const parent = item.parentId && byId.get(item.parentId);
    if (parent && item.sizeBytes >= parent.sizeBytes) item.addedBytes = item.sizeBytes - parent.sizeBytes;
  }
  return { items: all.slice(0, items.length), intermediates: all.slice(items.length) };
}

function ordered(item: CacheImage): CacheImage {
  return {
    ...item, tags: [...item.tags].sort(), digests: [...item.digests].sort(),
    containers: [...item.containers].sort(), blockers: [...item.blockers].sort(),
    ...(item.containerDetails && { containerDetails: [...item.containerDetails].sort((a, b) => a.id.localeCompare(b.id)) }),
  };
}

// A parent becomes a candidate only after ALL children have entered the plan.
// Never cross a tag, package boundary, protected reference or an unselected branch.
// The worklist is bounded, deterministic and visited in child-before-parent order.
export function cacheRemovalOrder(
  visible: CacheImage[], hidden: CacheImage[], selected: Set<string>, olderThan?: number,
) {
  const requested = visible.filter(item => selected.has(item.id));
  if (requested.length !== selected.size || requested.some(item => item.blockers.length)) return requested.map(ordered);

  const candidates = new Map(requested.map(item => [item.id, item]));
  for (const item of hidden) {
    if (item.blockers.length || !item.package || item.tags.length || item.digests.length || item.containers.length) continue;
    if (olderThan !== undefined && Date.parse(item.lastUsedAt ?? item.firstSeenAt) >= olderThan) continue;
    candidates.set(item.id, item);
  }
  const children = new Map<string, Set<string>>();
  for (const child of [...visible, ...hidden]) {
    const id = child.parentId;
    if (!id) continue;
    const parent = candidates.get(id);
    if (!parent) continue;
    if (!selected.has(id) && child.package !== parent.package) candidates.delete(id);
    if (!children.has(id)) children.set(id, new Set());
    children.get(id)!.add(child.id);
  }

  // A named parent can be visible at the same time as its descendants. Schedule
  // those descendants first, reserving room for every explicitly selected ID.
  const result = requested.filter(item => !children.has(item.id)).map(ordered);
  let room = 100 - requested.length;
  for (const child of result) {
    const id = child.parentId;
    if (!id) continue;
    const parent = candidates.get(id);
    const pending = children.get(id);
    if (!parent || !pending?.delete(child.id) || pending.size) continue;
    if (selected.has(id)) result.push(ordered(parent));
    else if (room > 0) {
      result.push({ ...ordered(parent), intermediate: true });
      room--;
    }
  }

  // A retention run can skip retained branches. A manual selection must account
  // for every ID and explain why a selected parent cannot be removed.
  if (olderThan === undefined) {
    const scheduled = new Set(result.map(item => item.id));
    for (const item of requested) if (!scheduled.has(item.id)) {
      result.push({ ...ordered(item), blockers: ['cacheChild'], dependentIds: [...(children.get(item.id) ?? [])].sort() });
    }
  }
  return result;
}
