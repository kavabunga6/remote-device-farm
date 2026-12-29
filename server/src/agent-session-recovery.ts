import { canResume, diskBindings, type LeaseRecord } from './recovery-identity.js';
import type { AgentRequests } from './agent-requests.js';
import { uiMessage } from './messages.js';
import { sessionLog } from './service-log.js';
import WebSocket from 'ws';
import type { Pool } from 'pg';
import { notifySessionReady } from './notifications.js';
import { parseActiveSessions, type ActiveSessionReport } from './agent-report.js';
import { START_CANCEL_TIMEOUT_MS } from './startup-progress.js';
import type { AgentLink } from './agent-link.js';
import type { AgentHub } from './agent.js';

type Inventory = {
  current(): boolean;
  missing(id: string): Promise<void>;
};

export class AgentSessionRecovery {
  constructor(
    private readonly pool: Pool,
    private readonly agents: ReadonlyMap<string, AgentLink>,
    private readonly pending: AgentRequests,
    private readonly hub: Pick<AgentHub, 'releaseSession' | 'stopSession' | 'command' | 'refreshStream' | 'closeSessionChannels'>,
    private readonly releaseStaleStartingSession: (id: string) => Promise<void>,
    private readonly trackAgentTask: (task: Promise<void>) => void,
  ) {}

  beginInventory(link: AgentLink): Inventory {
    // Snapshots precede asynchronous log/DB writes and can even predate a
    // successful start. Only consecutive omissions on this connection count.
    link.revokedInInventory.clear();
    const previous = link.missingSessions;
    const missing = link.missingSessions = new Set<string>();
    const current = () => this.agents.get(link.hostId) === link && link.missingSessions === missing &&
      !(link.ws.readyState >= WebSocket.CLOSING);
    return {
      current,
      missing: async (id: string) => {
        missing.add(id);
        if (!previous.has(id)) return;
        await this.hub.releaseSession(id, 'running', current);
      },
    };
  }

  async reconcile(link: AgentLink, activeSessions: unknown, inventory: Inventory, source: 'hello' | 'heartbeat'): Promise<void> {
    const { hostId } = link;
    if (!Array.isArray(activeSessions)) {
      if (source === 'hello') return this.retryPendingStops(link);
      return;
    }
    const reported = parseActiveSessions(activeSessions);
    const complete = reported.size === activeSessions.length;
    link.preparingSessions = new Set([...reported].filter(([, item]) => item.preparing).map(([id]) => id));
    const known = await this.pool.query<LeaseRecord>(
      `SELECT * FROM sessions WHERE host_id=$1 AND state IN ('starting','running','stopping')`, [hostId]);
    const disks = await diskBindings(this.pool, hostId, known.rows);
    const knownIds = new Set<string>();
    for (const row of known.rows) {
      if (!inventory.current()) return;
      const { id, state } = row;
      knownIds.add(id);
      if (link.revokedInInventory.has(id)) continue;
      if (state === 'stopping') {
        if (source === 'heartbeat') this.hub.stopSession(hostId, id, true);
        continue;
      }
      const active = reported.get(id);
      if (!complete || !active || !canResume(row, active, disks.get(id))) {
        if (link.readySessions.delete(id) || source === 'hello') {
          this.hub.closeSessionChannels(id);
          if (state === 'running' && row.launch_options?.proxyOnly) {
            await this.pool.query("UPDATE sessions SET proxy_status_known=false WHERE id=$1 AND host_id=$2 AND state='running'", [id, hostId]);
          }
        }
        if (state === 'starting') {
          const pendingStart = this.pending.hasAction(id, 'start');
          if (source === 'hello' || active?.recoveryPending || !pendingStart) link.recoveringStarts.add(id);
          if (!pendingStart) await this.releaseStaleStartingSession(id);
        } else if (complete && !active) await inventory.missing(id);
        continue;
      }
      await this.storeSessionCapabilities(id, active);
      if (!inventory.current()) return;
      if (link.revokedInInventory.has(id)) continue;
      const firstReady = !link.readySessions.has(id);
      if (state === 'starting' && this.pending.hasAction(id, 'start')) {
        this.completeRecoveredStart(link, id, active);
      } else if (state === 'starting' || firstReady) {
        if (!await this.confirmReady(hostId, row, active)) continue;
      } else if (!active.proxyOnly && active.networkEnabled !== null) {
        await this.pool.query(
          `UPDATE sessions SET network_enabled=$2 WHERE id=$1 AND network_enabled IS DISTINCT FROM $2`, [id, active.networkEnabled]);
      }
      if (!inventory.current()) return;
      if (link.revokedInInventory.has(id)) continue;
      if (active.proxyOnly) {
        await this.pool.query(
          `UPDATE sessions SET proxy_status_known=($2::boolean IS NOT NULL),network_enabled=COALESCE($2,network_enabled)
           WHERE id=$1 AND state='running' AND (proxy_status_known IS DISTINCT FROM ($2::boolean IS NOT NULL)
           OR ($2 IS NOT NULL AND network_enabled IS DISTINCT FROM $2))`, [id, active.networkEnabled]);
        if (!inventory.current() || link.revokedInInventory.has(id)) continue;
      }
      link.recoveringStarts.delete(id);
      link.readySessions.add(id);
      if (firstReady) this.hub.refreshStream(id, hostId);
    }
    // A container that appeared after the start record was released must not
    // keep consuming host resources outside the broker's session table.
    if (!inventory.current()) return;
    for (const sessionId of reported.keys()) {
      if (!knownIds.has(sessionId)) void this.hub.command(hostId, sessionId, 'kill', {}, START_CANCEL_TIMEOUT_MS).catch(() => {});
    }
    if (source === 'hello') await this.retryPendingStops(link);
  }

