import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

export const flush = () => new Promise(resolve => setImmediate(resolve));
export const deferred = () => { let resolve; return { promise: new Promise(done => { resolve = done; }), resolve: value => resolve(value) }; };
export class ApiError extends Error {
  constructor(message, status, _raw, _reason, protocolCode) { super(message); this.status = status; this.protocolCode = protocolCode; }
}
const bundles = new Map();
export async function load(name, imports, globals = {}) {
  if (!bundles.has(name)) {
    const result = await build({ entryPoints: [fileURLToPath(new URL(`./src/${name}.ts`, import.meta.url))], bundle: true, write: false, format: 'cjs', platform: 'node',
      plugins: [{ name: 'isolate', setup(build) { build.onResolve({ filter: /.*/ }, args => args.importer ? { path: args.path, external: true } : undefined); } }] });
    bundles.set(name, result.outputFiles[0].text);
  }
  const module = { exports: {} };
  new Function('module', 'exports', 'require', ...Object.keys(globals), bundles.get(name))(module, module.exports, id => {
    assert.ok(id in imports, id); return imports[id];
  }, ...Object.values(globals));
  return module.exports;
}
export const i18n = { t: key => key };
export const tools = await load('browser-api', { './api': { ApiError, jsonBody: JSON.stringify, apiRequest() {} }, './i18n': i18n });
export const { BrowserDriverError } = tools;
export const user = { id: 'owner', role: 'user', permissions: ['sessions.view', 'sessions.control', 'sessions.files', 'sessions.console'] };
export const session = { id: 'lease', ownerId: 'owner', deviceKind: 'browser', capabilities: ['webdriver', 'video'], status: 'running' };
export async function harness(handler = async () => null) {
  let cursor = 0, effects = [], writes = 0, now = Date.now();
  const slots = [], timers = new Map(), events = new EventTarget(), document = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  const calls = [], metadata = [], missing = [];
  const react = {
    useRef: initial => { const index = cursor++; return slots[index] ??= { current: initial }; },
    useState: initial => { const index = cursor++; if (!(index in slots)) slots[index] = initial; return [slots[index], value => { writes++; slots[index] = typeof value === 'function' ? value(slots[index]) : value; }]; },
    useEffect: (effect, deps) => { const index = cursor++; if (!slots[index] || deps.some((value, i) => !Object.is(value, slots[index].deps[i]))) effects.push(() => { slots[index]?.cleanup?.(); slots[index] = { deps, cleanup: effect() }; }); },
  };
  let nextMetadata = session;
  const mod = await load('useBrowserSession', {
    react, './api': { ApiError, api: { session: async (id, signal) => { metadata.push({ id, signal }); if (nextMetadata instanceof Error) throw nextMetadata; return nextMetadata; } } },
    './i18n': i18n, './permissions': { can: (account, permission) => account.permissions.includes(permission) },
    './browser-api': { ...tools, browserRequest: async (...args) => { calls.push(args); return handler(...args); },
      browserInput: async (id, driverId, input, signal) => { const args = [id, '/browser/input', signal, 'POST', { driverId, ...input }]; calls.push(args); return handler(...args); } },
  }, { window: events, document, Date: class extends Date { static now() { return now; } },
    setTimeout: (callback, delay) => { timers.set(callback, { delay, at: now + delay }); return callback; }, clearTimeout: callback => timers.delete(callback) });
  let account = user, initial = session, healthy = true;
  const props = () => ({ sessionId: initial.id, user: account, onNotFound: id => missing.push(id), onObserved() {} });
  const tick = async delay => {
    const entry = [...timers.entries()].filter(([, timer]) => delay == null || timer.delay === delay).sort((a, b) => a[1].at - b[1].at)[0];
    if (!entry) return;
    const [callback, timer] = entry; timers.delete(callback); now = Math.max(now, timer.at); await callback(); await flush();
  };
  return { calls, metadata, missing, document, timers, mod, events, tick,
    render: () => { cursor = 0; const result = mod.useBrowserSession(initial, props(), () => healthy); const pending = effects; effects = []; pending.forEach(effect => effect()); return result; },
    health: value => { healthy = value; },
    switch: (nextUser, nextSession = session) => { account = nextUser; initial = nextSession; },
    metadataReply: value => { nextMetadata = value; },
    visibility: async value => { document.visibilityState = value; document.dispatchEvent(new Event('visibilitychange')); await flush(); },
    advance: async ms => { const target = now + ms; while ([...timers.values()].some(timer => timer.at <= target)) await tick(); now = target; },
    unmount: () => slots.forEach(slot => slot?.cleanup?.()),
    get now() { return now; }, get writes() { return writes; },
  };
}
export const statusReply = (mode = null) => { let driver = 'existing'; return async (_id, path) => path === '/status' ? { ready: mode === null, farmController: mode, farmSessionId: mode === 'manual' ? driver : undefined }
  : path === '/session' ? (mode = 'manual', driver = 'created', { sessionId: driver }) : path.endsWith('/execute/sync') ? {
    screenX: 0, screenY: 0, outerWidth: 1280, outerHeight: 720, innerWidth: 1280, innerHeight: 635,
    devicePixelRatio: 1, screenWidth: 1280, screenHeight: 720,
  } : null; };

export async function uiHarness(name, globals) {
  let cursor = 0, effects = [], writes = 0;
  const slots = [];
  const react = {
    useRef: initial => { const index = cursor++; return slots[index] ??= { current: initial }; },
    useState: initial => { const index = cursor++; if (!(index in slots)) slots[index] = initial; return [slots[index], value => { writes++; slots[index] = typeof value === 'function' ? value(slots[index]) : value; }]; },
    useEffect: (effect, deps) => { const index = cursor++; if (!slots[index] || deps.some((value, i) => !Object.is(value, slots[index].deps[i]))) effects.push(() => { slots[index]?.cleanup?.(); slots[index] = { deps, cleanup: effect() }; }); },
  };
  const mod = await load(name, { react, './browser-api': tools }, globals);
  return { mod,
    render: (...args) => { cursor = 0; const value = mod[name](...args); const pending = effects; effects = []; pending.forEach(effect => effect()); return value; },
    unmount: () => slots.forEach(slot => slot?.cleanup?.()),
    get writes() { return writes; },
  };
}
