import { diagnostic } from './diagnostics.mjs';
import { mobileForm } from './generated/android-hardware.mjs';
import { CONTRACT_ADB_OPTIONS, CONTRACT_NVIDIA_ENV } from './docker-emulator-config.mjs';
import { assignEmulatorIdentity } from './emulator-identity.mjs';
import { configureEmulatorRadios, supportsEmulatorRadios, validateRadioEnvironment } from './emulator-radios.mjs';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { redactDiagnostic } from './session-diagnostics.mjs';

export const IMAGE_CHECK_VERSION = 1;
export class ImageCheckDeferred extends Error { constructor() { super('Image check yielded to a user session'); this.code = 'image_check_deferred'; } }
const missing = error => error?.statusCode != null ? error.statusCode === 404
  : /^(?:404$|no such (?:container|network)\b|network \S+ not found$)/i.test(String(error?.message));
const label = 'remote-device-farm.image-check';
// Docker can unpack a freshly imported multi-GB image on the first create.
// Neither unpacking nor container startup consumes the Android boot budget.
const CREATE_MS = 15 * 60_000;
const START_MS = 5 * 60_000;

async function checkPost(docker, path, body, signal, timeoutMs, code) {
  signal?.throwIfAborted();
  try {
    return await docker.request('POST', path, body, { signal, timeoutMs });
  } catch (error) {
    signal?.throwIfAborted();
    if (error.message !== diagnostic('docker.41e03f9255') && error.code !== 'ETIMEDOUT') throw error;
    throw Object.assign(new Error(code, { cause: error }), { code });
  }
}

export function imageCheckResult(output) {
  const line = String(output).split(/\r?\n/).findLast(line => line.startsWith('RDF_VALIDATION '));
  let result;
  try { result = line && JSON.parse(line.slice('RDF_VALIDATION '.length)); } catch { /* Fail closed below. */ }
  if (result?.version !== IMAGE_CHECK_VERSION || ['bootCompleted', 'adbSecure', 'unauthorizedAdb', 'rendererVerified', 'deviceVerified', 'resourcesVerified'].some(key => result[key] !== true)) {
    const errors = String(output).split(/\r?\n/).filter(line => /image.validation:|ADB authentication gate:|rdf-emulator:.*(?:exited|missing|must)/.test(line));
    const error = new Error(diagnostic('emulator-image-validation.6a15ada84f', { p0: redactDiagnostic(errors.slice(-5).join(' | ') || 'no complete validation result').slice(0, 1500) }));
    error.code = 'image_invalid'; throw error;
  }
  return result;
}

export class EmulatorImageValidator {
  constructor({ docker, agentId, nvidiaXorgModuleDir = null, driDevice = null, timeoutMs = 11 * 60_000 }) {
    Object.assign(this, { docker, agentId, nvidiaXorgModuleDir, driDevice, timeoutMs });
  }

  async cleanup(id, identity) {
    let details;
    try { details = await this.docker.inspect(id); } catch (error) { if (missing(error)) return false; throw error; }
    const labels = details.Config?.Labels || {};
    if (labels[label] !== identity || labels['remote-device-farm.agent'] !== this.agentId || labels['remote-device-farm.role'] !== 'image-validation') {
      throw new Error(diagnostic('emulator-image-validation.d75125277b'));
    }
    const immutableId = details.Id;
    try { await this.docker.request('DELETE', `/containers/${immutableId}?force=1&v=1`, undefined, { timeoutMs: 90_000 }); }
    catch (error) {
      if (missing(error)) return true;
      if (!/timeout|timed out|already.*(?:remov|progress)/i.test(error.message)) throw error;
      const deadline = Date.now() + 90_000;
      while (Date.now() < deadline) {
        try { await this.docker.inspect(immutableId); } catch (error) { if (missing(error)) return true; throw error; }
        await delay(250);
      }
      throw new Error(diagnostic('emulator-image-validation.a05e82a682'));
    }
    try { await this.docker.inspect(immutableId); } catch (error) { if (missing(error)) return true; throw error; }
    throw new Error(diagnostic('emulator-image-validation.1400d9df7b'));
  }

