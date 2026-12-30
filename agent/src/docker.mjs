import { diagnostic } from './diagnostics.mjs';
import { agentMessage } from './messages.mjs';
import { persistentContainer, prepareDisk, stopWriter, verifyDisk } from './virtual-disk.mjs';
import { removePacketCaptures } from './packet-capture.mjs';
import { removeNetworkProxies } from './network-proxy-container.mjs';
import { diagnosticReporter, diagnosticSecrets, diagnosticSeverity, dockerLogLines } from './session-diagnostics.mjs';
import { ContainerPerformance } from './container-performance.mjs';
import { applyCameraImage } from './camera-image.mjs';
import { runEmuConsole, validateEmuConsoleArgs } from './emu-console.mjs';
import { FrameStore, verifyFrameMount } from './frame-store.mjs';
import { DockerTransport } from './docker-transport.mjs';
import { emulatorConfig, SD_CARD_LAUNCH_SCRIPT } from './docker-emulator-config.mjs';
import { assignEmulatorIdentity, markEmulatorBoot } from './emulator-identity.mjs';
import { configureEmulatorRadios, supportsEmulatorRadios, validateRadioEnvironment } from './emulator-radios.mjs';
import { startGateway, configureProtectedEmulator, gatewayOperation } from './proxy-only/container.mjs';
import { checkGate, gateCommand, sealGuest } from './proxy-only/guard-gate.mjs';
import { proxyError, SESSION_GUARD } from './proxy-only/policy.mjs';
import * as networkOps from './docker-networks.mjs';

export { contractEnv, EMULATOR_CONTRACT, CONTRACT_ADB_OPTIONS, SD_CARD_LAUNCH_SCRIPT } from './docker-emulator-config.mjs';
export { sessionNetworks, egressBridgeName, managementBridgeName } from './docker-networks.mjs';

/** Docker's X-Registry-Auth header for one pull or push; the credentials are never stored by the agent. */
export function registryAuthHeader(auth) {
  if (!auth) return {};
  const json = JSON.stringify({ username: auth.username, password: auth.password, serveraddress: auth.serveraddress });
  // Docker Engine uses Go base64.URLEncoding, which requires trailing '=' padding.
  const encoded = Buffer.from(json).toString('base64').replaceAll('+', '-').replaceAll('/', '_');
  return { 'X-Registry-Auth': encoded };
}

export class DockerClient extends DockerTransport {
  constructor(socketPath, frameControlId = null) {
    super(socketPath);
    this.frames = frameControlId ? new FrameStore(this, frameControlId) : null;
    this.performance = new ContainerPerformance(this);
  }

  async ensureImage(image, onProgress = () => {}, { signal, auth = null } = {}) {
    onProgress({ stage: 'checking_image' }); signal?.throwIfAborted();
    try { await this.request('GET', `/images/${encodeURIComponent(image)}/json`, undefined, { signal }); return; }
    catch (error) { if (!/No such image|404/.test(String(error.message))) throw error; }
    onProgress({ stage: 'downloading' });
    const layers = new Map();
    const emit = value => {
      if (value.error || value.errorDetail?.message) throw new Error(String(value.errorDetail?.message || value.error).slice(0, 1024));
      if (typeof value.id === 'string' && value.id.length < 256 && value.status === 'Downloading') {
        const current = value.progressDetail?.current, total = value.progressDetail?.total;
        if (Number.isSafeInteger(current) && current >= 0 && Number.isSafeInteger(total) && total > 0 && current <= total) {
          if (layers.size >= 4096 && !layers.has(value.id)) throw new Error(diagnostic('docker.09bb030f22'));
          layers.set(value.id, { current, total });
        }
      }
      if (['Download complete', 'Pull complete', 'Already exists'].includes(value.status) && layers.has(value.id)) {
        const layer = layers.get(value.id); layer.current = layer.total;
      }
      const counts = [...layers.values()];
      const currentBytes = counts.reduce((sum, layer) => sum + layer.current, 0);
      const totalBytes = counts.reduce((sum, layer) => sum + layer.total, 0);
      onProgress({ stage: 'downloading', ...(totalBytes ? { currentBytes, totalBytes, percent: Math.floor(currentBytes * 100 / totalBytes) } : {}),
        ...(typeof value.status === 'string' ? { detail: value.status.slice(0, 256) } : {}) });
    };
    const response = await this.request('POST', `/images/create?fromImage=${encodeURIComponent(image)}`, undefined,
      { maxBytes: 64 * 1024 * 1024, timeoutMs: 60 * 60_000, onJsonEvent: emit, signal, headers: registryAuthHeader(auth) });
    // Also handle injected transports and older non-streaming callers returning a single JSON error.
    if (response && typeof response === 'object') emit(response);
    else if (typeof response === 'string') for (const line of response.split('\n')) if (line.trim()) emit(JSON.parse(line));
    signal?.throwIfAborted();
    await this.request('GET', `/images/${encodeURIComponent(image)}/json`, undefined, { signal });
  }

