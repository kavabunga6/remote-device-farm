import type { Express, Request, Response } from 'express';
import { snapshotSizes } from '../android-disk-usage.js';
import { incompatibleBoot, snapshotName } from '../android-boot.js';
import { ApiError, route } from '../http-common.js';
import { uiMessage } from '../messages.js';
import { assertPermission } from '../permissions.js';
import type { ServerContext } from '../server-context.js';

const unconfirmed = () => new ApiError(502, 'snapshot_unconfirmed', uiMessage('avd.snapshotFailed'));

function parseMutation(req: Request) {
  const { action, name } = req.body ?? {};
  if (!req.is('application/json') || !snapshotName(name) || !['save', 'delete'].includes(action) ||
      Object.keys(req.body).length !== 2 || Object.keys(req.query).length) {
    throw new ApiError(400, 'snapshot_invalid', uiMessage('avd.bootInvalid'));
  }
  return { action, name };
}

export function registerSnapshotRoutes(app: Express, context: ServerContext) {
  const { current, ownedSession, hub, requireAuth, activity } = context;
  async function send(req: Request, res: Response) {
    const auth = current(res);
    assertPermission(auth.user, 'sessions.view');
    assertPermission(auth.user, 'sessions.control');
    assertPermission(auth.user, 'sessions.create');
    const session = await ownedSession(req.params.id!, auth, true);
    // Administrative observation and shared access never grant access to another user's disk.
    if (session.ownerId !== auth.user.id) throw new ApiError(403, 'forbidden', uiMessage('roles.permissionDenied'));
    if (!session.snapshots || session.state !== 'running' || session.recovering) incompatibleBoot();
    const command = req.method === 'POST' ? parseMutation(req) : { action: 'list' };
    res.set('Cache-Control', 'no-store');
    activity.touch(session.id);
    try {
      return await hub.command(session.hostId, session.id, 'android-snapshots', command, command.action === 'save' ? 135_000 : 60_000);
    } catch (error) {
      if (error instanceof ApiError) throw error;
      // Do not leak console output or retry a mutation after an uncertain reply.
      throw unconfirmed();
    }
  }

  app.get('/api/sessions/:id/snapshots', requireAuth, route(async (req, res) => {
    const { snapshots, snapshotSizes: sizes } = await send(req, res);
    if (!Array.isArray(snapshots) || snapshots.length > 5 || !snapshots.every(snapshotName) ||
        new Set(snapshots).size !== snapshots.length) throw unconfirmed();
    res.json({ snapshots, ...snapshotSizes(sizes, snapshots) });
  }));

  app.post('/api/sessions/:id/snapshots', requireAuth, route(async (req, res) => {
    const result = await send(req, res);
    if (result.ok !== true) throw unconfirmed();
    res.json({ ok: true });
  }));
}
