import { parseProxyChoice, proxyForQueue, invalidProxy } from './android-proxy.js';
import { requestedNetwork } from './profile-network.js';
import { savedBoot } from './android-boot.js';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { PoolClient } from 'pg';
import type { User } from './auth.js';
import { transaction } from './db.js';
import { ApiError, boundedString } from './http-common.js';
import { parseLaunchOptions } from './launch-options.js';
import { uiMessage } from './messages.js';
import { queueAdbKey, validateQueuedProfile } from './queue-validation.js';
import type { ServerContext } from './server-context.js';
import { assertUserActive } from './user-removal.js';
import { assertPermission } from './permissions.js';
import { deviceConflict, diskIdentity, pinDeviceImage } from './virtual-device-launch.js';

export const missingDevice = () => new ApiError(404, 'not_found', uiMessage('ui.0969eab86273', {}, 'en'));
const busy = () => new ApiError(409, 'device_busy', uiMessage('vd.busy'));
const invalid = () => new ApiError(400, 'invalid_device', uiMessage('ui.e5e582bcdf15', {}, 'en'));
type Context = Pick<ServerContext, 'pool' | 'hub' | 'config'>;

function parseDevice(input: Record<string, unknown>) {
  const name = boundedString(input.name, 60);
  const profileId = boundedString(input.profileId, 100);
  const hostId = input.hostId == null ? null : boundedString(input.hostId, 100);
  const persistent = input.persistent === undefined ? false : input.persistent;
  if (!name || !profileId || hostId === '' || typeof persistent !== 'boolean' || (persistent && !hostId)
    || /[\x00-\x1f\x7f]/.test(name) || Object.keys(input).some(key => !['name','profileId','hostId','persistent','model','display','proxyOnly'].includes(key))) throw invalid();
  const options = parseLaunchOptions({ model: input.model, display: input.display, proxyOnly: input.proxyOnly });
  return { name, profileId, hostId, persistent, options };
}

export async function createDevice(context: Context, user: User, body: Record<string, unknown>, key?: string) {
  const { name, profileId, hostId, persistent, options } = parseDevice(body);
  const selection = requestedNetwork(body.proxyOnly === false, options);
  // Probe before acquiring database locks. Idempotent retries of a committed
  // create must also work while the original node is offline.
  const retry = key && (await context.pool.query(
    'SELECT 1 FROM virtual_devices WHERE owner_user_id=$1 AND create_key=$2', [user.id, key])).rowCount;
  const repository = persistent && hostId && !retry ? await context.hub.requireDiskAgent(hostId) : null;
  return transaction(context.pool, async client => {
    await assertUserActive(client, user.id);
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['devices:' + user.id]);
    if (key) {
      const prior = (await client.query('SELECT * FROM virtual_devices WHERE owner_user_id=$1 AND create_key=$2', [user.id, key])).rows[0];
      if (prior) {
        if (prior.name !== name || prior.profile_id !== profileId || prior.initial_host_id !== hostId ||
            prior.initial_persistent !== persistent || prior.launch_options.model !== options.model ||
            (prior.initial_network == null ? prior.launch_options.proxyOnly !== options.proxyOnly : prior.initial_network !== selection) ||
            !isDeepStrictEqual(prior.launch_options.display, options.display)) {
          throw new ApiError(409, 'idempotency_conflict', uiMessage('ui.56a9d3126681', {}, 'en'));
        }
        return { id: String(prior.id), created: false };
      }
    }
    const { profile, resolvedOptions } = await validateQueuedProfile(client, user, profileId, hostId, options,
      undefined, { direct: body.proxyOnly === false });
    // Saved disks retain isolation, never the upstream or its credentials.
    if (resolvedOptions.proxyOnly) options.proxyOnly = true;
    if (profileId.startsWith('device-') || profile.removed_at || (profile.device_type && profile.device_type !== 'mobile')) throw deviceConflict();
    const image = persistent ? await pinDeviceImage(client, profile) : null;
    if (image && image.split('@')[0] !== repository) throw deviceConflict();
    const id = randomUUID();
    await client.query(
      `INSERT INTO virtual_devices(id,owner_user_id,name,profile_id,host_id,launch_options,pinned_image,create_key,
          initial_host_id,initial_persistent,disk_id,initial_network)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$5,$9,$10,$11)`, [id, user.id, name, profileId, hostId, options, image, key ?? null, persistent, image ? id : null, selection]);
    return { id, created: true };
  });
}

