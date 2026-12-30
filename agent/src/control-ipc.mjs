import { CACHE_CLEANUP_IPC_MS, CACHE_CLEANUP_TIMEOUT_MS, CACHE_LIST_IPC_MS } from './generated/image-cleanup-timeouts.mjs';
import { MAX_IMAGE_JOBS, validImageJobId } from './generated/image-build-state.mjs';
import { validateOutboundProxy } from './outbound-proxy.mjs';
import { diagnostic } from './diagnostics.mjs';
import net from 'node:net';
import { proxyOptions, proxyCommand } from './proxy-only/policy.mjs';
import { validateNetworkInspectorParams } from './network-inspector.mjs';
import { agentMessage } from './messages.mjs';
import { chmod, mkdir, rm } from 'node:fs/promises';
import { validateNodePolicy } from './node-policy.mjs';
import { snapshotOptions, validateSnapshotCommand } from './snapshot-options.mjs';
import { validateTagTarget } from './image-cache-tag.mjs';
import { validateDiskDeletion, validateVirtualDevice } from './virtual-disk.mjs';
import { validateCustomDisplay, validateRegistryAuth } from './config.mjs';
import { validateEmuConsoleArgs } from './emu-console.mjs';
import { normalizeStartupProgress, progressReporter } from './startup-progress.mjs';

export const CONTROL_SOCKET = '/run/agent-control/control.sock';
const MAX_MESSAGE_BYTES = 16 * 1024;
const MAX_CACHE_REQUEST_BYTES = 640 * 1024;
const isCacheOperation = op => ['imageCache','imageCacheRemove','imageCacheUntag'].includes(op);
const isLargeOperation = op => isCacheOperation(op) || op === 'cameraImage';
const DEFAULT_TIMEOUT_MS = 15_000;
const STOP_TIMEOUT_MS = 140_000;

// The receiving socket must stay open for the entire snapshot command, including
// the read-back of the AVD and console indexes after a slow RAM write.
const snapshotTimeoutMs = action => action === 'save' ? 130_000 : 55_000;

function cacheIpcTimeout(timeoutMs = CACHE_CLEANUP_TIMEOUT_MS) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > CACHE_CLEANUP_TIMEOUT_MS) throw new Error('image_cache_timeout');
  return timeoutMs + (CACHE_CLEANUP_IPC_MS - CACHE_CLEANUP_TIMEOUT_MS);
}

function controlTimeoutMs({ op, params, timeoutMs }) {
  switch (op) {
    case 'imageCache': return CACHE_LIST_IPC_MS;
    case 'imageCacheUntag':
    case 'imageCacheRemove': return cacheIpcTimeout(timeoutMs);
    case 'androidSnapshots': return snapshotTimeoutMs(params.action);
    case 'prewarmImage': return 30 * 60_000;
    case 'emulatorCatalog': return 15 * 60_000;
    case 'start': return 60 * 60_000;
    case 'recover':
    case 'stop': return STOP_TIMEOUT_MS;
    default: return 60_000;
  }
}

// Builds take Google system image names only; the image context is fixed in agent/emulator-image.
function validateBuildRequest(request) {
  const { packages, target } = request;
  if (!Array.isArray(packages) || !packages.length || packages.length > MAX_IMAGE_JOBS ||
      packages.some((item) => typeof item !== 'string' || !/^system-images;[a-zA-Z0-9._-]{1,40};[a-z0-9_.-]{1,60};[a-z0-9_-]{2,20}$/.test(item))) {
    throw new Error(diagnostic('control-ipc.b5a7ee0fa8'));
  }
  if (!target || typeof target !== 'object' || Array.isArray(target) || Object.keys(target).some((key) => !['repository', 'auth'].includes(key)) ||
      typeof target.repository !== 'string' || !/^[a-z0-9.-]+(:[0-9]{1,5})?(\/[a-z0-9._-]+){1,5}$/i.test(target.repository) ||
      target.repository.split('/').some(part => part === '.' || part === '..')) {
    throw new Error(diagnostic('control-ipc.55febffc78'));
  }
  validateRegistryAuth(target.auth);
}

