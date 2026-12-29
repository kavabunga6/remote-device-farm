import type { PoolClient } from 'pg';
import type { User } from './auth.js';
import { ApiError } from './http-common.js';
import { uiMessage } from './messages.js';
import { MAX_QUEUE_ENTRIES_PER_USER } from './queue-dispatcher.js';
import { assertEmulatorCpu } from './node-policy.js';
import { hostGpuBackend } from './gpu-modes.js';
import { selectNetwork, type NetworkSelection } from './profile-network.js';
import { assertLaunchOverridesAllowed } from './launch-permissions.js';
import { assertHostLaunchOptions, assertLaunchOptionsAccess, type LaunchOptions, resolveLaunchOptions } from './launch-options.js';
import { assertProfileHostArchitecture } from './profile-host.js';
import { type GpuMode, resolveProfileLaunch } from './profile-launch.js';
import { assertProfileAllowed } from './session-policy.js';
import { selectedAdbKey } from './user-adb-keys.js';

export async function validateQueuedProfile(client: PoolClient, user: User, profileId: string,
  hostId: string | null, launchOptions: LaunchOptions, requestedGpuMode?: GpuMode, selection: NetworkSelection = {}) {
  assertLaunchOptionsAccess(launchOptions, user);
  await assertProfileAllowed(client, user, profileId);
  const profile = await client.query('SELECT * FROM profiles WHERE id=$1 AND enabled=true FOR SHARE', [profileId]);
  if (!profile.rowCount) throw new ApiError(404, 'profile_not_found', uiMessage('ui.999930725d06', {}, 'en'));
  const network = selectNetwork(profile.rows[0]!, launchOptions, selection);
  await assertLaunchOverridesAllowed(client, user, profile.rows[0]!, launchOptions, network.override);
  const resolvedOptions = resolveLaunchOptions(profile.rows[0]!, network.effective, user);
  const launch = resolveProfileLaunch({ ...profile.rows[0]!, memory_mb: resolvedOptions.memoryMb }, requestedGpuMode);
  if (hostId) {
    const host = await client.query('SELECT id,metrics,provider_status,slot_mode,slot_cpu,slot_memory_mb FROM hosts WHERE id=$1 AND removed_at IS NULL FOR SHARE', [hostId]);
    if (!host.rowCount) throw new ApiError(404, 'host_not_found', uiMessage('ui.b7a0091f953e', {}, 'en'));
    assertProfileHostArchitecture(profile.rows[0]!, host.rows[0].metrics ?? {});
    assertHostLaunchOptions(resolvedOptions, host.rows[0].metrics ?? {});
    if (launch.gpuMode === 'nvidia' && !hostGpuBackend(host.rows[0]?.metrics)) {
      throw new ApiError(409, 'gpu_unavailable', uiMessage('ui.f6db63e49d3b', {}, 'en'));
    }
    if (resolvedOptions.cpu > Number(host.rows[0].slot_cpu) || launch.memoryMb > Number(host.rows[0].slot_memory_mb)) {
      throw new ApiError(409, 'profile_too_large', uiMessage('ui.5ae180683b19', {}, 'en'));
    }
    // A queued request may wait for running sessions to give back their CPU.
    assertEmulatorCpu(host.rows[0], resolvedOptions.cpu);
  }
  return { profile: profile.rows[0]!, resolvedOptions, launch, preset: network.preset };
}

export async function queueAdbKey(client: PoolClient, user: User, requestedAdbKeyId?: string | null) {
  const count = await client.query("SELECT count(*)::integer AS total FROM queue_entries WHERE user_id=$1 AND (state='waiting' OR (state='assigned' AND resolved_at IS NULL))", [user.id]);
  if (Number(count.rows[0]?.total || 0) >= MAX_QUEUE_ENTRIES_PER_USER) {
    throw new ApiError(409, 'queue_full', uiMessage('ui.6c148d99dd3d', { p0: MAX_QUEUE_ENTRIES_PER_USER }, 'en'));
  }
  const preferred = requestedAdbKeyId === undefined
    ? await client.query('SELECT default_adb_key_id FROM user_preferences WHERE user_id=$1', [user.id]) : null;
  const adbKeyId = requestedAdbKeyId === undefined ? (preferred?.rows[0]?.default_adb_key_id as string | undefined) ?? null : requestedAdbKeyId;
  await selectedAdbKey(client, user.id, adbKeyId);
  return adbKeyId;
}
