import { proxyError, SESSION_GUARD } from '../proxy-only/policy.mjs';
import { diagnostic } from '../diagnostics.mjs';
import { lockedRotation, usesMappedEncoder } from '../nvenc-rotation.mjs';
import { NetworkInspector } from '../network-inspector.mjs';
import { agentMessage } from '../messages.mjs';
import { androidCapabilities } from './android-capabilities.mjs';
import { diagnosticReporter } from '../session-diagnostics.mjs';
import { DeviceProvider } from './base.mjs';
import { EmulatorSetupJournal } from './emulator-setup-journal.mjs';
import { initializeEmulator } from './emulator-setup.mjs';
import { beginEmulatorReconnect, probeRecoveredEmulators, recoverEmulators } from './emulator-recovery.mjs';
import { resolveGpuBackend } from '../docker-options.mjs';
import { androidOps, checkedStreamMaxSize } from './android-ops.mjs';
import { AndroidTraceCapture, recordAndroidTrace, sampleAndroidProcesses } from '../android-performance.mjs';
import { validateVirtualDevice } from '../virtual-disk.mjs';
import { validateProfile } from '../config.mjs';
import { waitForAndroidBoot } from '../android-boot.mjs';
import { progressReporter } from '../startup-progress.mjs';
import { MAX_NODE_SLOTS, assertProfileWithinPolicy, validateNodePolicy } from '../node-policy.mjs';

const CLEANUP_ALERT_AFTER = 3;

// Android Emulator in a Docker container, managed through the privileged agent-control process.
// Everything Docker-specific (containers, per-session networks, KVM, slot capacity, egress) lives here.
export class EmulatorProvider extends DeviceProvider {
  constructor({ control, adb, streams, appTransfers, envTools, slotReservations, metrics, config, alert = () => {} }) {
    super({ kind: 'emulator', platform: 'android' });
    Object.assign(this, { control, adb, streams, slotReservations, metrics, config, alert });
    this.policy = { revision: 0, slots: Math.min(config.slots, MAX_NODE_SLOTS), slotCpu: 16, slotMemoryMb: 65536 };
    this.recoveryDiagnostics = [];
    this.pendingDiskChanges = new Set();
    this.setupJournal = new EmulatorSetupJournal(config.stateDir);
    this.shared = androidOps({ adb, streams, appTransfers, emulator: true });
    this.envTools = envTools;
    this.inspector = new NetworkInspector(adb, control);
    this.performanceCapture = null;
    this.traceCapture = new AndroidTraceCapture();
  }

