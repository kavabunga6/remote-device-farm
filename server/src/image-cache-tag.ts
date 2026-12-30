import { randomUUID } from 'node:crypto';
import { retainedCacheReferences } from '../../shared/image-cache-references.mjs';
import { CACHE_CLEANUP_RPC_MS, CACHE_CLEANUP_TIMEOUT_MS } from '../../shared/image-cleanup-timeouts.mjs';
import type { AgentHub } from './agent.js';
import { ApiError, isUuid } from './http-common.js';
import { attachCacheUses, type CacheImage } from './image-inventory.js';
import { planToken, validDigest, type ImageUse } from './image-retention.js';
import { uiMessage } from './messages.js';

const fail = (code: string, status = 409) => new ApiError(status, code, uiMessage('images.error.' + code));

// This is an idempotency key and a fingerprint of a preview, not a grant.
// The cleanup job primary key consumes the nonce exactly once across brokers.
// Workers recheck the stored inventory fingerprint, not the user-facing TTL.
const confirmationLifetime = 10 * 60_000;
const confirmationHash = (nonce: string, issued: number, actor: string, fingerprint: string) =>
  planToken('cache:confirm-untag', [nonce, issued, actor, fingerprint]);

export function tagConfirmation(fingerprint: string, actor: string, issued = Date.now()) {
  const nonce = randomUUID();
  return [nonce, issued, confirmationHash(nonce, issued, actor, fingerprint)].join('.');
}

export function tagJobId(value: unknown, fingerprint: string, actor: string, now = Date.now()) {
  if (typeof value !== 'string' || value.length > 128) throw fail('changed');
  const [nonce, timestamp, hash, extra] = value.split('.');
  const issued = Number(timestamp);
  if (!nonce || !isUuid(nonce) || extra !== undefined || !Number.isSafeInteger(issued) ||
    issued > now || now - issued >= confirmationLifetime || hash !== confirmationHash(nonce, issued, actor, fingerprint)) {
    throw fail('changed');
  }
  return nonce;
}

// Never infer permission to untag from ordinary delete or retention plans.
// An older agent reports no tagRemoval capability, so it cannot be targeted.
export function cacheTagRequest(input: Record<string, unknown>) {
  const { hostId, ids, tag } = input;
  if (input.scope !== 'cache' || typeof hostId !== 'string' || !hostId || hostId.length > 200 ||
    !Array.isArray(ids) || ids.length !== 1 || !validDigest(ids[0]) || input.digests !== undefined ||
    input.removeProfiles !== undefined || typeof tag !== 'string' || tag.length > 384 ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]*:[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/.test(tag) ||
    tag.includes('..') || tag.includes('//') || tag.startsWith('sha256:')) throw fail('invalid', 400);
  return { hostId, id: ids[0], tag };
}

function checkedTarget(item: CacheImage, tag: string) {
  if (!item.tags.includes(tag)) throw fail('changed');
  if (item.containers.length || item.uses?.length || item.blockers.length !== 1 ||
    item.blockers[0] !== 'foreignAlias' || !item.tagRemoval?.tags.includes(tag)) throw fail('protected');
  return { id: item.id, tag, revision: item.tagRemoval.revision };
}

export function previewCacheTag(request: ReturnType<typeof cacheTagRequest>, inventory: CacheImage[]) {
  const { hostId, id, tag } = request;
  const item = inventory.find(row => row.id === id);
  if (!item) throw fail('changed');
  const target = checkedTarget(item, tag);
  const token = planToken('cache:untag', {
    hostId, target, tags: [...item.tags].sort(), digests: [...item.digests].sort(), firstSeenAt: item.firstSeenAt,
  });
  return { scope: 'cache' as const, action: 'untag' as const, hostId, ids: [id], tag, token, items: [item], blocked: false };
}

export async function executeCacheTag(hub: Pick<AgentHub, 'command'>, hostId: string, item: CacheImage, tag: string, refs: ImageUse[]) {
  attachCacheUses([item], refs);
  const target = checkedTarget(item, tag);
  const reply = await hub.command(hostId, hostId, 'image-cache-untag', {
    target, protectedRefs: [...new Set(refs.map(ref => ref.image))], timeoutMs: CACHE_CLEANUP_TIMEOUT_MS,
  }, CACHE_CLEANUP_RPC_MS).catch(() => null);
  if (reply?.status === 'protected' || reply?.status === 'changed') throw fail(reply.status);
  if (reply?.status !== 'ok' || reply.id !== item.id || reply.tag !== tag || typeof reply.removed !== 'boolean'
    || (reply.removed && retainedCacheReferences(item, tag).length)) {
    throw fail('tagUnconfirmed');
  }
  return { untagged: true, removed: reply.removed ? [item.id] : [], failed: [] as string[] };
}
