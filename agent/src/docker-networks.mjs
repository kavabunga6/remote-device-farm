import { PROXY_ONLY, proxyNetwork, removeGateway } from './proxy-only/container.mjs';
import { createHash } from 'node:crypto';
import { diagnostic } from './diagnostics.mjs';
import { removePacketCaptures } from './packet-capture.mjs';
import { removeNetworkProxies } from './network-proxy-container.mjs';
import { recoverManagementEndpoint } from './management-recovery.mjs';
import { MANAGEMENT_AGENT_MAC, verifyManagementEndpoint } from './network-policy.mjs';

export function sessionNetworks(sessionId) {
  return { management: `rdf-m-${sessionId}`, egress: `rdf-e-${sessionId}` };
}

// Egress bridges get a predictable name prefix so the host firewall can match them with `-i rdfe+`
// (see deploy/firewall). Linux limits interface names to 15 characters.
export function egressBridgeName(sessionId) {
  return 'rdfe' + createHash('sha256').update(String(sessionId)).digest('hex').slice(0, 11);
}

export function managementBridgeName(sessionId) {
  return 'rdfm' + createHash('sha256').update(String(sessionId)).digest('hex').slice(0, 11);
}

export async function ensureNetwork(docker, name, sessionId, agentId, purpose) {
  let current;
  try { current = await docker.inspectNetwork(name); }
  catch (error) {
    if (!/not found|404/i.test(String(error.message))) throw error;
  }
  if (!current) {
    try {
      await docker.request('POST', '/networks/create', {
        Name: name,
        CheckDuplicate: true,
        Driver: 'bridge',
        Internal: purpose !== 'egress',
        EnableIPv6: false,
        Labels: {
          'remote-device-farm.managed': 'true',
          'remote-device-farm.agent': agentId,
          'remote-device-farm.session': sessionId,
          'remote-device-farm.purpose': purpose,
        },
        Options: purpose === 'proxy'
          ? { 'com.docker.network.bridge.gateway_mode_ipv4': 'isolated',
            'com.docker.network.bridge.enable_icc': 'true' }
          : purpose === 'management'
          ? { 'com.docker.network.bridge.gateway_mode_ipv4': 'isolated',
            'com.docker.network.bridge.enable_icc': 'false',
            'com.docker.network.bridge.name': managementBridgeName(sessionId) }
          : { 'com.docker.network.bridge.name': egressBridgeName(sessionId) },
      });
    } catch (error) {
      // A concurrent retry may have created it. Inspection below still verifies ownership.
      current = await docker.inspectNetwork(name).catch(() => { throw error; });
    }
    current ??= await docker.inspectNetwork(name);
  }
  docker.validateNetwork(current, name, sessionId, agentId, purpose);
  return current;
}

export function validateNetwork(current, name, sessionId, agentId, purpose) {
  const labels = current.Labels || {};
  if (labels['remote-device-farm.managed'] !== 'true' ||
      labels['remote-device-farm.agent'] !== agentId ||
      labels['remote-device-farm.session'] !== sessionId ||
      labels['remote-device-farm.purpose'] !== purpose) {
    throw new Error(diagnostic('docker.4ceddd1f74', { p0: name }));
  }
  if (current.Driver !== 'bridge' || current.EnableIPv6 ||
      (purpose === 'proxy' && (name !== proxyNetwork(sessionId) || current.Internal !== true || current.EnableIPv6 !== false ||
        current.Options?.['com.docker.network.bridge.gateway_mode_ipv4'] !== 'isolated' ||
        current.Options?.['com.docker.network.bridge.enable_icc'] !== 'true')) ||
      (purpose === 'management' &&
        (!current.Internal || current.Options?.['com.docker.network.bridge.gateway_mode_ipv4'] !== 'isolated' ||
        current.Options?.['com.docker.network.bridge.enable_icc'] !== 'false' ||
        current.Options?.['com.docker.network.bridge.name'] !== managementBridgeName(sessionId))) ||
      (purpose === 'egress' && (current.Internal ||
        current.Options?.['com.docker.network.bridge.name'] !== egressBridgeName(sessionId)))) {
    throw new Error(diagnostic('docker.39674334a3', { p0: purpose }));
  }
}

export async function connectAgentToManagement(docker, name, selfContainerId, recovery) {
  const self = await docker.inspect(selfContainerId);
  if (recovery) return recoverManagementEndpoint(docker, name, self, recovery);
  const existing = self.NetworkSettings?.Networks?.[name];
  if (!existing) {
    await docker.request('POST', `/networks/${encodeURIComponent(name)}/connect`, {
      Container: selfContainerId, EndpointConfig: { MacAddress: MANAGEMENT_AGENT_MAC },
    });
  }
  // Inspect the actual interface, not only Docker's metadata: older Engines
  // ignore EndpointConfig.MacAddress on network connect (fixed in API 1.54).
  const attached = existing ?? (await docker.inspect(selfContainerId)).NetworkSettings?.Networks?.[name];
  await verifyManagementEndpoint(docker, selfContainerId, attached, { newlyAttached: !existing });
}

