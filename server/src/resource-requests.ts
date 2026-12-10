import { assertPlatformEnabled } from './platform-settings.js';
import { createHash, randomUUID } from 'node:crypto';
import { transaction } from './db.js';
import { ApiError, boundedString } from './http-common.js';
import { assertUserActive } from './user-removal.js';
import { assertStoredPermission } from './permissions.js';
import { assertProfileAllowed } from './session-policy.js';
import { assertLaunchOverridesAllowed } from './launch-permissions.js';
import { assertHostLaunchOptions, assertLaunchOptionsAccess, mergeLaunchStorage, resolveLaunchOptions } from './launch-options.js';
import { assertProfileHostArchitecture } from './profile-host.js';
import { parseRequestedGpuMode, resolveProfileLaunch } from './profile-launch.js';
import { hostGpuBackend } from './gpu-modes.js';
import { parseStorageRequest } from './storage.js';
import { parseSessionAdbKeyId, selectedAdbKey } from './user-adb-keys.js';
import { parseLeaseTtlSeconds } from './session-lease.js';
import { parseProfileSelector, selectProfileId } from './profile-selector.js';
import { devicePlaceholderProfile } from './device-session.js';
import { normalizePhysicalDevices } from './generated/device-contract.js';
import { matchesResourceSelector, type ResourceSelector } from './resource-selector.js';
import { MAX_QUEUE_ENTRIES_PER_USER } from './queue-dispatcher.js';
import { recordAuditEvent } from './audit.js';
import { uiMessage } from './messages.js';
import type { ServerContext } from './server-context.js';

type Actor = { id: string; role: string; username?: string };

