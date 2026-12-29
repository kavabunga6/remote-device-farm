import { ApiError } from './api-request';
import { imageManagementApi, type RegistryInventory } from './image-management-api';
import type { BuildJob } from './images-api';

export function missingManifest(registry: RegistryInventory, jobs: BuildJob[]) {
  if (!registry.supported || !registry.repository || registry.maintenance) return false;
  const digests = new Set(registry.items.map(item => item.digest));
  return jobs.some(job => job.digest && typeof job.image === 'string' && job.image.startsWith(registry.repository + ':') && !digests.has(job.digest));
}

// A push may finish just before the registry reader can see its manifest. Only
// retry this read, never the build or the rest of the administration requests.
export async function registryAfterBuild(jobs: BuildJob[], signal: AbortSignal): Promise<RegistryInventory> {
  const delays = [600, 1800, 4500];
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try {
      const inventory = await imageManagementApi.registry(signal);
      if (attempt === delays.length || !missingManifest(inventory, jobs)) return inventory;
    } catch (error) {
      const transient = error instanceof ApiError ? error.status === 408 || error.status >= 500 : error instanceof TypeError;
      if (signal.aborted || !transient || attempt === delays.length) throw error;
    }
    await new Promise<void>((resolve, reject) => {
      const stop = () => { clearTimeout(timer); reject(signal.reason); };
      const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve(); }, delays[attempt]);
      signal.addEventListener('abort', stop, { once: true });
    });
  }
}
