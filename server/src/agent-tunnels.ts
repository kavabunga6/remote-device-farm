import type { AdbLimits } from './adb-limits.js';
import { diagnostic } from './diagnostics.js';
import { randomUUID } from 'node:crypto';
import type { Socket } from 'node:net';
import WebSocket from 'ws';
import { liveAgent, type AgentLink } from './agent-link.js';

type Tunnel = { socket: WebSocket; sessionId: string; hostId: string };
type DeviceTunnel = { socket: Socket; sessionId: string; hostId: string };

const MAX_RELAY_BUFFER = 4 * 1024 * 1024;
const MAX_TUNNELS_PER_SESSION = 8;

export class AgentTunnels {
  private readonly tunnels = new Map<string, Tunnel>();
  private readonly deviceTunnels = new Map<string, DeviceTunnel>();

  constructor(
    private readonly agents: ReadonlyMap<string, AgentLink>,
    private readonly adbLimits: AdbLimits,
  ) {}

  dispose(sockets: Set<WebSocket>): void {
    for (const tunnel of this.tunnels.values()) sockets.add(tunnel.socket);
    for (const tunnel of this.deviceTunnels.values()) tunnel.socket.destroy();
    this.tunnels.clear();
    this.deviceTunnels.clear();
  }

  async onTunnelDataMessage(link: AgentLink, message: Record<string, unknown>): Promise<void> {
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
  }

  async onTunnelCloseMessage(link: AgentLink, message: Record<string, unknown>): Promise<void> {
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
      tunnel.socket.close(1000, diagnostic('agent.link.closed_tunnel'));
    }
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
    if (!liveAgent(agent)) { socket.close(1013, diagnostic('agent.link.offline')); return; }
    if (!this.tunnelAvailable(sessionId, agent)) {
      socket.close(1013, diagnostic('agent.link.adb_tunnel_limit_reached'));
      return;
    }
    const tunnelId = randomUUID();
    this.tunnels.set(tunnelId, { socket, sessionId, hostId });
    agent.ws.send(JSON.stringify({ type: 'tunnel-open', tunnelId, sessionId }), error => {
      if (error) socket.terminate();
    });
    socket.on('message', (data, isBinary) => {
      if (!isBinary) { socket.close(1003, diagnostic('agent.link.binary_adb_frames_required')); return; }
      const current = this.agents.get(hostId);
      if (!liveAgent(current)) { socket.close(1013, diagnostic('agent.link.offline')); return; }
      if (current.ws.bufferedAmount > MAX_RELAY_BUFFER) {
        socket.close(1013, diagnostic('agent.link.relay_congested'));
        return;
      }
      const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      if (bytes.length > 1_000_000) { socket.close(1009, diagnostic('agent.link.adb_chunk_too_large')); return; }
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

  closeDeviceTunnels(sessionId: string): void {
    for (const [id, tunnel] of this.deviceTunnels) {
      if (tunnel.sessionId !== sessionId) continue;
      this.deviceTunnels.delete(id);
      tunnel.socket.destroy();
      const agent = this.agents.get(tunnel.hostId);
      if (agent?.ws.readyState === WebSocket.OPEN) agent.ws.send(JSON.stringify({ type: 'tunnel-close', tunnelId: id }));
    }
  }

  closeTunnels(sessionId: string): void {
    for (const [id, tunnel] of this.tunnels) {
      if (tunnel.sessionId !== sessionId) continue;
      this.tunnels.delete(id);
      tunnel.socket.close(4001, diagnostic('agent.link.session_ended'));
      const agent = this.agents.get(tunnel.hostId);
      if (agent?.ws.readyState === WebSocket.OPEN) agent.ws.send(JSON.stringify({ type: 'tunnel-close', tunnelId: id }));
    }
  }
}
