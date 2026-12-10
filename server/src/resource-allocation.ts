import type { Pool } from 'pg';
import { ApiError } from './http-common.js';
import { uiMessage } from './messages.js';
import { roleForUser } from './permissions.js';
import { mergeLaunchStorage, type LaunchOptions } from './launch-options.js';
import type { GpuMode } from './gpu-modes.js';
import type { ResourceSelector } from './resource-selector.js';
import { parseResourceSelector } from './resource-selector.js';
import { matchesResource, resourceKey, type MatchResource } from './resource-matching.js';

export type WaitingEntry = {
  id: string; userId: string; role: string; username: string; profileId: string;
  launchOptions?: LaunchOptions; gpuMode?: GpuMode; adbKeyId?: string | null;
  leaseTtlSeconds?: number; hostId: string | null; label: string | null;
  selector?: ResourceSelector; selectorError?: string;
};
export type AssignDecision = { kind: 'assigned'; sessionId: string; hostId: string } | { kind: 'skipped' } | { kind: 'cancel'; code: string };
export type AssignState = { starved: Set<string>; overLimit: Set<string> };
export const assignmentState = (): AssignState => ({ starved: new Set(), overLimit: new Set() });
const permanent = new Set(['storage_out_of_range', 'resources_out_of_range', 'invalid_launch_options',
  'profile_not_found', 'profile_image_not_ready', 'adb_key_not_found']);

export function waitingEntry(row: Record<string, unknown>): WaitingEntry {
  let selector: ResourceSelector | undefined;
  let selectorError: string | undefined;
  try {
    const stored = row.resource_selector as Record<string, unknown> | null;
    const kind = row.resource_kind ?? 'emulator';
    selector = parseResourceSelector(stored && Object.keys(stored).length ? stored : {
      kind, ...(kind === 'emulator' && row.profile_id ? { profileId: row.profile_id } : {}),
      ...(row.host_id ? { hostId: row.host_id } : {}),
    });
  } catch { selectorError = 'invalid_resource_selector'; }
  return {
    selector, selectorError,
    id: String(row.id), userId: String(row.user_id), role: String(row.role), username: String(row.username),
    profileId: String(row.profile_id), hostId: row.host_id ? String(row.host_id) : null,
    label: row.label ? String(row.label) : null,
    launchOptions: mergeLaunchStorage(row.launch_options ?? {}, { diskGb: row.disk_gb == null ? undefined : Number(row.disk_gb), sdcardGb: row.sdcard_gb == null ? undefined : Number(row.sdcard_gb) }),
    adbKeyId: row.adb_key_id == null ? null : String(row.adb_key_id),
    leaseTtlSeconds: row.lease_ttl_seconds == null ? undefined : Number(row.lease_ttl_seconds),
    gpuMode: row.gpu_mode === 'nvidia' ? 'nvidia' : row.gpu_mode === 'software' ? 'software' : undefined,
  };
}

// Kept for existing callers and tests; unified allocation below uses resource-scoped keys.
export async function assignWaiting(
  entries: WaitingEntry[], hosts: string[],
  tryCreate: (entry: WaitingEntry, hostId: string) => Promise<string>,
  onResult: (entry: WaitingEntry, decision: AssignDecision) => Promise<void>,
  state: AssignState = assignmentState(),
): Promise<void> {
  for (const entry of entries) {
    if (state.overLimit.has(entry.userId)) continue;
    const candidates = (entry.hostId ? [entry.hostId] : hosts).filter(host => hosts.includes(host) && !state.starved.has(host));
    let decision: AssignDecision = { kind: 'skipped' };
    for (const hostId of candidates) {
      try { decision = { kind: 'assigned', sessionId: await tryCreate(entry, hostId), hostId }; break; }
      catch (error) {
        const code = error instanceof ApiError ? error.code : '';
        if (code === 'no_free_slots') state.starved.add(hostId);
        else if (code === 'session_limit') { state.overLimit.add(entry.userId); break; }
        else if (permanent.has(code) || code === 'unsupported_profile_image' || (error instanceof ApiError && error.status === 403)) {
          decision = { kind: 'cancel', code: code || 'queue_not_allowed' }; break;
        }
      }
    }
    if (decision.kind !== 'skipped') await onResult(entry, decision);
  }
}

