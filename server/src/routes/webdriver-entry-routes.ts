import type { Express, RequestHandler } from 'express';
import { setTimeout as delay } from 'node:timers/promises';
import type { ServerContext } from '../server-context.js';
import type { QueueDispatcher } from '../queue-dispatcher.js';
import { ApiError } from '../http-common.js';
import { uiMessage } from '../messages.js';
import { sendWebDriverError } from '../webdriver-errors.js';
import { assertPermission } from '../permissions.js';
import { renewSessionLease } from '../session-lease.js';
import { abandonResourceRequest } from '../resource-requests.js';
import { establishWebDriver } from '../webdriver-establishment.js';
import { assertWebDriverSession, proxyWebDriver, validateWebDriverRequest, WEBDRIVER_PERMISSIONS } from '../webdriver-proxy.js';

export function registerWebDriverEntryRoutes(app: Express, context: ServerContext, dispatcher: QueueDispatcher | null): void {
  // Run authentication inside this handler so Selenium receives W3C errors, including auth failures.
  const handle: RequestHandler = (req, res) => {
    const controller = new AbortController();
    let establishedId: string | undefined;
    const close = () => {
      if (res.writableFinished && !req.socket.destroyed) return;
      controller.abort();
      if (establishedId) void abandonResourceRequest(context, establishedId, context.current(res).user.id).catch(() => {});
    };
    res.once('close', close);
    void (async () => {
      const auth = await context.auth.authenticate(req, res, context.config.authMode === 'none');
      if (!auth) throw new ApiError(401, 'unauthorized', uiMessage('ui.89858f87f6ca'));
      res.locals.auth = auth;
      for (const permission of WEBDRIVER_PERMISSIONS) assertPermission(auth.user, permission);
      const path = req.path.replace(/^\/wd\/hub/, '');
      validateWebDriverRequest(req, path);
      let result;
      if (path === '/session' && req.method === 'POST') {
        result = await establishWebDriver(context, dispatcher, req, res, controller.signal);
        if (result.status === 200) {
          establishedId = 'farmSessionId' in result ? result.farmSessionId : undefined;
          if (controller.signal.aborted && establishedId) await abandonResourceRequest(context, establishedId, auth.user.id);
        }
      } else {
        const driverId = String(req.params.driverId);
        const binding = (await context.pool.query('SELECT * FROM webdriver_bindings WHERE driver_id=$1 AND owner_user_id=$2', [driverId, auth.user.id])).rows[0];
        if (!binding?.session_id) throw new ApiError(404, 'invalid_session_id', uiMessage('error.notFound'));
        const session = await context.ownedSession(String(binding.session_id), auth, true);
        assertWebDriverSession(session);
        if (session.ownerId !== auth.user.id) throw new ApiError(404, 'invalid_session_id', uiMessage('error.notFound'));
        if (binding.managed_lease) await renewSessionLease(context.pool, session.id);
        const active = await context.ownedSession(session.id, auth, true);
        const cleanup = req.method === 'DELETE' && path === '/session/' + driverId ? async (result: { status: number; body: { value: unknown } }) => {
          if (result.status === 200 || (result.status === 404 && (result.body.value as { error?: string } | null)?.error === 'invalid session id')) {
            await abandonResourceRequest(context, session.id, auth.user.id);
            const deadline = Date.now() + (session.deviceKind === 'ios-simulator' ? 120_000 : 10_000);
            while ((await context.pool.query('SELECT id FROM sessions WHERE id=$1', [session.id])).rowCount) {
              if (Date.now() >= deadline) throw new ApiError(503, 'webdriver_release_pending', uiMessage('api.provider_unavailable'));
              await delay(25);
            }
            return true;
          }
          return false;
        } : undefined;
        result = await proxyWebDriver(context, req, res, active, path, req.body, 'automation', undefined, true, cleanup);
      }
      if (!controller.signal.aborted) res.set('Cache-Control', 'no-store').status(result.status).json(result.body);
    })().catch((error: unknown) => {
      if (!controller.signal.aborted) sendWebDriverError(req, res, error);
    });
  };
  app.post('/session', handle);
  app.post('/wd/hub/session', handle);
  app.delete('/session/:driverId', handle);
  app.delete('/wd/hub/session/:driverId', handle);
  app.get('/session/:driverId/*', handle);
  app.post('/session/:driverId/*', handle);
  app.delete('/session/:driverId/*', handle);
  app.get('/wd/hub/session/:driverId/*', handle);
  app.post('/wd/hub/session/:driverId/*', handle);
  app.delete('/wd/hub/session/:driverId/*', handle);
  app.all('/session/:driverId', handle);
  app.all('/session/:driverId/*', handle);
  app.all('/wd/hub/session/:driverId', handle);
  app.all('/wd/hub/session/:driverId/*', handle);
}