// Read the session in a new statement after locking the claim. In READ COMMITTED
// a single join could otherwise see a pre-reservation snapshot after a lock wait.
async function lockRun(client: PoolClient, user: User, id: string) {
  const device = (await client.query(
    'SELECT * FROM virtual_devices WHERE id=$1 AND owner_user_id=$2 FOR NO KEY UPDATE', [id, user.id])).rows[0];
  if (!device) return;
  const claim = device.request_id && (await client.query(
    'SELECT state,resolved_at FROM queue_entries WHERE id=$1 FOR UPDATE', [device.request_id])).rows[0];
  const session = device.request_id && (await client.query(
    'SELECT id,state,host_id FROM sessions WHERE id=$1 AND owner_user_id=$2 FOR UPDATE', [device.request_id, user.id])).rows[0];
  const pending = claim?.state === 'waiting' || (claim?.state === 'assigned' && !claim.resolved_at);
  return { device, session, pending };
}

export async function startDevice(context: Context, user: User, id: string, key?: string, saveOnStop = false, expectedRequestId?: unknown, boot: Record<string, unknown> = {}) {
  const endpoint = boot.proxy === undefined ? undefined : parseProxyChoice(boot.proxy);
  const proxy = await proxyForQueue(context, endpoint, key);
  return transaction(context.pool, async client => {
    await assertUserActive(client, user.id);
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['queue:' + user.id]);
    const run = await lockRun(client, user, id);
    if (!run) throw missingDevice();
    const { device, session, pending } = run;
    if (device.deleting || session?.state === 'stopping') throw busy();
    // Older cards can retain snapshot capabilities after their disk was discarded.
    // A cold start keeps the device settings but cannot reuse that disk's boot options.
    const stored = { ...device.launch_options };
    if (proxy && stored.proxyOnly !== true) throw invalidProxy();
    if (!device.pinned_image) {
      delete stored.quickBoot;
      delete stored.snapshots;
      delete stored.snapshotGpuMode;
      delete stored.snapshot;
    }
    const { options, gpuMode, choice } = savedBoot(stored, boot, Boolean(device.pinned_image));
    if (choice.snapshot) assertPermission(user, 'sessions.control');
    if (key) {
      const prior = (await client.query(
        'SELECT id,save_on_stop,launch_options,request_fingerprint FROM queue_entries WHERE virtual_device_id=$1 AND device_start_key=$2', [id, key])).rows[0];
      if (prior) {
        if (prior.id !== device.request_id || prior.save_on_stop !== saveOnStop ||
            (prior.request_fingerprint ?? null) !== (proxy?.fingerprint ?? null) ||
            prior.launch_options.quickBoot !== choice.quickBoot || prior.launch_options.snapshot !== choice.snapshot) throw new ApiError(409, 'idempotency_conflict', uiMessage('ui.56a9d3126681', {}, 'en'));
        return prior.id as string;
      }
    }
    await proxy?.check(client);
    // A replay of this operation was handled above. A new operation must
    // still refer to the last run the caller observed, including no run yet.
    if (expectedRequestId !== undefined && expectedRequestId !== device.request_id) {
      throw new ApiError(409, 'disk_decision_conflict', uiMessage('error.conflict'));
    }
    if (session || pending) {
      // A second distinct operation must not receive a false acknowledgement.
      if (key || choice.quickBoot || choice.snapshot || proxy) throw busy();
      return device.request_id as string;
    }
    const { profile, resolvedOptions, launch } = await validateQueuedProfile(client, user, device.profile_id, device.host_id, parseLaunchOptions(options), gpuMode, { frozen: true, choice: endpoint });
    if (profile.removed_at || (profile.device_type && profile.device_type !== 'mobile')) throw deviceConflict();
    const adbKey = await queueAdbKey(client, user);
    const requestId = randomUUID();
    await client.query(
      `INSERT INTO queue_entries(id,user_id,profile_id,host_id,label,expires_at,gpu_mode,adb_key_id,
         launch_options,disk_gb,sdcard_gb,virtual_device_id,device_start_key,save_on_stop,android_proxy_secret,request_fingerprint)
       VALUES($1,$2,$3,$4,$5,now()+make_interval(mins=>$6::integer),$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
      [requestId, user.id, device.profile_id, device.host_id, device.name, context.config.queueTtlMinutes,
        launch.gpuMode, adbKey, resolvedOptions, resolvedOptions.diskGb, resolvedOptions.sdCardMb / 1024, id, key ?? null, saveOnStop, proxy?.sealed ?? null, proxy?.fingerprint ?? null]);
    await client.query('UPDATE virtual_devices SET request_id=$2,disk_usage=NULL,launch_options=$3 WHERE id=$1', [id, requestId, stored]);
    return requestId;
  });
}

export async function stopDevice(context: Context, user: User, id: string, expectedRequestId?: unknown) {
  const stop = await transaction(context.pool, async client => {
    const run = await lockRun(client, user, id);
    if (!run) throw missingDevice();
    const { device, session, pending } = run;
    if (expectedRequestId !== undefined && (typeof expectedRequestId !== 'string' ||
        expectedRequestId !== device.request_id || (session ? session.state !== 'starting' : !pending))) {
      throw new ApiError(409, 'disk_decision_conflict', uiMessage('vd.decisionConflict'));
    }
    if (session) {
      if (session.state === 'stopping') return;
      await client.query("UPDATE sessions SET state='stopping' WHERE id=$1", [session.id]);
      return session;
    }
    if (pending) await client.query(
      "UPDATE queue_entries SET state='cancelled',session_id=NULL,resolved_at=now() WHERE id=$1", [device.request_id]);
  });
  if (stop) context.hub.stopSession(stop.host_id, stop.id, stop.state === 'starting');
}

export async function deleteDevice(context: Context, user: User, id: string, confirmId: unknown, expectedRequestId: unknown) {
  const disk = await transaction(context.pool, async client => {
    const run = await lockRun(client, user, id);
    if (!run) return; // A retried DELETE is safe, including after a lost response.
    const { device, session, pending } = run;
    if (session || pending) throw busy();
    // Each launch replaces request_id, even if it reuses the same volume.
    // Verify the exact confirmation under the same lock as startDevice.
    // Legacy callers may still remove an empty card or a never-started phone.
    if ((expectedRequestId !== undefined || (device.pinned_image && device.request_id)) &&
        expectedRequestId !== device.request_id) {
      throw new ApiError(409, 'disk_decision_conflict', uiMessage('error.conflict'));
    }
    if (!device.pinned_image) {
      await client.query('DELETE FROM virtual_devices WHERE id=$1', [id]);
      return;
    }
    if (confirmId !== id) throw new ApiError(409, 'confirmation_required', uiMessage('vd.confirm'));
    // Commit the fence before calling the node. A lost acknowledgement must
    // never permit a new writer. Repeating the same DELETE reconciles it.
    await client.query('UPDATE virtual_devices SET deleting=true WHERE id=$1', [id]);
    return { host: String(device.host_id), virtualDevice: diskIdentity(device.disk_id, user.id, device.pinned_image) };
  });
  if (!disk) return;
  const result = await context.hub.command(disk.host, disk.host, 'virtual-device-delete',
    { virtualDevice: disk.virtualDevice, confirmId: disk.virtualDevice.id }, 60_000);
  if (result.deleted !== true) throw busy();
  await context.pool.query('DELETE FROM virtual_devices WHERE id=$1 AND owner_user_id=$2 AND deleting', [id, user.id]);
}
