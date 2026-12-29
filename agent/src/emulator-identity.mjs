import { createHash } from 'node:crypto';

// Assign the same test serial for the whole lifetime of a disk. Neither an
// owner id nor a reusable API identifier goes into an Android property.
export const IDENTITY_LABEL = 'remote-device-farm.avd-identity';
export const IDENTITY_VERSION = 'v1';
export const SETUP_LABEL = 'remote-device-farm.avd-setup';

// The container label describes this particular boot. A volume may already
// exist if Docker failed after allocating it but before Android ever ran.
export function markEmulatorBoot(body, profile, disk, serial) {
  const firstBoot = !disk || !disk.existing || (disk.supportsSetup && profile.virtualDevice.requireExisting === false);
  if (firstBoot) body.Labels[SETUP_LABEL] = IDENTITY_VERSION;
  if (serial) body.Labels[IDENTITY_LABEL] = IDENTITY_VERSION;
  return firstBoot;
}

export function recoveredIdentity(labels, sessionId, disk) {
  return {
    ...(labels?.[SETUP_LABEL] === IDENTITY_VERSION && { firstBoot: true }),
    ...(labels?.[IDENTITY_LABEL] === IDENTITY_VERSION && { androidSerial: emulatorSerial(disk?.id ?? sessionId) }),
  };
}

export function emulatorSerial(id) {
  if (typeof id !== 'string' || !id || id.length > 128) throw new Error('invalid_emulator_id');
  const suffix = createHash('sha256').update('rdf-avd-v1\0').update(id).digest('hex').slice(0, 16);
  return 'RDF' + suffix.toUpperCase();
}

export function assignEmulatorIdentity(body, sessionId, profile, contract, disk) {
  // A pre-upgrade disk must keep the original guest serial and snapshot arguments.
  if (disk && !disk.hasIdentity) return;
  const serial = emulatorSerial(disk ? profile.virtualDevice.id : sessionId);
  const options = profile.dockerOptions ?? {};
  // Generic launchers must explicitly support this option. Some SDK builds
  // abort when parsing it and only our updated launcher handles that case.
  if (!contract && !options.farmFlags?.includes('android-serialno')) return;
  const key = (contract ? 'RDF_EXTRA_ARGS' : options.emulatorParamsEnv ?? 'EMULATOR_PARAMS') + '=';
  const index = body.Env.findIndex(value => value.startsWith(key));
  if (index < 0 || index !== body.Env.findLastIndex(value => value.startsWith(key))) throw new Error('invalid_emulator_id');
  const flags = body.Env[index].slice(key.length);
  if (/(?:^|\s)--?android[-_]serialno(?:[\s=]|$)/i.test(flags)) throw new Error('invalid_emulator_id');
  body.Env[index] = key + ['-android-serialno', serial, flags].filter(Boolean).join(' ');
  return serial;
}
