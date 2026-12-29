import os from 'node:os';
import { access, readFile } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { agentIdentity, agentBrokerUrl } from './connection-config.mjs';
import { diagnostic } from './diagnostics.mjs';
import { probeGpuReadiness } from './gpu-readiness.mjs';
import { farmRegistryPrefix, validateDriDevice, validateNvidiaXorgModuleDir } from './config.mjs';

const MB = 1024 * 1024;

export function loadControlConfig(env = process.env) {
  const agentId = agentIdentity(env);
  if (typeof agentId !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(agentId)) throw new Error(diagnostic('agent-control.9e88221d7b'));
  const slots = Number(env.AGENT_SLOTS ?? Math.max(1, Math.floor(os.cpus().length / 2)));
  if (!Number.isInteger(slots) || slots < 1 || slots > 128) throw new Error(diagnostic('agent-control.746bdb70c0'));
  const ioContainerOverride = env.AGENT_IO_CONTAINER_ID || null;
  if (ioContainerOverride && !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(ioContainerOverride)) {
    throw new Error(diagnostic('agent-control.e2dd5f48d9'));
  }
  return {
    agentId, slots, ioContainerOverride,
    nvencMmap: env.AGENT_NVENC_MMAP === '1',
    readAhead: env.AGENT_ANDROID_READ_AHEAD === '1',
    selfContainerId: os.hostname(),
    packetCaptureImage: env.RDF_PACKET_CAPTURE_IMAGE || undefined,
    networkProxyImage: env.RDF_NETWORK_PROXY_IMAGE || undefined,
    dockerSocket: env.DOCKER_SOCKET || '/var/run/docker.sock',
    imageBuildStateDir: env.AGENT_IMAGE_BUILD_STATE_DIR || '/var/lib/rdf-image-builds',
    imageBuildDiskPath: env.AGENT_IMAGE_BUILD_DISK_PATH || '/',
    allowedPrefixes: (env.AGENT_ALLOWED_IMAGE_PREFIXES || '').split(',').map((x) => x.trim()).filter(Boolean),
    trustedPrefixes: [farmRegistryPrefix(agentBrokerUrl(env))].filter(Boolean),
    nvidiaXorgModuleDir: validateNvidiaXorgModuleDir(env.AGENT_NVIDIA_XORG_MODULE_DIR),
    driDevice: validateDriDevice(env.AGENT_DRI_DEVICE),
  };
}

export async function ioContainerId(docker, config) {
  if (config.ioContainerOverride) return config.ioContainerOverride;
  const self = await docker.inspect(config.selfContainerId);
  const labels = self.Config?.Labels || {};
  const project = labels['com.docker.compose.project'];
  if (labels['com.docker.compose.service'] !== 'agent-control' || !project || !/^[1-9]\d*$/.test(labels['com.docker.compose.container-number']??'')) {
    throw new Error(diagnostic('agent-control.5e475cb31e'));
  }
  const filters = encodeURIComponent(JSON.stringify({ label: [
    'com.docker.compose.project=' + project,
    'com.docker.compose.service=agent',
  ] }));
  // Compose puts project/service labels on images too. Only actual service
  // containers receive a replica number; build and maintenance containers do not.
  const candidates = await docker.request('GET', '/containers/json?filters=' + filters);
  const matches = candidates.filter(c => /^[1-9]\d*$/.test(c.Labels?.['com.docker.compose.container-number']??''));
  if (matches.length !== 1 || matches[0].State !== 'running') throw new Error(diagnostic('agent-control.1ca5f20c60'));
  return matches[0].Id;
}

export async function hostInfo(docker, config) {
  const info = await docker.request('GET', '/info');
  const kvm = await access('/dev/kvm', fsConstants.R_OK | fsConstants.W_OK).then(() => true, () => false);
  return {
    cpuThreads: Number.isSafeInteger(info?.NCPU) ? info.NCPU : null,
    memoryTotalBytes: Number.isSafeInteger(info?.MemTotal) ? info.MemTotal : null,
    ...await probeGpuReadiness(info, config.driDevice),
    androidDiskUsage: Boolean(config.trustedPrefixes?.[0]),
    androidProxyOnly: kvm,
    androidProxyGuard: kvm && await access('/usr/sbin/nft', fsConstants.X_OK).then(() => true, () => false),
    androidSnapshots: kvm && Boolean(config.trustedPrefixes?.[0]),
    kvm,
  };
}

export function containerResources(detail) {
  return {
    cpu: Math.ceil((detail?.HostConfig?.NanoCpus || 0) / 1_000_000_000) || 1,
    memoryMb: Math.ceil((detail?.HostConfig?.Memory || 0) / MB) || 1024,
  };
}

export async function capacity(docker, config, getSlots) {
  const [info, memInfo, containers] = await Promise.all([
    docker.request('GET', '/info'),
    readFile('/proc/meminfo', 'utf8').catch(() => ''),
    docker.listManaged(config.agentId),
  ]);
  const running = await Promise.all(containers.filter((item) => item.State === 'running').map((item) => docker.inspect(item.Id)));
  const availableKb = Number(memInfo.match(/^MemAvailable:\s+(\d+)\s+kB/m)?.[1]);
  const totalMb = Math.floor((info?.MemTotal || os.totalmem()) / MB);
  return {
    occupied: running.map(containerResources),
    host: {
      slots: getSlots(),
      cpuCores: info?.NCPU || os.cpus().length,
      memoryTotalMb: totalMb,
      memoryAvailableMb: availableKb > 0 ? Math.floor(availableKb / 1024) : Math.floor(os.freemem() / MB),
    },
  };
}
