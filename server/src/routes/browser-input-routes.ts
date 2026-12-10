import type { Express } from 'express';
import { ApiError, route, sessionCommandDeadline, type Session } from '../http-common.js';
import { uiMessage } from '../messages.js';
import { assertPermission } from '../permissions.js';
import { revalidateRequestAuth, type ServerContext } from '../server-context.js';
import { BrowserCommandCancelled, runBrowserCommand } from '../browser-command-lifetime.js';

const keys = ['Enter', 'Tab', 'Backspace', 'Escape', 'PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'];

export function browserInputParams(value: unknown): Record<string, unknown> {
  const invalid = () => new ApiError(400, 'invalid_browser_input', uiMessage('error.invalid'));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  const input = value as Record<string, unknown>;
  if (typeof input.driverId !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(input.driverId)) throw invalid();
  const fields = input.kind === 'click' ? ['x', 'y'] : input.kind === 'text' ? ['text'] :
    input.kind === 'key' ? ['key'] : input.kind === 'scroll' ? ['deltaY'] : null;
  if (!fields || Object.keys(input).some(key => !['driverId', 'kind', ...fields].includes(key))) throw invalid();
  const boundedInteger = (number: unknown, min: number, max: number) =>
    typeof number === 'number' && Number.isInteger(number) && number >= min && number <= max;
  // The trusted worker additionally checks its actual operator-configured display.
  if (input.kind === 'click' && (!boundedInteger(input.x, 0, 1919) || !boundedInteger(input.y, 0, 1079)) ||
      input.kind === 'text' && (typeof input.text !== 'string' || [...input.text].length > 1000 || /[\x00-\x09\x0b-\x1f\x7f-\x9f\uD800-\uDFFF]/u.test(input.text)) ||
      input.kind === 'key' && (typeof input.key !== 'string' || !keys.includes(input.key)) ||
      input.kind === 'scroll' && !boundedInteger(input.deltaY, -1000, 1000)) throw invalid();
  return Object.fromEntries(['driverId', 'kind', ...fields].map(key => [key, input[key]]));
}

function assertBrowserInputSession(session: Session): void {
  if (session.deviceKind !== 'browser' || !['webdriver', 'video'].every(capability => session.capabilities?.includes(capability))) {
    throw new ApiError(409, 'capability_unavailable', uiMessage('api.device_capability_unavailable'));
  }
  if (session.state !== 'running' || [session.leaseExpiresAt, session.expiresAt, session.idleExpiresAt]
    .some(deadline => deadline != null && (!Number.isFinite(Date.parse(deadline)) || Date.parse(deadline) <= Date.now()))) {
    throw new ApiError(409, 'session_inactive', uiMessage('ui.9fa6e8e66b25'));
  }
}

export function registerBrowserInputRoutes(app: Express, context: ServerContext): void {
  const { requireAuth, current, ownedSession, hub, activity } = context;
  const permissions = ['sessions.control', 'sessions.files', 'sessions.console'];
  app.post('/api/sessions/:id/browser/input', requireAuth, route(async (req, res) => {
    for (const permission of permissions) assertPermission(current(res).user, permission);
    const session = await ownedSession(req.params.id!, current(res), true);
    assertBrowserInputSession(session);
    if (req.originalUrl !== `/api/sessions/${req.params.id}/browser/input` || !req.is('application/json') ||
        Buffer.byteLength(JSON.stringify(req.body ?? {})) > 16 * 1024) {
      throw new ApiError(400, 'invalid_browser_input', uiMessage('error.invalid'));
    }
    const params = browserInputParams(req.body);
    activity.touch(session.id);
    const { timeoutMs, deadlineAt } = sessionCommandDeadline(session, 10_000);
    let result: Record<string, unknown>;
    try {
      result = await runBrowserCommand(context, req, res, session, permissions, deadlineAt,
        signal => hub.command(session.hostId, session.id, 'browser-input', params, timeoutMs, undefined, signal, deadlineAt));
    } catch (error) {
      if (error instanceof BrowserCommandCancelled) throw error;
      if (error instanceof ApiError) {
        if (error.status === 409 && ['device_capability_unavailable', 'capability_unavailable'].includes(error.code)) {
          throw new ApiError(409, error.code, uiMessage('api.device_capability_unavailable'));
        }
        if (error.status === 503 && error.code === 'agent_offline') {
          throw new ApiError(503, 'agent_offline', uiMessage('api.agent_offline'));
        }
      }
      throw new ApiError(502, 'browser_input_unavailable', uiMessage('api.provider_unavailable'));
    }
    const fresh = await revalidateRequestAuth(context, req, res, permissions);
    const active = await ownedSession(session.id, fresh, true);
    assertBrowserInputSession(active);
    if (active.ownerId !== session.ownerId || active.hostId !== session.hostId || active.deviceKind !== session.deviceKind || active.deviceId !== session.deviceId) {
      throw new ApiError(409, 'session_inactive', uiMessage('ui.9fa6e8e66b25'));
    }
    if (!result || result.ok !== true || Object.keys(result).length !== 1) {
      throw new ApiError(502, 'browser_input_unavailable', uiMessage('api.provider_unavailable'));
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true });
  }));
}
