import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

const bundle = await build({ entryPoints: ['src/DeskMinimizedWindows.tsx'], bundle: true, write: false,
  format: 'cjs', platform: 'node', logLevel: 'silent', plugins: [{ name: 'isolate', setup(build) {
    build.onResolve({ filter: /.*/ }, args => args.importer ? { path: args.path, external: true } : undefined);
  } }] });
const source = bundle.outputFiles[0].text;
const storageKey = (userId, layoutId) => `rdf-desk-minimized-v1:${encodeURIComponent(userId)}:${encodeURIComponent(layoutId)}`;

function harness(initial = {}, entries = []) {
  let cursor = 0, pending = [], dirty = false, options = { userId: 'owner', layoutId: 'profile:phone', active: true, ...initial };
  const slots = [], data = new Map(entries), writes = [], focus = [], failures = new Set();
  const same = (left, right) => left?.length === right.length && right.every((value, i) => Object.is(value, left[i]));
  const react = {
    useRef(value) { const i = cursor++; return slots[i] ??= { current: value }; },
    useState(initial) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial;
      return [slots[i], value => {
        const next = typeof value === 'function' ? value(slots[i]) : value;
        if (!Object.is(next, slots[i])) { slots[i] = next; dirty = true; }
      }];
    },
    useCallback(callback, deps) {
      const i = cursor++;
      if (!slots[i] || !same(slots[i].deps, deps)) slots[i] = { deps, callback };
      return slots[i].callback;
    },
    useLayoutEffect(effect, deps) {
      const i = cursor++;
      if (!slots[i] || !same(slots[i].deps, deps)) pending.push(() => {
        slots[i]?.cleanup?.(); slots[i] = { deps, cleanup: effect() };
      });
    },
  };
  const storage = {
    getItem(key) { if (failures.has('get')) throw new Error('Storage unavailable'); return data.get(key) ?? null; },
    setItem(key, value) { if (failures.has('set')) throw new Error('Storage full'); data.set(key, value); writes.push(['set', key, value]); },
    removeItem(key) { if (failures.has('remove')) throw new Error('Storage unavailable'); data.delete(key); writes.push(['remove', key]); },
  };
  const document = { querySelectorAll(selector) {
    assert.equal(selector, '[data-desk-restore]');
    return ['device', 'tools', 'widget:logcat'].map(name => ({ dataset: { deskRestore: name },
      focus: options => focus.push({ name, options }) }));
  } };
  const imports = { react, 'react-dom': { flushSync: callback => callback() }, './icons': { Icon() {} },
    './i18n': { t: key => key }, './DeskMinimizedWindows.css': {}, 'react/jsx-runtime': { jsx() {}, jsxs() {} } };
  const module = { exports: {} };
  new Function('module', 'exports', 'require', 'localStorage', 'document', source)(module, module.exports,
    name => { assert.ok(name in imports, `Unexpected import: ${name}`); return imports[name]; }, storage, document);
  const renderOnce = () => { cursor = 0; dirty = false; return module.exports.useDeskMinimizedWindows(options); };
  const commit = () => { const effects = pending; pending = []; effects.forEach(effect => effect()); };
  return { data, writes, focus, failures, parse: module.exports.parseMinimizedWindows,
    begin(change = {}) { options = { ...options, ...change }; return renderOnce(); },
    render(change = {}) {
      options = { ...options, ...change }; let result;
      for (let pass = 0; pass < 10; pass++) {
        commit(); result = renderOnce(); commit();
        if (!dirty) return result;
      }
      assert.fail('Hook did not settle');
    },
    unmount() { slots.forEach(slot => slot?.cleanup?.()); },
  };
}

test('stored window names are bounded, deduplicated and reject corrupt or selector-bearing values', () => {
  const { parse } = harness();
  assert.deepEqual(parse('["device","tools","device","widget:logcat"]'), ['device', 'tools', 'widget:logcat']);
  assert.deepEqual(parse(JSON.stringify(['widget:a', `widget:${'a'.repeat(64)}`, 'widget:', 'widget:A',
    'widget:../../other', 'widget:x\"] [data-window]', `widget:${'a'.repeat(65)}`, '__proto__', null, 1, {}])),
  ['widget:a', `widget:${'a'.repeat(64)}`]);
  for (const raw of [null, '', '{', '{}', 'true', 'null', '[]'.padEnd(8193), JSON.stringify(Array(65).fill('tools'))])
    assert.deepEqual(parse(raw), []);
});

test('minimize and restore persist immediately and compose when several actions precede a render', () => {
  const h = harness(), key = storageKey('owner', 'profile:phone'), model = h.render();
  model.minimize('device'); assert.deepEqual(JSON.parse(h.data.get(key)), ['device']);
  model.minimize('tools'); model.minimize('device'); model.restore('device'); model.minimize('widget:logcat');
  assert.deepEqual(JSON.parse(h.data.get(key)), ['tools', 'widget:logcat']);
  const rendered = h.render();
  assert.equal(rendered.isMinimized('device'), false); assert.equal(rendered.isMinimized('tools'), true);
  assert.equal(rendered.isMinimized('widget:logcat'), true);
  assert.deepEqual(h.focus.at(-1), { name: 'widget:logcat', options: { preventScroll: true } });
  rendered.restore('tools'); rendered.restore('widget:logcat');
  assert.equal(h.data.has(key), false); assert.deepEqual(h.writes.at(-1), ['remove', key]);
  assert.equal(h.render().isMinimized('tools'), false); h.unmount();
});

