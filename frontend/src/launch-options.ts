import { ANDROID_DISPLAY_LIMITS, isAndroidDisplay, type AndroidDisplay } from '../../shared/android-hardware';
import { t } from './i18n';
import type { Profile, SessionLaunchOptions } from './api';

export const CONTAINER_OVERHEAD_MB = 1024;
export const LAUNCH_RESOURCE_LIMITS = {
  cpu: { min: 1, max: 16, get label() { return t('ui.8ae6d0b53b58'); } },
  memoryMb: { min: 1024, max: 65536, get label() { return t('ui.01e4c4609286'); } },
  guestCores: { min: 1, max: 16, get label() { return t('ui.849635da03ef'); } },
  guestMemoryMb: { min: 1024, max: 64512, get label() { return t('ui.43ec81e4a9a8'); } },
} as const;
export type LaunchResourceField = keyof typeof LAUNCH_RESOURCE_LIMITS;
const RESOURCE_FIELDS = Object.keys(LAUNCH_RESOURCE_LIMITS) as LaunchResourceField[];
export type DisplayField = keyof AndroidDisplay;
export type LaunchDraft = Partial<Record<DisplayField | 'streamMaxSize', string>> & { quickBoot?: boolean; snapshots?: boolean; model?: string; diskGb?: string; sdCardMb?: string; emulatorParams?: string; privileged?: boolean;
  cpu?: string; memoryMb?: string; guestCores?: string | null; guestMemoryMb?: string | null };
function resourceValueError(field: LaunchResourceField, value: unknown): string {
  const { min, max, label } = LAUNCH_RESOURCE_LIMITS[field];
  return Number.isInteger(value) && Number(value) >= min && Number(value) <= max ? '' : t('ui.76d12078828f', { p0: label, p1: min, p2: max });
}
/** The stored profile remains unchanged; null explicitly preserves an image's Android defaults. */
export function effectiveLaunchProfile<T extends Profile>(profile: T, options: SessionLaunchOptions = {}): T {
  const result = { ...profile };
  const hardware = options.model && profile.hardwareModels?.find(model => model.id === options.model);
  if (hardware) {
    result.deviceModel = hardware.id;
    result.resolution = hardware.resolution;
  }
  const display = options.display ?? (!options.model ? profile.displayDefaults : undefined);
  if (display) result.resolution = display.width + 'x' + display.height;
  for (const field of RESOURCE_FIELDS) if (options[field] !== undefined) Object.assign(result, { [field]: options[field] });
  return result;
}
/** Validate the requested resources against the effective container and the caller's profile allowance. */
export function launchResourceIssue(profile: Profile | undefined, options: SessionLaunchOptions = {}, canConfigureContainer = false): { field: LaunchResourceField | 'model' | DisplayField; error: string } | undefined {
  for (const field of RESOURCE_FIELDS) {
    const value = options[field];
    if (value === undefined || (value === null && (field === 'guestCores' || field === 'guestMemoryMb'))) continue;
    const error = resourceValueError(field, value);
    if (error) return { field, error };
  }
  if (!profile) return;
  if (options.display) {
    if (!profile.displayDefaults) return { field: 'width', error: t('display.incompatible') };
    if (options.model || !isAndroidDisplay(options.display)) return { field: 'width', error: t('display.invalid') };
  }
  if (options.model && !profile.hardwareModels?.some(model => model.id === options.model)) return { field: 'model', error: t('hardware.incompatible') };
  if (!canConfigureContainer) {
    if (options.cpu !== undefined && options.cpu > Number(profile.cpu)) return { field: 'cpu', error: t('ui.ceb6d7a6faf6', { p0: profile.cpu }) };
    if (options.memoryMb !== undefined && options.memoryMb > Number(profile.memoryMb)) return { field: 'memoryMb', error: t('ui.750f4c147132', { p0: profile.memoryMb }) };
  }
  const effective = effectiveLaunchProfile(profile, options);
  if (effective.guestCores != null) {
    const error = resourceValueError('guestCores', effective.guestCores);
    if (error) return { field: 'guestCores', error };
    if (effective.guestCores > Number(effective.cpu)) return {
      field: options.cpu !== undefined && options.guestCores === undefined ? 'cpu' : 'guestCores',
      error: t('ui.1ec51e7787ab'),
    };
  }
  if (effective.guestMemoryMb != null) {
    const error = resourceValueError('guestMemoryMb', effective.guestMemoryMb);
    if (error) return { field: 'guestMemoryMb', error };
    if (effective.guestMemoryMb > Number(effective.memoryMb) - CONTAINER_OVERHEAD_MB) return {
      field: options.memoryMb !== undefined && options.guestMemoryMb === undefined ? 'memoryMb' : 'guestMemoryMb',
      error: t('ui.f069004e5599'),
    };
  }
}

export function launchResourceError(profile: Profile | undefined, options: SessionLaunchOptions = {}, canConfigureContainer = false): string {
  return launchResourceIssue(profile, options, canConfigureContainer)?.error ?? '';
}

