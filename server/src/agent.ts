import { discardStoppedDisk, forgetDiscardedDisk, temporaryDisk } from './session-disk-release.js';
import { DEFAULT_ADB_LIMITS, negotiatedTunnelLimit, type AdbLimits } from './adb-limits.js';
import { decodeVideoFrame } from '../../agent/src/video-wire.mjs';
import { diagnostic } from './diagnostics.js';
import { AgentStreams } from './agent-streams.js';
import { AgentMedia } from './agent-media.js';
import { normalizeProviderStatuses } from './generated/device-contract.js';
import { AgentRequests, type PendingAgentRequest } from './agent-requests.js';
import { ApiError } from './http-common.js';
import { agentInstallError } from './apk-install-errors.js';
import { uiMessage } from './messages.js';
import { emitServiceLog, queryDiagnostic, recordServiceLog, sessionLog } from './service-log.js';
import { randomUUID } from 'node:crypto';
import { StreamInputError, type InputMetadata } from './stream-input.js';
import type { Socket } from 'node:net';
import WebSocket from 'ws';
import type { Pool } from 'pg';
import { transaction } from './db.js';
import { desiredNodePolicy } from './node-policy.js';
import { recordAuditEvent } from './audit.js';
import { notifyAdmins, notifySessionReady, notifyUser } from './notifications.js';
import { parseActiveSessions, cleanAgentMetrics, cleanProviderCapabilities, type ActiveSessionReport } from './agent-report.js';
import { physicalDevicesFromProviders } from './physical-devices.js';
import { cleanStartupProgress, storedStartupProgress, START_CANCEL_TIMEOUT_MS, type StartupStage } from './startup-progress.js';

type Tunnel = { socket: WebSocket; sessionId: string; hostId: string };
type DeviceTunnel = { socket: Socket; sessionId: string; hostId: string };
type AgentLink = {
  ws: WebSocket; hostId: string; lastHeartbeat: number; policyVersion: number;
  tunnelLimit: number; preparingSessions: Set<string>; missingSessions: Set<string>;
};
const liveAgent = (link: AgentLink | undefined): link is AgentLink =>
  !!link && link.ws.readyState === WebSocket.OPEN && Date.now() - link.lastHeartbeat <= 45_000;
const MAX_RELAY_BUFFER = 4 * 1024 * 1024;
const MAX_TUNNELS_PER_SESSION = 8;
const MAX_CLEANUPS_PER_HOST = 4;

export class AgentHub {
  private readonly maintenanceLogs = new Map<string, { hostId: string; owner: Promise<boolean>; writes: Promise<void>; count: number }>();
  private readonly agents = new Map<string, AgentLink>();
  private readonly connecting = new Map<string, WebSocket>();
  private readonly seenAlerts = new Set<string>();
  private readonly pending = new AgentRequests();
  private readonly locallyStartedSessions = new Set<string>();
  private readonly cancellationInFlight = new Set<string>();
  private readonly cleanupQueues = new Map<string, { active: number; waiting: Array<() => void> }>();
  private readonly tunnels = new Map<string, Tunnel>();
  private readonly deviceTunnels = new Map<string, DeviceTunnel>();
  private readonly sessionClosedListeners = new Set<(sessionId: string) => void>();
  private readonly sessionHosts = new Map<string, string>();
  private readonly policyRefreshInFlight = new Map<string, AgentLink>();
  private readonly policyRetryAfter = new Map<string, number>();

  private readonly staleTimer: NodeJS.Timeout;
  private readonly agentSockets = new Map<WebSocket, NodeJS.Timeout>();
  private readonly agentTasks = new Set<Promise<void>>();
  private stopped = false;
  private stopping?: Promise<void>;

  private readonly streams: AgentStreams;
  private readonly media: AgentMedia;

  constructor(private readonly pool: Pool, private readonly adbLimits: AdbLimits = DEFAULT_ADB_LIMITS) {
    this.streams = new AgentStreams(this);
    this.media = new AgentMedia(pool, this.sessionHosts,
      link => !this.stopped && this.agents.get(link.hostId) === link && link.ws.readyState === WebSocket.OPEN,
      (sessionId, hostId, message) => this.streams.relay(sessionId, hostId, message));
    this.staleTimer = setInterval(() => this.closeStaleAgents(), 15_000);
    this.staleTimer.unref();
  }

  private trackAgentTask(task: Promise<void>): void {
    this.agentTasks.add(task);
    void task.then(() => this.agentTasks.delete(task), () => this.agentTasks.delete(task));
  }

  dispose(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.stopped = true;
    clearInterval(this.staleTimer);
    const sockets = new Set([...this.agentSockets.keys(), ...[...this.agents.values()].map(link => link.ws)]);
    for (const timer of this.agentSockets.values()) clearTimeout(timer);
    this.agentSockets.clear();
    this.agents.clear();
    this.connecting.clear();
    this.pending.rejectWhere(() => true, new Error(diagnostic('agent.da4390b715')));
    this.streams.dispose();
    for (const tunnel of this.tunnels.values()) sockets.add(tunnel.socket);
    for (const tunnel of this.deviceTunnels.values()) tunnel.socket.destroy();
    this.tunnels.clear();
    this.deviceTunnels.clear();
    this.sessionClosedListeners.clear();
    this.sessionHosts.clear();
    this.media.dispose();
    this.locallyStartedSessions.clear();
    this.policyRefreshInFlight.clear();
    this.policyRetryAfter.clear();
    this.maintenanceLogs.clear();
    for (const socket of sockets) socket.terminate();
    this.stopping = Promise.allSettled([...this.agentTasks]).then(() => {});
    return this.stopping;
  }

