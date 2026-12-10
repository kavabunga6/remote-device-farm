import assert from 'node:assert/strict';
import test from 'node:test';
import { load, deferred, flush } from './browser-test-support.mjs';

const lease = '00000000-1111-2222-3333-444444444444', driver = 'manual-driver', origin = 'https://farm.example';
const targets = [{ id: 'target-a', type: 'page', title: 'First page' }, { id: 'target-b', type: 'page', title: 'Second page' }];
const ticket = { ticket: 'a'.repeat(43), expiresAt: new Date(Date.now() + 30_000).toISOString(), wsPath: `/api/sessions/${lease}/devtools`, devtoolsOrigin: 'https://farm.example:8444' };
const api = await load('browser-devtools-api', { './api': { apiRequest() {}, jsonBody: JSON.stringify } });

test('target parser binds the current driver, limits page targets and treats titles only as text', () => {
  const parsed = api.parseDevToolsTargets({ driverId: driver, targets: [{ ...targets[0], title: '<script>title</script>\u202e', devtoolsFrontendUrl: 'https://evil.example' }] }, driver);
  assert.deepEqual(parsed, [{ ...targets[0], title: '<script>title</script>' }]);
  assert.equal(api.parseDevToolsTargets({ driverId: 'driver.1', targets: [{ ...targets[0], id: 'page.1' }] }, 'driver.1')[0].id, 'page.1');
  for (const value of [null, [], { driverId: 'old', targets }, { driverId: driver, targets: Array(65).fill(targets[0]) },
    { driverId: driver, targets: [targets[0], targets[0]] }, { driverId: driver, targets: [{ ...targets[0], type: 'iframe' }] },
    { driverId: driver, targets: [{ ...targets[0], id: '../target' }] }, { driverId: driver, targets: [{ ...targets[0], title: 'x'.repeat(4097) }] }]) {
    assert.throws(() => api.parseDevToolsTargets(value, driver));
  }
  assert.throws(() => api.parseDevToolsTargets({ driverId: driver, targets: [{ ...targets[0], id: 'page..1' }] }, driver));
});

test('frame URL uses the isolated fixed bootstrap and one ticket exclusively in its fragment', () => {
  const url = new URL(api.devToolsFrameUrl(ticket, lease, origin));
  assert.equal(url.origin, ticket.devtoolsOrigin); assert.equal(url.pathname, '/devtools/open.html'); assert.equal(url.search, '');
  assert.equal(decodeURIComponent(url.hash.slice(1)), `${ticket.wsPath}?ticket=${ticket.ticket}`);
  assert.equal(api.devToolsFrameUrl({ ...ticket, wsPath: `${ticket.wsPath}?ticket=${ticket.ticket}` }, lease, origin), url.href);
  assert.equal(url.href.includes('cookie'), false);
});

test('frame URL rejects same-origin, arbitrary origin paths, nonlocal HTTP and relay authority changes', () => {
  for (const devtoolsOrigin of [origin, origin + '/', 'javascript:alert(1)', '//evil.example', 'https://user:pass@tools.example',
    'https://tools.example/path', 'https://tools.example?x=1', 'https://tools.example#x', 'https://tools.example\n', 'http://tools.example']) {
    assert.throws(() => api.devToolsFrameUrl({ ...ticket, devtoolsOrigin }, lease, origin), devtoolsOrigin);
  }
  for (const wsPath of ['https://evil.example/socket', '//evil.example/socket', '/api/sessions/other/devtools',
    `${ticket.wsPath}?ticket=other`, `${ticket.wsPath}?ticket=${ticket.ticket}&x=1`, `${ticket.wsPath}/../devtools`, '/api/sessions/%2e%2e/devtools']) {
    assert.throws(() => api.devToolsFrameUrl({ ...ticket, wsPath }, lease, origin), wsPath);
  }
  assert.throws(() => api.devToolsFrameUrl(ticket, '../lease', origin));
  assert.ok(api.devToolsFrameUrl({ ...ticket, devtoolsOrigin: 'http://localhost:8444' }, lease, 'http://127.0.0.1:5190'));
});

test('expired, oversized and control-bearing tickets cannot become iframe URLs', () => {
  for (const change of [{ ticket: 'short' }, { ticket: 'x'.repeat(42) }, { ticket: 'x'.repeat(44) }, { ticket: 'x'.repeat(257) }, { ticket: 'a'.repeat(25) + '\n' },
    { expiresAt: 'invalid' }, { expiresAt: new Date(Date.now() - 1).toISOString() }, { expiresAt: new Date(Date.now() + 120_000).toISOString() }]) {
    assert.throws(() => api.devToolsFrameUrl({ ...ticket, ...change }, lease, origin));
  }
});

test('API uses only lease-bound targets/tickets, current manual IDs, deadlines and caller cancellation', async () => {
  const calls = [], signal = new AbortController().signal;
  const actual = await load('browser-devtools-api', { './api': { jsonBody: JSON.stringify, apiRequest: async (...args) => {
    calls.push(args); return calls.length === 1 ? { driverId: driver, targets } : ticket;
  } } });
  assert.deepEqual(await actual.browserDevToolsApi.targets(lease, driver, signal), targets);
  await actual.browserDevToolsApi.open(lease, driver, targets[0].id, signal, origin);
  assert.equal(calls[0][0], `/sessions/${lease}/devtools/targets?driverId=${driver}`);
  assert.equal(calls[1][0], `/sessions/${lease}/devtools/tickets`);
  assert.deepEqual(JSON.parse(calls[1][1].body), { driverId: driver, targetId: targets[0].id });
  for (const [, options] of calls) { assert.equal(options.signal, signal); assert.equal(options.timeoutMs, 10_000); }
  assert.equal(calls[1][1].method, 'POST');
});

