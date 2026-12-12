import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { createIosRuntime } from './ios-agent.mjs';
import { iosAppCommand } from './ios-apps.mjs';
import { controlIosDevice } from './ios-control.mjs';

function fixture() {
  const sessionId = randomUUID(), gestureId = randomUUID();
  const hold = Promise.withResolvers(), inspector = Promise.withResolvers();
  const seen = [];
  const pointerReady = Promise.resolve({ async send(event) {
    seen.push(event.phase || event.action);
    if (event.phase === 'down') await hold.promise;
    return true;
  } });
  const entry = { controller: new AbortController(), driverClient: 'device', nativeManual: true, pointerReady };
  const provider = {
    sessions: new Map([[sessionId, entry]]),
    describe: current => ({ ready: !current.controller.signal.aborted }),
    ops: {
      async 'ios-inspect'() { seen.push('inspect'); await inspector.promise; return {}; },
      'ios-control': (lease, params, ctx) => controlIosDevice(lease, params, ctx.signal,
        () => { throw Error('A touch cannot enter WebDriver'); }),
    },
  };
  const runtime = createIosRuntime({ maxPending: 64 }, provider);
  const send = (action, params = {}) => runtime.command({ id: randomUUID(), action, sessionId, params,
    deadlineAt: Date.now() + 2000 });
  const finger = phase => send('ios-control', { action: 'touch', phase, gestureId, x: .6, y: .5 });
  return { hold, inspector, seen, send, finger, entry };
}

test('native drag completes while the inspector is blocked and preserves the order of the finger', async () => {
  const { hold, inspector, seen, send, finger, entry } = fixture();
  const slow = send('ios-inspect');
  const touches = Promise.all(['down', 'move', 'up'].map(finger));
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(seen, ['inspect', 'down']);
    hold.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(seen, ['inspect', 'down', 'move', 'up']);
    assert.equal(entry.pointerTail, null);
  } finally { hold.resolve(); inspector.resolve(); await Promise.all([touches, slow]); }
});

test('the app list is available during a cold connect without starting another mutation', async () => {
  const sessionId = randomUUID();
  const handshake = Promise.withResolvers();
  const entry = { controller: new AbortController(), installedApps: new Map([['org.example.demo', {}]]) };
  const events = [];
  const runtime = createIosRuntime({ maxPending: 64 }, {
    sessions: new Map([[sessionId, entry]]),
    describe: () => ({ ready: true }),
    ops: {
      async 'ios-control'() { events.push('connecting'); await handshake.promise; events.push('ready'); },
      'ios-app-list': (lease, params, ctx) => iosAppCommand(lease, 'ios-app-list', params, ctx.signal, {}),
      async 'ios-app-launch'() { events.push('launch'); },
    },
  });
  const send = (action, params = {}) => runtime.command({ id: randomUUID(), sessionId, action, params,
    deadlineAt: Date.now() + 2000 });
  const connect = send('ios-control', { action: 'connect' });
  const launch = send('ios-app-launch', { bundleId: 'org.example.demo' });
  const list = send('ios-app-list').then(result => events.push(result.bundleIds));
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(events, ['connecting', ['org.example.demo']]);
  } finally { handshake.resolve(); await Promise.all([connect, list, launch]); }
  assert.deepEqual(events.slice(-2), ['ready', 'launch']);
});

test('a toolbar command shares the HID writer and queued motion cannot cross a replacement pointer', async () => {
  const { hold, seen, send, finger, entry } = fixture();
  const down = finger('down'), home = send('ios-control', { action: 'home' }), next = finger('move');
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(seen, ['down']);
    entry.pointerReady = Promise.resolve({ send: async () => { throw Error('Unexpected replay'); } });
    hold.resolve();
    assert.equal((await down).available, true);
    assert.equal((await home).available, false);
    assert.equal((await next).available, false);
    assert.deepEqual(seen, ['down']);
    entry.driverClient = 'automation';
    assert.equal((await finger('down')).available, false);
  } finally { hold.resolve(); await Promise.allSettled([down, home, next]); }
});
