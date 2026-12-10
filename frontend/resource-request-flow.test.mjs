import assert from 'node:assert/strict';
import test from 'node:test';
import { load, deferred, flush, i18n } from './browser-test-support.mjs';

const selector = { kind: 'browser', browserName: 'chromium', browserVersion: '156', browserProfile: 'managed' };
const rows = [{ id: 'a-busy', kind: 'browser', state: 'busy', browserName: 'firefox', browserVersion: '131', browserProfile: 'esr', selector: { kind: 'browser', browserName: 'firefox' } },
  { id: 'z-free', kind: 'browser', state: 'free', ...selector, selector: { ...selector, hostId: 'host', deviceId: 'slot' } }];
const waiting = { id: 'request', state: 'waiting', resourceKind: 'browser', selector, sessionId: null };
const assigned = { ...waiting, state: 'assigned', sessionId: 'session' };
async function harness({ catalogue = async () => rows, create = async () => assigned, cancel = async () => ({ ...waiting, state: 'cancelled' }) } = {}) {
  const slots = [], effects = [], calls = [], opens = [], events = new EventTarget();
  let cursor = 0, writes = 0, enabled = true, notices = 0, ids = 0;
  const react = {
    useRef(initial) { const i = cursor++; return slots[i] ??= { current: initial }; },
    useState(initial) { const i = cursor++; if (!(i in slots)) slots[i] = initial; return [slots[i], next => { writes++; slots[i] = typeof next === 'function' ? next(slots[i]) : next; }]; },
    useEffect(effect, deps) { const i = cursor++; if (!slots[i] || deps.some((v, j) => !Object.is(v, slots[i].deps[j]))) effects.push(() => { slots[i]?.cleanup?.(); slots[i] = { deps, effect, cleanup: effect() }; }); },
  };
  const mod = await load('useResourceRequest', {
    react, './i18n': i18n,
    './queue-api': { notifyQueueChanged() { notices++; }, QUEUE_SNAPSHOT_EVENT: 'queue-snapshot' },
    './resource-api': {
      requestIdentity() { let last, key; return value => { const next = JSON.stringify(value); if (last !== next) { last = next; key = 'key-' + ++ids; } return key; }; },
      resourceApi: {
        catalogue: signal => { calls.push({ type: 'catalogue', signal }); return catalogue(signal); },
        create: (input, key, signal) => { calls.push({ type: 'create', input, key, signal }); return create(input, key, signal); },
        cancel: (id, signal) => { calls.push({ type: 'cancel', id, signal }); return cancel(id, signal); },
      },
    },
  }, { window: events });
  const render = () => { cursor = 0; const model = mod.useResourceRequest(id => opens.push(id), { enabled }); const pending = effects.splice(0); pending.forEach(effect => effect()); return model; };
  return { calls, opens, events, render,
    enabled(value) { enabled = value; },
    unmount() { slots.forEach(slot => slot?.cleanup?.()); },
    strictReplay() { slots.filter(slot => slot?.effect).forEach(slot => { slot.cleanup?.(); slot.cleanup = slot.effect(); }); },
    snapshot(value) { events.dispatchEvent(Object.assign(new Event('queue-snapshot'), { detail: value })); },
    get writes() { return writes; }, get notices() { return notices; },
  };
}

test('opening the browser parameter form loads the catalogue without allocating until explicit submit', async () => {
  const h = await harness(); h.render(); await flush();
  assert.equal(h.calls.filter(c => c.type === 'create').length, 0); assert.deepEqual(h.opens, []);
  await h.render().submit(selector);
  assert.deepEqual(h.calls.filter(c => c.type === 'create').map(c => c.input), [{ selector }]);
  assert.deepEqual(h.opens, ['session']); assert.equal(h.notices, 1);
  h.render(); await flush(); assert.equal(h.calls.filter(c => c.type === 'create').length, 1);
  h.unmount();
});

test('busy inventory waits for explicit selected requirements, then follows exactly one matching assignment', async () => {
  const h = await harness({ catalogue: async () => rows.map(row => ({ ...row, state: 'busy' })), create: async () => waiting });
  h.render(); await flush();
  assert.equal(h.calls.filter(c => c.type === 'create').length, 0);
  await h.render().submit(selector);
  // A queue snapshot may arrive before React commits the POST's state update.
  h.snapshot([{ ...assigned, id: 'foreign' }]); assert.deepEqual(h.opens, []);
  h.snapshot([assigned]); h.snapshot([assigned]); assert.deepEqual(h.opens, ['session']);
  const model = h.render();
  assert.equal(model.request.state, 'assigned');
  assert.deepEqual(h.calls.find(c => c.type === 'create').input.selector, selector);
  h.unmount();
});

