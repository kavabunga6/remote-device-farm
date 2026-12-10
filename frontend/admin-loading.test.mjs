import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';

const workspaceModules = ['AdminSessions', 'NodeManagement', 'DeviceInventory', 'AdminTools', 'ImageManagement', 'RoleManagement', 'ServerSettings', 'AdminOps', 'AdminJournal'];
const toolsModules = ['UserManagement', 'ProfileModal', 'AdminProfiles'];
const require = createRequire(import.meta.url);
const { Suspense } = require('react');
const FeatureBoundary = () => null;
const LoadingDialog = () => null;

function find(element, type) {
  if (!element || typeof element !== 'object') return [];
  if (Array.isArray(element)) return element.flatMap(child => find(child, type));
  return [...(element.type === type ? [element] : []), ...find(element.props?.children, type)];
}

async function harness(name, modules) {
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL(`./src/${name}.tsx`, import.meta.url))],
    bundle: true, write: false, format: 'cjs', platform: 'node', supported: { 'dynamic-import': false },
    plugins: [{ name: 'admin-boundary-isolation', setup(build) {
      build.onResolve({ filter: /.*/ }, args => args.importer ? { path: args.path, external: true } : undefined);
    } }],
  });
  const loads = [], lazyTypes = [], states = [];
  let cursor = 0, allowed = true;
  const imports = {
    react: {
      Suspense, lazy: load => { const type = { load }; lazyTypes.push(type); return type; },
      useEffect: () => {},
      useState: initial => {
        const index = cursor++;
        if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial;
        return [states[index], value => { states[index] = value; }];
      },
    },
    'react/jsx-runtime': require('react/jsx-runtime'),
    './FeatureBoundary': { FeatureBoundary }, './LoadingDialog': { LoadingDialog },
    './i18n': { t: key => key }, './admin-navigation': { adminSections: [] },
    './permissions': { useAccess: () => () => allowed }, './api': {}, './icons': {},
    './useAdminDialog': { useAdminDialog: () => ({ current: null }) },
    './notifications': { useNotifications: () => ({}) }, './AdminActionConfirm.css': {},
  };
  for (const name of modules) Object.defineProperty(imports, `./${name}`, {
    get() { loads.push(name); return { [name]: name }; },
  });
  const module = { exports: {} };
  new Function('module', 'exports', 'require', 'window', outputFiles[0].text)(module, module.exports, id => {
    assert.ok(id in imports, `Unexpected dependency ${id}`);
    return imports[id];
  }, { location: { hash: '#/admin/profiles' } });
  return {
    loads, lazyTypes, setAllowed: value => { allowed = value; },
    render: props => { cursor = 0; return module.exports[name](props); },
  };
}

const props = { hosts: [], profiles: [], sessions: [], allowLocalUsers: false, onRefresh() {}, onOpen() {}, onKill() {} };

test('admin modules are lazy, resolve named exports and keep stable identities across renders', async () => {
  for (const [name, modules] of [['AdminWorkspace', workspaceModules], ['AdminTools', toolsModules]]) {
    const h = await harness(name, modules);
    assert.deepEqual(h.loads, []);
    assert.equal(h.lazyTypes.length, modules.length);
    const types = [...h.lazyTypes];
    h.render({ ...props, section: 'profiles' });
    h.render({ ...props, section: 'profiles' });
    assert.deepEqual(h.lazyTypes, types);
    assert.deepEqual(h.loads, []);
    for (const type of types) assert.equal((await type.load()).default, h.loads.at(-1));
    assert.deepEqual([...h.loads].sort(), [...modules].sort());
  }
});

test('each active section has a resettable error boundary and a translated loading status', async () => {
  const h = await harness('AdminWorkspace', workspaceModules);
  for (const section of ['sessions', 'nodes', 'profiles', 'users', 'images', 'roles', 'settings', 'ops', 'journal']) {
    const tree = h.render({ ...props, section });
    const [boundary] = find(tree, FeatureBoundary);
    assert.ok(boundary, `${section} must catch chunk errors`);
    assert.equal(boundary.key, section);
    const [suspense] = find(boundary, Suspense);
    assert.ok(suspense, `${section} must handle pending imports`);
    assert.equal(suspense.props.fallback.props.role, 'status');
    assert.equal(suspense.props.fallback.props.children, 'ui.22a5d9112486');
    const active = h.lazyTypes.flatMap(type => find(suspense, type));
    assert.equal(active.length, section === 'nodes' ? 2 : 1);
  }
});

test('profile dialog loading and failure are cancellable without enclosing the active list', async () => {
  const h = await harness('AdminTools', toolsModules);
  const render = () => h.render({ ...props, section: 'profiles' });
  let tree = render();
  const listType = h.lazyTypes.find(type => find(tree, type).length);
  assert.equal(find(tree, FeatureBoundary).length, 0);
  find(tree, listType)[0].props.onCreate();
  h.setAllowed(false);
  assert.equal(find(render(), FeatureBoundary).length, 0);
  h.setAllowed(true);
  for (const closeFrom of ['loading', 'error']) {
    tree = render();
    const [boundary] = find(tree, FeatureBoundary);
    const [suspense] = find(boundary, Suspense);
    const fallback = suspense.props.fallback;
    assert.equal(fallback.type, LoadingDialog);
    assert.equal(fallback.props.onClose, boundary.props.onClose);
    assert.equal(find(boundary, listType).length, 0);
    assert.equal(find(tree, listType).length, 1);
    if (closeFrom === 'loading') fallback.props.onClose();
    else boundary.props.onClose();
    tree = render();
    assert.equal(find(tree, FeatureBoundary).length, 0);
    assert.equal(find(tree, listType).length, 1);
    find(tree, listType)[0].props.onCreate();
  }
});

test('split bundles keep admin features out of the workspace and tools eager dependency closures', async () => {
  const { metafile } = await build({
    entryPoints: [fileURLToPath(new URL('./src/AdminWorkspace.tsx', import.meta.url))],
    bundle: true, splitting: true, write: false, metafile: true,
    outdir: 'admin-loading-test-output', format: 'esm', platform: 'browser', logLevel: 'silent',
  });
  const outputs = Object.entries(metafile.outputs);
  for (const [name, excluded] of [['AdminWorkspace', workspaceModules.concat(toolsModules)], ['AdminTools', toolsModules]]) {
    const entry = outputs.find(([, output]) => output.entryPoint?.endsWith(`/src/${name}.tsx`) || output.entryPoint === `src/${name}.tsx`);
    assert.ok(entry, `${name} must have its own entry chunk`);
    const visited = new Set();
    const inputs = new Set();
    const visit = path => {
      if (visited.has(path)) return;
      visited.add(path);
      const output = metafile.outputs[path];
      assert.ok(output, `Missing chunk ${path}`);
      Object.keys(output.inputs).forEach(input => inputs.add(input));
      output.imports.filter(item => item.kind !== 'dynamic-import' && !item.external).forEach(item => visit(item.path));
    };
    visit(entry[0]);
    for (const feature of excluded) {
      assert.ok(![...inputs].some(input => input.endsWith(`/src/${feature}.tsx`) || input === `src/${feature}.tsx`), `${feature} must not load eagerly with ${name}`);
      assert.ok(outputs.some(([, output]) => output.entryPoint?.endsWith(`/src/${feature}.tsx`) || output.entryPoint === `src/${feature}.tsx`), `${feature} must have a dynamic entry chunk`);
    }
  }
});
