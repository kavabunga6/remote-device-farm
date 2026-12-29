import { measureDisk } from './disk-usage.mjs';
import { recoverDiskReaders } from './disk-reader.mjs';
import { androidSnapshots } from './android-snapshots.mjs';
import { diagnostic } from './diagnostics.mjs';
import { PacketCapture } from './packet-capture.mjs';
import { verifyGuard } from './proxy-only/guard-gate.mjs';
import { PROXY_ONLY, gatewayOperation, proxyNetwork, runningGateways } from './proxy-only/container.mjs';
import { recoverGuardWorkers } from './proxy-only/guard-worker.mjs';
import { proxyError } from './proxy-only/policy.mjs';
import { NetworkProxyContainer } from './network-proxy-container.mjs';
import { inspectNetwork } from './network-inspector.mjs';
import { ImageCache } from './image-cache.mjs';
import { agentMessage } from './messages.mjs';
import { deleteDisk, DISK_VERSION, sameDisk, validateVirtualDevice } from './virtual-disk.mjs';
import { runKeyed } from './keyed-queue.mjs';
import { EmulatorImageValidator, ImageCheckDeferred } from './emulator-image-validation.mjs';
import { DockerClient } from './docker.mjs';
import { validateProfile, validateImage, validateRegistryAuth } from './config.mjs';
import { EmulatorImages } from './emulator-images.mjs';
import { BoundedImageBuilder } from './bounded-image-builder.mjs';
import { resolveGpuBackend } from './docker-options.mjs';
import { SlotReservations } from './capacity.mjs';
import { progressReporter } from './startup-progress.mjs';
import { MAX_NODE_SLOTS, assertProfileWithinPolicy, validateNodePolicy } from './node-policy.mjs';
import * as host from './control-host.mjs';
import { SessionRecovery, verifyRecovery, recoveredEntry, validSessionId } from './session-recovery.mjs';
import { verifyArtifact, readAhead } from './control-image-checks.mjs';

export { loadControlConfig } from './control-host.mjs';

export class AgentControl {
  constructor(config, docker = new DockerClient(config.dockerSocket, config.nvencMmap ? config.selfContainerId : null)) {
    this.config = config;
    this.docker = docker;
    this.packets = new PacketCapture(docker, {
      agentId: config.agentId, selfContainerId: config.selfContainerId, image: config.packetCaptureImage,
    });
    this.networkProxy = new NetworkProxyContainer(docker, {
      agentId: config.agentId, selfContainerId: config.selfContainerId, image: config.networkProxyImage,
    });
    this.reservations = new SlotReservations();
    this.cache = new ImageCache(docker, config.imageBuildStateDir);
    this.cacheCleanup = false;
    this.cachePulls = 0;
    this.policy = { revision: 0, slots: Math.min(config.slots, MAX_NODE_SLOTS), slotCpu: 16, slotMemoryMb: 65536 };
    this.startQueue = Promise.resolve();
    this.prewarmQueue = Promise.resolve();
    this.sessionLocks = new Map();
    this.busyDisks = new Set();
    this.diskReader = null;
    this.knownContainers = new Map();
    this.preparing = new Map();
    this.imageValidator = new EmulatorImageValidator({
      docker, agentId: config.agentId, nvidiaXorgModuleDir: config.nvidiaXorgModuleDir, driDevice: config.driDevice,
    });
    this.imageCheckFlight = null;
    this.imageCheckController = null;
    this.images = new EmulatorImages({
      docker, stateDir: config.imageBuildStateDir,
      builder: new BoundedImageBuilder({
        docker, agentId: config.agentId, stateDir: config.imageBuildStateDir, diskPath: config.imageBuildDiskPath,
      }),
      verify: (image, options) => this.verifyArtifact(image, options),
    });
  }