export function validateControlRequest(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request) ||
      typeof request.op !== 'string' || !['virtualDeviceStatus', 'virtualDeviceUsage', 'virtualDeviceDelete', 'hostInfo', 'recover', 'verifyRecovery', 'inventory', 'start', 'stop', 'diagnostics', 'containerPerformance', 'setEgress', 'androidProxy', 'androidSnapshots', 'emuConsole', 'networkInspector', 'cameraImage', 'setPolicy', 'emulatorCatalog', 'emulatorCatalogStatus', 'emulatorBuild', 'emulatorCancel', 'emulatorJobs', 'prewarmImage', 'imageCache', 'imageCacheRemove', 'imageCacheUntag'].includes(request.op)) {
    throw new Error(diagnostic('control-ipc.6b12683987'));
  }
  const fields = {
    imageCacheUntag: ['op', 'target', 'protectedRefs', 'timeoutMs'],
    imageCache: ['op','protectedRefs'], imageCacheRemove: ['op', 'ids', 'protectedRefs', 'timeoutMs', 'untaggedOnly', 'revision'],
    virtualDeviceStatus: ['op'], virtualDeviceUsage: ['op', 'virtualDevice'], virtualDeviceDelete: ['op', 'virtualDevice', 'confirmId'],
    hostInfo: ['op'], recover: ['op'], verifyRecovery: ['op', 'sessionId', 'containerId'], inventory: ['op', 'sessionId'],
    start: ['op', 'sessionId', 'profile', 'adbPublicKey'],
    stop: ['op', 'sessionId', 'captureDiagnostics'], diagnostics: ['op', 'sessionId'], setEgress: ['op', 'sessionId', 'enabled'],
    containerPerformance: ['op', 'sessionId'],
    androidProxy: ['op', 'sessionId', 'params', 'deadline'],
    androidSnapshots: ['op', 'sessionId', 'containerId', 'virtualDevice', 'params'],
    emuConsole: ['op', 'sessionId', 'args'],
    cameraImage: ['op', 'sessionId', 'params'], networkInspector: ['op', 'sessionId', 'params'],
    setPolicy: ['op', 'policy'],
    prewarmImage: ['op', 'image', 'auth'],
    emulatorCatalogStatus: ['op'], emulatorCatalog: ['op', 'refresh', 'proxy'], emulatorBuild: ['op', 'packages', 'target', 'proxy'], emulatorJobs: ['op', 'acknowledged', 'jobId'], emulatorCancel: ['op', 'jobId'],
  }[request.op];
  const optional = key => ['acknowledged', 'proxy', 'captureDiagnostics'].includes(key)
    || (request.op === 'inventory' && key === 'sessionId')
    || (request.op === 'emulatorJobs' && key === 'jobId')
    || (request.op === 'imageCacheRemove' && ['timeoutMs', 'untaggedOnly', 'revision'].includes(key));
  if (Object.keys(request).some(key => !fields.includes(key)) ||
      fields.some(key => !optional(key) && !Object.hasOwn(request, key))) {
    throw new Error(diagnostic('control-ipc.6c51bf0621'));
  }
  if (['verifyRecovery', 'androidSnapshots'].includes(request.op) && (typeof request.containerId !== 'string' || !/^[a-f0-9]{64}$/.test(request.containerId))) {
    throw new Error(diagnostic('control-ipc.6c51bf0621'));
  }
  if (request.op === 'stop' && Object.hasOwn(request, 'captureDiagnostics') && typeof request.captureDiagnostics !== 'boolean') throw new Error(diagnostic('control-ipc.6c51bf0621'));
  if (Object.hasOwn(request, 'sessionId') &&
      (typeof request.sessionId !== 'string' || !/^[a-zA-Z0-9-]{8,64}$/.test(request.sessionId))) {
    throw new Error(diagnostic('control-ipc.2aa56153a9'));
  }
  if (isCacheOperation(request.op)) {
    if (request.op === 'imageCacheUntag') {
      validateTagTarget(request.target);
      cacheIpcTimeout(request.timeoutMs);
    }
    if(!Array.isArray(request.protectedRefs) || request.protectedRefs.length>1000 || request.protectedRefs.some(ref=>typeof ref!=='string'||ref.length>512))throw new Error(diagnostic('control-ipc.45e450463f'));
    if(request.op==='imageCacheRemove' && (!Array.isArray(request.ids)||!request.ids.length||request.ids.length>100||request.ids.some(id=>typeof id!=='string'||!/^sha256:[a-f0-9]{64}$/.test(id))))throw new Error(diagnostic('control-ipc.c252c9352e'));
    if (request.op === 'imageCacheRemove') {
      cacheIpcTimeout(request.timeoutMs);
      if (request.untaggedOnly !== undefined && typeof request.untaggedOnly !== 'boolean') throw new Error(diagnostic('control-ipc.6c51bf0621'));
      if (request.revision !== undefined && (request.ids.length !== 1 || request.untaggedOnly ||
        typeof request.revision !== 'string' || !/^[a-f0-9]{64}$/.test(request.revision))) throw new Error('image_cache_invalid');
    }
  }
  if (request.op === 'virtualDeviceUsage') validateVirtualDevice(request.virtualDevice);
  if (request.op === 'virtualDeviceDelete') validateDiskDeletion(request);
  if (request.op === 'androidProxy') {
    proxyCommand(request.params);
    if (!Number.isSafeInteger(request.deadline) || request.deadline <= Date.now()) throw new Error('android_proxy_unavailable');
  }
  if (request.op === 'networkInspector') validateNetworkInspectorParams(request.params);
  if (request.op === 'setEgress' && typeof request.enabled !== 'boolean') throw new Error(diagnostic('control-ipc.3cc5b36350'));
  if (request.op === 'cameraImage' && (!request.params || !['status', 'set', 'reset', 'show'].includes(request.params.op) || Object.keys(request.params).some(k => !['op', 'imageBase64'].includes(k)) || (request.params.op === 'set' && (typeof request.params.imageBase64 !== 'string' || request.params.imageBase64.length > 350000)))) throw new Error(agentMessage('agent.camera.invalidRequest'));
  if (request.op === 'androidSnapshots') {
    validateVirtualDevice(request.virtualDevice);
    validateSnapshotCommand(request.params);
  }
  if (request.op === 'emuConsole') validateEmuConsoleArgs(request.args);
  if (request.op === 'setPolicy') validateNodePolicy(request.policy);
  if (request.op === 'emulatorCatalog' && typeof request.refresh !== 'boolean') throw new Error(diagnostic('control-ipc.45aaa2126b'));
  if (request.op === 'prewarmImage') {
    if (typeof request.image !== 'string' || request.image.length > 256 || !/@sha256:[0-9a-f]{64}$/.test(request.image)) throw new Error(diagnostic('control-ipc.75deb7947f'));
    validateRegistryAuth(request.auth);
  }
  if (['emulatorBuild', 'emulatorCatalog'].includes(request.op)) validateOutboundProxy(request.proxy);
  if (request.op === 'emulatorBuild') validateBuildRequest(request);
  if (request.op === 'emulatorCancel' && !validImageJobId(request.jobId)) throw new Error(diagnostic('control-ipc.fbbcc8cdb5'));
  if (request.op === 'emulatorJobs' && request.jobId !== undefined && !validImageJobId(request.jobId)) throw new Error(diagnostic('control-ipc.bd727c5d26'));
  if (request.op === 'emulatorJobs' && request.acknowledged !== undefined && (!Array.isArray(request.acknowledged) || request.acknowledged.length > MAX_IMAGE_JOBS || request.acknowledged.some(id => !validImageJobId(id)))) throw new Error(diagnostic('control-ipc.bd727c5d26'));
  if (request.op === 'start' &&
      (!request.profile || typeof request.profile !== 'object' || Array.isArray(request.profile) ||
       Object.keys(request.profile).some((key) => !['proxyOnly', 'proxyGuard', 'proxy', 'virtualDevice', 'quickBoot', 'snapshots', 'snapshot', 'image', 'cpu', 'memoryMb', 'guestMemoryMb', 'guestCores', 'diskGb', 'sdcardGb', 'sdCardMb', 'emulatorParams', 'containerEnv', 'dockerOptions', 'gpuMode', 'gpuBackend', 'deviceType', 'form', 'model', 'customDisplay', 'resolution', 'density', 'registryAuth'].includes(key)))) {
    throw new Error(diagnostic('control-ipc.dc8c1d2ec2'));
  }
  if (request.op === 'start') {
    snapshotOptions(request.profile);
    const { proxyGuard } = proxyOptions(request.profile);
    if (request.profile.proxyGuard !== proxyGuard) throw new Error('android_proxy_unavailable');
  }
  if (request.op === 'start' && request.profile.customDisplay !== undefined) validateCustomDisplay(request.profile);
  if (request.op === 'start' && request.profile.virtualDevice !== undefined) validateVirtualDevice(request.profile.virtualDevice);
  if (request.op === 'start' &&
      (typeof request.adbPublicKey !== 'string' || request.adbPublicKey.length > 4096 ||
       !/^[A-Za-z0-9+/=]+(?: [^\r\n\0]{1,128})?\n?$/.test(request.adbPublicKey))) {
    throw new Error(diagnostic('control-ipc.4e6b492ff5'));
  }
  return request;
}

