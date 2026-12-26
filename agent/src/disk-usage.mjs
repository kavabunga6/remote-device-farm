import { validateVirtualDevice, verifiedDiskName } from './virtual-disk.mjs';
import { CID, READER, matchesReader, readerSpec, recoverDiskReaders } from './disk-reader.mjs';

const fail = () => { throw new Error('disk_usage_unavailable'); };

// No image pulls, writable volumes, Docker socket or network access. The image
// is the running control service's own immutable ID, never a request parameter.
export async function measureDisk(control, value, signal) {
  const { config: { agentId, selfContainerId }, docker } = control;
  const device = validateVirtualDevice(value);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(selfContainerId ?? '')) fail();
  const limit = AbortSignal.timeout(12_000);
  const options = { timeoutMs: 8000, signal: signal ? AbortSignal.any([signal, limit]) : limit };
  const bounded = { request: (method, path) => docker.request(method, path, undefined, options) };
  const name = await verifiedDiskName(bounded, agentId, device);
  const self = await docker.inspect(selfContainerId, options);
  const image = self?.Image;
  if (!/^sha256:[a-f0-9]{64}$/.test(image) || self.Config?.Labels?.[READER] !== '1') fail();
  const spec = readerSpec(image, agentId, name);
  options.signal.throwIfAborted();
  // Once creation starts, always collect the ID even if a writer preempts us.
  let Id;
  try {
    const created = await docker.request('POST', '/containers/create?name=rdf-usage-' + name, spec, { timeoutMs: 3000 });
    Id = created?.Id;
    if (!CID.test(Id)) fail();
  } catch (error) {
    await recoverDiskReaders(docker, agentId, name);
    throw error;
  }
  const path = '/containers/' + Id;
  try {
    options.signal.throwIfAborted();
    const detail = await docker.inspect(Id, options);
    if (!matchesReader(detail, agentId, Id, name) || detail.Image !== image) fail();
    // Reject a replaced, automatically recreated or multiply attached volume.
    await verifiedDiskName(bounded, agentId, device, Id);
    await docker.request('POST', path + '/start', undefined, options);
    const result = await docker.request('POST', path + '/wait?condition=not-running', undefined, options);
    if (result?.StatusCode !== 0 || result.Error?.Message) fail();
    const out = await docker.requestRaw('GET', path + '/logs?stdout=true&stderr=false', undefined,
      { ...options, maxBytes: 2048 });
    return { storage: JSON.parse(out.toString('utf8')) };
  } finally {
    try {
      await docker.request('DELETE', path + '?force=true&v=false', undefined, { timeoutMs: 3000 });
    } catch (error) {
      if (error.statusCode !== 404) await recoverDiskReaders(docker, agentId, name);
    }
  }
}
