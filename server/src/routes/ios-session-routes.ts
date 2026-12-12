import { validIosControl } from '../../../agent/src/ios-control-input.mjs';
import { registerIosWorkspaceRoutes } from './ios-workspace-routes.js';
import type { Express } from 'express';
import { ApiError, route, sessionCommandDeadline } from '../http-common.js';
import { revalidateRequestAuth, type ServerContext } from '../server-context.js';
import { uiMessage } from '../messages.js';
import { runLeaseCommand } from '../lease-command-lifetime.js';

export function registerIosSessionRoutes(app: Express, context: ServerContext): void {
  registerIosWorkspaceRoutes(app, context);
  const { requireAuth, ownedSession, hub } = context;
  const simulatorLogs = new Map<string, Promise<Record<string, unknown>>>();
  app.get('/api/sessions/:id/ios/logs', requireAuth, route(async (req, res) => {
    const authorize = async () => {
      const auth = await revalidateRequestAuth(context, req, res, ['sessions.view', 'sessions.console']);
      const session = await ownedSession(req.params.id!, auth, true);
      if (session.deviceKind !== 'ios-simulator' || session.state !== 'running' || !session.capabilities?.includes('logs') ||
          [session.leaseExpiresAt, session.idleExpiresAt, session.expiresAt].some(value => value && Date.parse(value) <= Date.now()))
        throw new ApiError(409, 'capability_unavailable', uiMessage('api.device_capability_unavailable'));
      return session;
    };
    const session = await authorize();
    let read = simulatorLogs.get(session.id);
    if (!read) {
      read = hub.command(session.hostId, session.id, 'ios-logs', {}, 12000).finally(() => simulatorLogs.delete(session.id));
      simulatorLogs.set(session.id, read);
    }
    const result = await read;
    await authorize();
    if (typeof result.text !== 'string' || result.text.length > 65536) throw new ApiError(502, 'provider_unavailable', uiMessage('api.provider_unavailable'));
    res.set('Cache-Control', 'no-store').json({ text: result.text });
  }));
  app.post('/api/sessions/:id/ios/control', requireAuth, route(async (req, res) => {
    const permissions = ['sessions.view', 'sessions.control'];
    const auth = await revalidateRequestAuth(context, req, res, permissions);
    const session = await ownedSession(req.params.id!, auth, true);
    if (session.deviceKind !== 'ios-simulator' || session.state !== 'running' || !session.capabilities?.includes('touch'))
      throw new ApiError(409, 'capability_unavailable', uiMessage('api.device_capability_unavailable'));
    const params = req.body;
    if (!req.is('application/json') || !validIosControl(params))
      throw new ApiError(400, 'invalid_input', uiMessage('error.invalid'));
    const { deadlineAt, timeoutMs } = sessionCommandDeadline(session, params.action === 'connect' ? 240_000 : 15_000);
    context.activity.touch(session.id);
    const result = await runLeaseCommand(context, req, res, session, permissions, deadlineAt,
      signal => hub.command(session.hostId, session.id, 'ios-control', params, timeoutMs, undefined, signal, deadlineAt),
      { finishIosConnect: params.action === 'connect' });
    await ownedSession(session.id, await revalidateRequestAuth(context, req, res, permissions), true);
    if (result.available !== true) throw new ApiError(409, 'device_busy', uiMessage('api.device_capability_unavailable'));
    res.set('Cache-Control', 'no-store').json({
      available: true,
      ...(params.action === 'connect' && result.preciseSwipe === true && { preciseSwipe: true }),
      ...(['connect', 'rotate'].includes(params.action) && result.liveTouch === true && { liveTouch: true }),
      ...(params.action === 'rotate' && typeof result.landscape === 'boolean' && { landscape: result.landscape }),
    });
  }));
}
