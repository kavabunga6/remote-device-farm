import { apiRequest, jsonBody } from './api-request';

export interface AdbResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface AdbPortAccess {
  host: string;
  port: number;
  expiresAt: string | null;
  fingerprint: string;
  sessionId: string;
}

export interface AdbPublicKey {
  id: string;
  name: string;
  fingerprint: string;
  createdAt: string;
}

export interface AdbUserKey {
  fingerprint: string;
  createdAt: string;
}

export interface NewAdbUserKey extends AdbUserKey {
  privateKey: string;
  publicKey: string;
}

export const adbApi = {
  adb: (id: string, argv: string[]) =>
    apiRequest<AdbResult>(`/sessions/${encodeURIComponent(id)}/adb`, {
      method: 'POST', body: jsonBody({ argv }),
    }),
  adbPortAccess: (id: string) =>
    apiRequest<{ access: AdbPortAccess | null }>(`/sessions/${encodeURIComponent(id)}/adb-port-access`),
  createAdbPortAccess: (id: string, publicKey?: string) =>
    apiRequest<AdbPortAccess>(`/sessions/${encodeURIComponent(id)}/adb-port-access`, { method: 'POST', body: jsonBody(publicKey ? { publicKey } : {}) }),
  revokeAdbPortAccess: (id: string) =>
    apiRequest<{ ok: boolean }>(`/sessions/${encodeURIComponent(id)}/adb-port-access`, { method: 'DELETE' }),
  async listAdbPublicKeys(): Promise<AdbPublicKey[]> {
    const result = await apiRequest<{ keys: AdbPublicKey[] }>('/me/adb-public-keys');
    return result.keys;
  },
  async addAdbPublicKey(name: string, publicKey: string): Promise<AdbPublicKey> {
    const result = await apiRequest<{ key: AdbPublicKey }>('/me/adb-public-keys',
      { method: 'POST', body: jsonBody({ name, publicKey }) });
    return result.key;
  },
  async renameAdbPublicKey(id: string, name: string): Promise<AdbPublicKey> {
    const result = await apiRequest<{ key: AdbPublicKey }>(`/me/adb-public-keys/${encodeURIComponent(id)}`,
      { method: 'PATCH', body: jsonBody({ name }) });
    return result.key;
  },
  deleteAdbPublicKey: (id: string) =>
    apiRequest<{ ok: boolean }>(`/me/adb-public-keys/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  adbUserKey: () => apiRequest<{ key: AdbUserKey | null }>('/me/adb-key'),
  createAdbUserKey: () => apiRequest<NewAdbUserKey>('/me/adb-key', { method: 'POST' }),
  rotateAdbUserKey: () => apiRequest<NewAdbUserKey>('/me/adb-key/rotate', { method: 'POST' }),
};
