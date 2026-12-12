import type { Request, Response } from 'express';
import type { Session } from './http-common.js';
import type { ServerContext } from './server-context.js';
import { revalidateRequestAuth } from './server-context.js';
import { ApiError, sessionCommandDeadline } from './http-common.js';
import { assertPermission } from './permissions.js';
import { uiMessage } from './messages.js';
import { sessionArtifacts } from './session-artifacts.js';
import { BrowserCommandCancelled, runBrowserCommand } from './browser-command-lifetime.js';
import { normalizeWebDriverCreate } from './webdriver-client-metadata.js';

export const WEBDRIVER_PERMISSIONS = ['sessions.control', 'sessions.files', 'sessions.console'];

// The iOS orientation extension is further restricted to simulator leases at dispatch.
export function isWebDriverCommand(method: string, path: string): boolean {
  if (path.length > 1024 || path.split('/').some(segment => segment === '.' || segment === '..')) return false;
  if (method === 'GET' && path === '/status') return true;
  if (method === 'POST' && path === '/session') return true;
  const match = /^\/session\/[A-Za-z0-9_-]{1,256}(\/.*)?$/.exec(path);
  if (!match) return false;
  const command = match[1] ?? '';
  if (command === '/orientation') return method === 'GET' || method === 'POST';
  if (method === 'GET') return /^(?:\/(?:timeouts|url|title|source|screenshot|window|window\/(?:handles|rect)|alert\/text|cookie)|\/cookie\/[A-Za-z0-9_-]+|\/element\/active|\/element\/[A-Za-z0-9_.-]{1,256}\/(?:selected|text|name|rect|enabled|computedrole|computedlabel|screenshot|shadow|(?:attribute|property|css)\/[A-Za-z0-9_-]+))$/.test(command);
  if (method === 'POST') return /^(?:\/(?:timeouts|url|back|forward|refresh|window|window\/(?:new|rect|maximize|minimize|fullscreen)|frame|frame\/parent|element|elements|execute\/(?:sync|async)|cookie|actions|alert\/(?:dismiss|accept|text)|print)|\/element\/[A-Za-z0-9_.-]{1,256}\/(?:element|elements|click|clear|value)|\/shadow\/[A-Za-z0-9_.-]{1,256}\/(?:element|elements))$/.test(command);
  if (method === 'DELETE') return /^(?:|\/window|\/cookie|\/cookie\/[A-Za-z0-9_-]+|\/actions)$/.test(command);
  return false;
}

export function assertWebDriverSession(session: Session): void {
  if (!['browser', 'ios-simulator'].includes(session.deviceKind) || !session.capabilities?.includes('webdriver'))
    throw new ApiError(409, 'capability_unavailable', uiMessage('api.device_capability_unavailable'));
  if (session.state !== 'running' || [session.leaseExpiresAt, session.expiresAt, session.idleExpiresAt]
    .some(deadline => deadline && Date.parse(deadline) <= Date.now()))
    throw new ApiError(409, 'session_inactive', uiMessage('ui.9fa6e8e66b25'));
}

export function validateWebDriverRequest(req: Request, path: string, client = 'automation'): void {
  if (!['manual', 'automation'].includes(client) || req.originalUrl.includes('?') || req.originalUrl.includes('%') || !isWebDriverCommand(req.method, path) ||
      (req.method === 'POST' && (!req.is('application/json') || !req.body || typeof req.body !== 'object' || Array.isArray(req.body))) ||
      Buffer.byteLength(JSON.stringify(req.body ?? {})) > 2 * 1024 * 1024)
    throw new ApiError(400, 'invalid_webdriver_command', uiMessage('error.invalid'));
}

