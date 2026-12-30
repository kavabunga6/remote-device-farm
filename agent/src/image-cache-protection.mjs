import { createHash } from 'node:crypto';
import { isNamedImageTag } from './config.mjs';
import { cacheReferenceKey, farmCacheReference } from './generated/image-cache-references.mjs';

export const ordered = refs => [...new Set(refs)].sort();

export const cacheRevision = item => createHash('sha256').update(JSON.stringify([
  item.id, ordered(item.tags), ordered(item.digests),
])).digest('hex');

// Only a manually confirmed extra name may be detached. Do not expose a
// general-purpose remove-by-name API for an agent on a shared Docker host.
export function tagRemoval(item) {
  if (item.blockers.length !== 1 || item.blockers[0] !== 'foreignAlias' || item.containers.length) return;
  const foreign = [...item.tags, ...item.digests].some(ref => !farmCacheReference(ref));
  const tags = ordered(item.tags.filter(ref => isNamedImageTag(ref) && (!foreign || !farmCacheReference(ref))));
  if (!tags.length) return;
  return { tags, revision: cacheRevision(item) };
}

export function protectedImages(refs) {
  const exact = new Set(refs.map(cacheReferenceKey));
  const pinned = new Set(refs.filter(ref => ref.includes('@')).map(ref => ref.split('@')[1]));
  return (id, aliases) => exact.has(id) || pinned.has(id)
    || aliases.some(ref => exact.has(cacheReferenceKey(ref)) || (ref.includes('@') && pinned.has(ref.split('@')[1])));
}