  private async confirmReady(hostId: string, row: LeaseRecord, active: ActiveSessionReport) {
    // A concurrent stop, another container or a newer lease must win this race.
    const updated = await this.pool.query(
      `UPDATE sessions SET state='running',container_id=COALESCE(NULLIF($2,''),container_id),
       network_enabled=COALESCE($3,network_enabled),started_at=COALESCE(started_at,now()),
       startup_progress=CASE WHEN state='starting' THEN jsonb_build_object('stage','ready','percent',100,'updatedAt',now()) ELSE startup_progress END
       WHERE id=$1 AND host_id=$4 AND state=$5 AND container_id IS NOT DISTINCT FROM $6 RETURNING id`,
      [row.id, active.containerId, active.networkEnabled, hostId, row.state, row.container_id]);
    if (!updated.rows.length) return false;
    if (row.state === 'starting') await notifySessionReady(this.pool, row.id);
    await sessionLog(this.pool, hostId, row.id, 'session.recovered', uiMessage('ui.3e2bc70e11d4') + active.containerId);
    return true;
  }

  private async retryPendingStops(link: AgentLink): Promise<void> {
    const { hostId } = link;
    // A reconnect must finish any stop that was accepted before the agent went away.
    const pendingStops = await this.pool.query(`SELECT id FROM sessions WHERE host_id=$1 AND state='stopping'`, [hostId]);
    if (this.agents.get(hostId) !== link) return;
    for (const row of pendingStops.rows) {
      this.hub.stopSession(hostId, row.id, true);
    }
  }

  private async storeSessionCapabilities(sessionId: string, report: ActiveSessionReport): Promise<void> {
    if (!report.details?.capabilities) return;
    await this.pool.query('UPDATE sessions SET capabilities=$2,device_metadata=$3 WHERE id=$1 AND (capabilities IS DISTINCT FROM $2 OR device_metadata IS DISTINCT FROM $3)',
      [sessionId, report.details.capabilities, report.details]);
  }

  private completeRecoveredStart(link: AgentLink, sessionId: string,
    active: ActiveSessionReport): void {
    // A restarted agent has lost its original RPC, but only an explicit Android
    // boot check may replace that response. A transport reconnect still preparing
    // its container must retain the original promise and deadline.
    if (active.preparing || !active.bootReady || !active.containerId || this.agents.get(link.hostId) !== link) return;
    for (const [id, pending] of this.pending) {
      if (pending.action !== 'start' || pending.sessionId !== sessionId || pending.hostId !== link.hostId || pending.ws !== link.ws) continue;
      this.trackAgentTask(this.pending.complete(id, entry => {
        entry.resolve({ ...(active.proxyOnly && { proxyOnly: true, proxyGuard: active.proxyGuard }), virtualDevice: active.virtualDevice, bootReady: active.bootReady, containerId: active.containerId, networkEnabled: active.networkEnabled, ...active.details });
      }));
    }
  }
}
