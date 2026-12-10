import assert from 'node:assert/strict';
import test from 'node:test';
import { flush, deferred, ApiError, BrowserDriverError, load, i18n, tools, user, session, harness, statusReply, uiHarness } from './browser-test-support.mjs';

test('addresses canonicalize safely without credentials or executable schemes', () => {
  assert.equal(tools.browserUrl(' HTTPS://Example.COM/a b '), 'https://example.com/a%20b');
  assert.equal(tools.browserUrl('about:blank'), 'about:blank');
  assert.equal(tools.browserUrl(' ya.ru '), 'https://ya.ru/');
  assert.equal(tools.browserUrl('example.com:8443/path?q=1'), 'https://example.com:8443/path?q=1');
  assert.equal(tools.browserUrl('localhost:8443'), 'https://localhost:8443/');
  assert.throws(() => tools.browserUrl('ya.ru', false), /browser.invalidUrl/);
  for (const value of ['javascript:alert(1)', 'javascript:80', 'data:text/html,test', 'file:///secret', 'ftp://example.com', 'https://user:password@example.com', 'user:password@example.com', '//example.com', '/path', 'about:config']) {
    assert.throws(() => tools.browserUrl(value), /browser.invalidUrl/);
  }
});

test('wheel desktop points map inside the content viewport including browser chrome and page zoom', () => {
  const metrics = { screenX: 0, screenY: 0, outerWidth: 1280, outerHeight: 720, innerWidth: 1280, innerHeight: 635,
    devicePixelRatio: 1, screenWidth: 1280, screenHeight: 720 };
  assert.deepEqual(tools.browserViewportPoint({ x: 320, y: 432 }, metrics), { x: 320, y: 347 });
  assert.equal(tools.browserViewportPoint({ x: 320, y: 40 }, metrics), null);
  assert.deepEqual(tools.browserViewportPoint({ x: 320, y: 432 }, { ...metrics, innerWidth: 640, innerHeight: 317.5, devicePixelRatio: 2 }), { x: 160, y: 173 });
  assert.equal(tools.browserViewportPoint({ x: 320, y: 432 }, { ...metrics, innerHeight: NaN }), null);
  assert.equal(tools.browserViewportPoint({ x: 1280, y: 432 }, metrics), null);
  const fullHD = { screenX: 0, screenY: 0, outerWidth: 1920, outerHeight: 1080, innerWidth: 1920, innerHeight: 995,
    devicePixelRatio: 1, screenWidth: 1920, screenHeight: 1080 };
  assert.deepEqual(tools.browserViewportPoint({ x: 1440, y: 850, width: 1920, height: 1080 }, fullHD), { x: 1440, y: 765 });
  assert.deepEqual(tools.browserPoint(720, 425, { left: 0, top: 0, width: 960, height: 540 }, 1920, 1080), { x: 1440, y: 850 });
});

test('scroll payloads are bounded integers validated before any request', async () => {
  const calls = [];
  const api = await load('browser-api', { './api': { ApiError, jsonBody: JSON.stringify, apiRequest: async (...args) => calls.push(args) }, './i18n': i18n });
  for (const deltaY of [-1001, 1001, 0.5, Infinity, NaN, '12', undefined]) {
    await assert.rejects(api.browserInput('lease', 'driver', { kind: 'scroll', deltaY }, new AbortController().signal));
  }
  assert.equal(calls.length, 0);
  for (const deltaY of [-1000, 1000]) await api.browserInput('lease', 'driver', { kind: 'scroll', deltaY }, new AbortController().signal);
  assert.deepEqual(JSON.parse(calls.at(-1)[1].body), { driverId: 'driver', kind: 'scroll', deltaY: 1000 });
});

