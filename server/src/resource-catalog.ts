import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { ApiError } from './http-common.js';
import { allowedProfileIds } from './teams.js';
import { assertProfileHostArchitecture } from './profile-host.js';
import { assertHostLaunchOptions, normalizeProfileResources, resolveLaunchOptions } from './launch-options.js';
import { resolveProfileLaunch } from './profile-launch.js';
import { hostGpuBackend } from './gpu-modes.js';
import { devicePlaceholderProfile } from './device-session.js';
import { normalizePhysicalDevices, normalizeProviderStatuses, normalizeCapabilities, sessionCapabilities, type DeviceAvailability, type DeviceDescriptor } from './generated/device-contract.js';
import { matchesResourceSelector, parseResourceSelector, type ResourceSelector } from './resource-selector.js';
import { uiMessage } from './messages.js';
import { iosDiskSpaceBlocked, supportsLightweightIos } from './ios-node.js';

export type Resource = ResourceSelector & {
  id: string; hostId: string; name: string; state: DeviceAvailability; capabilities: NonNullable<ResourceSelector['capabilities']>;
  selector: ResourceSelector;
  runtimeStatus?: DeviceDescriptor['runtimeStatus'];
  runtimeInstallGiB?: number;
  supportsLightweight?: boolean;
  diskSpaceBlocked?: boolean;
};
type Actor = { id: string; role: string };
const opaqueId = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

type CatalogOptions = { includeBusy?: boolean; selector?: ResourceSelector; cursor?: string };
type Cursor = { host: string; profile: string | null; maxHost: string; maxProfile: string };
const encode = (cursor: Cursor) => Buffer.from(JSON.stringify(cursor)).toString('base64url');

/** Each scan holds at most one host's inventory and 100 profiles, never the host/profile product. */
export async function resourcePage(pool: Pool, user: Actor, options: CatalogOptions = {}): Promise<{ resources: Resource[]; nextCursor: string | null; truncated: boolean }> {
  let cursor: Cursor;
  if (options.cursor !== undefined) {
    try {
      if (options.cursor.length > 2048) throw new Error();
      cursor = JSON.parse(Buffer.from(options.cursor, 'base64url').toString());
      if (!cursor || typeof cursor.host !== 'string' || typeof cursor.maxHost !== 'string' || typeof cursor.maxProfile !== 'string' ||
          (cursor.profile !== null && typeof cursor.profile !== 'string')) throw new Error();
    } catch { throw new ApiError(400, 'invalid_resource_cursor', uiMessage('error.invalid')); }
  } else {
    const bounds = (await pool.query(`SELECT (SELECT max(id) FROM hosts) AS host,(SELECT max(id) FROM profiles) AS profile`)).rows[0];
    cursor = { host: '', profile: null, maxHost: bounds.host ?? '', maxProfile: bounds.profile ?? '' };
  }
  const selector = options.selector;
  const hosts = await pool.query(`SELECT h.*,
    (SELECT count(*)::integer FROM host_slots s WHERE s.host_id=h.id AND s.session_id IS NOT NULL) AS occupied
    FROM hosts h WHERE h.removed_at IS NULL AND NOT h.disabled AND h.id<=$3
      AND (h.id>$1 OR (h.id=$1 AND $2::boolean)) AND ($4::text IS NULL OR h.id=$4)
    ORDER BY h.id LIMIT 1`, [cursor.host, cursor.profile !== null, cursor.maxHost, selector?.hostId ?? null]);
  const hostId = hosts.rows[0]?.id;
  if (!hostId) return { resources: [], nextCursor: null, truncated: false };
  const afterProfile = hostId === cursor.host ? cursor.profile : null;
  const profiles = !selector || selector.kind === 'emulator' ? await pool.query(`SELECT * FROM profiles
    WHERE enabled=true AND removed_at IS NULL AND id NOT LIKE 'device-%' AND id>$1 AND id<=$2
      AND ($3::text IS NULL OR id=$3) AND ($4::text IS NULL OR android_version=$4)
      AND ($5::text IS NULL OR COALESCE(device_type,'mobile')=$5) ORDER BY id LIMIT 100`,
    [afterProfile ?? '', cursor.maxProfile, selector?.profileId ?? null, selector?.osVersion ?? null, selector?.deviceType ?? null]) : { rows: [] };
  // Refresh team policy once per page, rather than one query for every host/profile pair.
  const allowedIds = await allowedProfileIds(pool, user);
  const allowed = allowedIds && new Set(allowedIds);
  const permitted = profiles.rows.filter(profile => !allowed || allowed.has(String(profile.id)));
  const kinds = new Set<string>();
  for (const kind of ['usb-android', 'browser', 'ios-simulator'] as const)
    if ((!selector || selector.kind === kind) && (!allowed || allowed.has(devicePlaceholderProfile(kind)))) kinds.add(kind);
  const active = await pool.query("SELECT host_id,device_kind,device_id FROM sessions WHERE host_id=$1 AND device_kind<>'emulator' AND state IN ('starting','running','stopping')", [hostId]);
  const leased = new Set(active.rows.map(row => JSON.stringify([row.host_id, row.device_kind, row.device_id])));
  const resources: Resource[] = [];
  const add = (selector: ResourceSelector, name: string, state: DeviceAvailability, runtime: Partial<Pick<Resource, 'runtimeStatus' | 'runtimeInstallGiB' | 'diskSpaceBlocked' | 'supportsLightweight'>> = {}) => {
    if (options.includeBusy === false && state !== 'free') return;
    const canonical = parseResourceSelector(selector);
    if (options.selector && !matchesResourceSelector({ ...canonical, iosLightweight: runtime.supportsLightweight }, options.selector)) return;
    resources.push({ ...canonical, id: opaqueId(selector.hostId!, selector.kind, selector.deviceId ?? selector.profileId!),
      hostId: selector.hostId!, name, state, capabilities: selector.capabilities ?? [], selector: canonical,
      ...runtime });
  };
  for (const host of hosts.rows) {
    const live = host.status === 'online' && host.last_seen_at && Date.now() - new Date(host.last_seen_at).getTime() <= 45_000;
    const providers = normalizeProviderStatuses(host.provider_status);
    const providerCaps = host.provider_capabilities ?? {};
    for (const device of afterProfile === null ? normalizePhysicalDevices(host.devices) : []) {
      if (!kinds.has(device.kind)) continue;
      const provider = providers.find(item => item.kind === device.kind);
      const ready = provider?.status === 'ready';
      const capabilities = normalizeCapabilities(device.capabilities).filter(cap => normalizeCapabilities(providerCaps[device.kind]).includes(cap)).sort();
      let state: DeviceAvailability = !live ? 'offline' : !ready ? 'unverified' : device.state;
      if (state === 'free' && (leased.has(JSON.stringify([host.id, device.kind, device.id])) ||
          device.runtimeStatus && active.rows.some(row => row.device_kind === 'ios-simulator'))) state = 'busy';
      if (state === 'free' && (device.kind === 'browser' || device.kind === 'ios-simulator') && !capabilities.includes('webdriver')) state = 'unverified';
      const diskSpaceBlocked = live && ready && iosDiskSpaceBlocked(host, device);
      if (state === 'free' && diskSpaceBlocked) state = 'unverified';
      add({ kind: device.kind, platform: device.platform, hostId: String(host.id), deviceId: device.id, capabilities,
        ...(device.osVersion ? { osVersion: device.osVersion } : {}), ...(device.model ? { model: device.model } : {}),
        ...(device.browserName ? { browserName: device.browserName } : {}), ...(device.browserVersion ? { browserVersion: device.browserVersion } : {}),
        ...(device.browserProfile ? { browserProfile: device.browserProfile } : {}) }, device.model ?? device.id, state, {
        ...(supportsLightweightIos(host, device) && { supportsLightweight: true }),
        ...(device.runtimeStatus && { runtimeStatus: device.runtimeStatus }),
        ...(device.runtimeInstallGiB != null && { runtimeInstallGiB: device.runtimeInstallGiB }),
        ...(diskSpaceBlocked && { diskSpaceBlocked: true }),
      });
    }
    if (!live || (providers.length && !providers.some(item => item.kind === 'emulator' && item.status === 'ready'))) continue;
    const capacity = Math.min(Number(host.slots), host.slot_cap == null ? Infinity : Number(host.slot_cap));
    if (capacity <= 0) continue;
    for (const raw of permitted) {
      try {
        const profile = normalizeProfileResources(raw);
        assertProfileHostArchitecture(profile, host.metrics ?? {});
        const options = resolveLaunchOptions(profile, {}, user);
        assertHostLaunchOptions(options, host.metrics ?? {});
        const launch = resolveProfileLaunch({ ...profile, memory_mb: options.memoryMb });
        if (options.cpu > Number(host.slot_cpu) || launch.memoryMb > Number(host.slot_memory_mb) || (launch.gpuMode === 'nvidia' && !hostGpuBackend(host.metrics))) continue;
        const capabilities = sessionCapabilities('emulator', providerCaps.emulator).sort();
        add({ kind: 'emulator', hostId: String(host.id), profileId: String(profile.id), osVersion: String(profile.android_version),
          deviceType: (profile.device_type ?? 'mobile') as ResourceSelector['deviceType'], capabilities }, String(profile.name), Number(host.occupied) >= capacity ? 'busy' : 'free');
      } catch (error) { if (!(error instanceof ApiError)) throw error; }
    }
  }
  const nextCursor = encode({ ...cursor, host: String(hostId), profile: profiles.rows.length === 100 ? String(profiles.rows.at(-1)!.id) : null });
  return { resources, nextCursor, truncated: true };
}

