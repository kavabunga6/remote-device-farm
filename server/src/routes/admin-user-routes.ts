import { assertPermission, assertStoredPermission, roleForUser, allPermissions } from '../permissions.js';
import { uiMessage } from '../messages.js';
import { removeUser } from '../user-removal.js';
import { randomUUID } from 'node:crypto';
import type { Express } from 'express';
import { hashPassword } from '../auth.js';
import { profileField } from '../user-profile.js';
import { transaction } from '../db.js';
import type { ServerContext } from '../server-context.js';
import { ApiError, boundedString, isUuid, route } from '../http-common.js';

export function registerAdminUserRoutes(app: Express, context: ServerContext): void {
  const { pool, config, auth, hub, requireAuth, requireAdmin, current } = context;

  app.get('/api/admin/users', requireAuth, requireAdmin, route(async (_req, res) => {
    const { rows } = await pool.query(
      `SELECT id,provider,subject,username,display_name AS "displayName",company,job_title AS "jobTitle",role,access_role_id AS "roleId",(SELECT name FROM access_roles WHERE id=users.access_role_id) AS "roleName",(SELECT builtin FROM access_roles WHERE id=users.access_role_id) AS "roleBuiltin",created_at AS "createdAt"
       FROM users WHERE provider!='system' AND removed_at IS NULL ORDER BY lower(display_name),lower(username),id`,
    );
    res.json({ users: rows });
  }));
  app.post('/api/admin/users', requireAuth, requireAdmin, route(async (req, res) => {
    if (config.authMode !== 'local') throw new ApiError(409, 'unsupported', uiMessage('ui.16aa1ace98b8', {}, 'en'));
    const username = boundedString(req.body?.username, 150);
    const displayName = profileField(req.body?.displayName ?? null) || username;
    const company = profileField(req.body?.company ?? null);
    const jobTitle = profileField(req.body?.jobTitle ?? null);
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const role = req.body?.role === 'admin' ? 'admin' : 'user';
    const roleId = req.body?.roleId === undefined ? (role === 'admin' ? '00000000-0000-4000-8000-000000000001' : '00000000-0000-4000-8000-000000000002') : String(req.body.roleId);
    if (!isUuid(roleId)) throw new ApiError(400, 'invalid_role', uiMessage('roles.invalid'));
    if (roleId !== '00000000-0000-4000-8000-000000000002') assertPermission(current(res).user, 'roles.manage');
    if (!/^[A-Za-z0-9._@-]{3,150}$/.test(username) || password.length < 12 || password.length > 2048) {
      throw new ApiError(400, 'invalid_user', uiMessage('ui.4dbf168d317f', {}, 'en'));
    }
    try {
      const { rows } = await transaction(pool, async client => {
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['access-roles']);
        await assertStoredPermission(client, current(res).user.id, 'users.manage');
        const actorRole = await roleForUser(client, current(res).user.id);
        if (roleId !== '00000000-0000-4000-8000-000000000002') await assertStoredPermission(client, current(res).user.id, 'roles.manage');
        const target = (await client.query('SELECT builtin,permissions FROM access_roles WHERE id=$1 FOR SHARE', [roleId])).rows[0];
        if (!target) throw new ApiError(400, 'invalid_role', uiMessage('roles.notFound'));
        const targetPermissions: string[] = target.builtin === 'admin' ? allPermissions : target.permissions;
        if (!actorRole?.permissions.includes('roles.manage') && targetPermissions.some(p => !actorRole?.permissions.includes(p))) throw new ApiError(403, 'permission_denied', uiMessage('roles.permissionDenied'));
        // Release only a deleted local identity during explicit account creation.
        // Keep its ID and username for history; never restore its credentials or ownership.
        await client.query(
          "UPDATE users SET subject='removed:' || id::text WHERE provider='local' AND subject=$1 AND removed_at IS NOT NULL",
          [username],
        );
        return client.query(
        `INSERT INTO users(id,provider,subject,username,display_name,password_hash,role,company,job_title,access_role_id)
         VALUES($1,'local',$2,$2,$3,$4,$5,$6,$7,$8) RETURNING id,provider,username,display_name AS "displayName",company,job_title AS "jobTitle",role,created_at AS "createdAt"`,
        [randomUUID(), username, displayName, await hashPassword(password), role, company, jobTitle, roleId],
        );
      });
      res.status(201).json({ user: rows[0] });
    } catch (error) {
      if ((error as { code?: string }).code === '23505') throw new ApiError(409, 'user_exists', uiMessage('ui.1f8d96843636', {}, 'en'));
      throw error;
    }
  }));

  app.patch('/api/admin/users/:id', requireAuth, requireAdmin, route(async (req, res) => {
    const userId = req.params.id!;
    if (!isUuid(userId)) throw new ApiError(400, 'invalid_user', uiMessage('ui.d443b8d06e43', {}, 'en'));
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body) || !Object.keys(body).length ||
        Object.keys(body).some(key => !['displayName', 'company', 'jobTitle'].includes(key))) {
      throw new ApiError(400, 'invalid_profile', uiMessage('ui.914bd6ced3cd', {}, 'en'));
    }
    const user = await transaction(pool, async client => {
      const existing = await client.query('SELECT * FROM users WHERE id=$1 AND removed_at IS NULL FOR UPDATE', [userId]);
      const previous = existing.rows[0];
      if (!previous || previous.provider === 'system') throw new ApiError(404, 'not_found', uiMessage('ui.4a1793e9900c', {}, 'en'));
      if (previous.provider !== 'local') {
        throw new ApiError(409, 'managed_profile', uiMessage('ui.fe0bd04ee13c', {}, 'en'));
      }
      const displayName = body.displayName === undefined ? previous.display_name : profileField(body.displayName);
      if (!displayName) throw new ApiError(400, 'invalid_profile', uiMessage('ui.cf2a4b885260', {}, 'en'));
      const company = body.company === undefined ? previous.company : profileField(body.company);
      const jobTitle = body.jobTitle === undefined ? previous.job_title : profileField(body.jobTitle);
      const { rows } = await client.query(
        'UPDATE users SET display_name=$2,company=$3,job_title=$4 WHERE id=$1 ' +
        'RETURNING id,provider,username,display_name AS "displayName",company,job_title AS "jobTitle",role,created_at AS "createdAt"',
        [userId, displayName, company, jobTitle],
      );
      return rows[0];
    });
    res.json({ user });
  }));

  app.delete('/api/admin/users/:id', requireAuth, requireAdmin, route(async (req, res) => {
    const userId = req.params.id!;
    if (!isUuid(userId)) throw new ApiError(400, 'invalid_user', uiMessage('ui.6674028f9de8'));
    await removeUser(pool, userId, current(res).user.id, hub);
    res.json({ ok: true });
  }));

  app.post('/api/admin/users/:id/password', requireAuth, requireAdmin, route(async (req, res) => {
    const userId = req.params.id!;
    if (!isUuid(userId)) throw new ApiError(400, 'invalid_user', uiMessage('ui.6674028f9de8'));
    if (config.authMode !== 'local') {
      throw new ApiError(409, 'managed_password', uiMessage('ui.2d35f152f918'));
    }
    const body = req.body;
    const password = body?.newPassword;
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        Object.keys(body).some(key => key !== 'newPassword') ||
        typeof password !== 'string' || password.length < 12 || password.length > 2048) {
      throw new ApiError(400, 'invalid_password', uiMessage('ui.b2c4510d6212'));
    }
    await transaction(pool, async client => {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['access-roles']);
      await assertStoredPermission(client, current(res).user.id, 'users.password');
      const actorRole = await roleForUser(client, current(res).user.id);
      const { rows } = await client.query('SELECT provider FROM users WHERE id=$1 AND removed_at IS NULL FOR UPDATE', [userId]);
      if (!rows[0] || rows[0].provider === 'system') throw new ApiError(404, 'not_found', uiMessage('ui.8ef54e373b98'));
      if (rows[0].provider !== 'local') {
        throw new ApiError(409, 'managed_password', uiMessage('ui.c23b76a51dd6'));
      }
      const targetRole = await roleForUser(client, userId);
      if (targetRole?.permissions.some(p => !actorRole?.permissions.includes(p)) && !actorRole?.permissions.includes('roles.manage')) throw new ApiError(403, 'permission_denied', uiMessage('roles.permissionDenied'));
      await client.query('UPDATE users SET password_hash=$2 WHERE id=$1', [userId, await hashPassword(password)]);
      await client.query('DELETE FROM browser_sessions WHERE user_id=$1', [userId]);
    });
    const actor = current(res);
    // As with self-service rotation, renew only the initiating browser's login.
    if (actor.user.id === userId && actor.via === 'cookie') await auth.createSession(userId, res);
    res.json({ ok: true });
  }));
}
