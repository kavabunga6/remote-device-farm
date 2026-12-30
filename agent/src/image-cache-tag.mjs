import { isNamedImageTag } from './config.mjs';
import { cacheReferenceKey, retainedCacheReferences } from './generated/image-cache-references.mjs';
import { confirmCacheRemoval } from './image-cache-inventory.mjs';
import { ordered, protectedImages } from './image-cache-protection.mjs';

export function validateTagTarget(target) {
  if (!target || typeof target !== 'object' || Array.isArray(target) || Object.keys(target).length !== 3 ||
    typeof target.id !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(target.id) ||
    !isNamedImageTag(target.tag) || typeof target.revision !== 'string' || !/^[a-f0-9]{64}$/.test(target.revision)) {
    throw new Error('image_cache_invalid');
  }
}

function sameTags(inspected, expected) {
  return Array.isArray(inspected) && JSON.stringify(ordered(inspected)) === JSON.stringify(ordered(expected));
}

export async function removeCacheTag(cache, target, protectedRefs, signal, expiresAt) {
  validateTagTarget(target);
  const { tag, id, revision } = target;
  const remaining = () => {
    signal.throwIfAborted();
    const ms = Math.ceil(expiresAt - performance.now());
    if (ms <= 0) throw new Error('image_cache_timeout');
    return ms;
  };
  const readMs = () => Math.min(remaining(), 15 * 60_000);
  const path = ref => '/images/' + encodeURIComponent(ref);
  const inspect = async ref => {
    try {
      const row = await cache.docker.request('GET', path(ref) + '/json', undefined, { signal, timeoutMs: readMs() });
      if (!row?.Id) throw new Error('image_cache_unconfirmed');
      return row;
    } catch (error) {
      if (error.statusCode === 404) return null;
      throw error;
    }
  };

  const current = (await cache.list(protectedRefs, signal, readMs(), false)).items.find(item => item.id === id);
  if (!current || !current.tags.includes(tag)) return { status: 'changed' };
  if (!current.tagRemoval?.tags.includes(tag)) return { status: 'protected' };
  if (revision !== current.tagRemoval.revision) return { status: 'changed' };
  const keep = retainedCacheReferences(current, tag);
  // Resolve the exact tag as the final read under the agent's admission lock.
  // Docker's list and inspect APIs can report different inferred RepoDigests.
  const before = await inspect(tag);
  if (before?.Id !== id || before.Config?.Labels?.['remote-device-farm.contract'] !== 'emulator-v1'
    || !sameTags(before.RepoTags, current.tags)) return { status: 'changed' };
  const pins = before.RepoDigests ?? [];
  if (!Array.isArray(pins) || pins.some(ref => typeof ref !== 'string')) throw new Error('image_cache_unconfirmed');
  if (protectedImages(protectedRefs)(id, [...before.RepoTags, ...pins])) return { status: 'protected' };

  // No retries or fallback to deletion by ID. Keep the lock until Docker has
  // actually replied, even if the requesting broker is already disconnected.
  const receipt = await cache.docker.request('DELETE', path(tag) + '?force=false&noprune=true', undefined, { timeoutMs: remaining() });
  if (!Array.isArray(receipt) || !receipt.some(entry => typeof entry?.Untagged === 'string'
    && cacheReferenceKey(entry.Untagged) === cacheReferenceKey(tag))) throw new Error('image_cache_unconfirmed');
  if (await inspect(tag)) throw new Error('image_cache_unconfirmed');
  const after = await inspect(id);
  if (after) {
    const refs = new Set([...(after.RepoTags ?? []), ...(after.RepoDigests ?? [])]);
    if (after.Id !== id || refs.has(tag) || keep.some(ref => !refs.has(ref))) throw new Error('image_cache_unconfirmed');
  } else {
    if (keep.length) throw new Error('image_cache_unconfirmed');
    await confirmCacheRemoval(cache.docker, id, signal, readMs());
    delete cache.usage[id];
    cache.dirty = true;
    cache.flush();
  }
  return { status: 'ok', tag, id, removed: !after };
}
