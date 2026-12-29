import type { AndroidDisplay } from '../../shared/android-hardware';
import { apiRequest, jsonBody } from './api-request';

export interface SessionLaunchOptions {
  proxyOnly?: boolean;
  /** Request only. The session returns the lock flag, never this choice. */
  proxy?: import('./android-proxy').ProxyChoice;
  quickBoot?: true;
  snapshots?: true;
  /** Applied only to an explicit start from a saved disk. */
  snapshot?: string;
  display?: AndroidDisplay;
  /** Long edge in pixels. Omitted uses automatic sizing, zero requests native video. */
  streamMaxSize?: number;
  /** Legacy preset used by existing launch snapshots. */
  model?: string;
  /** Container limits for this launch; omitted inherits the profile. */
  cpu?: number;
  memoryMb?: number;
  /** Android resources; null keeps the image default, omitted inherits the profile. */
  guestCores?: number | null;
  guestMemoryMb?: number | null;
  /** Administrator only; also requires the agent policy to permit this. */
  privileged?: boolean;
  /** Android userdata size in GiB, not a quota for the Docker writable layer. */
  diskGb?: number;
  /** Omitted: image default; zero: no SD card; otherwise MiB. */
  sdCardMb?: number;
  /** Replaces the profile's extra emulator arguments; empty clears them. */
  emulatorParams?: string;
}

export type ProfileNetwork = 'direct' | 'offline' | { presetId: string };

export interface Profile {
  defaultNetwork?: ProfileNetwork;
  /** Server-verified recipe. Missing on older servers; never infer from an image name. */
  id: string;
  name: string;
  androidVersion?: string;
  image?: string;
  cpu?: number;
  memoryMb?: number;
  guestMemoryMb?: number | null;
  guestCores?: number | null;
  diskGb?: number;
  /** Upper bound a user may pick for the data partition (defaults to diskGb). */
  diskMaxGb?: number | null;
  sdcardGb?: number | null;
  sdcardMaxGb?: number | null;
  emulatorParams?: string;
  /** Only in administrator responses. */
  /** Variable names only: values are stored encrypted and never returned (null stands for "stored"). */
  containerEnv?: Record<string, string | null>;
  dockerOptions?: Record<string, unknown>;
  imageTag?: string | null;
  deviceType?: 'mobile' | 'tv' | 'wear' | 'automotive' | 'desktop' | null;
  recommended?: boolean;
  /** null inherits the farm default; the resolved flag is provided by the server. */
  allowLaunchOverrides?: boolean | null;
  launchOverridesAllowed?: boolean;
  imageFlavor?: 'aosp' | 'google_apis' | 'google_play' | null;
  enabled?: boolean;
  /** Descriptive image metadata, not emulator launch parameters. */
  apiLevel?: number | null;
  abi?: string | null;
  deviceModel?: string | null;
  displayDefaults?: AndroidDisplay;
  hardwareModels?: Array<{ id: string; form: 'phone'; resolution: string; density: number }>;
  resolution?: string | null;
}

export type ProfileInput = Required<Pick<Profile, 'id' | 'name' | 'androidVersion' | 'image' | 'cpu' | 'memoryMb' | 'guestMemoryMb' | 'guestCores' | 'diskGb' | 'emulatorParams'>> & Partial<Pick<Profile, 'defaultNetwork' | 'apiLevel' | 'abi' | 'deviceModel' | 'resolution' | 'imageFlavor' | 'deviceType' | 'imageTag' | 'recommended' | 'allowLaunchOverrides' | 'containerEnv' | 'dockerOptions' | 'diskMaxGb' | 'sdcardGb' | 'sdcardMaxGb'>>;

export type ProfileManifest = { version: number; profiles: unknown[] };
export interface ProfileImportResult {
  applied: boolean;
  issues: Array<{ path: string; message: string }>;
  results: Array<{ id: string; name: string; action: 'create' | 'update' | 'skip' | 'invalid'; issues: Array<{ path: string; message: string }>; warnings: string[] }>;
}

export const profilesApi = {
  async profiles(): Promise<Profile[]> {
    const result = await apiRequest<{ profiles: Profile[] }>('/profiles');
    return result.profiles;
  },
  async adminProfiles(): Promise<Profile[]> {
    const result = await apiRequest<{ profiles: Profile[] }>('/admin/profiles');
    return result.profiles;
  },
  launchSettings: () => apiRequest<{ allowLaunchOverrides: boolean }>('/admin/launch-settings'),
  updateLaunchSettings: (allowLaunchOverrides: boolean) => apiRequest<{ allowLaunchOverrides: boolean }>('/admin/launch-settings', { method: 'PATCH', body: jsonBody({ allowLaunchOverrides }) }),
  createProfile: (profile: ProfileInput) => apiRequest<{ profile: Profile }>('/admin/profiles', { method: 'POST', body: jsonBody(profile) }),
  updateProfile: (id: string, profile: Partial<ProfileInput> & { enabled?: boolean }) => apiRequest<{ profile: Profile }>(`/admin/profiles/${encodeURIComponent(id)}`, { method: 'PATCH', body: jsonBody(profile) }),
  disableProfile: (id: string) => apiRequest<void>(`/admin/profiles/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  exportProfiles: () => apiRequest<ProfileManifest>('/admin/profiles/export'),
  importProfiles: (manifest: unknown, options: { apply: boolean; update: boolean }) =>
    apiRequest<ProfileImportResult>('/admin/profiles/import', { method: 'POST', body: jsonBody({ manifest, ...options }) }),
  deleteProfile: (id: string) => apiRequest<void>(`/admin/profiles/${encodeURIComponent(id)}/permanent`, { method: 'DELETE' }),
};
