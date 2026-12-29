import { IDENTITY_LABEL, IDENTITY_VERSION, SETUP_LABEL } from './emulator-identity.mjs';
import { RADIO_LABEL, RADIO_VERSION, supportsEmulatorRadios } from './emulator-radios.mjs';
import { reapDiskReader } from './disk-reader.mjs';
import { snapshotEnv, SNAPSHOT_LABEL, SNAPSHOT_VERSION } from './snapshot-options.mjs';

// An AVD belongs to a virtual device, never to the session that happens to mount it.
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const DIGEST = /^sha256:[a-f0-9]{64}$/;
const PREFIX = 'remote-device-farm.';
const DEVICE = PREFIX + 'virtual-device';
const OWNER = PREFIX + 'owner';
const DIGEST_LABEL = PREFIX + 'image-digest';
const MOUNT = '/rdf-data';
export const DISK_VERSION = 'avd-v1';

export function validateVirtualDevice(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !['id', 'ownerId', 'imageDigest', 'requireExisting'].includes(key)) ||
      typeof value.id !== 'string' || !UUID.test(value.id) ||
      typeof value.ownerId !== 'string' || !UUID.test(value.ownerId) ||
      typeof value.imageDigest !== 'string' || !DIGEST.test(value.imageDigest) ||
      (value.requireExisting !== undefined && typeof value.requireExisting !== 'boolean')) {
    throw new Error('virtual_device_invalid');
  }
  return { ...value };
}

export function sameDisk(left, right) {
  return left?.id === right?.id && left?.ownerId === right?.ownerId && left?.imageDigest === right?.imageDigest;
}

export function validateDiskProfile(profile, trustedPrefixes) {
  const device = validateVirtualDevice(profile.virtualDevice);
  if (!trustedPrefixes.some(prefix => prefix && profile.image === prefix + '@' + device.imageDigest)) {
    throw new Error('virtual_device_untrusted_image');
  }
  // Extra shell startup files, Android paths and wipe flags must never affect a mounted disk.
  if (Object.keys(profile.containerEnv ?? {}).length || profile.emulatorParams?.split(/\s+/).includes('-wipe-data')) {
    throw new Error('virtual_device_unsafe_profile');
  }
  return device;
}

export function validateDiskDeletion({ virtualDevice, confirmId }) {
  const device = validateVirtualDevice(virtualDevice);
  if (confirmId !== device.id) throw new Error('virtual_device_confirmation_required');
  return device;
}

function diskInfo(device, agentId) {
  const name = 'rdf-avd-' + device.id;
  const labels = {
    [PREFIX + 'managed']: 'true', [PREFIX + 'agent']: agentId, [PREFIX + 'role']: DISK_VERSION,
    [DEVICE]: device.id, [OWNER]: device.ownerId, [DIGEST_LABEL]: device.imageDigest,
  };
  return { name, labels };
}

function matches(labels, expected) {
  return Object.entries(expected).every(([key, value]) => labels?.[key] === value);
}

async function inspectVolume(docker, disk) {
  let volume;
  try { volume = await docker.request('GET', '/volumes/' + disk.name); }
  catch (error) {
    if (error.statusCode === 404) return false;
    throw error;
  }
  if (volume?.Name !== disk.name || volume.Driver !== 'local' || volume.Scope !== 'local' ||
      Object.keys(volume.Options ?? {}).length || !matches(volume.Labels, disk.labels)) {
    throw new Error('virtual_device_volume_mismatch');
  }
  return volume;
}

// A writer name serializes our own starts. Docker also allows arbitrary
// attachments under other names, so check the real holders before exposing ADB.
async function assertHolders(docker, disk, writerId, recoverReader = false) {
  const filters = encodeURIComponent(JSON.stringify({ volume: [disk.name] }));
  const containers = await docker.request('GET', '/containers/json?all=1&filters=' + filters);
  if (!Array.isArray(containers) || (writerId && !containers.some(c => c?.Id === writerId))) {
    throw new Error('virtual_device_disk_busy');
  }
  const expected = writerId ? 1 : 0;
  if (containers.length === expected) return;
  // A timed-out create may finish after the reader's own cleanup pass. Only
  // a writer or delete may reclaim a lone extra reader, never another reader.
  if (recoverReader && containers.length === expected + 1) {
    const extra = containers.find(c => c?.Id !== writerId);
    if (await reapDiskReader(docker, disk.labels[PREFIX + 'agent'], disk.name, extra)) {
      if (!await inspectVolume(docker, disk)) throw new Error('virtual_device_volume_missing');
      return assertHolders(docker, disk, writerId);
    }
  }
  throw new Error('virtual_device_disk_busy');
}

export async function verifiedDiskName(docker, agentId, device, holder) {
  const disk = diskInfo(validateVirtualDevice(device), agentId);
  if (!await inspectVolume(docker, disk)) throw new Error('virtual_device_volume_missing');
  await assertHolders(docker, disk, holder);
  return disk.name;
}