export async function* resourcePages(pool: Pool, user: Actor, options: CatalogOptions = {}) {
  let cursor = options.cursor;
  do {
    const page = await resourcePage(pool, user, { ...options, cursor });
    yield page.resources;
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
}

/** Display pagination is deliberately independent of allocation's exhaustive, bounded-memory scan. */
export async function listResourcePage(pool: Pool, user: Actor, options: CatalogOptions = {}) {
  const resources: Resource[] = [];
  let cursor: string | undefined;
  let pageNumber = 0;
  if (options.cursor !== undefined) {
    try {
      if (options.cursor.length > 2048) throw new Error();
      const value = JSON.parse(Buffer.from(options.cursor, 'base64url').toString());
      if (!value || typeof value.scan !== 'string' || !value.scan || !Number.isSafeInteger(value.page) || value.page < 1) throw new Error();
      cursor = value.scan; pageNumber = value.page;
    } catch { throw new ApiError(400, 'invalid_resource_cursor', uiMessage('error.invalid')); }
  }
  if (pageNumber >= 10_000) throw new ApiError(503, 'resource_catalog_limit', uiMessage('api.provider_unavailable'));
  const finish = (scan: string | null) => ({ resources, truncated: scan !== null,
    nextCursor: scan === null ? null : Buffer.from(JSON.stringify({ scan, page: pageNumber + 1 })).toString('base64url') });
  for (let scanned = 0; ; scanned++) {
    const page = await resourcePage(pool, user, { ...options, cursor });
    if (resources.length + page.resources.length > 1000)
      return finish(cursor!);
    resources.push(...page.resources);
    if (!page.nextCursor || resources.length === 1000 || scanned >= 99)
      return finish(page.nextCursor);
    cursor = page.nextCursor;
  }
}
