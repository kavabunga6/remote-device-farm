import { activeImageBuild, finishedImageBuild } from '../../shared/image-build-state.mjs';
import type { PoolClient } from 'pg';
import type { AgentHub } from './agent.js';
import { ApiError } from './http-common.js';
import { uiMessage } from './messages.js';

// The active builder is not the only node which may still be publishing.
// A previous builder must finish its jobs even after reassignment. Only skip
// explicit non-Android nodes with no history of building emulator images.
export async function imageJobHosts(db: Pick<PoolClient, 'query'>) {
  const { rows } = await db.query<{ id: string }>(`
    SELECT h.id FROM hosts h WHERE h.removed_at IS NULL AND (
      h.image_builder OR h.metrics->'androidImages' IS DISTINCT FROM 'false'::jsonb
      OR EXISTS (SELECT 1 FROM emulator_image_job_receipts r WHERE r.host_id=h.id)
    )`);
  return rows;
}

// Only a complete reply can prove that a node is no longer publishing.
export async function activeImageBuilds(hub: Pick<AgentHub, 'command'>, hostId: string): Promise<string[]> {
  const unknown = () => new ApiError(503, 'unavailable', uiMessage('images.error.unavailable'));
  const reply = await hub.command(hostId, hostId, 'emulator-jobs', {}, 15000).catch(() => null);
  if (!Array.isArray(reply?.jobs)) throw unknown();
  const images: string[] = [];
  for (const job of reply.jobs) {
    if (!job || typeof job.state !== 'string') throw unknown();
    if (finishedImageBuild(job.state)) continue;
    if (!activeImageBuild(job.state) ||
        typeof job.image !== 'string' || !job.image.trim()) throw unknown();
    images.push(job.image);
  }
  return images;
}