  get ops() {
    return {
      ...this.shared,
      rotate: async (s, p, { sessionId }) => {
        if (!s.captureDisplay && usesMappedEncoder(this.config, s)) {
          const source = this.streams.controlStream(sessionId, s.serial);
          const resume = await source?.pauseForRotation?.();
          try {
            const result = await this.adb.rotate(s.serial, p.orientation, { emulator: true });
            // Keep the verified angle even when the last viewer disconnected.
            // An unverified Android viewport must use the composed display.
            try { s.displayRotation = await lockedRotation(this.adb, s.serial, p.orientation); }
            catch { s.captureDisplay = true; delete s.displayRotation; }
            await this.streams.captureRotatedDisplay(sessionId, s.serial, s.displayRotation);
            return result;
          } finally { resume?.(); }
        }
        // Emulator WebRTC can keep sending the natural framebuffer after Android rotates.
        s.captureDisplay = true;
        await this.streams.captureRotatedDisplay(sessionId, s.serial);
        return this.adb.rotate(s.serial, p.orientation, { emulator: true });
      },
      'android-proxy': (s, params, { sessionId, options }) => this.changeProxy(sessionId, s, params, options),
      network: async (s, p, { sessionId }) => {
        if (s.proxyOnly) throw new Error('android_proxy_locked');
        if (typeof p.enabled !== 'boolean') throw new Error(agentMessage('agent.1fa0375b158e'));
        const result = await this.control.setEgress(sessionId, p.enabled);
        s.networkEnabled = result.enabled;
        return result;
      },
      'android-snapshots': (session, params, { sessionId }) => {
        if (!session.virtualDevice || !session.containerId) throw new Error('snapshot_unavailable');
        return this.control.androidSnapshots(sessionId, session.containerId, session.virtualDevice, params);
      },
      'network-inspector': (s, p, { sessionId }) => {
        if (s.proxyOnly && p.op === 'start') throw new Error('android_proxy_locked');
        return this.inspector.command(sessionId, s.serial, p);
      },
      'performance-container': (_s, _p, { sessionId }) => this.control.containerPerformance(sessionId),
      'performance-processes': (s) => this.capturePerformance(s, sampleAndroidProcesses),
      'performance-trace-open': (s, { traceId }, { sessionId }) => this.traceCapture.open(sessionId, traceId,
        signal => this.capturePerformance(s, recordAndroidTrace, signal)),
      'performance-trace-read': (_s, { traceId, offset }, { sessionId }) => this.traceCapture.read(sessionId, traceId, offset),
      'performance-trace-release': (_s, { traceId }, { sessionId }) => { this.traceCapture.release(sessionId, traceId); },
      camera: (s, p, { sessionId }) => this.control.cameraImage(sessionId, p),
      env: (s, p, ctx) => {
        if (s.proxyOnly && p.op === 'proxy') throw new Error('android_proxy_locked');
        return p.op === 'read' ? this.envTools.read(s.serial, ctx) : this.envTools.apply(s.serial, p.op, p.params, ctx);
      },
    };
  }

  async capturePerformance(session, capture, parentSignal) {
    if (this.performanceCapture) {
      const error = new Error(agentMessage('performance.busy'));
      error.code = 'performance_busy';
      throw error;
    }
    const controller = new AbortController();
    this.performanceCapture = controller;
    session.performanceAbort = controller;
    const signal = parentSignal ? AbortSignal.any([parentSignal, controller.signal]) : controller.signal;
    try { return await capture(this.adb, session.serial, signal); }
    finally {
      this.performanceCapture = null;
      session.performanceAbort = null;
    }
  }

  get nodeOps() {
    return {
      'virtual-device-status': () => this.control.virtualDeviceStatus(),
      'virtual-device-usage': params => this.control.virtualDeviceUsage(params?.virtualDevice),
      'virtual-device-delete': params => this.withDiskChange(params?.virtualDevice,
        () => this.control.virtualDeviceDelete(params?.virtualDevice, params?.confirmId)),
      'set-policy': (params) => this.applyPolicy(params?.policy),
      // Image catalog of the image builder node: Google system images, builds and pushes to the registry.
      'emulator-catalog-status': () => this.control.emulatorCatalogStatus(),
      'emulator-catalog': (params) => this.control.emulatorCatalog(params?.refresh === true, params?.proxy),
      'emulator-build': (params) => this.control.emulatorBuild(params?.packages, params?.target, params?.proxy),
      'emulator-cancel': (params) => this.control.emulatorCancel(params?.jobId),
      'image-cache': (params, { signal } = {}) => this.control.imageCache(params?.protectedRefs ?? [], signal),
      'image-cache-untag': (params, { signal } = {}) => this.control.imageCacheUntag(params?.target, params?.protectedRefs,
        { signal, timeoutMs: params?.timeoutMs }),
      // Legacy brokers disconnect the request after one minute without closing the link.
      'image-cache-remove': (params, { signal } = {}) => {
        const untaggedOnly = params?.untaggedIds !== undefined;
        const approved = params?.approved;
        if (untaggedOnly && params.ids !== undefined || approved !== undefined && (untaggedOnly ||
          params.ids !== undefined || typeof approved?.revision !== 'string' || !/^[a-f0-9]{64}$/.test(approved.revision))) {
          throw new Error('image_cache_invalid');
        }
        const ids = approved ? [approved.id] : untaggedOnly ? params.untaggedIds : params?.ids;
        return this.control.imageCacheRemove(ids, params?.protectedRefs ?? [], {
          signal, timeoutMs: params?.timeoutMs === undefined ? 50_000 : params.timeoutMs,
          ...(untaggedOnly && { untaggedOnly: true }),
          ...(approved && { revision: approved.revision }),
        });
      },
      'image-prewarm': (params) => this.control.prewarmImage(params?.image, params?.auth ?? null),
      'emulator-jobs': (params) => this.control.emulatorJobs(params?.acknowledged ?? [], params?.jobId),
    };
  }

