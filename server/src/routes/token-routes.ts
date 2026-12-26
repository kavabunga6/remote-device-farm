import { uiMessage } from '../messages.js';
import { randomUUID } from 'node:crypto';
import type { Express, Response } from 'express';
import { newToken, tokenHash } from '../auth.js';
import type { ServerContext } from '../server-context.js';
import { ApiError, boundedString, route } from '../http-common.js';

function tokenItem(row: Record<string, unknown>) {
  return {
    id: String(row.id), name: String(row.name), kind: String(row.kind),
    createdAt: new Date(String(row.created_at)).toISOString(),
    expiresAt: row.expires_at ? new Date(String(row.expires_at)).toISOString() : null,
    lastUsedAt: row.last_used_at ? new Date(String(row.last_used_at)).toISOString() : null,
  };
}

export function registerTokenRoutes(app: Express, context: ServerContext): void {
  const { pool, requireAuth, requireAdmin, current } = context;

  async function createApiToken(res: Response, body: Record<string, unknown>, kind: 'personal' | 'system') {
    const name = boundedString(body.name, 100);
    const days = body.expiresInDays == null ? null : Number(body.expiresInDays);
    if (!name || (days !== null && (!Number.isInteger(days) || days < 1 || days > 365))) throw new ApiError(400, 'invalid_token', uiMessage('ui.a95c350fb004', {}, 'en'));
    const raw = `rdf_${newToken()}`;
    const ownerId = kind === 'personal' ? current(res).user.id : null;
    const expires = days == null ? null : new Date(Date.now() + days * 86_400_000);
    const { rows } = await pool.query(
      `INSERT INTO api_tokens(id,owner_user_id,kind,name,token_hash,expires_at)
       VALUES($1,$2,$3,$4,$5,$6) RETURNING *`,
      [randomUUID(), ownerId, kind, name, tokenHash(raw), expires],
    );
    res.status(201).json({ token: raw, item: tokenItem(rows[0]) });
  }
  app.get('/api/tokens', requireAuth, route(async (_req, res) => {
    const { rows } = await pool.query(`SELECT * FROM api_tokens WHERE kind='personal' AND owner_user_id=$1 ORDER BY created_at DESC`, [current(res).user.id]);
    res.json({ tokens: rows.map(tokenItem) });
  }));
  app.post('/api/tokens', requireAuth, route(async (req, res) => {
    await createApiToken(res, req.body || {}, 'personal');
  }));
  app.delete('/api/tokens/:id', requireAuth, route(async (req, res) => {
    const result = await pool.query(`DELETE FROM api_tokens WHERE id=$1 AND kind='personal' AND owner_user_id=$2`, [req.params.id, current(res).user.id]);
    if (!result.rowCount) throw new ApiError(404, 'not_found', uiMessage('ui.4441b4b45947', {}, 'en'));
    res.json({ ok: true });
  }));
  app.get('/api/admin/tokens', requireAuth, requireAdmin, route(async (_req, res) => {
    const { rows } = await pool.query(`SELECT * FROM api_tokens WHERE kind='system' ORDER BY created_at DESC`);
    res.json({ tokens: rows.map(tokenItem) });
  }));
  app.post('/api/admin/tokens', requireAuth, requireAdmin, route(async (req, res) => {
    await createApiToken(res, req.body || {}, 'system');
  }));
  app.delete('/api/admin/tokens/:id', requireAuth, requireAdmin, route(async (req, res) => {
    const result = await pool.query(`DELETE FROM api_tokens WHERE id=$1 AND kind='system'`, [req.params.id]);
    if (!result.rowCount) throw new ApiError(404, 'not_found', uiMessage('ui.4441b4b45947', {}, 'en'));
    res.json({ ok: true });
  }));
}
