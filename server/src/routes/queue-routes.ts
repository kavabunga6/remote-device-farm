import { diagnostic } from '../diagnostics.js';
import { uiMessage } from '../messages.js';
import { randomBytes, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import type { Express } from 'express';
import { recordAuditEvent } from '../audit.js';
import { transaction } from '../db.js';
import { ApiError, isUuid, route } from '../http-common.js';
import { configureNotifications, currentWebhookPolicy, markNotificationsRead, NOTIFICATION_KINDS, unreadNotifications, type NotificationKind } from '../notifications.js';
import { MAX_QUEUE_ENTRIES_PER_USER, queuePosition, startQueueDispatcher, type QueueDispatcher } from '../queue-dispatcher.js';
import type { ServerContext } from '../server-context.js';
import { enqueueResourceRequest } from '../resource-requests.js';
export { enqueueResourceRequest } from '../resource-requests.js';
import { deliverWebhook, parseWebhookUrl, WebhookUrlError } from '../webhooks.js';

const MAX_WEBHOOKS_PER_USER = 5;
const testedAt = new Map<string, number>();

function parseEvents(value: unknown): NotificationKind[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > NOTIFICATION_KINDS.length ||
      !value.every(item => typeof item === 'string' && (NOTIFICATION_KINDS as readonly string[]).includes(item))) {
    throw new ApiError(400, 'invalid_events', uiMessage('ui.cee821559c45', {}, 'en'));
  }
  return [...new Set(value as NotificationKind[])];
}

function webhookUrl(value: unknown): string {
  try { return parseWebhookUrl(value, currentWebhookPolicy()).toString(); }
  catch (error) {
    if (error instanceof WebhookUrlError) throw new ApiError(400, 'invalid_webhook_url', error.message);
    throw error;
  }
}

function hookJson(row: Record<string, unknown>) {
  return {
    id: String(row.id), url: String(row.url), events: row.events as string[], enabled: row.enabled === true,
    lastStatus: row.last_status ? String(row.last_status) : null,
    lastAttemptAt: row.last_attempt_at ? new Date(String(row.last_attempt_at)).toISOString() : null,
    createdAt: new Date(String(row.created_at)).toISOString(),
  };
}

// A claimed queue entry has a stable future session id, even before its session row commits.
export function queueEntryJson(row: Record<string, unknown>, position = 0) {
  const state = row.state === 'assigned' && !row.resolved_at && !row.session_state ? 'assigning' : row.state;
  return {
    id: String(row.id), state,
    resourceKind: row.resource_kind ?? 'emulator',
    selector: row.resource_selector && Object.keys(row.resource_selector as object).length ? row.resource_selector : {
      kind: 'emulator', platform: 'android', profileId: String(row.profile_id), ...(row.host_id ? { hostId: String(row.host_id) } : {}),
    },
    profileId: String(row.profile_id), profileName: row.profile_name == null ? null : String(row.profile_name),
    hostId: row.host_id == null ? null : String(row.host_id), hostName: row.host_name == null ? null : String(row.host_name),
    label: row.label == null ? null : String(row.label),
    launchOptions: row.launch_options ?? {},
    diskGb: row.disk_gb == null ? null : Number(row.disk_gb),
    sdcardGb: row.sdcard_gb == null ? null : Number(row.sdcard_gb),
    gpuMode: row.gpu_mode === 'nvidia' ? 'nvidia' : row.gpu_mode === 'software' ? 'software' : null,
    adbKeyId: row.adb_key_id == null ? null : String(row.adb_key_id),
    leaseTtlSeconds: row.lease_ttl_seconds == null ? null : Number(row.lease_ttl_seconds),
    sessionId: row.session_id == null ? null : String(row.session_id),
    sessionState: row.session_state ?? (row.state === 'assigned' && row.resolved_at ? 'released' : null),
    createdAt: new Date(String(row.created_at)).toISOString(), expiresAt: new Date(String(row.expires_at)).toISOString(),
    resolvedAt: row.resolved_at == null ? null : new Date(String(row.resolved_at)).toISOString(),
    position: state === 'waiting' ? position : 0,
    error: row.error_code == null ? null : { code: String(row.error_code) },
  };
}

export const QUEUE_ENTRY_SELECT = `SELECT q.*,p.name AS profile_name,COALESCE(h.display_name,h.name) AS host_name,s.state AS session_state
  FROM queue_entries q JOIN profiles p ON p.id=q.profile_id LEFT JOIN hosts h ON h.id=q.host_id
  LEFT JOIN sessions s ON s.id=q.session_id`;

export const positionEntry = (row: Record<string, unknown>) => ({ id: String(row.id),
  hostId: row.host_id ? String(row.host_id) : null, resourceKind: String(row.resource_kind ?? 'emulator'),
  resourceSelector: row.resource_selector as import('../resource-selector.js').ResourceSelector,
  selector: row.resource_kind === 'emulator' || !row.resource_kind ? { kind: 'emulator' as const, profileId: String(row.profile_id) } : undefined });

