import { isIPv4 } from 'node:net';
import { diagnostic } from './diagnostics.mjs';
import { MANAGEMENT_AGENT_MAC, verifyManagementEndpoint } from './network-policy.mjs';

const dockerId = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function requireSafe(condition) {
  if (!condition) throw new Error(diagnostic('docker.39674334a3', { p0: 'management endpoint' }));
}

function member(network, container) {
  const endpoint = container.NetworkSettings?.Networks?.[network.Name];
  const entry = network.Containers?.[container.Id];
  requireSafe(endpoint?.NetworkID === network.Id && dockerId(endpoint.EndpointID) &&
    endpoint.EndpointID === entry?.EndpointID && entry.IPv4Address?.split('/')[0] === endpoint.IPAddress &&
    isIPv4(endpoint.IPAddress) && /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/i.test(endpoint.MacAddress) &&
    entry.MacAddress === endpoint.MacAddress);
  return endpoint;
}

// Reattach only the trusted I/O container. Docker can regenerate an interface
// with its own MAC on restart even after the initial in-kernel check succeeded.
export async function recoverManagementEndpoint(docker, name, io, { network, emulator, agentId, sessionId }) {
  const networkId = network?.Id;
  requireSafe(dockerId(networkId) && network.Name === name && dockerId(io.Id) &&
    dockerId(emulator.Id) && io.Id !== emulator.Id && io.State?.Running && io.State.StartedAt);
  const device = member(network, emulator);
  requireSafe(Array.isArray(device.Aliases) && device.Aliases.includes('rdf-' + sessionId));

  async function snapshot() {
    const current = await docker.inspectNetwork(networkId);
    docker.validateNetwork(current, name, sessionId, agentId, 'management');
    requireSafe(current.Id === networkId && current.Name === name);
    const self = await docker.inspect(io.Id);
    requireSafe(self.Id === io.Id && self.State?.Running && self.State.StartedAt === io.State.StartedAt);
    member(current, emulator);
    requireSafe(self.NetworkSettings?.Networks);
    const attached = self.NetworkSettings.Networks[name];
    requireSafe(Object.keys(current.Containers).length === (attached ? 2 : 1));
    return attached ? member(current, self) : undefined;
  }

  const existing = await snapshot();
  const path = '/networks/' + networkId;
  if (existing) {
    const state = await verifyManagementEndpoint(docker, io.Id, existing, {
      newlyAttached: false, detectDockerMac: /^\/v1\.(4[4-9]|5[0-3])$/.test(docker.apiPrefix),
    });
    const checked = await snapshot();
    requireSafe(checked?.EndpointID === existing.EndpointID && checked.IPAddress === existing.IPAddress &&
      checked.MacAddress === existing.MacAddress);
    if (state === 'verified') return;
    requireSafe(state === 'docker-assigned');
    await docker.request('POST', path + '/disconnect', { Container: io.Id, Force: false });
    requireSafe((await snapshot()) === undefined);
  }

  await docker.request('POST', path + '/connect', {
    Container: io.Id, EndpointConfig: { MacAddress: MANAGEMENT_AGENT_MAC },
  });
  const fresh = await snapshot();
  requireSafe(fresh && fresh.EndpointID !== existing?.EndpointID);
  await verifyManagementEndpoint(docker, io.Id, fresh, { newlyAttached: true });
  const checked = await snapshot();
  requireSafe(checked?.EndpointID === fresh.EndpointID && checked.IPAddress === fresh.IPAddress &&
    checked.MacAddress === fresh.MacAddress);
}