test('account and layout switches never expose the previous scope or overwrite another scope', () => {
  const firstKey = storageKey('owner', 'profile:phone'), otherKey = storageKey('another/user', 'profile:phone');
  const otherLayout = storageKey('another/user', 'profile:tablet');
  const h = harness({}, [[firstKey, '["device"]'], [otherKey, '["tools"]'], [otherLayout, '["widget:logcat"]']]);
  assert.equal(h.render().isMinimized('device'), true);
  const pendingAccount = h.begin({ userId: 'another/user' });
  assert.equal(pendingAccount.isMinimized('device'), false);
  const account = h.render(); assert.equal(account.isMinimized('tools'), true); assert.equal(account.isMinimized('device'), false);
  account.minimize('device');
  assert.equal(h.data.get(firstKey), '["device"]');
  assert.deepEqual(JSON.parse(h.data.get(otherKey)), ['tools', 'device']);
  assert.equal(h.begin({ layoutId: 'profile:tablet' }).isMinimized('tools'), false);
  const layout = h.render(); assert.equal(layout.isMinimized('widget:logcat'), true);
  layout.restore('widget:logcat'); assert.equal(h.data.has(otherLayout), false);
  assert.deepEqual(JSON.parse(h.data.get(otherKey)), ['tools', 'device']); h.unmount();
});

test('inactive normal view exposes every window and ignores updates while retaining the Desk preference', () => {
  const key = storageKey('owner', 'profile:phone'), h = harness({ active: false }, [[key, '["device"]']]);
  const normal = h.render(); assert.equal(normal.isMinimized('device'), false);
  normal.minimize('tools'); normal.restore('device'); normal.clear();
  assert.equal(h.data.get(key), '["device"]'); assert.deepEqual(h.writes, []); assert.deepEqual(h.focus, []);
  const desk = h.render({ active: true }); assert.equal(desk.isMinimized('device'), true);
  desk.minimize('tools'); assert.equal(h.render().isMinimized('tools'), true);
  const normalAgain = h.render({ active: false }); assert.equal(normalAgain.isMinimized('tools'), false);
  assert.equal(h.render({ active: true }).isMinimized('tools'), true); h.unmount();
});

test('storage read and write failures preserve a usable in-memory minimize and restore lifecycle', () => {
  const h = harness(); h.failures.add('get'); h.failures.add('set'); h.failures.add('remove');
  const empty = h.render(); assert.equal(empty.isMinimized('device'), false);
  assert.doesNotThrow(() => { empty.minimize('device'); empty.minimize('tools'); });
  const shown = h.render(); assert.equal(shown.isMinimized('device'), true); assert.equal(shown.isMinimized('tools'), true);
  assert.doesNotThrow(() => shown.restore('device')); assert.equal(h.render().isMinimized('device'), false);
  h.render().clear(); assert.equal(h.render().isMinimized('tools'), false); assert.deepEqual(h.writes, []); h.unmount();
});

test('corrupt persisted data recovers on the next action and layouts without a key remain usable without writing', () => {
  const key = storageKey('owner', 'profile:phone');
  for (const value of ['not json', JSON.stringify(Array(65).fill('tools')), '[]'.padEnd(8193)]) {
    const h = harness({}, [[key, value]]), model = h.render();
    assert.equal(model.isMinimized('tools'), false); model.minimize('tools');
    assert.deepEqual(JSON.parse(h.data.get(key)), ['tools']); h.unmount();
  }
  const h = harness({ layoutId: undefined }), model = h.render(); model.minimize('device');
  assert.equal(h.render().isMinimized('device'), true); assert.deepEqual(h.writes, []); h.unmount();
});

test('generated Desk commands never mix users or layouts after reloading or switching away', () => {
  const names = ['device', 'tools', 'widget:logs', 'widget:apps', 'widget:console'];
  const scopes = ['owner', 'owner:2'].flatMap(userId => ['profile:phone', 'profile:tablet'].map(layoutId => ({ userId, layoutId })));
  const h = harness();
  let seed = 0x49f3ac;
  const next = limit => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 0x100000000 * limit);
  };
  const expected = scopes.map(() => new Set());
  let scope = 0, active = true;
  for (let step = 0; step < 500; step++) {
    const command = next(10);
    if (command === 0) active = !active;
    if (command === 1) scope = next(scopes.length);
    const model = h.render({ ...scopes[scope], active });
    const target = expected[scope], name = names[next(names.length)];
    if (command === 2) { model.clear(); if (active) target.clear(); }
    else if (command >= 3 && command < 7) { model.minimize(name); if (active) target.add(name); }
    else if (command >= 7) { model.restore(name); if (active) target.delete(name); }
    const current = h.render();
    for (const id of names) assert.equal(current.isMinimized(id), active && target.has(id), 'step ' + step);
    for (const [index, { userId, layoutId }] of scopes.entries()) {
      const raw = h.data.get(storageKey(userId, layoutId));
      assert.deepEqual(JSON.parse(raw ?? '[]'), [...expected[index]], 'saved state at step ' + step);
    }
  }
  h.unmount();
});
