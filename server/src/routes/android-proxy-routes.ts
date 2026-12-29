import { randomUUID } from 'node:crypto';
import type { Express, Request, Response } from 'express';
import { recordAuditEvent } from '../audit.js';
import { ApiError, isUuid, route } from '../http-common.js';
import { uiMessage } from '../messages.js';
import { getSecretBox } from '../secrets.js';
import { invalidProxy, parseProxyChoice, selectedProxy } from '../android-proxy.js';
import { transaction } from '../db.js';
import { proxySelection, rememberProxy } from '../session-network.js';
import { adminProxy, duplicateProxy, editPreset, parsePreset, parsePresetEdit, removePreset } from '../android-proxy-presets.js';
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
  app.get('/api/admin/android-proxies', requireAuth, requireAdmin, route(async (req, res) => {
    const { rows } = await pool.query('SELECT id,name,protocol,endpoint FROM android_proxy_presets ORDER BY lower(name),id');
    const box = await getSecretBox(pool, config.secretsKey);
    await revalidateRequestAuth(context, req, res, ['server.settings']);
    res.set('Cache-Control', 'private, no-store').json({ proxies: rows.map(row => adminProxy(row, box)) });
  }));
  app.post('/api/admin/android-proxies', requireAuth, requireAdmin, route(async (req, res) => {
    const { name, endpoint } = parsePreset(req.body);
    const box = await getSecretBox(pool, config.secretsKey);
    const id = randomUUID();
    const result = await pool.query(
      'INSERT INTO android_proxy_presets(id,name,protocol,endpoint) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id,name,protocol',
      [id, name, endpoint.protocol, box.seal(JSON.stringify(endpoint))]);
    if (!result.rowCount) throw duplicateProxy();
    await recordAuditEvent(pool, { action: 'android_proxy.created', actor: current(res).user, targetType: 'android_proxy', targetId: id });
    res.status(201).json({ proxy: result.rows[0] });
  }));
  app.put('/api/admin/android-proxies/:id', requireAuth, requireAdmin, route(async (req, res) => {
    const id = req.params.id!;
    if (!isUuid(id)) throw invalidProxy();
    const update = parsePresetEdit(req.body);
    const box = await getSecretBox(pool, config.secretsKey);
    const auth = await revalidateRequestAuth(context, req, res, ['server.settings']);
    const proxy = await editPreset(pool, box, id, update);
    await recordAuditEvent(pool, { action: 'android_proxy.updated', actor: auth.user, targetType: 'android_proxy', targetId: id });
    res.set('Cache-Control', 'private, no-store').json({ proxy });
  }));
  app.delete('/api/admin/android-proxies/:id', requireAuth, requireAdmin, route(async (req, res) => {
    const id = req.params.id!;
    if (!isUuid(id)) throw invalidProxy();
    const removed = await removePreset(pool, id, req.get('if-match'));
    if (removed.rowCount) await recordAuditEvent(pool, { action: 'android_proxy.deleted', actor: current(res).user, targetType: 'android_proxy', targetId: id });
    res.json({ ok: true });
  }));

  // A mutation can finish entirely while a status reply is in flight.
  // Invalidate all such reads as soon as the mutation is reserved.
  const reads = new Map<string, { count: number }>();
  const changeKey = (req: Request, res: Response) => current(res).user.id + ':' + req.params.id!.toLowerCase();

  async function read(req: Request, res: Response) {
    const key = changeKey(req, res);
    if (changes.has(key)) throw unconfirmed();
    const group = reads.get(key) ?? { count: 0 };
    reads.set(key, group);
    group.count++;
    try {
      await sessionProxy(req, res, 'status', () => {
        if (reads.get(key) !== group) throw unconfirmed();
      });
    } finally {
      if (--group.count === 0 && reads.get(key) === group) reads.delete(key);
    }
  }

  async function sessionProxy(req: Request, res: Response, op: 'status' | 'set' | 'clear', checkRead?: () => void) {
    const auth = current(res);
    const session = await ownedSession(req.params.id!, auth, true);
    if (session.ownerId !== auth.user.id) throw new ApiError(403, 'permission_denied', uiMessage('roles.permissionDenied'));
    if (session.launchOptions?.proxyOnly !== true || session.state !== 'running') throw locked();
    if (op === 'set' && (!req.body || Object.keys(req.body).length !== 1)) throw invalidProxy();
    const details = req.query.details === '1';
    const box = op === 'set' ? await getSecretBox(pool, config.secretsKey) : undefined;
    const selected = box ? await selectedProxy(pool, box, parseProxyChoice(req.body.proxy)) : undefined;
    const proxy = selected?.proxy;
    await revalidateRequestAuth(context, req, res, ['sessions.control']);
    checkRead?.();
    // A lost reply can mean the route was already replaced. Invalidate the
    // old description first, even if the new proxy uses the same protocol.
    if (op !== 'status') await pool.query('UPDATE session_network SET proxy_view=NULL WHERE session_id=$1', [session.id]);
    const result = await hub.command(session.hostId, session.id, 'android-proxy', { op, ...(proxy && { proxy }) }, 40_000)
      .catch(() => null);
    checkRead?.();
    if (!result || typeof result.configured !== 'boolean' || (proxy && (!result.configured || proxy.protocol !== result.protocol)) ||
        (op === 'clear' && result.configured) || (result.configured && result.protocol !== 'http' && result.protocol !== 'socks5')) {
      await pool.query("UPDATE sessions SET proxy_status_known=false WHERE id=$1 AND state='running'", [session.id]);
      throw unconfirmed();
    }
    if (op !== 'status') {
      context.activity.touch(session.id);
      await transaction(pool, async client => {
        const updated = await client.query("UPDATE sessions SET proxy_status_known=true,network_enabled=$2 WHERE id=$1 AND state='running'", [session.id, result.configured]);
        if (!updated.rowCount) throw locked();
        if (box && selected) await rememberProxy(client, session.id, box, selected);
      });
      await recordAuditEvent(pool, { action: 'session.proxy_' + op, actor: auth.user, targetType: 'session', targetId: session.id });
    }
    const selection = details && result.configured
      ? selected?.selection ?? await proxySelection(pool, session.id, await getSecretBox(pool, config.secretsKey), result.protocol)
      : undefined;
    await revalidateRequestAuth(context, req, res, ['sessions.control']);
    checkRead?.();
    res.set('Cache-Control', 'private, no-store').json({
      configured: result.configured, ...(result.configured && { protocol: result.protocol }), ...(selection && { selection }),
    });
  }
  // A preset lookup must not arrive at the agent after a subsequent reset.
  // Reserve the mutation before any asynchronous work. Only a reset can
  // queue behind a pending set, never an unbounded chain of changes.
  async function mutate(req: Request, res: Response, op: 'set' | 'clear') {
    const key = changeKey(req, res);
    const previous = changes.get(key);
    if (previous && (op !== 'clear' || previous.op !== 'set')) throw unconfirmed();
    reads.delete(key);
    const done = (previous?.done ?? Promise.resolve()).then(() => sessionProxy(req, res, op));
    const change = { op, done: done.catch(() => {}) };
    changes.set(key, change);
    try { await done; }
    finally { if (changes.get(key) === change) changes.delete(key); }
  }
  app.get('/api/sessions/:id/proxy', requireAuth, route(read));
  app.put('/api/sessions/:id/proxy', requireAuth, route((req, res) => mutate(req, res, 'set')));
  app.delete('/api/sessions/:id/proxy', requireAuth, route((req, res) => mutate(req, res, 'clear')));
}
