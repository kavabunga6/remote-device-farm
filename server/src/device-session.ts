import { assertPlatformEnabled } from './platform-settings.js';
import { devicePlatform, normalizeDeviceMetadata, normalizeProviderStatuses, PHYSICAL_DEVICE_KINDS, normalizeCapabilities, type PhysicalDeviceKind } from './generated/device-contract.js';
import { assertStoredPermission } from './permissions.js';
import { uiMessage } from './messages.js';
import { assertUserActive } from './user-removal.js';
import { initializeSessionLease, parseLeaseTtlSeconds } from './session-lease.js';
import { randomUUID } from 'node:crypto';
import { transaction } from './db.js';
import { ApiError, isUuid } from './http-common.js';
import { launchSession } from './session-create.js';
import { STANDARD_START_TIMEOUT_MS } from './startup-progress.js';
import type { ServerContext } from './server-context.js';
import { assertProfileAllowed, sessionLimitFor } from './session-policy.js';
import { matchesResource } from './resource-matching.js';
import type { ResourceSelector } from './resource-selector.js';
import { DEFAULT_IOS_DISK_RESERVE_GIB, iosDiskSpaceBlocked, supportsLightweightIos } from './ios-node.js';

export const DEVICE_KINDS = PHYSICAL_DEVICE_KINDS;
export type DeviceKind = PhysicalDeviceKind;
export const devicePlaceholderProfile = (kind: DeviceKind): string => `device-${kind}`;

export type NewDeviceSession = { hostId: string; kind: DeviceKind; deviceId: string; label?: string | null; leaseTtlSeconds?: number;
  // Internal queue claim identity, never read from the external request body.
  sessionId?: string; selector?: ResourceSelector };

export function parseDeviceKind(value: unknown): DeviceKind | null {
  if (value === undefined || value === null || value === 'emulator') return null;
  if (typeof value === 'string' && (DEVICE_KINDS as readonly string[]).includes(value)) return value as DeviceKind;
  throw new ApiError(400, 'invalid_request', uiMessage('ui.49af213a9722', {}, 'en'));
}

