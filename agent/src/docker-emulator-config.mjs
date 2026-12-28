import { diagnostic } from './diagnostics.mjs';
import { mobileForm } from './generated/android-hardware.mjs';
import { parsePackage } from './emulator-catalog.mjs';
import { agentMessage } from './messages.mjs';
import { DEFAULT_NVIDIA_CAPABILITIES, FARM_FLAGS, gpuKind } from './docker-options.mjs';
import { validateNvidiaXorgModuleDir } from './config.mjs';

// Farm-built images (deploy/emulator) declare this label and read only RDF_* variables; the farm needs no
// per-image flags, variable names or entrypoint tricks for them.
export const EMULATOR_CONTRACT = 'emulator-v1';
// The I/O agent owns ADB. The SDK's headless helper would otherwise create a
// different private key and request trust on Android's screen. Keep it off
// through the emulator's standard option; no farm private key enters a guest.
export const CONTRACT_ADB_OPTIONS = '-adb-path /bin/false';
const CONTRACT_DEVICES = { tv: 'tv', automotive: 'automotive', wear: 'wear', desktop: 'desktop' };

/** RDF_* environment of a contract image (deploy/emulator/rdf-emulator.sh documents each variable). */
export function contractEnv(profile, adbPublicKey, gpu) {
  const [width, height] = /^\d+x\d+$/.test(profile.resolution ?? '') ? profile.resolution.split('x').map(Number) : [];
  const device = CONTRACT_DEVICES[profile.deviceType] ?? profile.form ?? mobileForm(undefined, profile.resolution);
  const sdCardMb = profile.sdCardMb ?? 0;
  return [
    `ADBKEY_PUB=${adbPublicKey.trim()}`,
    `RDF_RAM_MB=${profile.guestMemoryMb ?? Math.max(1024, profile.memoryMb - 1024)}`,
    `RDF_CORES=${profile.guestCores ?? profile.cpu}`,
    `RDF_DATA_MB=${profile.diskGb * 1024}`,
    `RDF_SDCARD_MB=${sdCardMb}`,
    `RDF_DEVICE=${device}`,
    ...(profile.density !== undefined ? [`RDF_DENSITY=${profile.density}`] : []),
    ...(width ? [`RDF_SCREEN=${width}x${height}`] : []),
    `RDF_GPU=${gpu}`,
    `RDF_EXTRA_ARGS=${[profile.emulatorParams, CONTRACT_ADB_OPTIONS].filter(Boolean).join(' ')}`,
  ];
}
// Only validated numeric size enters this script. The inherited entrypoint and command
// are passed as positional arguments, preserving GPU initialization and image startup.
export const SD_CARD_LAUNCH_SCRIPT = [
  'test -x /android/sdk/emulator/mksdcard || { echo "SD card creation requires mksdcard in the Google image" >&2; exit 1; }',
  '/android/sdk/emulator/mksdcard "${RDF_SD_CARD_MB}M" /android-home/rdf-sdcard.img',
  'unset RDF_SD_CARD_MB',
  'exec "$@"',
].join('\n');

const SDCARD_PATH = '/android-home/rdf-sdcard.img';

function graphics(profile, nvidiaXorgModuleDir, driDevice) {
  const accelerated = profile.gpuMode === 'nvidia';
  const kind = gpuKind(profile);
  if (accelerated && !kind) throw new Error(diagnostic('docker.5473964582'));
  const xorgModuleSource = accelerated && kind === 'nvidia' ? validateNvidiaXorgModuleDir(nvidiaXorgModuleDir) : null;
  if (accelerated && kind === 'dri' && !driDevice) throw new Error(diagnostic('docker.8d0954c490'));
  return { accelerated, kind, xorgModuleSource, driDevice };
}