async function harness() {
  let cursor = 0, effects = [], writes = 0;
  const slots = [], calls = [], events = new EventTarget(); events.location = { origin };
  let list = async () => targets, mint = async () => 'https://farm.example:8444/devtools/open.html#first';
  const react = {
    useRef: value => slots[cursor++] ??= { current: value },
    useState: initial => { const i = cursor++; if (!(i in slots)) slots[i] = initial; return [slots[i], value => { writes++; slots[i] = typeof value === 'function' ? value(slots[i]) : value; }]; },
    useEffect: (effect, deps) => { const i = cursor++; if (!slots[i] || deps.some((v, j) => !Object.is(v, slots[i].deps[j]))) effects.push(() => { slots[i]?.cleanup?.(); slots[i] = { deps, cleanup: effect() }; }); },
  };
  const mod = await load('useBrowserDevTools', { react, './browser-devtools-api': { browserDevToolsApi: {
    targets: async (...args) => { calls.push(['targets', ...args]); return list(...args); },
    open: async (...args) => { calls.push(['open', ...args]); return mint(...args); },
  } } }, { window: events });
  const options = { sessionId: lease, driverId: driver, scope: 'owner:lease', enabled: true, visible: true, deskActive: false };
  return { options, calls, events, list: fn => { list = fn; }, mint: fn => { mint = fn; },
    render: () => { cursor = 0; const result = mod.useBrowserDevTools(options); const pending = effects; effects = []; pending.forEach(f => f()); return result; },
    unmount: () => slots.forEach(s => s?.cleanup?.()), get writes() { return writes; } };
}

test('hidden/disabled tools make no API calls; visible tools list targets but mint only after selection and explicit Open', async () => {
  for (const inactive of ['enabled', 'visible']) { const h = await harness(); h.options[inactive] = false; h.render(); await flush(); assert.deepEqual(h.calls, []); h.unmount(); }
  const h = await harness(); h.render(); await flush(); let model = h.render(); assert.equal(h.calls.length, 1);
  await model.open(); assert.equal(h.calls.length, 1); model.select('target-a'); model = h.render(); await model.open();
  assert.equal(h.calls.filter(c => c[0] === 'open').length, 1); assert.ok(h.render().frameUrl); h.unmount();
});

test('double Open cannot mint parallel one-use tickets and refresh never reconnects automatically', async () => {
  const h = await harness(), gate = deferred(); h.mint(() => gate.promise); h.render(); await flush(); h.render().select('target-a');
  const first = h.render().open(); await h.render().open(); assert.equal(h.calls.filter(c => c[0] === 'open').length, 1);
  gate.resolve('https://farm.example:8444/devtools/open.html#first'); await first; assert.ok(h.render().frameUrl);
  await h.render().refresh(); assert.equal(h.render().frameUrl, null); assert.equal(h.calls.filter(c => c[0] === 'open').length, 1); h.unmount();
});

test('driver/role/visibility/closed-state and Desk portal changes immediately discard iframe and stale mint replies', async () => {
  for (const change of [{ driverId: 'reopened-driver' }, { scope: 'different-owner' }, { visible: false }, { enabled: false }, { deskActive: true }]) {
    const h = await harness(), gate = deferred(); h.mint(() => gate.promise); h.render(); await flush(); h.render().select('target-a');
    const pending = h.render().open(), signal = h.calls.at(-1)[4]; Object.assign(h.options, change);
    assert.equal(h.render().frameUrl, null); assert.equal(signal.aborted, true);
    gate.resolve('https://farm.example:8444/devtools/open.html#stale'); await pending; assert.equal(h.render().frameUrl, null); assert.equal(h.render().selectedTarget, ''); h.unmount();
  }
});

test('unauthorized and unmount fence iframe work even if a transport ignores abort', async () => {
  const h = await harness(), gate = deferred(); h.mint(() => gate.promise); h.render(); await flush(); h.render().select('target-a');
  const pending = h.render().open(); h.events.dispatchEvent(new Event('rdf:unauthorized'));
  gate.resolve('https://farm.example:8444/devtools/open.html#stale'); await pending; assert.equal(h.render().frameUrl, null);
  await h.render().open(); assert.equal(h.calls.filter(c => c[0] === 'open').length, 1); h.unmount();
  const other = await harness(), list = deferred(); other.list(() => list.promise); other.render(); other.unmount(); const before = other.writes;
  list.resolve(targets); await flush(); assert.equal(other.writes, before);
});

test('changing selected tab clears the old iframe and stale iframe errors cannot clear a new one', async () => {
  const h = await harness(); let n = 0; h.mint(async () => 'https://farm.example:8444/devtools/open.html#' + ++n);
  h.render(); await flush(); h.render().select('target-a'); await h.render().open(); const old = h.render().frameUrl;
  h.render().select('target-b'); assert.equal(h.render().frameUrl, null); await h.render().open(); const next = h.render().frameUrl;
  h.render().frameFailed(old); assert.equal(h.render().frameUrl, next); h.render().frameFailed(next); assert.equal(h.render().frameUrl, null); assert.equal(h.render().error, true); h.unmount();
});
