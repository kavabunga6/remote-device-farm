import type { Express } from 'express';
import { ApiError, isUuid, route } from '../http-common.js';
import type { ServerContext } from '../server-context.js';
import { assertStoredPermission } from '../permissions.js';
import { listResourcePage } from '../resource-catalog.js';
import { parseResourceSelector } from '../resource-selector.js';
import { enqueueResourceRequest } from '../resource-requests.js';
import { QUEUE_ENTRY_SELECT, queueEntryJson, readQueueEntry, positionEntry } from './queue-routes.js';
import { uiMessage } from '../messages.js';
import { queuePosition, type QueueDispatcher } from '../queue-dispatcher.js';
import { recordAuditEvent } from '../audit.js';

export function resourceRequestJson(entry: ReturnType<typeof queueEntryJson>) {
  return { id: entry.id, state: entry.state, selector: entry.selector, resourceKind: entry.resourceKind,
    sessionId: entry.sessionId, sessionState: entry.sessionState, label: entry.label,
    createdAt: entry.createdAt, expiresAt: entry.expiresAt, position: entry.position, error: entry.error };
}

export function registerResourceRoutes(app: Express, context: ServerContext, dispatcher: QueueDispatcher | null = null): void {
  const { pool, requireAuth, current } = context;
  const read = async (id: string, userId: string) => {
    if (!isUuid(id)) throw new ApiError(404, 'not_found', uiMessage('error.notFound'));
    return resourceRequestJson(await readQueueEntry(pool, id, userId));
  };
  app.get('/api/resources', requireAuth, route(async (req, res) => {
    const user = current(res).user;
    await assertStoredPermission(pool, user.id, 'sessions.view');
    if (req.query.cursor !== undefined && typeof req.query.cursor !== 'string')
      throw new ApiError(400, 'invalid_resource_cursor', uiMessage('error.invalid'));
    res.json(await listResourcePage(pool, user, { includeBusy: true, cursor: req.query.cursor as string | undefined }));
  }));
  app.post('/api/resource-requests', requireAuth, route(async (req, res) => {
    const body: unknown = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        Object.keys(body).some(key => !['selector', 'label', 'leaseTtlSeconds'].includes(key)))
      throw new ApiError(400, 'invalid_resource_request', uiMessage('error.invalid'));
    const input = body as Record<string, unknown>;
    const selector = parseResourceSelector(input.selector);
    const user = current(res).user;
    const result = await enqueueResourceRequest(context, user, input, req.get('Idempotency-Key'), selector);
    dispatcher?.trigger();
    res.status(result.created ? 201 : 200).json({ request: await read(result.id, user.id) });
  }));
  app.get('/api/resource-requests', requireAuth, route(async (_req, res) => {
    const user = current(res).user;
    const rows = await pool.query(`${QUEUE_ENTRY_SELECT} WHERE q.user_id=$1 ORDER BY q.created_at DESC,q.id DESC LIMIT 500`, [user.id]);
    const waiting = await pool.query("SELECT id,host_id,profile_id,resource_kind,resource_selector FROM queue_entries WHERE state='waiting' ORDER BY created_at,id");
    const positions = waiting.rows.map(positionEntry);
    res.json({ requests: rows.rows.map(row => resourceRequestJson(queueEntryJson(row, queuePosition(positions, String(row.id))))) });
  }));
  app.get('/api/resource-requests/:id', requireAuth, route(async (req, res) => {
    res.json({ request: await read(String(req.params.id), current(res).user.id) });
  }));
  app.delete('/api/resource-requests/:id', requireAuth, route(async (req, res) => {
    const id = String(req.params.id), user = current(res).user;
    if (!isUuid(id)) throw new ApiError(404, 'not_found', uiMessage('error.notFound'));
    const result = await pool.query("UPDATE queue_entries SET state='cancelled',resolved_at=now() WHERE id=$1 AND user_id=$2 AND state='waiting' RETURNING id", [id, user.id]);
    const request = await read(id, user.id);
    if (result.rowCount) await recordAuditEvent(pool, { action: 'queue.cancelled', actor: user, targetType: 'queue', targetId: id }).catch(() => {});
    res.status(request.state === 'assigned' || request.state === 'assigning' ? 409 : 200).json({ request });
  }));
}
