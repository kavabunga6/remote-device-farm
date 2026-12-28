import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const bundles = new Map();
async function hookHarness(name, imports = {}, globals = {}) {
  if (!bundles.has(name)) {
    const result = await build({
      entryPoints: [fileURLToPath(new URL(`./src/${name}.ts`, import.meta.url))],
      bundle: true, write: false, format: 'cjs', platform: 'node',
      plugins: [{ name: 'hook-boundary', setup(build) {
        build.onResolve({ filter: /.*/ }, args => args.importer && args.path !== './session-keyboard' ? { path: args.path, external: true } : undefined);
      } }],
    });
    bundles.set(name, result.outputFiles[0].text);
  }
  const slots = [];
  let cursor = 0;
  let writes = 0;
  let pending = [];
  const changed = (before, after) => !before || before.some((value, index) => !Object.is(value, after[index]));
  const react = {
    useRef: initial => { const index = cursor++; return slots[index] ??= { current: initial }; },
    useState: initial => {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial;
      return [slots[index], value => { writes++; slots[index] = typeof value === 'function' ? value(slots[index]) : value; }];
    },
    useCallback: (callback, deps) => {
      const index = cursor++;
      if (changed(slots[index]?.deps, deps)) slots[index] = { callback, deps };
      return slots[index].callback;
    },
    useEffect: (effect, deps) => {
      const index = cursor++;
      if (changed(slots[index]?.deps, deps)) pending.push(() => {
        slots[index]?.cleanup?.();
        slots[index] = { deps, cleanup: effect() };
      });
    },
  };
  const module = { exports: {} };
  new Function('module', 'exports', 'require', ...Object.keys(globals), bundles.get(name))(
    module, module.exports, id => {
      if (id === 'react') return react;
      if (id in imports) return imports[id];
      throw new Error('Unexpected import: ' + id);
    }, ...Object.values(globals),
  );
  return {
    render: (...args) => {
      cursor = 0;
      const result = module.exports[name](...args);
      const effects = pending; pending = [];
      effects.forEach(effect => effect());
      return result;
    },
    unmount: () => slots.forEach(slot => slot?.cleanup?.()),
    get writes() { return writes; },
  };
}

async function inputHarness(overrides = {}) {
  const sent = [], touches = [], captures = [], focus = [];
  let now = 100;
  let nextTimer = 0;
  const timers = new Map();
  const window = {
    setTimeout: (callback, ms) => { timers.set(++nextTimer, { callback, at: now + ms }); return nextTimer; },
    clearTimeout: id => timers.delete(id),
  };
  const tick = ms => {
    now += ms;
    for (const [id, timer] of timers) if (timer.at <= now) { timers.delete(id); timer.callback(); }
  };
  const hook = await hookHarness('useSessionInput', {}, { performance: { now: () => now }, window });
  const props = {
    sessionId: 'session-one', canControl: true, deskActive: false, deviceType: 'mobile',
    stream: { send: input => { sent.push(input); return true; }, size: { width: 1000, height: 2000 }, format: 'video', nativeTouches: false, connectionGeneration: 1 },
    touchIndicator: Object.fromEntries(['clear', 'down', 'move', 'end', 'cancel'].map(name => [name, () => touches.push(name)])),
    ...overrides,
  };
  const target = {
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 100, height: 200 }),
    setPointerCapture: id => captures.push(id), focus: options => focus.push(options),
  };
  const event = (x = 60, y = 120, extra = {}) => ({ currentTarget: target, clientX: x, clientY: y, pointerId: 7, isPrimary: true, button: 0, ...extra });
  return { hook, props, sent, touches, captures, focus, event, timers, tick, advance: ms => { now += ms; } };
}

test('input preserves TV Enter, mobile Enter, navigation and Desk Escape ownership', async () => {
  const h = await inputHarness();
  for (const [deviceType, enter] of [['tv', 23], ['mobile', 66], [undefined, 66]]) {
    const input = h.hook.render({ ...h.props, deviceType });
    for (const [key, code] of [['Enter', enter], ['ArrowUp', 19], ['ArrowDown', 20], ['ArrowLeft', 21], ['ArrowRight', 22], ['Escape', 4], ['Backspace', 67], ['Delete', 112]]) {
      let prevented = false;
      input.deviceKeyDown({ key, preventDefault: () => { prevented = true; } });
      assert.equal(prevented, true);
      assert.deepEqual(h.sent.at(-1), { kind: 'key', keyCode: code });
    }
  }
  const before = h.sent.length;
  h.hook.render({ ...h.props, deskActive: true }).deviceKeyDown({ key: 'Escape', preventDefault: () => assert.fail('Desk owns Escape') });
  const blocked = h.hook.render({ ...h.props, canControl: false });
  blocked.deviceKeyDown({ key: 'Enter', preventDefault: () => assert.fail('read-only') });
  assert.equal(blocked.sendInput({ kind: 'text', text: 'blocked' }), false);
  assert.equal(h.sent.length, before);
});

