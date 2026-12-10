import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

const entry = fileURLToPath(new URL('./src/devices.ts', import.meta.url));
const bundle = await build({ entryPoints: [entry], bundle: true, write: false, format: 'esm', platform: 'node', logLevel: 'silent' });
const m = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'));

test('only explicit device capabilities enable controls', () => {
  assert.equal(m.hasCapability({ capabilities: null }, 'shell'), false);
  assert.equal(m.hasCapability({}, 'rotate'), false);
  assert.equal(m.hasCapability(null, 'audio'), false);
  const phone = { capabilities: ['video', 'logs', 'device-info'] };
  assert.equal(m.hasCapability(phone, 'logs'), true);
  assert.equal(m.hasCapability(phone, 'shell'), false);
  assert.equal(m.hasCapability({ capabilities: [] }, 'video'), false);
});

const host = (id, extra, devices) => ({ id, name: id, status: 'online', disabled: false, lastSeenAt: new Date().toISOString(), devices, ...extra });
const dev = (id, state, kind = 'usb-android') => ({ kind, id, model: id, state, reason: state === 'quarantined' ? 'wipe failed' : null });
const kinds = ['usb-android', 'browser', 'ios-simulator'];

test('every inventory kind has a shared dictionary label in all 12 languages', () => {
  const source = JSON.parse(readFileSync(new URL('../shared/messages.json', import.meta.url), 'utf8'));
  const languages = JSON.parse(readFileSync(new URL('../shared/languages.json', import.meta.url), 'utf8'));
  const keys = ['ui.d6371a43262b', 'devices.kind.browser', 'devices.kind.iosSimulator'];
  assert.deepEqual(Object.keys(m.DEVICE_KIND_LABEL).sort(), [...kinds].sort());
  assert.deepEqual(kinds.map(kind => m.DEVICE_KIND_LABEL[kind]), keys.map(key => source[key].ru));
  assert.equal(languages.length, 12);
  for (const { id } of languages) {
    const copy = ['en', 'ru'].includes(id)
      ? Object.fromEntries(Object.entries(source).map(([key, value]) => [key, value[id]]))
      : JSON.parse(readFileSync(new URL('../shared/locales/' + id + '.json', import.meta.url), 'utf8'));
    assert.ok(copy[keys[0]], id);
    assert.equal(copy[keys[1]], copy['browser.title'], id);
    for (const [engine, name] of Object.entries({ chromium: 'Chromium', chrome: 'Google Chrome', firefox: 'Firefox', edge: 'Microsoft Edge' })) assert.equal(copy['browser.engine.' + engine], name, id);
    assert.equal(copy[keys[2]], 'iOS Simulator', id);
  }
});

test('only free devices on online, enabled hosts are rentable; quarantined ones are listed with the reason', () => {
  const hosts = [
    host('a', {}, [dev('1', 'free'), dev('2', 'busy'), dev('3', 'cleaning'), dev('4', 'quarantined')]),
    host('b', { status: 'offline' }, [dev('5', 'free')]),
    host('c', { disabled: true }, [dev('6', 'free')]),
  ];
  assert.deepEqual(m.rentableDevices(hosts).map(x => x.device.id), ['1']);
  const quarantined = m.physicalDevices(hosts[0].devices).filter(device => device.state === 'quarantined');
  assert.deepEqual(quarantined.map(device => [device.id, device.reason]), [['4', 'wipe failed']]);
  assert.equal(m.deviceStateLabel('quarantined'), 'Карантин');
  assert.equal(m.deviceStateLabel('weird'), 'weird');
});


test('physical inventory excludes emulator capacity records and keeps unverified phones out of rentals', () => {
  const records = [
    { id: 'slots', free: 2, total: 3 },
    { kind: 'emulator', id: 'slots', state: 'free' },
    null,
    { kind: 'usb-android', id: '  ', state: 'free' },
    { kind: 'usb-android', id: 'pending' },
    dev('phone', 'free'),
  ];
  assert.deepEqual(m.physicalDevices(records).map(d => [d.id, d.state]), [['pending', 'unverified'], ['phone', 'free']]);
  assert.deepEqual(m.physicalDevices(null), []);
  assert.deepEqual(m.rentableDevices([host('node', {}, records)]).map(x => x.device.id), ['phone']);
});

test('stale nodes and failed USB inventory cannot offer old free devices; quarantine and busy reservations survive', () => {
  const stale = host('stale', { lastSeenAt: new Date(Date.now() - 46_000).toISOString() }, [dev('phone', 'free')]);
  assert.deepEqual(m.rentableDevices([stale]), []);
  assert.equal(m.inventoryDeviceState(stale, dev('phone', 'free')), 'offline');
  assert.equal(m.inventoryDeviceState(stale, dev('phone', 'quarantined')), 'quarantined');
  assert.equal(m.inventoryDeviceState(stale, dev('phone', 'busy')), 'busy');
  const failure = host('usb', { providers: [{ kind: 'usb-android', status: 'unavailable' }] }, [dev('phone', 'free')]);
  assert.deepEqual(m.rentableDevices([failure]), []);
  assert.equal(m.inventoryDeviceState(failure, failure.devices[0]), 'offline');
  failure.providers[0].status = 'ready'; assert.equal(m.rentableDevices([failure]).length, 1);
});

