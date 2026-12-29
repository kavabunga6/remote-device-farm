import type { Host, Profile, SessionLaunchOptions } from './api';
import { getLocale, t } from './i18n';
import {
  effectiveLaunchProfile, hasLaunchDraftChanges, LAUNCH_RESOURCE_LIMITS, launchResourceIssue,
  parseLaunchDraft, snapshotConflict, type LaunchDraft,
} from './launch-options';
import { hostGpuBackend, launchCpuLimit, launchReadiness, type LaunchMode } from './launch-readiness';
import { profileEnvironment } from './profile-metadata';

export type StorageChoice = { profileId: string; diskGb: number; sdcardGb: number };
type LaunchInput = {
  selectedProfile?: Profile;
  hosts: Host[];
  hostId: string;
  draft: LaunchDraft;
  storageChoice: StorageChoice | null;
  gpuChoice: LaunchMode | 'auto';
  canConfigureContainer: boolean;
  allowOverrides: boolean;
  proxyOnly?: boolean;
};

const MIN_CARD_GB = 128 / 1024;

function planStorage(selectedProfile: Profile | undefined, storageChoice: StorageChoice | null) {
  const diskDefault = selectedProfile?.diskGb ?? 0;
  const diskMax = Math.max(diskDefault, selectedProfile?.diskMaxGb ?? diskDefault);
  const sdcardDefault = selectedProfile?.sdcardGb ?? 0;
  const sdcardMax = Math.max(sdcardDefault, selectedProfile?.sdcardMaxGb ?? sdcardDefault);
  const showStorage = Boolean(selectedProfile) && (diskMax > diskDefault || sdcardMax > 0);
  const ownChoice = showStorage && storageChoice?.profileId === selectedProfile?.id ? storageChoice : null;
  const diskGb = ownChoice?.diskGb ?? diskDefault;
  const sdcardGb = ownChoice?.sdcardGb ?? sdcardDefault;
  const diskMin = Math.min(2, diskDefault);
  const number = (value: number) => value.toLocaleString(getLocale(), { maximumFractionDigits: 10 });
  const diskError = showStorage && (!Number.isInteger(diskGb) || diskGb < diskMin || diskGb > diskMax)
    ? t('launch.diskSizeInvalid', { min: number(diskMin), max: number(diskMax) }) : '';
  const cardError = showStorage && sdcardGb !== 0 && (!Number.isInteger(sdcardGb * 1024) || sdcardGb < MIN_CARD_GB || sdcardGb > sdcardMax)
    ? t('launch.sdCardSizeInvalid', { min: number(MIN_CARD_GB), max: number(sdcardMax) }) : '';
  const changed = diskGb !== diskDefault || sdcardGb !== sdcardDefault;
  const options = ownChoice && !diskError && !cardError ? { diskGb, sdCardMb: sdcardGb * 1024 } : {};
  return {
    diskDefault, diskMin, diskMax, diskGb, sdcardGb, sdcardMax,
    showStorage, diskError, cardError, changed, options,
  };
}

function planHost(
  { hosts, hostId, gpuChoice, selectedProfile, canConfigureContainer }: LaunchInput,
  extraOptions: SessionLaunchOptions, memoryMb?: number,
) {
  const manualHost = hostId ? hosts.find(host => host.id === hostId) : undefined;
  const privilegedAllowed = hosts.some(host => (!hostId || host.id === hostId) && host.privilegedEmulatorsAllowed === true);
  const privilegedHint = privilegedAllowed ? t('ui.805f8cecc58e') : extraOptions.privileged ? t('ui.bfd5b7899496') : t('ui.7323446f47d6');
  const gpuReadiness = launchReadiness(selectedProfile, hosts, 'nvidia', hostId, extraOptions.privileged, extraOptions);
  const gpuMode = gpuChoice === 'auto' ? (gpuReadiness.state === 'ready' ? 'nvidia' : 'software') : gpuChoice;
  const readiness = gpuMode === 'nvidia' ? gpuReadiness
    : launchReadiness(selectedProfile, hosts, 'software', hostId, extraOptions.privileged, extraOptions);
  const blockingIssue = readiness.state === 'blocked' ? readiness.issues[0] : undefined;
  const selectedHost = readiness.state === 'ready' ? readiness.host : undefined;
  const slotLimitHost = manualHost ?? readiness.host;
  const nodeCpuLimit = launchCpuLimit(readiness, manualHost, memoryMb);
  const maxCpu = LAUNCH_RESOURCE_LIMITS.cpu.max;
  const cpuLimit = Math.min(nodeCpuLimit, canConfigureContainer ? maxCpu : selectedProfile?.cpu ?? maxCpu);
  const hasAlternativeHost = Boolean(hostId && readiness.state === 'blocked' &&
    launchReadiness(selectedProfile, hosts, gpuMode, '', extraOptions.privileged, extraOptions).state !== 'blocked');
  const gpuBackend = gpuReadiness.host ? hostGpuBackend(gpuReadiness.host) : null;
  const gpuHint = !selectedProfile ? t('ui.8dbe6ca9590c')
    : gpuReadiness.state === 'blocked' ? gpuReadiness.issues[0]?.message ?? t('ui.713b6272c135')
    : gpuReadiness.state === 'busy' ? t('ui.87142ea4a68e')
    : gpuMode === 'nvidia' ? (gpuBackend === 'gpu' ? t('ui.95a47a2e8021') : t('ui.dcc000ca42a8'))
    : t('images.disabled');
  const gpuSwitchDisabled = !selectedProfile || (gpuMode !== 'nvidia' && gpuReadiness.state === 'blocked');
  return {
    gpuMode, gpuHint, gpuBackend, gpuSwitchDisabled, privilegedAllowed, privilegedHint,
    readiness, blockingIssue, selectedHost, manualHost, hasAlternativeHost,
    slotLimitHost, nodeCpuLimit, cpuLimit,
  };
}

