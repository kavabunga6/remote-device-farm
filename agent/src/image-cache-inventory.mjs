import { farmCacheReference } from './generated/image-cache-references.mjs';
import { cacheRevision, tagRemoval, protectedImages } from './image-cache-protection.mjs';
import { diagnostic } from './diagnostics.mjs';
import { IMAGE_ID, confirmedAbsent, relatedParents } from './image-cache-parents.mjs';

export { IMAGE_ID };
const owned = image => image.Labels?.['remote-device-farm.contract'] === 'emulator-v1';
const filter = encodeURIComponent(JSON.stringify({ label: ['remote-device-farm.contract=emulator-v1'] }));
const imagesPath = all => '/images/json?all=' + all + '&filters=' + filter;

// Docker names are operator-controlled. Only report an allowlisted role from
// the launch labels, never guess from a substring of the name or image tag.
function containerWorkload(labels) {
  if (labels?.['remote-device-farm.managed'] !== 'true') return;
  const role = labels['remote-device-farm.role'];
  if (role === 'image-validation') return labels['remote-device-farm.read-ahead'] === 'true' ? 'read-ahead' : 'image-validation';
  if (!role && labels['remote-device-farm.session']) return 'emulator';
}

function indexContainers(containers) {
  const index = new Map();
  for (const { ImageID, Id, Names, Labels, State } of containers) {
    if (!index.has(ImageID)) index.set(ImageID, []);
    // Never return the command, mounts or arbitrary labels from a shared Docker host.
    const name = Names?.[0]?.replace(/^\//, '');
    const workload = containerWorkload(Labels);
    index.get(ImageID).push({
      id: Id, name: /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,254}$/.test(name ?? '') ? name : null,
      running: State === 'running', sharedXorg: Labels?.['remote-device-farm.role'] === 'shared-xorg',
      ...(workload && { workload }),
    });
  }
  return index;
}

export async function cacheInventory(docker, protectedRefs, signal, timeoutMs, includeParents) {
  const read = path => docker.request('GET', path, undefined, { signal, timeoutMs });
  // During a removal, get the image IDs and aliases last. Listing all containers
  // can be slow. Docker also refuses in-use images at DELETE time (force=false).
  const holders = () => read('/containers/json?all=true');
  const current = includeParents ? undefined : await holders();
  signal?.throwIfAborted();
  const visible = (await read(imagesPath(false))).filter(owned);
  signal?.throwIfAborted();
  const parents = async () => {
    if (!includeParents) return [];
    const related = await relatedParents(docker, visible, owned, signal, timeoutMs);
    signal?.throwIfAborted();
    return related ?? read(imagesPath(true));
  };
  // Keep the hidden parents separate for compatibility with older brokers.
  const [containers, all] = await Promise.all([
    current ?? holders(), parents(),
  ]);
  signal?.throwIfAborted();
  const byImage = indexContainers(containers);
  const protectedImage = protectedImages(protectedRefs);
  const describe = image => {
    if (!IMAGE_ID.test(image.Id)) throw new Error(diagnostic('image-cache.75ff22681a'));
    const tags = (image.RepoTags ?? []).filter(ref => ref !== '<none>:<none>');
    const digests = (image.RepoDigests ?? []).filter(ref => typeof ref === 'string');
    const aliases = [...tags, ...digests];
    const used = byImage.get(image.Id) ?? [];
    const pinned = protectedImage(image.Id, aliases);
    // Docker cannot remove a multi-tagged ID without forcing it. Show the
    // extra references and require separate confirmation for each tag.
    const extraRefs = aliases.some(ref => !farmCacheReference(ref))
      || new Set(tags.filter(ref => !ref.includes('@'))).size > 1;
    const item = {
      id: image.Id, tags, digests, sizeBytes: image.Size, package: image.Labels['remote-device-farm.system-image'] ?? null,
      ...(IMAGE_ID.test(image.ParentId) ? { parentId: image.ParentId } : {}),
      containers: used.map(entry => entry.id), ...(used.length ? { containerDetails: used } : {}),
      blockers: [...(used.length ? ['container'] : []), ...(pinned ? ['reference'] : []), ...(extraRefs ? ['foreignAlias'] : [])],
    };
    const removable = tagRemoval(item);
    if (removable) item.tagRemoval = removable;
    if (!item.blockers.length && aliases.length) item.removalRevision = cacheRevision(item);
    return item;
  };
  const ids = new Set(visible.map(image => image.Id));
  const hidden = all.filter(image => owned(image) && !ids.has(image.Id));
  return { items: visible.map(describe), intermediates: hidden.map(describe) };
}

export async function confirmCacheRemoval(docker, id, signal, timeoutMs) {
  signal?.throwIfAborted();
  if (await confirmedAbsent(docker, id, signal, timeoutMs)) return;
  signal?.throwIfAborted();
  const rows = await docker.request('GET', imagesPath(true), undefined, { signal, timeoutMs });
  if (!Array.isArray(rows) || rows.some(row => !IMAGE_ID.test(row?.Id) || row.Id === id)) throw new Error('image_cache_unconfirmed');
}