  sessionCapabilities(entry) { return entry.details?.capabilities ?? androidCapabilities(this.capabilities, null).capabilities; }

  describe(entry) {
    // A reconnect may be the broker's only evidence of boot. A blocked cleanup still owns
    // the slot but can never count as a successful boot, even if the device was ready once.
    const preparing = entry.startupPending === true || entry.cleanupPending === true;
    return { ...(entry.details ?? androidCapabilities(this.capabilities, null)),
      containerId: entry.containerId, networkEnabled: entry.networkEnabled, ...(entry.proxyOnly && { proxyOnly: true }),
      ...(entry.proxyOnly && !preparing && entry.proxyGuard === SESSION_GUARD && { proxyGuard: entry.proxyGuard }),
      ...(entry.virtualDevice && { virtualDevice: entry.virtualDevice }),
      ...(entry.recoveryPending && { recoveryPending: true }),
      preparing, bootReady: !preparing && entry.bootReady === true };
  }

  recover() { return recoverEmulators(this); }

  beginReconnect() { beginEmulatorReconnect(this.sessions); }

  async changeProxy(sessionId, entry, params, options) {
    if (!entry.proxyOnly) throw new Error('android_proxy_unavailable');
    options?.signal?.throwIfAborted();
    const revision = Symbol();
    entry.proxyRevision = revision;
    try {
      const result = await this.control.androidProxy(sessionId, params, options);
      if (entry.proxyRevision === revision) {
        entry.networkEnabled = result.configured;
        delete entry.proxyRetryAt;
      }
      return result;
    } catch (error) {
      // A lost response proves neither a successful clear nor a working route.
      if (entry.proxyRevision === revision) {
        entry.networkEnabled = null;
        if (params.op === 'status') entry.proxyRetryAt = Date.now() + 15_000;
        else delete entry.proxyRetryAt;
      }
      throw error;
    } finally {
      if (entry.proxyRevision === revision) delete entry.proxyRevision;
    }
  }

  maintain(options) {
    for (const [id, entry] of this.sessions) {
      if (entry.proxyOnly && entry.networkEnabled == null && entry.proxyRunning !== false &&
          !(entry.proxyRetryAt > Date.now()) && !entry.proxyRevision && !entry.cleanupPending && !entry.startupPending) {
        void this.changeProxy(id, entry, { op: 'status' }).catch(() => {});
      }
    }
    return probeRecoveredEmulators(this, options);
  }

  async reconcile() {
    // Inventory can be older than a concurrent start. Only reconcile the
    // exact reservations that were already eligible when the scan began.
    const candidates = [...this.sessions].filter(([, e]) => !e.startupPending || e.recoveryPending || e.cleanupPending);
    if (!candidates.length) return [];
    const running = new Map((await this.control.inventory()).filter(c => c.running).map(c => [c.containerId, c]));
    for (const [id, entry] of candidates) {
      if (!entry.proxyOnly || this.sessions.get(id) !== entry || entry.cleanupPending) continue;
      const item = running.get(entry.containerId);
      if (item?.sessionId !== id || typeof item.proxyRunning !== 'boolean') continue;
      entry.proxyRunning = item.proxyRunning;
      if (!item.proxyRunning) {
        // Invalidate a status request from before the helper stopped.
        delete entry.proxyRevision;
        entry.networkEnabled = null;
      }
    }
    return candidates.filter(([id, e]) => this.sessions.get(id) === e &&
      (e.cleanupPending || !running.has(e.containerId))).map(([id]) => id);
  }

