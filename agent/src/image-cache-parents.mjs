// The daemon can have thousands of unrelated build layers. Walk only the
// missing ancestors of visible farm images, with a bound on work and fan-out.
const MAX_PARENTS = 32;
const PARALLEL = 4;
const PROBE_BUDGET_MS = 4_000;
const missing = Symbol('missing image');
export const IMAGE_ID = /^sha256:[a-f0-9]{64}$/;

async function inspect(docker, id, signal, timeoutMs) {
  try {
    return await docker.request('GET', '/images/' + encodeURIComponent(id) + '/json?manifests=true',
      undefined, { signal, timeoutMs });
  } catch (error) {
    signal?.throwIfAborted();
    // A proxy 404, a missing API route or a different ID proves nothing.
    if (error.statusCode === 404 && error.message === 'No such image: ' + id) return missing;
    throw error;
  }
}

export async function confirmedAbsent(docker, id, signal, timeoutMs) {
  if (!docker.supportsImageManifests || !IMAGE_ID.test(id)) return false;
  const image = await inspect(docker, id, signal, timeoutMs);
  signal?.throwIfAborted();
  if (image !== missing) throw new Error('image_cache_unconfirmed');
  return true;
}

function parentSummary(row, id) {
  // Inspect.Size may describe only compressed content. Never mix that value
  // with list.Size when computing per-layer differences or retention limits.
  const manifests = row?.Manifests;
  const size = Array.isArray(manifests) && manifests.length === 1 ? manifests[0]?.Size?.Total : undefined;
  if (row?.Id !== id || !row.Config?.Labels || !Number.isSafeInteger(size) || size <= 0 ||
      (row.Parent && !IMAGE_ID.test(row.Parent)) || row.Parent === id ||
      !Array.isArray(row.RepoTags) || !Array.isArray(row.RepoDigests) ||
      row.RepoTags.length || row.RepoDigests.length) return undefined;
  return { Id: id, ParentId: row.Parent, Labels: row.Config.Labels, Size: size, RepoTags: [], RepoDigests: [] };
}

// undefined requests the compatibility scan. Never return a partial graph
// when a daemon lacks manifest sizes, the response is ambiguous or a read fails.
export async function relatedParents(docker, visible, owned, signal, timeoutMs) {
  const seen = new Set(visible.map(row => row.Id));
  const queue = [];
  function discover(id) {
    if (!IMAGE_ID.test(id) || seen.has(id)) return;
    seen.add(id);
    queue.push(id);
  }
  for (const row of visible) discover(row.ParentId);
  if (!queue.length) return [];
  if (!docker.supportsImageManifests) return undefined;

  const parents = [];
  const deadline = AbortSignal.timeout(Math.min(timeoutMs, PROBE_BUDGET_MS));
  const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
  for (let start = 0; start < queue.length;) {
    if (queue.length > MAX_PARENTS || deadline.aborted) return undefined;
    const batch = queue.slice(start, start + PARALLEL);
    start += batch.length;
    const responses = await Promise.allSettled(batch.map(id => inspect(docker, id, combined, timeoutMs)));
    signal?.throwIfAborted();
    for (const [i, response] of responses.entries()) {
      if (response.status !== 'fulfilled') return undefined;
      if (response.value === missing) continue;
      const parent = parentSummary(response.value, batch[i]);
      if (!parent) return undefined;
      if (!owned(parent)) continue;
      parents.push(parent);
      discover(parent.ParentId);
    }
  }
  return parents;
}