function configureGraphics(body, { accelerated, kind, xorgModuleSource, driDevice }) {
  if (accelerated && kind === 'dri') {
    // Plain GPU: pass the render node through; no NVIDIA runtime, no X server module.
    body.HostConfig.Devices.push({ PathOnHost: driDevice, PathInContainer: driDevice, CgroupPermissions: 'rwm' });
  }
  if (accelerated && kind === 'nvidia') {
    // The NVIDIA runtime also injects Vulkan/EGL configuration. DeviceRequests alone
    // only adds the prestart hook when Docker's default runtime is runc.
    body.HostConfig.Runtime = 'nvidia';
    body.Tty = true;
    body.HostConfig.DeviceRequests = [{ Driver: 'nvidia', Count: 1, Capabilities: [['gpu']] }];
    if (xorgModuleSource) {
      body.HostConfig.Mounts = [{
        Type: 'bind', Source: xorgModuleSource, Target: '/opt/nvidia-xorg',
        ReadOnly: true, BindOptions: { Propagation: 'rprivate' },
      }];
    }
  }
}

function usesContract(image, profile) {
  const contract = image.Config?.Labels?.['remote-device-farm.contract'] === EMULATOR_CONTRACT;
  if (profile.model || profile.customDisplay) {
    // The SDK uses the same mobile system image for phone and tablet profiles.
    const systemImage = image.Config?.Labels?.['remote-device-farm.system-image'];
    if (!contract || typeof systemImage !== 'string' || parsePackage(systemImage)?.device !== 'phone') {
      throw new Error(profile.customDisplay ? agentMessage('display.incompatible') : agentMessage('hardware.incompatible'));
    }
  }
  return contract;
}

// Expose video libraries only. Keep VP9 opt-in in the image/profile so older
// images without the timestamp adapter do not stall on hidden VP9 frames.
export const CONTRACT_NVIDIA_ENV = 'NVIDIA_DRIVER_CAPABILITIES=' + [...DEFAULT_NVIDIA_CAPABILITIES, 'video'].join(',');

function launchEnvironment(profile, options, image, contract, adbPublicKey, { accelerated, kind }, sdCardMb) {
  // Flags the farm adds itself; an image that already passes some of them lists only the rest in farmFlags.
  const farm = new Set(options.farmFlags ?? FARM_FLAGS);
  // The image advertises its own switch through Config.Env. Leave its launcher intact;
  // generic images receive one renderer flag through their declared argument variable.
  const imageEnvNames = new Set((image.Config?.Env ?? []).filter(value => typeof value === 'string' && value.includes('='))
    .map(value => value.slice(0, value.indexOf('='))));
  const imageControlsGpu = imageEnvNames.has('GPU_ACCELERATED');
  // Some launchers read guest resources from environment variables instead of farm flags.
  // Only update declared keys and configured guest values; keep image defaults and the
  // profile's explicit farmFlags contract intact. Container limits are independent.
  const containerEnv = { ...profile.containerEnv };
  const launchEnvNames = new Set([options.adbKeyEnv ?? 'ADBKEY_PUB', options.emulatorParamsEnv ?? 'EMULATOR_PARAMS']);
  for (const [name, flag, value] of [['MEMORY', 'memory', profile.guestMemoryMb], ['CORES', 'cores', profile.guestCores]]) {
    if (value == null || contract) continue;
    const declared = !launchEnvNames.has(name) && (Object.hasOwn(containerEnv, name) || imageEnvNames.has(name));
    if (declared) containerEnv[name] = String(value);
    else if (!farm.has(flag)) throw new Error(diagnostic('docker.027193017e', { p0: flag, p1: flag, p2: name }));
  }
  const diskMb = profile.diskGb * 1024;
  const paramsWithDisk = `${profile.emulatorParams} ${farm.has('partition-size') ? `-partition-size ${diskMb}` : ''}`.trim();
  const avdConfig = [`disk.dataPartition.size=${diskMb}M`];
  if (sdCardMb != null) {
    avdConfig.push(`hw.sdCard=${sdCardMb === 0 ? 'no' : 'yes'}`);
    if (sdCardMb > 0) avdConfig.push(`sdcard.size=${sdCardMb}M`, 'sdcard.path=/android-home/rdf-sdcard.img');
  }
  const guestParams = [
    profile.guestMemoryMb == null || !farm.has('memory') ? '' : `-memory ${profile.guestMemoryMb}`,
    profile.guestCores == null || !farm.has('cores') ? '' : `-cores ${profile.guestCores}`,
  ].filter(Boolean).join(' ');
  const launchParams = [paramsWithDisk, guestParams, sdCardMb > 0 && farm.has('sdcard') ? `-sdcard ${SDCARD_PATH}` : ''].filter(Boolean).join(' ');
  const gpuFlags = !imageControlsGpu && (accelerated || farm.has('gpu')) ? ['-gpu', accelerated ? 'host' : 'swiftshader_indirect'] : [];
  const params = [launchParams, ...gpuFlags].filter(Boolean).join(' ');
  const env = Object.entries(containerEnv).map(([name, value]) => `${name}=${value}`);
  const nvidia = accelerated && kind === 'nvidia';
  if (contract) return [
    ...env, ...contractEnv(profile, adbPublicKey, accelerated ? kind : 'off'),
    nvidia ? CONTRACT_NVIDIA_ENV : 'NVIDIA_VISIBLE_DEVICES=void',
  ];
  return [
    ...env,
    `${options.adbKeyEnv ?? 'ADBKEY_PUB'}=${adbPublicKey.trim()}`,
    `${options.emulatorParamsEnv ?? 'EMULATOR_PARAMS'}=${params}`,
    `AVD_CONFIG=${avdConfig.join('\n')}`,
    nvidia ? 'NVIDIA_DRIVER_CAPABILITIES=' + DEFAULT_NVIDIA_CAPABILITIES.join(',') : 'NVIDIA_VISIBLE_DEVICES=void',
    ...(imageControlsGpu ? [`GPU_ACCELERATED=${accelerated ? 'true' : 'false'}`] : []),
  ];
}