  async hasNvidiaRuntime() {
    const info = await this.request('GET', '/info');
    return Boolean(info?.Runtimes?.nvidia);
  }

  async inspectNetwork(name, options) {
    return this.request('GET', `/networks/${encodeURIComponent(name)}`, undefined, options);
  }

  ensureNetwork(name, sessionId, agentId, purpose) {
    return networkOps.ensureNetwork(this, name, sessionId, agentId, purpose);
  }

  validateNetwork(current, name, sessionId, agentId, purpose) {
    return networkOps.validateNetwork(current, name, sessionId, agentId, purpose);
  }

  connectAgentToManagement(name, selfContainerId, recovery) {
    return networkOps.connectAgentToManagement(this, name, selfContainerId, recovery);
  }

  async ensureSessionNetworks(sessionId, agentId, selfContainerId) {
    const names = networkOps.sessionNetworks(sessionId);
    await this.ensureNetwork(names.management, sessionId, agentId, 'management');
    await this.connectAgentToManagement(names.management, selfContainerId);
    await this.ensureNetwork(names.egress, sessionId, agentId, 'egress');
    return names;
  }

  async createEmulator(input) {
    const { sessionId, agentId, selfContainerId, profile, onLog, signal } = input;
    signal?.throwIfAborted();
    const name = `rdf-${sessionId}`;
    const { body, image, contract } = await emulatorConfig(this, input);
    signal?.throwIfAborted();
    if (profile.proxyOnly && (!contract || profile.privileged)) throw proxyError();
    validateRadioEnvironment(body, image);
    const disk = profile.virtualDevice ? await prepareDisk(this, agentId, profile, image, body) : null;
    // Older launchers forward -android-serialno straight to the SDK. Only
    // retain it for a disk that was already initialized with that argument.
    const androidSerial = contract && !supportsEmulatorRadios(image) && !disk?.hasIdentity
      ? undefined : assignEmulatorIdentity(body, sessionId, profile, contract, disk);
    if (contract) configureEmulatorRadios(body, image, androidSerial, disk);
    const firstBoot = markEmulatorBoot(body, profile, disk, androidSerial);
    // Temporary AVDs live outside the writable layer so Docker can retire the
    // container snapshot without walking guest data. Persistent disks mount /rdf-data.
    if (contract && !disk) {
      body.HostConfig.Mounts ??= [];
      body.HostConfig.Mounts.push({ Type: 'volume', Target: '/android-home', VolumeOptions: { Labels: {
        'remote-device-farm.avd': 'true', 'remote-device-farm.agent': agentId, 'remote-device-farm.session': sessionId,
      } } });
    }
    const containerName = disk?.containerName ?? name;
    let created, frame, gateway;
    try {
      signal?.throwIfAborted();
      const networks = await this.ensureSessionNetworks(sessionId, agentId, selfContainerId);
      signal?.throwIfAborted();
      if (this.frames && contract && profile.gpuBackend === 'cuda' && !disk?.existing) {
        frame = await this.frames.prepare(sessionId, selfContainerId, signal, body.HostConfig.Tmpfs);
        if (frame) (body.HostConfig.Mounts ??= []).push(frame);
        signal?.throwIfAborted();
      }
      body.HostConfig.NetworkMode = networks.management;
      body.NetworkingConfig.EndpointsConfig = { [networks.management]: { Aliases: [name] } };
      if (profile.proxyOnly) {
        gateway = await startGateway(this, sessionId, agentId, input.controlContainerId, networks.egress);
        configureProtectedEmulator(body, gateway);
        gateCommand(body, image, gateway);
        signal?.throwIfAborted();
      }
      created = await this.request('POST', `/containers/create?name=${encodeURIComponent(containerName)}`, body);
      // Never interrupt a mutating Docker call. Its response is needed for rollback.
      if (frame || disk || gateway) {
        const detail = await this.inspect(created.Id, { signal });
        if (gateway) checkGate(detail, sessionId, agentId, created.Id, body);
        if (frame) verifyFrameMount(detail, frame);
        if (disk) await verifyDisk(this, detail, agentId, profile.virtualDevice, [profile.image.split('@')[0]]);
      }
      signal?.throwIfAborted();
      await this.request('POST', `/containers/${encodeURIComponent(created.Id)}/start`);
      signal?.throwIfAborted();
      if (!profile.proxyOnly) {
        await this.request('POST', `/networks/${encodeURIComponent(networks.egress)}/connect`, { Container: created.Id });
      } else {
        const detail = await this.inspect(created.Id, { signal });
        if (detail.Id !== created.Id || !gateway) throw proxyError();
        const release = await sealGuest(this, detail, sessionId, agentId, body, gateway.image, signal);
        if (profile.proxy) await gatewayOperation(this, sessionId, agentId, gateway.id, { op: 'set', proxy: profile.proxy }, { signal });
        await release();
      }
    } catch (error) {
      // The create request can succeed in Docker while its HTTP response is
      // lost. Resolve by the deterministic name and verify labels before
      // deleting, so this does not leave an untracked running emulator.
      if (!signal?.aborted) await this.captureDiagnostics(created?.Id || containerName, sessionId, agentId, onLog, AbortSignal.timeout(3000));
      await this.removeManaged(created?.Id || containerName, sessionId, agentId).catch(() => {});
      await this.removeSessionNetworks(sessionId, agentId, selfContainerId).catch(() => {});
      throw error;
    }
    return { containerId: created.Id, name, firstBoot, ...(gateway && { proxyOnly: true, proxyGuard: SESSION_GUARD }), ...(androidSerial && { androidSerial }), ...(frame ? { frameMapped: true } : {}), ...(disk ? { existingDisk: disk.existing } : {}) };
  }

