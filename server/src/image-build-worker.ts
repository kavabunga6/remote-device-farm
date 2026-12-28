import { diagnostic } from './diagnostics.js';
import { completeImageCheck } from './image-readiness.js';
import { RegistryMaintenanceClient, type RegistryMaintenance } from './image-maintenance-client.js';
import { ApiError } from './http-common.js';
import { uiMessage } from './messages.js';
import type { Pool, PoolClient } from 'pg';
import type { AgentHub } from './agent.js';
import { transaction } from './db.js';
import { parseManifest, checkManifestProfile } from './profile-manifest.js';
import { profileForm } from './profile-hardware.js';
import { recordAuditEvent } from './audit.js';
import { getSecretBox, sealEnv, type SecretBox } from './secrets.js';
import { IMAGE_REPOSITORY, readRegistrySettings } from './registry.js';
import { recordServiceLog } from './service-log.js';

const DIGEST = /^sha256:[0-9a-f]{64}$/;

export interface AgentJob {
  id: string; package: string; image: string; state: 'queued' | 'building' | 'validating' | 'pushing' | 'cancelling' | 'cancelled' | 'done' | 'failed';
  createdAt?: string; startedAt?: string; finishedAt?: string; updatedAt?: string; lastLogAt?: string | null; checkedAt?: string | null; stage?: string | null;
  digest?: string | null; sizeMb?: number | null; error?: string | null; progress?: unknown; log?: string[];
  profiles?: Array<Record<string, unknown>>;
  validation?: unknown;
}

function verifiedRequestTime(job: AgentJob) {
  if (typeof job.createdAt !== 'string' || typeof job.finishedAt !== 'string') return null;
  const created = Date.parse(job.createdAt);
  const finished = Date.parse(job.finishedAt);
  return completeImageCheck(job.validation) && Number.isFinite(created) && Number.isFinite(finished) && created <= finished
    ? new Date(created) : null;
}

const maintenance = () => new ApiError(503, 'image_maintenance', uiMessage('images.error.image_maintenance'));

// Only a new push after a completed cleanup can release that particular removal.
// The image's Docker creation time can be arbitrarily old on a cache hit.
async function confirmedRepublication(client: PoolClient, registry: Pick<RegistryMaintenance, 'inventory'>,
  job: AgentJob, repository: string, tag: string) {
  const requested = verifiedRequestTime(job);
  if (!requested) return;
  // Only the built-in registry supports cleanup. Its hostname may have changed.
  // For a former address require the exact digest in the stored cleanup plan.
  const { rows } = await client.query<{ repository: string; job_id: string }>(
    `SELECT r.repository,r.job_id FROM image_removals r JOIN image_cleanup_jobs c ON c.id=r.job_id
      WHERE r.digest=$2 AND c.scope='registry' AND c.state='done'
        AND (r.repository=$1 OR (r.repository ~ '^[^/]+/rdf-emulator$' AND (c.payload->'digests') ? r.digest))
        AND r.removed_at < $3 AND c.updated_at < $3`, [repository, job.digest, requested]);
  if (!rows.length) return;

  // Coordinate with standalone cleanup before reading the registry, as for rollback.
  // Never hold the catalog or profile locks during the bounded inventory request.
  if (!(await client.query('SELECT pg_try_advisory_xact_lock(649736218) AS acquired')).rows[0].acquired) throw maintenance();
  const inventory = await registry.inventory();
  if (inventory.maintenance) throw maintenance();
  if (inventory.items.some(item => item.digest === job.digest && item.tags.includes(tag)
    && (item.package === null || item.package === job.package))) return new Map(rows.map(row => [row.repository, row.job_id]));
}

