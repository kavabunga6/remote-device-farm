import { constrain, windowName, type Arrangement, type Bounds, type FloatingWindowName } from './deskWindowGeometry';

type SavedArrangement = Arrangement & { updatedAt: number };

function readArrangement(key: string, getStorage = () => window.localStorage): SavedArrangement | null | undefined {
  try {
    const raw = getStorage().getItem(key);
    if (raw === null) return undefined;
    if (raw.length > 2048) return null;
    const saved = JSON.parse(raw) as Partial<SavedArrangement> | null;
    if (!saved?.windows || !windowName(saved.front)) return null;
    const { device, tools } = saved.windows;
    const valid = (bounds: Bounds | undefined) => bounds && [bounds.left, bounds.top, bounds.width, bounds.height].every(Number.isFinite);
    if (!valid(device) || !valid(tools)) return null;
    return {
      windows: { device: constrain('device', device), tools: constrain('tools', tools) },
      front: saved.front,
      updatedAt: typeof saved.updatedAt === 'number' && Number.isFinite(saved.updatedAt) ? saved.updatedAt : 0,
    };
  } catch { return null; }
}

export function layoutStorage(userId: string, layoutId: string, temporary = false) {
  const account = encodeURIComponent(userId);
  const suffix = `${account}:${encodeURIComponent(layoutId)}`;
  const prefix = `rdf-session-floating-v3:${suffix}`;
  const resetKey = `${prefix}:reset`;
  const getStorage = () => temporary ? window.sessionStorage : window.localStorage;
  const generation = () => {
    try {
      const stored = getStorage().getItem(resetKey);
      return stored && /^\d{1,10}(?:-\d{1,10}){3}$/.test(stored) ? stored : 'initial';
    }
    catch { return 'initial'; }
  };
  const recordKey = (version: string, name: FloatingWindowName | 'base') => `${prefix}:${version}:${name}`;
  const write = (version: string, name: FloatingWindowName | 'base', value: Arrangement) => {
    try {
      const storage = getStorage();
      const key = recordKey(version, name);
      // Another tab can reset during a drag, before this tab receives the storage event.
      if (generation() !== version) return;
      storage.setItem(key, JSON.stringify({ ...value, updatedAt: Date.now() }));
      if (generation() !== version) storage.removeItem(key);
    } catch { /* Storage can be unavailable. */ }
  };
  return {
    resetKey, generation, write,
    read(version: string): Arrangement | null | undefined {
      const device = readArrangement(recordKey(version, 'device'), getStorage);
      const tools = readArrangement(recordKey(version, 'tools'), getStorage);
      // Separate records let two tabs move different windows independently.
      if (device && tools) return {
        windows: { device: device.windows.device, tools: tools.windows.tools },
        front: device.updatedAt > tools.updatedAt ? device.front : tools.front,
      };
      return device ?? tools ?? readArrangement(recordKey(version, 'base'), getStorage)
        ?? (version !== 'initial' ? null : temporary ? undefined : readArrangement(`rdf-session-floating-v2:${suffix}`));
    },
    readLegacy(aspect: number) {
      return readArrangement(`rdf-session-floating-v1:${account}:${aspect.toFixed(4)}`);
    },
    reset() {
      const next = crypto.getRandomValues(new Uint32Array(4)).join('-');
      try {
        const storage = getStorage();
        storage.setItem(resetKey, next);
        for (const key of Object.keys(storage)) {
          if (key !== resetKey && key.startsWith(`${prefix}:`) && !key.startsWith(`${prefix}:${generation()}:`)) storage.removeItem(key);
        }
      } catch { /* Storage can be unavailable. */ }
      return next;
    },
  };
}

export function retireSerialLayouts(userId: string, layoutId: string, deviceId: string | undefined) {
  try {
    const storage = window.localStorage;
    const prefix = `rdf-session-floating-v2:${encodeURIComponent(userId)}:device%3A`;
    if (deviceId) {
      const previous = readArrangement(prefix + encodeURIComponent(deviceId));
      const current = layoutStorage(userId, layoutId);
      const version = current.generation();
      if (previous !== undefined && current.read(version) === undefined) {
        if (previous) current.write(version, 'base', previous);
        else current.reset();
      }
    }
    for (const key of Object.keys(storage)) if (/^rdf-session-floating-v2:[^:]+:device%3A/.test(key)) storage.removeItem(key);
  } catch { /* Storage can be unavailable. */ }
}