test('wheel listener is non-passive, converts modes and coalesces floods without scrolling the farm page', async () => {
  const document = { visibilityState: 'visible' }, node = new EventTarget(); node.height = 720;
  node.width = 1280; node.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1280, height: 720 });
  let options, calls = [], healthy = true;
  const add = node.addEventListener.bind(node);
  node.addEventListener = (type, listener, value) => { options = value; add(type, listener, value); };
  const h = await uiHarness('useBrowserWheel', { document });
  const delta = h.mod.browserWheelDelta;
  assert.equal(delta({ deltaY: 1.5, deltaMode: 1 }, 720), 24);
  assert.equal(delta({ deltaY: -2, deltaMode: 2 }, 720), -1000);
  assert.equal(delta({ deltaY: Infinity, deltaMode: 0 }, 720), 0);
  const pending = deferred(), ref = { current: node };
  const scroll = async value => { calls.push(value); await pending.promise; };
  h.render(ref, true, () => healthy, scroll, 'owner'); assert.equal(options.passive, false);
  const dispatch = (deltaY = 80, extras = {}) => {
    const event = Object.assign(new Event('wheel', { cancelable: true, bubbles: true }), { deltaY, deltaMode: 0, clientX: 640, clientY: 360, ...extras });
    node.dispatchEvent(event); return event;
  };
  assert.equal(dispatch().defaultPrevented, true);
  for (let i = 0; i < 100; i++) assert.equal(dispatch().defaultPrevented, true);
  await flush(); assert.deepEqual(calls, [80]); pending.resolve(); await flush();
  healthy = false; assert.equal(dispatch().defaultPrevented, false); healthy = true;
  document.visibilityState = 'hidden'; assert.equal(dispatch().defaultPrevented, false); document.visibilityState = 'visible';
  assert.equal(dispatch(80, { ctrlKey: true }).defaultPrevented, false);
  assert.equal(dispatch(0).defaultPrevented, false);
  h.render(ref, false, () => healthy, scroll, 'owner'); assert.equal(dispatch().defaultPrevented, false);
  h.unmount(); assert.deepEqual(calls, [80, 1000]);
});

test('wheel scope or permission changes discard both deferred and coalesced callbacks', async () => {
  const document = { visibilityState: 'visible' }, node = new EventTarget();
  Object.assign(node, { width: 1280, height: 720, getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 720 }) });
  const h = await uiHarness('useBrowserWheel', { document }), ref = { current: node }, calls = [], gate = deferred();
  const scroll = async delta => { calls.push(delta); await gate.promise; };
  const dispatch = () => node.dispatchEvent(Object.assign(new Event('wheel', { cancelable: true }), { deltaY: 120, deltaMode: 0, clientX: 640, clientY: 360 }));
  h.render(ref, true, () => true, scroll, 'owner'); dispatch();
  h.render(ref, false, () => true, scroll, 'owner'); await flush(); assert.deepEqual(calls, []);
  h.render(ref, true, () => true, scroll, 'owner'); dispatch(); await flush(); dispatch();
  assert.deepEqual(calls, [120]);
  h.render(ref, true, () => true, scroll, 'different-owner'); gate.resolve(); await flush();
  assert.deepEqual(calls, [120]); h.unmount();
});

test('wheel sends bounded manual W3C viewport actions at the hovered content point without setting busy', async () => {
  const h = await harness(statusReply('manual')); await h.render().connect();
  await h.render().scroll(120, { x: 320, y: 432 });
  const geometry = h.calls.find(call => call[1].endsWith('/execute/sync'));
  assert.deepEqual(geometry[4], { script: tools.BROWSER_VIEWPORT_SCRIPT, args: [] });
  assert.equal(geometry[5], 15000);
  const actions = h.calls.find(call => call[1].endsWith('/actions'));
  assert.deepEqual(actions[4], { actions: [{ type: 'wheel', id: 'manual-wheel', actions: [
    { type: 'scroll', origin: 'viewport', x: 320, y: 347, deltaX: 0, deltaY: 120, duration: 0 },
  ] }] });
  assert.ok(actions[5] > 0 && actions[5] <= 15000);
  assert.equal(h.calls.some(call => call[1] === '/browser/input'), false);
  assert.equal(h.render().busy, false); h.unmount();
});

test('wheel rechecks frame health and visibility after a delayed geometry reply', async () => {
  const gate = deferred(), h = await harness(async (...args) => args[1].endsWith('/execute/sync') ? gate.promise : statusReply('manual')(...args));
  await h.render().connect();
  const running = h.render().scroll(120, { x: 320, y: 432 }); await flush();
  h.health(false);
  gate.resolve(await statusReply('manual')('lease', '/session/existing/execute/sync')); await running;
  assert.equal(h.calls.some(call => call[1].endsWith('/actions')), false);
  assert.equal(h.render().driver, 'existing'); h.unmount();
});

