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
    private readonly hub: Pick<AgentHub, 'releaseSession' | 'stopSession' | 'command' | 'refreshStream'>,
    private readonly releaseStaleStartingSession: (id: string) => Promise<void>,
    private readonly trackAgentTask: (task: Promise<void>) => void,
  ) {}

  beginInventory(link: AgentLink): Inventory {
    // Snapshots precede asynchronous log/DB writes and can even predate a
    // successful start. Only consecutive omissions on this connection count.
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
    const previouslyPreparing = link.preparingSessions;
    link.preparingSessions = new Set([...reported].filter(([, item]) => item.preparing).map(([id]) => id));
    const known = await this.pool.query(`SELECT id,state FROM sessions WHERE host_id=$1 AND state IN ('starting','running','stopping')`, [hostId]);
    const knownIds = new Set<string>();
    for (const row of known.rows) {
      if (!inventory.current()) return;
      knownIds.add(row.id);
      if (row.state === 'stopping') {
        // Missing containers are not a cancellation acknowledgement. On hello we
        // retry all pending stops together after processing the inventory.
        if (source === 'heartbeat') this.hub.stopSession(hostId, row.id, true);
        continue;
      }
      const active = reported.get(row.id);
      if (!active) {
        if (row.state === 'running') await inventory.missing(row.id);
        else await this.releaseStaleStartingSession(row.id);
        continue;
      }
      await this.storeSessionCapabilities(row.id, active);
      if (!inventory.current()) return;
      if (active.preparing) { await this.releaseStaleStartingSession(row.id); continue; }
      if (row.state === 'starting' && this.hasPendingStart(row.id)) {
        this.completeRecoveredStart(link, row.id, active);
        continue;
      }
      if (source === 'hello') {
        await this.restoreOnReconnect(hostId, row.id, row.state, active);
      } else if (row.state === 'starting') {
        await this.confirmStart(hostId, row.id, active);
      } else {
        if (active.networkEnabled !== null) await this.pool.query(
          `UPDATE sessions SET network_enabled=$2 WHERE id=$1`, [row.id, active.networkEnabled],
        );
        // A viewer may reconnect before an agent-recovered running device
        // finishes its boot probe. Its rejected stream-start is not retried
        // by the open viewer socket, so resume it on this ready transition.
        if (previouslyPreparing.has(row.id) && active.bootReady) this.hub.refreshStream(row.id, hostId);
      }
    }
    // A container that appeared after the start record was released must not
    // keep consuming host resources outside the broker's session table.
    if (!inventory.current()) return;
    for (const sessionId of reported.keys()) {
      if (!knownIds.has(sessionId)) void this.hub.command(hostId, sessionId, 'kill', {}, START_CANCEL_TIMEOUT_MS).catch(() => {});
    }
    if (source === 'hello') await this.retryPendingStops(link);
  }

  private async restoreOnReconnect(hostId: string, sessionId: string, state: string, active: ActiveSessionReport): Promise<void> {
    await this.pool.query(
      `UPDATE sessions SET state='running',container_id=COALESCE(NULLIF($2,''),container_id),
       network_enabled=COALESCE($3,network_enabled),started_at=COALESCE(started_at,now())
       WHERE id=$1 AND state IN ('starting','running')`, [sessionId, active.containerId, active.networkEnabled],
    );
    if (state === 'starting') await notifySessionReady(this.pool, sessionId);
    await sessionLog(this.pool, hostId, sessionId, 'session.recovered', uiMessage('ui.3e2bc70e11d4') + active.containerId);
    this.hub.refreshStream(sessionId, hostId);
  }

  private async confirmStart(hostId: string, sessionId: string, active: ActiveSessionReport): Promise<void> {
    const updated = await this.pool.query(
      `UPDATE sessions SET state='running',container_id=COALESCE(NULLIF($2,''),container_id),
       network_enabled=COALESCE($3,network_enabled),started_at=COALESCE(started_at,now())
       WHERE id=$1 AND state='starting' RETURNING id`,
      [sessionId, active.containerId, active.networkEnabled],
    );
    if (updated.rowCount) {
      await notifySessionReady(this.pool, sessionId);
      this.hub.refreshStream(sessionId, hostId);
    }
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
        entry.resolve({ containerId: active.containerId, networkEnabled: active.networkEnabled, ...active.details });
      }));
    }
  }

  hasPendingStart(sessionId: string): boolean {
    return [...this.pending.values()].some(pending => pending.action === 'start' && pending.sessionId === sessionId);
  }
}
