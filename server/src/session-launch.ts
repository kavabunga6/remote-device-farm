import { normalizeDeviceMetadata } from './generated/device-contract.js';
import { uiMessage } from './messages.js';
import { assertUserActive } from './user-removal.js';
import { sessionLog } from './service-log.js';
import { redactLog } from './application-log.js';
import { transaction } from './db.js';
import { ApiError } from './http-common.js';
import type { ServerContext } from './server-context.js';
import { STANDARD_START_TIMEOUT_MS, START_CANCEL_TIMEOUT_MS, startupFailureMessage } from './startup-progress.js';
import { notifySessionReady, notifyUser } from './notifications.js';

// Shared start lifecycle for emulator profiles and inventory leases.
export function launchSession(
  context: Pick<ServerContext, 'pool' | 'hub'>, id: string, hostId: string, params: Record<string, unknown>, timeoutMs = STANDARD_START_TIMEOUT_MS,
): Promise<void> {
  const { pool, hub } = context;
  const profile = params.profile as Record<string, unknown> | undefined;
  const safeProfile = profile ? Object.fromEntries(['id', 'name', 'image', 'deviceType', 'resolution', 'cpu', 'memoryMb',
    'guestMemoryMb', 'guestCores', 'diskGb', 'sdCardMb', 'gpuMode', 'gpuBackend', 'emulatorParams'].map(key => [key, profile[key]])) : { kind: params.kind };
  const secrets = profile ? [...Object.values(profile.containerEnv as Record<string, string> || {}),
    String((profile.registryAuth as Record<string, unknown> | undefined)?.password || '')] : [];
  const requestedLog = sessionLog(pool, hostId, id, 'session.start_requested', uiMessage('ui.8be4fa5ae2d0') + timeoutMs / 1000 + uiMessage('ui.882b30a2cad2') + redactLog(JSON.stringify(safeProfile), secrets));
  const start = (async () => {
    const owner = (await pool.query('SELECT owner_user_id FROM sessions WHERE id=$1', [id])).rows[0];
    if (!owner) throw new ApiError(409, 'session_inactive', uiMessage('ui.9fa6e8e66b25', {}, 'en'));
    let command!: Promise<Record<string, unknown>>;
    await transaction(pool, async client => {
      // Send start under the removal/stop locks, but never hold them during RPC.
      await assertUserActive(client, String(owner.owner_user_id));
      const active = await client.query("SELECT id FROM sessions WHERE id=$1 AND state='starting' FOR SHARE", [id]);
      if (!active.rowCount) throw new ApiError(409, 'session_inactive', uiMessage('ui.9fa6e8e66b25', {}, 'en'));
      command = hub.command(hostId, id, 'start', params, timeoutMs);
      void command.catch(() => {});
    });
    return command;
  })();
  return start.then(async data => {
    await requestedLog;
    if (['browser', 'ios-simulator'].includes(String(params.kind)) &&
        (data.ready !== true || !Array.isArray(data.capabilities) || !data.capabilities.includes('webdriver')))
      throw new ApiError(503, 'provider_unavailable', uiMessage('api.provider_unavailable'));
    const details = normalizeDeviceMetadata(data);
    const updated = await pool.query(
      `UPDATE sessions SET state='running',container_id=$2,started_at=now(),last_activity_at=now(),startup_progress=$3,
       capabilities=COALESCE($4::text[],capabilities),device_metadata=COALESCE($5::jsonb,device_metadata)
       WHERE id=$1 AND state='starting' RETURNING id`, [id, data.containerId || null, { stage: 'ready', percent: 100, updatedAt: new Date().toISOString() }, details.capabilities ?? null, details.capabilities ? details : null],
    );
    if (updated.rowCount) {
      await notifySessionReady(pool, id);
      await sessionLog(pool, hostId, id, 'session.running', data.containerId ? uiMessage('ui.915a714de612') + String(data.containerId) : uiMessage('ui.60cd41a2b1b0'));
      hub.refreshStream(id, hostId);
    }
    if (!updated.rowCount && hub.hasAgent(hostId)) {
      // A recovered ready start wins over a late response from the original RPC.
      const recovered = await pool.query(
        "SELECT id FROM sessions WHERE id=$1 AND host_id=$2 AND state='running' AND container_id IS NOT DISTINCT FROM $3",
        [id, hostId, data.containerId || null],
      );
      if (!recovered.rowCount) await hub.command(hostId, id, 'kill', {}, START_CANCEL_TIMEOUT_MS).catch(() => {});
    }
  }).catch(async error => {
    await requestedLog;
    await sessionLog(pool, hostId, id, 'session.start_failed', redactLog(error instanceof Error ? error.message : String(error), secrets), 'error');
    const previous = await pool.query('SELECT startup_progress FROM sessions WHERE id=$1', [id]).catch(() => ({ rows: [] }));
    const reason = startupFailureMessage(previous.rows[0]?.startup_progress, error);
    const updated = await pool.query(
      `UPDATE sessions SET state='stopping',error=$2 WHERE id=$1 AND state='starting' RETURNING owner_user_id`, [id, reason],
    ).catch(() => ({ rowCount: 0, rows: [] }));
    if (!updated.rowCount) return;
    await notifyUser(pool, String(updated.rows[0].owner_user_id), { kind: 'session.failed', title: uiMessage('ui.f70ff6228697'), body: reason, sessionId: id });
    try {
      await sessionLog(pool, hostId, id, 'session.failed_cleanup', uiMessage('ui.eebd211eebb0'));
      await hub.command(hostId, id, 'kill', {}, START_CANCEL_TIMEOUT_MS);
      await hub.releaseSession(id);
    } catch (cleanupError) {
      await sessionLog(pool, hostId, id, 'session.cleanup_deferred', String(cleanupError instanceof Error ? cleanupError.message : cleanupError), 'error');
    }
  });
}