  // An aborted create may continue in dockerd after the first inspect returns
  // 404. Never start or recreate it. Recheck only this UUID and its owner,
  // without holding up user sessions. Startup recovery covers agent restarts.
  async reconcileLateCreate(name, identity, wait = delay) {
    for (const ms of [1000, 5000, 30_000, 120_000, CREATE_MS]) {
      await wait(ms, undefined, { ref: false });
      try {
        if (await this.cleanup(name, identity)) return;
      } catch (error) {
        const transient = error.statusCode >= 500 || ['ECONNRESET', 'ETIMEDOUT', 'EPIPE'].includes(error.code)
          || error.message === diagnostic('docker.41e03f9255');
        if (!transient || ms === CREATE_MS) throw error;
      }
    }
  }

  async cleanupNetwork(id, identity) {
    let network;
    try { network = await this.docker.request('GET', '/networks/' + encodeURIComponent(id)); }
    catch(error) { if(missing(error))return; throw error; }
    if(network.Labels?.[label]!==identity || network.Labels?.['remote-device-farm.agent']!==this.agentId || network.Labels?.['remote-device-farm.role']!=='image-validation')throw new Error(diagnostic('emulator-image-validation.70de94c15e'));
    if(Object.keys(network.Containers??{}).length)throw new Error(diagnostic('emulator-image-validation.40c9870008'));
    await this.docker.request('DELETE','/networks/'+network.Id);
  }

  async recover() {
    const containers = await this.docker.listManaged(this.agentId);
    for (const item of containers) {
      if (item.Labels?.['remote-device-farm.role'] === 'image-validation' && /^[0-9a-f-]{36}$/.test(item.Labels[label] || '')) {
        await this.cleanup(item.Id, item.Labels[label]);
      }
    }
    const filters = encodeURIComponent(JSON.stringify({label:['remote-device-farm.agent='+this.agentId,'remote-device-farm.role=image-validation']}));
    for(const network of await this.docker.request('GET','/networks?filters='+filters)) {
      if(/^[0-9a-f-]{36}$/.test(network.Labels?.[label]??''))await this.cleanupNetwork(network.Id,network.Labels[label]);
    }
  }