// Removed ids still own history, team permissions and preferences. Only a
// verified build requested after removal may supply a new, enabled profile.
async function replacementId(client: PoolClient, job: AgentJob, repository: string,
  profile: { id: string; deviceType: string | null; deviceModel: string | null; resolution: string | null }) {
  const requested = verifiedRequestTime(job);
  if (!requested) return;

  // Generated ids are at most 64 characters. Leave space for a generation
  // suffix within the 80-character profile id limit, even for custom manifests.
  const prefix = profile.id.slice(0, 64) + '-r';
  const { rows } = await client.query(
    `SELECT id, device_type, device_model, resolution, removed_at,
            removed_at >= $5::timestamptz AS removed_since_request,
            (split_part(image,'@',1)=$3 OR image=$4) AS same_image
       FROM profiles
      WHERE id=$1 OR starts_with(id,$2) OR split_part(image,'@',1)=$3 OR image=$4`,
    [profile.id, prefix, job.image, repository + '@' + job.digest, requested]);
  const form = profileForm({ device_type: profile.deviceType, device_model: profile.deviceModel, resolution: profile.resolution });
  const taken = new Set<string>();
  for (const row of rows) {
    taken.add(row.id);
    // A manually supplied replacement counts as well. A phone and a tablet
    // share one tag, and profiles on a previous digest await an explicit apply.
    // A replacement may have been customized since generation. Keep its
    // identity even if its model or display no longer matches the original.
    const generation = row.id.startsWith(prefix) && /^[1-9][0-9]*$/.test(row.id.slice(prefix.length));
    const equivalent = row.same_image && (generation ||
      ((row.device_type ?? 'mobile') === (profile.deviceType ?? 'mobile') && profileForm(row) === form));
    if ((row.id === profile.id || equivalent) && (!row.removed_at || row.removed_since_request)) return;
  }
  // At least one of the first taken.size + 1 ids is free.
  let generation = 2;
  while (taken.has(prefix + generation)) generation++;
  return prefix + generation;
}

/** Existing profiles keep their settings and pinned image until an administrator applies an update. */
async function createProfiles(client: PoolClient, box: SecretBox, job: AgentJob, repository: string): Promise<string[]> {
  const tag = job.image.slice(job.image.lastIndexOf(':') + 1);
  const manifest = { version: 2, profiles: (job.profiles ?? []).map(profile => ({ ...profile, image: { repository, tag, digest: job.digest } })) };
  const { profiles: items, issues } = parseManifest(manifest);
  if (issues.length) throw new Error(diagnostic('image-build-worker.80bbcac800'));
  const created: string[] = [];
  for (const item of items) {
    const existing = (await client.query('SELECT removed_at FROM profiles WHERE id=$1', [item.input.id])).rows[0];
    if (existing && !existing.removed_at) continue;
    const checked = checkManifestProfile(item, false);
    if (item.issues.length || !checked.parsed) throw new Error(diagnostic('image-build-worker.545ebacb6c', {
      p0: item.issues[0]?.message ?? checked.issue?.message ?? 'unknown',
    }));
    const p = checked.parsed;
    const id = existing ? await replacementId(client, job, repository, p) : p.id;
    if (!id) continue;
    const sealed = await sealEnv(box, p.containerEnv, {});
    await client.query(
      `INSERT INTO profiles(id,name,android_version,image,cpu,memory_mb,guest_memory_mb,guest_cores,disk_gb,emulator_params,api_level,abi,device_model,resolution,image_flavor,device_type,image_tag,recommended,container_env,disk_max_gb,sdcard_gb,sdcard_max_gb,docker_options,enabled)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,true)`,
      [id, p.name, p.androidVersion, p.image, p.cpu, p.memoryMb, p.guestMemoryMb, p.guestCores, p.diskGb, p.emulatorParams, p.apiLevel, p.abi, p.deviceModel, p.resolution, p.imageFlavor, p.deviceType, p.imageTag, p.recommended, sealed, p.diskMaxGb, p.sdcardGb, p.sdcardMaxGb, p.dockerOptions]);
    created.push(id);
  }
  return created;
}

/** Imports each agent result exactly once, whether received by a background poll or the catalog UI. */
export class ImageBuildWorker {
  private flight: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = true;
  private readonly failedHosts = new Set<string>();

  constructor(private readonly pool: Pool, private readonly hub: Pick<AgentHub, 'command' | 'hasAgent'>,
    private readonly secretsKey?: string, private readonly intervalMs = 15_000,
    private readonly registry: Pick<RegistryMaintenance, 'inventory'> = new RegistryMaintenanceClient()) {}