export function launchAccess({ selectedProfile, canConfigureContainer, allowOverrides }:
  Pick<LaunchInput, 'selectedProfile' | 'canConfigureContainer' | 'allowOverrides'>) {
  const canEditLaunch = Boolean(selectedProfile && (canConfigureContainer || (allowOverrides && selectedProfile.launchOverridesAllowed === true)));
  return { canEditLaunch, canEditScreen: canEditLaunch && !selectedProfile?.id.startsWith('device-') };
}

/** The immediate request and the queue must use exactly the same checked options. */
export function planLaunch(input: LaunchInput) {
  const { selectedProfile, hosts, hostId, draft, storageChoice, canConfigureContainer } = input;
  const { canEditLaunch, canEditScreen } = launchAccess(input);
  const displayDefaults = canEditScreen ? selectedProfile?.displayDefaults : undefined;
  const bootAllowed = canEditScreen && (!selectedProfile?.deviceType || selectedProfile.deviceType === 'mobile');
  const bootEnabled = Boolean(draft.quickBoot || draft.snapshots);
  const showBoot = bootAllowed && (bootEnabled || hosts.some(host => host.androidSnapshots));
  const bootUnavailable = !hosts.some(host => (!hostId || host.id === hostId) && host.androidSnapshots);
  const bootConflict = snapshotConflict(selectedProfile, draft);
  const bootError = canEditLaunch && bootEnabled && (!bootAllowed || bootConflict) ? t('boot.conflict') : '';
  const { options: extraOptions, error: draftError, field } = parseLaunchDraft(canEditLaunch ? draft : {}, displayDefaults);
  if (input.proxyOnly) extraOptions.proxyOnly = true;
  const argumentError = field === 'emulatorParams' ? draftError : '';
  const effectiveProfile = selectedProfile ? effectiveLaunchProfile(selectedProfile, extraOptions) : undefined;
  const environment = effectiveProfile ? profileEnvironment(effectiveProfile) : null;
  const host = planHost(input, extraOptions, effectiveProfile?.memoryMb);
  const storage = planStorage(selectedProfile, canEditLaunch ? storageChoice : null);
  const { diskError, cardError } = storage;
  const resourceIssue = launchResourceIssue(selectedProfile, extraOptions, canConfigureContainer) ??
    (canEditLaunch && effectiveProfile?.cpu != null && effectiveProfile.cpu > host.cpuLimit
      ? { field: 'cpu' as const, error: t('cpu.limit', { max: host.cpuLimit }) } : undefined);
  const invalidField = canEditLaunch && selectedProfile ? (
    diskError ? 'diskGb' : cardError ? 'sdCardMb' : draftError ? field : resourceIssue?.field
  ) : undefined;
  const profileIsolation = selectedProfile?.defaultNetwork && selectedProfile.defaultNetwork !== 'direct';
  const proxyError = input.proxyOnly && ((!canEditScreen && !profileIsolation) || extraOptions.privileged || bootEnabled) ? t('androidProxy.conflict') : '';
  const launchError = proxyError || diskError || cardError || draftError || resourceIssue?.error || bootError ||
    (extraOptions.privileged && !canConfigureContainer ? t('ui.ab4d9e952621') : '');
  const launchOptions: SessionLaunchOptions = launchError ? {} : { ...extraOptions, ...storage.options };
  const launchSettingsChanged = canEditLaunch && (hasLaunchDraftChanges(selectedProfile, draft) || storage.changed);
  return {
    canEditLaunch, canEditScreen, displayDefaults, showBoot, bootUnavailable, bootConflict,
    extraOptions, effectiveProfile, environment, argumentError, invalidField, launchError,
    launchOptions, launchSettingsChanged, host, storage,
  };
}

export type LaunchPlan = ReturnType<typeof planLaunch>;