  async recoverImageChecks() {
    await recoverDiskReaders(this.docker, this.config.agentId);
    await recoverGuardWorkers(this.docker, this.config.agentId);
    await this.images.builder.recover();
    await this.imageValidator.recover();
  }

  verifyArtifact(image, options) {
    return verifyArtifact(this, image, options);
  }

  withSessionLock(sessionId, work) {
    return runKeyed(this.sessionLocks, sessionId, work);
  }

  // No delayed mutations on a queued lock. The broker retries after reconciling an uncertain operation.
  async withDisk(device, work) {
    const { id } = validateVirtualDevice(device);
    if (this.busyDisks.has(id)) throw new Error('virtual_device_disk_busy');
    this.busyDisks.add(id);
    try {
      // A low-priority reader yields to the next start or delete.
      if (this.diskReader?.id === id) {
        this.diskReader.cancel.abort();
        await this.diskReader.done.catch(() => {});
      }
      return await work();
    } finally { this.busyDisks.delete(id); }
  }

  async handle(request, { onProgress, onLog, signal } = {}) {
    switch (request.op) {
      case 'virtualDeviceStatus': {
        const repository = this.config.trustedPrefixes?.[0] ?? null;
        return { supported: Boolean(repository), version: DISK_VERSION, repository };
      }
      case 'virtualDeviceUsage': {
        const { id } = validateVirtualDevice(request.virtualDevice);
        if (this.diskReader || this.busyDisks.has(id)) throw new Error('virtual_device_disk_busy');
        const cancel = new AbortController();
        const done = measureDisk(this, request.virtualDevice,
          signal ? AbortSignal.any([signal, cancel.signal]) : cancel.signal);
        this.diskReader = { id, cancel, done };
        try { return await done; } finally { this.diskReader = null; }
      }
      case 'virtualDeviceDelete': return this.withDisk(request.virtualDevice, () => deleteDisk(this.docker, this.config.agentId, request));
      case 'hostInfo': return this.hostInfo();
      case 'recover': return this.recover(onLog, signal);
      case 'verifyRecovery': return this.withSessionLock(request.sessionId, () => {
        signal?.throwIfAborted();
        return verifyRecovery(this, request.sessionId, request.containerId, signal);
      });
      case 'inventory': return this.inventory(request.sessionId, signal);
      case 'start': {
        if (this.preparing.has(request.sessionId)) throw new Error(diagnostic('agent-control.60d7a872e9'));
        const controller = new AbortController();
        const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
        this.preparing.set(request.sessionId, controller);
        this.imageCheckController?.abort(new ImageCheckDeferred());
        const start = () => this.withSessionLock(request.sessionId, () =>
          this.serialStart(request.sessionId, request.profile, request.adbPublicKey, onProgress, { signal: combined, onLog }));
        try { return await (request.profile?.virtualDevice === undefined ? start() : this.withDisk(request.profile.virtualDevice, start)); }
        finally { this.preparing.delete(request.sessionId); }
      }
      case 'stop':
        this.preparing.get(request.sessionId)?.abort(new Error(diagnostic('agent-control.1af461dcc0')));
        return this.withSessionLock(request.sessionId, () => this.stop(request.sessionId, onLog, request.captureDiagnostics));
      case 'diagnostics': return this.withSessionLock(request.sessionId, async () => {
        for (const container of await this.sessionContainers(request.sessionId, signal))
          await this.docker.captureDiagnostics(container.Id, request.sessionId, this.config.agentId, onLog, signal);
        return { captured: true };
      });
      case 'containerPerformance': {
        const containerId = await this.runningContainerId(request.sessionId);
        return this.docker.performance.sample(containerId);
      }
      case 'androidProxy': {
        const deadline = Math.min(request.deadline, Date.now() + 27_000);
        if (!Number.isSafeInteger(deadline) || deadline <= Date.now()) throw proxyError();
        const timer = AbortSignal.timeout(Math.max(0, deadline - Date.now()));
        const abort = signal ? AbortSignal.any([signal, timer]) : timer;
        return this.withSessionLock(request.sessionId, () =>
          this.androidProxy(request.sessionId, request.params, { signal: abort, deadline }));
      }
      case 'setEgress': return this.withSessionLock(request.sessionId, () => this.setEgress(request.sessionId, request.enabled));
      case 'networkInspector': return this.withSessionLock(request.sessionId, () => this.networkInspector(request.sessionId, request.params));
      case 'cameraImage': return this.withSessionLock(request.sessionId, () => this.cameraImage(request.sessionId, request.params));
      case 'androidSnapshots':
        if (this.sessionLocks.has(request.sessionId)) throw new Error('snapshot_busy');
        return this.withSessionLock(request.sessionId, () => androidSnapshots(this, request, signal));
      case 'emuConsole': return this.emuConsole(request.sessionId, request.args);
      case 'setPolicy': return this.serialPolicy(request.policy);
      case 'emulatorCatalogStatus': return this.images.catalogStatus();
      case 'emulatorCatalog': return this.images.catalog({ refresh: request.refresh, proxy: request.proxy });
      case 'emulatorBuild':
        if (this.cacheCleanup) throw new Error('image_cache_busy');
        return this.images.enqueue(request.packages, request.target, request.proxy);
      case 'emulatorCancel': return this.images.cancel(request.jobId);
      case 'prewarmImage': return this.prewarmImage(request.image, request.auth, { signal });
      case 'emulatorJobs': return request.jobId ? { jobs: this.images.jobList({ jobId: request.jobId }) } : this.images.acknowledge(request.acknowledged);
      case 'imageCache': return this.cache.list(request.protectedRefs, signal);
      case 'imageCacheRemove': return this.removeCachedImages(request.ids, request.protectedRefs, signal);
      default: throw new Error(diagnostic('agent-control.6b12683987'));
    }
  }

