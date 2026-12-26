import { normalizeProviderStatuses } from './generated/device-contract.js';
import { uiMessage } from './messages.js';
import { recordServiceLog } from './service-log.js';
import WebSocket from 'ws';
import type { Pool } from 'pg';
import { transaction } from './db.js';
import { recordAuditEvent } from './audit.js';
import { notifyAdmins } from './notifications.js';
import { cleanProviderCapabilities } from './agent-report.js';
import { physicalDevicesFromProviders } from './physical-devices.js';

export class AgentDevices {
  private readonly seenAlerts = new Set<string>();

  constructor(private readonly pool: Pool) {}

  async storeDevices(hostId: string, providers: unknown): Promise<void> {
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
  async onDeviceAlert(ws: WebSocket, hostId: string, message: Record<string, unknown>): Promise<void> {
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
}
