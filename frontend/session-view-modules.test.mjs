import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const require = createRequire(import.meta.url);

async function isolatedModule(path, imports, globals = {}) {
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL(path, import.meta.url))],
    bundle: true, write: false, format: 'cjs', platform: 'node',
    supported: { 'dynamic-import': false },
    plugins: [{ name: 'isolate-boundary', setup(build) {
      build.onResolve({ filter: /.*/ }, args => args.importer ? { path: args.path, external: true } : undefined);
    } }],
  });
  const module = { exports: {} };
  new Function('module', 'exports', 'require', ...Object.keys(globals), bundle.outputFiles[0].text)(
    module, module.exports, id => {
      if (id in imports) return imports[id];
      if (id === 'react/jsx-runtime') return require(id);
      throw new Error('Unexpected dependency: ' + id);
    }, ...Object.values(globals),
  );
  return module.exports;
}

async function toolHarness(loadEnv = async () => ({ showTouches: true }), failedTool) {
  const effects = [];
  const timers = new Map();
  const loads = [];
  let visited;
  const cancelRead = { current: null };
  let invalidate;
  const FeatureBoundary = () => null;
  const react = {
    Suspense: require('react').Suspense,
    lazy: load => ({ load }),
    useEffect: effect => effects.push(effect),
    useRef: () => cancelRead,
    useCallback: callback => invalidate ??= callback,
    useState: initial => {
      if (visited === undefined) visited = initial;
      return [visited, value => { visited = value; }];
    },
  };
  const imports = { react, '../env-api': { loadEnv }, '../i18n': { t: key => key }, '../FeatureBoundary': { FeatureBoundary } };
  for (const [path, name] of [
    ['../LogcatPanel', 'LogcatPanel'], ['../DeviceInfoPanel', 'DeviceInfoPanel'],
    ['./EnvPanel', 'EnvPanel'], ['./NetworkPanel', 'NetworkPanel'],
    ['./PerformancePanel', 'PerformancePanel'], ['./WebViewsPanel', 'WebViewsPanel'], ['./AppsPanel', 'AppsPanel'],
  ]) {
    Object.defineProperty(imports, path, { get() {
      loads.push(name);
      if (name === failedTool) throw new Error('chunk load failed');
      return { [name]: name };
    } });
  }
  const tools = await isolatedModule('./src/tools/SessionToolPanels.tsx', imports, {
    window: { setTimeout: (callback, delay) => { timers.set(callback, delay); return callback; }, clearTimeout: id => timers.delete(id) },
  });
  return { tools, effects, timers, loads, FeatureBoundary };
}

const flush = () => new Promise(resolve => setImmediate(resolve));

test('all seven panel imports are lazy and resolve their named component independently', async () => {
  const { tools, loads } = await toolHarness();
  assert.deepEqual(loads, []);
  const names = ['LogcatPanel', 'DeviceInfoPanel', 'EnvPanel', 'NetworkPanel', 'PerformancePanel', 'WebViewsPanel', 'AppsPanel'];
  for (const name of names) {
    assert.equal((await tools[name].load()).default, name);
    assert.equal(loads.at(-1), name);
  }
  assert.deepEqual(loads, names);
});

test('unvisited tools retain linked hidden placeholders; visited tools keep their boundary and current children', async () => {
  const { tools, loads, FeatureBoundary } = await toolHarness();
  const hidden = { active: false };
  const placeholder = tools.SessionToolPanel({ id: 'logs', active: false, children: hidden });
  assert.equal(placeholder.props.id, 'tool-panel-logs');
  assert.equal(placeholder.props.role, 'tabpanel');
  assert.equal(placeholder.props['aria-labelledby'], 'tool-tab-logs');
  assert.equal(placeholder.props.hidden, true);
  assert.equal(placeholder.props.children, false);
  assert.deepEqual(loads, []);
  const shown = { active: true };
  const first = tools.SessionToolPanel({ id: 'logs', active: true, children: shown });
  assert.equal(first.type, FeatureBoundary);
  const suspense = first.props.children;
  assert.equal(suspense.type, require('react').Suspense);
  assert.equal(suspense.props.children, shown);
  assert.equal(suspense.props.fallback.props.id, 'tool-panel-logs');
  assert.equal(suspense.props.fallback.props.hidden, false);
  assert.equal(suspense.props.fallback.props.children.props.role, 'status');
  assert.equal(suspense.props.fallback.props.children.props['aria-busy'], 'true');
  assert.equal(suspense.props.fallback.props.children.props.children, 'ui.db491ef5033f');
  const background = tools.SessionToolPanel({ id: 'logs', active: false, children: hidden });
  assert.equal(background.type, first.type);
  assert.equal(background.props.children.props.children, hidden);
  assert.equal(tools.SessionToolPanel({ id: 'logs', active: true, children: shown }).type, first.type);
});