export async function readQueueEntry(pool: Pool, id: string, userId: string) {
  const found = await pool.query(`${QUEUE_ENTRY_SELECT} WHERE q.id=$1 AND q.user_id=$2`, [id, userId]);
  if (!found.rows[0]) throw new ApiError(404, 'not_found', uiMessage('ui.b378679dce8d', {}, 'en'));
  const waiting = found.rows[0].state === 'waiting'
    ? await pool.query("SELECT id,host_id,profile_id,resource_kind,resource_selector FROM queue_entries WHERE state='waiting' ORDER BY created_at,id") : { rows: [] };
  return queueEntryJson(found.rows[0], queuePosition(waiting.rows.map(positionEntry), id));
}

// Waiting list, notifications and webhooks. The dispatcher starts here unless disabled (tests).
export function registerQueueRoutes(app: Express, context: ServerContext, options: { startDispatcher?: boolean } = {}): QueueDispatcher | null {
  const { pool, requireAuth, current, config } = context;
  configureNotifications(config);
  const dispatcher = options.startDispatcher === false ? null : startQueueDispatcher({
    pool, hub: context.hub, config, policy: context.policy,
  });

  const readEntry = (id: string, userId: string) => readQueueEntry(pool, id, userId);

  app.get('/api/queue', requireAuth, route(async (_req, res) => {
    const user = current(res).user;
    const all = await pool.query(`${QUEUE_ENTRY_SELECT} WHERE q.state='waiting' ORDER BY q.created_at,q.id`);
    const waiting = all.rows.map(positionEntry);
    res.json({ entries: all.rows.filter(row => String(row.user_id) === user.id)
      .map(row => queueEntryJson(row, queuePosition(waiting, String(row.id)))), maxEntries: MAX_QUEUE_ENTRIES_PER_USER });
  }));

  app.get('/api/queue/:id', requireAuth, route(async (req, res) => {
    const id = String(req.params.id);
    if (!isUuid(id)) throw new ApiError(404, 'not_found', uiMessage('ui.b378679dce8d', {}, 'en'));
    res.json(await readEntry(id, current(res).user.id));
  }));

  app.post('/api/queue', requireAuth, route(async (req, res) => {
    const user = current(res).user;
    const queued = await enqueueResourceRequest(context, user, req.body ?? {}, req.get('Idempotency-Key'));
    dispatcher?.trigger();
    res.status(queued.created ? 201 : 200).json(await readEntry(queued.id, user.id));
  }));

  app.delete('/api/queue/:id', requireAuth, route(async (req, res) => {
    const user = current(res).user;
    const id = String(req.params.id);
    if (!isUuid(id)) throw new ApiError(404, 'not_found', uiMessage('ui.b378679dce8d', {}, 'en'));
    // This update races atomically with the dispatcher's conditional claim. If assignment won,
    // return the stable request and session id so clients can release the device instead.
    const result = await pool.query(
      "UPDATE queue_entries SET state='cancelled',resolved_at=now() WHERE id=$1 AND user_id=$2 AND state='waiting' RETURNING id", [id, user.id],
    );
    const entry = await readEntry(id, user.id);
    if (result.rowCount) await recordAuditEvent(pool, { action: 'queue.cancelled', actor: user, targetType: 'queue', targetId: id }).catch(() => {});
    if (entry.state === 'assigning' || entry.state === 'assigned') {
      res.status(409).json({ error: { code: 'queue_already_assigned', message: diagnostic('queue-routes.4bb4628a68') }, entry });
      return;
    }
    res.json(entry);
  }));

  app.get('/api/me/notifications', requireAuth, route(async (_req, res) => {
    res.json({ notifications: await unreadNotifications(pool, current(res).user.id) });
  }));

  app.post('/api/me/notifications/read', requireAuth, route(async (req, res) => {
    const ids = (req.body ?? {}).ids as unknown;
    if (ids !== undefined && (!Array.isArray(ids) || ids.length > 100 || !ids.every(item => typeof item === 'string' && isUuid(item)))) {
      throw new ApiError(400, 'invalid_ids', uiMessage('ui.a86dbe3b05e7', {}, 'en'));
    }
    res.json({ marked: await markNotificationsRead(pool, current(res).user.id, ids as string[] | undefined) });
  }));

  app.get('/api/me/webhooks', requireAuth, route(async (_req, res) => {
    const { rows } = await pool.query('SELECT id,url,events,enabled,last_status,last_attempt_at,created_at FROM webhooks WHERE user_id=$1 ORDER BY created_at', [current(res).user.id]);
    res.json({ webhooks: rows.map(hookJson), events: NOTIFICATION_KINDS });
  }));

  app.post('/api/me/webhooks', requireAuth, route(async (req, res) => {
    const user = current(res).user;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const url = webhookUrl(body.url);
    const events = parseEvents(body.events);
    if (body.secret !== undefined && body.secret !== null && body.secret !== '' &&
        (typeof body.secret !== 'string' || body.secret.length < 8 || body.secret.length > 200)) {
      throw new ApiError(400, 'invalid_secret', uiMessage('ui.25ed55816a7d', {}, 'en'));
    }
    // A secret is always set, so every payload is signed. It is shown only in this response.
    const secret = typeof body.secret === 'string' && body.secret ? body.secret : randomBytes(24).toString('hex');
    const id = randomUUID();
    const created = await transaction(pool, async client => {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['webhooks:' + user.id]);
      const count = await client.query('SELECT count(*)::integer AS total FROM webhooks WHERE user_id=$1', [user.id]);
      if (Number(count.rows[0]?.total || 0) >= MAX_WEBHOOKS_PER_USER) {
        throw new ApiError(409, 'webhook_limit', uiMessage('ui.821db2f18c13', { p0: MAX_WEBHOOKS_PER_USER }, 'en'));
      }
      return client.query(
        'INSERT INTO webhooks(id,user_id,url,secret,events) VALUES($1,$2,$3,$4,$5) RETURNING id,url,events,enabled,last_status,last_attempt_at,created_at',
        [id, user.id, url, secret, events],
      );
    });
    await recordAuditEvent(pool, { action: 'webhook.created', actor: user, targetType: 'webhook', targetId: id }).catch(() => {});
    res.status(201).json({ ...hookJson(created.rows[0]!), secret });
  }));

  app.patch('/api/me/webhooks/:id', requireAuth, route(async (req, res) => {
    const user = current(res).user;
    const id = String(req.params.id);
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (!isUuid(id)) throw new ApiError(404, 'not_found', uiMessage('ui.b15fd2789336', {}, 'en'));
    if (body.enabled !== undefined && typeof body.enabled !== 'boolean') throw new ApiError(400, 'invalid_webhook', uiMessage('ui.1fa0375b158e', {}, 'en'));
    const events = body.events === undefined ? null : parseEvents(body.events);
    const result = await pool.query(
      `UPDATE webhooks SET enabled=COALESCE($3,enabled),events=COALESCE($4,events) WHERE id=$1 AND user_id=$2
       RETURNING id,url,events,enabled,last_status,last_attempt_at,created_at`,
      [id, user.id, body.enabled ?? null, events],
    );
    if (!result.rowCount) throw new ApiError(404, 'not_found', uiMessage('ui.b15fd2789336', {}, 'en'));
    res.json(hookJson(result.rows[0]!));
  }));

  app.delete('/api/me/webhooks/:id', requireAuth, route(async (req, res) => {
    const user = current(res).user;
    const id = String(req.params.id);
    if (!isUuid(id)) throw new ApiError(404, 'not_found', uiMessage('ui.b15fd2789336', {}, 'en'));
    const result = await pool.query('DELETE FROM webhooks WHERE id=$1 AND user_id=$2 RETURNING id', [id, user.id]);
    if (!result.rowCount) throw new ApiError(404, 'not_found', uiMessage('ui.b15fd2789336', {}, 'en'));
    await recordAuditEvent(pool, { action: 'webhook.deleted', actor: user, targetType: 'webhook', targetId: id }).catch(() => {});
    res.status(204).end();
  }));

  app.post('/api/me/webhooks/:id/test', requireAuth, route(async (req, res) => {
    const user = current(res).user;
    const id = String(req.params.id);
    if (!isUuid(id)) throw new ApiError(404, 'not_found', uiMessage('ui.b15fd2789336', {}, 'en'));
    const last = testedAt.get(user.id) ?? 0;
    if (Date.now() - last < 3_000) throw new ApiError(429, 'too_many_attempts', uiMessage('ui.d11666d7593b', {}, 'en'));
    testedAt.set(user.id, Date.now());
    if (testedAt.size > 1000) for (const [key, at] of testedAt) if (Date.now() - at > 60_000) testedAt.delete(key);
    const { rows } = await pool.query('SELECT id,url,secret FROM webhooks WHERE id=$1 AND user_id=$2', [id, user.id]);
    if (!rows[0]) throw new ApiError(404, 'not_found', uiMessage('ui.b15fd2789336', {}, 'en'));
    const result = await deliverWebhook(
      { id, url: String(rows[0].url), secret: String(rows[0].secret) },
      { id: randomUUID(), event: 'webhook.test', createdAt: new Date().toISOString(), text: uiMessage('ui.ed860bb4d295'), data: {} },
      { policy: currentWebhookPolicy(), retries: 0 },
    );
    await pool.query('UPDATE webhooks SET last_status=$2,last_attempt_at=now() WHERE id=$1',
      [id, result.ok ? 'ok' : result.status ? `http_${result.status}` : 'error']).catch(() => {});
    res.json({ ok: result.ok, status: result.status, error: result.error ?? null });
  }));

  return dispatcher;
}
