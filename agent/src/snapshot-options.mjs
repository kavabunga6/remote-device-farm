// The contract requires an explicit request per launch. In particular a volume
// still containing an earlier Quick Boot image is not itself a request to use it.
export const SNAPSHOT_VERSION = 'avd-snapshots-v1';
export const SNAPSHOT_LABEL = 'remote-device-farm.snapshots';
export const SNAPSHOT_LIMIT = 5;
export const validSnapshotName = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(value);

export function snapshotOptions(profile) {
  const { quickBoot, snapshots, snapshot, virtualDevice } = profile;
  if (quickBoot === undefined && snapshots === undefined && snapshot === undefined) return {};
  if (profile.privileged || (quickBoot !== undefined && quickBoot !== true) || (snapshots !== undefined && snapshots !== true) ||
      (snapshot !== undefined && (!validSnapshotName(snapshot) || !snapshots || quickBoot || virtualDevice?.requireExisting !== true)) ||
      !virtualDevice || (profile.deviceType != null && profile.deviceType !== 'mobile') ||
      Object.keys(profile.containerEnv ?? {}).length ||
      /(?:^|\s)-(?:no-snapshot(?:-load|-save)?|wipe-data|change-language|change-country)(?:\s|$)/.test(profile.emulatorParams)) {
    throw new Error('snapshot_invalid');
  }
  return { ...(quickBoot && { quickBoot }), ...(snapshots && { snapshots }), ...(snapshot && { snapshot }) };
}

export function snapshotEnv(profile, image) {
  const { quickBoot, snapshots, snapshot } = snapshotOptions(profile);
  if (!quickBoot && !snapshots) return [];
  if (image.Config?.Labels?.[SNAPSHOT_LABEL] !== SNAPSHOT_VERSION) throw new Error('snapshot_unavailable');
  return [
    ...(quickBoot ? ['RDF_QUICK_BOOT=1'] : []),
    ...(snapshots ? ['RDF_SNAPSHOTS=1'] : []),
    ...(snapshot ? ['RDF_SNAPSHOT=' + snapshot] : []),
  ];
}

export function validateSnapshotCommand(params) {
  if (!params || typeof params !== 'object' || Array.isArray(params) ||
      (params.action === 'list' ? Object.keys(params).length !== 1 :
        !['save', 'delete'].includes(params.action) || Object.keys(params).length !== 2 || !validSnapshotName(params.name))) {
    throw new Error('snapshot_invalid');
  }
  return params;
}