test('click coordinates scale to full desktop pixels and navigation validates the driver binding', () => {
  assert.deepEqual(tools.browserPoint(330, 200, { left: 10, top: 20, width: 640, height: 360 }, 1280, 720), { x: 640, y: 360 });
  assert.deepEqual(tools.browserPoint(9999, -3, { left: 10, top: 20, width: 640, height: 360 }, 1280, 720), { x: 1279, y: 0 });
  assert.equal(tools.browserPoint(10, 20, { left: 10, top: 20, width: 0, height: 360 }, 1280, 720), null);
  assert.equal(tools.driverPath('manual-driver', '/back'), '/session/manual-driver/back');
  for (const value of [undefined, null, 123, '../private', 'a'.repeat(257)]) assert.throws(() => tools.driverPath(value, '/back'));
});

test('WebDriver requests use apiRequest, manual identity, bounded deadlines and safe errors', async () => {
  const calls = [];
  let reply = { value: { ready: true } };
  const api = await load('browser-api', { './api': { ApiError, jsonBody: JSON.stringify, apiRequest: async (...args) => { calls.push(args); if (reply instanceof Error) throw reply; return reply; } }, './i18n': i18n });
  const signal = new AbortController().signal;
  assert.deepEqual(await api.browserRequest('lease', '/status', signal), { ready: true });
  assert.equal(calls[0][0], '/sessions/lease/webdriver/status');
  assert.equal(calls[0][1].headers['X-RDF-WebDriver-Client'], 'manual');
  assert.equal(calls[0][1].timeoutMs, 150000);
  await api.browserRequest('lease', '/session', signal, 'POST', { capabilities: {} });
  assert.deepEqual(JSON.parse(calls.at(-1)[1].body), { capabilities: {} });
  reply = { value: 'YXJ0aWZhY3Q=' };
  assert.equal(await api.browserRequest('lease', api.driverPath('manual-driver', '/screenshot'), signal), reply.value);
  assert.equal(calls.at(-1)[0], '/sessions/lease/webdriver/session/manual-driver/screenshot');
  assert.equal(calls.at(-1)[1].method, 'GET');
  for (reply of [{ value: { error: 'unknown error', message: 'http://private/password' } }, new ApiError('/private/path', 403), new Error('secret')]) {
    await assert.rejects(api.browserRequest('lease', '/status', signal), error => error.message === 'browser.failed');
  }
  reply = new ApiError('secret', 409);
  await assert.rejects(api.browserRequest('lease', '/status', signal), /browser.conflict/);
  reply = new ApiError('private URL', 404, undefined, undefined, 'no such element');
  await assert.rejects(api.browserRequest('lease', '/session/id/element/active', signal), error =>
    error instanceof api.BrowserDriverError && error.code === 'no such element' && error.status === 404 && error.message === 'browser.failed');
});

test('desktop input validates binding, pixels, text and keys before posting to the gateway', async () => {
  const calls = [];
  const api = await load('browser-api', { './api': { ApiError, jsonBody: JSON.stringify, apiRequest: async (...args) => { calls.push(args); } }, './i18n': i18n });
  const signal = new AbortController().signal;
  await api.browserInput('lease', 'manual-driver', { kind: 'click', x: 1279, y: 719 }, signal);
  assert.equal(calls[0][0], '/sessions/lease/browser/input');
  assert.deepEqual(JSON.parse(calls[0][1].body), { driverId: 'manual-driver', kind: 'click', x: 1279, y: 719 });
  assert.equal(calls[0][1].signal, signal);
  for (const payload of [{ kind: 'click', x: -1, y: 0 }, { kind: 'click', x: 1920, y: 0 }, { kind: 'click', x: 0, y: 1080 }, { kind: 'click', x: NaN, y: 0 }, { kind: 'text', text: '' }, { kind: 'text', text: 'a'.repeat(1001) }, { kind: 'text', text: '\uD800' }, { kind: 'text', text: '\u0085' }, { kind: 'key', key: '__proto__' }]) {
    await assert.rejects(api.browserInput('lease', 'manual-driver', payload, signal));
  }
  await assert.rejects(api.browserInput('lease', '../unbound', { kind: 'key', key: 'Enter' }, signal));
  assert.equal(calls.length, 1);
  await api.browserInput('lease', 'manual-driver', { kind: 'text', text: '\u{1f642}'.repeat(1000) }, signal);
  await api.browserInput('lease', 'manual-driver', { kind: 'text', text: 'line\nbreak' }, signal);
  assert.equal(calls.length, 3);
});