/** Shared farm admission, worker policy gateway and delayed-response authorization. */
export async function proxyWebDriver(context: ServerContext, req: Request, res: Response, session: Session,
  path: string, body: unknown = req.body, client = 'automation', signal?: AbortSignal, ownerOnly = false,
  completion?: (result: { status: number; body: { value: unknown } }) => Promise<boolean>, establishmentDeadline?: number) {
  for (const permission of WEBDRIVER_PERMISSIONS) assertPermission(context.current(res).user, permission);
  if (ownerOnly && session.ownerId !== context.current(res).user.id)
    throw new ApiError(404, 'not_found', uiMessage('error.notFound'));
  assertWebDriverSession(session);
  validateWebDriverRequest(req, path, client);
  if (/^\/session\/[^/]+\/orientation$/.test(path) && (session.deviceKind !== 'ios-simulator' ||
      (req.method === 'POST' && (Object.keys(req.body).length !== 1 || !['PORTRAIT', 'LANDSCAPE'].includes(req.body.orientation)))))
    throw new ApiError(400, 'invalid_webdriver_command', uiMessage('error.invalid'));
  if (req.method === 'POST' && path === '/session') body = normalizeWebDriverCreate(body);
  context.activity.touch(session.id);
  const { timeoutMs, deadlineAt } = establishmentDeadline === undefined
    ? sessionCommandDeadline(session, 190_000)
    : sessionCommandDeadline({ ...session, leaseExpiresAt: null }, establishmentDeadline - Date.now());
  let result: Record<string, unknown>;
  const commandFinished = sessionArtifacts(context.hub)?.commandStarted(session.id, session.ownerId, req.method);
  if (commandFinished) {
    const finish = () => { res.off('close', close); commandFinished(res.statusCode); };
    const close = () => { res.off('finish', finish); commandFinished(499); };
    res.once('finish', finish);
    res.once('close', close);
  }
  try {
    const run = (cancellation?: AbortSignal) => context.hub.command(session.hostId, session.id, 'webdriver',
      { client, method: req.method, path, ...(req.method === 'POST' ? { body } : {}) }, timeoutMs, undefined, cancellation, deadlineAt);
    // Establishment has its own renewal/cancellation scope. Quit's trusted completion must
    // still release the owned resource even if permission to receive its response is revoked.
    result = establishmentDeadline === undefined && !completion
      ? await runBrowserCommand(context, req, res, session, WEBDRIVER_PERMISSIONS, deadlineAt, run, { parent: signal })
      : await run(signal);
  } catch (error) {
    if (error instanceof BrowserCommandCancelled) throw error;
    if (error instanceof ApiError) {
      if (error.status === 409 && ['device_capability_unavailable', 'capability_unavailable'].includes(error.code))
        throw new ApiError(409, error.code, uiMessage('api.device_capability_unavailable'));
      if (error.status === 503 && error.code === 'agent_offline')
        throw new ApiError(503, 'agent_offline', uiMessage('api.agent_offline'));
    }
    throw new ApiError(502, 'webdriver_unavailable', uiMessage('api.provider_unavailable'));
  }
  if (!Number.isInteger(result.status) || (result.status !== 200 && (Number(result.status) < 400 || Number(result.status) > 599)) ||
      !result.body || typeof result.body !== 'object' || Array.isArray(result.body) || !Object.hasOwn(result.body, 'value') ||
      Buffer.byteLength(JSON.stringify(result.body)) > 6 * 1024 * 1024)
    throw new ApiError(502, 'webdriver_unavailable', uiMessage('api.provider_unavailable'));
  const response = { status: Number(result.status), body: result.body as { value: unknown } };
  // Trusted completion must not depend on permission to disclose the response.
  const released = await completion?.(response);
  const fresh = await revalidateRequestAuth(context, req, res, WEBDRIVER_PERMISSIONS);
  if (!released) {
    const active = await context.ownedSession(session.id, fresh, true);
    assertWebDriverSession(active);
    if (active.ownerId !== session.ownerId || active.hostId !== session.hostId || active.deviceKind !== session.deviceKind || active.deviceId !== session.deviceId)
      throw new ApiError(409, 'session_inactive', uiMessage('ui.9fa6e8e66b25'));
  }
  return response;
}