test('inventory state and rentability use each resource provider, preserving legacy USB readiness', () => {
  for (const kind of kinds) {
    for (const status of [undefined, 'unknown', 'unavailable', 'ready']) {
      const providers = kinds.filter(other => other !== kind).map(kind => ({ kind, status: 'ready' }));
      if (status !== undefined) providers.push({ kind, status });
      const devices = kinds.map(kind => dev(kind, 'free', kind));
      const node = host('mixed', { providers }, devices);
      const ready = kind === 'usb-android' ? status !== 'unavailable' : status === 'ready';
      assert.deepEqual(m.rentableDevices([node]).map(({ device }) => device.kind), kinds.filter(other => other !== kind || ready));
      for (const device of devices) {
        assert.equal(m.inventoryDeviceState(node, device), device.kind === kind && !ready ? 'offline' : 'free', kind + ':' + status);
      }
    }
  }
  for (const providers of [undefined, []]) {
    const node = host('legacy', { providers }, kinds.map(kind => dev(kind, 'free', kind)));
    assert.deepEqual(m.rentableDevices([node]).map(({ device }) => device.kind), ['usb-android']);
  }
});

test('host liveness gates every provider and non-free inventory states are preserved', () => {
  for (const kind of kinds) {
    for (const extra of [
      {}, { status: 'offline' }, { disabled: true },
      { lastSeenAt: new Date(Date.now() - 46_000).toISOString() }, { lastSeenAt: 'invalid' },
    ]) {
      const states = ['free', 'busy', 'cleaning', 'unverified', 'quarantined', 'unauthorized', 'offline'];
      const devices = states.map(state => dev(state, state, kind));
      const node = host('node', { providers: [{ kind, status: 'ready' }], ...extra }, devices);
      const online = Object.keys(extra).length === 0;
      assert.deepEqual(m.rentableDevices([node]).map(({ device }) => device.id), online ? ['free'] : []);
      for (const device of devices) {
        assert.equal(m.inventoryDeviceState(node, device), device.state === 'free' && !online ? 'offline' : device.state);
      }
      node.providers[0].status = 'unavailable';
      assert.deepEqual(m.rentableDevices([node]), []);
      for (const device of devices) assert.equal(m.inventoryDeviceState(node, device), device.state === 'free' ? 'offline' : device.state);
    }
  }
});

test('malformed resources cannot become rentable; valid web and iOS identifiers remain intact', () => {
  const records = [null, [], 'browser', { id: 'capacity', free: 3, total: 4 }];
  for (const [kind, platform] of [['usb-android', 'android'], ['browser', 'web'], ['ios-simulator', 'ios']]) {
    records.push(
      dev(kind + '|valid', 'free', kind),
      { kind, id: kind + '-pending' }, { kind, id: kind + '-bad-state', state: 'ready' },
      { kind, id: kind + '-wrong-platform', platform: platform === 'android' ? 'web' : 'android', state: 'free' },
      { kind, id: '', state: 'free' }, { kind, id: ' ', state: 'free' },
      { kind, id: 123, state: 'free' }, { kind, id: 'x'.repeat(101), state: 'free' },
      { kind, id: 'bad\u0000id', state: 'free' },
    );
  }
  records.push({ kind: 'unknown', id: 'unknown', state: 'free' });
  const devices = m.physicalDevices(records);
  assert.deepEqual(devices.map(({ id, state }) => [id, state]), kinds.flatMap(kind => [
    [kind + '|valid', 'free'], [kind + '-pending', 'unverified'], [kind + '-bad-state', 'unverified'],
  ]));
  const node = host('mixed', { providers: kinds.map(kind => ({ kind, status: 'ready' })) }, records);
  assert.deepEqual(m.rentableDevices([node]).map(({ device }) => device.id), kinds.map(kind => kind + '|valid'));
  for (const invalid of [undefined, null, {}, 'devices']) assert.deepEqual(m.physicalDevices(invalid), []);
});

