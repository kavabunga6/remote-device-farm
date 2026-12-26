export const READER = 'remote-device-farm.disk-usage-reader';
const HOST = 'remote-device-farm.agent';
export const CID = /^[a-f0-9]{64}$/;

export function readerSpec(image, agentId, name) {
  return {
    Image: image, User: '0:0', Tty: true,
    Entrypoint: ['/usr/bin/timeout', '-k', '1', '5', '/usr/local/bin/node'],
    Cmd: ['/app/src/disk-usage-reader.mjs'],
    Labels: { [READER]: name, [HOST]: agentId },
    HostConfig: {
      NetworkMode: 'none', ReadonlyRootfs: true, CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges'],
      Memory: 96 * 1024 ** 2, MemorySwap: 96 * 1024 ** 2, NanoCpus: 500_000_000, PidsLimit: 24,
      Mounts: [{ Type: 'volume', Source: name, Target: '/disk', ReadOnly: true, VolumeOptions: { NoCopy: true } }],
      LogConfig: { Type: 'json-file', Config: { 'max-size': '32k', 'max-file': '1' } },
    },
  };
}

export function matchesReader(detail, agent, id, name) {
  const mount = detail?.Mounts?.[0];
  if (!CID.test(id) || detail?.Id !== id || detail.Name !== '/rdf-usage-' + name ||
      detail.Config?.Labels?.[READER] !== name || detail.Config.Labels[HOST] !== agent ||
      detail.HostConfig?.NetworkMode !== 'none' || detail.Mounts?.length !== 1 ||
      mount?.Type !== 'volume' || mount.Name !== name || mount.RW !== false || mount.Destination !== '/disk') return false;
  const spec = readerSpec(detail.Image, agent, name);
  return detail.HostConfig.ReadonlyRootfs === true && !detail.HostConfig.Privileged &&
    JSON.stringify(detail.Config.Entrypoint) === JSON.stringify(spec.Entrypoint) &&
    JSON.stringify(detail.Config.Cmd) === JSON.stringify(spec.Cmd);
}

// Never treat a label alone as authority to remove a container. A reader
// occupying a disk after a lost reply must match this host, mount and command.
export async function reapDiskReader(docker, agentId, name, candidate) {
  const id = candidate?.Id;
  if (!CID.test(id) || candidate?.Labels?.[READER] !== name || candidate.Labels[HOST] !== agentId) return false;
  try {
    const detail = await docker.inspect(id, { timeoutMs: 3000 });
    if (!matchesReader(detail, agentId, id, name)) return false;
    await docker.request('DELETE', '/containers/' + id + '?force=true&v=false', undefined, { timeoutMs: 3000 });
  } catch (error) {
    // The writer still rechecks the full holder list, even after a concurrent removal.
    if (error.statusCode !== 404) throw error;
  }
  return true;
}

// At startup check the whole node. After an uncertain create/delete, check
// only the current reader while it still owns the measurement lock.
export async function recoverDiskReaders(docker, agentId, target) {
  const filters = encodeURIComponent(JSON.stringify({ label: [target ? READER + '=' + target : READER, HOST + '=' + agentId] }));
  const items = await docker.request('GET', '/containers/json?all=1&filters=' + filters, undefined, { timeoutMs: 3000 });
  for (const candidate of items) {
    const name = candidate?.Labels?.[READER];
    if (/^rdf-avd-[a-f0-9-]{36}$/.test(name) && (!target || target === name)) {
      await reapDiskReader(docker, agentId, name, candidate);
    }
  }
}