export async function prepareDisk(docker, agentId, profile, image, body) {
  const device = validateVirtualDevice(profile.virtualDevice);
  if (image.Config?.Labels?.[PREFIX + 'contract'] !== 'emulator-v1' ||
      image.Config.Labels[PREFIX + 'persistence'] !== DISK_VERSION ||
      !profile.image.endsWith('@' + device.imageDigest) || !image.RepoDigests?.includes(profile.image) ||
      !DIGEST.test(image.Id)) throw new Error('virtual_device_image_incompatible');
  const flags = snapshotEnv(profile, image);
  const disk = diskInfo(device, agentId);
  let volume = await inspectVolume(docker, disk);
  const existing = Boolean(volume);
  if (!existing) {
    if (device.requireExisting) throw new Error('virtual_device_volume_missing');
    await docker.request('POST', '/volumes/create', {
      Name: disk.name, Driver: 'local', Labels: {
        // A failed create can leave an empty disk even with an older launcher
        // that cannot accept a serial. Remember it is eligible for first setup.
        ...disk.labels, [SETUP_LABEL]: IDENTITY_VERSION,
        ...(supportsEmulatorRadios(image) && { [IDENTITY_LABEL]: IDENTITY_VERSION, [RADIO_LABEL]: RADIO_VERSION }),
      },
    });
    // Docker can return an already-existing volume on a concurrent create.
    volume = await inspectVolume(docker, disk);
    if (!volume) throw new Error('virtual_device_volume_missing');
  }
  const identity = volume.Labels[IDENTITY_LABEL];
  if (identity !== undefined && identity !== IDENTITY_VERSION) throw new Error('virtual_device_volume_mismatch');
  const setup = volume.Labels[SETUP_LABEL];
  if (setup !== undefined && setup !== IDENTITY_VERSION) throw new Error('virtual_device_volume_mismatch');
  const radio = volume.Labels[RADIO_LABEL];
  if (radio !== undefined && (radio !== RADIO_VERSION || !identity || !supportsEmulatorRadios(image))) {
    throw new Error('virtual_device_volume_mismatch');
  }
  await assertHolders(docker, disk, undefined, true);
  body.Image = image.Id;
  Object.assign(body.Labels, disk.labels);
  body.Env.push(...flags, 'RDF_PERSISTENCE=' + DISK_VERSION, 'RDF_REQUIRE_EXISTING=' + (device.requireExisting ? '1' : '0'));
  (body.HostConfig.Mounts ??= []).push({ Type: 'volume', Source: disk.name, Target: MOUNT, VolumeOptions: { NoCopy: true } });
  // Docker reserves this name atomically, even across control-process restarts.
  return { containerName: 'rdf-writer-' + device.id, existing, hasIdentity: identity === IDENTITY_VERSION,
    hasRadios: radio === RADIO_VERSION, supportsSetup: setup === IDENTITY_VERSION || identity === IDENTITY_VERSION };
}

export function persistentContainer(detail) {
  return Object.hasOwn(detail.Config?.Labels ?? {}, DEVICE);
}

// Run before the first instruction and on recovery. A changed or auto-created mount is unsafe.
export async function verifyDisk(docker, detail, agentId, expected, trustedPrefixes = []) {
  const labels = detail.Config?.Labels;
  const device = validateVirtualDevice(expected ??
    { id: labels?.[DEVICE], ownerId: labels?.[OWNER], imageDigest: labels?.[DIGEST_LABEL] });
  const disk = diskInfo(device, agentId);
  const mounts = detail.Mounts?.filter(item => item.Destination === MOUNT || item.Name === disk.name);
  const mount = mounts?.[0];
  if (!detail.Id || !matches(labels, disk.labels) || detail.Name !== '/rdf-writer-' + device.id ||
      mounts?.length !== 1 || mount.Destination !== MOUNT || mount.Type !== 'volume' ||
      mount.Name !== disk.name || mount.RW !== true || !await inspectVolume(docker, disk)) {
    throw new Error('virtual_device_mount_mismatch');
  }
  // Body.Image is pinned to the content ID. Independently validate the
  // manifest in the trusted registry after a control-process restart.
  if (!DIGEST.test(detail.Image) || detail.Config.Image !== detail.Image) throw new Error('virtual_device_image_incompatible');
  const image = await docker.request('GET', '/images/' + encodeURIComponent(detail.Image) + '/json');
  if (image?.Id !== detail.Image || image.Config?.Labels?.[PREFIX + 'contract'] !== 'emulator-v1' ||
      image.Config.Labels[PREFIX + 'persistence'] !== DISK_VERSION ||
      !trustedPrefixes.some(repo => repo && image.RepoDigests?.includes(repo + '@' + device.imageDigest))) {
    throw new Error('virtual_device_image_incompatible');
  }
  if (detail.Config.Env?.some(item => /^RDF_(QUICK_BOOT|SNAPSHOTS?)=/.test(item)) &&
      image.Config.Labels[SNAPSHOT_LABEL] !== SNAPSHOT_VERSION) throw new Error('snapshot_unavailable');
  await assertHolders(docker, disk, detail.Id, true);
  return { id: device.id, ownerId: device.ownerId, imageDigest: device.imageDigest };
}

export async function deleteDisk(docker, agentId, request) {
  const disk = diskInfo(validateDiskDeletion(request), agentId);
  if (await inspectVolume(docker, disk)) {
    await assertHolders(docker, disk, undefined, true);
    // Never force removal. Docker refuses the mutation if a container attached meanwhile.
    await docker.request('DELETE', '/volumes/' + disk.name);
    if (await inspectVolume(docker, disk)) throw new Error('virtual_device_delete_unconfirmed');
  }
  return { deleted: true };
}

export async function stopWriter(docker, id, timeoutMs) {
  // Unlike Docker stop with a deadline, explicit TERM + wait never escalates to SIGKILL.
  // Leave the container, network and reservation for reconciliation on timeout.
  const deadline = Date.now() + timeoutMs;
  await docker.request('POST', '/containers/' + id + '/kill?signal=SIGTERM', undefined, { timeoutMs });
  const remaining = Math.min(timeoutMs, deadline - Date.now());
  if (remaining <= 0) throw new Error('virtual_device_shutdown_unconfirmed');
  const result = await docker.request('POST', '/containers/' + id + '/wait?condition=not-running', undefined, { timeoutMs: remaining });
  if (!Number.isInteger(result?.StatusCode) || result.Error?.Message) throw new Error('virtual_device_shutdown_unconfirmed');
}