  attachAgent(ws: WebSocket, expectedHostId: string): void {
    if (this.stopped) { ws.terminate(); return; }
    let link: AgentLink | undefined;
    const helloTimer = setTimeout(() => { if (!link) ws.close(1008, 'hello required'); }, 10_000);
    this.agentSockets.set(ws, helloTimer);
    ws.on('message', (raw, binary) => {
      if (this.stopped) return;
      if (binary) {
        const frame = Buffer.isBuffer(raw) && decodeVideoFrame(raw);
        if (!frame) { ws.close(1003, 'invalid media packet'); return; }
        if (!link || this.agents.get(expectedHostId) !== link) return;
        const pending = this.media.receive(link, frame);
        if (pending) this.trackAgentTask(pending);
        return;
      }
      if (typeof raw === 'string' || Buffer.isBuffer(raw)) {
        let message: Record<string, unknown>;
        try { message = JSON.parse(raw.toString()) as Record<string, unknown>; }
        catch { ws.close(1003, 'invalid JSON'); return; }
        this.trackAgentTask(this.onAgentMessage(ws, expectedHostId, message, value => { link = value; clearTimeout(helloTimer); }).catch(() => {
          emitServiceLog(this.pool, { service: 'server', severity: 'error', code: 'agent.message_failed', hostId: expectedHostId });
          ws.close(1011, 'agent message failed');
        }));
      }
    });
    ws.on('close', () => {
      clearTimeout(helloTimer);
      this.agentSockets.delete(ws);
      if (link && !this.stopped) this.trackAgentTask(this.agentClosed(link).catch(() => {}));
    });
    ws.on('error', () => {});
  }

  private async onAgentMessage(ws: WebSocket, expectedHostId: string, message: Record<string, unknown>, setLink: (link: AgentLink) => void): Promise<void> {
    if (message.type === 'hello') {
      if (this.connecting.get(expectedHostId) === ws) return;
      this.connecting.get(expectedHostId)?.close(1012, 'replaced');
      this.connecting.set(expectedHostId, ws);
      try { await this.onHelloMessage(ws, expectedHostId, message, setLink); }
      finally { if (this.connecting.get(expectedHostId) === ws) this.connecting.delete(expectedHostId); }
      return;
    }

    const link = this.agents.get(expectedHostId);
    if (!link || link.ws !== ws) { ws.close(1008, 'hello required'); return; }
    if (message.type === 'heartbeat') return this.onHeartbeatMessage(ws, link, message);
    if (message.type === 'device-alert') return this.onDeviceAlertMessage(ws, link, message);
    if (message.type === 'session-log') return this.onSessionLogMessage(ws, link, message);
    if (message.type === 'startup-progress') return this.onStartupProgressMessage(ws, link, message);
    if (message.type === 'result') return this.onResultMessage(ws, message);
    if (['frame', 'video-config', 'video-frame', 'audio-config', 'audio-frame', 'audio-unavailable'].includes(String(message.type))) return this.onMediaMessage(link, message);
    if (message.type === 'tunnel-data') return this.onTunnelDataMessage(link, message);
    if (message.type === 'tunnel-close') return this.onTunnelCloseMessage(link, message);
  }