function decodeLine(buffer, maxBytes = MAX_MESSAGE_BYTES) {
  if (buffer.length > maxBytes) throw new Error(diagnostic('control-ipc.16b23bdbf4'));
  const newline = buffer.indexOf(10);
  if (newline < 0) return null;
  if (newline !== buffer.length - 1) throw new Error(diagnostic('control-ipc.d4924c6b49'));
  return JSON.parse(buffer.subarray(0, newline).toString('utf8'));
}

export class ControlClient {
  constructor(socketPath = CONTROL_SOCKET) { this.socketPath = socketPath; }

  request(op, fields = {}, timeoutMs = DEFAULT_TIMEOUT_MS, { onProgress, onLog, signal } = {}) {
    signal?.throwIfAborted();
    const message = JSON.stringify({ op, ...fields }) + '\n';
    const requestLimit=isLargeOperation(op)?MAX_CACHE_REQUEST_BYTES:MAX_MESSAGE_BYTES;
    const responseLimit = isCacheOperation(op) || op === 'networkInspector' ? 8 * 1024 * 1024
      : ['emulatorCatalog', 'emulatorJobs'].includes(op) ? 2 * 1024 * 1024 : 256 * 1024;
    if (Buffer.byteLength(message) > requestLimit) return Promise.reject(new Error(diagnostic('control-ipc.960f9d69cd')));
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(this.socketPath);
      let buffer = Buffer.alloc(0);
      let settled = false, receivedBytes = 0;
      let timer;
      const abort = () => finish(signal.reason instanceof Error ? signal.reason : new Error(diagnostic('control-ipc.67c0bd39a2')));
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer); signal?.removeEventListener('abort', abort);
        socket.destroy();
        if (error) reject(error); else resolve(value);
      };
      timer = setTimeout(() => finish(new Error(diagnostic('control-ipc.1c02b711a3'))), timeoutMs);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) { abort(); return; }
      socket.on('connect', () => socket.write(message));
      socket.on('data', (chunk) => {
        receivedBytes += chunk.length;
        buffer = Buffer.concat([buffer, chunk]);
        try {
          if (receivedBytes > 16 * 1024 * 1024) throw new Error(diagnostic('control-ipc.7e77680b9b'));
          let newline;
          while (!settled && (newline = buffer.indexOf(10)) >= 0) {
            if (newline > responseLimit) throw new Error(diagnostic('control-ipc.16b23bdbf4'));
            const response = JSON.parse(buffer.subarray(0, newline).toString('utf8'));
            buffer = buffer.subarray(newline + 1);
            if (response?.type === 'progress' && op === 'start') {
              const progress = normalizeStartupProgress(response.progress);
              onProgress?.(progress); continue;
            }
            if (response?.type === 'log' && ['start', 'stop', 'diagnostics', 'recover'].includes(op)) { onLog?.(response.event); continue; }
            if (!response || typeof response !== 'object' || typeof response.ok !== 'boolean') throw new Error(diagnostic('control-ipc.877c9a98b5'));
            if (response.ok) finish(null, response.data);
            else {
              const error = new Error(String(response.error || 'Agent control request failed'));
              if (op === 'stop' && response.code === 'container_removal_pending') error.code = response.code;
              finish(error);
            }
          }
          if (buffer.length > responseLimit) throw new Error(diagnostic('control-ipc.16b23bdbf4'));
        } catch (error) { finish(error); }
      });
      socket.on('error', (error) => finish(error));
      socket.on('end', () => { if (!settled) finish(new Error(diagnostic('control-ipc.1f54c47a5b'))); });
    });
  }

  imageCache(protectedRefs, signal) { return this.request('imageCache', { protectedRefs }, CACHE_LIST_IPC_MS, { signal }); }
  imageCacheUntag(target, protectedRefs, { signal, timeoutMs }) {
    return this.request('imageCacheUntag', { target, protectedRefs, timeoutMs }, cacheIpcTimeout(timeoutMs), { signal });
  }
  imageCacheRemove(ids, protectedRefs, { signal, timeoutMs, untaggedOnly, revision } = {}) {
    return this.request('imageCacheRemove', { ids, protectedRefs, timeoutMs, untaggedOnly, revision }, cacheIpcTimeout(timeoutMs), { signal });
  }
  virtualDeviceStatus() { return this.request('virtualDeviceStatus'); }
  virtualDeviceUsage(virtualDevice) { return this.request('virtualDeviceUsage', { virtualDevice }, 17_000); }
  virtualDeviceDelete(virtualDevice, confirmId) { return this.request('virtualDeviceDelete', { virtualDevice, confirmId }, 55_000); }
  hostInfo() { return this.request('hostInfo'); }
  recover(options = {}) { return this.request('recover', {}, STOP_TIMEOUT_MS, options); }
  verifyRecovery(sessionId, containerId, options) {
    return this.request('verifyRecovery', { sessionId, containerId }, 30_000, options);
  }
  inventory({ sessionId, ...options } = {}) { return this.request('inventory', { sessionId }, DEFAULT_TIMEOUT_MS, options); }
  start(sessionId, profile, adbPublicKey, onProgress, options = {}) { return this.request('start', { sessionId, profile, adbPublicKey }, 60 * 60_000, { ...options, onProgress }); }
  diagnostics(sessionId, onLog, signal) { return this.request('diagnostics', { sessionId }, 15_000, { onLog, signal }); }
  containerPerformance(sessionId) { return this.request('containerPerformance', { sessionId }, 5000); }
  stop(sessionId, { captureDiagnostics, ...options } = {}) { return this.request('stop', { sessionId, captureDiagnostics }, STOP_TIMEOUT_MS, options); }
  androidProxy(sessionId, params, { deadline = Date.now() + 28_000, signal } = {}) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('android_proxy_unavailable');
    return this.request('androidProxy', { sessionId, params, deadline }, Math.min(remaining, 30_000), { signal });
  }
  setEgress(sessionId, enabled) { return this.request('setEgress', { sessionId, enabled }, 60_000); }
  networkInspector(sessionId, params) { return this.request('networkInspector', { sessionId, params }, 60_000); }
  cameraImage(sessionId, params) { return this.request('cameraImage', { sessionId, params }, 60_000); }
  androidSnapshots(sessionId, containerId, virtualDevice, params) {
    return this.request('androidSnapshots', { sessionId, containerId, virtualDevice, params }, snapshotTimeoutMs(params.action));
  }
  emuConsole(sessionId, args) { return this.request('emuConsole', { sessionId, args }, 30_000); }
  setPolicy(policy) { return this.request('setPolicy', { policy }); }
  // The first catalog call builds the sdkmanager tools image, which takes a few minutes.
  emulatorCatalogStatus() { return this.request('emulatorCatalogStatus', {}, 10_000); }
  emulatorCatalog(refresh = false, proxy) { return this.request('emulatorCatalog', { refresh, ...(proxy ? { proxy } : {}) }, 15 * 60_000); }
  emulatorBuild(packages, target, proxy) { return this.request('emulatorBuild', { packages, target, ...(proxy ? { proxy } : {}) }, 60_000); }
  prewarmImage(image, auth = null) { return this.request('prewarmImage', { image, auth }, 30 * 60_000); }
  emulatorCancel(jobId) { return this.request('emulatorCancel', { jobId }); }

  emulatorJobs(acknowledged = [], jobId) { return this.request('emulatorJobs', { acknowledged, ...(jobId ? { jobId } : {}) }); }
}