test('live pointer input captures/focuses, clamps coordinates, throttles moves and cancels once', async () => {
  const h = await inputHarness();
  const input = h.hook.render(h.props);
  input.pointerDown(h.event(60, 120, { isPrimary: false }));
  input.pointerDown(h.event());
  input.pointerDown(h.event());
  assert.deepEqual(h.captures, [7]);
  assert.deepEqual(h.focus, [{ preventScroll: true }]);
  assert.deepEqual(h.sent, [{ kind: 'touch', action: 'down', pointerId: 0, x: 500, y: 1000 }]);
  input.pointerMove(h.event(70, 130));
  input.pointerMove(h.event(80, 140));
  assert.equal(h.sent.length, 2);
  h.advance(20);
  input.pointerMove(h.event(500, -20));
  assert.deepEqual(h.sent.at(-1), { kind: 'touch', action: 'move', pointerId: 0, x: 999, y: 0 });
  input.pointerCancel(h.event());
  input.pointerCancel(h.event());
  assert.equal(h.sent.filter(value => value.action === 'up').length, 1);
  assert.deepEqual(h.sent.at(-1), { kind: 'touch', action: 'up', pointerId: 0, x: 999, y: 0 });
});

test('image input preserves tap/swipe fallback and transport/session resets discard pending gestures', async () => {
  const h = await inputHarness();
  h.props.stream.format = 'image';
  let input = h.hook.render(h.props);
  input.pointerDown(h.event()); input.pointerUp(h.event());
  assert.deepEqual(h.sent, [{ kind: 'tap', x: 500, y: 1000 }]);
  input.pointerDown(h.event()); input.pointerUp(h.event(90, 180));
  assert.deepEqual({ ...h.sent.at(-1), durationMs: 80 }, { kind: 'swipe', x1: 500, y1: 1000, x2: 800, y2: 1600, durationMs: 80 });
  assert.ok(h.sent.at(-1).durationMs >= 80 && h.sent.at(-1).durationMs <= 3000);
  for (const changes of [{}, { stream: { ...h.props.stream, connectionGeneration: 2 } }, { sessionId: 'session-two' }, { canControl: false }]) {
    input.pointerDown(h.event());
    const before = h.sent.length;
    if (!Object.keys(changes).length) input.resetPointer();
    else input = h.hook.render({ ...h.props, ...changes });
    input.pointerUp(h.event());
    assert.equal(h.sent.length, before);
  }
  assert.ok(h.touches.filter(value => value === 'clear').length >= 5);
});

test('native image touches use live events and pointerup includes the final unthrottled move', async () => {
  const h = await inputHarness();
  h.props.stream.format = 'image'; h.props.stream.nativeTouches = true;
  const input = h.hook.render(h.props);
  input.pointerDown(h.event()); input.pointerUp(h.event(80, 140));
  assert.deepEqual(h.sent.map(value => value.action), ['down', 'move', 'up']);
  assert.deepEqual(h.sent.at(-1), { kind: 'touch', action: 'up', pointerId: 0, x: 700, y: 1200 });
});

test('short swipes follow 60 Hz samples immediately while long swipes reserve transport capacity', async () => {
  for (const [mode, limit] of [['websocket', 56], ['webrtc', 78]]) {
    const h = await inputHarness();
    h.props.stream.mode = mode;
    const input = h.hook.render(h.props);
    input.pointerDown(h.event());
    for (let i = 0; i < 12; i++) {
      input.pointerMove(h.event(61 + i));
      assert.equal(h.sent.at(-1).x, (51 + i) * 10);
      assert.equal(h.timers.size, 0);
      h.tick(16);
    }
    for (let i = 192; i < 1000; i++) {
      input.pointerMove(h.event(65 + i % 30));
      h.tick(1);
    }
    assert.ok(h.sent.filter(e => e.action === 'move').length <= limit);
    input.pointerUp(h.event(100));
    assert.equal(h.sent.at(-1).action, 'up');
    assert.equal(h.timers.size, 0);
  }
});

