import { withRequestDeadline, RequestTimeoutError } from './request-deadline';
import { knownErrorMessages, errorMessage, t } from './i18n';

export type SessionEndReason = 'idle' | 'max_lifetime' | 'lease_expired';

export class ApiError extends Error {
  constructor(message: string, public status: number, public rawMessage?: string, public sessionEndReason?: SessionEndReason, public code?: string) {
    super(message);
    this.name = 'ApiError';
  }
}

const API_BASE = '/api';

// Server messages are English; people see these instead for the cases they can act on.
export const KNOWN_ERRORS: Record<string, string> = knownErrorMessages();

/** Never echo agent output, paths, or download URLs in an installation notice. */
export function sessionTransferError(error: unknown): string {
  if (error instanceof TypeError) return t('ui.a1e91af3d477');
  if (!(error instanceof ApiError)) return t('ui.3b45c5594b30');
  if (error.code === 'apk_install_failed') return t('api.install_failed');
  if (error.code && Object.hasOwn(KNOWN_ERRORS, error.code)) return KNOWN_ERRORS[error.code];
  if (error.status === 408) return t('error.timeout');
  const reason = errorMessage(error.status);
  return reason === t('error.server') ? t('ui.3b45c5594b30') : reason;
}

type RequestOptions = RequestInit & { timeoutMs?: number; responseType?: 'blob' };
export async function apiRequest<T>(path: string, input: RequestOptions = {}): Promise<T> {
  const { timeoutMs, responseType, ...options } = input;
  try {
    return await withRequestDeadline(async signal => {
      const response = await fetch(`${API_BASE}${path}`, {
        credentials: 'include',
        cache: 'no-store',
        ...options,
        signal,
        headers: {
          ...(options.body && !(options.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
          ...options.headers,
        },
      });
      if (response.ok && responseType === 'blob') return await response.blob() as T;
      const contentType = response.headers.get('Content-Type') ?? '';
      const body: unknown = contentType.includes('application/json')
        ? await response.json()
        : await response.text();

      if (!response.ok) {
        if (response.status === 401 && path !== '/login' && path !== '/me') {
          window.dispatchEvent(new Event('rdf:unauthorized'));
        }
        const error = typeof body === 'object' && body !== null && 'error' in body && typeof body.error === 'object' && body.error !== null
          ? body.error : undefined;
        const code = error && 'code' in error ? String(error.code) : '';
        const knownMessage = code === 'profile_in_use' && error && 'reason' in error && error.reason === 'virtual_device'
          ? t('vd.profileLinked') : KNOWN_ERRORS[code];
        const message = knownMessage ?? (typeof body === 'object' && body !== null && 'error' in body
          ? (error && 'message' in error ? String(error.message) : String(body.error))
          : typeof body === 'object' && body !== null && 'message' in body
            ? String(body.message)
            : typeof body === 'string' && body.trim() && !body.trim().startsWith('<')
              ? body.trim()
              : t('ui.d68415ca6873', { p0: response.status }));
        const reason = response.status === 404 && typeof body === 'object' && body !== null && 'sessionEndReason' in body
          ? body.sessionEndReason : undefined;
        const sessionEndReason = reason === 'idle' || reason === 'max_lifetime' || reason === 'lease_expired' ? reason : undefined;
        throw new ApiError(knownMessage || errorMessage(response.status, message), response.status, message, sessionEndReason,
          /^[a-z][a-z0-9_]{0,99}$/.test(code) ? code : undefined);
      }

      return body as T;
    }, { signal: options.signal, timeoutMs });
  } catch (cause) {
    if (cause instanceof RequestTimeoutError) throw new ApiError(t('error.timeout'), 408);
    throw cause;
  }
}

export const jsonBody = (value: unknown): string => JSON.stringify(value);

export function sessionSocketUrl(id: string): string {
  const scheme = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${scheme}//${window.location.host}${API_BASE}/sessions/${encodeURIComponent(id)}/stream`;
}
