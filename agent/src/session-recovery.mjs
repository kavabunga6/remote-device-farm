import { recoveredIdentity } from './emulator-identity.mjs';
import { diagnostic } from './diagnostics.mjs';
import { agentMessage } from './messages.mjs';
import { gatewayOperation, PROXY_ONLY, proxyNetwork } from './proxy-only/container.mjs';
import { checkGate, verifyGuard } from './proxy-only/guard-gate.mjs';
import { SESSION_GUARD } from './proxy-only/policy.mjs';
import { sessionNetworks } from './docker-networks.mjs';
import { persistentContainer, verifyDisk } from './virtual-disk.mjs';
import { containerResources } from './control-host.mjs';

export const validSessionId = (value) => typeof value === 'string' && /^[a-zA-Z0-9-]{8,64}$/.test(value);

export function sessionAttachments(detail, sessionId) {
  const { management, egress } = sessionNetworks(sessionId);
  const networks = detail.NetworkSettings?.Networks;
  if (Object.hasOwn(detail.Config?.Labels ?? {}, PROXY_ONLY)) {
    const gateway = detail.Config.Labels[PROXY_ONLY];
    if (!/^[a-f0-9]{64}$/.test(gateway) || !networks?.[management] ||
        !networks[proxyNetwork(sessionId)] || Object.keys(networks).length !== 2) return null;
    return { management, egress, gateway, networkEnabled: false };
  }
  if (!networks?.[management] || Object.keys(networks).some(name => name !== management && name !== egress)) return null;
  return { management, egress, networkEnabled: Boolean(networks[egress]) };
}

export async function ensureSessionAttachments(docker, sessionId, agentId, attachments) {
  const network = await docker.ensureNetwork(attachments.management, sessionId, agentId, 'management');
  if (attachments.gateway) {
    const name = proxyNetwork(sessionId);
    const bridge = await docker.inspectNetwork(name);
    docker.validateNetwork(bridge, name, sessionId, agentId, 'proxy');
    // A dead gateway means offline. Never repair it by adding direct egress.
    const result = await gatewayOperation(docker, sessionId, agentId, attachments.gateway, { op: 'status' }).catch(() => null);
    attachments.networkEnabled = result?.configured ?? null;
  } else if (attachments.networkEnabled) await docker.ensureNetwork(attachments.egress, sessionId, agentId, 'egress');
  return network;
}

function requireIdentity(detail, containerId, sessionId, agentId) {
  const labels = detail.Config?.Labels;
  if (!containerId || detail.Id !== containerId || labels?.['remote-device-farm.managed'] !== 'true' ||
      labels['remote-device-farm.agent'] !== agentId || labels['remote-device-farm.session'] !== sessionId) {
    throw new Error(diagnostic('docker.72a60ce6d9'));
  }
}

async function checkSessionGuard(control, detail, sessionId, gateway, signal) {
  const { docker, config } = control;
  try {
    await verifyGuard(docker, detail, sessionId, config.agentId, config.selfContainerId, signal);
  } catch (error) {
    // Invalidate only the gateway pinned to this lease. A failed reset is
    // unconfirmed, never evidence that Android is offline or can be resumed.
    await gatewayOperation(docker, sessionId, config.agentId, gateway, { op: 'clear' }).catch(() => {});
    throw error;
  }
}

