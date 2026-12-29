import type { ProfileNetwork } from './profiles-api';
import { apiRequest, jsonBody } from './api-request';

export type ProxyProtocol = 'http' | 'socks5';
export type ProxyEndpoint = { protocol: ProxyProtocol; host: string; port: number; username?: string; password?: string };
export type ProxyChoice = { presetId: string } | ProxyEndpoint;
export type ProxyPreset = { id: string; name: string; protocol: ProxyProtocol };
export type AdminProxyPreset = ProxyPreset & { host: string | null; port: number | null; hasCredentials: boolean | null; revision: string };
export type ProxyEdit = { name: string; proxy: ProxyEndpoint; revision: string; credentials: 'keep' | 'replace' | 'clear' };
export type ProxySelection = { presetId: string; name: string } | { host: string; port: number; hasCredentials: boolean };
export type ProxyStatus = { configured: false } | { configured: true; protocol: ProxyProtocol; selection?: ProxySelection };
export type ProxyDraft = {
  source: string; protocol: ProxyProtocol; host: string; port: string;
  authenticate: boolean; username: string; password: string;
};

export function blankProxy(source = 'manual'): ProxyDraft {
  return { source, protocol: 'http', host: '', port: '', authenticate: false, username: '', password: '' };
}

export function sessionProxyDraft(status: ProxyStatus): ProxyDraft {
  if (!status.configured) return blankProxy('offline');
  const { protocol, selection } = status;
  if (!selection) return { ...blankProxy(), protocol };
  if ('presetId' in selection) return { ...blankProxy(selection.presetId), protocol };
  return { ...blankProxy(), protocol, host: selection.host, port: String(selection.port), authenticate: selection.hasCredentials };
}

export function profileProxyDraft(network: ProfileNetwork = 'direct'): ProxyDraft | null {
  if (network === 'direct') return null;
  return blankProxy(network === 'offline' ? 'offline' : network.presetId);
}

export function endpointFromDraft(draft: ProxyDraft): ProxyEndpoint | undefined {
  const { host, port, username, password, authenticate, protocol } = draft;
  const octets = host.trim().split('.');
  if (octets.length !== 4 || octets.some(n => !/^(?:0|[1-9]\d{0,2})$/.test(n) || Number(n) > 255) ||
      !/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) return;
  if (authenticate && (!username || !password || (protocol === 'http' && username.includes(':')) ||
      [username, password].some(text => /[\x00-\x1f\x7f]/.test(text) || new TextEncoder().encode(text).length > 255))) return;
  return { protocol, host: host.trim(), port: Number(port), ...(authenticate && { username, password }) };
}

export function proxyChoice(draft: ProxyDraft): ProxyChoice | undefined {
  if (draft.source === 'offline') return;
  return draft.source === 'manual' ? endpointFromDraft(draft) : { presetId: draft.source };
}

export const proxyApi = {
  list: (signal: AbortSignal) => apiRequest<{ proxies: ProxyPreset[] }>('/android-proxies', { signal }),
  adminList: (signal: AbortSignal) => apiRequest<{ proxies: AdminProxyPreset[] }>('/admin/android-proxies', { signal }),
  update: (id: string, changes: ProxyEdit) => apiRequest<{ proxy: AdminProxyPreset }>('/admin/android-proxies/' + encodeURIComponent(id),
    { method: 'PUT', body: jsonBody(changes) }),
  create: (name: string, proxy: ProxyEndpoint) => apiRequest<{ proxy: ProxyPreset }>('/admin/android-proxies',
    { method: 'POST', body: jsonBody({ name, proxy }) }),
  remove: ({ id, revision }: AdminProxyPreset) => apiRequest<{ ok: boolean }>('/admin/android-proxies/' + encodeURIComponent(id),
    { method: 'DELETE', headers: { 'If-Match': '"' + revision + '"' } }),
  read: (id: string, signal: AbortSignal) => apiRequest<ProxyStatus>(`/sessions/${encodeURIComponent(id)}/proxy?details=1`, { signal, timeoutMs: 45_000 }),
  set: (id: string, proxy: ProxyChoice) => apiRequest<ProxyStatus>(`/sessions/${encodeURIComponent(id)}/proxy?details=1`, { method: 'PUT', timeoutMs: 45_000, body: jsonBody({ proxy }) }),
  clear: (id: string) => apiRequest<ProxyStatus>(`/sessions/${encodeURIComponent(id)}/proxy`, { method: 'DELETE', timeoutMs: 90_000 }),
};
