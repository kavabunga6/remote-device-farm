import { expireStartup, releaseLease } from './session-release.js';
import { DEFAULT_ADB_LIMITS, type AdbLimits } from './adb-limits.js';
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
import { AgentRegistration } from './agent-registration.js';
import { AgentCleanup } from './agent-cleanup.js';
import { liveAgent, AGENT_TIMEOUT_MS, type AgentLink } from './agent-link.js';
import { AgentDevices } from './agent-devices.js';
import { AgentDiagnostics } from './agent-diagnostics.js';
import { AgentPolicy } from './agent-policy.js';
import { confirmedDiskStart, confirmedProxyStart } from './recovery-identity.js';
import { AgentSessionRecovery } from './agent-session-recovery.js';
import { AgentTunnels } from './agent-tunnels.js';

export class AgentHub {
  private readonly agents = new Map<string, AgentLink>();
  private readonly registration: AgentRegistration;
  private readonly pending = new AgentRequests();
  // Keep cancelled starts bound to their original diagnostics until the lease is released.
  private readonly locallyStartedSessions = new Map<string, 'active' | 'stopping'>();
  private readonly cleanup: AgentCleanup;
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

  constructor(private readonly pool: Pool, adbLimits: AdbLimits = DEFAULT_ADB_LIMITS) {
    this.tunnels = new AgentTunnels(this.agents, adbLimits);
    this.devices = new AgentDevices(pool);
    this.logs = new AgentDiagnostics(pool, this.pending, this.agents, this.locallyStartedSessions, task => this.trackAgentTask(task));
    this.policy = new AgentPolicy(pool, this.agents, this);
    this.recovery = new AgentSessionRecovery(pool, this.agents, this.pending, this,
      id => this.releaseStaleStartingSession(id), task => this.trackAgentTask(task));
    this.cleanup = new AgentCleanup(pool, this.pending, this, (hostId, sessionId) => {
      if (this.locallyStartedSessions.has(sessionId)) this.locallyStartedSessions.set(sessionId, 'stopping');
      this.revokeSession(hostId, sessionId);
    }, task => this.trackAgentTask(task));
    this.registration = new AgentRegistration({
      pool, adbLimits, agents: this.agents, pending: this.pending, devices: this.devices,
      policy: this.policy, recovery: this.recovery, logs: this.logs,
      closeSessionChannels: id => this.closeSessionChannels(id),
      flushMaintenanceLogs: hostId => this.flushMaintenanceLogs(hostId),
    });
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
    this.registration.dispose();
    this.cleanup.dispose();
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
    if (message.type === 'hello') return this.registration.hello(ws, expectedHostId, message, setLink);
    const link = this.agents.get(expectedHostId);
    if (!link || link.ws !== ws) { ws.close(1008, diagnostic('agent.link.hello_required')); return; }
    if (message.type === 'heartbeat') return this.registration.heartbeat(ws, link, message);
    if (message.type === 'device-alert') return this.onDeviceAlert(ws, link.hostId, message);
    if (message.type === 'session-log') return this.logs.onSessionLogMessage(ws, link, message);
    if (message.type === 'startup-progress') return this.logs.onStartupProgressMessage(ws, link, message);
    if (message.type === 'result') return acceptAgentResult(this.pending, ws, message);
    if (['frame', 'video-config', 'video-frame', 'audio-config', 'audio-frame', 'audio-unavailable'].includes(String(message.type))) return this.onMediaMessage(link, message);
    if (message.type === 'tunnel-data') return this.tunnels.onTunnelDataMessage(link, message);
    if (message.type === 'tunnel-close') return this.tunnels.onTunnelCloseMessage(link, message);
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
    const proxyOnly = action === 'start' && (params.profile as Record<string, unknown> | undefined)?.proxyOnly === true;
    const wireAction = proxyOnly ? 'start-proxy-guard-v1' : action;
    const disk = action === 'start' ? (params.profile as Record<string, unknown> | undefined)?.virtualDevice : undefined;
    if (disk && !this.diskAgents.has(agent)) {
      throw new ApiError(409, 'virtual_device_conflict', uiMessage('vd.incompatible'));
    }
    if (action === 'start') this.locallyStartedSessions.set(sessionId, 'active');
    else if (sessionId !== hostId && isUuid(sessionId) && action !== 'stop' && action !== 'kill' && !agent.readySessions.has(sessionId)) {
      throw new ApiError(409, 'session_not_ready', uiMessage('ui.b9683f8115fc', {}, 'en'));
    }
    const result = await this.pending.request({ ws: agent.ws, hostId, sessionId, action }, timeoutMs, (id, fail) => {
      agent.ws.send(JSON.stringify({ type: 'command', id, sessionId, action: wireAction, params, ...(input ? { input } : {}) }),
        error => { if (error) fail(error); });
    }, signal);
    if (proxyOnly && !confirmedProxyStart(result)) throw new ApiError(409, 'android_proxy_unavailable', uiMessage('androidProxy.unsupported'));
    if (disk && !confirmedDiskStart(disk, result)) {
      throw new StartUnconfirmed(uiMessage('ui.b9683f8115fc', {}, 'en'));
    }
    if (action === 'start' && this.agents.get(hostId) === agent &&
        this.locallyStartedSessions.get(sessionId) === 'active' && !this.cleanup.has(sessionId)) {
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
    this.registration.disconnect(hostId);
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

  stopSession(hostId: string, sessionId: string, force = false): void {
    this.cleanup.stopSession(hostId, sessionId, force);
  }

  scheduleSessionCleanup(hostId: string, sessionId: string, cleanup: () => Promise<void>): Promise<void> | undefined {
    return this.cleanup.schedule(hostId, sessionId, cleanup);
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
