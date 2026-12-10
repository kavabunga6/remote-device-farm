type GpuMode = 'software' | 'nvidia';

const LAST_LAUNCH_KEY = 'rdf.lastLaunch';

export function rememberLaunch(profileId: string, gpuMode: GpuMode) {
  try { localStorage.setItem(LAST_LAUNCH_KEY, JSON.stringify({ profileId, gpuMode })); } catch { /* storage may be unavailable */ }
}

export function lastLaunch(): { profileId?: string; gpuMode?: GpuMode } {
  try { const value = JSON.parse(localStorage.getItem(LAST_LAUNCH_KEY) || '{}'); return value && typeof value === 'object' ? value : {}; } catch { return {}; }
}