/** Shared admission for the legacy queue and the resource request API. */
export async function enqueueResourceRequest(context: Pick<ServerContext, 'pool' | 'config'>, user: Actor,
  body: Record<string, unknown>, requestKey?: string, selector?: ResourceSelector): Promise<{ id: string; created: boolean }> {
  const { pool, config } = context;
  const inventory = selector && selector.kind !== 'emulator';
  if (requestKey !== undefined && !/^[A-Za-z0-9._:-]{1,128}$/.test(requestKey)) throw new ApiError(400, 'invalid_idempotency_key', uiMessage('error.invalid'));
  if (body.label !== undefined && body.label !== null && (typeof body.label !== 'string' || body.label.length > 60 || /[\x00-\x1f\x7f]/.test(body.label)))
    throw new ApiError(400, 'invalid_queue_entry', uiMessage('error.invalid'));
  const label = typeof body.label === 'string' && body.label.trim() ? body.label.trim() : null;
  const leaseTtlSeconds = parseLeaseTtlSeconds(body.leaseTtlSeconds);
  const requestedGpuMode = parseRequestedGpuMode(body.gpuMode);
  const launchOptions = mergeLaunchStorage(body.launchOptions, parseStorageRequest(body));
  assertLaunchOptionsAccess(launchOptions, user);
  const requestedAdbKeyId = body.adbKeyId === undefined ? undefined : parseSessionAdbKeyId(body.adbKeyId);
  const hostId = selector?.hostId ?? (body.hostId === undefined || body.hostId === null || body.hostId === '' ? null : boundedString(body.hostId, 100));
  let profileId = inventory ? devicePlaceholderProfile(selector.kind as Exclude<ResourceSelector['kind'], 'emulator'>)
    : selector?.profileId ?? (selector ? null : body.profileId === undefined && body.profile !== undefined
      ? await selectProfileId(pool, user, parseProfileSelector(body.profile)) : boundedString(body.profileId, 100));
  if (!selector && (!profileId || (body.hostId !== undefined && body.hostId !== null && body.hostId !== '' && !hostId)))
    throw new ApiError(400, 'invalid_queue_entry', uiMessage('error.invalid'));
  // Legacy fingerprints deliberately retain their original shape and defaults.
  const fingerprint = createHash('sha256').update(JSON.stringify(selector ? { selector, label, leaseTtlSeconds: leaseTtlSeconds ?? null }
    : { profileId, hostId, label, gpuMode: requestedGpuMode ?? 'default', adbKeyId: requestedAdbKeyId === undefined ? 'default' : requestedAdbKeyId,
      leaseTtlSeconds: leaseTtlSeconds ?? null, ...(Object.keys(launchOptions).length ? { launchOptions } : {}) })).digest('hex');
  const queued = await transaction(pool, async client => {
    await assertUserActive(client, user.id);
    await assertStoredPermission(client, user.id, 'sessions.create');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['queue:' + user.id]);
    if (requestKey !== undefined) {
      const prior = await client.query('SELECT id,request_fingerprint FROM queue_entries WHERE user_id=$1 AND request_key=$2', [user.id, requestKey]);
      if (prior.rows[0]) {
        if (prior.rows[0].request_fingerprint !== fingerprint) throw new ApiError(409, 'idempotency_conflict', uiMessage('error.invalid'));
        return { id: String(prior.rows[0].id), created: false };
      }
    }
    await assertPlatformEnabled(client, selector?.kind ?? 'emulator');
    if (selector?.kind === 'emulator') {
      profileId = null;
      let after = '';
      const upper = (await client.query('SELECT max(id) AS id FROM profiles')).rows[0]?.id ?? '';
      do {
        const profiles = await client.query(`SELECT * FROM profiles WHERE enabled=true AND removed_at IS NULL AND id NOT LIKE 'device-%'
          AND id>$1 AND id<=$5 AND ($2::text IS NULL OR id=$2) AND ($3::text IS NULL OR android_version=$3)
          AND ($4::text IS NULL OR COALESCE(device_type,'mobile')=$4) ORDER BY id LIMIT 100`,
          [after, selector.profileId ?? null, selector.osVersion ?? null, selector.deviceType ?? null, upper]);
        for (const profile of profiles.rows) {
          const candidate: ResourceSelector = { kind: 'emulator', platform: 'android', profileId: String(profile.id),
            osVersion: String(profile.android_version), deviceType: profile.device_type ?? 'mobile',
            ...(selector.hostId ? { hostId: selector.hostId } : {}) };
          // Capabilities are a host condition, not a reason to reject a valid waiting selector.
          if (!matchesResourceSelector(candidate, { ...selector, capabilities: [] })) continue;
          try { await assertProfileAllowed(client, user, String(profile.id)); }
          catch (error) { if (error instanceof ApiError && error.status === 403) continue; throw error; }
          profileId = String(profile.id); break;
        }
        if (profileId || profiles.rows.length < 100) break;
        after = String(profiles.rows.at(-1)!.id);
      } while (true);
      if (!profileId) throw new ApiError(404, 'no_matching_profile', uiMessage('error.notFound'));
    }
    await assertProfileAllowed(client, user, profileId!);
    const assertQueueSpace = async () => {
      const count = await client.query("SELECT count(*)::integer AS total FROM queue_entries WHERE user_id=$1 AND (state='waiting' OR (state='assigned' AND resolved_at IS NULL))", [user.id]);
      if (Number(count.rows[0]?.total || 0) >= MAX_QUEUE_ENTRIES_PER_USER) throw new ApiError(409, 'queue_full', uiMessage('error.invalid'));
    };
    if (inventory) {
      if (hostId) {
        const host = (await client.query('SELECT devices FROM hosts WHERE id=$1 AND removed_at IS NULL AND NOT disabled', [hostId])).rows[0];
        if (!host || (selector.deviceId && !normalizePhysicalDevices(host.devices).some(device => device.kind === selector.kind && device.id === selector.deviceId)))
          throw new ApiError(404, 'resource_not_found', uiMessage('error.notFound'));
      }
      await assertQueueSpace();
      const id = randomUUID();
      await client.query(`INSERT INTO queue_entries(id,user_id,profile_id,host_id,label,expires_at,request_key,request_fingerprint,lease_ttl_seconds,resource_kind,resource_selector)
        VALUES($1,$2,$3,$4,$5,now()+make_interval(mins => $6::integer),$7,$8,$9,$10,$11)`,
      [id, user.id, profileId, hostId, label, config.queueTtlMinutes, requestKey ?? null, fingerprint, leaseTtlSeconds ?? null, selector.kind, selector]);
      return { id, created: true };
    }
    const preferred = requestedAdbKeyId === undefined ? await client.query('SELECT default_adb_key_id FROM user_preferences WHERE user_id=$1', [user.id]) : null;
    const adbKeyId = requestedAdbKeyId === undefined ? (preferred?.rows[0]?.default_adb_key_id as string | undefined) ?? null : requestedAdbKeyId;
    await selectedAdbKey(client, user.id, adbKeyId);
    const profile = await client.query('SELECT * FROM profiles WHERE id=$1 AND enabled=true AND removed_at IS NULL FOR SHARE', [profileId]);
    if (!profile.rowCount) throw new ApiError(404, 'profile_not_found', uiMessage('error.notFound'));
    await assertLaunchOverridesAllowed(client, user, profile.rows[0]!, launchOptions);
    const resolvedOptions = resolveLaunchOptions(profile.rows[0]!, launchOptions, user);
    const launch = resolveProfileLaunch({ ...profile.rows[0]!, memory_mb: resolvedOptions.memoryMb }, requestedGpuMode);
    if (hostId) {
      const host = await client.query('SELECT id,metrics,slot_cpu,slot_memory_mb FROM hosts WHERE id=$1 AND removed_at IS NULL', [hostId]);
      if (!host.rowCount) throw new ApiError(404, 'host_not_found', uiMessage('error.notFound'));
      assertProfileHostArchitecture(profile.rows[0]!, host.rows[0].metrics ?? {});
      assertHostLaunchOptions(launchOptions, host.rows[0].metrics ?? {});
      if (launch.gpuMode === 'nvidia' && !hostGpuBackend(host.rows[0]?.metrics)) throw new ApiError(409, 'gpu_unavailable', uiMessage('ui.f6db63e49d3b'));
      if (resolvedOptions.cpu > Number(host.rows[0].slot_cpu) || launch.memoryMb > Number(host.rows[0].slot_memory_mb)) throw new ApiError(409, 'profile_too_large', uiMessage('ui.5ae180683b19'));
    }
    await assertQueueSpace();
    const id = randomUUID();
    await client.query(`INSERT INTO queue_entries(id,user_id,profile_id,host_id,label,expires_at,gpu_mode,adb_key_id,request_key,request_fingerprint,lease_ttl_seconds,launch_options,disk_gb,sdcard_gb,resource_kind,resource_selector)
      VALUES($1,$2,$3,$4,$5,now()+make_interval(mins => $6::integer),$7,$8,$9,$10,$11,$12,$13,$14,'emulator',$15)`,
    [id, user.id, profileId, hostId, label, config.queueTtlMinutes, selector ? null : launch.gpuMode, adbKeyId, requestKey ?? null, fingerprint, leaseTtlSeconds ?? null,
      selector ? {} : resolvedOptions, selector ? null : resolvedOptions.diskGb, selector ? null : resolvedOptions.sdCardMb / 1024, selector ?? {}]);
    return { id, created: true };
  });
  if (queued.created) await recordAuditEvent(pool, { action: 'queue.joined', actor: { id: user.id, username: user.username ?? user.id }, targetType: 'queue', targetId: queued.id }).catch(() => {});
  return queued;
}

/** Internal establishment cancellation also covers an assignment whose session has not committed yet. */
export async function abandonResourceRequest(context: Pick<ServerContext, 'pool' | 'hub'>, id: string, ownerId: string): Promise<void> {
  await context.pool.query(`UPDATE queue_entries SET cancel_requested=true,
    state=CASE WHEN state='waiting' THEN 'cancelled' ELSE state END,
    resolved_at=CASE WHEN state='waiting' THEN now() ELSE resolved_at END WHERE id=$1 AND user_id=$2`, [id, ownerId]);
  await stopAbandonedResource(context, id);
}

export async function stopAbandonedResource(context: { pool: ServerContext['pool']; hub: Partial<Pick<ServerContext['hub'], 'stopSession'>> }, id: string): Promise<void> {
  const result = await context.pool.query(`UPDATE sessions s SET state='stopping' FROM queue_entries q
    WHERE q.id=$1 AND q.cancel_requested AND s.id=q.session_id AND s.owner_user_id=q.user_id
    RETURNING s.id,s.host_id`, [id]);
  for (const row of result.rows) context.hub.stopSession?.(String(row.host_id), String(row.id), true);
}