  // Emulator capacity is reported by the heartbeat's slots field, not as a physical device.
  async inventory() { return []; }

  tunnelTarget(s) { return { deviceTcp: { host: s.name, port: 5555 }, adbServer: 'isolated', serial: s.serial }; }

  // The control process guards Docker operations, but fetching metrics and the ADB key
  // happens before that IPC call. Reject competing mutations throughout this window too.
  async withDiskChange(device, work) {
    if (device === undefined) return work();
    const { id } = validateVirtualDevice(device);
    if (this.pendingDiskChanges.has(id)) throw new Error('virtual_device_disk_busy');
    this.pendingDiskChanges.add(id);
    try { return await work(); } finally { this.pendingDiskChanges.delete(id); }
  }

  start(sessionId, params, options) {
    return this.withDiskChange(params?.profile?.virtualDevice, () => this.startEmulator(sessionId, params, options));
  }

  async startEmulator(sessionId, params, { onProgress, onLog, signal } = {}) {
    signal?.throwIfAborted();
    const streamMaxSize = checkedStreamMaxSize(params?.streamMaxSize);
    const report = progressReporter(onProgress);
    const seenOutput = new Set();
    const emit = event => {
      if (/^container\.(stdout|stderr)$/.test(event.code)) {
        const key = event.code + ':' + event.message;
        if (seenOutput.has(key)) return;
        if (seenOutput.size >= 4000) seenOutput.delete(seenOutput.values().next().value);
        seenOutput.add(key);
      }
      onLog?.(event);
    };
    const log = diagnosticReporter(emit, Object.values(params?.profile?.containerEnv || {}));
    log('session.agent_start', agentMessage('agent.startCheck'));
    const host = await this.metrics();
    signal?.throwIfAborted();
    if (!host.kvm) throw new Error(agentMessage('agent.79aacfc01a6b'));
    const profile = validateProfile(params?.profile, this.config.allowedPrefixes, this.config.trustedPrefixes ?? []);
    assertProfileWithinPolicy(profile, this.policy);
    profile.gpuBackend = resolveGpuBackend(profile, host);
    return this.slotReservations.run(sessionId, () => [...this.sessions.values()].filter(entry => !entry.startupPending || entry.recoveryPending),
      { ...host, slots: this.policy.slots }, profile, async () => {
        const preparingAt = performance.now();
        const entry = { name: 'rdf-' + sessionId, serial: `rdf-${sessionId}:5555`,
          cpu: profile.cpu, memoryMb: profile.memoryMb, gpuBackend: profile.gpuBackend, streamMaxSize, startupPending: true };
        if (profile.proxyOnly) entry.proxyOnly = true;
        if (profile.virtualDevice) {
          const { id, ownerId, imageDigest } = profile.virtualDevice;
          entry.virtualDevice = { id, ownerId, imageDigest };
        }
        this.sessions.set(sessionId, entry);
        try {
          const key = await this.adb.publicKey(); signal?.throwIfAborted();
          if (!profile.virtualDevice?.requireExisting) await this.setupJournal.begin(sessionId);
          signal?.throwIfAborted();
          const created = await this.control.start(sessionId, profile, key, report, { signal, onLog: emit });
          if (profile.proxyOnly && (created.proxyOnly !== true || created.proxyGuard !== SESSION_GUARD)) throw proxyError();
          const bootingAt = performance.now();
          log('session.startup_timing', JSON.stringify({ phase: 'preparation', durationMs: Math.round(bootingAt - preparingAt) }));
          Object.assign(entry, created, { captureDisplay: Boolean(created.existingDisk), serial: `${created.name}:5555` });
          signal?.throwIfAborted();
          log('session.container_started', agentMessage('agent.containerStarted', { p0: created.containerId }));
          report({ stage: 'booting' });
          let lastProbeAt = 0, lastProbe = '', lastSnapshotAt = 0;
          await waitForAndroidBoot(this.adb, entry.serial, {
            onProbe: async message => {
              if (this.control.diagnostics && Date.now() - lastSnapshotAt > 30_000) {
                lastSnapshotAt = Date.now();
                await this.control.diagnostics(sessionId, emit, signal).catch(error => log('container.diagnostics_failed', error.message, 'warning'));
              }
              if (message !== lastProbe || Date.now() - lastProbeAt > 15_000) {
                log('session.boot_probe', message); lastProbe = message; lastProbeAt = Date.now();
              }
            },
            signal,
            isRunning: async (options) => (await this.control.inventory({ ...options, sessionId }))
              .some(container => container.containerId === entry.containerId && container.running === true),
          });
          log('session.startup_timing', JSON.stringify({ phase: 'android_boot', durationMs: Math.round(performance.now() - bootingAt) }));
          entry.details = await initializeEmulator(this.adb, this.capabilities, sessionId, entry, signal, log);
          signal?.throwIfAborted();
          await this.setupJournal.complete(sessionId);
          signal?.throwIfAborted();
          log('session.android_ready', agentMessage('agent.androidReady'));
          entry.bootReady = true;
          entry.startupPending = false;
          report({ stage: 'ready' });
          return this.describe(entry);
        } catch (error) {
          log('session.agent_start_failed', error.message, 'error');
          // Teardown finishes before releasing the reservation. A failed teardown keeps the session occupied.
          try {
            await this.control.stop(sessionId, { onLog: emit, captureDiagnostics: !signal?.aborted });
            this.sessions.delete(sessionId);
            await this.setupJournal.complete(sessionId).catch(() => {}); // Pruned on the next verified sweep.
          }
          catch (cleanupError) { entry.startupPending = false; entry.cleanupPending = true; entry.cleanupFailures = cleanupError.code === 'container_removal_pending' ? 0 : 1;
            log('session.cleanup_failed', cleanupError.message, 'error');
            this.onCleanupFailure(sessionId, entry, cleanupError); }
          throw error;
        }
      });
  }

