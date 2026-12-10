import type { Request, Response } from 'express';
import { ApiError } from './http-common.js';
import { uiMessage } from './messages.js';
import { operationalError } from './startup.js';

export const isWebDriverEntryPath = (path: string) => /^(?:\/wd\/hub)?\/session(?:\/|$)/.test(path);

export function sendWebDriverError(req: Request, res: Response, error: unknown): void {
  if (res.headersSent || res.destroyed) return;
  const type = (error as { type?: string } | null)?.type;
  if (type === 'entity.parse.failed') error = new ApiError(400, 'invalid_json', uiMessage('error.invalid'));
  if (type === 'entity.too.large') error = new ApiError(413, 'payload_too_large', uiMessage('error.tooLarge'));
  if (!(error instanceof ApiError)) console.error(operationalError(error, 'api'));
  const status = error instanceof ApiError ? error.status : 500;
  const code = error instanceof ApiError ? error.code : '';
  const w3c = ['invalid_session_id', 'not_found', 'session_inactive', 'session_lease_expired'].includes(code)
    ? 'invalid session id' : status === 400 || status === 413 ? 'invalid argument' : status === 401 || status === 403 ? 'unknown error'
      : req.method === 'POST' && /\/session\/?$/.test(req.path) ? 'session not created' : 'unknown error';
  res.locals.applicationError = code || 'webdriver_unavailable';
  res.set('Cache-Control', 'no-store').status(w3c === 'invalid session id' ? 404 : status).json({ value: {
    error: w3c, message: error instanceof ApiError ? error.message : uiMessage('api.provider_unavailable'), stacktrace: '',
  } });
}