  async removeCachedImages(ids, protectedRefs, signal) {
    if (this.cacheCleanup || this.preparing.size || this.cachePulls || this.imageCheckFlight
      || this.images.jobList().some(job => ['queued', 'building', 'validating', 'pushing', 'cancelling'].includes(job.state))) {
      throw new Error('image_cache_busy');
    }
    const deadline = AbortSignal.timeout(50000);
    const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
    combined.throwIfAborted();
    const owner = {};
    this.cacheCleanup = owner;
    let abort;
    const cancelled = new Promise((_, reject) => {
      abort = () => reject(combined.reason);
      combined.addEventListener('abort', abort, { once: true });
    });
    const work = this.startQueue.catch(() => {}).then(() => {
      combined.throwIfAborted();
      return this.cache.remove(ids, protectedRefs, combined);
    });
    this.startQueue = work.catch(() => {});
    try { return await Promise.race([work, cancelled]); }
    finally {
      combined.removeEventListener('abort', abort);
      if (this.cacheCleanup === owner) this.cacheCleanup = false;
    }
  }

  async prewarmImage(image, auth, { signal } = {}) {
    if (this.cacheCleanup) throw new Error('image_cache_busy');
    const checked = validateImage(image, this.config.allowedPrefixes, this.config.trustedPrefixes ?? []);
    if (!/@sha256:[0-9a-f]{64}$/.test(checked)) throw new Error(diagnostic('agent-control.75deb7947f'));
    const credentials = validateRegistryAuth(auth);
    const deadline = AbortSignal.timeout(30 * 60_000);
    const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
    this.cachePulls++;
    const work = this.prewarmQueue.catch(() => {}).then(async () => {
      combined.throwIfAborted();
      await this.docker.ensureImage(checked, () => {}, { signal: combined, auth: credentials });
      await this.cache.touch(checked);
      if (this.config.readAhead) await this.readAhead(checked, combined);
      combined.throwIfAborted();
      return { image: checked, ready: true };
    });
    this.prewarmQueue = work.catch(() => {});
    return work.finally(() => { this.cachePulls--; });
  }

