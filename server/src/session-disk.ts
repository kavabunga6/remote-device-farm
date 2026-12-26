import { diskOptions } from './android-boot.js';
import type { GpuMode } from './gpu-modes.js';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { transaction } from './db.js';
import type { ServerContext } from './server-context.js';
import { ApiError, type Session } from './http-common.js';
import type { User } from './auth.js';
import { assertPermission } from './permissions.js';
import { uiMessage } from './messages.js';
import { supportsAvdImage } from './avd-image.js';
import { deviceConflict, diskIdentity, pinDeviceImage } from './virtual-device-launch.js';
import type { ResolvedLaunchOptions } from './launch-options.js';

type Context = Pick<ServerContext, 'pool' | 'hub' | 'config'>;

const conflict = () => new ApiError(409, 'disk_decision_conflict', uiMessage('vd.decisionConflict'));
const invalid = () => new ApiError(400, 'invalid_disk_decision', uiMessage('vd.invalidDecision'));

function savedName(label: string | null | undefined, profile: string, sessionId: string) {
  return label?.trim() || (profile.slice(0, 48) + ' · ' + sessionId.slice(0, 8));
}

export async function renameSession({ pool }: Context, session: Session, label: string | null) {
  if (!session.diskMode) {
    await pool.query('UPDATE sessions SET label=$2 WHERE id=$1', [session.id, label]);
    return;
  }
  await transaction(pool, async client => {
    // Same lock order as start/stop. A name supplied with an API creation key
    // is part of its idempotency contract, not the current lease's label.
    await client.query(
      `UPDATE virtual_devices SET name=$3 WHERE request_id=$1 AND owner_user_id=$2
       AND create_key IS NULL AND pinned_image IS NOT NULL AND NOT deleting`,
      [session.id, session.ownerId, savedName(label, session.profileName ?? session.profileId, session.id)]);
    const renamed = await client.query(
      'UPDATE sessions SET label=$3 WHERE id=$1 AND owner_user_id=$2 RETURNING id',
      [session.id, session.ownerId, label]);
    if (!renamed.rowCount) throw conflict();
  });
}

export function saveOnStop(value: unknown): boolean {
  if (value !== undefined && typeof value !== 'boolean') throw invalid();
  return value === true;
}

// Probe immutable image metadata before reserving a slot or taking locks. A
// legacy image must remain launchable, without advertising a Save action.
export async function probeSessionDisk({ pool, hub, config }: Context, profileId: string, hostId: string, snapshots = false) {
  const { rows } = await pool.query('SELECT image,device_type FROM profiles WHERE id=$1 AND enabled', [profileId]);
  const profile = rows[0];
  if (!profile || profileId.startsWith('device-') || (profile.device_type && profile.device_type !== 'mobile')) return;
  const [base, digest] = String(profile.image).split('@');
  if (!base || !digest) return;
  const repository = await hub.requireDiskAgent(hostId).catch(() => undefined);
  if (!repository || (base !== repository && !base.startsWith(repository + ':'))) return;
  if (await supportsAvdImage(config, digest, snapshots)) return repository + '@' + digest;
}

type Candidate = {
  sessionId: string; ownerId: string; hostId: string; profile: Record<string, unknown>;
  options: ResolvedLaunchOptions; gpuMode: GpuMode; deviceId?: string; label?: string | null;
};

export async function reserveSessionDisk(client: PoolClient, candidate: string, run: Candidate) {
  const { sessionId, ownerId, hostId, profile, options, deviceId } = run;
  if (options.privileged || options.emulatorParams.split(/\s+/).includes('-wipe-data') ||
      (profile.device_type && profile.device_type !== 'mobile')) return;
  const image = await pinDeviceImage(client, profile).catch(error => {
    if (error instanceof ApiError && error.code === 'virtual_device_conflict') return;
    throw error;
  });
  if (!image || image !== candidate) return;
  const id = randomUUID();
  if (deviceId) {
    // lockDeviceLaunch already locked the phone and checked its queue claim.
    const updated = await client.query(
      `UPDATE virtual_devices SET disk_id=$1,pinned_image=$2,host_id=$3
       WHERE id=$4 AND request_id=$5 AND owner_user_id=$6 AND pinned_image IS NULL AND NOT deleting`,
      [id, image, hostId, deviceId, sessionId, ownerId]);
    if (!updated.rowCount) throw deviceConflict();
  } else {
    // Hidden until saved. Pinning now protects the image/profile against
    // concurrent maintenance, including when a session is recovered.
    const name = savedName(run.label, String(profile.name), sessionId);
    await client.query(
      `INSERT INTO virtual_devices(id,disk_id,owner_user_id,name,profile_id,host_id,launch_options,pinned_image,request_id)
       VALUES($1,$1,$2,$3,$4,$5,$6,$7,$8)`,
      [id, ownerId, name, profile.id, hostId, diskOptions(options, run.gpuMode), image, sessionId]);
  }
  return { image, virtualDevice: { ...diskIdentity(id, ownerId, image), requireExisting: false } };
}

// One compare-and-set binds the decision to this exact lease. A stale UI,
// concurrent timeout, or retry with the opposite action cannot change it.
export async function stopWithData({ pool }: Context, session: Session, user: User, body: unknown) {
  if (session.ownerId !== user.id) throw new ApiError(403, 'forbidden', uiMessage('roles.permissionDenied'));
  const input = body as Record<string, unknown>;
  if (input?.expectedState === 'starting' && Object.keys(input).length === 1) {
    const cancelled = await pool.query(
      "UPDATE sessions SET state='stopping' WHERE id=$1 AND owner_user_id=$2 AND state='starting' RETURNING id",
      [session.id, user.id]);
    if (!cancelled.rowCount) throw conflict();
    return;
  }
  if (!input || input.confirmId !== session.id || (input.dataAction !== 'save' && input.dataAction !== 'discard') ||
      Object.keys(input).some(k => k !== 'dataAction' && k !== 'confirmId')) throw invalid();
  if (input.dataAction === 'save' && session.diskMode !== 'saved') {
    assertPermission(user, 'sessions.create');
    assertPermission(user, 'sessions.view');
  }
  const result = await pool.query(
    `UPDATE sessions SET state='stopping',disk_action=$3
     WHERE id=$1 AND owner_user_id=$2 AND disk_mode IS NOT NULL AND
       (state='running' OR (state='stopping' AND disk_action=$3)) RETURNING id`,
    [session.id, user.id, input.dataAction]);
  if (!result.rowCount) throw conflict();
}
