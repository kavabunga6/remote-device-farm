import type { PoolClient } from 'pg';
import { ApiError } from './http-common.js';
import { uiMessage } from './messages.js';
import { validDigest } from './image-retention.js';

export const deviceConflict = () => new ApiError(409, 'virtual_device_conflict', uiMessage('vd.incompatible'));

export function diskIdentity(id: string, ownerId: string, image: string) {
  const imageDigest = image.split('@')[1];
  if (!validDigest(imageDigest)) throw deviceConflict();
  return { id, ownerId, imageDigest };
}

export async function pinDeviceImage(client: PoolClient, profile: Record<string, unknown>) {
  const image = String(profile.image);
  const registry = (await client.query("SELECT builtin_address FROM registry_settings WHERE id AND mode='builtin' FOR SHARE")).rows[0];
  const repository = registry?.builtin_address && registry.builtin_address + '/rdf-emulator';
  const [base, digest, extra] = image.split('@');
  if ((await client.query("SELECT 1 FROM image_cleanup_jobs WHERE scope='registry' AND state IN ('queued','running') LIMIT 1")).rowCount) throw deviceConflict();
  if (!repository || !base || (base !== repository && !base.startsWith(repository + ':')) ||
      !validDigest(digest) || extra !== undefined || Object.keys(profile.container_env ?? {}).length ||
      String(profile.emulator_params ?? '').split(/\s+/).includes('-wipe-data') ||
      (await client.query('SELECT 1 FROM image_removals WHERE repository=$1 AND digest=$2', [repository, digest])).rowCount) {
    throw deviceConflict();
  }
  return repository + '@' + digest;
}

// The dispatcher claims the queue row before entering the slot transaction.
// Recheck the claim under the same lock order as stop, including after recovery.
export async function lockDeviceLaunch(client: PoolClient, deviceId: string, sessionId: string,
  ownerId: string, profileId: string, hostId: string, proxyOnly?: boolean) {
  const row = (await client.query(
    `SELECT pinned_image,disk_id,launch_options, EXISTS(SELECT 1 FROM virtual_device_boots WHERE device_id=$1 AND booted) AS booted
     FROM virtual_devices WHERE id=$1 AND request_id=$2 AND owner_user_id=$3 AND profile_id=$4
       AND (host_id IS NULL OR host_id=$5) AND NOT deleting FOR NO KEY UPDATE`,
    [deviceId, sessionId, ownerId, profileId, hostId])).rows[0];
  if (!row || (row.launch_options?.proxyOnly === true) !== (proxyOnly === true) || !(await client.query(
    `SELECT 1 FROM queue_entries WHERE id=$1 AND session_id=id AND virtual_device_id=$2 AND user_id=$3
       AND state='assigned' AND resolved_at IS NULL FOR UPDATE`, [sessionId, deviceId, ownerId])).rowCount) {
    throw deviceConflict();
  }
  if (!row.pinned_image) return;
  return { image: String(row.pinned_image), virtualDevice: {
    ...diskIdentity(row.disk_id, ownerId, row.pinned_image), requireExisting: Boolean(row.booted),
  } };
}
