import { validIosControl } from './ios-control-input.mjs';

// The helper accepts exactly one outstanding reply. Serialize only the HID
// write and its acknowledgement, including taps and rotation from the toolbar.
function sendPointer(entry, input, signal) {
  const service = entry.pointerReady;
  const write = async () => {
    const pointer = await service;
    signal.throwIfAborted();
    if (!pointer || entry.pointerReady !== service || !entry.nativeManual ||
        entry.driverClient !== 'device' || entry.driverEnded) return false;
    try {
      const accepted = await pointer.send(input, signal);
      if (accepted && input.action === 'touch' && input.phase !== 'up') entry.media?.touch?.();
      return accepted;
    }
    catch (error) {
      if (entry.pointerReady === service) { entry.pointerReady = null; entry.nativeManual = false; }
      throw error;
    }
  };
  const pending = entry.pointerTail ? entry.pointerTail.then(write) : write();
  const tail = pending.then(clear, clear);
  function clear() { if (entry.pointerTail === tail) entry.pointerTail = null; }
  entry.pointerTail = tail;
  return pending;
}

// Native input does not require XCTest. On nodes with a prebuilt runner,
// install and start it once, only when an inspector or driver command needs it.
// The caller supplies the same lease-bound request used by the provider.
export function ensureManualDriver(entry, request) {
  if (entry.driverClient !== 'device' || entry.driverEnded || entry.driverFailed) return false;
  if (entry.manualDriverReady) return entry.manualDriverReady;
  if (entry.backendSession) return true;
  const initializing = (async () => {
    try {
      const result = await request({ method: 'POST', path: '/session', body: { capabilities: { alwaysMatch: {} } } });
      if (result.status === 200 && entry.backendSession) return true;
    } catch { /* The lease cannot safely create a second WebDriver session. */ }
    entry.driverFailed = true;
    return false;
  })();
  entry.manualDriverReady = initializing;
  entry.operations?.add(initializing);
  void initializing.finally(() => entry.operations?.delete(initializing));
  return initializing;
}

// Interactive device commands are scoped to the XCUITest session pinned by the provider.
// The broker supplies a typed action. Only this module constructs Appium scripts and paths.
export async function controlIosDevice(entry, params, signal, request, openPointer, deferDriver = false) {
  if (!validIosControl(params)) throw new Error('Invalid simulator control');
  // CoreSimulator touch injection does not reliably invoke the SpringBoard Home
  // gesture. Reserve only a quick upward flick from the home indicator itself.
  const homeFlick = params.action === 'swipe' && params.direction === 'up' &&
    params.startY >= 0.99 && params.startX >= 0.32 && params.startX <= 0.68 &&
    params.startY - params.endY >= 0.18 && Math.abs(params.endX - params.startX) < 0.12 && params.durationMs <= 400;
  const action = homeFlick ? 'home' : params.action;
  const exchange = async (method, path, body) => {
    signal.throwIfAborted();
    const response = await request({ method, path, body });
    signal.throwIfAborted();
    if (response.status !== 200) throw new Error('Simulator control failed');
    return response.body.value;
  };
  const mobile = (name, args) => exchange('POST', '/session/' + entry.backendSession + '/execute/sync', { script: 'mobile: ' + name, args });
  const readScale = async () => {
    const { scale } = await mobile('deviceScreenInfo', []);
    if (!Number.isFinite(scale) || scale < 1 || scale > 8) throw new Error('Invalid screen scale');
    return scale;
  };
  if (entry.driverEnded || (entry.driverClient && entry.driverClient !== 'device')) return { available: false };
  if (action === 'connect') {
    function nativePointer() {
      if (entry.pointerReady || !openPointer) return entry.pointerReady;
      const ready = openPointer().then(pointer => {
        entry.nativeManual = true;
        const clear = () => {
          if (entry.pointerReady === ready) { entry.pointerReady = null; entry.nativeManual = false; }
        };
        void pointer.closed?.then(clear, clear);
        return pointer;
      }, () => { entry.pointerReady = null; return null; });
      entry.pointerReady = ready;
      return ready;
    }
    entry.driverClient = 'device';
    const firstPointer = nativePointer();
    if (!deferDriver) ensureManualDriver(entry, request);
    let pointer = await firstPointer;
    const driverAvailable = !pointer && await ensureManualDriver(entry, request);
    if (driverAvailable) {
      signal.throwIfAborted();
      pointer = await nativePointer();
      if (!pointer && !entry.screenScale) {
        try { entry.screenScale = await readScale(); }
        catch { signal.throwIfAborted(); }
      }
    }
    const available = Boolean(pointer || driverAvailable);
    signal.throwIfAborted();
    return available ? { available, preciseSwipe: true, ...(entry.nativeManual && { liveTouch: true }) } : { available };
  }
  if (entry.driverClient !== 'device') return { available: false };
  if (action === 'touch' && (!entry.nativeManual || !entry.pointerReady)) return { available: false };
  if (['tap', 'swipe', 'home', 'touch', 'rotate'].includes(action) && entry.pointerReady) {
    const accepted = await sendPointer(entry, homeFlick ? { action: 'home' } : params, signal);
    if (accepted === false) return { available: false };
    if (action !== 'rotate') return { available: true };
    if (accepted !== 'unsupported') {
      // The video encoder polls the guest's persisted orientation. XCTest
      // can already see the foreground app's new bounds in the meantime.
      let landscape;
      if (entry.backendSession && !entry.driverFailed) {
        try {
          const rect = await exchange('GET', '/session/' + entry.backendSession + '/window/rect');
          if ([rect.width, rect.height].every(n => Number.isFinite(n) && n > 0) && rect.width !== rect.height) {
            landscape = rect.width > rect.height;
          }
        } catch { signal.throwIfAborted(); }
      }
      return { available: true, liveTouch: true, ...(landscape !== undefined && { landscape }) };
    }
  }
  await ensureManualDriver(entry, request);
  signal.throwIfAborted();
  if (!entry.backendSession || entry.driverFailed) return { available: false };
  const base = '/session/' + entry.backendSession;
  switch (action) {
    case 'home': await mobile('pressButton', [{ name: 'home' }]); break;
    case 'settings': await mobile('launchApp', [{ bundleId: 'com.apple.Preferences' }]); break;
    case 'swipe': {
      if (params.startX === undefined) {
        await mobile('swipe', [{ direction: params.direction }]);
        break;
      }
      const { width, height } = await exchange('GET', base + '/window/rect');
      if (![width, height].every(n => Number.isFinite(n) && n >= 1 && n <= 16384)) throw new Error('Invalid simulator geometry');
      const move = (x, y, duration) => ({ type: 'pointerMove', origin: 'viewport', duration,
        x: Math.round(x * (width - 1)), y: Math.round(y * (height - 1)) });
      await exchange('POST', base + '/actions', { actions: [{ type: 'pointer', id: 'finger', parameters: { pointerType: 'touch' },
        actions: [move(params.startX, params.startY, 0), { type: 'pointerDown', button: 0 },
          move(params.endX, params.endY, params.durationMs), { type: 'pointerUp', button: 0 }] }] });
      break;
    }
    case 'tap': {
      const scale = entry.screenScale ??= await readScale();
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
  return { available: true, ...(action === 'rotate' && entry.nativeManual && { liveTouch: true }) };
}
