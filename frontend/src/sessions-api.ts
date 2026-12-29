import type { AndroidDisplay } from '../../shared/android-hardware';
import { sessionCapabilities, type DeviceDescriptor, type DevicePlatform, type PhysicalDeviceKind as DeviceKind } from './generated/device-contract';
import type { Profile, SessionLaunchOptions } from './profiles-api';
import { apiRequest, jsonBody } from './api-request';

export type SessionStatus = 'starting' | 'running' | 'stopping' | 'stopped' | 'error';

export interface StartupProgress {
  stage: 'checking_image' | 'waiting_image' | 'downloading' | 'creating' | 'booting' | 'ready';
  currentBytes?: number;
  totalBytes?: number;
  percent?: number;
  updatedAt?: string;
}

export type DataAction = 'save' | 'discard';
export type DiskMode = 'temporary' | 'saved';

export type ResumeOptions = { quickBoot: true; snapshot?: never } | { snapshot: string; quickBoot?: never };

export interface SnapshotInventory {
  snapshots: string[];
  snapshotSizes?: Record<string, number>;
}

export interface SavedSession {
  proxyOnly?: true;
  storage?: {
    usedBytes: number;
    /** A subset of usedBytes, including Quick Boot. */
    snapshotBytes: number;
    quickBootBytes: number;
    snapshots?: Array<{ name: string; usedBytes: number }>;
    measuredAt: string;
  };
  quickBoot?: boolean;
  snapshots?: boolean;
  recovering?: boolean;
  display?: AndroidDisplay;
  diskMode?: DiskMode;
  id: string; name: string; profileName: string; profileId: string; hostId: string | null;
  model: string | null; persistent: boolean; requestId?: string | null; sessionId: string | null; adbAddress?: string;
  state: 'off' | 'queued' | 'starting' | 'running' | 'stopping' | 'deleting';
  queueState: string | null; errorCode: string | null;
}

export interface DeviceSession {
  snapshots?: boolean;
  /** Keep lifecycle state intact for safe stop while the node revalidates the lease. */
  recovering?: boolean;
  diskMode?: DiskMode;
  adbAddress?: string;
  deviceType?: Profile['deviceType'];
  platform?: DevicePlatform;
  sdkLevel?: number | null; osVersion?: string | null; capabilityReasons?: DeviceDescriptor['capabilityReasons'];
  /** Effective launch settings retained for recreating the same session. */
  launchOptions?: SessionLaunchOptions;
  gpuMode?: 'software' | 'nvidia';
  startupProgress?: StartupProgress | null;
  id: string;
  ownerId: string;
  ownerName?: string;
  hostId: string;
  hostName?: string;
  profileId: string;
  profileName?: string;
  adbKeyId?: string | null;
  deviceKind?: 'emulator' | DeviceKind;
  deviceId?: string | null;
  /** What the device can do; null/absent means everything (emulators). */
  capabilities?: string[] | null;
  status: SessionStatus;
  orientation?: 'portrait' | 'landscape';
  audioEnabled?: boolean;
  networkEnabled?: boolean;
  proxyStatusKnown?: boolean;
  createdAt: string;
  startedAt?: string | null;
  error?: string | null;
  adminAccess?: { username: string; at: string } | null;
  label?: string | null;
  lastActivityAt?: string;
  idleExpiresAt?: string | null;
  expiresAt?: string | null;
}

export type LogLevel = 'V' | 'D' | 'I' | 'W' | 'E' | 'F';

export interface LogEntry {
  ts: string;
  pid: number;
  tid: number;
  level: LogLevel;
  tag: string;
  message: string;
}

export interface LogCursor { since: string; skip: number }
export interface LogcatPage { entries: LogEntry[]; cursor: LogCursor | null }
export interface LogcatQuery { lines?: number; level?: LogLevel; buffers?: string[]; since?: string; skip?: number }