test('NVENC sends the sampled viewport on every touch across resize, trailing moves and release paths', async () => {
  for (const transport of ['nvenc', 'webrtc']) for (const nativeTouches of [false, true]) for (const end of ['up', 'cancel', 'hide', 'collapsed', 'same-pixel']) {
    const h = await inputHarness();
    const render = (width, height, pointerReady = true) => h.hook.render({ ...h.props, pointerReady,
      stream: { ...h.props.stream, nativeTouches, touchViewport: !nativeTouches, transport, nativeVideo: transport === 'webrtc' ? 'nvenc' : null, size: { width, height } },
    });
    const check = (action, x, y, viewportWidth, viewportHeight) =>
      assert.deepEqual(h.sent.at(-1), { kind: 'touch', pointerId: 0, action, x, y, viewportWidth, viewportHeight });
    let input = render(720, 1280);
    input.pointerDown(h.event());
    check('down', 360, 640, 720, 1280);
    input.pointerMove(h.event(110, 220));
    check('move', 719, 1279, 720, 1280);
    input.pointerMove(h.event(10, 20));
    assert.equal(h.timers.size, 1);
    input = render(1280, 720);
    h.tick(8);
    check('move', 0, 0, 720, 1280);
    input.pointerMove(h.event(60, 120));
    input = render(1080, 2400);
    if (end === 'cancel') input.pointerCancel(h.event());
    if (end === 'hide') render(1080, 2400, false);
    if (end === 'collapsed') input.pointerUp(h.event(60, 120, { currentTarget: { getBoundingClientRect: () => ({ width: 0, height: 0 }) } }));
    if (end === 'up') input.pointerUp(h.event());
    if (end === 'same-pixel') {
      input.pointerMove(h.event(10, 20));
      h.tick(8);
      check('move', 0, 0, 1080, 2400);
      input.pointerCancel(h.event());
    }
    if (end === 'up') check('up', 540, 1200, 1080, 2400);
    else if (end === 'collapsed') check('up', 640, 360, 1280, 720);
    else if (end === 'same-pixel') check('up', 0, 0, 1080, 2400);
    else check('up', 0, 0, 720, 1280);
    assert.equal(h.timers.size, 0);
    h.hook.unmount();
  }
});

test('other sources and NVENC without native touch support preserve the original touch payload', async () => {
  for (const [transport, nativeTouches, format] of [['nvenc', false, 'video'], ['scrcpy', true, 'video'],
    ['native', true, 'video'], ['images', true, 'image']]) {
    const h = await inputHarness();
    const input = h.hook.render({ ...h.props, stream: { ...h.props.stream, transport, nativeTouches, format } });
    input.pointerDown(h.event());
    input.pointerUp(h.event());
    assert.deepEqual(h.sent, ['down', 'up'].map(action => ({ kind: 'touch', action, pointerId: 0, x: 500, y: 1000 })));
    h.hook.unmount();
  }
});

test('a trailing move always uses the latest point and never escapes the current gesture or stream', async () => {
  for (const end of ['up', 'cancel', 'hide', 'reconnect', 'unmount']) {
    const h = await inputHarness();
    const input = h.hook.render(h.props);
    input.pointerDown(h.event());
    input.pointerMove(h.event(70));
    input.pointerMove(h.event(72));
    input.pointerMove(h.event(74));
    assert.equal(h.timers.size, 1);
    h.tick(7);
    assert.equal(h.sent.length, 2);
    h.tick(1);
    assert.equal(h.sent.at(-1).x, 640);
    input.pointerMove(h.event(76));
    assert.equal(h.timers.size, 1);
    if (end === 'up') input.pointerUp(h.event(78));
    if (end === 'cancel') input.pointerCancel(h.event());
    if (end === 'hide') h.hook.render({ ...h.props, pointerReady: false });
    if (end === 'reconnect') h.hook.render({ ...h.props, stream: { ...h.props.stream, connectionGeneration: 2 } });
    if (end === 'unmount') h.hook.unmount();
    assert.equal(h.timers.size, 0);
    h.tick(100);
    assert.equal(h.sent.at(-1).action, ['up', 'cancel', 'hide'].includes(end) ? 'up' : 'move');
    assert.equal(h.sent.at(-1).x, end === 'up' ? 680 : 640);
  }
});