test('viewing never starts or polls WebDriver; Connect attaches manual or creates exactly once', async () => {
  for (const mode of [null, 'manual']) {
    const h = await harness(statusReply(mode));
    let hook = h.render();
    assert.equal(h.calls.length, 0); assert.equal(h.timers.size, 1); assert.equal(h.metadata.length, 0);
    await Promise.all([hook.connect(), hook.connect()]); hook = h.render();
    assert.equal(hook.driver, mode === 'manual' ? 'existing' : 'created');
    assert.equal(h.calls.filter(call => call[1] === '/session').length, mode === 'manual' ? 0 : 1);
    await flush(); h.unmount();
  }
});

test('automation conflict never creates or takes over a driver', async () => {
  const h = await harness(statusReply('automation')); await h.render().connect();
  assert.equal(h.render().error, 'browser.conflict'); assert.equal(h.calls.length, 1); h.unmount();
});

test('owner/admin and all three permissions are mandatory, even with shared control', async () => {
  const h = await harness();
  for (const denied of [{ ...session, ownerId: 'other' }, { ...session, access: 'control' }, { ...session, access: 'view' }, { ...session, deviceKind: 'usb-android' }]) assert.equal(h.mod.browserAccess(denied, user), false);
  for (const permission of user.permissions) assert.equal(h.mod.browserAccess(session, { ...user, permissions: user.permissions.filter(p => p !== permission) }), false);
  assert.equal(h.mod.browserAccess({ ...session, ownerId: 'other' }, { ...user, permissions: [...user.permissions, 'sessions.manageAll'] }), true);
  h.switch({ ...user, permissions: [] }); await h.render().connect(); assert.equal(h.calls.length, 0); h.unmount();
});

test('manual connection never starts screenshot polling', async () => {
  const h = await harness(statusReply()); await h.render().connect(); h.render();
  await h.advance(10000);
  assert.equal(h.calls.some(call => call[1].includes('/screenshot')), false); h.unmount();
});

test('driver 401/403 clear metadata without a missing-farm notification', async () => {
  for (const status of [401, 403]) {
    let fail = false;
    const h = await harness(async (...args) => { if (fail) throw new BrowserDriverError(status); return statusReply()(...args); });
    await h.render().connect(); h.render(); await flush();
    fail = true; await h.render().command('/back'); const hook = h.render();
    assert.equal(hook.session, null); assert.equal(hook.driver, ''); assert.equal(hook.error, 'browser.unavailable');
    assert.equal(h.missing.length, 0); const count = h.calls.length; await h.tick(); assert.equal(h.calls.length, count); h.unmount();
  }
});

test('navigation uses W3C but desktop mouse, text and paging use the bound gateway', async () => {
  const h = await harness(statusReply('manual'));
  await h.render().connect(); const hook = h.render(); await flush();
  await hook.navigate('javascript:alert(1)'); assert.equal(h.render().error, 'browser.invalidUrl');
  await hook.navigate('https://EXAMPLE.com'); assert.deepEqual(h.calls.findLast(call => call[3] === 'POST').slice(1, 5).filter((_, i) => i !== 1), ['/session/existing/url', 'POST', { url: 'https://example.com/' }]);
  await hook.typeText('temporary'); assert.equal(h.calls.at(-1)[1], '/browser/input'); assert.deepEqual(h.calls.at(-1)[4], { driverId: 'existing', kind: 'text', text: 'temporary' });
  await hook.click({ x: 400, y: 300 }); assert.deepEqual(h.calls.at(-1)[4], { driverId: 'existing', kind: 'click', x: 400, y: 300 });
  await hook.page(true); assert.deepEqual(h.calls.at(-1)[4], { driverId: 'existing', kind: 'key', key: 'PageDown' });
  assert.equal(h.calls.some(call => /actions|element|screenshot/.test(call[1])), false); h.unmount();
});