export interface DeviceInfo {
  collectedAt: string;
  device: { displayName?: string; manufacturer: string | null; brand: string | null; model: string | null; name: string | null; codename: string | null; hardware: string | null; board: string | null; abi: string | null; abis: string[]; serial: string | null };
  android: { release: string | null; sdk: number | null; securityPatch: string | null; buildId: string | null; incremental: string | null; buildType: string | null; tags: string | null; fingerprint: string | null; debuggable: boolean; rooted: boolean };
  display: { physical: { width: number; height: number } | null; override: { width: number; height: number } | null; density: number | null; overrideDensity: number | null };
  system: { kernel: string | null; uptimeSeconds: number | null; timezone: string | null; locale: string | null };
  memory: { totalKb: number | null; availableKb: number | null };
  storage: { totalKb: number | null; usedKb: number | null; availableKb: number | null } | null;
  battery: { level?: number | null; status?: string; acPowered?: boolean; usbPowered?: boolean } | null;
  network: { addresses: Array<{ interface: string; address: string }> };
  graphics: { openGl: string | null; egl: string | null; vulkan: string | null };
  chrome: string | null;
  apps: Array<{ package: string; versionCode: number | null }>;
  session: { id: string; hostName: string | null; createdAt: string; startedAt: string | null; orientation: string; networkEnabled: boolean; audioEnabled: boolean; proxyOnly?: true };
  profile: { id: string; name: string; image: string; androidVersion: string; cpu: number; memoryMb: number; guestMemoryMb: number | null; guestCores: number | null; diskGb: number; sdCardMb?: number | null; gpuMode: string; emulatorParams: string } | null;
}

type SessionPayload = Omit<DeviceSession, 'status'> & { state: DeviceSession['status'] | 'failed' };

function sessionFromPayload(session: SessionPayload): DeviceSession {
  return {
    ...session,
    capabilities: sessionCapabilities(session.deviceKind ?? 'emulator', session.capabilities),
    status: session.state === 'failed' ? 'error' : session.state,
  };
}

async function requestSession(path: string, options: RequestInit): Promise<DeviceSession> {
  const { session } = await apiRequest<{ session: SessionPayload }>(path, options);
  return sessionFromPayload(session);
}

