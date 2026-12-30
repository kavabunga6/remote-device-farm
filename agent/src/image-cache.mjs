import { CACHE_CLEANUP_TIMEOUT_MS, CACHE_LIST_DOCKER_MS } from './generated/image-cleanup-timeouts.mjs';
import { diagnostic } from './diagnostics.mjs';
import { mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';

const CLEANUP_INVENTORY_MS = 15 * 60_000;
const CACHE_IMAGES_PATH = '/images/json?all=false&filters=' + encodeURIComponent(JSON.stringify({
  label: ['remote-device-farm.contract=emulator-v1'],
}));
const ID = /^sha256:[a-f0-9]{64}$/;
const owned = image => image.Labels?.['remote-device-farm.contract'] === 'emulator-v1';

function indexContainers(containers) {
  const index = new Map();
  for (const { ImageID, Id } of containers) {
    if (!index.has(ImageID)) index.set(ImageID, []);
    index.get(ImageID).push(Id);
  }
  return index;
}

function protectedImages(refs) {
  const exact = new Set(refs);
  const pinned = new Set(refs.filter(ref => ref.includes('@')).map(ref => ref.split('@')[1]));
  return (id, tags, digests) => exact.has(id) || tags.some(tag => exact.has(tag))
    || digests.some(ref => exact.has(ref) || pinned.has(ref.split('@')[1]));
}

export class ImageCache {
  dirty = false;

  constructor(docker, directory, now = () => Date.now()) {
    this.docker = docker; this.now = now; this.file = directory ? join(directory, 'cache-usage.json') : null;
    if (directory) mkdirSync(directory, { recursive: true, mode: 0o700 });
    try { this.usage = this.file ? JSON.parse(readFileSync(this.file, 'utf8')) : {}; }
    catch (error) {
      this.usage = {};
      if (error.code !== 'ENOENT') { this.usageError = true; console.error(diagnostic('image-cache.9d3b1e624f')); }
    }
    if (!this.usage || typeof this.usage !== 'object' || Array.isArray(this.usage) || Object.entries(this.usage).some(([id, value]) => !ID.test(id) || !value || !Number.isFinite(Date.parse(value.firstSeenAt)) || (value.lastUsedAt !== null && !Number.isFinite(Date.parse(value.lastUsedAt))))) {
      this.usage = {}; this.usageError = true; console.error(diagnostic('image-cache.7f82aaf6ce'));
    }
  }
  persist() {
    if (!this.file) return;
    writeFileSync(this.file + '.tmp', JSON.stringify(this.usage), { mode: 0o600 });
    renameSync(this.file + '.tmp', this.file);
  }

  flush() {
    if (!this.dirty) return;
    this.persist();
    this.dirty = false;
  }

  observe(id, used) {
    const previous = this.usage[id];
    if (previous && !used) return;
    // Unknown first-use dates start now, never from Docker's image creation date.
    const now = new Date(this.now()).toISOString();
    // Replace the record even for two observations in the same millisecond:
    // a list started before this touch must not prune it on completion.
    this.usage[id] = { firstSeenAt: previous?.firstSeenAt ?? now, lastUsedAt: used ? now : null };
    this.dirty ||= previous?.lastUsedAt !== now;
  }

  async touch(reference) {
    if (!this.file || this.usageError) return;
    try {
      const image = await this.docker.request('GET', '/images/' + encodeURIComponent(reference) + '/json', undefined, { timeoutMs: 5000 });
      if (ID.test(image?.Id) && !this.usageError) {
        this.observe(image.Id, true);
        this.flush();
      }
    } catch { this.usageError = true; console.error(diagnostic('image-cache.a38fac58e7')); }
  }
  async list(protectedRefs = [], signal, timeoutMs = CACHE_LIST_DOCKER_MS) {
    signal?.throwIfAborted();
    if (this.usageError) throw new Error('image_cache_tracking_failed');
    // A concurrent pull can add or touch an image while Docker is listing containers.
    // Prune only records still identical to those seen at the start of this request.
    const previous = new Map(Object.entries(this.usage));
    // Limit Docker's work on shared hosts. Recheck ownership locally and
    // include *all* containers, including stopped ones owned by other services.
    const images = await this.docker.request('GET', CACHE_IMAGES_PATH, undefined, { signal, timeoutMs });
    signal?.throwIfAborted();
    const containers = await this.docker.request('GET', '/containers/json?all=true', undefined, { signal, timeoutMs });
    signal?.throwIfAborted();
    if (this.usageError) throw new Error('image_cache_tracking_failed');
    const containersByImage = indexContainers(containers);
    const protectedImage = protectedImages(protectedRefs);
    const items = [];
    for (const image of images) {
      if (!owned(image)) continue;
      if (!ID.test(image.Id)) throw new Error(diagnostic('image-cache.75ff22681a'));
      const tags = (image.RepoTags ?? []).filter(ref => ref !== '<none>:<none>');
      const digests = (image.RepoDigests ?? []).filter(ref => typeof ref === 'string');
      const used = containersByImage.get(image.Id) ?? [];
      previous.delete(image.Id);
      this.observe(image.Id, used.length > 0);
      const pinned = protectedImage(image.Id, tags, digests);
      const foreign = [...tags, ...digests].some(ref => !/(^|\/)rdf-emulator(?=[:@])/.test(ref));
      const blockers = [...(used.length ? ['container'] : []), ...(pinned ? ['reference'] : []), ...(foreign ? ['foreignAlias'] : [])];
      items.push({
        id: image.Id, tags, digests, sizeBytes: image.Size, package: image.Labels['remote-device-farm.system-image'] ?? null,
        ...this.usage[image.Id], containers: used, blockers
      });
    }
    for (const [id, record] of previous) {
      if (this.usage[id] !== record) continue;
      delete this.usage[id];
      this.dirty = true;
    }
    this.flush();
    return { items };
  }
  async remove(ids, protectedRefs, signal, expiresAt = performance.now() + CACHE_CLEANUP_TIMEOUT_MS) {
    signal?.throwIfAborted();
    if (!Array.isArray(ids) || !ids.length || ids.length > 100 || ids.some(id => !ID.test(id)) || new Set(ids).size !== ids.length) throw new Error(diagnostic('image-cache.0e64ed813d'));
    const before = await this.list(protectedRefs, signal, CLEANUP_INVENTORY_MS);
    const safe = new Set(before.items.filter(item => !item.blockers.length).map(item => item.id));
    if (ids.some(id => !safe.has(id))) throw new Error(diagnostic('image-cache.5e6d239db2'));
    const removed = [], failed = [];
    for (const [index, id] of ids.entries()) {
      if (signal?.aborted) { failed.push(...ids.slice(index)); break; }
      // Recheck every image immediately before deletion. Docker is the final guard
      // against containers created by another local administrator.
      try {
        const fresh = (await this.list(protectedRefs, signal, CLEANUP_INVENTORY_MS)).items.find(item => item.id === id);
        if (!fresh || fresh.blockers.length) { failed.push(id); continue; }
        for (const ref of [...fresh.tags, ...fresh.digests, id]) {
          signal?.throwIfAborted();
          try {
            // Cancelling HTTP cannot undo an issued DELETE. Wait for its bounded
            // reply before allowing another pull, and never issue the next one after abort.
            const timeoutMs = Math.ceil(expiresAt - performance.now());
            if (timeoutMs <= 0) throw new Error('image_cache_timeout');
            await this.docker.request('DELETE', '/images/' + encodeURIComponent(ref) + '?force=false&noprune=true', undefined, { timeoutMs });
          } catch (error) {
            if (error.statusCode !== 404 && !/^No such image(?::|$)|^Docker API HTTP 404$/i.test(error.message)) throw error;
            // Removing the last tag may already have removed the image. A 404
            // on its final ID needs a fresh inventory to confirm that outcome.
            if (ref === id && (await this.list(protectedRefs, signal, CLEANUP_INVENTORY_MS)).items.some(item => item.id === id)) throw error;
          }
        }
        delete this.usage[id];
        this.dirty = true;
        this.flush();
        removed.push(id);
      } catch (error) {
        // A conflict is local to this image. A transport failure leaves the
        // outcome unknown, so stop without replaying or starting another DELETE.
        if (error.statusCode !== 409 || signal?.aborted) {
          failed.push(...ids.slice(index));
          break;
        }
        failed.push(id);
      }
    }
    return { removed, failed };
  }
}