test('a rejected live touch is not replayed as a tap and a pending screen allows keys only', async () => {
  const h = await inputHarness();
  const pending = h.hook.render({ ...h.props, pointerReady: false });
  pending.pointerDown(h.event()); pending.pointerUp(h.event());
  pending.navKey(4);
  assert.deepEqual(h.sent, [{ kind: 'key', keyCode: 4 }]);
  const denied = h.hook.render({ ...h.props, stream: { ...h.props.stream, send: event => { h.sent.push(event); return false; } } });
  denied.pointerDown(h.event()); denied.pointerUp(h.event());
  assert.deepEqual(h.sent.map(event => event.kind), ['key', 'touch']);
  assert.equal(h.sent.at(-1).action, 'down');
});

test('image fallback holds still for a long press despite small pointer jitter', async () => {
  const h = await inputHarness();
  h.props.stream.format = 'image';
  const input = h.hook.render(h.props);
  input.pointerDown(h.event()); h.advance(650); input.pointerUp(h.event(61, 120));
  assert.deepEqual(h.sent, [{ kind: 'swipe', x1: 500, y1: 1000, x2: 500, y2: 1000, durationMs: 650 }]);
});

const user = { id: 'owner', permissions: ['sessions.files'] };
const session = { id: 'session-one', status: 'running' };
async function uploadsHarness(upload = async () => {}) {
  const calls = [], notices = [];
  const hook = await hookHarness('useSessionUploads', {
    './api': { api: { uploadFile: (id, file) => { calls.push([id, file]); return upload(id, file); } } },
    './notifications': { useNotifications: () => ({ notify: notice => notices.push(notice) }) },
    './i18n': { t: (key, params) => params ? JSON.stringify(params) : key },
    './permissions': { can: (user, permission) => user.permissions.includes(permission) },
  });
  const render = (id = session.id, next = session, account = user, shared = false) => hook.render(id, next, account, shared);
  return { hook, render, calls, notices };
}
const drag = (files = [], types = ['Files']) => ({ dataTransfer: { types, files }, prevented: false, preventDefault() { this.prevented = true; } });
const flush = () => new Promise(resolve => setImmediate(resolve));

test('uploads validate sizes and keep sequential success/error feedback scoped to the session', async () => {
  const h = await uploadsHarness(async (_, file) => { if (file.name === 'bad.apk') throw new Error('failed'); });
  const input = h.render();
  const files = [{ name: 'empty', size: 0 }, { name: 'unsafe', size: Number.MAX_SAFE_INTEGER + 1 },
    { name: 'bad.apk', size: 1 }, { name: 'good.txt', size: 50 * 1024 * 1024 + 1 }];
  await input.uploadFiles(files);
  assert.deepEqual(h.calls.map(([, file]) => file.name), ['bad.apk', 'good.txt']);
  assert.deepEqual(h.notices.map(notice => notice.kind), ['error', 'error', 'info', 'error', 'info', 'success']);
  assert.equal(h.notices[0].title, 'ui.f4d7c310e609');
  assert.equal(h.notices[1].title, 'ui.0244ca56afe2');
  assert.equal(h.notices[3].details, 'failed');
  assert.ok(h.notices.slice(2).every(notice => notice.key.startsWith('upload:session-one:')));
  assert.deepEqual(h.render().uploading, []);
});

test('session uploads leave storage checks to the API for every positive, exactly representable file size', async () => {
  const h = await uploadsHarness();
  const sizes = [1, 50 * 1024 * 1024 + 1, 2 ** 32, 2 ** 40, Number.MAX_SAFE_INTEGER];
  const files = [...sizes, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1].map(size => ({ name: String(size), size }));
  await h.render().uploadFiles(files);
  assert.deepEqual(h.calls.map(([, file]) => file.size), sizes);
});

test('upload permissions, session identity and shared/preparing views gate picker and file drags', async () => {
  const h = await uploadsHarness();
  for (const args of [[session.id, session, { ...user, permissions: [] }], [session.id, session, user, true], [session.id, { ...session, status: 'starting' }], ['other-session', session]]) {
    const input = h.render(...args);
    input.fileInputRef.current = { click: () => assert.fail('picker must stay closed') };
    const event = drag([{ name: 'test.apk', size: 1 }]);
    input.dragEnter(event); input.dragOver(event); input.dropFiles(event); input.chooseDeviceFiles();
    await input.uploadFiles(event.dataTransfer.files);
    assert.equal(event.prevented, false);
    assert.equal(h.render(...args).dragging, false);
  }
  assert.deepEqual(h.calls, []);
});

