import { CACHE_CLEANUP_TIMEOUT_MS } from './generated/image-cleanup-timeouts.mjs';
import { removeCacheTag } from './image-cache-tag.mjs';
import { serializeAdmission } from './control-admission.mjs';
import { validateImage, validateRegistryAuth } from './config.mjs';
import { diagnostic } from './diagnostics.mjs';

export async function removeCachedImages(control, ids, protectedRefs, signal, timeoutMs = CACHE_CLEANUP_TIMEOUT_MS, untaggedOnly = false, revision) {
  return runCacheCleanup(control, signal, timeoutMs, (combined, expiresAt) =>
    control.cache.remove(ids, protectedRefs, combined, expiresAt, untaggedOnly, revision));
}

export async function untagCachedImage(control, target, protectedRefs, signal, timeoutMs) {
  return runCacheCleanup(control, signal, timeoutMs, (combined, expiresAt) =>
    removeCacheTag(control.cache, target, protectedRefs, combined, expiresAt));
}

async function runCacheCleanup(control, signal, timeoutMs, operation) {
  if (control.cacheCleanup || control.preparing.size || control.cachePulls || control.imageCheckFlight
    || control.images.hasActiveBuild()) {
    throw new Error('image_cache_busy');
  }
  signal?.throwIfAborted();
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > CACHE_CLEANUP_TIMEOUT_MS) throw new Error('image_cache_timeout');
  const expiresAt = performance.now() + timeoutMs;
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new Error('image_cache_timeout')), timeoutMs);
  timer.unref();
  const combined = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
  const owner = {};
  control.cacheCleanup = owner;
  let abort;
  const cancelled = new Promise((_, reject) => {
    abort = () => reject(combined.reason);
    combined.addEventListener('abort', abort, { once: true });
  });
  const release = () => { if (control.cacheCleanup === owner) control.cacheCleanup = false; };
  // Only serialize admission. The cache guard excludes starts, builds and pulls
  // until Docker replies, while node policy changes can still complete.
  const work = serializeAdmission(control, () => {
    combined.throwIfAborted();
    owner.done = operation(combined, expiresAt).finally(release);
    return owner;
  }).then(entry => entry.done);
  try { return await Promise.race([work, cancelled]); }
  finally {
    clearTimeout(timer);
    combined.removeEventListener('abort', abort);
    // A queued operation will see the abort before issuing a request. Once
    // started, the operation owns the lock until Docker has actually replied.
    if (!owner.done) release();
  }
}

export async function prewarmImage(control, image, auth, { signal } = {}) {
  if (control.cacheCleanup) throw new Error('image_cache_busy');
  const checked = validateImage(image, control.config.allowedPrefixes, control.config.trustedPrefixes ?? []);
  if (!/@sha256:[0-9a-f]{64}$/.test(checked)) throw new Error(diagnostic('agent-control.75deb7947f'));
  const credentials = validateRegistryAuth(auth);
  const deadline = AbortSignal.timeout(30 * 60_000);
  const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
  control.cachePulls++;
  const work = control.prewarmQueue.catch(() => {}).then(async () => {
    combined.throwIfAborted();
    await control.docker.ensureImage(checked, () => {}, { signal: combined, auth: credentials });
    await control.cache.touch(checked);
    if (control.config.readAhead) await control.readAhead(checked, combined);
    combined.throwIfAborted();
    return { image: checked, ready: true };
  });
  control.prewarmQueue = work.catch(() => {});
  return work.finally(() => { control.cachePulls--; });
}
