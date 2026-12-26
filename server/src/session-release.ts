import type { Pool, PoolClient } from 'pg';
import type { AgentHub } from './agent.js';
import { transaction } from './db.js';
import { uiMessage } from './messages.js';
import { notifyUser } from './notifications.js';
import { sessionLog } from './service-log.js';
import { discardStoppedDisk, forgetDiscardedDisk } from './session-disk-release.js';

// The session row owns ADB leases and one-time tokens through foreign keys.
async function removeLease(client: PoolClient, sessionId: string) {
  await client.query('UPDATE host_slots SET session_id=NULL WHERE session_id=$1', [sessionId]);
  const deleted = await client.query<{ host_id: string }>('DELETE FROM sessions WHERE id=$1 RETURNING host_id', [sessionId]);
  return deleted.rows[0]?.host_id;
}

// A stop acknowledgement allows disk disposal. Inventory alone never does.
// Return the host only after the slot and the lease have been released together.
export async function releaseLease(
  pool: Pool, hub: Pick<AgentHub, 'command'>, sessionId: string,
  expectedState?: 'running', currentInventory?: () => boolean,
): Promise<string | undefined> {
  const discarded = expectedState ? undefined : await discardStoppedDisk(pool, hub, sessionId);
  const released = await transaction(pool, async client => {
    if (discarded) await forgetDiscardedDisk(client, discarded);
    if (expectedState) {
      // A heartbeat snapshot may predate an accepted stop. Missing inventory
      // must not release a now-stopping lease without teardown confirmation.
      const current = await client.query('SELECT * FROM sessions WHERE id=$1 AND state=$2 FOR UPDATE', [sessionId, expectedState]);
      if (!current.rowCount || (currentInventory && !currentInventory())) return;
      if (current.rows[0].disk_mode) {
        // A missing container is not proof its volume has gone. Reconcile
        // through the normal confirmed stop on the next heartbeat.
        await client.query("UPDATE sessions SET state='stopping' WHERE id=$1", [sessionId]);
        return;
      }
    }
    return removeLease(client, sessionId);
  });
  if (!released) return;
  if (expectedState) await sessionLog(pool, released, sessionId, 'session.container_missing', uiMessage('ui.69004b7318ca'), 'error');
  await sessionLog(pool, released, sessionId, 'session.released', uiMessage('ui.26c3d9e2e40d'));
  return released;
}

// Only legacy starts without a durable deadline can be released here. Modern
// starts keep their slot until the agent confirms cancellation and disk cleanup.
export async function expireStartup(
  pool: Pool, hub: Pick<AgentHub, 'stopSession'>, sessionId: string,
): Promise<string | undefined> {
  const expired = await transaction(pool, async client => {
    const result = await client.query<{ host_id: string; owner_user_id: string; startup_deadline_at: Date | null }>(
      "SELECT id,host_id,owner_user_id,startup_deadline_at FROM sessions WHERE id=$1 AND state='starting' " +
      "AND COALESCE(startup_deadline_at,created_at + interval '15 minutes') <= now() - interval '1 minute' FOR UPDATE",
      [sessionId],
    );
    const row = result.rows[0];
    if (!row) return;
    if (row.startup_deadline_at) {
      await client.query("UPDATE sessions SET state='stopping',error=$2 WHERE id=$1", [sessionId, uiMessage('ui.aa2682d7d1fa')]);
      return { state: 'stopping' as const, hostId: row.host_id, owner: row.owner_user_id };
    }
    return { state: 'released' as const, hostId: await removeLease(client, sessionId) };
  });
  if (!expired || expired.state === 'released') return expired?.hostId;
  await sessionLog(pool, expired.hostId, sessionId, 'session.start_timeout', uiMessage('ui.d47594e8d152'), 'error');
  await notifyUser(pool, expired.owner, {
    kind: 'session.failed', title: uiMessage('ui.49137ce3f979'), body: uiMessage('ui.8185909700d0'), sessionId,
  });
  hub.stopSession(expired.hostId, sessionId, true);
}
