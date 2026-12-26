import { uiMessage } from '../messages.js';
import { agentIdForToken } from '../../../shared/agent-identity.mjs';
import type { Express } from 'express';
import { newToken, tokenHash } from '../auth.js';
import { transaction } from '../db.js';
import { listAgentInventory } from '../agent-inventory.js';
import type { ServerContext } from '../server-context.js';
import { ApiError, boundedString, route } from '../http-common.js';

export function registerAgentCredentialRoutes(app: Express, context: ServerContext): void {
  const { pool, config, hub, requireAuth, requireAdmin } = context;

  async function assertAgentCredentialChangeAllowed(client: { query: typeof pool.query }, hostId: string): Promise<void> {
    const host = await client.query('SELECT removed_at FROM hosts WHERE id=$1 FOR UPDATE', [hostId]);
    if (host.rows[0]?.removed_at) throw new ApiError(409, 'node_removed', uiMessage('ui.bc5370279524', {}, 'en'));
    if (host.rowCount) {
      const active = await client.query(
        `SELECT 1 FROM sessions WHERE host_id=$1 AND state IN ('starting','running','stopping') LIMIT 1`, [hostId]);
      const occupied = await client.query('SELECT 1 FROM host_slots WHERE host_id=$1 AND session_id IS NOT NULL LIMIT 1', [hostId]);
      const linked = await client.query('SELECT 1 FROM virtual_devices WHERE host_id=$1 LIMIT 1', [hostId]);
      if (linked.rowCount || active.rowCount || occupied.rowCount) throw new ApiError(409, 'node_in_use', uiMessage('ui.338d03095bfd', {}, 'en'));
    }
  }
  app.get('/api/admin/agents', requireAuth, requireAdmin, route(async (_req, res) => {
    res.json({ agents: await listAgentInventory(pool, config.bootstrapAgentId, id => hub.hasAgent(id)) });
  }));
  app.post('/api/admin/agents', requireAuth, requireAdmin, route(async (req, res) => {
    if (req.body && (typeof req.body !== 'object' || Array.isArray(req.body))) throw new ApiError(400, 'invalid_agent', uiMessage('ui.d9cca14d5ca8', {}, 'en'));
    const raw = `rdfagent_${newToken()}`;
    const hostId = req.body?.hostId === undefined ? agentIdForToken(raw) : boundedString(req.body.hostId, 100);
    if (!/^[A-Za-z0-9._-]{1,100}$/.test(hostId)) throw new ApiError(400, 'invalid_agent', uiMessage('ui.d9cca14d5ca8', {}, 'en'));
    const agent = await transaction(pool, async client => {
      await assertAgentCredentialChangeAllowed(client, hostId);
      const { rows } = await client.query(
        `INSERT INTO agent_credentials(host_id,token_hash) VALUES($1,$2)
         ON CONFLICT(host_id) DO UPDATE SET token_hash=EXCLUDED.token_hash,created_at=now()
         RETURNING host_id AS "hostId",created_at AS "createdAt"`,
        [hostId, tokenHash(raw)]);
      return rows[0];
    });
    hub.disconnectHost(hostId);
    res.status(201).json({ token: raw, agent });
  }));
  app.delete('/api/admin/agents/:hostId', requireAuth, requireAdmin, route(async (req, res) => {
    const hostId = req.params.hostId!;
    await transaction(pool, async client => {
      await assertAgentCredentialChangeAllowed(client, hostId);
      const result = await client.query('DELETE FROM agent_credentials WHERE host_id=$1', [hostId]);
      if (!result.rowCount) throw new ApiError(404, 'not_found', uiMessage('ui.694129fcc6f3', {}, 'en'));
    });
    hub.disconnectHost(hostId);
    res.json({ ok: true });
  }));
}