export async function setEgress(docker, containerId, sessionId, agentId, enabled) {
  const current = await docker.inspect(containerId);
  const labels = current.Config?.Labels || {};
  if (labels['remote-device-farm.managed'] !== 'true' ||
      labels['remote-device-farm.agent'] !== agentId ||
      labels['remote-device-farm.session'] !== sessionId) {
    throw new Error(diagnostic('docker.f6c74c53ac'));
  }
  if (Object.hasOwn(labels, PROXY_ONLY)) throw new Error('android_proxy_locked');
  const egressNetwork = sessionNetworks(sessionId).egress;
  const managementNetwork = sessionNetworks(sessionId).management;
  const attachedNetworks = Object.keys(current.NetworkSettings?.Networks || {});
  if (!attachedNetworks.includes(managementNetwork) ||
      attachedNetworks.some((name) => name !== managementNetwork && name !== egressNetwork)) {
    throw new Error(diagnostic('docker.8234d1b2a9'));
  }
  const attached = attachedNetworks.includes(egressNetwork);
  await docker.ensureNetwork(managementNetwork, sessionId, agentId, 'management');
  if (enabled || attached) await docker.ensureNetwork(egressNetwork, sessionId, agentId, 'egress');
  if (enabled && !attached) {
    await docker.request('POST', `/networks/${encodeURIComponent(egressNetwork)}/connect`, { Container: containerId });
  } else if (!enabled && attached) {
    await docker.request('POST', `/networks/${encodeURIComponent(egressNetwork)}/disconnect`, { Container: containerId, Force: false });
  }
  if (!enabled) {
    const after = await docker.inspect(containerId);
    const remaining = Object.keys(after.NetworkSettings?.Networks || {});
    if (remaining.length !== 1 || remaining[0] !== managementNetwork) {
      throw new Error(diagnostic('docker.1bfdb965d4'));
    }
  }
  return { enabled };
}

export async function removeSessionNetworks(docker, sessionId, agentId, selfContainerId) {
  await removePacketCaptures(docker,sessionId,agentId);
  await removeNetworkProxies(docker, sessionId, agentId);
  // Docker normally removes anonymous volumes with DELETE ...?v=true. Also
  // reconcile interrupted removals before giving the slot back.
  const labels = { 'remote-device-farm.avd': 'true', 'remote-device-farm.agent': agentId, 'remote-device-farm.session': sessionId };
  const filters = encodeURIComponent(JSON.stringify({ label: Object.entries(labels).map(([k, v]) => k + '=' + v) }));
  const volumes = await docker.request('GET', '/volumes?filters=' + filters);
  for (const volume of volumes.Volumes ?? []) {
    if (!/^[a-f0-9]{64}$/.test(volume.Name) || !Object.entries(labels).every(([k, v]) => volume.Labels?.[k] === v)) {
      throw new Error(diagnostic('docker.72a60ce6d9'));
    }
    try { await docker.request('DELETE', '/volumes/' + volume.Name); }
    catch (error) { if (error.statusCode !== 404) throw error; }
  }
  const names = sessionNetworks(sessionId);
  for (const [purpose, name] of [['proxy', proxyNetwork(sessionId)], ['egress', names.egress], ['management', names.management]]) {
    let network;
    try { network = await docker.inspectNetwork(name); }
    catch (error) {
      if (error.statusCode === 404) continue;
      throw error;
    }
    const labels = network.Labels || {};
    if (labels['remote-device-farm.managed'] !== 'true' ||
        labels['remote-device-farm.agent'] !== agentId ||
        labels['remote-device-farm.session'] !== sessionId ||
        labels['remote-device-farm.purpose'] !== purpose) {
      throw new Error(diagnostic('docker.7a2574cbb6', { p0: name }));
    }
    if (purpose === 'proxy') await removeGateway(docker, sessionId, agentId);
    if (purpose === 'management') {
      const self = await docker.inspect(selfContainerId);
      if (self.NetworkSettings?.Networks?.[name]) {
        await docker.request('POST', `/networks/${encodeURIComponent(name)}/disconnect`, { Container: selfContainerId, Force: false });
      }
    }
    await docker.request('DELETE', `/networks/${encodeURIComponent(name)}`);
  }
}
