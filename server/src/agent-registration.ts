import WebSocket from 'ws';
import type { Pool } from 'pg';
import { negotiatedTunnelLimit, type AdbLimits } from './adb-limits.js';
import type { AgentDevices } from './agent-devices.js';
import type { AgentDiagnostics } from './agent-diagnostics.js';
import { registerHost, recordHeartbeat } from './agent-host.js';
import type { AgentLink } from './agent-link.js';
import type { AgentPolicy } from './agent-policy.js';
import { cleanAgentMetrics } from './agent-report.js';
import type { AgentRequests } from './agent-requests.js';
import type { AgentSessionRecovery } from './agent-session-recovery.js';
import { diagnostic } from './diagnostics.js';
import { desiredNodePolicy } from './node-policy.js';
import { emitServiceLog } from './service-log.js';

// Wire reports include older agents. Admission applies the separate node policy ceiling.
const MAX_REPORTED_SLOTS = 256;
const validSlots = (slots: number) => Number.isInteger(slots) && slots >= 0 && slots <= MAX_REPORTED_SLOTS;

type Registration = {
  pool: Pool;
  adbLimits: AdbLimits;
  agents: Map<string, AgentLink>;
  devices: AgentDevices;
  pending: AgentRequests;
  policy: AgentPolicy;
  recovery: AgentSessionRecovery;
  logs: AgentDiagnostics;
  closeSessionChannels(id: string): void;
  flushMaintenanceLogs(hostId: string): Promise<void>;
};

/** Owns hello and heartbeat processing. Stale inventories cannot activate a replaced socket. */
export class AgentRegistration {
  private readonly connecting = new Map<string, WebSocket>();
  private stopped = false;

  constructor(private readonly owner: Registration) {}

  disconnect(hostId: string): void {
    this.connecting.get(hostId)?.close(4003, diagnostic('agent.link.credential_changed'));
    this.connecting.delete(hostId);
  }

  dispose(): void {
    this.stopped = true;
    this.connecting.clear();
  }

  async hello(ws: WebSocket, expectedHostId: string, message: Record<string, unknown>, setLink: (link: AgentLink) => void): Promise<void> {
    if (this.stopped || ws.readyState >= WebSocket.CLOSING || this.connecting.get(expectedHostId) === ws) return;
    this.connecting.get(expectedHostId)?.close(1012, diagnostic('agent.link.replaced'));
    this.connecting.set(expectedHostId, ws);
    try {
      await this.register(ws, expectedHostId, message, setLink);
    } finally {
      if (this.connecting.get(expectedHostId) === ws) this.connecting.delete(expectedHostId);
    }
  }

  private async register(ws: WebSocket, expectedHostId: string, message: Record<string, unknown>, setLink: (link: AgentLink) => void): Promise<void> {
    const hostId = String(message.hostId || '');
    const name = String(message.name || hostId);
    const slots = Number(message.slots);
    if (hostId !== expectedHostId || !/^[A-Za-z0-9._-]{1,100}$/.test(hostId) || !name || name.length > 120 || !validSlots(slots)) {
      ws.close(1008, diagnostic('agent.link.invalid_hello')); return;
    }
    const existing = this.owner.agents.get(hostId);
    if (existing && existing.ws !== ws) {
      existing.ws.close(1012, diagnostic('agent.link.replaced'));
      for (const id of existing.readySessions) this.owner.closeSessionChannels(id);
    }
    const metrics = cleanAgentMetrics(message.metrics, message.providers);
    const policyVersion = message.policyVersion === 1 ? 1 : 0;
    const registered = await registerHost(this.owner.pool, hostId, name, policyVersion ? 0 : slots, metrics, policyVersion);
    if (!registered) { ws.close(4003, diagnostic('agent.link.credential_changed')); return; }
    const currentHello = () => !this.stopped && !(ws.readyState >= WebSocket.CLOSING) && this.connecting.get(hostId) === ws;
    if (!currentHello()) return;
    await this.owner.devices.storeDevices(hostId, message.providers);
    if (!currentHello()) return;
    const tunnelLimit = negotiatedTunnelLimit(this.owner.adbLimits, message.adbTunnelsPerHost);
    const link = { ws, hostId, lastHeartbeat: Date.now(), policyVersion, tunnelLimit,
      readySessions: new Set<string>(), recoveringStarts: new Set<string>(), revokedInInventory: new Set<string>(),
      preparingSessions: new Set<string>(), missingSessions: new Set<string>() };
    this.owner.agents.set(hostId, link);
    const inventory = this.owner.recovery.beginInventory(link);
    // A brief transport reconnect must not cancel a long preparation already running on this node.
    for (const pending of this.owner.pending.values()) if (pending.action === 'start' && pending.hostId === hostId) pending.ws = ws;
    this.owner.policy.reset(hostId);
    setLink(link);
    emitServiceLog(this.owner.pool, { service: 'server', severity: 'info', code: 'agent.connected', hostId });
    ws.send(JSON.stringify({ type: 'welcome', hostId }));
    if (Array.isArray(message.sessionDiagnostics)) for (const event of message.sessionDiagnostics.slice(0, 4000)) {
      if (!event || typeof event !== 'object') continue;
      if (this.owner.agents.get(hostId) !== link) return;
      await this.owner.logs.onSessionLogMessage(ws, link, {
        type: 'session-log', sessionId: (event as Record<string, unknown>).sessionId, event,
      });
    }
    if (this.owner.agents.get(hostId) !== link) return;
    await this.owner.flushMaintenanceLogs(hostId);
    if (!inventory.current()) return;
    if (policyVersion) this.owner.policy.schedulePolicyApply(link, 'apply');
    return this.owner.recovery.reconcile(link, message.activeSessions, inventory, 'hello');
  }

  async heartbeat(ws: WebSocket, link: AgentLink, message: Record<string, unknown>): Promise<void> {
    if (message.hostId !== link.hostId) { ws.close(1008, diagnostic('agent.link.host_mismatch')); return; }
    const slots = Number(message.slots);
    if (!validSlots(slots)) { ws.close(1008, diagnostic('agent.link.invalid_slots')); return; }
    const metrics = cleanAgentMetrics(message.metrics, message.providers);
    // A valid heartbeat proves liveness before potentially slow log storage.
    link.lastHeartbeat = Date.now();
    const inventory = this.owner.recovery.beginInventory(link);
    await this.owner.flushMaintenanceLogs(link.hostId);
    if (!inventory.current()) return;
    await this.owner.devices.storeDevices(link.hostId, message.providers);
    if (!inventory.current()) return;
    const revision = Number(message.policyRevision);
    const hostRow = await recordHeartbeat(this.owner.pool, link, slots, metrics);
    if (!inventory.current()) return;
    if (link.policyVersion && hostRow) {
      const desired = desiredNodePolicy(hostRow);
      if (revision !== desired.revision || slots !== desired.slots ||
          Number(hostRow.applied_policy_revision) !== desired.revision) {
        this.owner.policy.schedulePolicyApply(link, 'refresh');
      }
    }
    return this.owner.recovery.reconcile(link, message.activeSessions, inventory, 'heartbeat');
  }
}
