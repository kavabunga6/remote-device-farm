import { apiRequest, jsonBody } from './api-request';

export type AuthMethod = 'local' | 'ldap' | 'oidc' | 'none';

export interface SessionLimits { maxSessionsPerUser: number; idleTimeoutMinutes: number; maxSessionHours: number }

export interface AppConfig {
  registrationEnabled?: boolean;
  authMethods: AuthMethod[];
  oidcLoginUrl?: string;
  limits?: SessionLimits;
}

export interface User {
  id: string;
  username: string;
  displayName?: string;
  role: 'admin' | 'user';
  roleId?: string;
  roleName?: string;
  roleBuiltin?: 'admin' | 'user' | null;
  permissions?: string[];
}

export interface NavigationCounts {
  sessions: number;
  tokens: number;
  allSessions?: number;
  nodes?: number;
  profiles?: number;
  images?: number;
  users?: number;
}

export interface AdminUser extends User {
  company?: string | null;
  jobTitle?: string | null;
  provider: string;
  createdAt?: string;
}

export interface ApiToken {
  id: string;
  name: string;
  kind: 'personal' | 'system';
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
}

export const accountApi = {
  async navigationCounts(signal?: AbortSignal): Promise<NavigationCounts> {
    return (await apiRequest<{ counts: NavigationCounts }>('/navigation-counts', { signal, timeoutMs: 20_000 })).counts;
  },
  async config(signal?: AbortSignal): Promise<AppConfig> {
    const result = await apiRequest<Partial<AppConfig> & { authMode?: AuthMethod | 'keycloak'; authRequired?: boolean; oidcEnabled?: boolean; enabledAuthMethods?: AuthMethod[] }>('/config', { signal });
    const modes: AuthMethod[] = result.authMethods ?? result.enabledAuthMethods ?? (result.authRequired === false ? ['none'] : result.authMode === 'keycloak' ? ['oidc'] : result.authMode ? [result.authMode] : ['local']);
    if (result.oidcEnabled && !modes.includes('oidc')) modes.push('oidc');
    return {
      authMethods: modes,
      registrationEnabled: result.registrationEnabled === true,
      oidcLoginUrl: result.oidcLoginUrl,
      limits: result.limits,
    };
  },
  async me(signal?: AbortSignal): Promise<User | null> {
    const result = await apiRequest<{ user: User | null }>('/me', { signal });
    return result.user;
  },
  async login(username: string, password: string, provider: 'local' | 'ldap'): Promise<User> {
    const result = await apiRequest<{ user: User }>('/login', { method: 'POST', body: jsonBody({ username, password, provider }) });
    return result.user;
  },
  logout: () => apiRequest<void>('/logout', { method: 'POST' }),
  async users(): Promise<AdminUser[]> {
    const result = await apiRequest<{ users: AdminUser[] }>('/admin/users');
    return result.users;
  },
  createUser: (input: { username: string; displayName: string; company: string; jobTitle: string; password: string; role: 'admin' | 'user'; roleId?: string }) =>
    apiRequest<{ user: AdminUser }>('/admin/users', { method: 'POST', body: jsonBody(input) }),
  updateUser: (id: string, input: { displayName: string; company: string; jobTitle: string }) =>
    apiRequest<{ user: AdminUser }>(`/admin/users/${encodeURIComponent(id)}`, { method: 'PATCH', body: jsonBody(input) }),
  deleteUser: (id: string) =>
    apiRequest<{ ok: true }>(`/admin/users/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  resetUserPassword: (id: string, newPassword: string) =>
    apiRequest<{ ok: true }>(`/admin/users/${encodeURIComponent(id)}/password`, { method: 'POST', body: jsonBody({ newPassword }) }),
  async tokens(): Promise<ApiToken[]> {
    const result = await apiRequest<{ tokens: ApiToken[] }>('/tokens');
    return result.tokens;
  },
  createToken: (name: string, expiresInDays: number | null) =>
    apiRequest<{ token: string; item: ApiToken }>('/tokens', { method: 'POST', body: jsonBody({ name, expiresInDays }) }),
  revokeToken: (id: string) => apiRequest<void>(`/tokens/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  async systemTokens(): Promise<ApiToken[]> {
    const result = await apiRequest<{ tokens: ApiToken[] }>('/admin/tokens');
    return result.tokens;
  },
  createSystemToken: (name: string, expiresInDays: number | null) =>
    apiRequest<{ token: string; item: ApiToken }>('/admin/tokens', { method: 'POST', body: jsonBody({ name, expiresInDays }) }),
  revokeSystemToken: (id: string) => apiRequest<void>(`/admin/tokens/${encodeURIComponent(id)}`, { method: 'DELETE' }),
};