// Rents one inventory resource. The agent only reports devices that are free (not leased, not being wiped, not
// quarantined); the unique index on (host, kind, device) stops two users from taking the same one in a race.
export async function createDeviceSession(
  context: Pick<ServerContext, 'pool' | 'hub' | 'config'>,
  user: { id: string; role: string },
  input: NewDeviceSession,
): Promise<string> {
  const { pool, hub, config } = context;
  const { hostId, kind, deviceId } = input;
  const webAutomation = kind === 'browser' || kind === 'ios-simulator';
  const leaseTtlSeconds = parseLeaseTtlSeconds(input.leaseTtlSeconds);
  if (input.sessionId !== undefined && !isUuid(input.sessionId)) throw new ApiError(400, 'invalid_session_id', uiMessage('error.invalid'));
  const id = input.sessionId ?? randomUUID();
  let iosDiskReserveGiB: number | undefined;
  const created = await transaction(pool, async client => {
    if (input.sessionId) {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['device-session:' + id]);
      const existing = (await client.query('SELECT owner_user_id,host_id,device_kind,device_id FROM sessions WHERE id=$1', [id])).rows[0];
      if (existing) {
        if (existing.owner_user_id !== user.id || existing.host_id !== hostId || existing.device_kind !== kind || existing.device_id !== deviceId)
          throw new ApiError(409, 'session_conflict', uiMessage('error.invalid'));
        return false;
      }
      if ((await client.query('SELECT session_id FROM rental_history WHERE session_id=$1', [id])).rowCount)
        throw new ApiError(409, 'session_conflict', uiMessage('error.invalid'));
    }
    await assertPlatformEnabled(client, kind);
    if (!hub.hasAgent(hostId)) throw new ApiError(503, 'agent_offline', uiMessage('ui.75aecf4c8ac3', {}, 'en'));
    await assertUserActive(client, user.id);
    await assertStoredPermission(client, user.id, 'sessions.create');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['sessions:' + user.id]);
    const limit = await sessionLimitFor(client, user, config);
    if (limit > 0) {
      const active = await client.query(
        "SELECT count(*)::integer AS total FROM sessions WHERE owner_user_id=$1 AND state IN ('starting','running','stopping')", [user.id]);
      if (Number(active.rows[0]?.total || 0) >= limit) {
        throw new ApiError(409, 'session_limit', uiMessage('ui.13f8925bc580', { p0: limit }, 'en'));
      }
    }
    await assertProfileAllowed(client, user, devicePlaceholderProfile(kind));
    // Disabled, so it never shows up in emulator profile pickers; teams may still allow/deny it by id.
    await client.query(
      `INSERT INTO profiles(id,name,android_version,image,cpu,memory_mb,disk_gb,enabled) VALUES($1,$2,'device','',1,1,1,false)
       ON CONFLICT (id) DO NOTHING`, [devicePlaceholderProfile(kind), webAutomation ? (kind === 'browser' ? 'WebDriver' : 'iOS Simulator') : 'USB Android device']);
    const host = await client.query('SELECT * FROM hosts WHERE id=$1 FOR UPDATE', [hostId]);
    const row = host.rows[0];
    if (!row || row.status !== 'online' || !row.last_seen_at || Date.now() - new Date(row.last_seen_at).getTime() > 45_000) {
      throw new ApiError(503, 'agent_offline', uiMessage('ui.75aecf4c8ac3', {}, 'en'));
    }
    const provider = normalizeProviderStatuses(row.provider_status).find(provider => provider.kind === kind);
    if (provider?.status !== 'ready') {
      throw new ApiError(503, 'provider_unavailable', uiMessage('api.provider_unavailable', {}, 'en'));
    }
    if (row.disabled || row.removed_at) throw new ApiError(409, 'host_unavailable', uiMessage('ui.1276b6393eea', {}, 'en'));
    const devices: Array<Record<string, unknown>> = Array.isArray(row.devices) ? row.devices : [];
    const device = devices.find(item => item.kind === kind && item.id === deviceId);
    if (!device) throw new ApiError(404, 'device_not_found', uiMessage('ui.9b7b0a1e3a84', {}, 'en'));
    if (webAutomation && device.platform !== undefined && device.platform !== devicePlatform(kind)) {
      throw new ApiError(503, 'provider_unavailable', uiMessage('api.provider_unavailable', {}, 'en'));
    }
    if (device.state !== 'free') throw new ApiError(409, 'device_unavailable', uiMessage('ui.3ee4153300d6', { p0: String(device.state) }, 'en'));
    if (iosDiskSpaceBlocked(row, device)) throw new ApiError(409, 'ios_disk_space', uiMessage('ios.storage.blocked'));
    if (kind === 'ios-simulator' && row.metrics?.iosStorage) {
      iosDiskReserveGiB = Number(row.ios_disk_reserve_gib ?? DEFAULT_IOS_DISK_RESERVE_GIB);
    }
    // Managed iOS runtimes are alternative launch targets sharing a single Mac slot.
    // The host row lock serializes leases for different runtime IDs too.
    if (kind === 'ios-simulator' && device.runtimeStatus && (await client.query(
      "SELECT 1 FROM sessions WHERE host_id=$1 AND device_kind='ios-simulator' AND state IN ('starting','running','stopping') LIMIT 1", [hostId],
    )).rowCount) throw new ApiError(409, 'device_unavailable', uiMessage('ui.6afc7bfc54b3', {}, 'en'));
    const available = normalizeCapabilities((row.provider_capabilities as Record<string, string[]> | null)?.[kind]);
    const capabilities = normalizeCapabilities(device.capabilities).filter(capability => available.includes(capability));
    if (input.selector && !matchesResource(input.selector, { ...normalizeDeviceMetadata({ ...device, kind, platform: devicePlatform(kind) }),
      supportsLightweight: supportsLightweightIos(row, device),
      id: deviceId, deviceId, kind, hostId, platform: devicePlatform(kind) ?? undefined,
      model: typeof device.model === 'string' ? device.model : undefined, state: String(device.state), capabilities }))
      throw new ApiError(409, 'device_unavailable', uiMessage('error.invalid'));
    if (webAutomation && !capabilities.includes('webdriver')) {
      throw new ApiError(503, 'provider_unavailable', uiMessage('api.provider_unavailable', {}, 'en'));
    }
    try {
      await client.query(
        `INSERT INTO sessions(id,owner_user_id,host_id,profile_id,label,device_kind,device_id,capabilities,state,startup_deadline_at,device_metadata)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,'starting',now()+make_interval(secs => $9::integer),$10)`,
        [id, user.id, hostId, devicePlaceholderProfile(kind), input.label ?? null, kind, deviceId, capabilities, STANDARD_START_TIMEOUT_MS / 1000,
          { ...normalizeDeviceMetadata({ ...device, kind, platform: devicePlatform(kind) }), capabilities }],
      );
      await initializeSessionLease(client, id, leaseTtlSeconds);
    } catch (error) {
      if ((error as { code?: string }).code === '23505') throw new ApiError(409, 'device_unavailable', uiMessage('ui.6afc7bfc54b3', {}, 'en'));
      throw error;
    }
    return true;
  });
  if (created) launchSession(context, id, hostId, { kind, deviceSerial: deviceId,
    ...(kind === 'ios-simulator' && input.selector?.iosLightweight && { iosLightweight: true }),
    ...(iosDiskReserveGiB !== undefined && { iosDiskReserveGiB }) });
  return id;
}