  async run(image, { entry, profile, mode = 'off', signal, onLine = () => {} } = {}) {
    signal?.throwIfAborted();
    const metadata = await this.docker.request('GET', `/images/${encodeURIComponent(image)}/json`, undefined, { signal });
    if (metadata.Config?.Labels?.['remote-device-farm.contract'] !== 'emulator-v1' || metadata.Config?.Labels?.['remote-device-farm.system-image'] !== entry.package) {
      const error = new Error(diagnostic('emulator-image-validation.9fc045ace8')); error.code='image_invalid'; throw error;
    }
    const identity = randomUUID(), name = 'rdf-image-check-' + identity, networkName = name + '-net';
    const script = await readFile(new URL('./verify-emulator-image.sh', import.meta.url), 'utf8');
    const small = entry.device === 'wear' || entry.api <= 25;
    const resources=profile?.resources;
    const memoryMb=resources?.memoryMb ?? (small?4096:6144);
    const screen=profile?.android?.resolution;
    const device = entry.device === 'phone' ? mobileForm(profile?.android?.deviceModel, screen) : entry.device;
    const body = {
      Image: metadata.Id, Entrypoint: ['/bin/bash'], Cmd: ['-c', script], Tty: true,
      Env: [`RDF_EXTRA_ARGS=${CONTRACT_ADB_OPTIONS}`, `RDF_DEVICE=${device}`, `RDF_GPU=${mode}`, `RDF_RAM_MB=${resources?.guestMemoryMb??(small?2048:4096)}`, `RDF_CORES=${resources?.guestCores??(small?2:4)}`, `RDF_DATA_MB=${(resources?.diskGb??8)*1024}`, 'NVIDIA_VISIBLE_DEVICES=' + (mode === 'nvidia' ? 'all' : 'void')],
      Labels: { 'remote-device-farm.managed': 'true', 'remote-device-farm.agent': this.agentId, 'remote-device-farm.role': 'image-validation', [label]: identity },
      HostConfig: { NetworkMode: networkName, Devices: [{ PathOnHost: '/dev/kvm', PathInContainer: '/dev/kvm', CgroupPermissions: 'rwm' }],
        Memory: memoryMb * 1048576, MemorySwap: memoryMb * 1048576, NanoCpus: (resources?.cpu??4)*1e9,
        ShmSize: 256 * 1048576, PidsLimit: 2048, CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges:true'], AutoRemove: false },
    };
    if (supportsEmulatorRadios(metadata)) {
      validateRadioEnvironment(body, metadata);
      const serial = assignEmulatorIdentity(body, identity, {}, true);
      configureEmulatorRadios(body, metadata, serial);
    }
    if(screen)body.Env.push('RDF_SCREEN='+screen);
    if (mode === 'nvidia') {
      body.HostConfig.Runtime = 'nvidia';
      body.HostConfig.DeviceRequests = [{ Driver: 'nvidia', Count: 1, Capabilities: [['gpu']] }];
      body.Env.push(CONTRACT_NVIDIA_ENV);
      if (this.nvidiaXorgModuleDir) body.HostConfig.Binds = [this.nvidiaXorgModuleDir + ':/opt/nvidia-xorg:ro'];
    } else if (mode === 'dri') {
      if (!this.driDevice) throw new Error(diagnostic('emulator-image-validation.9f84211fea'));
      body.HostConfig.Devices.push({ PathOnHost: this.driDevice, PathInContainer: this.driDevice, CgroupPermissions: 'rwm' });
    }
    let id, networkId, creating = false;
    try {
      const network = await this.docker.request('POST','/networks/create',{Name:networkName,Driver:'bridge',Internal:true,EnableIPv6:false,Labels:body.Labels},{signal});
      networkId=network.Id;
      onLine('Preparing validation container: ' + device + ' / ' + mode);
      signal?.throwIfAborted();
      creating = true;
      const created = await checkPost(this.docker, '/containers/create?name=' + name, body, signal, CREATE_MS, 'image_check_create_timeout');
      id = created.Id;
      signal?.throwIfAborted();
      onLine('Checking Android boot, ADB authentication and renderer: '+device+' / '+mode);
      await checkPost(this.docker, `/containers/${id}/start`, undefined, signal, START_MS, 'image_check_start_timeout');
      const waited = await checkPost(this.docker, `/containers/${id}/wait`, undefined, signal, this.timeoutMs, 'image_check_boot_timeout');
      const bytes = await this.docker.request('GET', `/containers/${id}/logs?stdout=1&stderr=1`, undefined, { raw: true, maxBytes: 512 * 1024, signal });
      const output = Buffer.isBuffer(bytes) ? bytes.toString('utf8') : String(bytes);
      if(waited?.StatusCode!==0)for(const line of output.split(/\r?\n/).filter(Boolean).slice(-100))onLine(redactDiagnostic(line).slice(0,300));
      if (waited?.StatusCode !== 0) imageCheckResult(output); // Preserve the concrete failure, never accept a marker from an exited checker.
      if (waited?.StatusCode !== 0) throw new Error(diagnostic('emulator-image-validation.b5fac0a247', { p0: waited?.StatusCode }));
      const result = imageCheckResult(output);
      if (supportsEmulatorRadios(metadata)) {
        const report = output.match(/^RDF_RADIOS Wi-Fi=(?:un)?confirmed Bluetooth=(?:un)?confirmed SIM=(?:(?:un)?confirmed|omitted)$/m);
        onLine(report?.[0] ?? 'RDF_RADIOS unconfirmed');
      }
      return { ...result, imageId: metadata.Id, device, mode, checkedAt: new Date().toISOString() };
    } finally {
      try {
        const found = await this.cleanup(id ?? name, identity);
        if (creating && !id && !found) {
          void this.reconcileLateCreate(name, identity).catch(() => console.error('image_check_cleanup', name));
        }
        await this.cleanupNetwork(networkId??networkName,identity);
      } catch(error) { error.code='image_check_cleanup'; throw error; }
    }
  }
}
