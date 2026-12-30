import { CACHE_LIST_RPC_MS } from '../../shared/image-cleanup-timeouts.mjs';
import { transaction } from './db.js';
import { cacheTagRequest, executeCacheTag, previewCacheTag, tagConfirmation, tagJobId } from './image-cache-tag.js';
import { removeCacheBatch } from './image-cache-cleanup.js';
import { activeImageBuilds, imageJobHosts } from './image-job-hosts.js';
import { rollbackImage, readRollbacks } from './image-rollback.js';
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { AgentHub } from './agent.js';
import { ApiError } from './http-common.js';
import { uiMessage } from './messages.js';
import { IMAGE_REPOSITORY, readRegistrySettings } from './registry.js';
import { RegistryMaintenanceClient, type RegistryMaintenance } from './image-maintenance-client.js';
import { defaultPolicy, planToken, registryCandidates, validDigest, type CleanupPolicy, type ImageUse, type ManagedImage } from './image-retention.js';
import { cacheRemovalOrder, readCacheInventory } from './image-cache-plan.js';
import { referencedChildren, registryItems, type CacheImage } from './image-inventory.js';
import { recordAuditEvent } from './audit.js';
import { recordServiceLog } from './service-log.js';
import { assertStoredPermission, roleForUser } from './permissions.js';
type DB = Pick<PoolClient, 'query'>;
export type { CacheImage } from './image-inventory.js';
type Job = { id: string; scope: 'registry' | 'cache'; host_id: string | null; actor_id: string | null; automatic: boolean; state: string; stage: string; payload: Plan; result: unknown; error_code: string | null };
export type Plan = { scope: 'registry' | 'cache'; action: 'delete' | 'retention' | 'gc' | 'untag'; tag?: string; hostId?: string; digests?: string[]; ids?: string[]; removeProfiles?: boolean; token: string; items: Array<ManagedImage | CacheImage>; blocked: boolean };
const fail = (code: string, status = 409) => new ApiError(status, code, uiMessage('images.error.' + code));