test('a rejected tool import is isolated behind its own boundary around Suspense', async () => {
  const { tools, FeatureBoundary } = await toolHarness(undefined, 'LogcatPanel');
  const logs = tools.SessionToolPanel({ id: 'logs', active: true, children: tools.LogcatPanel });
  assert.equal(logs.type, FeatureBoundary);
  assert.equal(logs.props.children.type, require('react').Suspense);
  await assert.rejects(logs.props.children.props.children.load(), /chunk load failed/);
  // A sibling tool gets its own boundary; failure does not reach their parent stream.
  const info = tools.SessionToolPanel({ id: 'info', active: true, children: tools.DeviceInfoPanel });
  assert.equal(info.type, FeatureBoundary);
  assert.equal((await info.props.children.props.children.load()).default, 'DeviceInfoPanel');
});

test('viewer touch preference loads without mounting the environment panel', async () => {
  const sessions = [];
  const changes = [];
  const { tools, effects, loads } = await toolHarness(async id => { sessions.push(id); return { showTouches: true }; });
  tools.useSessionTouchPreference('session-one', true, enabled => changes.push(enabled));
  const cleanup = effects[0]();
  await flush();
  assert.deepEqual(sessions, ['session-one']);
  assert.deepEqual(changes, [true]);
  assert.deepEqual(loads, []);
  cleanup();
});

test('touch preference respects permission gating, cancellation and bounded startup retries', async () => {
  let reads = 0;
  const { tools, effects, timers } = await toolHarness(async () => { reads++; throw new Error('starting'); });
  tools.useSessionTouchPreference('blocked', false, () => assert.fail('not allowed'));
  assert.equal(effects.shift()(), undefined);
  tools.useSessionTouchPreference('cancelled', true, () => assert.fail('stale update'));
  effects.shift()()();
  await flush();
  assert.equal(reads, 0);
  tools.useSessionTouchPreference('running', true, () => assert.fail('failed read'));
  const cleanup = effects.shift()();
  await flush();
  assert.equal(reads, 1);
  for (const delay of [1000, 3000]) {
    const [callback, actualDelay] = timers.entries().next().value;
    assert.equal(actualDelay, delay);
    timers.delete(callback);
    callback();
    await flush();
  }
  assert.equal(reads, 3);
  assert.equal(timers.size, 0);
  cleanup();
});

test('an environment response from a previous viewer cannot change the current touch preference', async () => {
  let resolve;
  const changes = [];
  const { tools, effects, timers } = await toolHarness(() => new Promise(done => { resolve = done; }));
  tools.useSessionTouchPreference('previous-session', true, enabled => changes.push(enabled));
  const cleanup = effects[0]();
  await flush();
  cleanup();
  resolve({ showTouches: true });
  await flush();
  assert.deepEqual(changes, []);
  assert.equal(timers.size, 0);
});

test('a newer environment callback invalidates a deferred bootstrap response', async () => {
  for (const newerValue of [false, true]) {
    let resolve;
    const changes = [];
    const onEnabled = enabled => changes.push(enabled);
    const { tools, effects, timers } = await toolHarness(() => new Promise(done => { resolve = done; }));
    const invalidate = tools.useSessionTouchPreference('session-one', true, onEnabled);
    const cleanup = effects[0]();
    await flush();
    const onShowTouchesChange = enabled => { invalidate(); onEnabled(enabled); };
    // This callback covers both an explicit toggle and EnvPanel's own async read.
    onShowTouchesChange(newerValue);
    resolve({ showTouches: !newerValue });
    await flush();
    assert.deepEqual(changes, [newerValue]);
    assert.equal(timers.size, 0);
    assert.equal(tools.useSessionTouchPreference('session-one', true, onEnabled), invalidate);
    cleanup();
  }
});

