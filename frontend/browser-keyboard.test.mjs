import assert from 'node:assert/strict';
import test from 'node:test';
import { deferred, flush, load, tools, uiHarness } from './browser-test-support.mjs';

async function setup() {
  const target = { isConnected: true, contains: element => element === target }, farmInput = { closest: () => farmInput };
  const document = { activeElement: target, visibilityState: 'visible', fullscreenElement: null };
  const h = await uiHarness('useBrowserKeyboard', { document }), calls = [];
  let gate;
  const options = { enabled: true, healthy: () => true, scope: 'owner:lease', deskActive: false,
    text: async value => { calls.push(['text', value]); await gate?.promise; },
    key: async value => { calls.push(['key', value]); await gate?.promise; } };
  const event = (extra = {}) => ({ currentTarget: target, target, key: '', nativeEvent: {}, defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.stopped = true; }, ...extra });
  return { ...h, options, target, farmInput, document, calls, event, gate: value => { gate = value; },
    handlers: () => h.render(options), key: key => { const e = event({ key }); h.render(options).onKeyDown(e); return e; } };
}

test('focused desktop typing and Enter preserve order with one in-flight request and coalesced text', async () => {
  const h = await setup(), gate = deferred(); h.gate(gate);
  assert.equal(h.key('y').defaultPrevented, true); await flush();
  for (const key of ['a', '.', 'r', 'u', 'Enter']) assert.equal(h.key(key).defaultPrevented, true);
  assert.deepEqual(h.calls, [['text', 'y']]);
  gate.resolve(); await flush(); await flush();
  assert.deepEqual(h.calls, [['text', 'y'], ['text', 'a.ru'], ['key', 'Enter']]); h.unmount();
});

test('farm fields, modifiers, Desk Escape and fullscreen Escape never forward native browser input', async () => {
  const h = await setup();
  for (const extra of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }]) {
    const e = h.event({ key: 'a', ...extra }); h.handlers().onKeyDown(e); assert.equal(e.defaultPrevented, false);
  }
  const field = h.event({ key: 'a', target: h.farmInput }); h.handlers().onKeyDown(field); assert.equal(field.defaultPrevented, false);
  h.document.activeElement = h.farmInput; assert.equal(h.key('a').defaultPrevented, false);
  h.document.activeElement = h.target; h.options.deskActive = true; assert.equal(h.key('Escape').defaultPrevented, false);
  h.options.deskActive = false; h.document.fullscreenElement = {}; assert.equal(h.key('Escape').defaultPrevented, false);
  await flush(); assert.deepEqual(h.calls, []); h.unmount();
});

test('permission loss, blur, hidden state and stale scopes discard pending keyboard data', async () => {
  for (const revoke of ['permission', 'blur', 'hidden', 'scope', 'health']) {
    const h = await setup(), gate = deferred(); h.gate(gate); h.key('a'); await flush(); h.key('b'); h.key('Enter');
    if (revoke === 'permission') h.options.enabled = false;
    if (revoke === 'blur') { h.handlers().onBlur(h.event({ relatedTarget: h.farmInput })); h.document.activeElement = h.farmInput; }
    if (revoke === 'hidden') h.document.visibilityState = 'hidden';
    if (revoke === 'scope') h.options.scope = 'other-owner:lease';
    if (revoke === 'health') h.options.healthy = () => false;
    h.handlers(); gate.resolve(); await flush(); await flush(); assert.deepEqual(h.calls, [['text', 'a']], revoke); h.unmount();
  }
});

test('composition and plain-text paste use bounded OS text without forwarding HTML or key syntax', async () => {
  const h = await setup(), handlers = h.handlers();
  handlers.onCompositionStart(h.event()); assert.equal(h.key('x').defaultPrevented, false);
  handlers.onCompositionEnd(h.event({ data: '你好' })); await flush();
  handlers.onPaste(h.event({ clipboardData: { getData: kind => kind === 'text/plain' ? 'ya.ru' : '<script>private</script>' } }));
  await flush(); assert.deepEqual(h.calls, [['text', '你好'], ['text', 'ya.ru']]);
  for (const value of ['x'.repeat(1001), 'bad\u0000text', '\t', '\ud800']) {
    handlers.onPaste(h.event({ clipboardData: { getData: () => value } }));
  }
  await flush(); assert.equal(h.calls.length, 2); h.unmount();
});

test('keyboard queue stays bounded and does not replay deferred work after unmount', async () => {
  const h = await setup(), gate = deferred(); h.gate(gate); h.key('a'); await flush();
  for (let i = 0; i < 100; i++) h.key('ArrowDown');
  gate.resolve(); await flush(); await flush(); assert.equal(h.calls.length, 33);
  h.key('z'); h.unmount(); await flush(); assert.equal(h.calls.length, 33);
});

test('a queued OS dispatch gate rechecks focus after waiting for another browser operation', async () => {
  const h = await setup(), gate = deferred(), applied = [];
  h.options.text = async (value, eligible) => { await gate.promise; if (eligible()) applied.push(value); };
  h.key('a'); await flush();
  h.handlers().onBlur(h.event({ relatedTarget: h.farmInput })); h.document.activeElement = h.farmInput;
  gate.resolve(); await flush(); assert.deepEqual(applied, []); h.unmount();
});

test('Strict Effects replay accepts new typing without reviving the closed generation', async () => {
  const slots = []; let cursor = 0, setup;
  const react = { useRef: initial => slots[cursor++] ??= { current: initial }, useEffect: effect => { setup = effect; } };
  const target = { isConnected: true, contains: element => element === target }, document = { activeElement: target, visibilityState: 'visible', fullscreenElement: null };
  const mod = await load('useBrowserKeyboard', { react, './browser-api': tools }, { document });
  const applied = [], options = { enabled: true, healthy: () => true, scope: 'owner:lease', deskActive: false,
    text: async value => applied.push(value), key: async value => applied.push(value) };
  const handlers = mod.useBrowserKeyboard(options), cleanup = setup();
  const key = value => handlers.onKeyDown({ key: value, currentTarget: target, target, nativeEvent: {}, preventDefault() {}, stopPropagation() {} });
  key('a'); cleanup(); const secondCleanup = setup();
  key('b'); await flush(); assert.deepEqual(applied, ['b']); secondCleanup();
});
