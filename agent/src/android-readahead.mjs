import { randomUUID } from 'node:crypto';

// Only the immutable SDK layers. No Android instance, keys, user volumes, or
// network. Limit both the amount read and the lifetime even if control exits.
const command = `set -eu
set -- /opt/android/system-images/*/*/*/system.img
if ! test -s "$1"; then set -- /opt/android/system-images/*/*/*/system.img.qcow2; fi
test "$#" = 1 && test -s "$1" && test ! -L "$1" || exit 1
# -no-window uses the headless binary when shipped. Warm at most one executable.
qemu=/opt/android/emulator/qemu/linux-x86_64/qemu-system-x86_64
for f in "$qemu-headless" "$qemu"; do
  if test ! -L "$f" && test -f "$f" && test -s "$f" && test -x "$f" && test -r "$f"; then
    head -c 268435456 "$f" > /dev/null
    break
  fi
done
for f in /opt/android/system-images/*/*/*/kernel-ranchu /opt/android/system-images/*/*/*/vendor.img; do
  if test -f "$f" && test ! -L "$f"; then head -c 268435456 "$f" > /dev/null; fi
done
head -c 5368709120 "$1" > /dev/null`;

const memory = 6144 * 1024 * 1024;

export function eligibleImage(image, prefixes, metadata) {
  const repository = image.split('@')[0];
  return prefixes.some(prefix => prefix && (repository === prefix || repository.startsWith(prefix + ':'))) &&
    /@sha256:[a-f0-9]{64}$/.test(image) && /^sha256:[a-f0-9]{64}$/.test(metadata.Id) &&
    metadata.Config?.Labels?.['remote-device-farm.contract'] === 'emulator-v1' &&
    metadata.Config.Labels['remote-device-farm.persistence'] === 'avd-v1' &&
    !Object.keys(metadata.Config.Volumes ?? {}).length;
}

export async function readAndroidImage(docker, validator, imageId, signal) {
  const identity = randomUUID();
  const name = 'rdf-read-ahead-' + identity;
  // Share the existing image-check identity and recovery path. An orphan is
  // cleaned up at control startup, never treated as a tenant session.
  const body = {
    Image: imageId, User: '65534:65534', Entrypoint: ['/usr/bin/timeout'],
    Cmd: ['-k', '3s', '180s', '/bin/sh', '-c', command],
    Env: ['NVIDIA_VISIBLE_DEVICES=void'], Healthcheck: { Test: ['NONE'] },
    Labels: { 'remote-device-farm.managed': 'true', 'remote-device-farm.agent': validator.agentId,
      'remote-device-farm.role': 'image-validation', 'remote-device-farm.image-check': identity,
      'remote-device-farm.read-ahead': 'true' },
    HostConfig: { NetworkMode: 'none', ReadonlyRootfs: true, CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges:true'], NanoCpus: 1e9, PidsLimit: 20,
      Memory: memory, MemorySwap: memory, LogConfig: { Type: 'none' } },
  };
  signal.throwIfAborted();
  let id;
  try {
    // Let create finish even on cancellation so cleanup knows the exact ID.
    const created = await docker.request('POST', '/containers/create?name=' + name, body, { timeoutMs: 30000 });
    id = created.Id;
    signal.throwIfAborted();
    await docker.request('POST', '/containers/' + id + '/start', undefined, { signal });
    const result = await docker.request('POST', '/containers/' + id + '/wait', undefined, { timeoutMs: 200000, signal });
    if (result?.StatusCode !== 0 || result.Error) throw new Error('android_image_read_failed');
  } finally {
    try { await validator.cleanup(id ?? name, identity); }
    catch (error) { error.code = 'image_check_cleanup'; throw error; }
  }
}