  readAhead(image, signal) {
    return readAhead(this, image, signal);
  }

  ioContainerId() {
    return host.ioContainerId(this.docker, this.config);
  }

  hostInfo() {
    return host.hostInfo(this.docker, this.config);
  }

  async inventory(sessionId, signal) {
    const containers = sessionId ? await this.sessionContainers(sessionId, signal) : await this.docker.listManaged(this.config.agentId, undefined, { signal });
    let gateways;
    if (!sessionId && containers.some(item => item.Labels?.[PROXY_ONLY])) {
      gateways = await runningGateways(this.docker, this.config.agentId, signal).catch(() => new Map());
      signal?.throwIfAborted();
    }
    return containers.filter((item) => validSessionId(item.Labels?.['remote-device-farm.session']))
      .map((item) => ({
        sessionId: item.Labels['remote-device-farm.session'],
        containerId: item.Id,
        running: item.State === 'running',
        ...(gateways && item.Labels[PROXY_ONLY] && {
          proxyRunning: gateways.get(item.Labels[PROXY_ONLY]) === item.Labels['remote-device-farm.session'],
        }),
      }));
  }

  entry(sessionId, container, detail, cleanupPending = false) {
    return recoveredEntry(sessionId, container, detail, cleanupPending);
  }

  recover(onLog, signal) {
    // A disconnected IPC client may retry while Docker finishes a cleanup.
    // Never let two inventory passes race over the same reservations.
    this.recoveryLock ??= new Map();
    return runKeyed(this.recoveryLock, 'inventory', async () => {
      signal?.throwIfAborted();
      const recovery = new SessionRecovery(this, await this.ioContainerId(), onLog, signal);
      return recovery.run();
    });
  }

  async runningContainerId(sessionId, unavailable = () => agentMessage('agent.a14b4d584e08'), signal) {
    const containers = await this.sessionContainers(sessionId, signal);
    if (containers.length !== 1 || containers[0].State !== 'running') throw new Error(unavailable());
    return containers[0].Id;
  }

  async sessionContainers(sessionId, signal) {
    // Listing containers also resolves image metadata in dockerd. Boot probes and
    // cancellation already know the immutable ID returned by create or recovery.
    const id = this.knownContainers.get(sessionId)?.id;
    if (id) {
      let detail;
      try { detail = await this.docker.inspect(id, { signal }); }
      catch (error) { if (error.statusCode === 404) return []; throw error; }
      const labels = detail.Config?.Labels;
      if (detail.Id !== id || labels?.['remote-device-farm.managed'] !== 'true' ||
          labels['remote-device-farm.agent'] !== this.config.agentId || labels['remote-device-farm.session'] !== sessionId) {
        throw new Error(diagnostic('docker.72a60ce6d9'));
      }
      return [{ Id: id, Labels: labels, State: detail.State.Status }];
    }
    const containers = await this.docker.listManaged(this.config.agentId, sessionId, { signal });
    return containers.filter((item) => item.Labels?.['remote-device-farm.session'] === sessionId);
  }

  capacity() {
    return host.capacity(this.docker, this.config, () => this.policy.slots);
  }

  serialPolicy(input) {
    const policy = validateNodePolicy(input);
    const current = this.startQueue.catch(() => {}).then(() => {
      this.policy = policy;
      return policy;
    });
    this.startQueue = current.catch(() => {});
    return current;
  }

  serialStart(sessionId, profile, adbPublicKey, onProgress = () => {}, options = {}) {
    onProgress({ stage: 'waiting_image' });
    const work = () => { options.signal?.throwIfAborted(); return this.start(sessionId, profile, adbPublicKey, onProgress, options); };
    const current = this.startQueue.catch(() => {}).then(work);
    this.startQueue = current.catch(() => {});
    return current;
  }

