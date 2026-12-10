import { validIosControl } from './ios-control-input.mjs';

// Interactive device commands are scoped to the XCUITest session pinned by the provider.
// The broker supplies a typed action. Only this module constructs Appium scripts and paths.
export async function controlIosDevice(entry, params, signal, request) {
  if (!validIosControl(params)) throw new Error('Invalid simulator control');
  const { action } = params;
  const exchange = async (method, path, body) => {
    signal.throwIfAborted();
    const response = await request({ method, path, body });
    signal.throwIfAborted();
    if (response.status !== 200) throw new Error('Simulator control failed');
    return response.body.value;
  };
  if (entry.driverFailed || entry.driverEnded || (entry.driverClient && entry.driverClient !== 'device')) return { available: false };
  if (action === 'connect') {
    if (!entry.driverClient) {
      entry.driverClient = 'device';
      try { await exchange('POST', '/session', { capabilities: { alwaysMatch: {} } }); }
      catch (error) { entry.driverFailed = true; throw error; }
    }
    return { available: Boolean(entry.backendSession) };
  }
  if (entry.driverClient !== 'device' || !entry.backendSession) return { available: false };
  const base = '/session/' + entry.backendSession;
  const mobile = (name, args) => exchange('POST', base + '/execute/sync', { script: 'mobile: ' + name, args });
  switch (action) {
    case 'home': await mobile('pressButton', [{ name: 'home' }]); break;
    case 'settings': await mobile('launchApp', [{ bundleId: 'com.apple.Preferences' }]); break;
    case 'swipe': await mobile('swipe', [{ direction: params.direction }]); break;
    case 'tap': {
      const { scale } = await mobile('deviceScreenInfo', []);
      if (!Number.isFinite(scale) || scale < 1 || scale > 8) throw new Error('Invalid screen scale');
      await mobile('tap', [{ x: Math.floor(params.x / scale), y: Math.floor(params.y / scale) }]);
      break;
    }
    case 'rotate': {
      const orientation = await exchange('GET', base + '/orientation');
      if (!['PORTRAIT', 'LANDSCAPE'].includes(orientation)) throw new Error('Invalid orientation');
      await exchange('POST', base + '/orientation', { orientation: orientation === 'PORTRAIT' ? 'LANDSCAPE' : 'PORTRAIT' });
      break;
    }
    case 'text': {
      const element = await exchange('GET', base + '/element/active');
      const id = element?.['element-6066-11e4-a52e-4f735466cecf'];
      if (typeof id !== 'string' || !/^[a-zA-Z0-9-]{1,128}$/.test(id)) throw new Error('No focused element');
      await exchange('POST', base + '/element/' + id + '/value', { text: params.text, value: [...params.text] });
      break;
    }
  }
  return { available: true };
}