export async function allocateResources(
  entries: WaitingEntry[], hosts: string[],
  catalogue: (entry: WaitingEntry) => Promise<readonly MatchResource[]> | AsyncIterable<readonly MatchResource[]>,
  create: (entry: WaitingEntry, resource: MatchResource) => Promise<string>,
  onResult: (entry: WaitingEntry, decision: AssignDecision) => Promise<void>, state: AssignState,
): Promise<void> {
  for (const entry of entries) {
    if (entry.selectorError) { await onResult(entry, { kind: 'cancel', code: entry.selectorError }); continue; }
    if (state.overLimit.has(entry.userId)) continue;
    const selector = entry.selector!;
    const legacy = selector.kind === 'emulator' && Object.keys(selector).every(key => ['kind', 'platform', 'hostId', 'profileId'].includes(key)) && !!selector.profileId;
    let candidateCount = 0;
    let unsupported = 0;
    let decision: AssignDecision = { kind: 'skipped' };
    try {
      const source = legacy
        ? Promise.resolve(hosts.map(hostId => ({ id: hostId, hostId, kind: 'emulator', platform: 'android', state: 'free', profileId: selector.profileId })))
        : catalogue(entry);
      const pages = Symbol.asyncIterator in source ? source as AsyncIterable<readonly MatchResource[]> : [await source as readonly MatchResource[]];
      pages: for await (const resources of pages) {
        const candidates = resources.filter(resource => hosts.includes(resource.hostId) && matchesResource(selector, resource));
        candidateCount += candidates.length;
        for (const resource of candidates) {
          const key = resourceKey(resource);
          if (state.starved.has(key) || resource.state !== 'free') continue;
          try {
            decision = { kind: 'assigned', sessionId: await create(entry, resource), hostId: resource.hostId }; break;
          } catch (error) {
            const code = error instanceof ApiError ? error.code : '';
            if (code === 'no_free_slots' || code === 'device_unavailable' || code === 'ios_disk_space') state.starved.add(key);
            else if (code === 'session_limit') { state.overLimit.add(entry.userId); break; }
            else if (code === 'queue_entry_gone') break pages;
            else if (code === 'unsupported_profile_image') { unsupported++; }
            else if (permanent.has(code) || (error instanceof ApiError && error.status === 403)) {
              decision = { kind: 'cancel', code: code || 'queue_not_allowed' }; break;
            }
          }
        }
        if (decision.kind !== 'skipped' || state.overLimit.has(entry.userId)) break pages;
      }
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 403) throw error;
      decision = { kind: 'cancel', code: error.code };
    }
    if (decision.kind === 'skipped' && candidateCount > 0 && unsupported === candidateCount)
      decision = { kind: 'cancel', code: 'unsupported_profile_image' };
    if (decision.kind !== 'skipped') await onResult(entry, decision);
  }
}

// Claim before RPC; both live sessions and released history are authoritative after an error/crash.
export async function createQueuedSession(
  pool: Pool, entry: WaitingEntry,
  create: (user: { id: string; role: string }) => Promise<string>,
): Promise<string> {
  const claim = await pool.query(
    "UPDATE queue_entries SET state='assigned',session_id=id,claimed_at=now() WHERE id=$1 AND state='waiting' AND expires_at>now() RETURNING id", [entry.id]);
  if (!claim.rowCount) throw new ApiError(409, 'queue_entry_gone', uiMessage('ui.a575eeaa6cc5', {}, 'en'));
  const existing = () => pool.query('SELECT id FROM sessions WHERE id=$1 UNION ALL SELECT session_id AS id FROM rental_history WHERE session_id=$1', [entry.id]);
  try {
    if ((await existing()).rowCount) return entry.id;
    const role = await roleForUser(pool, entry.userId);
    if (!role) throw new ApiError(403, 'permission_denied', uiMessage('roles.permissionDenied'));
    return await create({ id: entry.userId, role: role.roleBuiltin === 'admin' ? 'admin' : 'user', ...role });
  } catch (error) {
    if ((await existing()).rowCount) return entry.id;
    await pool.query(`UPDATE queue_entries SET state=CASE WHEN cancel_requested THEN 'cancelled' ELSE 'waiting' END,
      resolved_at=CASE WHEN cancel_requested THEN now() ELSE NULL END,session_id=NULL,claimed_at=NULL
      WHERE id=$1 AND state='assigned' AND session_id=$1`, [entry.id]);
    throw error;
  }
}
