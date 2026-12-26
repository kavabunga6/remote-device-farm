import type { Pool, PoolClient } from 'pg';
import type { AgentHub } from './agent.js';
import { deviceConflict, diskIdentity } from './virtual-device-launch.js';

type Disposal = { sessionId: string; deviceId: string; diskId: string; removeCard: boolean };

export function temporaryDisk(mode: unknown) {
  return mode === 'new' || mode === 'temporary';
}

// Called only after container teardown. The durable stopping row prevents a
// new decision or writer while the node is deleting this particular volume.
// Never hold a PostgreSQL transaction across a node RPC.
export async function discardStoppedDisk(pool: Pool, hub: Pick<AgentHub, 'command'>, sessionId: string): Promise<Disposal | undefined> {
  const session = (await pool.query('SELECT * FROM sessions WHERE id=$1', [sessionId])).rows[0];
  if (!session?.disk_mode || session.disk_action === 'save' ||
      (session.disk_mode === 'saved' && session.disk_action !== 'discard')) return;
  if (session.state !== 'stopping') throw deviceConflict();
  const device = (await pool.query(
    `SELECT id,disk_id,pinned_image FROM virtual_devices WHERE request_id=$1 AND owner_user_id=$2
     AND host_id=$3 AND pinned_image=$4 AND NOT deleting`,
    [sessionId, session.owner_user_id, session.host_id, session.launch_image])).rows[0];
  if (!device?.disk_id) throw deviceConflict();
  const virtualDevice = diskIdentity(device.disk_id, session.owner_user_id, device.pinned_image);
  const result = await hub.command(session.host_id, session.host_id, 'virtual-device-delete',
    { virtualDevice, confirmId: virtualDevice.id }, 60_000);
  if (result.deleted !== true) throw deviceConflict();
  return { sessionId, deviceId: device.id, diskId: device.disk_id, removeCard: session.disk_mode === 'new' };
}

// Match the volume and lease again after the RPC. A delayed response must
// never clear the boot receipt or settings for a subsequent run.
export async function forgetDiscardedDisk(client: PoolClient, disk: Disposal) {
  const where = ' WHERE id=$1 AND request_id=$2 AND disk_id=$3';
  const reset = disk.removeCard ? 'DELETE FROM virtual_devices'
    : 'UPDATE virtual_devices SET disk_id=NULL,pinned_image=NULL,disk_usage=NULL,host_id=initial_host_id';
  const result = await client.query(reset + where, [disk.deviceId, disk.sessionId, disk.diskId]);
  if (!result.rowCount) throw deviceConflict();
  if (!disk.removeCard) {
    // Preserve this run's launch failure for the phone card. A failed
    // first boot never set booted=true and must not require a disk on retry.
    await client.query('DELETE FROM virtual_device_boots WHERE device_id=$1 AND failed_request IS DISTINCT FROM $2',
      [disk.deviceId, disk.sessionId]);
  }
}
