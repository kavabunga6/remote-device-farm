import { createHash } from 'node:crypto';
import type { StoredImage } from './image-maintenance-client.js';
export const validDigest = (value: unknown): value is string => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value);
export interface ImageUse { kind: string; id: string; name: string; image: string }
export interface ManagedImage extends StoredImage { rollback?: import('./image-rollback.js').Rollback; uses: ImageUse[]; blockers: string[]; known: boolean }
export interface CleanupPolicy { registryEnabled: boolean; registryKeep: number; registryDays: number; cacheEnabled: boolean; cacheDays: number; cacheMaxGb: number; intervalHours: number }
export const defaultPolicy: CleanupPolicy = { registryEnabled: false, registryKeep: 3, registryDays: 30, cacheEnabled: false, cacheDays: 30, cacheMaxGb: 0, intervalHours: 24 };
// A pin takes precedence over a mutable tag even when the registry hostname changed.
export function registryUseKey(image: string, repository: string): string | undefined {
  const sameRepository = image.startsWith(repository + ':') || image.startsWith(repository + '@');
  const pin = image.lastIndexOf('@');
  if (pin >= 0) return sameRepository || /(^|\/)rdf-emulator(?=[:@])/.test(image) ? image.slice(pin) : undefined;
  return sameRepository ? image.slice(repository.length) : undefined;
}
export function imageMatches(image: string, repository: string, item: Pick<StoredImage, 'digest' | 'tags'>): boolean {
  const key = registryUseKey(image, repository);
  return key !== undefined && (key === '@' + item.digest || item.tags.some(tag => key === ':' + tag));
}
export function planToken(scope: string, items: unknown): string { return createHash('sha256').update(scope + JSON.stringify(items)).digest('hex'); }
export function registryCandidates(items: ManagedImage[], policy: CleanupPolicy, now = Date.now()): ManagedImage[] {
  const groups = new Map<string, ManagedImage[]>();
  for (const item of items) {
    const key = item.package ?? item.digest;
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  const keep = new Set<string>();
  for (const group of groups.values()) for (const item of group.sort((a, b) => Date.parse(b.createdAt ?? '') - Date.parse(a.createdAt ?? '')).slice(0, policy.registryKeep)) keep.add(item.digest);
  const candidates = items.filter(item => item.known && !item.uses.length && !item.blockers.length && !keep.has(item.digest)
    && item.createdAt && Date.parse(item.createdAt) < now - policy.registryDays * 86400000);
  // Removing a child while its parent survives is never safe.
  const selected = new Set(candidates.map(item => item.digest));
  const children = new Map<string, string[]>();
  const retained: string[] = [];
  for (const item of items) {
    if (!selected.has(item.digest)) retained.push(item.digest);
    const group = children.get(item.digest);
    if (group) for (const child of item.children) group.push(child);
    else children.set(item.digest, [...item.children]);
  }
  // Each protected descendant is queued once, including cycles and deep indexes.
  while (retained.length) {
    for (const child of children.get(retained.pop()!) ?? []) if (selected.delete(child)) retained.push(child);
  }
  return candidates.filter(item => selected.has(item.digest));
}
