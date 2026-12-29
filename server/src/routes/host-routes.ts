import { hasPermission } from '../permissions.js';
import { uiMessage } from '../messages.js';
import type { Express } from 'express';
import { transaction } from '../db.js';
import { allocatedCpuSql, desiredNodePolicy, emulatorCpuBudget, nodeSlotLimit, parseNodeSettings } from '../node-policy.js';
import { revalidateRequestAuth, type ServerContext } from '../server-context.js';
import { activeImageBuilds, imageJobHosts } from '../image-job-hosts.js';
import { hostDependencies } from '../host-dependencies.js';
import { recordAuditEvent } from '../audit.js';
import { ApiError, boundedString, hostJson, route } from '../http-common.js';

function hostWithCapacity(row: Record<string, unknown>) {
  return { ...hostJson(row), cpuBudget: emulatorCpuBudget(row), allocatedCpu: Number(row.allocated_cpu) };
}

function pickUserMetrics(metrics: Record<string, unknown>) {
  return {
    architecture: metrics.architecture,
    ...(Array.isArray(metrics.gpuCapabilities) ? { gpuCapabilities: metrics.gpuCapabilities.filter(value => value === 'cuda' || value === 'gpu') } : {}),
    nvidiaGpuAvailable: metrics.nvidiaGpuAvailable === true,
    driGpuAvailable: metrics.driGpuAvailable === true,
    ...(metrics.androidSnapshots === true ? { androidSnapshots: true } : {}),
    ...(metrics.androidProxyOnly === true && metrics.androidProxyGuard === true ? { androidProxyOnly: true } : {}),
    androidCustomDisplay: metrics.androidCustomDisplay === true,
    androidHardwareModels: metrics.androidHardwareModels === true,
  };
}