  // Release only session resources. A virtual device keeps its disk until explicitly deleted.
  // Verify container removal before releasing the slot.
  async stop(sessionId, { onLog } = {}) {
    const entry = this.sessions.get(sessionId);
    this.traceCapture.dispose(sessionId);
    this.inspector.dispose(sessionId);
    const captureDiagnostics = !entry?.cleanupPending;
    if (entry) entry.cleanupPending = true;
    entry?.recoveryAbort?.abort(new Error(agentMessage('agent.edb6e60881d1')));
    const cleanup = await this.control.stop(sessionId, { onLog, captureDiagnostics });
    const confirmed = entry?.containerId && cleanup?.removedContainerId === entry.containerId;
    if (entry && !confirmed && (await this.control.inventory({ sessionId })).some(c => !entry.containerId || c.containerId === entry.containerId)) {
      throw new Error(agentMessage('agent.e7e47949c94a'));
    }
    this.sessions.delete(sessionId);
    if (entry?.startupPending) await this.setupJournal.complete(sessionId).catch(() => {});
  }

  // The slot stays blocked (the entry remains) and is retried every heartbeat; tell admins once it persists.
  onCleanupFailure(sessionId, entry, error) {
    if (entry.cleanupFailures !== CLEANUP_ALERT_AFTER) return;
    this.alert({ id: `cleanup:${sessionId}`, event: 'device.quarantined', kind: this.kind, deviceId: entry.containerId || sessionId,
      reason: diagnostic('emulator.926581fcd0', { p0: entry.cleanupFailures, p1: error.message }) });
  }

  async applyPolicy(input) {
    const requested = validateNodePolicy(input);
    this.policy = validateNodePolicy(await this.control.setPolicy(requested));
    return this.policy;
  }
}
