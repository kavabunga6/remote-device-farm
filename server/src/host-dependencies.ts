import type { PoolClient } from 'pg';

// Call after locking the host. A stopped session has no slot, but its disk is
// still pinned to the agent. Neither removal nor token rotation can orphan it.
export async function hostDependencies(client: Pick<PoolClient, 'query'>, hostId: string) {
  const { rows } = await client.query<{ busy: boolean; saved: boolean; waiting: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM sessions WHERE host_id=$1 AND state IN ('starting','running','stopping'))
         OR EXISTS (SELECT 1 FROM host_slots WHERE host_id=$1 AND session_id IS NOT NULL) AS busy,
       EXISTS (SELECT 1 FROM virtual_devices WHERE host_id=$1) AS saved,
       EXISTS (SELECT 1 FROM queue_entries WHERE host_id=$1 AND state='waiting' AND expires_at>now()) AS waiting`,
    [hostId]);
  return rows[0]!;
}