test('parameter confirmation synchronously rejects same-turn duplicate submits', async () => {
  const pending = deferred(); const h = await harness({ create: () => pending.promise });
  h.render(); await flush(); const model = h.render(); assert.equal(h.calls.filter(c => c.type === 'create').length, 0);
  const first = model.submit(selector), second = model.submit(selector);
  assert.equal(h.calls.filter(c => c.type === 'create').length, 1); pending.resolve(assigned); await Promise.all([first, second]);
  assert.deepEqual(h.opens, ['session']); h.unmount();
});

test('uncertain allocation retries only on explicit submit with the same selected requirements and identity', async () => {
  let fail = true; const pending = deferred();
  const h = await harness({ create: () => fail ? Promise.reject(new Error('uncertain private details')) : pending.promise });
  h.render(); await flush(); await h.render().submit(selector); let model = h.render(); assert.equal(model.error, 'resources.failed');
  assert.equal(h.calls.filter(c => c.type === 'create').length, 1); h.render(); await flush();
  assert.equal(h.calls.filter(c => c.type === 'create').length, 1);
  fail = false; const first = model.submit(selector), second = model.submit(selector);
  const posts = h.calls.filter(c => c.type === 'create'); assert.equal(posts.length, 2);
  assert.equal(posts[0].key, posts[1].key); assert.deepEqual(posts[0].input, posts[1].input);
  pending.resolve(assigned); await Promise.all([first, second]); assert.deepEqual(h.opens, ['session']); h.unmount();
});

test('Strict Effects replay discards its abandoned catalogue and still requires explicit confirmation', async () => {
  const old = deferred(); let count = 0;
  const h = await harness({ catalogue: () => ++count === 1 ? old.promise : Promise.resolve(rows) });
  h.render(); h.strictReplay(); await flush(); old.resolve(rows); await flush();
  assert.equal(h.calls.filter(c => c.type === 'catalogue').length, 2);
  assert.equal(h.calls.filter(c => c.type === 'create').length, 0); assert.deepEqual(h.opens, []);
  await h.render().submit(selector);
  assert.equal(h.calls.filter(c => c.type === 'create').length, 1); assert.deepEqual(h.opens, ['session']); h.unmount();
});

for (const stage of ['catalogue', 'create']) test(`unmount fences delayed ${stage} even when the API ignores cancellation`, async () => {
  const pending = deferred(); const h = await harness(stage === 'catalogue' ? { catalogue: () => pending.promise } : { create: () => pending.promise });
  h.render(); await flush(); if (stage === 'create') void h.render().submit(selector);
  h.unmount(); const before = h.writes;
  pending.resolve(stage === 'catalogue' ? rows : assigned); await flush();
  assert.equal(h.writes, before); assert.deepEqual(h.opens, []); assert.equal(h.notices, 0);
  assert.ok(h.calls.every(c => c.signal.aborted));
});

test('permission loss and unauthorized events fence a late explicitly confirmed assignment', async () => {
  for (const revoke of ['permission', 'unauthorized']) {
    const pending = deferred(); const h = await harness({ create: () => pending.promise }); h.render(); await flush(); void h.render().submit(selector);
    if (revoke === 'permission') { h.enabled(false); h.render(); } else h.events.dispatchEvent(new Event('rdf:unauthorized'));
    const before = h.writes; pending.resolve(assigned); await flush();
    assert.deepEqual(h.opens, []); assert.equal(h.notices, 0); assert.equal(h.writes, before); h.unmount();
  }
});

test('catalogue retry never allocates a browser before parameter confirmation', async () => {
  let empty = true; const h = await harness({ catalogue: async () => empty ? [] : rows }); h.render(); await flush();
  const model = h.render(); assert.deepEqual(model.resources, []); assert.equal(h.calls.filter(c => c.type === 'create').length, 0);
  empty = false; model.retryCatalogue(); await flush(); assert.deepEqual(h.opens, []);
  assert.equal(h.calls.filter(c => c.type === 'create').length, 0); assert.deepEqual(h.render().resources, rows);
  await h.render().submit(selector); assert.deepEqual(h.opens, ['session']); h.unmount();
});
