import type { Pool, PoolClient } from 'pg';
import type { User } from './auth.js';
import { recordAuditEvent } from './audit.js';
import { transaction } from './db.js';
import { ApiError } from './http-common.js';
import type { RegistryMaintenance, StoredImage } from './image-maintenance-client.js';
import { completeImageCheck } from './image-readiness.js';
import { planToken, validDigest } from './image-retention.js';
import { uiMessage } from './messages.js';
import { IMAGE_REPOSITORY, readRegistrySettings } from './registry.js';

type DB = Pick<PoolClient, 'query'>;
type Check = { checks?: Record<string, unknown> } | null;
type Revision = { package: string; tag: string; digest: string; built_at: Date; validation: Check;
  previous: string; previous_at: Date; previous_validation: Check };
type Profile = { id: string; name: string; image: string };
export type Rollback = { digest: string; builtAt: string; profiles: string[]; token: string };

// Only move profiles still bound to the published build. Other pins, running
// leases, persistent disks and the registry tag are deliberately independent.
export function rollbackOptions(repository: string, inventory: StoredImage[], revisions: Revision[], profiles: Profile[]) {
  const available = new Map(inventory.map(image => [image.digest, image]));
  const options = new Map<string, Rollback>();
  for (const row of revisions) {
    const current = available.get(row.digest), previous = available.get(row.previous);
    if (!current || !previous || row.digest === row.previous || !validDigest(row.previous) || !validDigest(row.digest)
      || current.package !== row.package || previous.package !== row.package || current.children.length || previous.children.length
      || !row.package.startsWith('system-images;') || !/^[\w][\w.-]{0,127}$/.test(row.tag)
      || !completeImageCheck(row.validation) || !completeImageCheck(row.previous_validation)
      || Object.keys(row.validation?.checks ?? {}).some(key => !row.previous_validation?.checks?.[key])
      || !(row.previous_at < row.built_at)) continue;
    const known = options.get(row.digest);
    const builtAt = row.previous_at.toISOString();
    if (known && known.builtAt >= builtAt) continue;
    const base = repository + ':' + row.tag;
    const linked = profiles.filter(p => p.image === base + '@' + row.digest || (p.image === base && current.tags.includes(row.tag)))
      .sort((a, b) => a.id.localeCompare(b.id));
    if (!linked.length) continue;
    const token = planToken('image-rollback', [repository, row.package, row.tag, row.digest, row.previous, builtAt,
      linked.map(p => [p.id, p.name, p.image])]);
    options.set(row.digest, { digest: row.previous, builtAt, profiles: linked.map(p => p.id), token });
  }
  return options;
}

export async function readRollbacks(db: DB, repository: string, inventory: StoredImage[], profiles: Profile[]) {
  const { rows } = await db.query<Revision>(
    `SELECT i.package, i.tag, i.digest, i.built_at, i.validation,
            r.digest AS previous, r.built_at AS previous_at, r.validation AS previous_validation
       FROM emulator_images i JOIN emulator_image_job_receipts r
         ON r.repository=i.repository AND r.package=i.package AND r.verified_tag=i.tag
      WHERE i.repository=$1 AND r.state='done' AND r.validation IS NOT NULL AND i.validation IS NOT NULL
        AND r.built_at<i.built_at AND r.digest<>i.digest
        AND NOT EXISTS (SELECT 1 FROM image_removals d WHERE d.repository=i.repository AND d.digest IN (i.digest,r.digest))
      ORDER BY r.built_at DESC, r.digest`, [repository]);
  return rollbackOptions(repository, inventory, rows, profiles);
}

const changed = () => new ApiError(409, 'changed', uiMessage('images.error.changed'));

export async function rollbackImage(pool: Pool, registry: RegistryMaintenance, input: unknown,
  authorize: () => Promise<Pick<User, 'id' | 'username'>>) {
  const { digest, token } = (input ?? {}) as Record<string, unknown>;
  if (!validDigest(digest) || typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)
    || Object.keys(input as object).some(key => key !== 'digest' && key !== 'token'))
    throw new ApiError(400, 'invalid', uiMessage('images.error.invalid'));
  return transaction(pool, async client => {
    await client.query("SET LOCAL lock_timeout='5s'");
    // Coordinate with standalone registry cleanup. No table lock while contacting the supervisor.
    if (!(await client.query('SELECT pg_try_advisory_xact_lock(649736218) AS acquired')).rows[0].acquired)
      throw new ApiError(409, 'busy', uiMessage('images.error.busy'));
    const settings = await readRegistrySettings(client);
    if (settings.mode !== 'builtin' || !settings.builtinAddress) throw changed();
    const inventory = await registry.inventory();
    if (inventory.maintenance) throw changed();
    // Build import locks the catalog before inserting profiles. Serialize with it
    // before acquiring the maintenance locks in the same order as cleanup.
    if (!(await client.query('SELECT pg_try_advisory_xact_lock(649736216) AS acquired')).rows[0].acquired) throw changed();
    await client.query('LOCK TABLE profiles,emulator_images IN SHARE ROW EXCLUSIVE MODE');
    await client.query('SELECT id FROM registry_settings WHERE id FOR SHARE');
    const fresh = await readRegistrySettings(client);
    if (fresh.mode !== settings.mode || fresh.builtinAddress !== settings.builtinAddress ||
      (await client.query("SELECT 1 FROM image_cleanup_jobs WHERE scope='registry' AND state IN ('queued','running') LIMIT 1")).rowCount)
      throw changed();
    const repository = settings.builtinAddress + '/' + IMAGE_REPOSITORY;
    const { rows } = await client.query<Profile>('SELECT id,name,image FROM profiles WHERE removed_at IS NULL');
    const plan = (await readRollbacks(client, repository, inventory.items, rows)).get(digest);
    if (!plan || plan.token !== token) throw changed();
    const actor = await authorize();
    const updated = await client.query<{ id: string }>(
      `UPDATE profiles SET image=split_part(image,'@',1) || '@' || $1 WHERE id=ANY($2::text[]) AND removed_at IS NULL RETURNING id`,
      [plan.digest, plan.profiles]);
    if (updated.rowCount !== plan.profiles.length) throw changed();
    await recordAuditEvent(client, { action: 'emulator_image.rolled_back', actor, targetType: 'emulator_image', targetId: plan.digest.slice(7) });
    for (const id of plan.profiles) await recordAuditEvent(client, { action: 'profile.image_updated', actor, targetType: 'profile', targetId: id });
    return { digest: plan.digest, updated: plan.profiles };
  });
}
