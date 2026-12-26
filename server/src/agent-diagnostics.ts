import type { AgentRequests, PendingAgentRequest } from './agent-requests.js';
import { uiMessage } from './messages.js';
import { queryDiagnostic, sessionLog } from './service-log.js';
import type WebSocket from 'ws';
import type { Pool } from 'pg';
import { cleanStartupProgress, storedStartupProgress, type StartupStage } from './startup-progress.js';
import { AGENT_TIMEOUT_MS, type AgentLink } from './agent-link.js';

export class AgentDiagnostics {
  private readonly maintenanceLogs = new Map<string, { hostId: string; owner: Promise<boolean>; writes: Promise<void>; count: number }>();
  private stopped = false;

  constructor(
    private readonly pool: Pool,
    private readonly pending: AgentRequests,
    private readonly agents: ReadonlyMap<string, AgentLink>,
    private readonly locallyStartedSessions: ReadonlyMap<string, unknown>,
    private readonly trackAgentTask: (task: Promise<void>) => void,
  ) {}

  dispose(): void {
    this.stopped = true;
    this.maintenanceLogs.clear();
  }

  async onSessionLogMessage(ws: WebSocket, link: AgentLink, message: Record<string, unknown>): Promise<void> {
    const requestId = String(message.requestId || '');
    const pending = this.pending.get(requestId);
    const sessionId = typeof message.sessionId === 'string' ? message.sessionId : '';
    const event = message.event as Record<string, unknown> | undefined;
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(sessionId) ||
        !event || typeof event.message !== 'string' || event.message.length > 4096 ||
        typeof event.code !== 'string' || !/^(session|container)\.[a-z0-9_.-]{1,64}$/.test(event.code) ||
        !['info', 'warning', 'error'].includes(String(event.severity)) || !['agent', 'emulator'].includes(String(event.service))) return;
    const write = () => sessionLog(this.pool, link.hostId, sessionId, event.code as `session.${string}` | `container.${string}`,
      event.message as string, event.severity as 'info' | 'warning' | 'error', event.service as 'agent' | 'emulator');
    if (!pending) {
      // Unsolicited diagnostics cover automatic cleanup and recovery. Bind them to this
      // authenticated host's current lease or retained rental, including after deletion.
      if (message.requestId !== undefined) return;
      const key = link.hostId + ':' + sessionId;
      let state = this.maintenanceLogs.get(key);
      if (!state) {
        const owner = queryDiagnostic(this.pool, `SELECT EXISTS(SELECT 1 FROM sessions WHERE id=$1 AND host_id=$2)
          OR EXISTS(SELECT 1 FROM rental_history WHERE session_id=$1 AND host_id=$2) AS owned`, [sessionId, link.hostId])
          .then(result => result.rows[0]?.owned === true).catch(() => false);
        state = { hostId: link.hostId, owner, writes: Promise.resolve(), count: 0 }; this.maintenanceLogs.set(key, state);
      }
      if (state.count++ > 4500) return;
      state.writes = state.writes.then(async () => { if (await state!.owner && !this.stopped) await write(); });
      this.trackAgentTask(state.writes);
      return;
    }
    if (pending.completing || pending.ws !== ws || pending.hostId !== link.hostId || pending.sessionId !== sessionId ||
        !['start', 'stop', 'kill'].includes(pending.action)) return;
    if (/^container\.(stdout|stderr)$/.test(event.code)) {
      if ((pending.diagnosticCount ?? 0) >= 4000) {
        if (pending.diagnosticCount === 4000) {
          pending.diagnosticCount++;
          this.queueDiagnostic(requestId, pending, () => sessionLog(this.pool, link.hostId, sessionId, 'container.output_limited', uiMessage('ui.56bae39642e5'), 'warning'));
        }
        return;
      }
      pending.diagnosticCount = (pending.diagnosticCount ?? 0) + 1;
    }
    this.queueDiagnostic(requestId, pending, write);
  }

  private queueDiagnostic(id: string, pending: PendingAgentRequest, write: () => Promise<void>): void {
    pending.diagnosticWrites = (pending.diagnosticWrites ?? Promise.resolve()).then(async () => {
      if (this.pending.get(id) === pending) await write();
    });
    this.trackAgentTask(pending.diagnosticWrites);
  }

  async onStartupProgressMessage(ws: WebSocket, link: AgentLink, message: Record<string, unknown>): Promise<void> {
    const requestId = typeof message.requestId === 'string' ? message.requestId : '';
    const pending = this.pending.get(requestId);
    const sessionId = typeof message.sessionId === 'string' ? message.sessionId : '';
    const now = Date.now();
    const progress = cleanStartupProgress(message.progress, now);
    if (!progress) return;
    let previousStage: StartupStage | undefined;
    let previousAt = 0;
    if (pending) {
      if (pending.completing || pending.ws !== ws || pending.action !== 'start' || pending.hostId !== link.hostId || pending.sessionId !== sessionId) return;
      previousStage = pending.progressStage; previousAt = pending.progressWrittenAt ?? 0;
    } else {
      // After a broker restart the agent still owns its original start RPC. Recover only an
      // explicitly reported preparation on this authenticated connection and its live DB lease.
      // Requests issued by this process must never bypass their normal RPC binding, even after settling.
      const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
      if (!uuid.test(requestId) || !uuid.test(sessionId) || this.locallyStartedSessions.has(sessionId) ||
          !link.preparingSessions.has(sessionId) || now - link.lastHeartbeat > AGENT_TIMEOUT_MS) return;
      const recovered = await this.pool.query(
        "SELECT startup_progress FROM sessions WHERE id=$1 AND host_id=$2 AND state='starting' AND startup_deadline_at > now()",
        [sessionId, link.hostId]);
      if (!recovered.rowCount || this.agents.get(link.hostId) !== link) return;
      const previous = storedStartupProgress(recovered.rows[0].startup_progress);
      previousStage = previous?.stage; previousAt = previous ? Date.parse(previous.updatedAt) : 0;
    }
    if (previousStage === progress.stage && previousAt > now - 750) return;
    if (pending && (previousStage !== progress.stage || now - (pending.progressLoggedAt ?? 0) > 15_000)) {
      pending.progressLoggedAt = now;
      const labels = { checking_image: uiMessage('ui.814d5c2acd76'), waiting_image: uiMessage('ui.62ebb1360547'),
        downloading: uiMessage('ui.30c7ae7079e1'), creating: uiMessage('ui.4dfa4c1c204a'), booting: uiMessage('ui.511ecf396a50'), ready: uiMessage('ui.ad0b444760b8') };
      this.queueDiagnostic(requestId, pending, () => sessionLog(this.pool,
        link.hostId, sessionId, 'session.' + progress.stage as `session.${string}`, labels[progress.stage] +
        (progress.percent == null ? '' : ': ' + progress.percent + '%'), 'info', 'agent'));
    }
    // Stage changes are immediately visible; only repeated samples within one stage are throttled.
    if (pending) { pending.progressWrittenAt = now; pending.progressStage = progress.stage; }
    await queryDiagnostic(this.pool,
      "UPDATE sessions SET startup_progress=$3 WHERE id=$1 AND host_id=$2 AND state='starting' AND ($4::boolean OR startup_deadline_at > now())",
      [sessionId, link.hostId, progress, Boolean(pending)]);
  }

  async flushMaintenanceLogs(hostId: string): Promise<void> {
    for (const [key, state] of this.maintenanceLogs) {
      if (state.hostId !== hostId) continue;
      const writes = state.writes;
      await writes;
      if (state.writes === writes) this.maintenanceLogs.delete(key);
    }
  }
}
