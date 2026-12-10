import { createHash, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { transaction } from './db.js';
import { ApiError } from './http-common.js';
import { uiMessage } from './messages.js';
import { ArtifactFiles } from './artifact-files.js';
import { artifactDeclaration, artifactMetadata, validateArtifact, type ArtifactConfig } from './artifact-model.js';

export class ArtifactStore {
  readonly files: ArtifactFiles;
  constructor(readonly pool: Pool, readonly config: ArtifactConfig) { this.files = new ArtifactFiles(config.dir); }
  async reserve(sessionId: string, ownerId: string, declaration: ReturnType<typeof artifactDeclaration>, bytes: number, metadata?: unknown) {
    if (!Number.isSafeInteger(bytes) || bytes < 1) throw new Error('artifact_reservation_invalid');
    const id = randomUUID();
    await transaction(this.pool, async client => {
      await client.query('SELECT pg_advisory_xact_lock(649736260)');
      const owner = await client.query(`SELECT owner_user_id FROM rental_history WHERE session_id=$1
        UNION ALL SELECT owner_user_id FROM sessions WHERE id=$1`, [sessionId]);
      if (!owner.rows.length || owner.rows.some(row => row.owner_user_id !== ownerId)) throw new ApiError(404, 'not_found', uiMessage('error.notFound'));
      const quota = await client.query(`SELECT COALESCE(sum(reserved_bytes),0) AS total, count(*) AS count,
        count(*) FILTER (WHERE owner_user_id=$1) AS owned_count,
        COALESCE(sum(CASE WHEN owner_user_id=$1 THEN reserved_bytes ELSE 0 END),0) AS owned FROM session_artifacts`, [ownerId]);
      if (Number(quota.rows[0].total) + bytes > this.config.globalBytes || Number(quota.rows[0].owned) + bytes > this.config.userBytes)
        throw new ApiError(413, 'artifact_quota_exceeded', uiMessage('error.tooLarge'));
      if (Number(quota.rows[0].count) >= 10_000 || Number(quota.rows[0].owned_count) >= 1000)
        throw new ApiError(413, 'artifact_count_exceeded', uiMessage('error.tooLarge'));
      await client.query(`INSERT INTO session_artifacts(id,session_id,owner_user_id,kind,content_type,filename,reserved_bytes,metadata,expires_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,now()+$9 * interval '1 hour')`,
      [id, sessionId, ownerId, declaration.kind, declaration.contentType, declaration.filename, bytes, artifactMetadata(metadata), this.config.retentionHours]);
    });
    return id;
  }
  async put(sessionId: string, ownerId: string, declaration: ReturnType<typeof artifactDeclaration>, source: AsyncIterable<Uint8Array>, metadata?: unknown) {
    const id = await this.reserve(sessionId, ownerId, declaration, this.config.maxBytes, metadata);
    try {
      const file = await this.files.create(id);
      try {
        let size = 0;
        for await (const chunk of source) {
          size += chunk.length;
          if (size <= this.config.maxBytes) await file.writeFile(chunk);
        }
        if (size > this.config.maxBytes) throw new ApiError(413, 'artifact_too_large', uiMessage('error.tooLarge'));
        await file.sync();
      } finally { await file.close(); }
      await this.finalize(id, declaration.contentType, this.config.maxBytes);
      return id;
    } catch (error) { await this.fail(id, 'artifact_write_failed').catch(() => {}); throw error; }
  }
  async finalize(id: string, type: string, limit: number) {
    const file = await this.files.read(id, '.part');
    let size = 0;
    const hash = createHash('sha256');
    try {
      const stat = await file.stat();
      if (stat.size > limit) throw new Error('artifact_too_large');
      if (type === 'video/mp4') {
        const header = Buffer.alloc(12);
        await file.read(header, 0, 12, 0); validateArtifact(header, type);
        for await (const chunk of file.createReadStream({ start: 0, autoClose: false })) { hash.update(chunk); size += chunk.length; }
      } else {
        const bytes = await file.readFile(); validateArtifact(bytes, type); hash.update(bytes); size = bytes.length;
      }
    } finally { await file.close(); }
    await this.files.publish(id);
    const result = await this.pool.query(`UPDATE session_artifacts SET state='ready',size_bytes=$2,reserved_bytes=$2,sha256=$3
      WHERE id=$1 AND state='pending' AND NOT deleting RETURNING id`, [id, size, hash.digest('hex')]);
    if (!result.rowCount) throw new Error('artifact_finalization_lost');
  }
  async fail(id: string, code: string) {
    // Keep the reservation if disk cleanup fails; the worker retries using this row.
    const result = await this.pool.query("UPDATE session_artifacts SET state='failed',failure_code=$2 WHERE id=$1 AND state IN ('pending','failed') RETURNING id", [id, code]);
    if (!result.rowCount) return;
    await this.files.remove(id);
    await this.pool.query("UPDATE session_artifacts SET reserved_bytes=0 WHERE id=$1 AND state='failed'", [id]);
  }
  async remove(id: string) {
    await this.pool.query('UPDATE session_artifacts SET deleting=true WHERE id=$1', [id]);
    await this.files.remove(id);
    await this.pool.query('DELETE FROM session_artifacts WHERE id=$1 AND deleting', [id]);
  }
  async sweep() {
    const result = await this.pool.query(`UPDATE session_artifacts SET deleting=true WHERE id IN (
      SELECT id FROM session_artifacts WHERE deleting OR (expires_at<=now() AND (state<>'pending' OR lease_until<now()))
      OR (state='pending' AND lease_until<now()) OR (state='failed' AND reserved_bytes>0)
      ORDER BY created_at LIMIT 32 FOR UPDATE SKIP LOCKED) RETURNING id`);
    for (const row of result.rows) {
      try { await this.remove(row.id); } catch { /* Durable row retains quota and schedules cleanup retry. */ }
    }
  }
}
