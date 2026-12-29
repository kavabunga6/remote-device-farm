import type { Pool } from 'pg';
import { validDigest } from './image-retention.js';
import type { ActiveSessionReport } from './agent-report.js';

export type LeaseRecord = {
  id: string; host_id: string; state: 'starting' | 'running' | 'stopping'; owner_user_id: string;
  launch_options?: { proxyOnly?: boolean };
  device_kind?: string; container_id?: string | null; disk_mode?: string; launch_image?: string;
};
type Binding = { request_id: string; disk_id: string; owner_user_id: string; pinned_image: string };

// One query for the entire snapshot. Never infer a disk's owner from the node report.
export async function diskBindings(pool: Pool, hostId: string, rows: LeaseRecord[]) {
  const ids = rows.filter(row => row.disk_mode && row.state !== 'stopping').map(row => row.id);
  if (!ids.length) return new Map<string, Binding>();
  const result = await pool.query<Binding>(
    'SELECT request_id,disk_id,owner_user_id,pinned_image FROM virtual_devices ' +
    'WHERE host_id=$1 AND request_id=ANY($2::uuid[]) AND NOT deleting', [hostId, ids]);
  return new Map(result.rows.map(row => [row.request_id, row]));
}

// The launch reply and a later inventory must prove the same disk binding.
function matchesDisk(expected: unknown, reported: unknown): boolean {
  if (!expected || typeof expected !== 'object' || !reported || typeof reported !== 'object') return false;
  const { id, ownerId, imageDigest } = expected as Record<string, unknown>;
  const actual = reported as Record<string, unknown>;
  return typeof id === 'string' && id.length > 0 && typeof ownerId === 'string' && ownerId.length > 0 &&
    validDigest(imageDigest) && actual.id === id && actual.ownerId === ownerId && actual.imageDigest === imageDigest;
}

// A legacy agent may report a working gateway without the session firewall.
export function confirmedProxyStart(result: Record<string, unknown>): boolean {
  return result.proxyOnly === true && result.proxyGuard === 'nft-v1' && result.bootReady === true &&
    result.preparing !== true && result.recoveryPending !== true &&
    typeof result.containerId === 'string' && result.containerId.length > 0;
}

export function confirmedDiskStart(expected: unknown, result: Record<string, unknown>): boolean {
  return result.bootReady === true && result.preparing !== true && result.recoveryPending !== true &&
    typeof result.containerId === 'string' && result.containerId.length > 0 &&
    matchesDisk(expected, result.virtualDevice);
}

export function canResume(row: LeaseRecord, report: ActiveSessionReport, disk?: Binding): boolean {
  if ((row.launch_options?.proxyOnly === true) !== (report.proxyOnly === true)) return false;
  if (report.proxyOnly && !confirmedProxyStart(report)) return false;
  if (report.preparing || report.recoveryPending) return false;
  if (row.device_kind && row.device_kind !== 'emulator') return !row.disk_mode && report.virtualDevice === undefined;
  if (!report.bootReady || !report.containerId || (row.container_id && row.container_id !== report.containerId)) return false;
  if (!row.disk_mode) return report.virtualDevice === undefined;
  if (!disk?.disk_id || disk.request_id !== row.id || disk.owner_user_id !== row.owner_user_id ||
      !disk.pinned_image || disk.pinned_image !== row.launch_image) return false;
  return matchesDisk({
    id: disk.disk_id, ownerId: row.owner_user_id, imageDigest: disk.pinned_image.split('@')[1],
  }, report.virtualDevice);
}