  async start(sessionId, profileInput, adbPublicKey, onProgress, { signal, onLog } = {}) {
    signal?.throwIfAborted();
    const report = progressReporter(onProgress);
    const profile = validateProfile(profileInput, this.config.allowedPrefixes, this.config.trustedPrefixes ?? []);
    assertProfileWithinPolicy(profile, this.policy);
    onLog?.({ code: 'session.profile_validated', message: agentMessage('agent.profile.checked', {}, 'ru'), severity: 'info', service: 'agent' });
    const existing = await this.sessionContainers(sessionId, signal);
    if (existing.length) {
      if (existing.length !== 1 || existing[0].State !== 'running') throw new Error(diagnostic('agent-control.4a4ef4befd'));
      const verified = await verifyRecovery(this, sessionId, existing[0].Id, signal);
      if (Boolean(verified.proxyOnly) !== Boolean(profile.proxyOnly) || verified.proxyGuard !== profile.proxyGuard) throw proxyError();
      if (!sameDisk(verified.virtualDevice, profile.virtualDevice)) throw new Error('virtual_device_mount_mismatch');
      this.knownContainers.set(sessionId, { id: existing[0].Id, disk: Boolean(verified.virtualDevice) });
      return { containerId: existing[0].Id, reusedContainer: true, ...(profile.virtualDevice ? { existingDisk: true } : {}), name: 'rdf-' + sessionId,
        ...(verified.proxyOnly && { proxyOnly: true, proxyGuard: verified.proxyGuard }), networkEnabled: verified.networkEnabled };
    }
    if (this.imageCheckFlight) await this.imageCheckFlight.catch(error => { if(error.code === 'image_check_cleanup') throw error; });
    signal?.throwIfAborted();
    if (this.imageCheckCleanupError) {
      // Only process startup may reclaim builders. A build may be live now.
      await this.imageValidator.recover();
      this.imageCheckCleanupError = null;
    }
    const capacity = await this.capacity();
    const hostInfo = await this.hostInfo();
    if (!hostInfo.kvm) throw new Error(diagnostic('agent-control.e79e433d86'));
    profile.gpuBackend = resolveGpuBackend(profile, hostInfo);
    onLog?.({ code: 'session.gpu_checked', message: agentMessage('agent.kvm.available', { p0: profile.gpuBackend || 'software' }, 'ru'), severity: 'info', service: 'agent' });
    return this.reservations.run(sessionId, () => capacity.occupied, capacity.host, profile, async () => {
      await this.docker.ensureImage(profile.image, report, { signal, auth: profile.registryAuth ?? null });
      await this.cache.touch(profile.image);
      signal?.throwIfAborted();
      report({ stage: 'creating' });
      const created = await this.docker.createEmulator({
        sessionId, agentId: this.config.agentId, selfContainerId: await this.ioContainerId(),
        profile, adbPublicKey, controlContainerId: this.config.selfContainerId, nvidiaXorgModuleDir: this.config.nvidiaXorgModuleDir, driDevice: this.config.driDevice, onLog, signal,
      });
      this.knownContainers.set(sessionId, { id: created.containerId, disk: Boolean(profile.virtualDevice) });
      if (signal?.aborted) {
        await this.stop(sessionId, onLog, false);
        signal.throwIfAborted();
      }
      return { ...created, networkEnabled: !profile.proxyOnly || Boolean(profile.proxy) };
    });
  }