  private async onHelloMessage(ws: WebSocket, expectedHostId: string, message: Record<string, unknown>, setLink: (link: AgentLink) => void): Promise<void> {
    const hostId = String(message.hostId || '');
    const name = String(message.name || hostId);
    const slots = Number(message.slots);
    if (hostId !== expectedHostId || !/^[A-Za-z0-9._-]{1,100}$/.test(hostId) || !name || name.length > 120 || !Number.isInteger(slots) || slots < 0 || slots > 256) {
      ws.close(1008, 'invalid hello'); return;
    }
    const existing = this.agents.get(hostId);
    if (existing && existing.ws !== ws) existing.ws.close(1012, 'replaced');
    const metrics = cleanAgentMetrics(message.metrics);
    const policyVersion = message.policyVersion === 1 ? 1 : 0;
    await transaction(this.pool, async client => {
      await client.query(
        `INSERT INTO hosts(id,name,status,slots,metrics,last_seen_at,agent_policy_version,applied_policy_revision) VALUES($1,$2,'online',$3,$4,now(),$5,-1)
         ON CONFLICT(id) DO UPDATE SET name=EXCLUDED.name,status='online',slots=EXCLUDED.slots,metrics=EXCLUDED.metrics,last_seen_at=now(),agent_policy_version=EXCLUDED.agent_policy_version,applied_policy_revision=-1`,
        [hostId, name, policyVersion ? 0 : slots, metrics, policyVersion],
      );
      await client.query(
        `INSERT INTO host_slots(host_id,slot_index)
         SELECT $1, generate_series(0,$2-1) ON CONFLICT DO NOTHING`,
        [hostId, policyVersion ? 0 : slots],
      );
    });
    const currentHello = () => !this.stopped && !(ws.readyState >= WebSocket.CLOSING) && this.connecting.get(hostId) === ws;
    if (!currentHello()) return;
    await this.storeDevices(hostId, message.providers);
    if (!currentHello()) return;
    const tunnelLimit = negotiatedTunnelLimit(this.adbLimits, message.adbTunnelsPerHost);
    const link = { ws, hostId, lastHeartbeat: Date.now(), policyVersion, tunnelLimit,
      preparingSessions: new Set<string>(), missingSessions: new Set<string>() };
    this.agents.set(hostId, link);
    const inventory = this.beginInventory(link);
    // A brief transport reconnect must not cancel a long preparation already running on this node.
    for (const pending of this.pending.values()) if (pending.action === 'start' && pending.hostId === hostId) pending.ws = ws;
    this.policyRefreshInFlight.delete(hostId);
    this.policyRetryAfter.delete(hostId);
    setLink(link);
    emitServiceLog(this.pool, { service: 'server', severity: 'info', code: 'agent.connected', hostId });
    ws.send(JSON.stringify({ type: 'welcome', hostId }));
    if (Array.isArray(message.sessionDiagnostics)) for (const event of message.sessionDiagnostics.slice(0, 4000)) {
      if (!event || typeof event !== 'object') continue;
      await this.onAgentMessage(ws, hostId, { type: 'session-log', sessionId: (event as Record<string, unknown>).sessionId, event }, setLink);
    }
    await this.flushMaintenanceLogs(hostId);
    if (!inventory.current()) return;
    if (policyVersion) this.schedulePolicyApply(link, 'apply');
    if (Array.isArray(message.activeSessions)) {
      const reported = parseActiveSessions(message.activeSessions);
      link.preparingSessions = new Set([...reported].filter(([, item]) => item.preparing).map(([id]) => id));
      const known = await this.pool.query(`SELECT id,state FROM sessions WHERE host_id=$1 AND state IN ('starting','running','stopping')`, [hostId]);
      const knownIds = new Set<string>();
      for (const row of known.rows) {
        if (!inventory.current()) return;
        knownIds.add(row.id);
        if (row.state === 'stopping') continue; // Reconciled below, never treated as an orphan.
        if (reported.has(row.id)) {
          const active = reported.get(row.id)!;
          await this.storeSessionCapabilities(row.id, active);
          if (!inventory.current()) return;
          if (active.preparing) { await this.releaseStaleStartingSession(row.id); continue; }
          if (row.state === 'starting' && this.hasPendingStart(row.id)) {
            this.completeRecoveredStart(link, row.id, active);
            continue;
          }
          await this.pool.query(
            `UPDATE sessions SET state='running',container_id=COALESCE(NULLIF($2,''),container_id),
             network_enabled=COALESCE($3,network_enabled),started_at=COALESCE(started_at,now())
             WHERE id=$1 AND state IN ('starting','running')`, [row.id, active.containerId, active.networkEnabled],
          );
          if (row.state === 'starting') await notifySessionReady(this.pool, row.id);
          await sessionLog(this.pool, hostId, row.id, 'session.recovered', uiMessage('ui.3e2bc70e11d4') + active.containerId);
          this.refreshStream(row.id, hostId);
        } else if (row.state === 'running') {
          await inventory.missing(row.id);
        } else {
          await this.releaseStaleStartingSession(row.id);
        }
      }
      if (!inventory.current()) return;
      for (const sessionId of reported.keys()) {
        if (!knownIds.has(sessionId)) void this.command(hostId, sessionId, 'kill', {}, START_CANCEL_TIMEOUT_MS).catch(() => {});
      }
    }
    // A reconnect must finish any stop that was accepted before the agent went away.
    const pendingStops = await this.pool.query(`SELECT id FROM sessions WHERE host_id=$1 AND state='stopping'`, [hostId]);
    if (this.agents.get(hostId) !== link) return;
    for (const row of pendingStops.rows) {
      this.stopSession(hostId, row.id, true);
    }
    return;

  }