  async recordJobs(jobs: AgentJob[], hostId: string): Promise<Record<string, string[]>> {
    const settings = await readRegistrySettings(this.pool);
    const repositories = [settings.builtinAddress, settings.externalAddress].filter(Boolean).map(address => `${address}/${IMAGE_REPOSITORY}`);
    const createdBy: Record<string, string[]> = {};
    const box = await getSecretBox(this.pool, this.secretsKey);
    // Agents return newest first. Record oldest first so a batch of completed rebuilds ends at the newest digest.
    for (const job of [...jobs].reverse()) {
      if (!job || !['done', 'failed', 'cancelled'].includes(job.state) || typeof job.id !== 'string') continue;
      const repository = repositories.find(value => job.image?.startsWith(value + ':'));
      if (!repository || (job.state === 'done' && (!job.digest || !DIGEST.test(job.digest)))) continue;
      const imported = await transaction(this.pool, async client => {
        // Reserve only this job until its result is verified. Any transient error
        // rolls the receipt back so the agent can deliver the same job again.
        await client.query("SET LOCAL lock_timeout='5s'");
        const verified = job.state === 'done' && completeImageCheck(job.validation);
        const tag = job.image.slice(repository.length + 1);
        const finishedAt = job.finishedAt && Number.isFinite(Date.parse(job.finishedAt)) ? new Date(job.finishedAt) : null;
        const receipt = await client.query(
          `INSERT INTO emulator_image_job_receipts(host_id,job_id,state,repository,package,digest,verified_tag,built_at,validation)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(host_id,job_id) DO NOTHING RETURNING job_id`,
          [hostId, job.id, job.state, repository, job.package, job.digest ?? null,
            verified ? tag : null, verified ? (finishedAt ?? new Date()) : null, verified ? job.validation : null]);
        if (!receipt.rowCount) {
          // A builder may still retain the original evidence for a pre-upgrade receipt.
          // Backfill only that exact job. Never republish it or recreate its profiles.
          if (verified && finishedAt) await client.query(
            `UPDATE emulator_image_job_receipts SET verified_tag=$6,built_at=$7,validation=$8
             WHERE host_id=$1 AND job_id=$2 AND state='done' AND repository=$3 AND package=$4 AND digest=$5
               AND validation IS NULL AND recorded_at >= $7`,
            [hostId, job.id, repository, job.package, job.digest, tag, finishedAt, job.validation]);
          return null;
        }
        if (job.state !== 'done') return [];
        const builtin = settings.mode === 'builtin' && repository === settings.builtinAddress + '/' + IMAGE_REPOSITORY;
        const confirmed = builtin ? await confirmedRepublication(client, this.registry, job, repository, tag) : undefined;

        // Serialize imports and take ordinary write locks in cleanup order.
        // Recheck the removal after I/O: a second deletion must always win.
        await client.query('SELECT pg_advisory_xact_lock(649736216)');
        await client.query('LOCK TABLE profiles,emulator_images IN ROW EXCLUSIVE MODE');
        const { rows: removals } = await client.query<{ repository: string; job_id: string | null }>(
          'SELECT repository,job_id FROM image_removals WHERE digest=$1 AND (repository=$2 OR $3) FOR UPDATE',
          [job.digest, repository, builtin]);
        if (removals.length) {
          if (removals.some(row => !row.job_id || confirmed?.get(row.repository) !== row.job_id)) return [];
          if (!(await client.query("SELECT 1 FROM registry_settings WHERE id AND mode='builtin' AND builtin_address=$1 FOR SHARE",
            [settings.builtinAddress])).rowCount ||
            (await client.query("SELECT 1 FROM image_cleanup_jobs WHERE scope='registry' AND state IN ('queued','running') LIMIT 1")).rowCount)
            throw maintenance();
        }
        if ('validation' in job && !completeImageCheck(job.validation)) throw new Error(diagnostic('image-build-worker.47407b48da'));
        const latest = await client.query(
          `INSERT INTO emulator_images(package,repository,tag,digest,size_mb,builder_host_id,built_at,validation) VALUES($1,$2,$3,$4,$5,$6,$7,$8)
           ON CONFLICT (repository,package) DO UPDATE SET tag=EXCLUDED.tag,digest=EXCLUDED.digest,size_mb=EXCLUDED.size_mb,
             builder_host_id=EXCLUDED.builder_host_id,built_at=EXCLUDED.built_at,validation=EXCLUDED.validation
           WHERE emulator_images.built_at <= EXCLUDED.built_at RETURNING digest`,
          [job.package, repository, tag, job.digest, job.sizeMb ?? null, hostId, finishedAt ?? new Date(), job.validation ?? null]);
        if (!latest.rowCount) return [];
        // The profile trigger needs this digest available. A failed manifest
        // import rolls back the release, catalog row and receipt together.
        for (const row of removals) {
          await client.query('DELETE FROM image_removals WHERE repository=$1 AND digest=$2 AND job_id=$3',
            [row.repository, job.digest, row.job_id]);
        }
        return createProfiles(client, box, job, repository);
      });
      if (imported !== null) {
        createdBy[job.id] = imported;
        await recordAuditEvent(this.pool, { action: job.state === 'done' ? 'emulator_image.built' : job.state === 'cancelled' ? 'emulator_image.build_cancelled' : 'emulator_image.build_failed', actor: null,
          targetType: 'emulator_image', targetId: job.package }).catch(() => {});
      }
    }
    return createdBy;
  }

