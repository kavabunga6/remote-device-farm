import { expireStartup, releaseLease } from './session-release.js';
import { DEFAULT_ADB_LIMITS, negotiatedTunnelLimit, type AdbLimits } from './adb-limits.js';
import { decodeVideoFrame } from '../../agent/src/video-wire.mjs';
import { diagnostic } from './diagnostics.js';
import { AgentStreams } from './agent-streams.js';
import { AgentMedia } from './agent-media.js';
import { AgentRequests, BrokerShutdown, StartUnconfirmed } from './agent-requests.js';
import { ApiError, isUuid } from './http-common.js';
import { acceptAgentResult } from './agent-result.js';
import { uiMessage } from './messages.js';
import { emitServiceLog, sessionLog } from './service-log.js';
import type { InputMetadata } from './stream-input.js';
import type { Socket } from 'node:net';
import WebSocket from 'ws';
import type { Pool } from 'pg';
import { registerHost, recordHeartbeat } from './agent-host.js';
import { desiredNodePolicy } from './node-policy.js';
import { cleanAgentMetrics } from './agent-report.js';
import { START_CANCEL_TIMEOUT_MS } from './startup-progress.js';
import { liveAgent, AGENT_TIMEOUT_MS, type AgentLink } from './agent-link.js';
import { AgentDevices } from './agent-devices.js';
import { AgentDiagnostics } from './agent-diagnostics.js';
import { AgentPolicy } from './agent-policy.js';
import { confirmedDiskStart } from './recovery-identity.js';
import { AgentSessionRecovery } from './agent-session-recovery.js';
import { AgentTunnels } from './agent-tunnels.js';

const MAX_CLEANUPS_PER_HOST = 4;

export class AgentHub {
  private readonly agents = new Map<string, AgentLink>();
  private readonly connecting = new Map<string, WebSocket>();
  private readonly pending = new AgentRequests();
  // Keep cancelled starts bound to their original diagnostics until the lease is released.
  private readonly locallyStartedSessions = new Map<string, 'active' | 'stopping'>();
  private readonly cancellationInFlight = new Set<string>();
  private readonly cleanupQueues = new Map<string, { active: number; waiting: Array<() => void> }>();
  private readonly sessionClosedListeners = new Set<(sessionId: string) => void>();
  private readonly sessionHosts = new Map<string, string>();

  private readonly staleTimer: NodeJS.Timeout;
  private readonly agentSockets = new Map<WebSocket, NodeJS.Timeout>();
  private readonly agentTasks = new Set<Promise<void>>();
  private stopped = false;
  private stopping?: Promise<void>;

  private readonly streams: AgentStreams;
  private readonly media: AgentMedia;
  private readonly tunnels: AgentTunnels;
  private readonly devices: AgentDevices;
  private readonly logs: AgentDiagnostics;
  private readonly policy: AgentPolicy;
  private readonly recovery: AgentSessionRecovery;

  constructor(private readonly pool: Pool, private readonly adbLimits: AdbLimits = DEFAULT_ADB_LIMITS) {
    this.tunnels = new AgentTunnels(this.agents, adbLimits);
    this.devices = new AgentDevices(pool);
    this.logs = new AgentDiagnostics(pool, this.pending, this.agents, this.locallyStartedSessions, task => this.trackAgentTask(task));
    this.policy = new AgentPolicy(pool, this.agents, this);
    this.recovery = new AgentSessionRecovery(pool, this.agents, this.pending, this,
      id => this.releaseStaleStartingSession(id), task => this.trackAgentTask(task));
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
    this.pending.rejectWhere(() => true, new BrokerShutdown(diagnostic('agent.da4390b715')));
    this.streams.dispose();
    this.tunnels.dispose(sockets);
    this.sessionClosedListeners.clear();
    this.sessionHosts.clear();
    this.media.dispose();
    this.locallyStartedSessions.clear();
    this.policy.dispose();
    this.logs.dispose();
    for (const socket of sockets) socket.terminate();
    this.stopping = Promise.allSettled([...this.agentTasks]).then(() => {});
    return this.stopping;
  }