// Reconnect has no authority to adopt a different writer or create a lease.
// The caller holds the session lock, so a concurrent stop fences this check.
export async function verifyRecovery(control, sessionId, containerId, signal) {
  const { docker, config } = control;
  signal?.throwIfAborted();
  const items = await docker.listManaged(config.agentId, sessionId, { signal });
  if (items.length !== 1 || items[0].Id !== containerId) throw new Error(diagnostic('docker.72a60ce6d9'));
  const detail = await docker.inspect(containerId, { signal });
  requireIdentity(detail, containerId, sessionId, config.agentId);
  if (detail.State?.Status !== 'running') throw new Error(diagnostic('agent-control.recoveryNotRunning'));
  const disk = persistentContainer(detail)
    ? await verifyDisk(docker, detail, config.agentId, undefined, config.trustedPrefixes) : undefined;
  const attachments = sessionAttachments(detail, sessionId);
  if (!attachments) throw new Error(diagnostic('agent-control.recoveryUnexpectedNetworks'));
  signal?.throwIfAborted();
  if (attachments.gateway) await checkSessionGuard(control, detail, sessionId, attachments.gateway, signal);
  signal?.throwIfAborted();
  const network = await ensureSessionAttachments(docker, sessionId, config.agentId, attachments);
  signal?.throwIfAborted();
  await docker.connectAgentToManagement(attachments.management, await control.ioContainerId(), {
    network, emulator: detail, sessionId, agentId: config.agentId,
  });
  signal?.throwIfAborted();
  return { containerId, ...recoveredIdentity(detail.Config.Labels, sessionId, disk), ...(attachments.gateway && { proxyOnly: true, proxyGuard: SESSION_GUARD }), networkEnabled: attachments.networkEnabled, virtualDevice: disk };
}

function pendingCleanup(sessionId, containerId, error) {
  console.warn(diagnostic('agent-control.896be5ece8', { p0: sessionId, p1: error.message }));
  return {
    sessionId, containerId, name: 'rdf-' + sessionId, cpu: 0, memoryMb: 0,
    networkEnabled: false, cleanupPending: true,
  };
}

export function recoveredEntry(sessionId, container, detail, cleanupPending = false) {
  const name = 'rdf-' + sessionId;
  return {
    sessionId, containerId: container.Id, name, serial: name + ':5555',
    ...containerResources(detail),
    // Retain the software hint only. Container environment never grants GPU access.
    ...(Array.isArray(detail?.Config?.Env) && detail.Config.Env.includes('RDF_GPU=off') ? { gpuBackend: null } : {}),
    ...(detail?.Config?.Labels?.[PROXY_ONLY] && { proxyOnly: true }),
    networkEnabled: Boolean(detail?.NetworkSettings?.Networks?.[sessionNetworks(sessionId).egress]),
    cleanupPending,
  };
}

// A sweep owns its inventory and diagnostics. Concurrent starts, stops and
// retries use the control process's existing per-session locks.
export class SessionRecovery {
  constructor(control, ioContainerId, onLog, signal) {
    this.signal = signal;
    this.control = control;
    this.agentId = control.config.agentId;
    this.docker = control.docker;
    this.ioContainerId = ioContainerId;
    this.onLog = onLog;
    this.counts = new Map();
    this.recovered = [];
  }

  async run() {
    this.signal?.throwIfAborted();
    const existing = await this.docker.listManaged(this.agentId, undefined, { signal: this.signal });
    this.signal?.throwIfAborted();
    for (const item of existing) {
      const id = item.Labels?.['remote-device-farm.session'];
      this.counts.set(id, (this.counts.get(id) ?? 0) + 1);
      // A cached ID would hide duplicate containers from cleanup.
      this.control.knownContainers.delete(id);
    }
    for (const container of existing) {
      this.signal?.throwIfAborted();
      const id = container.Labels?.['remote-device-farm.session'];
      if (validSessionId(id)) await this.control.withSessionLock(id, () => this.restore(container, id));
    }
    const seen = new Set(this.recovered.map(entry => entry.sessionId));
    this.signal?.throwIfAborted();
    const networks = await this.docker.listManagedNetworks(this.agentId, { signal: this.signal });
    const candidates = new Set(networks.map(item => item.Labels?.['remote-device-farm.session']));
    for (const id of candidates) {
      this.signal?.throwIfAborted();
      if (!validSessionId(id) || seen.has(id)) continue;
      await this.control.withSessionLock(id, () => this.reconcileNetwork(id));
    }
    this.signal?.throwIfAborted();
    return this.recovered;
  }

  async reconcileNetwork(sessionId) {
    // A start may have created its networks after our first container listing.
    this.signal?.throwIfAborted();
    const late = await this.docker.listManaged(this.agentId, sessionId, { signal: this.signal });
    this.signal?.throwIfAborted();
    if (late.length) {
      for (const container of late) {
        if (container.Labels?.['remote-device-farm.session'] !== sessionId) {
          throw new Error(diagnostic('docker.837d6b37ec'));
        }
        await this.restore(container, sessionId);
      }
      return;
    }
    try {
      await this.docker.removeSessionNetworks(sessionId, this.agentId, this.ioContainerId);
    } catch (error) {
      this.recovered.push(pendingCleanup(sessionId, 'rdf-' + sessionId, error));
    }
  }

