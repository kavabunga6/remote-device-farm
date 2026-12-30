import { cacheReferenceKey } from '../../shared/image-cache-references.mjs';
import type { RegistryInventory, StoredImage } from './image-maintenance-client.js';
import type { Rollback } from './image-rollback.js';
import { registryUseKey, type ImageUse, type ManagedImage } from './image-retention.js';

export type CacheImage = {
  id: string; tags: string[]; digests: string[]; sizeBytes: number; package: string | null;
  parentId?: string; intermediate?: boolean; addedBytes?: number; dependentIds?: string[];
  tagRemoval?: { tags: string[]; revision: string };
  removalRevision?: string;
  containerDetails?: { id: string; name: string | null; running: boolean; sharedXorg: boolean; workload?: 'emulator' | 'image-validation' | 'read-ahead' }[];
  firstSeenAt: string; lastUsedAt: string | null; containers: string[]; blockers: string[]; uses?: ImageUse[];
};

// Index positions, not just IDs. A host can have several prewarms with the
// same ID. Preserve their order for the signed preview, even across aliases.
function indexUses(refs: ImageUse[], keys: (image: string) => string[]) {
  const groups = new Map<string, number[]>();
  refs.forEach(({ image }, position) => {
    for (const key of keys(image)) {
      const bucket = groups.get(key);
      if (bucket) bucket.push(position);
      else groups.set(key, [position]);
    }
  });
  return (aliases: string[]) => {
    const positions = new Set<number>();
    for (const alias of aliases) {
      for (const position of groups.get(alias) ?? []) positions.add(position);
    }
    return [...positions].sort((a, b) => {
      const left = refs[a]!, right = refs[b]!;
      return (left.kind + left.id).localeCompare(right.kind + right.id) || a - b;
    }).map(index => refs[index]!);
  };
}

// A child remains protected whenever any surviving parent references it.
export function referencedChildren(items: StoredImage[], removing?: Set<string>) {
  const children = new Set<string>();
  for (const item of items) {
    if (removing?.has(item.digest)) continue;
    for (const child of item.children) if (child !== item.digest) children.add(child);
  }
  return children;
}

export function registryItems(inventory: RegistryInventory, repository: string, refs: ImageUse[],
  known: Set<string>, shared: boolean, options?: Map<string, Rollback>): ManagedImage[] {
  const findUses = indexUses(refs, image => {
    const key = registryUseKey(image, repository);
    return key === undefined ? [] : [key];
  });
  const children = referencedChildren(inventory.items);
  return inventory.items.map(item => {
    const uses = findUses(['@' + item.digest, ...item.tags.map(tag => ':' + tag)]);
    const blockers = new Set<string>();
    for (const { kind } of uses) {
      if (kind === 'session' || kind === 'queue' || kind === 'device' || kind === 'prewarm') blockers.add(kind);
    }
    if (children.has(item.digest)) blockers.add('index');
    if (shared) blockers.add('sharedRegistry');
    return {
      ...(options?.has(item.digest) ? { rollback: options.get(item.digest) } : {}),
      ...item, known: known.has(item.digest), uses, blockers: [...blockers],
    };
  }).sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? '') || a.digest.localeCompare(b.digest));
}

// The node cache accepts exact Docker references as well as immutable
// digests across mirrors. It must keep all blockers reported by the node.
export function attachCacheUses(items: CacheImage[], refs: ImageUse[]) {
  const findUses = indexUses(refs, ref => {
    const key = 'ref:' + cacheReferenceKey(ref);
    return ref.includes('@') ? [key, 'pin:' + ref.split('@')[1]] : [key];
  });
  for (const item of items) {
    // The containerd image store can use the manifest digest as its local ID
    // and can report digest references in RepoTags instead of RepoDigests.
    const keys = ['ref:' + item.id, 'pin:' + item.id];
    for (const alias of [...item.tags, ...item.digests]) {
      keys.push('ref:' + cacheReferenceKey(alias));
      if (alias.includes('@')) keys.push('pin:' + alias.split('@')[1]);
    }
    item.uses = findUses(keys);
    if (item.uses.length && !item.blockers.includes('reference')) item.blockers.push('reference');
  }
}
