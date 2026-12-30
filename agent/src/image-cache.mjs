import { CACHE_CLEANUP_TIMEOUT_MS, CACHE_LIST_DOCKER_MS } from './generated/image-cleanup-timeouts.mjs';
import { diagnostic } from './diagnostics.mjs';
import { mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { IMAGE_ID as ID, cacheInventory, confirmCacheRemoval } from './image-cache-inventory.mjs';

const CLEANUP_INVENTORY_MS = 15 * 60_000;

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
  async list(protectedRefs = [], signal, timeoutMs = CACHE_LIST_DOCKER_MS, includeParents = true) {
    signal?.throwIfAborted();
    if (this.usageError) throw new Error('image_cache_tracking_failed');
    // A concurrent pull can add or touch an image while Docker is listing containers.
    // Prune only records still identical to those seen at the start of this request.
    const previous = new Map(Object.entries(this.usage));
    const { items, intermediates } = await cacheInventory(this.docker, protectedRefs, signal, timeoutMs, includeParents);
    if (this.usageError) throw new Error('image_cache_tracking_failed');
    for (const item of [...items, ...intermediates]) {
      previous.delete(item.id);
      this.observe(item.id, item.containers.length > 0);
      Object.assign(item, this.usage[item.id]);
    }
    // A remove recheck deliberately sees only the currently exposed children.
    if (includeParents) for (const [id, record] of previous) {
      if (this.usage[id] !== record) continue;
      delete this.usage[id];
      this.dirty = true;
    }
    this.flush();
    return intermediates.length ? { items, intermediates } : { items };
  }
  async remove(ids, protectedRefs, signal, expiresAt = performance.now() + CACHE_CLEANUP_TIMEOUT_MS, untaggedOnly = false, revision) {
    signal?.throwIfAborted();
    if (!Array.isArray(ids) || !ids.length || ids.length > 100 || ids.some(id => !ID.test(id)) || new Set(ids).size !== ids.length) throw new Error(diagnostic('image-cache.0e64ed813d'));
    const inventory = () => this.list(protectedRefs, signal, CLEANUP_INVENTORY_MS, false);
    const eligible = item => !item.blockers.length && (!untaggedOnly || (!item.tags.length && !item.digests.length))
      && (revision === undefined || item.removalRevision === revision);
    const before = await inventory();
    const aliases = item => JSON.stringify([...item.tags, ...item.digests].sort());
    const safe = new Map(before.items.filter(eligible).map(item => [item.id, aliases(item)]));
    if (ids.some(id => !safe.has(id))) throw new Error(diagnostic('image-cache.5e6d239db2'));
    const removed = [], failed = [];
    for (const [index, id] of ids.entries()) {
      if (signal?.aborted) { failed.push(...ids.slice(index)); break; }
      // Recheck every image immediately before deletion. Docker is the final guard
      // against containers created by another local administrator.
      try {
        const fresh = (await inventory()).items.find(item => item.id === id);
        if (!fresh || !eligible(fresh) || safe.get(id) !== aliases(fresh)) { failed.push(id); continue; }
        signal?.throwIfAborted();
        // A tag may be moved to a different image between the check and DELETE.
        // Use only the approved immutable ID. Never force a conflict or prune parents.
        const timeoutMs = Math.ceil(expiresAt - performance.now());
        if (timeoutMs <= 0) throw new Error('image_cache_timeout');
        try {
          // A cancelled request cannot undo a DELETE. Hold admission until it settles.
          await this.docker.request('DELETE', '/images/' + encodeURIComponent(id) + '?force=false&noprune=true', undefined, { timeoutMs });
        } catch (error) {
          if (error.statusCode !== 404 && !/^No such image(?::|$)|^Docker API HTTP 404$/i.test(error.message)) throw error;
        }
        // An untag or an HTTP success alone does not confirm the ID is gone.
        // Include hidden parents in case another build reused this ID.
        const remaining = Math.ceil(expiresAt - performance.now());
        if (remaining <= 0) throw new Error('image_cache_timeout');
        await confirmCacheRemoval(this.docker, id, signal, Math.min(remaining, CLEANUP_INVENTORY_MS));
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
