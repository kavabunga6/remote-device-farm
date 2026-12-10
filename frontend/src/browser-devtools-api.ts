import { apiRequest, jsonBody } from './api';

export type BrowserDevToolsTarget = { id: string; type: 'page'; title: string };
export type BrowserDevToolsTicket = { ticket: string; expiresAt: string; wsPath: string; devtoolsOrigin: string };
const identifier = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,255}$/;
const leaseIdentifier = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const token = /^[A-Za-z0-9_-]{43}$/;
const record = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const invalid = () => { throw new Error('invalid_devtools_response'); };
const validId = (value: string) => identifier.test(value) && !value.includes('..');
const checkId = (value: string) => { if (!validId(value)) invalid(); return value; };
const checkLease = (value: string) => { if (!leaseIdentifier.test(value)) invalid(); return value; };
const route = (sessionId: string) => `/sessions/${encodeURIComponent(checkLease(sessionId))}/devtools`;

export function parseDevToolsTargets(value: unknown, driverId: string): BrowserDevToolsTarget[] {
  if (!record(value) || value.driverId !== driverId || !Array.isArray(value.targets) || value.targets.length > 64) return invalid();
  const ids = new Set<string>();
  return value.targets.map(target => {
    if (!record(target) || typeof target.id !== 'string' || !validId(target.id) || ids.has(target.id)
      || target.type !== 'page' || typeof target.title !== 'string' || target.title.length > 4096) return invalid();
    ids.add(target.id);
    // A page controls its title; it cannot supply navigation, markup or a frontend URL.
    return { id: target.id, type: 'page', title: target.title.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '').slice(0, 512) };
  });
}

export function devToolsFrameUrl(value: unknown, sessionId: string, parentOrigin: string, now = Date.now()): string {
  checkLease(sessionId);
  if (!record(value) || typeof value.ticket !== 'string' || !token.test(value.ticket) || typeof value.expiresAt !== 'string'
    || typeof value.wsPath !== 'string' || typeof value.devtoolsOrigin !== 'string' || /[\x00-\x20\x7f]/.test(value.devtoolsOrigin)) return invalid();
  const expires = Date.parse(value.expiresAt);
  if (!Number.isFinite(expires) || expires <= now || expires > now + 60_000) return invalid();
  const parent = new URL(parentOrigin), origin = new URL(value.devtoolsOrigin);
  const loopback = (url: URL) => ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (origin.username || origin.password || origin.search || origin.hash || origin.pathname !== '/' || origin.origin === parent.origin
    || ![origin.origin, origin.origin + '/'].includes(value.devtoolsOrigin)
    || !(origin.protocol === 'https:' || origin.protocol === 'http:' && parent.protocol === 'http:' && loopback(origin) && loopback(parent))) return invalid();
  const relay = `/api/sessions/${encodeURIComponent(sessionId)}/devtools`;
  // Accept the current query-bearing contract as well as a query-free relay path; never append a second ticket.
  if (value.wsPath !== relay && value.wsPath !== `${relay}?ticket=${value.ticket}`) return invalid();
  return `${origin.origin}/devtools/open.html#${encodeURIComponent(`${relay}?ticket=${value.ticket}`)}`;
}

export const browserDevToolsApi = {
  async targets(sessionId: string, driverId: string, signal: AbortSignal) {
    checkId(driverId);
    return parseDevToolsTargets(await apiRequest(`${route(sessionId)}/targets?driverId=${encodeURIComponent(driverId)}`, { signal, timeoutMs: 10_000 }), driverId);
  },
  async open(sessionId: string, driverId: string, targetId: string, signal: AbortSignal, parentOrigin: string) {
    checkId(driverId); checkId(targetId);
    const reply = await apiRequest(`${route(sessionId)}/tickets`, { method: 'POST', signal, timeoutMs: 10_000,
      body: jsonBody({ driverId, targetId }) });
    return devToolsFrameUrl(reply, sessionId, parentOrigin);
  },
};
