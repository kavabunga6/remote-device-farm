import type { User } from './auth.js';
import { snapshotName } from './android-boot.js';
import { hasPermission } from './permissions.js';
import type { ServerContext } from './server-context.js';
import { diskIdentity } from './virtual-device-launch.js';

type Snapshot = { name: string; usedBytes: number };
type Usage = { usedBytes: number; snapshotBytes: number; quickBootBytes: number; snapshots: Snapshot[] };
type DeviceRow = {
  id: string; request_id: string; disk_id: string; owner_user_id: string; host_id: string; pinned_image: string;
  state: string; can_measure: boolean; booted: boolean;
  disk_usage?: Usage & { requestId: string; diskId: string; measuredAt: string };
};

function bytes(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

// Never forward arbitrary properties from an agent into a user-facing response.
export function diskUsage(value: unknown): Usage | undefined {
  if (!value || typeof value !== 'object') return;
  const { usedBytes, snapshotBytes, quickBootBytes, snapshots } = value as Partial<Usage>;
  if (!bytes(usedBytes) || !bytes(snapshotBytes) || !bytes(quickBootBytes) ||
      usedBytes < snapshotBytes || quickBootBytes > snapshotBytes ||
      !Array.isArray(snapshots) || snapshots.length > 5) return;
  let remaining = snapshotBytes - quickBootBytes;
  const names = new Set<string>();
  const entries: Snapshot[] = [];
  for (const entry of snapshots) {
    if (!snapshotName(entry?.name) || names.has(entry.name) || !bytes(entry.usedBytes) || entry.usedBytes > remaining) return;
    names.add(entry.name);
    entries.push({ name: entry.name, usedBytes: entry.usedBytes });
    remaining -= entry.usedBytes;
  }
  return { usedBytes, snapshotBytes, quickBootBytes, snapshots: entries };
}

export function snapshotSizes(value: unknown, names: string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const items = Object.entries(value);
  return items.length && items.length <= names.length &&
    items.every(([name, size]) => names.includes(name) && snapshotName(name) && bytes(size))
    ? { snapshotSizes: Object.fromEntries(items) as Record<string, number> } : {};
}

// Populate legacy disks lazily too. No volume access on the list request's
// critical path. One outstanding reader per node, bounded retries on failures.
const pending = new Set<string>();
const retry = new Map<string, number>();

async function refresh({ hub, pool }: ServerContext, row: DeviceRow) {
  const virtualDevice = diskIdentity(row.disk_id, row.owner_user_id, row.pinned_image);
  const result = await hub.command(row.host_id, row.host_id, 'virtual-device-usage', { virtualDevice }, 20_000);
  const data = diskUsage(result.storage);
  if (!data) return false;
  const value = { ...data, measuredAt: new Date().toISOString(), requestId: row.request_id, diskId: row.disk_id };
  await pool.query(
    `UPDATE virtual_devices SET disk_usage=$1
      WHERE id=$2 AND disk_id=$3 AND request_id=$4 AND host_id=$5 AND owner_user_id=$6 AND pinned_image=$7
        AND NOT deleting AND NOT EXISTS (SELECT 1 FROM sessions WHERE id=$4)`,
    [value, row.id, row.disk_id, row.request_id, row.host_id, row.owner_user_id, row.pinned_image]);
  return true;
}

export function storageFields(context: ServerContext, user: User, row: DeviceRow) {
  if (row.state !== 'off' || row.owner_user_id !== user.id || !hasPermission(user, 'sessions.view') ||
      !row.disk_id || !row.pinned_image || !row.request_id || !row.host_id || !row.booted) return {};
  const cached = row.disk_usage;
  if (cached?.requestId === row.request_id && cached.diskId === row.disk_id) {
    const data = diskUsage(cached);
    if (data && Number.isFinite(Date.parse(cached.measuredAt))) {
      const { snapshots, ...sizes } = data;
      const showNames = hasPermission(user, 'sessions.control') && hasPermission(user, 'sessions.create');
      return { storage: { ...sizes, measuredAt: cached.measuredAt, ...(showNames && { snapshots }) } };
    }
  }
  const host = row.host_id;
  if (!row.can_measure || pending.has(host) || pending.size >= 8 ||
      (retry.get(row.disk_id) ?? 0) > Date.now() || !context.hub.hasAgent(host)) return {};
  pending.add(host);
  void refresh(context, row).catch(() => false).then(ok => {
    pending.delete(host);
    if (ok) { retry.delete(row.disk_id); return; }
    if (retry.size >= 1024) retry.delete(retry.keys().next().value!);
    retry.set(row.disk_id, Date.now() + 60_000);
  });
  return {};
}
