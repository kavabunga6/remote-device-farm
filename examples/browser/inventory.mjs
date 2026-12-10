import { ClientError } from './client.mjs';

export async function selectResource(client, settings, options) {
  // Explicit IDs remain authoritative, even if inventory metadata is stale/missing.
  if (settings.hostId && settings.deviceId) return { hostId: settings.hostId, deviceId: settings.deviceId };
  const data = await client.request('GET', '/api/hosts', undefined, options);
  if (!Array.isArray(data?.hosts)) throw new ClientError('Invalid host inventory');
  const names = { chromium: 'chrome', chrome: 'chrome', firefox: 'firefox', edge: 'MicrosoftEdge' };
  for (const host of data.hosts) {
    if (!host || host.status !== 'online' || host.disabled === true || !Array.isArray(host.devices)) continue;
    const device = host.devices.find(device => device?.kind === 'browser' && device.state === 'free' &&
      Array.isArray(device.capabilities) && device.capabilities.includes('webdriver') && names[device.browserName] === settings.browserName &&
      (!settings.browserVersion || device.browserVersion === settings.browserVersion));
    if (device && [host.id, device.id].every(value => typeof value === 'string' && /^[^\x00-\x1f\x7f]{1,100}$/.test(value))) {
      return { hostId: host.id, deviceId: device.id };
    }
  }
  throw new ClientError('No free browser inventory matches the exact requested browser/version');
}
