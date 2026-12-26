import { hasPermission } from '../permissions.js';
import { registerRoleRoutes } from './role-routes.js';
import { registerAgentBundleRoutes } from './agent-bundle-routes.js';
import type { Express } from 'express';
import type { ServerContext } from '../server-context.js';
import type { ImageManagement } from '../image-management.js';
import { route } from '../http-common.js';
import { registerHostRoutes } from './host-routes.js';
import { registerProfileRoutes } from './profile-routes.js';
import { registerAdminUserRoutes } from './admin-user-routes.js';
import { registerTokenRoutes } from './token-routes.js';
import { registerAgentCredentialRoutes } from './agent-credential-routes.js';

export function registerAdminRoutes(app: Express, context: ServerContext, images?: Pick<ImageManagement, 'navigationCount'>): void {
  const { pool, requireAuth, current } = context;
  registerRoleRoutes(app, context);
  // Only scalar totals for navigation: no identities, token values or cross-user data for ordinary users.
  app.get('/api/navigation-counts', requireAuth, route(async (_req, res) => {
    const user = current(res).user;
    const admin = ['sessions.viewAll','nodes.view','profiles.view','users.view','tokens.system'].some(p => hasPermission(user,p));
    const { rows } = await pool.query(`SELECT
      (SELECT COUNT(*)::integer FROM sessions WHERE owner_user_id=$1 AND state IN ('starting','running','stopping')) AS sessions,
      (SELECT COUNT(*)::integer FROM api_tokens WHERE (kind='personal' AND owner_user_id=$1) OR ($2 AND kind='system')) AS tokens
      ${admin ? `,
      (SELECT COUNT(*)::integer FROM sessions WHERE state IN ('starting','running','stopping')) AS "allSessions",
      (SELECT COUNT(*)::integer FROM hosts WHERE removed_at IS NULL) AS nodes,
      (SELECT COUNT(*)::integer FROM profiles WHERE removed_at IS NULL AND id NOT LIKE 'device-%') AS profiles,
      (SELECT COUNT(*)::integer FROM users WHERE provider!='system' AND removed_at IS NULL) AS users` : ''}`, [user.id, hasPermission(user, 'tokens.system')]);
    const counts = rows[0];
    for (const [key, permission] of Object.entries({ allSessions: 'sessions.viewAll', nodes: 'nodes.view', profiles: 'profiles.view', users: 'users.view' })) if (!hasPermission(user, permission)) delete counts[key];
    if (hasPermission(user, 'images.view')) {
      const count = await images?.navigationCount().catch(() => undefined);
      if (count !== undefined) counts.images = count;
    }
    res.json({ counts });
  }));

  registerHostRoutes(app, context);
  registerProfileRoutes(app, context);
  registerAdminUserRoutes(app, context);
  registerTokenRoutes(app, context);
  registerAgentBundleRoutes(app, context);
  registerAgentCredentialRoutes(app, context);
}
