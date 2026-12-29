import type { Pool, PoolClient } from 'pg';
import type { AgentLink } from './agent-link.js';
import { transaction } from './db.js';

// Add missing slots in the same transaction as the capacity change. Shrinking
// capacity must not evict an existing lease or reuse its slot.
async function ensureSlots(client: PoolClient, hostId: string, count: number) {
  await client.query(
    `INSERT INTO host_slots(host_id,slot_index)
     SELECT $1, generate_series(0,$2-1) ON CONFLICT DO NOTHING`,
    [hostId, count],
  );
}

export function registerHost(
  pool: Pool, hostId: string, name: string, slots: number, metrics: Record<string, unknown>, policyVersion: number,
) {
  return transaction(pool, async client => {
    const registered = await client.query(
      `INSERT INTO hosts(id,name,status,slots,metrics,last_seen_at,agent_policy_version,applied_policy_revision) VALUES($1,$2,'online',$3,$4,now(),$5,-1)
       ON CONFLICT(id) DO UPDATE SET name=EXCLUDED.name,status='online',slots=EXCLUDED.slots,metrics=EXCLUDED.metrics,last_seen_at=now(),agent_policy_version=EXCLUDED.agent_policy_version,applied_policy_revision=-1
       WHERE hosts.removed_at IS NULL RETURNING id`,
      [hostId, name, slots, metrics, policyVersion],
    );
    if (!registered.rowCount) return false;
    await ensureSlots(client, hostId, slots);
    return true;
  });
}

export function recordHeartbeat(pool: Pool, link: AgentLink, slots: number, metrics: Record<string, unknown>) {
  return transaction(pool, async client => {
    const updated = await client.query(
      `UPDATE hosts SET status='online',
       slots=CASE WHEN NOT $4::boolean THEN $2 ELSE slots END,
       metrics=$3,last_seen_at=now() WHERE id=$1 AND removed_at IS NULL RETURNING *`,
      [link.hostId, slots, metrics, link.policyVersion === 1],
    );
    const host = updated.rows[0] as Record<string, unknown> | undefined;
    await ensureSlots(client, link.hostId, Number(host?.slots ?? 0));
    return host;
  });
}