export class ImageManagement {
  private flight: Promise<void> | null = null; private timer?: ReturnType<typeof setTimeout>; private stopped = true;
  private navigationSnapshot?: { source: string; value?: number; at: number };
  private navigationFlight?: Promise<void>;
  constructor(private readonly pool: Pool, private readonly hub: Pick<AgentHub, 'command' | 'hasAgent'>, private readonly registry: RegistryMaintenance = new RegistryMaintenanceClient()) { }
  // Only the sidebar total is cached. Deletion previews always read fresh inventory.
  async navigationCount(): Promise<number | undefined> {
    const settings = await readRegistrySettings(this.pool);
    if (settings.mode !== 'builtin' || !settings.builtinAddress) return undefined;
    const source = settings.builtinAddress;
    if (this.navigationSnapshot?.source === source && Date.now() - this.navigationSnapshot.at < 10000) return this.navigationSnapshot.value;
    this.navigationFlight ??= this.registry.inventory().then(inventory => {
      this.navigationSnapshot = { source, value: new Set(inventory.items.map(item => item.digest)).size, at: Date.now() };
    }).catch(() => {
      this.navigationSnapshot = { source, at: Date.now() };
    }).finally(() => { this.navigationFlight = undefined; });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // A slow registry must not hold up every navigation counter.
      await Promise.race([this.navigationFlight, new Promise<void>(resolve => { timer = setTimeout(resolve, 500); })]);
    } finally { clearTimeout(timer); }
    return this.navigationSnapshot?.source === source ? this.navigationSnapshot.value : undefined;
  }
  async policy(db: DB = this.pool): Promise<CleanupPolicy & { lastRunAt: string | null }> {
    const row = (await db.query('SELECT * FROM image_cleanup_policy WHERE id')).rows[0];
    return {
      registryEnabled: row.registry_enabled, registryKeep: row.registry_keep, registryDays: row.registry_days,
      cacheEnabled: row.cache_enabled, cacheDays: row.cache_days, cacheMaxGb: row.cache_max_gb, intervalHours: row.interval_hours, lastRunAt: row.last_run_at
    };
  }
  async savePolicy(input: Record<string, unknown>) {
    if (Object.keys(input).some(key => !Object.hasOwn(defaultPolicy, key)) || Object.keys(defaultPolicy).some(key => !Object.hasOwn(input, key))) throw fail('invalid', 400);
    for (const key of ['registryEnabled', 'cacheEnabled']) if (typeof input[key] !== 'boolean') throw fail('invalid', 400);
    for (const [key, min, max] of [['registryKeep', 1, 100], ['registryDays', 1, 3650], ['cacheDays', 1, 3650], ['cacheMaxGb', 0, 100000], ['intervalHours', 1, 720]] as const)
      if (!Number.isSafeInteger(input[key]) || Number(input[key]) < min || Number(input[key]) > max) throw fail('invalid', 400);
    await this.pool.query('UPDATE image_cleanup_policy SET registry_enabled=$1,registry_keep=$2,registry_days=$3,cache_enabled=$4,cache_days=$5,cache_max_gb=$6,interval_hours=$7,updated_at=now() WHERE id',
      [input.registryEnabled, input.registryKeep, input.registryDays, input.cacheEnabled, input.cacheDays, input.cacheMaxGb, input.intervalHours]);
    return this.policy();
  }
  private async uses(db: DB = this.pool): Promise<ImageUse[]> {
    const rows = (await db.query(`SELECT 'profile' AS kind,id,name,image FROM profiles WHERE removed_at IS NULL
      UNION ALL SELECT 'session',s.id::text,s.id::text,COALESCE(s.launch_image,p.image) FROM sessions s JOIN profiles p ON p.id=s.profile_id
        WHERE s.state IN ('starting','running','stopping') OR EXISTS(SELECT 1 FROM host_slots hs WHERE hs.session_id=s.id)
      UNION ALL SELECT 'device',v.id::text,v.id::text,COALESCE(v.pinned_image,p.image) FROM virtual_devices v JOIN profiles p ON p.id=v.profile_id
      UNION ALL SELECT 'device',v.id::text,v.id::text,p.image FROM virtual_devices v JOIN profiles p ON p.id=v.profile_id WHERE v.pinned_image IS NOT NULL AND p.image<>v.pinned_image
      UNION ALL SELECT 'queue',q.id::text,q.id::text,p.image FROM queue_entries q JOIN profiles p ON p.id=q.profile_id WHERE q.state='waiting' OR(q.state='assigned' AND q.resolved_at IS NULL)
      UNION ALL SELECT 'catalog',package,package,repository || ':' || tag || '@' || digest FROM emulator_images
      UNION ALL SELECT 'prewarm',host_id,host_id,image FROM image_prewarm_jobs WHERE state IN ('queued','pulling')`)).rows;
    return rows as ImageUse[];
  }
  rollback(input: unknown, authorize: Parameters<typeof rollbackImage>[3]) {
    return rollbackImage(this.pool, this.registry, input, authorize);
  }
  async registryImages(db: DB = this.pool, includeRollbacks = false) {
    const settings = await readRegistrySettings(db);
    if (settings.mode !== 'builtin' || !settings.builtinAddress) return { supported: false, repository: null, items: [] as ManagedImage[], maintenance: false, blockers: [] as string[] };
    const repository = settings.builtinAddress + '/' + IMAGE_REPOSITORY;
    const inventory = await this.registry.inventory();
    this.navigationSnapshot = { source: settings.builtinAddress, value: new Set(inventory.items.map(item => item.digest)).size, at: Date.now() };
    const refs = await this.uses(db);
    const completed = (await db.query("SELECT digest FROM emulator_image_job_receipts WHERE repository=$1 AND state='done' UNION SELECT digest FROM emulator_images WHERE repository=$1", [repository])).rows;
    const known = new Set(completed.map(row => row.digest));
    const options = includeRollbacks && !inventory.maintenance
      ? await readRollbacks(db, repository, inventory.items, refs.filter(ref => ref.kind === 'profile')) : undefined;
    const shared = inventory.repositories.some(repo => repo !== IMAGE_REPOSITORY);
    const items = registryItems(inventory, repository, refs, known, shared, options);
    return { supported: true, repository, items, maintenance: inventory.maintenance, blockers: shared ? ['sharedRegistry'] : [] };
  }
  private async registryWork(db: DB = this.pool): Promise<string[]> {
    const settings = await readRegistrySettings(db), prefix = settings.builtinAddress + '/' + IMAGE_REPOSITORY + ':';
    const hosts = await imageJobHosts(db);
    const blockers: string[] = [];
    await Promise.all(hosts.filter(row => this.hub.hasAgent(String(row.id))).map(async row => {
      const images = await activeImageBuilds(this.hub, row.id);
      if (images.some(image => image.startsWith(prefix))) blockers.push('build');
    }));
    const pulling = (await db.query("SELECT 1 FROM image_prewarm_jobs WHERE state='pulling' LIMIT 1")).rowCount;
    const starting = (await db.query("SELECT 1 FROM sessions WHERE state='starting' LIMIT 1")).rowCount;
    if (pulling || starting) blockers.push('transfer');
    return [...new Set(blockers)];
  }
  async cache(hostId: string, db: DB = this.pool, signal?: AbortSignal) {
    const { name, items } = await this.cacheInventory(hostId, db, signal);
    return { hostId, name, items };
  }
  private async cacheInventory(hostId: string, db: DB, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const host = (await db.query('SELECT id,coalesce(display_name,name) AS name FROM hosts WHERE id=$1 AND removed_at IS NULL', [hostId])).rows[0];
    if (!host) throw fail('not_found', 404); if (!this.hub.hasAgent(hostId)) throw fail('offline');
    const refs = await this.uses(db);
    signal?.throwIfAborted();
    const reply = await this.hub.command(hostId, hostId, 'image-cache', {
      protectedRefs: [...new Set(refs.map(ref => ref.image))],
    }, CACHE_LIST_RPC_MS, undefined, signal).catch(() => null);
    signal?.throwIfAborted();
    const inventory = readCacheInventory(reply, refs);
    if (!inventory) throw fail('unavailable', 503);
    return { name: String(host.name), ...inventory };
  }
  async preview(input: Record<string, unknown>, actorId?: string, signal?: AbortSignal): Promise<Plan> {
    const plan = await this.preparePlan(input, this.pool, signal);
    if (plan.action !== 'untag') return plan;
    if (!actorId) throw fail('invalid', 400);
    return { ...plan, token: tagConfirmation(plan.token, actorId) };
  }
  private async preparePlan(input: Record<string, unknown>, db: DB, signal?: AbortSignal): Promise<Plan> {
    if (Object.keys(input).some(key => !['scope', 'action', 'hostId', 'digests', 'ids', 'tag', 'removeProfiles', 'token', 'items', 'blocked'].includes(key))) throw fail('invalid', 400);
    if (input.action === 'untag') {
      const request = cacheTagRequest(input);
      const data = await this.cacheInventory(request.hostId, db, signal);
      return previewCacheTag(request, data.items);
    }
    if (input.tag !== undefined || typeof input.scope !== 'string' || typeof input.action !== 'string' ||
      !['registry', 'cache'].includes(input.scope) || !['delete', 'retention', 'gc'].includes(input.action)) throw fail('invalid', 400);
    if (input.removeProfiles !== undefined && typeof input.removeProfiles !== 'boolean') throw fail('invalid', 400);
    const scope = input.scope as 'registry' | 'cache', action = input.action as Plan['action'], policy = await this.policy(db);
    if (input.removeProfiles === true && (scope !== 'registry' || action !== 'delete')) throw fail('invalid', 400);
    if (scope === 'registry') {
      const data = await this.registryImages(db); if (!data.supported) throw fail('external');
      let digests: string[];
      if (action === 'delete') {
        if (!Array.isArray(input.digests) || !input.digests.length || input.digests.length > 500 || input.digests.some(value => !validDigest(value))) throw fail('invalid', 400);
        digests = [...new Set(input.digests as string[])].sort();
      } else digests = action === 'gc' ? [] : registryCandidates(data.items, policy).map(item => item.digest).sort();
      const selectedDigests = new Set(digests);
      const selected = data.items.filter(item => selectedDigests.has(item.digest));
      if (selected.length !== digests.length) throw fail('not_found', 404);
      const protectedChildren = referencedChildren(data.items, selectedDigests);
      const blockers = [...await this.registryWork(db), ...data.blockers, ...(data.maintenance ? ['transfer'] : [])];
      const items = selected.map(item => ({
        ...item, blockers: [...item.blockers.filter(reason => reason !== 'index'),
        ...(protectedChildren.has(item.digest) ? ['index'] : []), ...blockers]
      }));
      // Inventory + references are signed together, so a stale confirmation cannot delete a newly used image.
      const token = planToken(scope, { action, digests, removeProfiles: input.removeProfiles === true, items, blockers });
      return { scope, action, digests, removeProfiles: input.removeProfiles === true, token, items, blocked: Boolean(blockers.length || items.some(item => item.blockers.length)) };
    }
    if (action === 'gc' || typeof input.hostId !== 'string' || input.hostId.length > 200) throw fail('invalid', 400);
    const data = await this.cacheInventory(input.hostId, db, signal);
    const olderThan = Date.now() - policy.cacheDays * 86400000;
    // Docker can reorder equally old images between preview, enqueue and execution.
    // Break ties before applying retention limits and include all safety inputs in the token.
    const inventory = data.items.slice().sort((a, b) => a.id.localeCompare(b.id));
    const candidates = inventory.filter(item => !item.blockers.length);
    let ids: string[];
    if (action === 'delete') {
      if (!Array.isArray(input.ids) || !input.ids.length || input.ids.length > 100 || input.ids.some(value => !validDigest(value))) throw fail('invalid', 400);
      ids = [...new Set(input.ids as string[])].sort();
    } else {
      const expired = candidates.filter(item => Date.parse(item.lastUsedAt ?? item.firstSeenAt) < olderThan);
      const selected = new Set(expired.map(item => item.id));
      let bytes = data.items.reduce((sum, item) => sum + item.sizeBytes, 0) - expired.reduce((sum, item) => sum + item.sizeBytes, 0);
      if (policy.cacheMaxGb) for (const item of [...candidates].sort((a, b) => (a.lastUsedAt ?? a.firstSeenAt).localeCompare(b.lastUsedAt ?? b.firstSeenAt))) {
        if (bytes <= policy.cacheMaxGb * 1024 ** 3) break;
        if (!selected.has(item.id)) { selected.add(item.id); bytes -= item.sizeBytes; }
      }
      ids = [...selected].slice(0, 100).sort();
    }
    const items = cacheRemovalOrder(inventory, data.intermediates, new Set(ids), action === 'retention' ? olderThan : undefined);
    const plannedIds = items.filter(item => !item.intermediate).map(item => item.id).sort();
    if (action === 'delete' && plannedIds.length !== ids.length) throw fail('not_found', 404);
    ids = plannedIds;
    return { scope, action, hostId: input.hostId, ids, token: planToken(scope, { hostId: input.hostId, ids, items }), items, blocked: items.some(item => item.blockers.length > 0) };
  }
  async enqueue(input: Record<string, unknown>, actorId: string | null, automatic = false) {
    if (input.action === 'untag' && (automatic || !actorId)) throw fail('invalid', 400);
    const plan = await this.preparePlan(input, this.pool);
    if (plan.blocked) throw fail('protected');
    if (!automatic && plan.action !== 'untag' && input.token !== plan.token) throw fail('changed');
    if (plan.action !== 'gc' && !(plan.digests?.length || plan.ids?.length)) throw fail('empty');
    const id = plan.action === 'untag' ? tagJobId(input.token, plan.token, actorId!) : randomUUID();
    try {
      await transaction(this.pool, async client => {
        // A queued registry job blocks launches farm-wide. Serialize admission
        // only for these short inserts, never for the duration of a deletion.
        await client.query('SELECT id FROM image_cleanup_policy WHERE id FOR UPDATE');
        if (plan.scope === 'registry' && (await client.query(
          "SELECT 1 FROM image_cleanup_jobs WHERE scope='cache' AND state IN ('queued','running') LIMIT 1")).rowCount) throw fail('busy');
        await client.query('INSERT INTO image_cleanup_jobs(id,scope,host_id,actor_id,automatic,payload) VALUES($1,$2,$3,$4,$5,$6)',
          [id, plan.scope, plan.hostId ?? null, actorId, automatic, JSON.stringify(plan)]);
      });
    } catch (error) {
      const conflict = error as { code?: string; constraint?: string };
      if (conflict.code === '23505') {
        if (plan.action === 'untag' && conflict.constraint === 'image_cleanup_jobs_pkey') throw fail('changed');
        throw fail('busy');
      }
      throw error;
    }
    await recordAuditEvent(this.pool, { action: 'images.cleanup_requested', actor: actorId ? { id: actorId } as any : null, targetType: 'image_cleanup', targetId: id }).catch(() => { });
    await recordServiceLog(this.pool, { service: 'server', severity: 'info', code: 'image_cleanup.requested', hostId: plan.hostId, message: JSON.stringify({ jobId: id, scope: plan.scope, action: plan.action }) }).catch(() => { });
    void this.poll().catch(() => { }); return { id, state: 'queued' };
  }
  async jobs(showTags = false) {
    return (await this.pool.query(`SELECT id,scope,host_id AS "hostId",automatic,state,stage,result,error_code AS "errorCode",
      created_at AS "createdAt",updated_at AS "updatedAt",
      CASE WHEN scope='cache' AND payload->>'action'<>'untag' AND jsonb_typeof(payload->'items')='array'
           THEN jsonb_array_length(payload->'items') END AS "totalItems",
      CASE WHEN $1::boolean AND scope='cache' AND payload->>'action'='untag' THEN payload->>'tag' END AS tag
      FROM image_cleanup_jobs
      WHERE state IN ('queued', 'running') OR id IN (
        SELECT id FROM image_cleanup_jobs ORDER BY created_at DESC, id DESC LIMIT 100
      ) ORDER BY created_at DESC, id DESC`, [showTags])).rows;
  }
  poll(): Promise<void> { if (this.flight) return this.flight; this.flight = this.tick().finally(() => { this.flight = null; }); return this.flight; }
  private async tick() {
    const client = await this.pool.connect();
    try {
      const acquired = (await client.query('SELECT pg_try_advisory_lock(649736219) AS acquired')).rows[0]?.acquired;
      if (!acquired) return;
      try {
        const job = (await client.query<Job>("SELECT * FROM image_cleanup_jobs WHERE state IN ('queued','running') ORDER BY (scope='registry') DESC, created_at LIMIT 1")).rows[0];
        if (job) await this.execute(client, job); else await this.schedule();
      } finally { await client.query('SELECT pg_advisory_unlock(649736219)'); }
    } finally { client.release(); }
  }
  private async execute(client: PoolClient, job: Job) {
    try {
      if (job.state === 'queued') {
        if (job.actor_id) await assertStoredPermission(client, job.actor_id, job.scope === 'registry' && job.payload.action === 'delete' ? 'images.delete' : 'images.cleanup');
        if (job.payload.action === 'untag' && (job.automatic || !job.actor_id || job.scope !== 'cache'
          || job.host_id !== job.payload.hostId)) throw fail('invalid', 400);
        let plan = await this.preparePlan(job.payload as unknown as Record<string, unknown>, client);
        if (plan.blocked || (!job.automatic && plan.token !== job.payload.token)) throw fail('changed');
        if (job.scope === 'registry') {
          await client.query('BEGIN');
          try {
            await client.query("SET LOCAL lock_timeout='5s'");
            await client.query('LOCK TABLE profiles,virtual_devices,sessions,host_slots,queue_entries,emulator_images,image_prewarm_jobs IN SHARE ROW EXCLUSIVE MODE');
            plan = await this.preparePlan(job.payload as unknown as Record<string, unknown>, client);
            if (plan.blocked || (!job.automatic && plan.token !== job.payload.token)) throw fail('changed');
            await client.query("SELECT set_config('rdf.image_maintenance','on',true)");
            const settings = await readRegistrySettings(client), repository = settings.builtinAddress + '/' + IMAGE_REPOSITORY;
            for (const item of plan.items as ManagedImage[]) {
              const refs = [...item.tags.map(tag => repository + ':' + tag), ...item.uses.map(use => use.image)];
              await client.query('INSERT INTO image_removals(repository,digest,refs,job_id) VALUES($1,$2,$3,$4) ON CONFLICT(repository,digest) DO UPDATE SET refs=EXCLUDED.refs,job_id=EXCLUDED.job_id,removed_at=now()', [repository, item.digest, refs, job.id]);
              const profiles = item.uses.filter(use => use.kind === 'profile').map(use => use.id);
              if (profiles.length) await client.query(`UPDATE profiles SET enabled=false,recommended=false,removed_at=CASE WHEN $2 THEN now() ELSE removed_at END WHERE id=ANY($1)`, [profiles, plan.removeProfiles === true]);
              await client.query('DELETE FROM emulator_images WHERE repository=$1 AND digest=$2', [repository, item.digest]);
            }
            await client.query("UPDATE image_cleanup_jobs SET state='running',stage='submitted',updated_at=now() WHERE id=$1", [job.id]);
            await client.query('COMMIT');
          } catch (error) { await client.query('ROLLBACK'); throw error; }
          // Store intent first: retrying this exact id recovers an uncertain HTTP outcome.
          await this.registry.submit(job.id, plan.digests ?? []);
          await this.log(job, 'submitted');
        } else {
          // Automatic retention is recalculated at execution time. Report the
          // actual plan, including intermediate images, before the first removal.
          await client.query(`UPDATE image_cleanup_jobs SET state='running',stage='deleting',updated_at=now(),
            payload=CASE WHEN automatic THEN $2::jsonb ELSE payload END WHERE id=$1`,
            [job.id, job.automatic ? JSON.stringify(plan) : null]);
          const result = plan.action === 'untag'
            ? await this.untag(client, job, plan)
            : await removeCacheBatch(client, this.hub, job.id, job.host_id!, plan.items as CacheImage[], () => this.uses(client));
          const state = result.failed.length ? 'failed' : 'done';
          const error = result.failed.length ? 'partial' : undefined;
          await client.query("UPDATE image_cleanup_jobs SET state=$2,stage='done',result=$3,error_code=$4,updated_at=now() WHERE id=$1",
            [job.id, state, JSON.stringify(result), error ?? null]);
          await recordAuditEvent(this.pool, { action: 'images.cleanup_' + state, actor: null, targetType: 'image_cleanup', targetId: job.id }).catch(() => { });
          await this.log(job, state, error);
        }
      } else if (job.scope === 'cache') {
        // Never replay destructive node commands after an uncertain disconnect.
        await client.query("UPDATE image_cleanup_jobs SET state='failed',error_code='interrupted',updated_at=now() WHERE id=$1", [job.id]);
        await this.log(job, 'failed', 'interrupted');
      } else {
        let remote = await this.registry.status(job.id);
        if (!remote) {
          // A lost supervisor state must not trap all new launches indefinitely.
          // Missing manifests remain tombstoned; retry only those still present.
          const present = new Set((await this.registry.inventory()).items.map(item => item.digest));
          remote = await this.registry.submit(job.id, (job.payload.digests ?? []).filter(digest => present.has(digest)));
        }
        // Keep intent running until post-cleanup inventory is available: a transient
        // read failure must not leave an existing image permanently tombstoned.
        if (['done', 'failed'].includes(remote.state)) {
          const present = (await this.registry.inventory()).items.map(item => item.digest);
          await client.query('DELETE FROM image_removals WHERE job_id=$1 AND digest=ANY($2)', [job.id, present]);
        }
        await client.query('UPDATE image_cleanup_jobs SET state=$2,stage=$3,result=$4,error_code=$5,updated_at=now() WHERE id=$1',
          [job.id, remote.state, remote.stage, JSON.stringify({ deleted: remote.deleted }), remote.errorCode ?? null]);
        if (remote.stage !== job.stage || ['done', 'failed'].includes(remote.state)) await this.log(job, remote.state === 'failed' ? 'failed' : remote.stage, remote.errorCode ?? undefined);
        if (['done', 'failed'].includes(remote.state)) await recordAuditEvent(this.pool, { action: 'images.cleanup_' + remote.state, actor: null, targetType: 'image_cleanup', targetId: job.id }).catch(() => { });
      }
    } catch (error) {
      // A registry request may have reached the supervisor: preserve running intent and poll again.
      if (job.scope === 'registry' && (await client.query("SELECT state FROM image_cleanup_jobs WHERE id=$1", [job.id])).rows[0]?.state === 'running'
        && error instanceof ApiError && error.status === 503) return;
      const code = error instanceof ApiError ? error.code : 'cleanup_failed';
      await client.query("UPDATE image_cleanup_jobs SET state='failed',error_code=$2,updated_at=now() WHERE id=$1", [job.id, code]);
      await this.log(job, 'failed', error instanceof Error ? error.message : code);
    }
  }
  private async untag(client: PoolClient, job: Job, plan: Plan) {
    // An inventory can take minutes. Recheck dependencies and the entire
    // grant after it returns, just before sending a destructive command.
    const refs = await this.uses(client);
    const role = job.actor_id && await roleForUser(client, job.actor_id);
    if (!role || !['images.view', 'images.cleanup', 'nodes.view'].every(key => role.permissions.includes(key))) {
      throw new ApiError(403, 'permission_denied', uiMessage('roles.permissionDenied'));
    }
    return executeCacheTag(this.hub, job.host_id!, plan.items[0] as CacheImage, plan.tag!, refs);
  }
  private async log(job: Job, stage: string, error?: string) {
    await recordServiceLog(this.pool, { service: 'server', severity: error ? 'error' : 'info', code: 'image_cleanup.' + stage as `image_cleanup.${string}`, hostId: job.host_id ?? undefined, message: JSON.stringify({ jobId: job.id, scope: job.scope, ...(error ? { error } : {}) }) }).catch(() => { });
  }
  private async schedule() {
    const policy = await this.policy();
    if (!policy.registryEnabled && !policy.cacheEnabled) return;
    const claimed = await this.pool.query('UPDATE image_cleanup_policy SET last_run_at=now() WHERE id AND (last_run_at IS NULL OR last_run_at < now()-make_interval(hours=>interval_hours)) RETURNING id');
    if (!claimed.rowCount) return;
    if (policy.registryEnabled) {
      try { const plan = await this.preview({ scope: 'registry', action: 'retention' }); if (!plan.blocked && plan.digests?.length) await this.enqueue({ scope: 'registry', action: 'retention' }, null, true); }
      catch { await this.scheduleFailure('registry', null); }
    }
    if (policy.cacheEnabled) for (const host of (await this.pool.query("SELECT id FROM hosts WHERE removed_at IS NULL AND NOT disabled AND metrics->'androidImages' IS DISTINCT FROM 'false'::jsonb")).rows) {
      if (!this.hub.hasAgent(String(host.id))) continue;
      try { const plan = await this.preview({ scope: 'cache', action: 'retention', hostId: host.id }); if (!plan.blocked && plan.ids?.length) await this.enqueue({ scope: 'cache', action: 'retention', hostId: host.id }, null, true); }
      catch { await this.scheduleFailure('cache', String(host.id)); }
    }
  }
  private async scheduleFailure(scope: string, hostId: string | null) {
    await this.pool.query("INSERT INTO image_cleanup_jobs(id,scope,host_id,automatic,state,payload,error_code) VALUES($1,$2,$3,true,'failed','{}','cleanup_failed')", [randomUUID(), scope, hostId]);
  }
  start() { if (!this.stopped) return () => this.stop(); this.stopped = false; const tick = async () => { try { await this.poll(); } catch { } if (!this.stopped) { this.timer = setTimeout(() => void tick(), 5000); this.timer.unref(); } }; void tick(); return () => this.stop(); }
  async stop() { this.stopped = true; clearTimeout(this.timer); await this.flight; }
}