  async cleanup(sessionId, container, reason) {
    const { onLog, ioContainerId } = this;
    console.warn(diagnostic('agent-control.02e08f4710', { p0: sessionId, p1: reason }));
    try {
      const emit = event => onLog?.({ ...event, sessionId });
      await emit({ code: 'session.recovery_cleanup', message: agentMessage('agent.recovery.started', { p0: reason }, 'ru'), severity: 'warning', service: 'agent' });
      if (container.State !== 'removing') {
        await this.docker.captureDiagnostics?.(container.Id, sessionId, this.agentId, emit, AbortSignal.timeout(3000));
      }
      await this.docker.removeManaged(container.Id, sessionId, this.agentId);
      await this.docker.removeSessionNetworks(sessionId, this.agentId, ioContainerId);
      await onLog?.({ sessionId, code: 'session.recovery_cleanup_complete', message: agentMessage('agent.recovery.cleaned', {}, 'ru'), severity: 'info', service: 'agent' });
    } catch (error) {
      this.recovered.push(pendingCleanup(sessionId, container.Id, error));
    }
  }

  async restore(container, sessionId) {
    this.signal?.throwIfAborted();
    const detail = await this.docker.inspect(container.Id, { signal: this.signal });
    this.signal?.throwIfAborted();
    requireIdentity(detail, container.Id, sessionId, this.agentId);
    if ((detail.State?.Status ?? container.State) !== 'running') {
      return this.cleanup(sessionId, container, diagnostic('agent-control.recoveryNotRunning'));
    }
    let virtualDevice;
    if (persistentContainer(detail)) {
      try { virtualDevice = await verifyDisk(this.docker, detail, this.agentId, undefined, this.control.config.trustedPrefixes); }
      catch (error) {
        // Only positive evidence of an unsafe mount permits cleanup.
        if (!['virtual_device_invalid', 'virtual_device_mount_mismatch', 'virtual_device_volume_mismatch'].includes(error.message)) throw error;
        return this.cleanup(sessionId, container, error.message);
      }
    }
    const attachments = sessionAttachments(detail, sessionId);
    if (!attachments) return this.cleanup(sessionId, container, diagnostic('agent-control.recoveryUnexpectedNetworks'));
    const entry = {
      ...this.control.entry(sessionId, container, detail), ...recoveredIdentity(detail.Config.Labels, sessionId, virtualDevice),
      ...(virtualDevice && { virtualDevice }),
    };
    if (attachments.gateway) {
      // Inventory must not serialize a Docker worker per lease. Reject a
      // legacy gate immediately. Even a well-formed gate needs a fresh proof
      // in verifyRecovery before the I/O agent can connect to Android.
      try { checkGate(detail, sessionId, this.agentId, container.Id); }
      catch {
        await gatewayOperation(this.docker, sessionId, this.agentId, attachments.gateway, { op: 'clear' }).catch(() => {});
      }
      this.recovered.push({ ...entry, networkEnabled: null, revalidate: true });
      return;
    }
    let network;
    try {
      network = await ensureSessionAttachments(this.docker, sessionId, this.agentId, attachments);
    } catch (error) {
      if (!/Refusing to use unrelated Docker network|unsafe settings/.test(error.message)) throw error;
      return this.cleanup(sessionId, container, error.message);
    }
    // A bad agent endpoint blocks access but never authorizes destruction of Android.
    await this.docker.connectAgentToManagement(attachments.management, this.ioContainerId, {
      network, emulator: detail, sessionId, agentId: this.agentId,
    });
    if (this.counts.get(sessionId) === 1) {
      this.control.knownContainers.set(sessionId, { id: container.Id, disk: Boolean(virtualDevice) });
    }
    this.recovered.push({ ...entry, networkEnabled: attachments.networkEnabled });
  }
}