  // Create the per-session FAT image before running the original image's full command.
  // Keep it outside /tmp, which the Google launcher cleans during startup.
  async addSdcardEntrypoint(body, profile, sdCardMb) {
    const image = await this.request('GET', `/images/${encodeURIComponent(profile.image)}/json`);
    const original = [...(body.Entrypoint ?? image.Config?.Entrypoint ?? []), ...(body.Cmd ?? image.Config?.Cmd ?? [])];
    if (!original.length) throw new Error(diagnostic('docker.ad6bacb5c1'));
    body.Env.push(`RDF_SD_CARD_MB=${sdCardMb}`);
    body.Entrypoint = ['/bin/sh', '-ec', SD_CARD_LAUNCH_SCRIPT, 'rdf-sdcard', ...original];
    body.Cmd = [];
  }

  async inspect(containerId, options) {
    return this.request('GET', `/containers/${encodeURIComponent(containerId)}/json`, undefined, options);
  }

  setEgress(containerId, sessionId, agentId, enabled) {
    return networkOps.setEgress(this, containerId, sessionId, agentId, enabled);
  }

  // Runs an allowlisted emulator console command inside the session's emulator container.
  async emuConsole(containerId, sessionId, agentId, args) {
    const valid = validateEmuConsoleArgs(args);
    const current = await this.inspect(containerId);
    const labels = current.Config?.Labels || {};
    if (labels['remote-device-farm.managed'] !== 'true' ||
        labels['remote-device-farm.agent'] !== agentId ||
        labels['remote-device-farm.session'] !== sessionId) {
      throw new Error(diagnostic('docker.ceaadf1e6b'));
    }
    if (current.State?.Running === false) throw new Error(diagnostic('docker.fd94cd4a7f'));
    return runEmuConsole(this, containerId, valid);
  }

  cameraImage(containerId, sessionId, agentId, params) { return applyCameraImage(this, containerId, sessionId, agentId, params); }

  async removeSessionNetworks(sessionId, agentId, selfContainerId) {
    await this.frames?.remove(sessionId, agentId);
    return networkOps.removeSessionNetworks(this, sessionId, agentId, selfContainerId);
  }

  async listManaged(agentId, sessionId, options) {
    const label = [`remote-device-farm.agent=${agentId}`, 'remote-device-farm.managed=true'];
    if (sessionId) label.push(`remote-device-farm.session=${sessionId}`);
    const filters = encodeURIComponent(JSON.stringify({ label }));
    return this.request('GET', `/containers/json?all=1&filters=${filters}`, undefined, options);
  }

  async listManagedNetworks(agentId, options) {
    const filters = encodeURIComponent(JSON.stringify({ label: [`remote-device-farm.agent=${agentId}`, 'remote-device-farm.managed=true'] }));
    return this.request('GET', `/networks?filters=${filters}`, undefined, options);
  }

