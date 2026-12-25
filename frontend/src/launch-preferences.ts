type GpuMode = 'software' | 'nvidia';

const LAST_LAUNCH_KEY = 'rdf.lastLaunch';

// A software launch may simply mean every accelerated slot was busy.
// Store only a deliberate opt-out, independently of the most recent profile.
export function gpuOptedOut(userId: string): boolean {
  try { return localStorage.getItem('rdf.gpuOff:' + userId) === 'true'; } catch { return false; }
}

export function rememberGpuOptOut(userId: string, off: boolean) {
  try {
    if (off) localStorage.setItem('rdf.gpuOff:' + userId, 'true');
    else localStorage.removeItem('rdf.gpuOff:' + userId);
  } catch { /* The switch still works without browser storage. */ }
}

export function rememberLaunch(profileId: string, gpuMode: GpuMode) {
  try { localStorage.setItem(LAST_LAUNCH_KEY, JSON.stringify({ profileId, gpuMode })); } catch { /* storage may be unavailable */ }
}

export function lastLaunch(): { profileId?: string; gpuMode?: GpuMode } {
  try { const value = JSON.parse(localStorage.getItem(LAST_LAUNCH_KEY) || '{}'); return value && typeof value === 'object' ? value : {}; } catch { return {}; }
}
