import { apiRequest } from './api';
import { t } from './i18n';

export interface SessionArtifact {
  id: string; sessionId: string; kind: string; filename: string; contentType: string;
  size: number; sha256: string | null; state: 'pending' | 'ready' | 'failed';
  createdAt: string; expiresAt: string; failureCode: string | null; metadata: Record<string, unknown>;
}

function artifact(value: SessionArtifact, sessionId?: string): SessionArtifact {
  if (!value || !['id', 'sessionId', 'kind', 'filename', 'contentType', 'createdAt', 'expiresAt'].every(key =>
    typeof value[key as keyof SessionArtifact] === 'string' && value[key as keyof SessionArtifact])
    || sessionId && value.sessionId !== sessionId || !['pending', 'ready', 'failed'].includes(value.state)
    || !Number.isSafeInteger(value.size) || value.size < 0
    || value.sha256 !== null && (typeof value.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(value.sha256))
    || value.failureCode !== null && (typeof value.failureCode !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(value.failureCode))
    || !value.metadata || typeof value.metadata !== 'object' || Array.isArray(value.metadata)) throw new Error(t('artifacts.error'));
  return value;
}

export const artifactsApi = {
  async list(sessionId: string, signal: AbortSignal) {
    const body = await apiRequest<{ artifacts: SessionArtifact[] }>(`/sessions/${encodeURIComponent(sessionId)}/artifacts`, { method: 'GET', signal });
    if (!Array.isArray(body?.artifacts)) throw new Error(t('artifacts.error'));
    return body.artifacts.map(value => artifact(value, sessionId));
  },
  download: (id: string, signal: AbortSignal) => apiRequest<Blob>(`/artifacts/${encodeURIComponent(id)}/download`, { signal, responseType: 'blob' }),
  delete: (id: string, signal: AbortSignal) => apiRequest<void>(`/artifacts/${encodeURIComponent(id)}`, { signal, method: 'DELETE' }),
  async video(sessionId: string, action: 'start' | 'stop', signal: AbortSignal): Promise<string | null> {
    const body = action === 'start'
      ? await apiRequest<{ artifactId: string }>(`/sessions/${encodeURIComponent(sessionId)}/artifacts/video/start`, { method: 'POST', signal })
      : await apiRequest<{ artifactId: string | null }>(`/sessions/${encodeURIComponent(sessionId)}/artifacts/video/stop`, { method: 'POST', signal });
    if (action === 'stop' && body?.artifactId === null) return null;
    if (typeof body?.artifactId !== 'string' || !body.artifactId.trim()) throw new Error(t('artifacts.error'));
    return body.artifactId;
  },
};
