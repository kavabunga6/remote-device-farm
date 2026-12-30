import { CACHE_LIST_HTTP_MS } from '../../shared/image-cleanup-timeouts.mjs';
import { apiRequest } from './api';
export interface ImageUse { kind: string; id: string; name: string; image: string }
export interface ManagedImage {
  parentId?: string; intermediate?: boolean; addedBytes?: number; dependentIds?: string[];
  containers?: string[];
  tagRemoval?: { tags: string[]; revision: string };
  containerDetails?: { id: string; name: string | null; running: boolean; sharedXorg: boolean; workload?: 'emulator' | 'image-validation' | 'read-ahead' }[];
  rollback?: { digest: string; builtAt: string; token: string; profiles: string[] }; digest?: string; id?: string; tags: string[]; digests?: string[]; package: string | null; sizeBytes: number; createdAt?: string | null; firstSeenAt?: string; lastUsedAt?: string | null; uses: ImageUse[]; blockers: string[]; known?: boolean }
export interface RegistryInventory { supported: boolean; repository: string | null; items: ManagedImage[]; maintenance: boolean }
export interface CleanupPolicy { registryEnabled: boolean; registryKeep: number; registryDays: number; cacheEnabled: boolean; cacheDays: number; cacheMaxGb: number; intervalHours: number }
export interface CleanupPlan { scope: 'registry' | 'cache'; action: 'delete' | 'retention' | 'gc' | 'untag'; tag?: string; hostId?: string; digests?: string[]; ids?: string[]; removeProfiles?: boolean; token: string; items: ManagedImage[]; blocked: boolean }
export interface CleanupJob { id: string; totalItems?: number | null; tag?: string | null; scope: 'registry' | 'cache'; hostId: string | null; state: string; stage: string; automatic: boolean; errorCode: string | null; result: { untagged?: boolean; removed?: string[]; deleted?: string[]; failed?: string[] } | null; createdAt: string }
const base = '/admin/image-management';
const requestBody = (input: Record<string, unknown>) => JSON.stringify(Object.fromEntries(Object.entries(input).filter(([key]) => ['scope', 'action', 'hostId', 'ids', 'digests', 'tag', 'removeProfiles', 'token'].includes(key))));
export const imageManagementApi = {
  rollback: (digest: string, token: string) => apiRequest<{ digest: string; updated: string[] }>(base + '/rollback', {
    method: 'POST', body: JSON.stringify({ digest, token }), timeoutMs: 40_000,
  }),
  registry: (signal?: AbortSignal) => apiRequest<RegistryInventory>(base + '/registry', { signal }),
  cache: (hostId: string, signal?: AbortSignal) => apiRequest<{ hostId: string; items: ManagedImage[] }>(base + '/cache/' + encodeURIComponent(hostId), { signal, timeoutMs: CACHE_LIST_HTTP_MS }),
  policy: (signal?: AbortSignal) => apiRequest<{ policy: CleanupPolicy }>(base + '/policy', { signal }),
  jobs: (signal?: AbortSignal) => apiRequest<{ items: CleanupJob[] }>(base + '/jobs', { signal }),
  save: (policy: CleanupPolicy) => apiRequest<{ policy: CleanupPolicy }>(base + '/policy', { method: 'PUT', body: JSON.stringify(policy) }),
  preview: (input: Record<string, unknown>, signal?: AbortSignal) => apiRequest<{ plan: CleanupPlan }>(base + '/preview', {
    method: 'POST', body: requestBody(input), signal, timeoutMs: input.scope === 'cache' ? CACHE_LIST_HTTP_MS : undefined,
  }),
  enqueue: (plan: CleanupPlan) => apiRequest<{ id: string }>(base + '/jobs', {
    method: 'POST', body: requestBody(plan as unknown as Record<string, unknown>), timeoutMs: plan.scope === 'cache' ? CACHE_LIST_HTTP_MS : undefined,
  }),
};
