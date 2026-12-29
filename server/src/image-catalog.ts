import type { Pool } from 'pg';
import { completeImageCheck } from './image-readiness.js';

type PublishedImage = {
  package: string; tag: string; digest: string; built_at: Date; size_mb: number | null; validation: unknown;
};
type Profile = { id: string; name: string; enabled: boolean; image: string };
type LinkedProfile = Omit<Profile, 'image'> & { current: boolean };

export async function catalogImages(db: Pick<Pool, 'query'>, repository: string | null, images: Record<string, unknown>[]) {
  const built = repository && images.length ? (await db.query<PublishedImage>(
    'SELECT package,tag,digest,built_at,size_mb,validation FROM emulator_images WHERE repository=$1', [repository])).rows : [];
  const profiles = built.length ? (await db.query<Profile>(
    `SELECT id,name,enabled,image FROM profiles WHERE removed_at IS NULL AND id NOT LIKE 'device-%'`)).rows : [];
  return linkCatalogImages(images, repository, built, profiles);
}

// Published packages are unique within a repository. A digest or tag can
// point at multiple packages, so keep all matching profiles in query order.
export function linkCatalogImages(images: Record<string, unknown>[], repository: string | null,
  built: PublishedImage[], profiles: Profile[]) {
  const byPackage = new Map(built.map(row => [row.package, row]));
  const byReference = new Map<string, PublishedImage[]>();
  const linked = new Map<string, LinkedProfile[]>();
  for (const row of built) {
    for (const key of [repository + ':' + row.tag, repository + '@' + row.digest]) {
      const bucket = byReference.get(key);
      if (bucket) bucket.push(row);
      else byReference.set(key, [row]);
    }
    linked.set(row.package, []);
  }
  for (const profile of profiles) {
    // An older pin on the same tag remains linked and offers an upgrade.
    // A digest-only pin must match exactly, even if the registry tag moved.
    const ref = profile.image;
    const at = ref.indexOf('@');
    const key = at < 0 || ref.startsWith(repository + '@') ? ref : ref.slice(0, at);
    for (const row of byReference.get(key) ?? []) {
      linked.get(row.package)!.push({
        id: profile.id, name: profile.name, enabled: profile.enabled === true,
        current: ref === repository + ':' + row.tag + '@' + row.digest || ref === repository + '@' + row.digest,
      });
    }
  }
  return images.map(image => {
    const row = typeof image.package === 'string' ? byPackage.get(image.package) : undefined;
    const matches = row ? linked.get(row.package)! : [];
    return {
      ...image, tag: row?.tag ?? image.tag, built: Boolean(row), digest: row?.digest ?? null,
      builtAt: row?.built_at ?? null, sizeMb: row?.size_mb ?? null, validated: completeImageCheck(row?.validation),
      profiles: matches, updateAvailable: matches.some(profile => !profile.current),
    };
  });
}