export async function emulatorConfig(docker, { sessionId, agentId, profile, adbPublicKey, nvidiaXorgModuleDir = null, driDevice = null, signal }) {
  const gpu = graphics(profile, nvidiaXorgModuleDir, driDevice);
  const options = profile.dockerOptions ?? {};
  const image = await docker.request('GET', `/images/${encodeURIComponent(profile.image)}/json`, undefined, { signal });
  const contract = usesContract(image, profile);
  // Docker inherits image defaults. A contract image must not supply boot choices itself.
  if (contract && image.Config.Env?.some(item => /^RDF_(QUICK_BOOT|SNAPSHOTS?)=/.test(item))) {
    throw new Error('snapshot_invalid');
  }
  const sdCardMb = profile.sdCardMb ?? (profile.sdcardGb == null ? null : profile.sdcardGb * 1024);
  const body = {
    Image: profile.image,
    Env: launchEnvironment(profile, options, image, contract, adbPublicKey, gpu, sdCardMb),
    Labels: {
      'remote-device-farm.managed': 'true',
      'remote-device-farm.agent': agentId,
      'remote-device-farm.session': sessionId,
    },
    ExposedPorts: { '5555/tcp': {}, '8554/tcp': {} },
    HostConfig: {
      Devices: [{ PathOnHost: '/dev/kvm', PathInContainer: '/dev/kvm', CgroupPermissions: 'rwm' }],
      NetworkMode: '',
      Memory: profile.memoryMb * 1024 * 1024,
      MemorySwap: profile.memoryMb * 1024 * 1024,
      NanoCpus: profile.cpu * 1_000_000_000,
      PidsLimit: 2048,
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges:true'],
      AutoRemove: false,
      ...(options.shmSizeMb ? { ShmSize: options.shmSizeMb * 1024 * 1024 } : {}),
      ...(options.ulimits ? { Ulimits: options.ulimits.map((item) => ({ Name: item.name, Soft: item.soft, Hard: item.hard })) } : {}),
      Tmpfs: { ...Object.fromEntries((options.tmpfs ?? []).map((item) => [item.path, `rw,noexec,nosuid,size=${item.sizeMb}m`])), '/rdf-network': 'rw,noexec,nosuid,size=40m,mode=0700' },
      ...(options.sysctls ? { Sysctls: options.sysctls } : {}),
    },
    NetworkingConfig: { EndpointsConfig: {} },
  };
  if (!contract && options.entrypoint) body.Entrypoint = options.entrypoint;
  if (!contract && options.command) body.Cmd = options.command;
  if (!contract && sdCardMb > 0) await docker.addSdcardEntrypoint(body, profile, sdCardMb);
  configureGraphics(body, gpu);
  return { body, image, contract };
}
