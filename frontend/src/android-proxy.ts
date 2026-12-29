import type { ProfileNetwork } from './profiles-api';
import { apiRequest, jsonBody } from './api-request';

export type ProxyProtocol = 'http' | 'socks5';
export type ProxyEndpoint = { protocol: ProxyProtocol; host: string; port: number; username?: string; password?: string };
export type ProxyChoice = { presetId: string } | ProxyEndpoint;
export type ProxyPreset = { id: string; name: string; protocol: ProxyProtocol };
export type ProxyStatus = { configured: false } | { configured: true; protocol: ProxyProtocol };
export type ProxyDraft = {
  source: string; protocol: ProxyProtocol; host: string; port: string;
  authenticate: boolean; username: string; password: string;
};

export function blankProxy(source = 'manual'): ProxyDraft {
  return { source, protocol: 'http', host: '', port: '', authenticate: false, username: '', password: '' };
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
  create: (name: string, proxy: ProxyEndpoint) => apiRequest<{ proxy: ProxyPreset }>('/admin/android-proxies',
    { method: 'POST', body: jsonBody({ name, proxy }) }),
  remove: (id: string) => apiRequest<{ ok: boolean }>('/admin/android-proxies/' + encodeURIComponent(id), { method: 'DELETE' }),
  read: (id: string, signal: AbortSignal) => apiRequest<ProxyStatus>(`/sessions/${encodeURIComponent(id)}/proxy`, { signal, timeoutMs: 45_000 }),
  set: (id: string, proxy: ProxyChoice) => apiRequest<ProxyStatus>(`/sessions/${encodeURIComponent(id)}/proxy`, { method: 'PUT', timeoutMs: 45_000, body: jsonBody({ proxy }) }),
  clear: (id: string) => apiRequest<ProxyStatus>(`/sessions/${encodeURIComponent(id)}/proxy`, { method: 'DELETE', timeoutMs: 90_000 }),
};
