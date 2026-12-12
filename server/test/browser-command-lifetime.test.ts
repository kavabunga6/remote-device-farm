import assert from 'node:assert/strict';
import { EventEmitter, getEventListeners } from 'node:events';
import test, { type TestContext } from 'node:test';
import type { Request, Response } from 'express';
import { runBrowserCommand } from '../src/browser-command-lifetime.js';
import { revokeAccessConnections } from '../src/access-connections.js';
import type { Session } from '../src/http-common.js';
import type { ServerContext } from '../src/server-context.js';

const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
function fixture(t: TestContext, method = 'POST', iosConnect = false) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1_700_000_000_000 });
  const permissions = ['sessions.control', 'sessions.files', 'sessions.console'];
  const user = { id: 'command-owner', role: 'user', permissions: [...permissions] };
  const auth = { user, via: 'token' };
  const session = { id: 'session', ownerId: user.id, hostId: 'host', profileId: 'device-browser',
    deviceKind: iosConnect ? 'ios-simulator' : 'browser', deviceId: 'chrome-1', containerId: 'original', state: 'running', capabilities: ['webdriver', 'video'],
    leaseExpiresAt: new Date(Date.now() + 60_000).toISOString() } as Session;
  let active = { ...session }, authenticated = true, dbWrites = 0;
  const stops: unknown[][] = [];
  const req = { method, path: '/api/sessions/session/webdriver/session/driver/url' } as Request;
  const response = Object.assign(new EventEmitter(), { writableFinished: false, destroyed: false });
  const parent = new AbortController();
  let workerSignal: AbortSignal | undefined, finish!: (value: string) => void;
  const context = { current: () => auth,
    auth: { authenticate: async () => authenticated ? auth : null },
    ownedSession: async () => ({ ...active }),
    pool: { query: async (_sql: string, values: unknown[]) => {
      dbWrites++;
      assert.deepEqual(values, [session.id, session.ownerId, session.hostId, session.deviceKind,
        session.deviceId, session.containerId, session.profileId]);
      const same = ['id', 'ownerId', 'hostId', 'deviceKind', 'deviceId', 'containerId', 'profileId']
        .every(key => active[key as keyof Session] === session[key as keyof Session]);
      if (same) active.state = 'stopping';
      return { rowCount: same ? 1 : 0 };
    } }, hub: { stopSession: (...args: unknown[]) => {
      assert.equal(active.state, 'stopping', 'persist stopping before issuing kill'); stops.push(args);
    } } } as unknown as ServerContext;
  return { permissions, user, session, response, parent, stops, get active() { return active; },
    get dbWrites() { return dbWrites; }, get signal() { return workerSignal; },
    revoke: () => { authenticated = false; }, replace: () => { active = { ...active, containerId: 'replacement' }; },
    finish: () => finish('private-worker-result'),
    run: () => runBrowserCommand(context, req, response as unknown as Response, session, permissions, Date.now() + 30_000,
      signal => { workerSignal = signal; return new Promise<string>(resolve => { finish = resolve; }); },
      { parent: parent.signal, finishIosConnect: iosConnect }),
  };
}

test('a viewer gone before native attachment never dispatches or destroys the lease', async t => {
  const f = fixture(t, 'POST', true);
  f.response.destroyed = true;
  await assert.rejects(f.run(), { status: 409 });
  assert.equal(f.signal, undefined);
  assert.equal(f.dbWrites, 0);
  assert.equal(f.response.listenerCount('close'), 0);
  assert.equal(getEventListeners(f.parent.signal, 'abort').length, 0);
});

test('closing the iOS viewer during native attachment preserves the lease and continues checking access', async t => {
  const f = fixture(t, 'POST', true);
  const pending = f.run();
  await flush();
  f.response.emit('close');
  assert.equal(f.signal!.aborted, false);
  assert.equal(f.dbWrites, 0);
  const rejected = assert.rejects(pending, { status: 403 });
  revokeAccessConnections([f.user.id]);
  await rejected;
  assert.equal(f.signal!.aborted, true);
  assert.equal(f.stops.length, 1);
  f.finish();
});

test('access invalidation aborts a pending RPC and durably quarantines the exact worker', async t => {
  const f = fixture(t), pending = f.run(); await flush();
  const rejected = assert.rejects(pending, { status: 403, code: 'permission_denied' });
  revokeAccessConnections([f.user.id]); await rejected;
  assert.equal(f.signal!.aborted, true);
  assert.deepEqual(f.stops, [['host', 'session', true]]);
  assert.equal(f.active.state, 'stopping', 'only verified AgentHub cleanup can release the reservation');
  f.finish(); await flush();
  assert.equal(f.dbWrites, 1, 'a late transport result cannot repeat cleanup or return data');
  assert.equal(getEventListeners(f.parent.signal, 'abort').length, 0);
  assert.equal(f.response.listenerCount('close'), 0);
});

for (const mode of ['token', 'permission', 'lease', 'resource', 'capability'] as const) test(`periodic authorization cancels pending work after ${mode} changes`, async t => {
  const f = fixture(t), pending = f.run(); await flush();
  const rejected = assert.rejects(pending, { status: mode === 'token' ? 401 : mode === 'permission' ? 403 : 409 });
  if (mode === 'token') f.revoke();
  if (mode === 'permission') f.user.permissions = [];
  if (mode === 'lease') f.active.leaseExpiresAt = new Date(Date.now() - 1).toISOString();
  if (mode === 'resource') f.replace();
  if (mode === 'capability') f.active.capabilities = [];
  t.mock.timers.tick(1000); await flush(); await rejected;
  assert.equal(f.signal!.aborted, true);
  assert.equal(f.stops.length, mode === 'resource' ? 0 : 1, 'never kill a replacement resource');
  f.finish(); await flush();
  const writes = f.dbWrites;
  t.mock.timers.tick(120_000); await flush();
  assert.equal(f.dbWrites, writes, 'polling does not survive completion');
});

test('absolute deadline cancels even while an RPC ignores its AbortSignal', async t => {
  const f = fixture(t), pending = f.run(); await flush();
  const rejected = assert.rejects(pending, { status: 409 });
  t.mock.timers.tick(30_000); await flush(); await rejected;
  assert.equal(f.signal!.aborted, true); assert.equal(f.stops.length, 1);
  f.finish(); await flush();
});

test('disconnected writes are quarantined; read-only polls and finished responses do not destroy sessions', async t => {
  for (const mode of ['write', 'read', 'finished'] as const) await t.test(mode, async t => {
    const f = fixture(t, mode === 'read' ? 'GET' : 'POST'), pending = f.run(); await flush();
    if (mode === 'finished') f.response.writableFinished = true;
    if (mode === 'write') {
      const rejected = assert.rejects(pending, { status: 409 });
      f.response.emit('close'); await rejected;
      assert.equal(f.stops.length, 1); f.finish();
    } else {
      f.response.emit('close'); assert.equal(f.signal!.aborted, false);
      f.finish(); assert.equal(await pending, 'private-worker-result'); assert.equal(f.stops.length, 0);
    }
    assert.equal(getEventListeners(f.parent.signal, 'abort').length, 0);
  });
});

test('completed work unregisters from access invalidation and cleans up listeners', async t => {
  const f = fixture(t), pending = f.run(); await flush();
  f.finish(); assert.equal(await pending, 'private-worker-result');
  revokeAccessConnections([f.user.id]); t.mock.timers.tick(120_000); await flush();
  assert.equal(f.dbWrites, 0); assert.equal(f.stops.length, 0);
  assert.equal(f.response.listenerCount('close'), 0);
});
