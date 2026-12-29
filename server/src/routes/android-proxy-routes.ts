import { randomUUID } from 'node:crypto';
import type { Express, Request, Response } from 'express';
import { recordAuditEvent } from '../audit.js';
import { ApiError, isUuid, route } from '../http-common.js';
import { uiMessage } from '../messages.js';
import { getSecretBox } from '../secrets.js';
import { invalidProxy, parseAndroidProxy, parseProxyChoice, resolveProxy } from '../android-proxy.js';
import { revalidateRequestAuth, type ServerContext } from '../server-context.js';

function unconfirmed() {
  return new ApiError(503, 'android_proxy_unconfirmed', uiMessage('androidProxy.unconfirmed'));
}

function locked() { return new ApiError(409, 'android_proxy_locked', uiMessage('androidProxy.locked')); }

export function registerAndroidProxyRoutes(app: Express, context: ServerContext) {
  const { pool, config, hub, requireAuth, requireAdmin, current, ownedSession } = context;
  const changes = new Map<string, { done: Promise<void>; op: 'set' | 'clear' }>();
  app.get('/api/android-proxies', requireAuth, route(async (_req, res) => {
    const { rows } = await pool.query('SELECT id,name,protocol FROM android_proxy_presets ORDER BY lower(name),id');
    res.set('Cache-Control', 'private, no-store').json({ proxies: rows });
  }));
  app.post('/api/admin/android-proxies', requireAuth, requireAdmin, route(async (req, res) => {
    const { name, proxy } = req.body ?? {};
    if (typeof name !== 'string' || !name.trim() || name.length > 64 || /[\x00-\x1f\x7f]/.test(name) ||
        Object.keys(req.body).some(k => k !== 'name' && k !== 'proxy')) throw invalidProxy();
    const endpoint = parseAndroidProxy(proxy);
    const box = await getSecretBox(pool, config.secretsKey);
    const id = randomUUID();
    const result = await pool.query(
      'INSERT INTO android_proxy_presets(id,name,protocol,endpoint) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id,name,protocol',
      [id, name.trim(), endpoint.protocol, box.seal(JSON.stringify(endpoint))]);
    if (!result.rowCount) throw new ApiError(409, 'proxy_name_conflict', uiMessage('androidProxy.duplicate'));
    await recordAuditEvent(pool, { action: 'android_proxy.created', actor: current(res).user, targetType: 'android_proxy', targetId: id });
    res.status(201).json({ proxy: result.rows[0] });
  }));
  app.delete('/api/admin/android-proxies/:id', requireAuth, requireAdmin, route(async (req, res) => {
    const id = req.params.id!;
    if (!isUuid(id)) throw invalidProxy();
    const removed = await pool.query('DELETE FROM android_proxy_presets WHERE id=$1', [id]);
    if (removed.rowCount) await recordAuditEvent(pool, { action: 'android_proxy.deleted', actor: current(res).user, targetType: 'android_proxy', targetId: id });
    res.json({ ok: true });
  }));

  async function sessionProxy(req: Request, res: Response, op: 'status' | 'set' | 'clear') {
    const auth = current(res);
    const session = await ownedSession(req.params.id!, auth, true);
    if (session.ownerId !== auth.user.id) throw new ApiError(403, 'permission_denied', uiMessage('roles.permissionDenied'));
    if (session.launchOptions?.proxyOnly !== true || session.state !== 'running') throw locked();
    if (op === 'set' && (!req.body || Object.keys(req.body).length !== 1)) throw invalidProxy();
    const proxy = op === 'set' ? await resolveProxy(context, parseProxyChoice(req.body.proxy)) : undefined;
    await revalidateRequestAuth(context, req, res, ['sessions.control']);
    const result = await hub.command(session.hostId, session.id, 'android-proxy', { op, ...(proxy && { proxy }) }, 40_000)
      .catch(() => null);
    if (!result || typeof result.configured !== 'boolean' || (op === 'set' && !result.configured) ||
        (op === 'clear' && result.configured) || (result.configured && result.protocol !== 'http' && result.protocol !== 'socks5')) {
      await pool.query("UPDATE sessions SET proxy_status_known=false WHERE id=$1 AND state='running'", [session.id]);
      throw unconfirmed();
    }
    if (op !== 'status') {
      context.activity.touch(session.id);
      await pool.query("UPDATE sessions SET proxy_status_known=true,network_enabled=$2 WHERE id=$1 AND state='running'", [session.id, result.configured]);
      await recordAuditEvent(pool, { action: 'session.proxy_' + op, actor: auth.user, targetType: 'session', targetId: session.id });
    }
    res.set('Cache-Control', 'private, no-store').json({
      configured: result.configured, ...(result.configured && { protocol: result.protocol }),
    });
  }
  // A preset lookup must not arrive at the agent after a subsequent reset.
  // Reserve the mutation before any asynchronous work. Only a reset can
  // queue behind a pending set, never an unbounded chain of changes.
  async function mutate(req: Request, res: Response, op: 'set' | 'clear') {
    const key = current(res).user.id + ':' + req.params.id!.toLowerCase();
    const previous = changes.get(key);
    if (previous && (op !== 'clear' || previous.op !== 'set')) throw unconfirmed();
    const done = (previous?.done ?? Promise.resolve()).then(() => sessionProxy(req, res, op));
    const change = { op, done: done.catch(() => {}) };
    changes.set(key, change);
    try { await done; }
    finally { if (changes.get(key) === change) changes.delete(key); }
  }
  app.get('/api/sessions/:id/proxy', requireAuth, route((req, res) => sessionProxy(req, res, 'status')));
  app.put('/api/sessions/:id/proxy', requireAuth, route((req, res) => mutate(req, res, 'set')));
  app.delete('/api/sessions/:id/proxy', requireAuth, route((req, res) => mutate(req, res, 'clear')));
}