test('file drag depth, non-file drags, picker filters and drag end retain their behavior', async () => {
  const h = await uploadsHarness();
  let input = h.render();
  const other = drag([], ['application/x-rdf-desk-tool']); input.dragEnter(other);
  assert.equal(other.prevented, false);
  const event = drag(); input.dragEnter(event); input.dragEnter(event); input.dragOver(event);
  assert.equal(event.dataTransfer.dropEffect, 'copy');
  input.dragLeave(event); assert.equal(h.render().dragging, true);
  input.dragLeave(event); assert.equal(h.render().dragging, false);
  input.dragEnter(event); input.resetDrag(); assert.equal(h.render().dragging, false);
  let clicked = 0;
  input = h.render(); input.fileInputRef.current = { click: () => clicked++ };
  input.chooseDeviceFiles(true); assert.equal(input.fileInputRef.current.accept, '.apk,.apks');
  input.chooseDeviceFiles(); assert.equal(input.fileInputRef.current.accept, '');
  assert.equal(clicked, 2);
});

test('unmount and session changes stop queued uploads and never let old completions update local state', async () => {
  for (const transition of ['unmount', 'session', 'permission']) {
    let finish;
    const h = await uploadsHarness(() => new Promise(resolve => { finish = resolve; }));
    const input = h.render();
    const pending = input.uploadFiles([{ name: 'first.apk', size: 1 }, { name: 'queued.apk', size: 1 }]);
    if (transition === 'unmount') h.hook.unmount();
    else if (transition === 'session') h.render('session-two', { ...session, id: 'session-two' });
    else h.render(session.id, session, { ...user, permissions: [] });
    const before = h.hook.writes;
    finish(); await pending;
    assert.equal(h.hook.writes, before);
    assert.deepEqual(h.calls.map(([, file]) => file.name), ['first.apk']);
    assert.deepEqual(h.notices.map(notice => notice.kind), ['info', 'success']);
    assert.equal(h.notices.at(-1).key, 'upload:session-one:first.apk');
  }
});

test('a retained upload callback cannot submit files for a replaced session', async () => {
  const h = await uploadsHarness();
  const previous = h.render();
  h.render('session-two', { ...session, id: 'session-two' });
  await previous.uploadFiles([{ name: 'old.apk', size: 1 }]);
  assert.deepEqual(h.calls, []);
});

test('only a new session poll can reopen controls after recovery, even after late commands and failed polls', async () => {
  const device = { ...session, ownerId: user.id, deviceKind: 'emulator', status: 'running' };
  let reply = device;
  let delay;
  const hook = await hookHarness('useSessionDeviceActions', {
    './api': { api: { session: async () => {
      if (!reply) throw new Error('offline');
      return reply;
    } }, ApiError: class extends Error {} },
    './i18n': { t: key => key }, './launch-preferences': {},
    './notifications': { useNotifications: () => ({ notifyError: assert.fail }) },
    './permissions': { can: () => true }, './share-api': { accessOf: () => 'owner' },
  }, { window: { setInterval: (_, ms) => { delay = ms; return 1; }, clearInterval() {} } });
  const props = { sessionId: device.id, initialSession: device, user, onObserved() {}, onUpdated() {}, onNotFound: assert.fail };
  let actions = hook.render(props);
  let seed = 0x41c;
  let expected = device;
  for (let i = 0; i < 256; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const event = seed % 7;
    if (event === 0 || event === 1) {
      actions.setSession(event === 0 ? device : { ...device, id: 'foreign' });
      if (!expected.recovering && event === 0) expected = device;
    } else {
      reply = event === 2 ? null : event === 3 ? device : { ...device, status: event === 4 ? 'starting' : 'running', recovering: true };
      await actions.refresh();
      if (reply) expected = reply;
    }
    actions = hook.render(props);
    assert.deepEqual(actions.session, expected);
    assert.equal(actions.canRecreate, !expected.recovering);
    assert.equal(delay, expected.recovering ? 1000 : 5000);
    if (expected.recovering) {
      await actions.toggleRotate(false);
      await actions.toggleNetwork();
      await actions.toggleAudio(assert.fail);
    }
  }
  hook.unmount();
});

