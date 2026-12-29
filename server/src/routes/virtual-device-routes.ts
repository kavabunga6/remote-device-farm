import type { Express, Request } from 'express';
import { ApiError, diskMode, isUuid, route } from '../http-common.js';
import { uiMessage } from '../messages.js';
import type { QueueDispatcher } from '../queue-dispatcher.js';
import type { ServerContext } from '../server-context.js';
import type { User } from '../auth.js';
import { assertPermission } from '../permissions.js';
import { sessionAddresses } from '../session-address.js';
import { storageFields } from '../android-disk-usage.js';
import { saveOnStop } from '../session-disk.js';
import { createDevice, deleteDevice, missingDevice, startDevice, stopDevice } from '../virtual-devices.js';

function deviceId(req: Request) {
  const id = String(req.params.id);
  if (!isUuid(id)) throw missingDevice();
  return id.toLowerCase();
}

function deviceCommand(req: Request, allowed: readonly string[]) {
  const hasBody = Boolean(req.get('transfer-encoding')) || Number(req.get('content-length')) > 0;
  if (hasBody && !req.is('application/json')) {
    throw new ApiError(415, 'invalid_disk_decision', uiMessage('vd.invalidDecision'));
  }
  const body = req.body ?? {};
  if (Object.keys(req.query).length || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !allowed.includes(key))) {
    throw new ApiError(400, 'invalid_disk_decision', uiMessage('vd.invalidDecision'));
  }
  return body as Record<string, unknown>;
}

function requestKey(req: Request) {
  const key = req.get('Idempotency-Key');
  if (key !== undefined && !/^[A-Za-z0-9._:-]{1,128}$/.test(key)) {
    throw new ApiError(400, 'invalid_idempotency_key', uiMessage('ui.23b8aa473fe1', {}, 'en'));
  }
  return key;
}

async function devices(context: ServerContext, user: User, id?: string) {
  const { rows } = await context.pool.query(
    `SELECT d.*,p.name AS profile_name,p.android_version,b.booted,
       (h.metrics->'androidDiskUsage'='true'::jsonb) AS can_measure,
       CASE WHEN b.failed_request=d.request_id THEN 'start_failed' ELSE q.error_code END AS error_code,q.state AS queue_state,s.id AS session_id,
       s.host_id AS active_host,s.disk_mode,CASE WHEN d.deleting THEN 'deleting'
        WHEN s.id IS NOT NULL THEN s.state WHEN q.state='waiting' THEN 'queued'
        WHEN q.state='assigned' AND q.resolved_at IS NULL THEN 'starting' ELSE 'off' END AS state
     FROM virtual_devices d JOIN profiles p ON p.id=d.profile_id
     LEFT JOIN hosts h ON h.id=d.host_id
     LEFT JOIN virtual_device_boots b ON b.device_id=d.id
     LEFT JOIN queue_entries q ON q.id=d.request_id
     LEFT JOIN sessions s ON s.id=d.request_id AND s.owner_user_id=d.owner_user_id
     WHERE d.owner_user_id=$1 AND s.disk_mode IS DISTINCT FROM 'new' AND ($2::uuid IS NULL OR d.id=$2) ORDER BY d.created_at,d.id`, [user.id, id ?? null]);
  if (id && !rows.length) throw missingDevice();
  const addresses = await sessionAddresses(context, user, rows.filter(row => row.state === 'running').map(row => row.session_id));
  return rows.map(row => ({
    id: row.id, name: row.name, profileId: row.profile_id, profileName: row.profile_name, androidVersion: row.android_version,
    hostId: row.active_host ?? row.host_id, persistent: Boolean(row.pinned_image) && row.disk_mode !== 'temporary',
    ...storageFields(context, user, row),
    ...(row.launch_options.proxyOnly === true && { proxyOnly: true }),
    ...(row.pinned_image && row.launch_options.quickBoot === true ? { quickBoot: true } : {}),
    ...(row.pinned_image && row.launch_options.snapshots === true ? { snapshots: true } : {}),
    diskMode: diskMode(row.disk_mode), model: row.launch_options.model ?? null, display: row.launch_options.display,
    state: row.state, sessionId: row.session_id, requestId: row.request_id, queueState: row.queue_state, errorCode: row.error_code,
    ...(row.session_id && ['starting', 'running'].includes(row.state) &&
      !context.hub.hasAgent(row.active_host, row.session_id, row.state === 'starting') ? { recovering: true } : {}),
    ...(addresses.has(row.session_id) ? { adbAddress: addresses.get(row.session_id) } : {}),
  }));
}

export function registerVirtualDeviceRoutes(app: Express, context: ServerContext, queue: QueueDispatcher | null) {
  const { requireAuth, current } = context;
  app.use('/api/virtual-devices', (_req, res, next) => { res.set('Cache-Control', 'private, no-store'); next(); });
  app.get('/api/virtual-devices', requireAuth, route(async (_req, res) => {
    const { user } = current(res);
    res.json({ ownerId: user.id, devices: await devices(context, user) });
  }));
  app.get('/api/virtual-devices/:id', requireAuth, route(async (req, res) => {
    res.json((await devices(context, current(res).user, deviceId(req)))[0]);
  }));
  app.post('/api/virtual-devices', requireAuth, route(async (req, res) => {
    const { user } = current(res);
    assertPermission(user, 'sessions.view');
    const result = await createDevice(context, user, req.body ?? {}, requestKey(req));
    res.status(result.created ? 201 : 200).json((await devices(context, user, result.id))[0]);
  }));
  app.post('/api/virtual-devices/:id/start', requireAuth, route(async (req, res) => {
    const { user } = current(res);
    assertPermission(user, 'sessions.view');
    const id = deviceId(req);
    const body = deviceCommand(req, ['saveOnStop', 'expectedRequestId', 'quickBoot', 'snapshot', 'proxy']);
    const requestId = await startDevice(context, user, id, requestKey(req),
      saveOnStop(body.saveOnStop), body.expectedRequestId, body);
    queue?.trigger();
    const [device] = await devices(context, user, id);
    if (device?.requestId !== requestId) throw new ApiError(409, 'device_busy', uiMessage('error.conflict'));
    res.status(202).json(device);
  }));
  app.post('/api/virtual-devices/:id/stop', requireAuth, route(async (req, res) => {
    const { user } = current(res);
    assertPermission(user, 'sessions.view');
    const id = deviceId(req);
    const { expectedRequestId } = deviceCommand(req, ['expectedRequestId']);
    await stopDevice(context, user, id, expectedRequestId);
    res.status(202).json((await devices(context, user, id))[0]);
  }));
  app.delete('/api/virtual-devices/:id', requireAuth, route(async (req, res) => {
    const { confirmId, expectedRequestId } = deviceCommand(req, ['confirmId', 'expectedRequestId']);
    await deleteDevice(context, current(res).user, deviceId(req), confirmId, expectedRequestId);
    res.json({ ok: true });
  }));
}