test('rent modal looks up the rendered selection without parsing identifiers or assuming USB', async () => {
  const result = await build({
    entryPoints: [fileURLToPath(new URL('./src/RentDeviceModal.tsx', import.meta.url))],
    bundle: true, write: false, platform: 'node', format: 'cjs', packages: 'external',
    define: { 'import.meta.url': JSON.stringify(new URL('./src/i18n.ts', import.meta.url).href) },
    plugins: [{ name: 'rent-api', setup(build) {
      build.onResolve({ filter: /^\.\/api$/ }, () => ({ path: 'test:rent-api', external: true }));
    } }],
  });
  const require = createRequire(import.meta.url);
  const values = [], calls = [], rented = [];
  let cursor = 0;
  const module = { exports: {} };
  new Function('module', 'exports', 'require', result.outputFiles[0].text)(module, module.exports, id => {
    if (id === 'test:rent-api') return { api: { rentDevice: async (...args) => { calls.push(args); return { id: 'session' }; } } };
    if (id === 'react') return { useState: initial => {
      const index = cursor++;
      if (!(index in values)) values[index] = initial;
      return [values[index], value => { values[index] = value; }];
    } };
    return require(id);
  });
  const node = host('node|id', {}, []);
  const devices = kinds.map(kind => ({ host: node, device: dev('resource|id', 'free', kind) }));
  function render(options = devices) {
    cursor = 0;
    const tree = module.exports.RentDeviceModal({ devices: options, onClose() {}, onRented: session => rented.push(session) });
    const walk = node => !node || typeof node !== 'object' ? [] : [node, ...[node.props?.children].flat(Infinity).flatMap(walk)];
    return walk(tree);
  }
  let nodes = render();
  const keys = nodes.filter(node => node.type === 'input').map(node => node.props.value);
  assert.equal(new Set(keys).size, 3);
  for (const [index, kind] of kinds.entries()) {
    nodes.filter(node => node.type === 'input')[index].props.onChange();
    nodes = render();
    assert.equal(nodes.find(node => node.type === 'input' && node.props.checked).props.value, keys[index]);
    nodes.find(node => node.type === 'form').props.onSubmit({ preventDefault() {} });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls.at(-1), [node.id, kind, 'resource|id']);
    // A successful rent normally unmounts the modal; reset its busy state for the next kind.
    values[3] = false;
    nodes = render();
  }
  assert.equal(rented.length, 3);
  nodes = render(devices.slice(0, 1));
  assert.equal(nodes.find(node => node.type === 'button' && node.props.type === 'submit').props.disabled, true);
  nodes.find(node => node.type === 'form').props.onSubmit({ preventDefault() {} });
  assert.equal(calls.length, 3);
});

test('provider names follow resource kind and inventory sanitization is USB-only', async () => {
  const { outputFiles } = await build({
    entryPoints: ['NodeProviderStatus', 'DeviceInventory'].map(name => fileURLToPath(new URL(`./src/${name}.tsx`, import.meta.url))),
    outdir: 'test-components', bundle: true, write: false, platform: 'node', format: 'cjs', packages: 'external', loader: { '.css': 'empty' },
    define: { 'import.meta.url': JSON.stringify(new URL('./src/i18n.ts', import.meta.url).href) },
    plugins: [{ name: 'inventory-api', setup(build) {
      build.onResolve({ filter: /^\.\/(api|permissions)$/ }, args => ({ path: 'test:' + args.path.slice(2), external: true }));
    } }],
  });
  const require = createRequire(import.meta.url), components = {}, calls = [];
  for (const file of outputFiles) {
    const module = { exports: {} };
    new Function('module', 'exports', 'require', file.text)(module, module.exports, id => {
      if (id === 'test:api') return { api: { sanitizeDevice: async (...args) => { calls.push(args); return { clean: true }; } } };
      if (id === 'test:permissions') return { useAccess: () => () => true };
      if (id === 'react') return { ...require('react'), useState: initial => [initial, () => {}] };
      return require(id);
    });
    Object.assign(components, module.exports);
  }
  const walk = node => !node || typeof node !== 'object' ? [] : [node, ...[node.props?.children].flat(Infinity).flatMap(walk)];
  for (const status of ['ready', 'unavailable']) {
    const node = host('node', { providers: kinds.map(kind => ({ kind, status })) }, []);
    const tree = walk(components.NodeProviderStatus({ host: node }));
    assert.deepEqual(tree.filter(node => node.type === 'strong').map(node => node.props.children), ['USB Android', m.DEVICE_KIND_LABEL.browser, 'iOS Simulator']);
    assert.deepEqual(tree.filter(node => node.props['data-state']).map(node => node.props['data-state']), kinds.map(() => status));
  }
  const states = ['free', 'busy', 'cleaning', 'unverified', 'quarantined'];
  const devices = kinds.flatMap(kind => states.map(state => dev(kind + '-' + state, state, kind)));
  const node = host('node', {}, devices);
  const rows = walk(components.DeviceInventory({ hosts: [node], onRefresh() {} })).filter(node => node.type === 'tr' && node.props['data-state']);
  for (const [index, row] of rows.entries()) {
    const device = devices[index], buttons = walk(row).filter(node => node.type === 'button');
    assert.equal(buttons.length, device.kind === 'usb-android' && ['cleaning', 'unverified', 'quarantined'].includes(device.state) ? 1 : 0, device.id);
    if (buttons.length) { buttons[0].props.onClick(); await new Promise(resolve => setImmediate(resolve)); }
  }
  assert.deepEqual(calls, ['cleaning', 'unverified', 'quarantined'].map(state => ['node', 'usb-android', 'usb-android-' + state]));
});
