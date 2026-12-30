import type { PoolClient } from 'pg';
import type { AgentHub } from './agent.js';
import { CACHE_CLEANUP_TIMEOUT_MS, CACHE_CLEANUP_RPC_MS } from '../../shared/image-cleanup-timeouts.mjs';
import { attachCacheUses, type CacheImage } from './image-inventory.js';
import type { ImageUse } from './image-retention.js';

// A batch may take hours. Refresh server references before each image and
// checkpoint confirmed replies so a broker restart never needs to replay a DELETE.
export async function removeCacheBatch(
  client: PoolClient, hub: Pick<AgentHub, 'command'>, jobId: string, hostId: string,
  items: CacheImage[], references: () => Promise<ImageUse[]>,
) {
  const started = performance.now();
  const result = { removed: [] as string[], failed: [] as string[] };
  const retainedParents = new Set<string>();
  for (const [index, item] of items.entries()) {
    const refs = await references();
    attachCacheUses([item], refs);
    const elapsed = Math.floor(performance.now() - started);
    if (elapsed >= CACHE_CLEANUP_TIMEOUT_MS) throw new Error('image_cache_timeout');
    if (item.blockers.length || retainedParents.has(item.id)) {
      result.failed.push(item.id);
      // A late reference on a child also keeps its entire parent chain.
      if (item.parentId) retainedParents.add(item.parentId);
    } else {
      // Older providers forward only 'ids'. Never send that field alongside a
      // constraint that could be silently dropped during a rolling upgrade.
      const target = !item.tags.length && !item.digests.length ? { untaggedIds: [item.id] }
        : item.removalRevision ? { approved: { id: item.id, revision: item.removalRevision } } : { ids: [item.id] };
      const { removed, failed } = await hub.command(hostId, hostId, 'image-cache-remove', {
        ...target,
        protectedRefs: [...new Set(refs.map(ref => ref.image))],
        timeoutMs: CACHE_CLEANUP_TIMEOUT_MS - elapsed,
      }, CACHE_CLEANUP_RPC_MS - elapsed);
      // A missing, foreign or duplicated ID is never confirmation.
      if (!Array.isArray(removed) || !Array.isArray(failed) || removed.length + failed.length !== 1
        || (removed[0] ?? failed[0]) !== item.id) throw new Error('image_cache_unconfirmed');
      if (failed.length) {
        // A Docker transport failure can leave the last operation unconfirmed.
        result.failed.push(...items.slice(index).map(entry => entry.id));
        break;
      }
      result.removed.push(item.id);
    }
    if (index + 1 < items.length) {
      const checkpoint = await client.query("UPDATE image_cleanup_jobs SET result=$2,updated_at=now() WHERE id=$1 AND state='running'",
        [jobId, JSON.stringify(result)]);
      if (checkpoint.rowCount !== 1) throw new Error('image_cache_interrupted');
    }
  }
  return result;
}