export function snapshotConflict(profile: Profile | undefined, draft: LaunchDraft): boolean {
  const params = draft.emulatorParams ?? profile?.emulatorParams ?? '';
  return Boolean(draft.privileged) || /(?:^|\s)-(?:no-snapshot(?:-load|-save)?|wipe-data|change-language|change-country)(?:\s|$)/.test(params);
}

const normalizeEmulatorParams = (value: string) => value.trim().replace(/\s+/g, ' ');

export const STREAM_MAX_SIZES = [0, 720, 960, 1280, 1600, 1920, 2400] as const;
export const DISPLAY_FIELDS = ['width', 'height', 'dpi'] as const;

export function streamSizeChanged(draft: LaunchDraft): boolean {
  return draft.streamMaxSize !== undefined && draft.streamMaxSize !== '';
}

export function displayChanged(defaults: AndroidDisplay | undefined, draft: LaunchDraft): boolean {
  return DISPLAY_FIELDS.some(field => draft[field] !== undefined && (!/^\d+$/.test(draft[field]) || Number(draft[field]) !== defaults?.[field]));
}

/** Reset becomes available only when the editable values differ from this profile. */
export function hasLaunchDraftChanges(profile: Profile | undefined, draft: LaunchDraft): boolean {
  if (!profile) return false;
  const resourcesChanged = RESOURCE_FIELDS.some(field => {
    const raw = draft[field];
    if (raw === undefined) return false;
    const baseline = profile[field] ?? null;
    return raw === null || raw === '' ? baseline !== null : Number(raw) !== baseline;
  });
  return draft.quickBoot === true || draft.snapshots === true || resourcesChanged || streamSizeChanged(draft) || displayChanged(profile.displayDefaults, draft) || draft.model !== undefined || draft.privileged === true || (draft.emulatorParams !== undefined &&
    normalizeEmulatorParams(draft.emulatorParams) !== normalizeEmulatorParams(profile.emulatorParams ?? ''));
}

export function parseLaunchDraft(draft: LaunchDraft, defaults?: AndroidDisplay): { options: SessionLaunchOptions; error: string; field?: keyof LaunchDraft } {
  const options: SessionLaunchOptions = {};
  if (draft.quickBoot) options.quickBoot = true;
  if (draft.snapshots) options.snapshots = true;
  if (displayChanged(defaults, draft)) {
    if (!defaults || draft.model) return { options, field: 'width', error: t('display.incompatible') };
    const display = { ...defaults };
    for (const field of DISPLAY_FIELDS) {
      const raw = draft[field];
      if (raw === undefined) continue;
      const { min, max } = ANDROID_DISPLAY_LIMITS[field];
      if (!/^\d+$/.test(raw) || Number(raw) < min || Number(raw) > max) {
        return { options, field, error: field === 'dpi' ? t('display.dpiInvalid') : t('display.sizeInvalid') };
      }
      display[field] = Number(raw);
    }
    options.display = display;
  }
  if (streamSizeChanged(draft)) {
    const size = STREAM_MAX_SIZES.find(value => String(value) === draft.streamMaxSize);
    if (size === undefined) return { options, field: 'streamMaxSize', error: t('display.streamInvalid') };
    options.streamMaxSize = size;
  }
  if (draft.model) options.model = draft.model;
  if (draft.privileged !== undefined) options.privileged = draft.privileged;
  for (const field of RESOURCE_FIELDS) {
    const raw = draft[field];
    if (raw === null && (field === 'guestCores' || field === 'guestMemoryMb')) { options[field] = null; continue; }
    if (raw == null || raw === '') continue;
    if (!/^\d+$/.test(raw)) return { options, field, error: t('ui.869520228ba5', { p0: LAUNCH_RESOURCE_LIMITS[field].label }) };
    const value = Number(raw), error = resourceValueError(field, value);
    if (error) return { options, field, error };
    options[field] = value;
  }
  for (const field of ['diskGb', 'sdCardMb'] as const) {
    const raw = draft[field];
    if (raw == null || raw === '') continue;
    if (!/^\d+$/.test(raw)) return { options, field, error: t('ui.74bf843cbcdb') };
    const value = Number(raw);
    if (field === 'diskGb' && (value < 2 || value > 128)) return { options, field, error: t('ui.30d64465d83f') };
    if (field === 'sdCardMb' && value !== 0 && (value < 128 || value > 32768)) return { options, field, error: t('ui.1494875d3ea7') };
    options[field] = value;
  }
  if (draft.emulatorParams !== undefined) {
    if (draft.emulatorParams.length > 500) return { options, field: 'emulatorParams', error: t('ui.122cf20817f8') };
    if (/[,،，、]/.test(draft.emulatorParams)) return { options, field: 'emulatorParams', error: t('launch.argumentCommas') };
    options.emulatorParams = normalizeEmulatorParams(draft.emulatorParams);
  }
  return { options, error: '' };
}