test('invalidating bootstrap clears a pending retry and prevents late failures from scheduling another', async () => {
  let reads = 0;
  const { tools, effects, timers } = await toolHarness(async () => { reads++; throw new Error('starting'); });
  const invalidate = tools.useSessionTouchPreference('session-one', true, () => assert.fail('invalidated'));
  const cleanup = effects[0]();
  await flush();
  assert.equal(timers.size, 1);
  invalidate();
  assert.equal(timers.size, 0);
  await flush();
  assert.equal(reads, 1);
  cleanup();

  let reject;
  const pending = await toolHarness(() => new Promise((_, fail) => { reject = fail; }));
  const stop = pending.tools.useSessionTouchPreference('session-one', true, () => assert.fail('invalidated'));
  const dispose = pending.effects[0]();
  await flush();
  stop(); reject(new Error('late failure'));
  await flush();
  assert.equal(pending.timers.size, 0);
  dispose();
});

test('ADB hook stays mounted while preparing and exposes only the cross-panel menu actions', async () => {
  const calls = [];
  const open = [];
  const scroll = [];
  const control = await isolatedModule('./src/SessionAdbControl.tsx', {
    react: { useImperativeHandle: (ref, create) => { ref.current = create(); } },
    './useSessionAdb': { useSessionAdb: (...args) => {
      calls.push(args);
      return { setAdbMenuOpen: value => open.push(value), adbMenuRef: { current: { scrollIntoView: options => scroll.push(options) } } };
    } },
    './browser-files': {}, './SessionMenu': {}, './i18n': {}, './icons': {}, './permissions': {}, './TranslatedText': {},
  });
  const ref = { current: null };
  const user = { id: 'owner' };
  assert.equal(control.SessionAdbControl({ sessionId: 'session-one', session: null, user, isPreparing: true, ref }), null);
  assert.deepEqual(calls, [['session-one', null, user]]);
  assert.deepEqual(Object.keys(ref.current).sort(), ['close', 'open']);
  ref.current.open();
  ref.current.close();
  assert.deepEqual(open, [true, false]);
  assert.deepEqual(scroll, [{ block: 'start', behavior: 'instant' }]);
});

test('platform adapters use one workspace, tab strip and widget lifecycle', async () => {
  const source = await readFile(new URL('./src/SessionView.tsx', import.meta.url), 'utf8');
  const readSource = name => readFile(new URL('./src/' + name, import.meta.url), 'utf8');
  const [ios, browser, shell, tabs, androidTools, actions] = await Promise.all([
    'IosSessionView.tsx', 'BrowserSessionView.tsx', 'ResourceWorkspace.tsx', 'WorkspaceToolTabs.tsx',
    'AndroidSessionTools.tsx', 'useSessionDeviceActions.ts',
  ].map(readSource));
  for (const adapter of [source, ios, browser]) {
    assert.match(adapter, /<ResourceWorkspace\b/);
    assert.doesNotMatch(adapter, /<DeskToolWidget\b|<DeskWindowOverview\b|role="tablist"/);
  }
  assert.match(shell, /<WorkspaceToolTabs\b/);
  assert.match(shell, /<SessionHeading\b/);
  assert.match(tabs, /<DeskToolWidget\b/);
  assert.match(actions, /from '\.\/launch-preferences'/);
  assert.doesNotMatch(source, /from '\.\/CreateSessionModal'|from '\.\/useSessionAdb'/);
  assert.doesNotMatch(source, /from '\.\/(?:tools\/)?(?:LogcatPanel|DeviceInfoPanel|EnvPanel|NetworkPanel|PerformancePanel|WebViewsPanel|AppsPanel)'/);
  assert.match(source, /useSessionConsole\(/);
  assert.match(source, /useSessionInput\(/);
  assert.match(source, /useSessionUploads\(/);
  assert.doesNotMatch(source, /pointerStartRef|dragDepthRef|api\.uploadFile/);
  assert.match(androidTools, /<SessionConsolePanel console=\{sessionConsole\}/);
  assert.match(source, /invalidateTouchPreference\(\);\s+touchIndicator\.setEnabled\(enabled\);/);
  assert.match(source, /onShowTouchesChange=\{onShowTouchesChange\}/);
});