  attachAgent(ws: WebSocket, expectedHostId: string): void {
    if (this.stopped) { ws.terminate(); return; }
    let link: AgentLink | undefined;
    const helloTimer = setTimeout(() => { if (!link) ws.close(1008, diagnostic('agent.link.hello_required')); }, 10_000);
    this.agentSockets.set(ws, helloTimer);
    ws.on('message', (raw, binary) => {
      if (this.stopped) return;
      if (binary) {
        const frame = Buffer.isBuffer(raw) && decodeVideoFrame(raw);
        if (!frame) { ws.close(1003, diagnostic('agent.link.invalid_media_packet')); return; }
        if (!link || this.agents.get(expectedHostId) !== link) return;
        const pending = this.media.receive(link, frame);
        if (pending) this.trackAgentTask(pending);
        return;
      }
      if (typeof raw === 'string' || Buffer.isBuffer(raw)) {
        let message: Record<string, unknown>;
        try { message = JSON.parse(raw.toString()) as Record<string, unknown>; }
        catch { ws.close(1003, diagnostic('agent.link.invalid_json')); return; }
        this.trackAgentTask(this.onAgentMessage(ws, expectedHostId, message, value => { link = value; clearTimeout(helloTimer); }).catch(() => {
          emitServiceLog(this.pool, { service: 'server', severity: 'error', code: 'agent.message_failed', hostId: expectedHostId });
          ws.close(1011, diagnostic('agent.link.message_failed'));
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
      this.connecting.get(expectedHostId)?.close(1012, diagnostic('agent.link.replaced'));
      this.connecting.set(expectedHostId, ws);
      try { await this.onHelloMessage(ws, expectedHostId, message, setLink); }
      finally { if (this.connecting.get(expectedHostId) === ws) this.connecting.delete(expectedHostId); }
      return;
    }

    const link = this.agents.get(expectedHostId);
    if (!link || link.ws !== ws) { ws.close(1008, diagnostic('agent.link.hello_required')); return; }
    if (message.type === 'heartbeat') return this.onHeartbeatMessage(ws, link, message);
    if (message.type === 'device-alert') return this.onDeviceAlert(ws, link.hostId, message);
    if (message.type === 'session-log') return this.logs.onSessionLogMessage(ws, link, message);
    if (message.type === 'startup-progress') return this.logs.onStartupProgressMessage(ws, link, message);
    if (message.type === 'result') return acceptAgentResult(this.pending, ws, message);
    if (['frame', 'video-config', 'video-frame', 'audio-config', 'audio-frame', 'audio-unavailable'].includes(String(message.type))) return this.onMediaMessage(link, message);
    if (message.type === 'tunnel-data') return this.tunnels.onTunnelDataMessage(link, message);
    if (message.type === 'tunnel-close') return this.tunnels.onTunnelCloseMessage(link, message);
  }

  private async onHelloMessage(ws: WebSocket, expectedHostId: string, message: Record<string, unknown>, setLink: (link: AgentLink) => void): Promise<void> {
    const hostId = String(message.hostId || '');
    const name = String(message.name || hostId);
    const slots = Number(message.slots);
    if (hostId !== expectedHostId || !/^[A-Za-z0-9._-]{1,100}$/.test(hostId) || !name || name.length > 120 || !Number.isInteger(slots) || slots < 0 || slots > 256) {
      ws.close(1008, diagnostic('agent.link.invalid_hello')); return;
    }
    const existing = this.agents.get(hostId);
    if (existing && existing.ws !== ws) {
      existing.ws.close(1012, diagnostic('agent.link.replaced'));
      for (const id of existing.readySessions) this.closeSessionChannels(id);
    }
    const metrics = cleanAgentMetrics(message.metrics);
    const policyVersion = message.policyVersion === 1 ? 1 : 0;
    await registerHost(this.pool, hostId, name, policyVersion ? 0 : slots, metrics, policyVersion);
    const currentHello = () => !this.stopped && !(ws.readyState >= WebSocket.CLOSING) && this.connecting.get(hostId) === ws;
    if (!currentHello()) return;
    await this.devices.storeDevices(hostId, message.providers);
    if (!currentHello()) return;
    const tunnelLimit = negotiatedTunnelLimit(this.adbLimits, message.adbTunnelsPerHost);
    const link = { ws, hostId, lastHeartbeat: Date.now(), policyVersion, tunnelLimit,
      readySessions: new Set<string>(), recoveringStarts: new Set<string>(), revokedInInventory: new Set<string>(),
      preparingSessions: new Set<string>(), missingSessions: new Set<string>() };
    this.agents.set(hostId, link);
    const inventory = this.recovery.beginInventory(link);
    // A brief transport reconnect must not cancel a long preparation already running on this node.
    for (const pending of this.pending.values()) if (pending.action === 'start' && pending.hostId === hostId) pending.ws = ws;
    this.policy.reset(hostId);
    setLink(link);
    emitServiceLog(this.pool, { service: 'server', severity: 'info', code: 'agent.connected', hostId });
    ws.send(JSON.stringify({ type: 'welcome', hostId }));
    if (Array.isArray(message.sessionDiagnostics)) for (const event of message.sessionDiagnostics.slice(0, 4000)) {
      if (!event || typeof event !== 'object') continue;
      await this.onAgentMessage(ws, hostId, { type: 'session-log', sessionId: (event as Record<string, unknown>).sessionId, event }, setLink);
    }
    await this.flushMaintenanceLogs(hostId);
    if (!inventory.current()) return;
    if (policyVersion) this.policy.schedulePolicyApply(link, 'apply');
    return this.recovery.reconcile(link, message.activeSessions, inventory, 'hello');
  }

  private async onHeartbeatMessage(ws: WebSocket, link: AgentLink, message: Record<string, unknown>): Promise<void> {
    if (message.hostId !== link.hostId) { ws.close(1008, diagnostic('agent.link.host_mismatch')); return; }
    const slots = Number(message.slots);
    if (!Number.isInteger(slots) || slots < 0 || slots > 256) { ws.close(1008, diagnostic('agent.link.invalid_slots')); return; }
    const metrics = cleanAgentMetrics(message.metrics);
    // A valid heartbeat proves liveness before potentially slow log storage.
    link.lastHeartbeat = Date.now();
    const inventory = this.recovery.beginInventory(link);
    await this.flushMaintenanceLogs(link.hostId);
    if (!inventory.current()) return;
    await this.devices.storeDevices(link.hostId, message.providers);
    if (!inventory.current()) return;
    const revision = Number(message.policyRevision);
    const hostRow = await recordHeartbeat(this.pool, link, slots, metrics);
    if (!inventory.current()) return;
    if (link.policyVersion && hostRow) {
      const desired = desiredNodePolicy(hostRow);
      if (revision !== desired.revision || slots !== desired.slots ||
          Number(hostRow.applied_policy_revision) !== desired.revision) {
        this.policy.schedulePolicyApply(link, 'refresh');
      }
    }
    return this.recovery.reconcile(link, message.activeSessions, inventory, 'heartbeat');
  }

  private onMediaMessage(link: AgentLink, message: Record<string, unknown>): Promise<void> | void {
    return this.media.receive(link, message);
  }

  private onDeviceAlert(ws: WebSocket, hostId: string, message: Record<string, unknown>): Promise<void> {
    return this.devices.onDeviceAlert(ws, hostId, message);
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
    if (this.stopped) throw new BrokerShutdown(diagnostic('agent.da4390b715'));
    const agent = this.agents.get(hostId);
    if (!liveAgent(agent)) throw new ApiError(503, 'agent_offline', uiMessage('api.agent_offline'));
    const disk = action === 'start' ? (params.profile as Record<string, unknown> | undefined)?.virtualDevice : undefined;
    if (disk && !this.diskAgents.has(agent)) {
      throw new ApiError(409, 'virtual_device_conflict', uiMessage('vd.incompatible'));
    }
    if (action === 'start') this.locallyStartedSessions.set(sessionId, 'active');
    else if (sessionId !== hostId && isUuid(sessionId) && action !== 'stop' && action !== 'kill' && !agent.readySessions.has(sessionId)) {
      throw new ApiError(409, 'session_not_ready', uiMessage('ui.b9683f8115fc', {}, 'en'));
    }
    const result = await this.pending.request({ ws: agent.ws, hostId, sessionId, action }, timeoutMs, (id, fail) => {
      agent.ws.send(JSON.stringify({ type: 'command', id, sessionId, action, params, ...(input ? { input } : {}) }),
        error => { if (error) fail(error); });
    }, signal);
    if (disk && !confirmedDiskStart(disk, result)) {
      throw new StartUnconfirmed(uiMessage('ui.b9683f8115fc', {}, 'en'));
    }
    if (action === 'start' && this.agents.get(hostId) === agent &&
        this.locallyStartedSessions.get(sessionId) === 'active' && !this.cancellationInFlight.has(sessionId)) {
      agent.readySessions.add(sessionId);
      agent.recoveringStarts.delete(sessionId);
    }
    return result;
  }

  supportsNodePolicy(hostId: string): boolean {
    return this.policy.supportsNodePolicy(hostId);
  }

  applyHostPolicy(hostId: string): Promise<Record<string, unknown>> {
    return this.policy.applyHostPolicy(hostId);
  }

  hasAgent(hostId: string, sessionId?: string, starting = false): boolean {
    const link = this.agents.get(hostId);
    return liveAgent(link) && (!sessionId || (starting ? !link.recoveringStarts.has(sessionId) : link.readySessions.has(sessionId)));
  }

  disconnectHost(hostId: string): void {
    this.agents.get(hostId)?.ws.close(4003, diagnostic('agent.link.credential_changed'));
  }

  setViewerTransport(viewer: WebSocket, transport: 'webrtc' | 'websocket'): void { return this.streams.setViewerTransport(viewer, transport); }

  async openInput(sessionId: string, hostId: string, socket: WebSocket): Promise<{ inputEpoch: string; serverTime: number; inputMaxAgeMs: number }> { return this.streams.openInput(sessionId, hostId, socket); }

  async input(sessionId: string, hostId: string, socket: WebSocket, message: Record<string, unknown>, params: Record<string, unknown>): Promise<Record<string, unknown>> { return this.streams.input(sessionId, hostId, socket, message, params); }

  addViewer(sessionId: string, hostId: string, socket: WebSocket, inputReady?: { inputEpoch: string; serverTime: number; inputMaxAgeMs: number }, scrcpy = false, streamMaxSize?: number): void {
    this.sessionHosts.set(sessionId, hostId);
    this.streams.addViewer(sessionId, hostId, socket, inputReady, scrcpy, streamMaxSize);
  }

  requestKeyframe(sessionId: string, hostId: string, viewer: WebSocket): boolean { return this.streams.requestKeyframe(sessionId, hostId, viewer); }

  refreshStream(sessionId: string, hostId: string): void { return this.streams.refreshStream(sessionId, hostId); }

  onSessionClosed(listener: (sessionId: string) => void): () => void {
    if (!this.stopped) this.sessionClosedListeners.add(listener);
    return () => { this.sessionClosedListeners.delete(listener); };
  }

  addDeviceTunnel(sessionId: string, hostId: string, socket: Socket, initial: Buffer): boolean {
    if (isUuid(sessionId) && !this.hasAgent(hostId, sessionId)) return false;
    return this.tunnels.addDeviceTunnel(sessionId, hostId, socket, initial);
  }

  hasActiveTunnel(sessionId: string): boolean {
    return this.tunnels.hasActiveTunnel(sessionId);
  }

  addTunnel(sessionId: string, hostId: string, socket: WebSocket): void {
    if (isUuid(sessionId) && !this.hasAgent(hostId, sessionId)) { socket.close(1013); return; }
    this.tunnels.addTunnel(sessionId, hostId, socket);
  }

  closeSessionChannels(sessionId: string): void {
    this.sessionHosts.delete(sessionId);
    this.media.cleanupSession(sessionId);
    for (const listener of this.sessionClosedListeners) listener(sessionId);
    this.tunnels.closeDeviceTunnels(sessionId);
    this.streams.closeSession(sessionId);
    this.tunnels.closeTunnels(sessionId);
  }

  async releaseSession(sessionId: string, expectedState?: 'running', currentInventory?: () => boolean): Promise<void> {
    const released = await releaseLease(this.pool, this, sessionId, expectedState, currentInventory);
    if (released) this.forgetSession(released, sessionId);
  }

  private revokeSession(hostId: string, sessionId: string): void {
    const link = this.agents.get(hostId);
    link?.revokedInInventory.add(sessionId);
    link?.readySessions.delete(sessionId);
    link?.recoveringStarts.delete(sessionId);
    this.closeSessionChannels(sessionId);
  }

  private forgetSession(hostId: string, sessionId: string): void {
    this.locallyStartedSessions.delete(sessionId);
    this.revokeSession(hostId, sessionId);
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
        this.pending.hasAction(sessionId, 'stop', 'kill')) return;
    this.cancellationInFlight.add(sessionId);
    if (this.locallyStartedSessions.has(sessionId)) this.locallyStartedSessions.set(sessionId, 'stopping');
    this.revokeSession(hostId, sessionId);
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
    const released = await expireStartup(this.pool, this, sessionId);
    if (released) this.forgetSession(released, sessionId);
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

  private flushMaintenanceLogs(hostId: string): Promise<void> {
    return this.logs.flushMaintenanceLogs(hostId);
  }

  private closeStaleAgents(): void {
    for (const link of this.agents.values()) {
      if (Date.now() - link.lastHeartbeat > AGENT_TIMEOUT_MS) link.ws.close(1011, diagnostic('agent.link.heartbeat_timeout'));
    }
  }
}
