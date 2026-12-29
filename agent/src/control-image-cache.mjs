import { serializeAdmission } from './control-admission.mjs';
import { validateImage, validateRegistryAuth } from './config.mjs';
import { diagnostic } from './diagnostics.mjs';

export async function removeCachedImages(control, ids, protectedRefs, signal) {
  if (control.cacheCleanup || control.preparing.size || control.cachePulls || control.imageCheckFlight
    || control.images.hasActiveBuild()) {
    throw new Error('image_cache_busy');
  }
  const deadline = AbortSignal.timeout(50000);
  const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
  combined.throwIfAborted();
  const owner = {};
  control.cacheCleanup = owner;
  let abort;
  const cancelled = new Promise((_, reject) => {
    abort = () => reject(combined.reason);
    combined.addEventListener('abort', abort, { once: true });
  });
  let started = false;
  const release = () => { if (control.cacheCleanup === owner) control.cacheCleanup = false; };
  const work = serializeAdmission(control, async () => {
    combined.throwIfAborted();
    started = true;
    try { return await control.cache.remove(ids, protectedRefs, combined); }
    finally { release(); }
  });
  try { return await Promise.race([work, cancelled]); }
  finally {
    combined.removeEventListener('abort', abort);
    // A queued operation will see the abort before issuing a request. Once
    // started, the operation owns the lock until Docker has actually replied.
    if (!started) release();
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