test('foreground controls serialize behind an in-flight manual command', async () => {
  const pending = deferred();
  const h = await harness(async (...args) => args[1].endsWith('/refresh') ? pending.promise : statusReply('manual')(...args));
  await h.render().connect(); h.render(); await flush();
  const first = h.render().command('/refresh'), control = h.render().command('/back');
  assert.equal(h.calls.some(call => call[1].endsWith('/back')), false);
  pending.resolve(null); await first; await control;
  assert.equal(h.calls.findLast(call => call[3] === 'POST')[1], '/session/existing/back'); h.unmount();
});

test('unmount aborts a pending manual command without late state writes', async () => {
  const pending = deferred();
  const h = await harness(async (...args) => args[1].endsWith('/back') ? pending.promise : statusReply('manual')(...args));
  await h.render().connect(); h.render(); await flush();
  const running = h.render().command('/back'), signal = h.calls.at(-1)[2]; h.unmount(); const writes = h.writes;
  pending.resolve(null); await running; assert.equal(signal.aborted, true); assert.equal(h.writes, writes);
});

test('retained callbacks cannot control a replaced session or bypass new permissions', async () => {
  const h = await harness(statusReply()); const previous = h.render();
  h.switch({ ...user, permissions: [] }); h.render();
  await previous.connect(); await previous.command('/back'); assert.equal(h.calls.length, 0);
  h.switch(user, { ...session, id: 'another-lease' }); h.render();
  await previous.connect(); assert.equal(h.calls.length, 0); h.unmount();
});

test('revoked actions do not send cleanup requests with lost access', async () => {
  let fail = false;
  const h = await harness(async (...args) => { if (fail) throw new BrowserDriverError(403); return statusReply('manual')(...args); });
  await h.render().connect(); h.render(); await flush(); fail = true;
  await h.render().click({ x: 1, y: 2 });
  assert.equal(h.calls.at(-1)[3], 'POST'); assert.equal(h.render().session, null); h.unmount();
});

test('Connect revalidates ownership before any WebDriver command', async () => {
  const h = await harness(statusReply()); h.render();
  h.metadataReply({ ...session, ownerId: 'different-tenant' }); await h.render().connect();
  assert.equal(h.calls.length, 0); assert.equal(h.render().session, null); h.unmount();
});

test('owner metadata remains available to release-only users without granting WebDriver access', async () => {
  const h = await harness(statusReply()); h.switch({ ...user, permissions: ['sessions.stop'] }); h.render();
  assert.equal(h.render().session.id, session.id); assert.equal(h.mod.browserOwner(session, { ...user, permissions: ['sessions.stop'] }), true);
  await h.render().connect(); await h.render().pressKey('Enter'); assert.equal(h.calls.length, 0);
  for (const denied of [{ ...session, ownerId: 'other' }, { ...session, access: 'view' }, { ...session, access: 'control' }]) assert.equal(h.mod.browserOwner(denied, user), false);
  h.metadataReply({ ...session, ownerId: 'other' }); await h.tick(3000); assert.equal(h.render().session, null);
  h.switch({ ...user, permissions: ['sessions.stop'] }, { ...session }); h.render(); assert.equal(h.render().session, null);
  h.unmount();
});

test('remote key allowlist sends semantic desktop keys without accepting arbitrary values', async () => {
  const h = await harness(statusReply('manual')); await h.render().connect(); const hook = h.render(); await flush();
  for (const key of ['Enter', 'Tab', 'Backspace', 'Escape', 'PageUp', 'PageDown', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']) {
    await hook.pressKey(key);
    assert.deepEqual(h.calls.at(-1)[4], { driverId: 'existing', kind: 'key', key });
  }
  const count = h.calls.length;
  for (const key of ['arbitrary', '\uE008', '__proto__', 'toString', undefined]) await hook.pressKey(key);
  assert.equal(h.calls.length, count); h.unmount();
});
