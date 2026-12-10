import type { Express } from 'express';
import type { ServerContext } from '../server-context.js';
import { route } from '../http-common.js';
import { proxyWebDriver } from '../webdriver-proxy.js';
export { isWebDriverCommand } from '../webdriver-proxy.js';

export function registerWebDriverRoutes(app: Express, context: ServerContext): void {
  const { requireAuth, current, ownedSession } = context;
  const handle = route(async (req, res) => {
    const session = await ownedSession(req.params.id!, current(res), true);
    const path = req.params[0] === undefined ? (req.method === 'GET' ? '/status' : '/session') : '/' + req.params[0];
    const result = await proxyWebDriver(context, req, res, session, path, req.body, req.get('X-RDF-WebDriver-Client') ?? 'automation');
    res.setHeader('Cache-Control', 'no-store');
    res.status(result.status).json(result.body);
  });
  app.get('/api/sessions/:id/webdriver', requireAuth, handle);
  app.post('/api/sessions/:id/webdriver', requireAuth, handle);
  app.get('/api/sessions/:id/webdriver/*', requireAuth, handle);
  app.post('/api/sessions/:id/webdriver/*', requireAuth, handle);
  app.delete('/api/sessions/:id/webdriver/*', requireAuth, handle);
  app.all(['/api/sessions/:id/webdriver', '/api/sessions/:id/webdriver/*'], requireAuth, handle);
}