  private beginInventory(link: AgentLink) {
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
        await this.releaseSession(id, 'running', current);
      },
    };
  }

  private async onHeartbeatMessage(ws: WebSocket, link: AgentLink, message: Record<string, unknown>): Promise<void> {
    if (message.hostId !== link.hostId) { ws.close(1008, 'host mismatch'); return; }
    const slots = Number(message.slots);
    if (!Number.isInteger(slots) || slots < 0 || slots > 256) { ws.close(1008, 'invalid slots'); return; }
    const metrics = cleanAgentMetrics(message.metrics);
    // A valid heartbeat proves liveness before potentially slow log storage.
    link.lastHeartbeat = Date.now();
    const inventory = this.beginInventory(link);
    await this.flushMaintenanceLogs(link.hostId);
    if (!inventory.current()) return;
    await this.storeDevices(link.hostId, message.providers);
    if (!inventory.current()) return;
    const revision = Number(message.policyRevision);
    const hostRow = await transaction(this.pool, async client => {
      const updated = await client.query(
        `UPDATE hosts SET status='online',
         slots=CASE WHEN NOT $4::boolean THEN $2 ELSE slots END,
         metrics=$3,last_seen_at=now() WHERE id=$1 RETURNING *`,
        [link.hostId, slots, metrics, link.policyVersion === 1],
      );
      await client.query(`INSERT INTO host_slots(host_id,slot_index) SELECT $1, generate_series(0,$2-1) ON CONFLICT DO NOTHING`, [link.hostId, Number(updated.rows[0]?.slots ?? 0)]);
      return updated.rows[0] as Record<string, unknown> | undefined;
    });
    if (!inventory.current()) return;
    if (link.policyVersion && hostRow) {
      const desired = desiredNodePolicy(hostRow);
      if (revision !== desired.revision || slots !== desired.slots ||
          Number(hostRow.applied_policy_revision) !== desired.revision) {
        this.schedulePolicyApply(link, 'refresh');
      }
    }
    if (Array.isArray(message.activeSessions)) {
      const active = parseActiveSessions(message.activeSessions);
      const previouslyPreparing = link.preparingSessions;
      link.preparingSessions = new Set([...active].filter(([, item]) => item.preparing).map(([id]) => id));
      const sessions = await this.pool.query(`SELECT id,state FROM sessions WHERE host_id=$1 AND state IN ('starting','running','stopping')`, [link.hostId]);
      const knownIds = new Set<string>();
      for (const row of sessions.rows) {
        if (!inventory.current()) return;
        knownIds.add(row.id);
        if (row.state === 'stopping') {
          // Missing containers alone are not a cancellation acknowledgement: preparation may still own the slot.
          this.stopSession(link.hostId, row.id, true);
          continue;
        }
        if (!active.has(row.id)) {
          if (row.state === 'running') await inventory.missing(row.id);
          else await this.releaseStaleStartingSession(row.id);
        } else {
          const reported = active.get(row.id)!;
          await this.storeSessionCapabilities(row.id, reported);
          if (!inventory.current()) return;
          if (reported.preparing) { await this.releaseStaleStartingSession(row.id); continue; }
          if (row.state === 'starting') {
            if (this.hasPendingStart(row.id)) {
              this.completeRecoveredStart(link, row.id, reported);
              continue;
            }
            const updated = await this.pool.query(
              `UPDATE sessions SET state='running',container_id=COALESCE(NULLIF($2,''),container_id),
               network_enabled=COALESCE($3,network_enabled),started_at=COALESCE(started_at,now())
               WHERE id=$1 AND state='starting' RETURNING id`,
              [row.id, reported.containerId, reported.networkEnabled],
            );
            if (updated.rowCount) {
              await notifySessionReady(this.pool, row.id);
              this.refreshStream(row.id, link.hostId);
            }
          } else {
            if (reported.networkEnabled !== null) await this.pool.query(
              `UPDATE sessions SET network_enabled=$2 WHERE id=$1`, [row.id, reported.networkEnabled],
            );
            // A viewer may reconnect before an agent-recovered running device
            // finishes its boot probe. Its rejected stream-start is not retried
            // by the open viewer socket, so resume it on this ready transition.
            if (previouslyPreparing.has(row.id) && reported.bootReady) this.refreshStream(row.id, link.hostId);
          }
        }
      }
      // A container that appeared after the start record was released must not
      // keep consuming host resources outside the broker's session table.
      if (!inventory.current()) return;
      for (const sessionId of active.keys()) {
        if (!knownIds.has(sessionId)) void this.command(link.hostId, sessionId, 'kill', {}, START_CANCEL_TIMEOUT_MS).catch(() => {});
      }
    }
    return;

  }

  private async onDeviceAlertMessage(ws: WebSocket, link: AgentLink, message: Record<string, unknown>): Promise<void> {
    await this.onDeviceAlert(ws, link.hostId, message);
    return;

  }

  private async onSessionLogMessage(ws: WebSocket, link: AgentLink, message: Record<string, unknown>): Promise<void> {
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

  private async onStartupProgressMessage(ws: WebSocket, link: AgentLink, message: Record<string, unknown>): Promise<void> {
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
          !link.preparingSessions.has(sessionId) || now - link.lastHeartbeat > 45_000) return;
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
    return;

  }

  private async onResultMessage(ws: WebSocket, message: Record<string, unknown>): Promise<void> {
    const id = String(message.id || '');
    const pending = this.pending.get(id);
    if (!pending || pending.ws !== ws) return;
    await this.pending.complete(id, entry => {
      if (message.ok === true) entry.resolve((message.data && typeof message.data === 'object') ? message.data as Record<string, unknown> : {});
      else entry.reject(typeof message.code === 'string' && message.code.startsWith('input_')
        ? new StreamInputError(message.code, String(message.error || 'Input rejected'))
        : message.code === 'performance_busy'
          ? new ApiError(409, message.code, uiMessage('performance.busy'))
        : message.code === 'upload_storage_full' && ['file', 'app-begin', 'app-chunk', 'app-finish'].includes(entry.action)
          ? new ApiError(507, 'upload_storage_full', uiMessage('api.upload_storage_full', {}, 'en'))
        : message.code === 'device_capability_unavailable' || message.code === 'capability_unavailable'
          ? new ApiError(409, 'device_capability_unavailable', uiMessage('api.device_capability_unavailable', {}, 'en'))
          : agentInstallError(entry.action, message.code, message.error) ?? new Error(String(message.error || 'agent rejected command')));
    });
  }

  private onMediaMessage(link: AgentLink, message: Record<string, unknown>): Promise<void> | void {
    return this.media.receive(link, message);
  }

  private async onTunnelDataMessage(link: AgentLink, message: Record<string, unknown>): Promise<void> {
    const tunnelId = String(message.tunnelId || '');
    const device = this.deviceTunnels.get(tunnelId);
    if (device?.hostId === link.hostId && typeof message.data === 'string' && message.data.length <= 2_000_000) {
      const bytes = Buffer.from(message.data, 'base64');
      if (device.socket.destroyed || device.socket.writableLength + bytes.length > MAX_RELAY_BUFFER) {
        device.socket.destroy();
      } else device.socket.write(bytes);
      return;
    }
    const tunnel = this.tunnels.get(tunnelId);
    if (!tunnel || tunnel.hostId !== link.hostId || typeof message.data !== 'string' || message.data.length > 2_000_000) return;
    if (tunnel.socket.readyState !== WebSocket.OPEN) return;
    if (tunnel.socket.bufferedAmount > MAX_RELAY_BUFFER) {
      tunnel.socket.terminate();
      return;
    }
    tunnel.socket.send(Buffer.from(message.data, 'base64'), { binary: true });
    return;

  }

  private async onTunnelCloseMessage(link: AgentLink, message: Record<string, unknown>): Promise<void> {
    const tunnelId = String(message.tunnelId || '');
    const device = this.deviceTunnels.get(tunnelId);
    if (device?.hostId === link.hostId) {
      this.deviceTunnels.delete(tunnelId);
      device.socket.destroy();
      return;
    }
    const tunnel = this.tunnels.get(tunnelId);
    if (tunnel?.hostId === link.hostId) {
      this.tunnels.delete(tunnelId);
      tunnel.socket.close(1000, 'agent closed tunnel');
    }

  }

  private async storeSessionCapabilities(sessionId: string, report: ActiveSessionReport): Promise<void> {
    if (!report.details?.capabilities) return;
    await this.pool.query('UPDATE sessions SET capabilities=$2,device_metadata=$3 WHERE id=$1 AND (capabilities IS DISTINCT FROM $2 OR device_metadata IS DISTINCT FROM $3)',
      [sessionId, report.details.capabilities, report.details]);
  }

  private async storeDevices(hostId: string, providers: unknown): Promise<void> {
    if (providers === undefined) return;
    const statuses = normalizeProviderStatuses(providers);
    const old = await transaction(this.pool, async client => {
      const previous = await client.query('SELECT provider_status FROM hosts WHERE id=$1 FOR UPDATE', [hostId]);
      await client.query('UPDATE hosts SET devices=$2,provider_capabilities=$3,provider_status=$4 WHERE id=$1',
        [hostId, JSON.stringify(physicalDevicesFromProviders(providers)), JSON.stringify(cleanProviderCapabilities(providers)), JSON.stringify(statuses)]);
      return normalizeProviderStatuses(previous.rows[0]?.provider_status);
    });
    for (const status of statuses) {
      const previous = old.find(item => item.kind === status.kind);
      if (status.status === 'unavailable' && (previous?.status !== status.status || previous.code !== status.code)) {
        await recordServiceLog(this.pool, { hostId, service: 'agent', severity: 'error', code: 'agent.provider_unavailable',
          message: uiMessage('providers.failedLog', { p0: status.kind, p1: status.code ?? 'unknown' }) });
      } else if (status.status === 'ready' && previous?.status === 'unavailable') {
        await recordServiceLog(this.pool, { hostId, service: 'agent', severity: 'info', code: 'agent.provider_recovered',
          message: uiMessage('providers.recoveredLog', { p0: status.kind }) });
      }
    }
  }

  // A device failed its wipe (or an emulator could not be destroyed). The agent keeps it out of rotation; here
  // the admins are told. The ack is sent only after the audit record is stored, so the agent re-sends until then.
  private async onDeviceAlert(ws: WebSocket, hostId: string, message: Record<string, unknown>): Promise<void> {
    const id = String(message.id || '');
    const kind = String(message.kind || '');
    const deviceId = String(message.deviceId || '');
    if (!/^[A-Za-z0-9:._-]{1,160}$/.test(id) || !/^[a-z-]{1,32}$/.test(kind) || !deviceId || deviceId.length > 100) return;
    if (!this.seenAlerts.has(id)) {
      const reason = String(message.reason || 'unknown').replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 300);
      try {
        await recordAuditEvent(this.pool, { action: 'device.quarantined', outcome: 'failed', targetType: 'device', targetId: `${hostId}/${deviceId}`.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 100) });
      } catch { return; }
      await notifyAdmins(this.pool, { kind: 'device.quarantined', title: uiMessage('ui.a7e77506e76b', { p0: deviceId }),
        body: uiMessage('ui.0cc432761585', { p0: hostId, p1: kind, p2: reason }) });
      this.seenAlerts.add(id);
      if (this.seenAlerts.size > 1000) this.seenAlerts.delete(this.seenAlerts.values().next().value as string);
    }
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'alert-ack', id }));
  }

  // Bind the capability check to the socket, never to a reusable host name.
  private readonly diskAgents = new WeakMap<AgentLink, string>();
  async requireDiskAgent(hostId: string): Promise<string> {
    const link = this.agents.get(hostId);
    if (!liveAgent(link)) throw new ApiError(503, 'agent_offline', uiMessage('api.agent_offline'));
    const cached = this.diskAgents.get(link);
    if (cached) return cached;
    const result = await this.command(hostId, hostId, 'virtual-device-status', {}, 15_000).catch(() => null);
    if (this.agents.get(hostId) !== link || result?.supported !== true || result.version !== 'avd-v1' ||
        typeof result.repository !== 'string' || !result.repository.endsWith('/rdf-emulator')) {
      throw new ApiError(409, 'virtual_device_conflict', uiMessage('vd.incompatible'));
    }
    this.diskAgents.set(link, result.repository);
    return result.repository;
  }

  async command(hostId: string, sessionId: string, action: string, params: Record<string, unknown>, timeoutMs = 30_000, input?: InputMetadata, signal?: AbortSignal): Promise<Record<string, unknown>> {
    if (this.stopped) throw new Error(diagnostic('agent.da4390b715'));
    const agent = this.agents.get(hostId);
    if (!liveAgent(agent)) throw new ApiError(503, 'agent_offline', uiMessage('api.agent_offline'));
    if (action === 'start' && (params.profile as Record<string, unknown> | undefined)?.virtualDevice && !this.diskAgents.has(agent)) {
      throw new ApiError(409, 'virtual_device_conflict', uiMessage('vd.incompatible'));
    }
    if (action === 'start') this.locallyStartedSessions.add(sessionId);
    return this.pending.request({ ws: agent.ws, hostId, sessionId, action }, timeoutMs, (id, fail) => {
      agent.ws.send(JSON.stringify({ type: 'command', id, sessionId, action, params, ...(input ? { input } : {}) }),
        error => { if (error) fail(error); });
    }, signal);
  }

  private schedulePolicyApply(link: AgentLink, phase: 'apply' | 'refresh'): void {
    const hostId = link.hostId;
    if (this.policyRefreshInFlight.get(hostId) === link ||
        (this.policyRetryAfter.get(hostId) ?? 0) > Date.now()) return;
    this.policyRefreshInFlight.set(hostId, link);
    void this.applyHostPolicy(hostId).then(() => {
      if (this.agents.get(hostId) === link) this.policyRetryAfter.delete(hostId);
    }).catch(error => {
      if (this.agents.get(hostId) === link) {
        this.policyRetryAfter.set(hostId, Date.now() + 10_000);
        console.warn(diagnostic('agent.44f3937e7d', { p0: phase }), error.message);
      }
    }).finally(() => {
      if (this.policyRefreshInFlight.get(hostId) === link) this.policyRefreshInFlight.delete(hostId);
    });
  }

  supportsNodePolicy(hostId: string): boolean {
    return this.agents.get(hostId)?.policyVersion === 1;
  }

  async applyHostPolicy(hostId: string): Promise<Record<string, unknown>> {
    const link = this.agents.get(hostId);
    if (!liveAgent(link)) throw new ApiError(503, 'agent_offline', uiMessage('api.agent_offline'));
    if (!link.policyVersion) throw new Error(diagnostic('agent.9739cc8dd5'));
    const result = await this.pool.query('SELECT * FROM hosts WHERE id=$1 AND removed_at IS NULL', [hostId]);
    const host = result.rows[0];
    if (!host) throw new Error(diagnostic('agent.a86b3cc602'));
    if (this.agents.get(hostId) !== link) throw new Error(diagnostic('agent.0d0613dbd5'));
    const desired = desiredNodePolicy(host);
    const acknowledged = await this.command(hostId, hostId, 'set-policy', { policy: desired }, 30_000);
    if (this.agents.get(hostId) !== link || acknowledged.revision !== desired.revision || acknowledged.slots !== desired.slots ||
        acknowledged.slotCpu !== desired.slotCpu || acknowledged.slotMemoryMb !== desired.slotMemoryMb) {
      throw new Error(diagnostic('agent.8dc2ec0e2d'));
    }
    await transaction(this.pool, async client => {
      const updated = await client.query('UPDATE hosts SET slots=$2,applied_policy_revision=$3 WHERE id=$1 AND policy_revision=$3 RETURNING id',
        [hostId, desired.slots, desired.revision]);
      if (!updated.rowCount) throw new Error(diagnostic('agent.0d0613dbd5'));
      await client.query('INSERT INTO host_slots(host_id,slot_index) SELECT $1, generate_series(0,$2-1) ON CONFLICT DO NOTHING',
        [hostId, desired.slots]);
    });
    this.policyRetryAfter.delete(hostId);
    return acknowledged;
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

  private hasPendingStart(sessionId: string): boolean {
    return [...this.pending.values()].some(pending => pending.action === 'start' && pending.sessionId === sessionId);
  }

  hasAgent(hostId: string): boolean {
    return liveAgent(this.agents.get(hostId));
  }

  disconnectHost(hostId: string): void {
    this.agents.get(hostId)?.ws.close(4003, 'agent credential changed');
  }

  setViewerTransport(viewer: WebSocket, transport: 'webrtc' | 'websocket'): void { return this.streams.setViewerTransport(viewer, transport); }

  async openInput(sessionId: string, hostId: string, socket: WebSocket): Promise<{ inputEpoch: string; serverTime: number; inputMaxAgeMs: number }> { return this.streams.openInput(sessionId, hostId, socket); }

  async input(sessionId: string, hostId: string, socket: WebSocket, message: Record<string, unknown>, params: Record<string, unknown>): Promise<Record<string, unknown>> { return this.streams.input(sessionId, hostId, socket, message, params); }

  addViewer(sessionId: string, hostId: string, socket: WebSocket, inputReady?: { inputEpoch: string; serverTime: number; inputMaxAgeMs: number }): void { this.sessionHosts.set(sessionId, hostId); return this.streams.addViewer(sessionId, hostId, socket, inputReady); }

  requestKeyframe(sessionId: string, hostId: string, viewer: WebSocket): boolean { return this.streams.requestKeyframe(sessionId, hostId, viewer); }

  refreshStream(sessionId: string, hostId: string): void { return this.streams.refreshStream(sessionId, hostId); }

  onSessionClosed(listener: (sessionId: string) => void): () => void {
    if (!this.stopped) this.sessionClosedListeners.add(listener);
    return () => { this.sessionClosedListeners.delete(listener); };
  }

  // Test both transports synchronously, before either path registers a tunnel.
  private tunnelAvailable(sessionId: string, agent: AgentLink): boolean {
    if (this.tunnels.size + this.deviceTunnels.size >= this.adbLimits.total) return false;
    let sessionTunnels = 0;
    let hostTunnels = 0;
    for (const active of [this.tunnels, this.deviceTunnels]) {
      for (const tunnel of active.values()) {
        if (tunnel.sessionId === sessionId && ++sessionTunnels >= MAX_TUNNELS_PER_SESSION) return false;
        if (tunnel.hostId === agent.hostId && ++hostTunnels >= agent.tunnelLimit) return false;
      }
    }
    return true;
  }

  addDeviceTunnel(sessionId: string, hostId: string, socket: Socket, initial: Buffer): boolean {
    const agent = this.agents.get(hostId);
    if (!liveAgent(agent) || initial.length > 8192 || !this.tunnelAvailable(sessionId, agent)) return false;
    const tunnelId = randomUUID();
    this.deviceTunnels.set(tunnelId, { socket, sessionId, hostId });
    const send = (bytes: Buffer) => {
      const current = this.agents.get(hostId);
      if (!liveAgent(current) ||
          current.ws.bufferedAmount > MAX_RELAY_BUFFER || bytes.length > 1_000_000) {
        socket.destroy();
        return;
      }
      for (let offset = 0; offset < bytes.length; offset += 96_000) {
        current.ws.send(JSON.stringify({ type: 'tunnel-data', tunnelId,
          data: bytes.subarray(offset, offset + 96_000).toString('base64') }));
      }
    };
    agent.ws.send(JSON.stringify({ type: 'tunnel-open', tunnelId, sessionId, mode: 'device' }), error => {
      if (error) socket.destroy();
    });
    send(initial);
    socket.on('data', send);
    socket.on('close', () => {
      this.deviceTunnels.delete(tunnelId);
      const current = this.agents.get(hostId);
      if (current?.ws.readyState === WebSocket.OPEN) current.ws.send(JSON.stringify({ type: 'tunnel-close', tunnelId }));
    });
    socket.on('error', () => {});
    return true;
  }

  hasActiveTunnel(sessionId: string): boolean {
    for (const tunnel of [...this.tunnels.values(), ...this.deviceTunnels.values()]) if (tunnel.sessionId === sessionId) return true;
    return false;
  }

  addTunnel(sessionId: string, hostId: string, socket: WebSocket): void {
    const agent = this.agents.get(hostId);
    if (!liveAgent(agent)) { socket.close(1013, 'agent offline'); return; }
    if (!this.tunnelAvailable(sessionId, agent)) {
      socket.close(1013, 'ADB tunnel limit reached');
      return;
    }
    const tunnelId = randomUUID();
    this.tunnels.set(tunnelId, { socket, sessionId, hostId });
    agent.ws.send(JSON.stringify({ type: 'tunnel-open', tunnelId, sessionId }), error => {
      if (error) socket.terminate();
    });
    socket.on('message', (data, isBinary) => {
      if (!isBinary) { socket.close(1003, 'binary ADB frames required'); return; }
      const current = this.agents.get(hostId);
      if (!liveAgent(current)) { socket.close(1013, 'agent offline'); return; }
      if (current.ws.bufferedAmount > MAX_RELAY_BUFFER) {
        socket.close(1013, 'agent relay congested');
        return;
      }
      const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      if (bytes.length > 1_000_000) { socket.close(1009, 'ADB chunk too large'); return; }
      for (let offset = 0; offset < bytes.length; offset += 96_000) {
        current.ws.send(JSON.stringify({ type: 'tunnel-data', tunnelId, data: bytes.subarray(offset, offset + 96_000).toString('base64') }));
      }
    });
    socket.on('close', () => {
      this.tunnels.delete(tunnelId);
      const current = this.agents.get(hostId);
      if (current?.ws.readyState === WebSocket.OPEN) current.ws.send(JSON.stringify({ type: 'tunnel-close', tunnelId }));
    });
  }

  closeSessionChannels(sessionId: string): void {
    this.sessionHosts.delete(sessionId);
    this.media.cleanupSession(sessionId);
    for (const listener of this.sessionClosedListeners) listener(sessionId);
    for (const [id, tunnel] of this.deviceTunnels) {
      if (tunnel.sessionId !== sessionId) continue;
      this.deviceTunnels.delete(id);
      tunnel.socket.destroy();
      const agent = this.agents.get(tunnel.hostId);
      if (agent?.ws.readyState === WebSocket.OPEN) agent.ws.send(JSON.stringify({ type: 'tunnel-close', tunnelId: id }));
    }
    this.streams.closeSession(sessionId);
    for (const [id, tunnel] of this.tunnels) {
      if (tunnel.sessionId !== sessionId) continue;
      this.tunnels.delete(id);
      tunnel.socket.close(4001, 'session ended');
      const agent = this.agents.get(tunnel.hostId);
      if (agent?.ws.readyState === WebSocket.OPEN) agent.ws.send(JSON.stringify({ type: 'tunnel-close', tunnelId: id }));
    }
  }

  async releaseSession(sessionId: string, expectedState?: 'running', currentInventory?: () => boolean): Promise<void> {
    const discarded = expectedState ? undefined : await discardStoppedDisk(this.pool, this, sessionId);
    const released = await transaction(this.pool, async client => {
      if (discarded) await forgetDiscardedDisk(client, discarded);
      if (expectedState) {
        // A heartbeat snapshot may predate an accepted stop. Missing inventory
        // must not release a now-stopping lease without teardown confirmation.
        const current = await client.query('SELECT * FROM sessions WHERE id=$1 AND state=$2 FOR UPDATE', [sessionId, expectedState]);
        if (!current.rowCount || (currentInventory && !currentInventory())) return false;
        if (temporaryDisk(current.rows[0].disk_mode)) {
          // A missing container is not proof its volume has gone. Reconcile
          // through the normal confirmed stop on the next heartbeat.
          await client.query("UPDATE sessions SET state='stopping' WHERE id=$1", [sessionId]);
          return false;
        }
      }
      await client.query('UPDATE host_slots SET session_id=NULL WHERE session_id=$1', [sessionId]);
      // ADB leases and one-time tokens cascade from the session row.
      const deleted = await client.query('DELETE FROM sessions WHERE id=$1 RETURNING host_id', [sessionId]);
      return deleted.rows[0]?.host_id || false;
    });
    if (!released) return;
    if (expectedState) await sessionLog(this.pool, String(released), sessionId, 'session.container_missing', uiMessage('ui.69004b7318ca'), 'error');
    await sessionLog(this.pool, String(released), sessionId, 'session.released', uiMessage('ui.26c3d9e2e40d'));
    this.locallyStartedSessions.delete(sessionId);
    this.closeSessionChannels(sessionId);
  }

  // The caller has durably marked the lease stopping. Cleanup belongs to the
  // hub, not the HTTP request; reconciliation uses this same in-flight guard.
  stopSession(hostId: string, sessionId: string, force = false): void {
    this.scheduleSessionCleanup(hostId, sessionId, async () => {
      try {
        await sessionLog(this.pool, hostId, sessionId, 'session.stop_requested', force ? uiMessage('ui.f9f9df12b783') : uiMessage('ui.e676012adeb0'));
        await this.command(hostId, sessionId, force ? 'kill' : 'stop', {}, force ? START_CANCEL_TIMEOUT_MS : 150_000);
      } catch (error) {
        await sessionLog(this.pool, hostId, sessionId, 'session.stop_failed', String(error instanceof Error ? error.message : error), 'error');
        if (force || this.stopped || !this.hasAgent(hostId)) throw error;
        await sessionLog(this.pool, hostId, sessionId, 'session.kill_requested', uiMessage('ui.cec74000fe62'), 'warning');
        await this.command(hostId, sessionId, 'kill', {}, START_CANCEL_TIMEOUT_MS);
      }
      await this.releaseSession(sessionId);
    });
  }

  scheduleSessionCleanup(hostId: string, sessionId: string, cleanup: () => Promise<void>): Promise<void> | undefined {
    if (this.stopped || this.cancellationInFlight.has(sessionId) ||
        [...this.pending.values()].some(item => item.sessionId === sessionId && ['stop', 'kill'].includes(item.action))) return;
    this.cancellationInFlight.add(sessionId);
    this.closeSessionChannels(sessionId);
    // Revoke immediately. Slow stop/kill RPCs share a per-host budget across
    // explicit stops, expired leases and reconciliation after reconnect.
    const queue = this.cleanupQueues.get(hostId) ?? { active: 0, waiting: [] };
    this.cleanupQueues.set(hostId, queue);
    const task = (async () => {
      if (queue.active < MAX_CLEANUPS_PER_HOST) queue.active++;
      else await new Promise<void>(resume => queue.waiting.push(resume));
      if (!this.stopped) await cleanup();
    })().catch(async error => {
      await sessionLog(this.pool, hostId, sessionId, 'session.cleanup_deferred', uiMessage('ui.09da2443a162') + String(error instanceof Error ? error.message : error), 'error');
      // Keep the durable stopping row and reserved slot. A subsequent heartbeat
      // or reconnect retries cancellation, including after a broker restart.
    }).finally(() => {
      this.cancellationInFlight.delete(sessionId);
      const resume = queue.waiting.shift();
      if (resume) resume();
      else if (--queue.active === 0) this.cleanupQueues.delete(hostId);
    });
    this.trackAgentTask(task);
    return task;
  }

  private async releaseStaleStartingSession(sessionId: string): Promise<void> {
    // Reserve preparation slots until their persisted start deadline plus one minute.
    // Pending RPCs also cover reconnects while the control worker continues its build.
    if (this.hasPendingStart(sessionId)) return;
    const released = await transaction(this.pool, async client => {
      const result = await client.query(
        "SELECT id,host_id,owner_user_id,startup_deadline_at FROM sessions WHERE id=$1 AND state='starting' " +
        "AND COALESCE(startup_deadline_at,created_at + interval '15 minutes') <= now() - interval '1 minute' FOR UPDATE",
        [sessionId],
      );
      if (!result.rowCount) return null;
      const row = result.rows[0];
      if (row.startup_deadline_at) {
        await client.query("UPDATE sessions SET state='stopping',error=$2 WHERE id=$1", [sessionId, uiMessage('ui.aa2682d7d1fa')]);
        return row;
      }
      await client.query('UPDATE host_slots SET session_id=NULL WHERE session_id=$1', [sessionId]);
      await client.query('DELETE FROM sessions WHERE id=$1', [sessionId]);
      return true;
    });
    if (released === true) { this.locallyStartedSessions.delete(sessionId); this.closeSessionChannels(sessionId); }
    else if (released) {
      await sessionLog(this.pool, String(released.host_id), sessionId, 'session.start_timeout', uiMessage('ui.d47594e8d152'), 'error');
      await notifyUser(this.pool, String(released.owner_user_id), { kind: 'session.failed', title: uiMessage('ui.49137ce3f979'), body: uiMessage('ui.8185909700d0'), sessionId });
      this.stopSession(String(released.host_id), sessionId, true);
    }
  }

  private async agentClosed(link: AgentLink): Promise<void> {
    this.media.cleanupLink(link);
    // Replacing a connection preserves starts, never RPCs bound to the closed socket.
    this.pending.rejectWhere(pending => pending.ws === link.ws && pending.action !== 'start', new Error(diagnostic('agent.c74f3d49fe')));
    if (this.agents.get(link.hostId) !== link) return;
    this.agents.delete(link.hostId);
    emitServiceLog(this.pool, { service: 'server', severity: 'warning', code: 'agent.disconnected', hostId: link.hostId });
    await this.pool.query(`UPDATE hosts SET status='offline' WHERE id=$1`, [link.hostId]).catch(() => {});
    const result = await this.pool.query(`SELECT id FROM sessions WHERE host_id=$1 AND state IN ('starting','running','stopping')`, [link.hostId]).catch(() => ({ rows: [] }));
    for (const row of result.rows) {
      if (this.stopped || this.agents.has(link.hostId)) return;
      await sessionLog(this.pool, link.hostId, row.id, 'session.agent_disconnected', uiMessage('ui.9ad97d6ce64c'), 'warning');
      if (this.stopped || this.agents.has(link.hostId)) return;
      this.closeSessionChannels(row.id);
    }
  }

  private async flushMaintenanceLogs(hostId: string): Promise<void> {
    for (const [key, state] of this.maintenanceLogs) {
      if (state.hostId !== hostId) continue;
      const writes = state.writes;
      await writes;
      if (state.writes === writes) this.maintenanceLogs.delete(key);
    }
  }

  private closeStaleAgents(): void {
    for (const link of this.agents.values()) {
      if (Date.now() - link.lastHeartbeat > 45_000) link.ws.close(1011, 'heartbeat timeout');
    }
  }
}