  async captureDiagnostics(containerId, sessionId, agentId, onLog, signal) {
    const report = diagnosticReporter(onLog);
    try {
      const detail = await this.inspect(containerId, { signal });
      if (detail.Config?.Labels?.['remote-device-farm.session'] !== sessionId ||
          detail.Config?.Labels?.['remote-device-farm.agent'] !== agentId) throw new Error(diagnostic('docker.837d6b37ec'));
      const state = detail.State || {};
      const secrets = diagnosticSecrets(detail.Config?.Env);
      const emit = diagnosticReporter(onLog, secrets);
      emit('container.state', JSON.stringify({ containerId: detail.Id, status: state.Status, running: state.Running,
        exitCode: state.ExitCode, oomKilled: state.OOMKilled, error: state.Error,
        startedAt: state.StartedAt, finishedAt: state.FinishedAt,
        performance: this.performance.latest(containerId) }), state.OOMKilled || state.Error || state.ExitCode ? 'error' : 'info', 'emulator');
      const raw = await this.requestRaw('GET', `/containers/${encodeURIComponent(containerId)}/logs?stdout=1&stderr=1&timestamps=1&tail=2000`,
        undefined, { maxBytes: 2 * 1024 * 1024, timeoutMs: 5000, signal });
      for (const { stream, text } of dockerLogLines(raw, detail.Config?.Tty === true)) {
        const lines = text.replace(/-----BEGIN [\s\S]*?(?:-----END [^\n]+-----|$)/g, '[redacted key]').split(/\r?\n/).filter(Boolean);
        for (const line of lines) {
          signal?.throwIfAborted();
          await emit('container.' + stream, line, diagnosticSeverity(line, stream), 'emulator');
        }
      }
      await emit('container.output_captured', agentMessage('agent.diagnostics.snapshot', {}, 'ru'), 'info', 'emulator');
    } catch (error) { report('container.diagnostics_failed', agentMessage('agent.diagnostics.failed', { p0: error.message }, 'ru'), 'warning'); }
  }

  async removeManaged(containerId, sessionId, agentId, { timeoutMs } = {}) {
    let current;
    try {
      current = await this.inspect(containerId);
    } catch (error) {
      if (error.statusCode === 404) return;
      throw error;
    }
    const labels = current.Config?.Labels || {};
    if (!current.Id || labels['remote-device-farm.managed'] !== 'true' ||
        labels['remote-device-farm.agent'] !== agentId ||
        labels['remote-device-farm.session'] !== sessionId) {
      throw new Error(diagnostic('docker.72a60ce6d9'));
    }
    // A booting emulator can keep saturating the disk while dockerd resolves
    // helper inventory. Stop guest I/O first, using the already verified ID.
    const persistent = persistentContainer(current);
    if (current.State?.Running && !persistent) {
      try { await this.request('POST', `/containers/${encodeURIComponent(current.Id)}/kill?signal=SIGKILL`); }
      catch (error) {
        if (error.statusCode === 404) return;
        if (error.statusCode !== 409) throw error;
      }
    }
    // Removal of a large writable layer can outlive the ordinary API timeout.
    // Pin retries to the inspected ID so reusing a name cannot remove another container.
    const id = encodeURIComponent(current.Id);
    // Give the SDK 105 s for a Quick Boot write, then allow time for volume
    // sync and removal within the 140 s control deadline. Respect shorter callers.
    const quickBoot = persistent && current.Config.Env?.includes('RDF_QUICK_BOOT=1');
    timeoutMs ??= quickBoot ? 125_000 : 90_000;
    const deadline = Date.now() + timeoutMs;
    if (current.State?.Status !== 'removing') {
      if (persistent && current.State?.Running) {
        await stopWriter(this, id, Math.min(quickBoot ? 115_000 : 30_000, timeoutMs));
      }
      const flags = persistent ? 'force=false&v=false' : 'force=true&v=true';
      await removePacketCaptures(this,sessionId,agentId);
      await removeNetworkProxies(this, sessionId, agentId);
      try {
        await this.request('DELETE', `/containers/${id}?${flags}`, undefined,
          { timeoutMs: persistent ? Math.max(1, deadline - Date.now()) : timeoutMs });
        return;
      } catch (error) {
        if (error.statusCode === 404) return;
        if (!/already in progress|Docker API request timed out/i.test(String(error.message))) throw error;
      }
    }
    // Docker may still be deleting after its HTTP connection timed out. An
    // in-progress response is not a failure or permission to release the slot.
    for (;;) {
      let remaining;
      try { remaining = await this.request('GET', `/containers/${id}/json`, undefined, { timeoutMs: 5000 }); }
      catch (error) {
        if (error.statusCode === 404) return;
        throw error;
      }
      const owner = remaining.Config?.Labels || {};
      if (remaining.Id !== current.Id || owner['remote-device-farm.managed'] !== 'true' ||
          owner['remote-device-farm.agent'] !== agentId || owner['remote-device-farm.session'] !== sessionId) {
        throw new Error(diagnostic('docker.3cc6ad0f8b'));
      }
      const left = deadline - Date.now();
      if (left <= 0) {
        const error = new Error(diagnostic('docker.8ac5fbcb52'));
        const age = Date.now() - Date.parse(remaining.State?.FinishedAt);
        if (remaining.State?.Status === 'removing' && age >= 0 && age < 10 * 60_000) error.code = 'container_removal_pending';
        throw error;
      }
      await new Promise(resolve => setTimeout(resolve, Math.min(1000, left)));
    }
  }
}
