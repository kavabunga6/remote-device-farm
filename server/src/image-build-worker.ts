import type { Pool } from 'pg';
import type { AgentHub } from './agent.js';
import { finishedImageBuild, validImageJobId } from '../../shared/image-build-state.mjs';
import { diagnostic } from './diagnostics.js';
import { imageJobHosts } from './image-job-hosts.js';
import { completeImageCheck } from './image-readiness.js';
import { ImageBuildImporter, type AgentJob } from './image-build-import.js';
import { RegistryMaintenanceClient, type RegistryMaintenance } from './image-maintenance-client.js';
import { recordServiceLog } from './service-log.js';

export type { AgentJob } from './image-build-import.js';

type Receipt = { job_id: string; needs_evidence: boolean };

/** Imports each agent result exactly once, whether received by a background poll or the catalog UI. */
export class ImageBuildWorker {
  private flight: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = true;
  private readonly failedHosts = new Set<string>();

  private readonly importer: ImageBuildImporter;

  constructor(private readonly pool: Pool, private readonly hub: Pick<AgentHub, 'command' | 'hasAgent'>,
    secretsKey?: string, private readonly intervalMs = 15_000,
    registry: Pick<RegistryMaintenance, 'inventory'> = new RegistryMaintenanceClient()) {
    this.importer = new ImageBuildImporter(pool, registry, secretsKey);
  }

  private async receipts(hostId: string, ids: string[]) {
    if (!ids.length) return new Map<string, boolean>();
    const { rows } = await this.pool.query<Receipt>(
      `SELECT job_id,(state='done' AND validation IS NULL) AS needs_evidence
       FROM emulator_image_job_receipts WHERE host_id=$1 AND job_id=ANY($2::text[])`, [hostId, ids]);
    return new Map(rows.map(row => [row.job_id, row.needs_evidence]));
  }

  // The agent keeps completed jobs to allow replay after a lost response.
  // Read receipts once per snapshot. Only the importer can commit a new one.
  private async reconcile(jobs: AgentJob[], hostId: string) {
    const finished = jobs.filter(job => job && finishedImageBuild(job.state) && validImageJobId(job.id));
    const ids = finished.map(job => job.id);
    const receipts = await this.receipts(hostId, ids);
    const pending = finished.filter(job => !receipts.has(job.id) ||
      (receipts.get(job.id) && job.state === 'done' && completeImageCheck(job.validation) &&
       typeof job.finishedAt === 'string' && Number.isFinite(Date.parse(job.finishedAt))));
    return { ids, receipts, pending };
  }

  async recordJobs(jobs: AgentJob[], hostId: string): Promise<Record<string, string[]>> {
    const { pending } = await this.reconcile(jobs, hostId);
    return pending.length ? this.importer.recordJobs(pending, hostId) : {};
  }

  /** Cheap local job snapshots only: never runs sdkmanager or downloads a catalog. */
  poll(): Promise<void> {
    if (this.flight) return this.flight;
    this.flight = this.pollOnce().finally(() => { this.flight = null; });
    return this.flight;
  }

  private async pollOnce(): Promise<void> {
    const rows = await imageJobHosts(this.pool);
    const hosts = rows.filter(row => this.hub.hasAgent(String(row.id)));
    for (let offset = 0; offset < hosts.length; offset += 4) {
      await Promise.all(hosts.slice(offset, offset + 4).map(async row => {
        const hostId = String(row.id);
        try {
          const result = await this.hub.command(hostId, hostId, 'emulator-jobs', {}, 15_000);
          if (!Array.isArray(result.jobs)) throw new Error(diagnostic('image-build-worker.66f5433cd8'));
          const { ids, receipts, pending } = await this.reconcile(result.jobs as AgentJob[], hostId);
          let failed = false;
          // Isolate failures and import oldest first, as in the catalog.
          for (const job of pending.reverse()) {
            try { await this.importer.recordJobs([job], hostId); }
            catch { failed = true; }
          }
          // A failed or concurrently imported job is acknowledged only on durable evidence.
          const confirmed = pending.length ? await this.receipts(hostId, ids) : receipts;
          const acknowledged = [...confirmed.keys()];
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
      this.timer = setTimeout(tick, this.intervalMs);
      this.timer.unref();
    };
    const tick = () => {
      if (!this.stopped) void this.poll().catch(() => {
        console.error(diagnostic('image-build-worker.089f95f218'));
      }).finally(schedule);
    };
    tick();
    return () => this.stop();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    await this.flight;
  }
}