  async stop(sessionId, onLog, captureDiagnostics = true) {
    const known = this.knownContainers.get(sessionId);
    const containers = await this.sessionContainers(sessionId);
    for (const container of containers) {
      if (captureDiagnostics && container.State !== 'removing') {
        await this.docker.captureDiagnostics?.(container.Id, sessionId, this.config.agentId, onLog, AbortSignal.timeout(3000));
      }
      onLog?.({ code: 'session.container_removing', message: agentMessage('agent.cleanup.container', { p0: container.Id }, 'ru'), severity: 'info', service: 'agent' });
      await this.docker.removeManaged(container.Id, sessionId, this.config.agentId);
    }
    onLog?.({ code: 'session.networks_removing', message: agentMessage('agent.cleanup.networks', {}, 'ru'), severity: 'info', service: 'agent' });
    await this.docker.removeSessionNetworks(sessionId, this.config.agentId, await this.ioContainerId());
    // A retry can see a 404 for the original ID after network cleanup failed.
    // Disk leases still require a fresh inventory, even when no labels remain.
    if (known?.disk || containers.some(c => c.Labels?.['remote-device-farm.virtual-device'])) {
      this.knownContainers.delete(sessionId);
    }
    if ((await this.sessionContainers(sessionId)).length) throw new Error(agentMessage('agent.e7e47949c94a'));
    this.knownContainers.delete(sessionId);
    onLog?.({ code: 'session.cleanup_complete', message: agentMessage('agent.cleanup.completed', {}, 'ru'), severity: 'info', service: 'agent' });
    return { stopped: true, ...(known && { removedContainerId: known.id }) };
  }

  async androidProxy(sessionId, params, { signal, deadline }) {
    signal.throwIfAborted();
    const id = await this.runningContainerId(sessionId, () => 'android_proxy_unavailable', signal);
    signal.throwIfAborted();
    const detail = await this.docker.inspect(id, { signal, timeoutMs: 5000 });
    signal.throwIfAborted();
    const labels = detail.Config?.Labels;
    const networks = detail.NetworkSettings?.Networks;
    const { agentId } = this.config;
    const name = proxyNetwork(sessionId);
    if (detail.Id !== id || !labels?.[PROXY_ONLY] || labels['remote-device-farm.agent'] !== agentId ||
        labels['remote-device-farm.session'] !== sessionId || labels['remote-device-farm.managed'] !== 'true') throw proxyError();
    const attached = networks?.[name] && networks['rdf-m-' + sessionId] && Object.keys(networks).length === 2;
    if (params.op === 'status' && !attached) throw proxyError();
    const verify = async () => {
      if (!attached) throw proxyError();
      const bridge = await this.docker.inspectNetwork(name, { signal, timeoutMs: 5000 });
      signal.throwIfAborted();
      this.docker.validateNetwork(bridge, name, sessionId, agentId, 'proxy');
      if (!bridge.Containers?.[id] || !bridge.Containers[labels[PROXY_ONLY]] ||
          Object.keys(bridge.Containers).length !== 2) throw proxyError();
      await verifyGuard(this.docker, detail, sessionId, agentId, this.config.selfContainerId, signal);
    };
    return gatewayOperation(this.docker, sessionId, agentId, labels[PROXY_ONLY], params, { signal, deadline, verify });
  }

  async setEgress(sessionId, enabled) {
    const containerId = await this.runningContainerId(sessionId, () => diagnostic('agent-control.a14b4d584e'));
    return this.docker.setEgress(containerId, sessionId, this.config.agentId, enabled);
  }

  async networkInspector(sessionId, params) {
    const containerId = await this.runningContainerId(sessionId);
    if (params.op === 'start' && Object.hasOwn((await this.docker.inspect(containerId)).Config?.Labels ?? {}, PROXY_ONLY)) {
      throw new Error('android_proxy_locked');
    }
    return inspectNetwork(this.docker, containerId, sessionId, this.config.agentId, params, this.packets, this.networkProxy);
  }

  async cameraImage(sessionId, params) {
    const containerId = await this.runningContainerId(sessionId);
    return this.docker.cameraImage(containerId, sessionId, this.config.agentId, params);
  }

  async emuConsole(sessionId, args) {
    const containerId = await this.runningContainerId(sessionId, () => diagnostic('agent-control.a14b4d584e'));
    return this.docker.emuConsole(containerId, sessionId, this.config.agentId, args);
  }
}