export async function createControlServer(control, socketPath = CONTROL_SOCKET) {
  const windowsPipe = process.platform === 'win32' && socketPath.startsWith('\\\\.\\pipe\\');
  if (!windowsPipe) {
    await mkdir(socketPath.slice(0, socketPath.lastIndexOf('/')), { recursive: true, mode: 0o770 });
    await rm(socketPath, { force: true });
  }
  const server = net.createServer((socket) => {
    let buffer = Buffer.alloc(0);
    let received = false;
    const controller = new AbortController();
    socket.once('close', () => controller.abort(new Error(diagnostic('control-ipc.6dc05d4d3d'))));
    const report = progressReporter(progress => {
      if (socket.destroyed) return;
      if (socket.writableLength > 256 * 1024) { socket.destroy(new Error(diagnostic('control-ipc.9b1d79032b'))); return; }
      socket.write(JSON.stringify({ type: 'progress', progress }) + '\n');
    });
    socket.setTimeout(15_000, () => socket.destroy());
    socket.on('data', (chunk) => {
      if (received) { socket.destroy(); return; }
      buffer = Buffer.concat([buffer, chunk]);
      let request;
      try { request = decodeLine(buffer, MAX_CACHE_REQUEST_BYTES); }
      catch (error) { received = true; socket.end(JSON.stringify({ ok: false, error: error.message }) + '\n'); return; }
      if (request === null) return;
      received = true;
      Promise.resolve().then(() => {
        if(!isLargeOperation(request.op)&&buffer.length>MAX_MESSAGE_BYTES)throw new Error(diagnostic('control-ipc.960f9d69cd'));
        const valid = validateControlRequest(request);
        socket.setTimeout(controlTimeoutMs(valid));
        return valid;
      }).then((valid) => control.handle(valid, { onProgress: report, onLog: async event => {
        if (socket.destroyed) return;
        if (!socket.write(JSON.stringify({ type: 'log', event }) + '\n')) await new Promise(resolve => {
          const done = () => { socket.off('drain', done); socket.off('close', done); socket.off('error', done); resolve(); };
          socket.once('drain', done); socket.once('close', done); socket.once('error', done);
        });
      }, signal: controller.signal }))
        .then((data) => socket.end(JSON.stringify({ ok: true, data }) + '\n'))
        .catch((error) => socket.end(JSON.stringify({ ok: false, error: error.message || 'Control operation failed',
          code: error.code === 'container_removal_pending' ? error.code : undefined }) + '\n'));
    });
    socket.on('error', () => {});
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve); });
  if (!windowsPipe) await chmod(socketPath, 0o660);
  return server;
}
