import type { Express } from 'express';
import { ApiError, route } from '../http-common.js';
import { uiMessage } from '../messages.js';
import { browserDevTools } from '../browser-devtools.js';
import type { ServerContext } from '../server-context.js';

export function registerBrowserDevToolsRoutes(app: Express, context: ServerContext): void {
  const broker = browserDevTools(context);
  app.get('/api/sessions/:id/devtools/targets', context.requireAuth, route(async (req, res) => {
    const url = new URL(req.originalUrl, 'http://broker');
    if (url.pathname !== `/api/sessions/${req.params.id}/devtools/targets` || [...url.searchParams].length !== 1 ||
        !url.searchParams.has('driverId')) throw new ApiError(400, 'invalid_devtools_request', uiMessage('error.invalid'));
    const { bound, targets } = await broker.targets(req, req.params.id!, url.searchParams.get('driverId'));
    res.setHeader('Cache-Control', 'no-store'); res.json({ driverId: bound.driverId, targets, devtoolsOrigin: context.config.devtoolsOrigin });
  }));
  app.post('/api/sessions/:id/devtools/tickets', context.requireAuth, route(async (req, res) => {
    if (req.originalUrl !== `/api/sessions/${req.params.id}/devtools/tickets` || !req.is('application/json') ||
        Buffer.byteLength(JSON.stringify(req.body ?? {})) > 1024) throw new ApiError(400, 'invalid_devtools_request', uiMessage('error.invalid'));
    const reply = await broker.mint(req, req.params.id!, req.body);
    res.setHeader('Cache-Control', 'no-store'); res.setHeader('Referrer-Policy', 'no-referrer'); res.json(reply);
  }));
}