  /** Cheap local job snapshots only: never runs sdkmanager or downloads a catalog. */
  poll(): Promise<void> {
    if (this.flight) return this.flight;
    this.flight = this.pollOnce().finally(() => { this.flight = null; });
    return this.flight;
  }

  private async pollOnce(): Promise<void> {
    // Include former builders: changing the selected builder must not orphan their pending results.
    const { rows } = await this.pool.query('SELECT id FROM hosts WHERE removed_at IS NULL');
    const hosts = rows.filter(row => this.hub.hasAgent(String(row.id)));
    for (let offset = 0; offset < hosts.length; offset += 4) {
      await Promise.all(hosts.slice(offset, offset + 4).map(async row => {
        const hostId = String(row.id);
        try {
          const result = await this.hub.command(hostId, hostId, 'emulator-jobs', {}, 15_000);
          if (!Array.isArray(result.jobs)) throw new Error(diagnostic('image-build-worker.66f5433cd8'));
          const jobs = result.jobs as AgentJob[];
          let failed = false;
          for (const job of [...jobs].reverse()) {
            try { await this.recordJobs([job], hostId); }
            catch { failed = true; }
          }
          const receipts = await this.pool.query('SELECT job_id FROM emulator_image_job_receipts WHERE host_id=$1 AND job_id=ANY($2::text[])',
            [hostId, jobs.map(job => job.id)]);
          const acknowledged = receipts.rows.map(row => String(row.job_id));
          if (acknowledged.length) await this.hub.command(hostId, hostId, 'emulator-jobs', { acknowledged }, 15_000);
          if (failed) throw new Error(diagnostic('image-build-worker.9cc3a7929e'));
          this.failedHosts.delete(hostId);
        } catch {
          // Keep the agent result unacknowledged. A later poll retries after reconnect or database recovery.
          if (!this.failedHosts.has(hostId)) {
            this.failedHosts.add(hostId);
            await recordServiceLog(this.pool, { service: 'server', severity: 'error', code: 'emulator_images.reconcile_failed', hostId }).catch(() => {});
          }
        }
      }));
    }
  }

  start(): () => Promise<void> {
    if (!this.stopped) return () => this.stop();
    this.stopped = false;
    const schedule = () => {
      if (this.stopped) return;
      this.timer = setTimeout(() => {
        void this.poll().catch(() => {
          console.error(diagnostic('image-build-worker.089f95f218'));
        }).finally(schedule);
      }, this.intervalMs);
      this.timer.unref();
    };
    void this.poll().catch(() => {
      console.error(diagnostic('image-build-worker.089f95f218'));
    }).finally(schedule);
    return () => this.stop();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    await this.flight;
  }
}