test('device actions keep refresh single-flight and ignore a mutation completed after unmount', async () => {
  const observed = [], updated = [], errors = [], requests = [];
  let resolveSession, resolveRotate;
  const hook = await hookHarness('useSessionDeviceActions', {
    './api': { api: {
      session: id => { requests.push(id); return new Promise(resolve => { resolveSession = resolve; }); },
      rotate: () => new Promise(resolve => { resolveRotate = resolve; }),
    }, ApiError: class extends Error {} },
    './i18n': { t: key => key }, './launch-preferences': {},
    './notifications': { useNotifications: () => ({ notifyError: (...args) => errors.push(args) }) },
    './permissions': { can: () => true }, './share-api': { accessOf: () => 'owner' },
  }, { window: { setInterval: () => 1, clearInterval() {} } });
  const props = { sessionId: session.id, user, onObserved: value => observed.push(value), onUpdated: () => updated.push(true), onNotFound: () => assert.fail('found') };
  let actions = hook.render(props);
  await actions.refresh(); assert.deepEqual(requests, [session.id]);
  resolveSession(session); await flush();
  actions = hook.render(props);
  assert.deepEqual(observed, [session]);
  const refresh = actions.refresh();
  resolveSession({ ...session, id: 'foreign-session' }); await refresh;
  assert.deepEqual(observed, [session]);
  assert.equal(hook.render(props).session.id, session.id);
  const pending = actions.toggleRotate(false);
  hook.unmount();
  const before = hook.writes;
  resolveRotate({ ...session, orientation: 'landscape' }); await pending;
  assert.equal(hook.writes, before);
  assert.deepEqual(updated, []);
  assert.deepEqual(errors, []);
});