export const sessionsApi = {
  savedSessions: (signal: AbortSignal) => apiRequest<{ ownerId?: string; devices: SavedSession[] }>('/virtual-devices', { signal }),
  resumeSession: (id: string, expectedRequestId: string | null, boot?: ResumeOptions) =>
    apiRequest<SavedSession>('/virtual-devices/' + encodeURIComponent(id) + '/start', {
      method: 'POST', body: jsonBody({ saveOnStop: true, expectedRequestId, ...boot }),
    }),
  snapshots: (id: string, signal: AbortSignal) =>
    apiRequest<SnapshotInventory>('/sessions/' + encodeURIComponent(id) + '/snapshots', { signal, timeoutMs: 35_000 }),
  updateSnapshot: (id: string, action: 'save' | 'delete', name: string) =>
    apiRequest<{ ok: boolean }>('/sessions/' + encodeURIComponent(id) + '/snapshots', {
      method: 'POST', body: jsonBody({ action, name }), timeoutMs: action === 'save' ? 140_000 : 65_000,
    }),
  cancelResume: (id: string, expectedRequestId: string) =>
    apiRequest<SavedSession>('/virtual-devices/' + encodeURIComponent(id) + '/stop', {
      method: 'POST', body: jsonBody({ expectedRequestId }),
    }),
  // An empty-card confirmation must never authorize disk deletion, even after a concurrent change.
  deleteSavedSession: (id: string, expectedRequestId: string | null, persistent: boolean) =>
    apiRequest<{ ok: boolean }>('/virtual-devices/' + encodeURIComponent(id), {
      method: 'DELETE', body: jsonBody({ ...(persistent ? { confirmId: id } : {}), expectedRequestId }), timeoutMs: 65_000,
    }),
  async sessions(): Promise<DeviceSession[]> {
    const { sessions } = await apiRequest<{ sessions: SessionPayload[] }>('/sessions');
    return sessions.map(sessionFromPayload);
  },
  async session(id: string, signal?: AbortSignal): Promise<DeviceSession> {
    return requestSession(`/sessions/${encodeURIComponent(id)}`, { signal });
  },
  async createSession(hostId: string, profileId: string, adbKeyId: string | null = null, gpuMode?: 'software' | 'nvidia', storage: { diskGb?: number; sdcardGb?: number } = {}, launchOptions?: SessionLaunchOptions): Promise<DeviceSession> {
    return requestSession('/sessions', { method: 'POST', body: jsonBody({ hostId, profileId, adbKeyId, gpuMode, ...storage, launchOptions, saveOnStop: true }) });
  },
  async rentDevice(hostId: string, deviceKind: DeviceKind, deviceId: string): Promise<DeviceSession> {
    return requestSession('/sessions', { method: 'POST', body: jsonBody({ hostId, deviceKind, deviceId }) });
  },
  releaseSession: (id: string, dataAction?: DataAction, expectedState?: 'starting') =>
    apiRequest<{ ok: boolean; released?: boolean }>(`/sessions/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: dataAction || expectedState ? { 'X-RDF-Session-Action': dataAction ?? 'cancel-start' } : undefined,
      body: dataAction ? jsonBody({ dataAction, confirmId: id }) : expectedState ? jsonBody({ expectedState }) : undefined,
    }),
  killSession: (id: string) => apiRequest<{ ok: boolean; released?: boolean }>(`/sessions/${encodeURIComponent(id)}/kill`, { method: 'POST' }),
  async rotate(id: string, orientation: 'portrait' | 'landscape'): Promise<DeviceSession> {
    return requestSession(`/sessions/${encodeURIComponent(id)}/rotate`, { method: 'POST', body: jsonBody({ orientation }) });
  },
  async setAudio(id: string, enabled: boolean): Promise<DeviceSession> {
    return requestSession(`/sessions/${encodeURIComponent(id)}/audio`, { method: 'POST', body: jsonBody({ enabled }) });
  },
  async setNetwork(id: string, enabled: boolean): Promise<DeviceSession> {
    return requestSession(`/sessions/${encodeURIComponent(id)}/network`, { method: 'POST', body: jsonBody({ enabled }) });
  },
  uploadFile: (id: string, file: File) => {
    const body = new FormData();
    body.append('file', file);
    return apiRequest<{ path?: string }>(`/sessions/${encodeURIComponent(id)}/files`, {
      method: 'POST', body, headers: { 'x-rdf-file-size': String(file.size) }, timeoutMs: 1_800_000,
    });
  },
  logcat: (id: string, query: LogcatQuery = {}) => {
    const params = new URLSearchParams();
    if (query.lines) params.set('lines', String(query.lines));
    if (query.level) params.set('level', query.level);
    if (query.buffers?.length) params.set('buffers', query.buffers.join(','));
    if (query.since) { params.set('since', query.since); params.set('skip', String(query.skip ?? 0)); }
    return apiRequest<LogcatPage>(`/sessions/${encodeURIComponent(id)}/logcat?${params}`);
  },
  keepAlive: async (id: string): Promise<DeviceSession> => {
    return requestSession(`/sessions/${encodeURIComponent(id)}/keepalive`, { method: 'POST' });
  },
  renameSession: async (id: string, label: string | null): Promise<DeviceSession> => {
    return requestSession(`/sessions/${encodeURIComponent(id)}`, { method: 'PATCH', body: jsonBody({ label }) });
  },
  clearLogcat: (id: string) => apiRequest<{ ok: boolean }>(`/sessions/${encodeURIComponent(id)}/logcat/clear`, { method: 'POST' }),
  deviceInfo: (id: string) => apiRequest<DeviceInfo>(`/sessions/${encodeURIComponent(id)}/device-info`),
  input: (id: string, payload: Record<string, unknown>) =>
    apiRequest<void>(`/sessions/${encodeURIComponent(id)}/input`, { method: 'POST', body: jsonBody({ type: 'input', ...payload }) }),
};
