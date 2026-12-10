import path from 'node:path';
import { ApiError } from './http-common.js';
import { uiMessage } from './messages.js';

export type ArtifactKind = 'video' | 'screenshot' | 'log' | 'report' | 'trace' | 'har';
export type ArtifactConfig = { dir: string; maxBytes: number; userBytes: number; globalBytes: number; retentionHours: number };
export function loadArtifactConfig(env: NodeJS.ProcessEnv = process.env): ArtifactConfig {
  const value = (key: string, fallback: number, ceiling: number) => {
    const number = Number(env[key] || fallback);
    if (!Number.isSafeInteger(number) || number < 1 || number > ceiling) throw new Error(`Invalid ${key}`);
    return number;
  };
  return { dir: path.resolve(env.ARTIFACTS_DIR || '/data/artifacts'),
    maxBytes: value('ARTIFACTS_MAX_BYTES', 16 * 1024 ** 2, 16 * 1024 ** 2),
    userBytes: value('ARTIFACTS_USER_MAX_BYTES', 512 * 1024 ** 2, Number.MAX_SAFE_INTEGER),
    globalBytes: value('ARTIFACTS_GLOBAL_MAX_BYTES', 10 * 1024 ** 3, Number.MAX_SAFE_INTEGER),
    retentionHours: value('ARTIFACTS_RETENTION_HOURS', 24, 24 * 365) };
}
const types: Record<ArtifactKind, string[]> = { video: ['video/mp4'], screenshot: ['image/png'],
  log: ['text/plain', 'application/x-ndjson'], report: ['application/json', 'text/plain'],
  trace: ['application/json', 'application/x-ndjson'], har: ['application/json'] };
export function artifactDeclaration(kind: unknown, contentType: unknown, filename: unknown) {
  if (typeof kind !== 'string' || !Object.hasOwn(types, kind) ||
      typeof contentType !== 'string' || !types[kind as ArtifactKind].includes(contentType))
    throw new ApiError(400, 'artifact_type_invalid', uiMessage('error.invalid'));
  const name = typeof filename === 'string' ? filename.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '').slice(0, 100) : '';
  return { kind: kind as ArtifactKind, contentType, filename: name || 'artifact' };
}
export function artifactMetadata(value: unknown): Record<string, unknown> {
  const input = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  // Explicit schema: never retain arbitrary labels, URLs, headers, commands or errors.
  return { ...(input.producer === 'webdriver' || input.producer === 'browser-video' ? { producer: input.producer } : {}),
    ...(typeof input.truncated === 'boolean' ? { truncated: input.truncated } : {}) };
}
export function validateArtifact(bytes: Buffer, type: string): void {
  let valid = bytes.length > 0;
  if (type === 'image/png') valid &&= bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
  if (type === 'video/mp4') valid &&= bytes.length >= 12 && bytes.toString('ascii', 4, 8) === 'ftyp';
  if (type === 'application/json' || type === 'application/x-ndjson') {
    try {
      if (type === 'application/json') JSON.parse(bytes.toString('utf8'));
      else for (const line of bytes.toString('utf8').trim().split('\n')) JSON.parse(line);
    } catch { valid = false; }
  }
  if (!valid) throw new ApiError(400, 'artifact_content_invalid', uiMessage('error.invalid'));
}
export function artifactJson(row: Record<string, any>) {
  return { id: row.id, sessionId: row.session_id, kind: row.kind, contentType: row.content_type,
    filename: row.filename, size: Number(row.size_bytes), sha256: row.sha256, state: row.state,
    metadata: row.metadata, failureCode: row.failure_code, createdAt: row.created_at, expiresAt: row.expires_at };
}