function deferred() {
  let resolve, reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

async function recreationHarness(boot = {}) {
  class ApiError extends Error {
    constructor(status, message) { super(message); this.status = status; this.sessionEndReason = 'released'; }
  }
  const account = { id: 'owner', permissions: ['sessions.create', 'sessions.stop'] };
  const device = { ...session, ownerId: account.id, hostId: 'host-one', profileId: 'profile-one', adbKeyId: 'key-one',
    launchOptions: { cpu: 3, memoryMb: 5120, ...boot }, deviceKind: 'emulator' };
  const release = deferred();
  const releases = [], creates = [], reads = [], missing = [], errors = [], observations = [];
  const timers = new Map();
  const location = { hash: '/session/' + session.id };
  let absent = false;
  const hook = await hookHarness('useSessionDeviceActions', {
    './api': { ApiError, KNOWN_ERRORS: { no_free_slots: 'no-free-slots' }, api: {
      session: async id => { reads.push(id); if (absent) throw new ApiError(404, 'missing'); return { ...device, id }; },
      releaseSession: id => { releases.push(id); return release.promise; },
      createSession: (...args) => { const request = deferred(); creates.push({ ...request, args }); return request.promise; },
    } },
    './i18n': { t: key => key },
    './launch-preferences': { lastLaunch: () => ({ profileId: device.profileId, gpuMode: 'nvidia' }) },
    './notifications': { useNotifications: () => ({ notifyError: (...args) => errors.push(args) }) },
    './permissions': { can: (user, permission) => user.permissions.includes(permission) },
    './share-api': { accessOf: () => 'owner' },
  }, { window: {
    location, setInterval: () => 1, clearInterval() {},
    setTimeout: (callback, delay) => { timers.set(callback, delay); return callback; },
  } });
  let props = { sessionId: device.id, user: account, onObserved: value => observations.push(value),
    onUpdated() {}, onNotFound: (...args) => missing.push(args) };
  const render = (overrides = {}) => { props = { ...props, ...overrides }; return hook.render(props); };
  render(); await flush();
  const actions = render();
  return { hook, actions, render, account, device, release, releases, creates, reads, missing, errors, location, timers,
    makeMissing: () => { absent = true; },
    slotBusy: () => new ApiError(409, 'no-free-slots'),
    retry: async () => {
      assert.equal(timers.size, 1);
      const [callback, delay] = timers.entries().next().value;
      assert.equal(delay, 1500);
      timers.delete(callback); callback(); await flush();
    },
  };
}

test('recreation survives old-session 404s and polling callback replacement between slot retries', async () => {
  const h = await recreationHarness();
  assert.equal(h.actions.canRecreate, true);
  const pending = h.actions.recreateSession();
  await h.actions.recreateSession();
  assert.deepEqual(h.releases, [session.id]);
  h.makeMissing();
  await h.actions.refresh();
  assert.deepEqual(h.missing, []);
  assert.equal(h.creates.length, 0);
  h.release.resolve(); await flush();
  assert.equal(h.creates.length, 1);
  h.creates[0].reject(h.slotBusy()); await flush();
  await h.actions.refresh();
  assert.deepEqual(h.missing, []);
  // Replacing callbacks rebuilds the polling request, not the recreation operation.
  let actions = h.render({ onObserved() {}, onNotFound: (...args) => h.missing.push(args) });
  await flush();
  actions = h.render();
  assert.equal(actions.session, null);
  assert.equal(actions.recreate, 'busy');
  await h.actions.recreateSession();
  await h.retry();
  assert.equal(h.creates.length, 2);
  await actions.refresh();
  assert.deepEqual(h.missing, []);
  h.creates[1].resolve({ id: 'replacement/one' });
  await pending;
  assert.equal(h.location.hash, '/session/replacement%2Fone');
  assert.deepEqual(h.errors, []);
  assert.deepEqual(h.creates[1].args, ['host-one', 'profile-one', 'key-one', 'nvidia', {}, h.device.launchOptions]);
  // The navigation commit is asynchronous; duplicate clicks remain blocked until it unmounts.
  await h.actions.recreateSession();
  await actions.refresh();
  assert.equal(h.creates.length, 2);
  assert.equal(h.releases.length, 1);
  assert.deepEqual(h.missing, []);
  h.hook.unmount();
});

test('release and create failures restore normal missing-session handling', async () => {
  for (const stage of ['release', 'create']) {
    const h = await recreationHarness();
    const pending = h.actions.recreateSession();
    if (stage === 'create') { h.release.resolve(); await flush(); }
    h.makeMissing();
    await h.actions.refresh();
    assert.deepEqual(h.missing, []);
    if (stage === 'release') h.release.reject(new Error('release failed'));
    else h.creates[0].reject(new Error('create failed'));
    await pending;
    assert.equal(h.render().recreate, 'idle');
    assert.equal(h.errors.length, 1);
    await h.actions.refresh();
    assert.deepEqual(h.missing, [[session.id, 'released']]);
    assert.equal(h.location.hash, '/session/' + session.id);
    const before = h.reads.length;
    await h.actions.refresh();
    assert.equal(h.reads.length, before);
    h.hook.unmount();
  }
});

test('exhausting slot retries clears recreation suppression and resumes normal 404s', async () => {
  const h = await recreationHarness();
  const pending = h.actions.recreateSession();
  h.release.resolve(); await flush();
  h.makeMissing();
  for (let attempt = 0; attempt < 20; attempt++) {
    assert.equal(h.creates.length, attempt + 1);
    h.creates[attempt].reject(h.slotBusy()); await flush();
    await h.actions.refresh();
    assert.deepEqual(h.missing, []);
    await h.retry();
  }
  await pending;
  assert.equal(h.creates.length, 20);
  assert.equal(h.render().recreate, 'idle');
  assert.equal(h.errors.length, 1);
  await h.actions.refresh();
  assert.deepEqual(h.missing, [[session.id, 'released']]);
  h.hook.unmount();
});

test('navigation, unmount, account changes and revocation cancel recreation without further creates or redirects', async () => {
  for (const reason of ['unmount', 'navigation', 'account', 'revocation']) {
    for (const stage of ['release', 'retry', 'create', 'create-error']) {
      const h = await recreationHarness();
      const pending = h.actions.recreateSession();
      if (stage !== 'release') { h.release.resolve(); await flush(); }
      if (stage === 'retry') { h.creates[0].reject(h.slotBusy()); await flush(); }
      if (reason === 'unmount') h.hook.unmount();
      else if (reason === 'navigation') h.render({ sessionId: 'other-session' });
      else if (reason === 'account') h.render({ user: { ...h.account, id: 'other-user' } });
      else h.render({ user: { ...h.account, permissions: [] } });
      await flush();
      const writes = h.hook.writes;
      if (stage === 'release') h.release.resolve();
      else if (stage === 'retry') await h.retry();
      else if (stage === 'create-error') h.creates[0].reject(h.slotBusy());
      else h.creates[0].resolve({ id: 'late-replacement' });
      await pending;
      assert.equal(h.creates.length, stage === 'release' ? 0 : 1, reason + ':' + stage);
      assert.equal(h.hook.writes, writes, reason + ':' + stage);
      assert.equal(h.location.hash, '/session/' + session.id);
      assert.deepEqual(h.errors, []);
      assert.equal(h.timers.size, 0);
      if (reason !== 'unmount') h.hook.unmount();
    }
  }
});

test('recreation always drops snapshot choices while retaining the original resources', async () => {
  for (const boot of [{ quickBoot: true }, { snapshots: true }, { snapshots: true, snapshot: 'login' }, { snapshots: true, quickBoot: true }]) {
    const h = await recreationHarness(boot);
    const pending = h.actions.recreateSession();
    h.release.resolve();
    await flush();
    assert.deepEqual(h.creates[0].args[5], { cpu: 3, memoryMb: 5120 });
    assert.deepEqual(h.device.launchOptions, { cpu: 3, memoryMb: 5120, ...boot });
    h.creates[0].resolve({ id: 'new-session' });
    await pending;
    h.hook.unmount();
  }
});

test('generated typing, paste and ownership changes forward exactly the focused device input in order', async () => {
  const h = await inputHarness();
  const expected = [];
  let seed = 0x461cafe;
  const rand = n => ((seed = Math.imul(seed, 1664525) + 1013904223 >>> 0) >>> 8) % n;
  const alphabet = Array.from('Привет Ёж!Чики-1z?$@💫');
  let connected = true;
  let canControl = true, pointerReady = true;
  const stream = { ...h.props.stream, send: msg => {
    if (connected) h.sent.push(msg);
    return connected;
  } };
  for (let i = 0; i < 450; i++) {
    const change = rand(12);
    if (!change) canControl = !canControl;
    if (change === 1) pointerReady = !pointerReady;
    if (change === 2) { connected = !connected; stream.connectionGeneration++; }
    const input = h.hook.render({ ...h.props, canControl, pointerReady, stream });
    const text = alphabet[rand(alphabet.length)];
    let prevented = false;
    const preventDefault = () => { prevented = true; };
    const mode = rand(8);
    if (mode === 0) {
      input.devicePaste({ preventDefault, clipboardData: { getData: type => {
        assert.equal(type, 'text/plain'); return text;
      } } });
    } else if (mode <= 2) {
      input.deviceKeyDown({ key: text, preventDefault, shiftKey: mode === 2 });
    } else {
      const flags = [{ ctrlKey: true }, { altKey: true }, { metaKey: true }, { nativeEvent: { isComposing: true } }, { keyCode: 229 }];
      input.deviceKeyDown({ key: text, preventDefault, ...flags[mode - 3] });
    }
    const accepted = canControl && pointerReady && mode <= 2;
    assert.equal(prevented, accepted);
    if (accepted && connected) expected.push({ kind: 'text', text });
    assert.deepEqual(h.sent, expected);
  }
  h.hook.unmount();
});

test('direct input keeps local commands, text composition and unsupported paste local', async () => {
  const h = await inputHarness();
  const input = h.hook.render(h.props);
  for (const key of ['Tab', 'Dead', 'Process', 'Shift', 'Home', 'Control', 'Meta', 'F1', 'Unidentified', '', '\t', '\ud800']) {
    input.deviceKeyDown({ key, preventDefault: assert.fail });
  }
  for (const text of ['', 'x'.repeat(1001), 'я\r\n', 'п\0', '\udc00']) {
    input.devicePaste({ clipboardData: { getData: () => text }, preventDefault: assert.fail });
  }
  input.deviceKeyDown({ key: 'я', defaultPrevented: true, preventDefault: assert.fail });
  input.devicePaste({ defaultPrevented: true, preventDefault: assert.fail });
  assert.deepEqual(h.sent, []);
  input.deviceKeyDown({ key: '@', ctrlKey: true, altKey: true,
    getModifierState: key => key === 'AltGraph', preventDefault() {} });
  input.devicePaste({ clipboardData: { getData: () => 'Я'.repeat(1000) }, preventDefault() {} });
  assert.deepEqual(h.sent, [{ kind: 'text', text: '@' }, { kind: 'text', text: 'Я'.repeat(1000) }]);
  h.hook.unmount();
});