export function registerHostRoutes(app: Express, context: ServerContext): void {
  const { pool, hub, requireAuth, requireAdmin, current } = context;

  app.get('/api/hosts', requireAuth, route(async (_req, res) => {
    const { rows } = await pool.query(
      `SELECT h.*,COUNT(hs.session_id)::integer AS used_slots,
              (${allocatedCpuSql} AND s.host_id=h.id) AS allocated_cpu
       FROM hosts h
       LEFT JOIN host_slots hs ON hs.host_id=h.id
       WHERE h.removed_at IS NULL GROUP BY h.id ORDER BY COALESCE(h.display_name,h.name)`,
    );
    // The agent's inventory can be up to one heartbeat old; a device with an active session is busy right now.
    const busy = await pool.query(
      "SELECT host_id,device_id FROM sessions WHERE device_id IS NOT NULL AND state IN ('starting','running','stopping')");
    const taken = new Set(busy.rows.map(row => `${row.host_id}\u0000${row.device_id}`));
    const isAdmin = hasPermission(current(res).user, 'nodes.view');
    // Users only see nodes that can take a session right now; offline and paused ones are an administrator's concern.
    const now = Date.now();
    const liveRows = rows.map(row => ({ ...row, status: row.status === 'online' && hub.hasAgent(String(row.id)) &&
      row.last_seen_at && now - new Date(String(row.last_seen_at)).getTime() <= 45_000 ? 'online' : 'offline' }));
    const visible = isAdmin ? liveRows : liveRows.filter(row => row.status === 'online' && row.disabled !== true);
    res.json({ hosts: visible.map(row => {
      const full = hostWithCapacity(row);
      // Users only need what decides whether a profile fits; addresses, hardware and telemetry are for administrators.
      const host = isAdmin ? full : { ...full, metrics: pickUserMetrics(full.metrics as Record<string, unknown>),
        agentName: full.name, reportedSlots: full.slots, slotCap: null, manualSlots: full.slots };
      return { ...host, devices: host.devices.map(item => {
        const device = item as Record<string, unknown>;
        const state = taken.has(`${host.id}\u0000${device.id}`) && device.state === 'free' ? 'busy' : device.state;
        return isAdmin ? { ...device, state } : { ...device, state, reason: null };
      }) };
    }) });
  }));
  app.get('/api/admin/hosts/:id/slots', requireAuth, requireAdmin, route(async (req, res) => {
    const hostId = req.params.id!;
    const host = await pool.query('SELECT id FROM hosts WHERE id=$1 AND removed_at IS NULL', [hostId]);
    if (!host.rowCount) throw new ApiError(404, 'not_found', uiMessage('ui.aa0a65c4fcfd', {}, 'en'));
    const { rows } = await pool.query(
      `SELECT hs.slot_index AS "slotIndex",s.id AS "sessionId",s.state,s.started_at AS "startedAt",
              u.id AS "ownerId",u.display_name AS "ownerName",p.name AS "profileName"
       FROM host_slots hs JOIN sessions s ON s.id=hs.session_id
       JOIN users u ON u.id=s.owner_user_id JOIN profiles p ON p.id=s.profile_id
       WHERE hs.host_id=$1 AND s.state IN ('starting','running','stopping')
       ORDER BY hs.slot_index`, [hostId]);
    res.json({ occupants: rows });
  }));
  app.patch('/api/admin/hosts/:id/settings', requireAuth, requireAdmin, route(async (req, res) => {
    const hostId = req.params.id!;
    await transaction(pool, async client => {
      const existing = await client.query('SELECT * FROM hosts WHERE id=$1 AND removed_at IS NULL FOR UPDATE', [hostId]);
      if (!existing.rows[0]) throw new ApiError(404, 'not_found', uiMessage('ui.aa0a65c4fcfd', {}, 'en'));
      const settings = parseNodeSettings(req.body || {}, existing.rows[0]);
      const currentHost = existing.rows[0];
      const legacy = Number(currentHost.agent_policy_version) < 1;
      if (legacy ? settings.slotMode === 'dynamic' || settings.manualSlots > Number(currentHost.slots)
        : settings.slotMode === 'manual' && settings.manualSlots > nodeSlotLimit(currentHost, false) &&
          settings.manualSlots !== Number(currentHost.manual_slots)) {
        throw new ApiError(409, 'agent_upgrade_required', uiMessage('ui.d0ce9b3e8723', {}, 'en'));
      }
      const result = await client.query(
        `UPDATE hosts SET display_name=$2,slot_mode=$3,manual_slots=$4,slot_cpu=$5,
          slot_memory_mb=$6,disabled=$7,policy_revision=policy_revision+1,
          applied_policy_revision=-1 WHERE id=$1 RETURNING *`,
        [hostId, settings.displayName, settings.slotMode, settings.manualSlots,
         settings.slotCpu, settings.slotMemoryMb, settings.disabled]);
      const desired = desiredNodePolicy(result.rows[0]);
      await client.query('UPDATE hosts SET slots=LEAST(slots,$2) WHERE id=$1', [hostId, desired.slots]);
    });
    let policyError: string | null = null;
    if (hub.supportsNodePolicy(hostId)) {
      try { await hub.applyHostPolicy(hostId); }
      catch (error) { policyError = uiMessage('ui.735f9fe926a8'); }
    }
    const { rows } = await pool.query(
      `SELECT h.*,(SELECT COUNT(*)::integer FROM host_slots hs WHERE hs.host_id=h.id AND hs.session_id IS NOT NULL) AS used_slots,
              (${allocatedCpuSql} AND s.host_id=h.id) AS allocated_cpu
       FROM hosts h WHERE h.id=$1`, [hostId]);
    res.json({ host: hostWithCapacity(rows[0]), policyError });
  }));
  // Retry the wipe on a quarantined device. It returns to rotation only if the agent verifies it clean.
  app.post('/api/admin/hosts/:id/devices/sanitize', requireAuth, requireAdmin, route(async (req, res) => {
    const hostId = req.params.id!;
    const kind = boundedString(req.body?.kind, 32);
    const deviceId = boundedString(req.body?.deviceId, 100);
    if (!/^[a-z-]+$/.test(kind) || !deviceId) throw new ApiError(400, 'invalid_request', uiMessage('ui.e016f0268216', {}, 'en'));
    const host = await pool.query('SELECT id FROM hosts WHERE id=$1 AND removed_at IS NULL', [hostId]);
    if (!host.rowCount) throw new ApiError(404, 'not_found', uiMessage('ui.aa0a65c4fcfd', {}, 'en'));
    if (!hub.hasAgent(hostId)) throw new ApiError(409, 'agent_offline', uiMessage('ui.5d8d8846b76f', {}, 'en'));
    const result = await hub.command(hostId, hostId, 'device-sanitize', { kind, deviceId }, 40 * 60_000);
    await recordAuditEvent(pool, { action: 'admin.device_sanitized', actor: current(res).user, targetType: 'device',
      targetId: deviceId.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 100), outcome: result.clean === true ? 'success' : 'failed' }).catch(() => {});
    res.json({ clean: result.clean === true });
  }));
  app.delete('/api/admin/hosts/:id', requireAuth, requireAdmin, route(async (req, res) => {
    const hostId = req.params.id!;
    const unassign = req.query.unassignBuilder === 'true';
    // Never hold a transaction open while waiting for an agent. This includes
    // previous builders, which may still be publishing after reassignment.
    if (hub.hasAgent(hostId) && (await imageJobHosts(pool)).some(row => row.id === hostId) &&
        (await activeImageBuilds(hub, hostId)).length) {
      throw new ApiError(409, 'node_in_use', uiMessage('images.error.build_busy'));
    }
    await revalidateRequestAuth(context, req, res, unassign ? ['nodes.manage', 'images.settings'] : ['nodes.manage']);
    await transaction(pool, async client => {
      await client.query('SELECT pg_advisory_xact_lock(649736217)');
      const host = await client.query('SELECT image_builder FROM hosts WHERE id=$1 AND removed_at IS NULL FOR UPDATE', [hostId]);
      if (!host.rowCount) throw new ApiError(404, 'not_found', uiMessage('ui.aa0a65c4fcfd', {}, 'en'));
      const { busy, saved, waiting } = await hostDependencies(client, hostId);
      if (busy) throw new ApiError(409, 'node_in_use', uiMessage('ui.634ba71e7234', {}, 'en'));
      if (saved) throw new ApiError(409, 'node_in_use', uiMessage('node.remove.saved'));
      if (waiting) throw new ApiError(409, 'node_in_use', uiMessage('node.remove.waiting'));
      if (host.rows[0].image_builder && !unassign) throw new ApiError(409, 'node_in_use', uiMessage('node.remove.builder'));
      await client.query(
        `UPDATE hosts SET removed_at=now(),image_builder=false,disabled=true,status='offline',slots=0,
         policy_revision=policy_revision+1,applied_policy_revision=-1 WHERE id=$1`, [hostId]);
      await client.query('DELETE FROM agent_credentials WHERE host_id=$1', [hostId]);
    });
    hub.disconnectHost(hostId);
    res.json({ ok: true });
  }));
}
