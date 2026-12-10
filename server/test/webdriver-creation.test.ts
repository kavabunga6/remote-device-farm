import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { Request, Response } from 'express';
import type { ServerContext } from '../src/server-context.js';
import type { Session } from '../src/http-common.js';
import { createLeasedWebDriver } from '../src/webdriver-creation.js';
import { proxyWebDriver } from '../src/webdriver-proxy.js';

const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1_700_000_000_000 });
  const origin = Date.now();
  let lease = origin + 30_000, renewals = 0, revoked = false, failure = false, stalled = false, changed = false;
  let finish!: (result: any) => void;
  let rpcSignal!: AbortSignal, rpcDeadline = 0, rpcTimeout = 0;
  const session = { id: 'farm', ownerId: 'owner', hostId: 'host', deviceId: 'chrome', deviceKind: 'browser',
    state: 'running', capabilities: ['webdriver'], leaseExpiresAt: new Date(origin + 1000).toISOString(),
    expiresAt: new Date(origin + 90_000).toISOString() } as Session;
  const auth = { user: { id: 'owner', role: 'admin' } };
  const req = { method: 'POST', path: '/session', originalUrl: '/session', body: {}, is: () => true } as unknown as Request;
  const res = {} as Response;
  const snapshot = () => ({ ...session, ownerId: changed ? 'other' : 'owner', leaseExpiresAt: new Date(lease).toISOString() });
  const context = { current: () => auth, auth: { authenticate: async () => revoked ? null : auth },
    activity: { touch() {} }, ownedSession: async () => snapshot(),
    pool: { query: async () => {
      renewals++;
      if (stalled) return new Promise(() => {});
      if (failure) return { rowCount: 0 };
      assert.ok(lease > Date.now(), 'an expired lease must not be revived');
      lease = Date.now() + 30_000;
      return { rowCount: 1 };
    } }, hub: { command: async (_host: unknown, _session: unknown, _action: unknown, params: { path: string },
      timeout: number, _unused: unknown, signal: AbortSignal | undefined, deadline: number) => {
      rpcDeadline = deadline; rpcTimeout = timeout;
      if (params.path !== '/session') return { status: 200, body: { value: 'title' } };
      rpcSignal = signal;
      return new Promise((resolve, reject) => {
        finish = resolve;
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    } } } as unknown as ServerContext;
  const parent = new AbortController();
  return { context, req, res, session, parent, snapshot,
    create: (deadline = origin + 120_000) => createLeasedWebDriver(context, req, res, session, { browserName: 'chrome' }, deadline, parent.signal),
    finish: () => finish({ status: 200, body: { value: { sessionId: 'driver', capabilities: {} } } }),
    get signal() { return rpcSignal; }, get deadline() { return rpcDeadline; }, get timeout() { return rpcTimeout; },
    get renewals() { return renewals; }, revoke() { revoked = true; }, fail() { failure = true; }, stall() { stalled = true; }, change() { changed = true; } };
}

test('creation uses a fresh lease, renews an explicit 30 second TTL beyond its initial deadline, and keeps normal command deadlines', async t => {
  const f = fixture(t);
  const pending = f.create(); await flush();
  assert.equal(f.timeout, 90_000);
  assert.equal(f.deadline, Date.now() + 90_000);
  for (let i = 0; i < 4; i++) { t.mock.timers.tick(10_000); await flush(); assert.equal(f.signal.aborted, false); }
  assert.equal(f.renewals, 4);
  f.finish(); assert.equal((await pending).status, 200);
  f.req.method = 'GET'; f.req.path = f.req.originalUrl = '/session/driver/title';
  await proxyWebDriver(f.context, f.req, f.res, f.snapshot(), '/session/driver/title');
  assert.equal(f.timeout, 30_000, 'normal commands remain bound to the admitted lease, not creation renewal policy');
});

for (const reason of ['revoked', 'renewal failed', 'renewal stalled', 'owner changed', 'cancelled', 'queue deadline', 'hard lifetime']) {
  test(`creation aborts deferred worker RPC when ${reason}`, async t => {
    const f = fixture(t);
    const pending = f.create(reason === 'queue deadline' ? Date.now() + 15_000 : undefined);
    const rejected = assert.rejects(pending);
    await flush();
    if (reason === 'revoked') f.revoke();
    if (reason === 'renewal failed') f.fail();
    if (reason === 'renewal stalled') f.stall();
    if (reason === 'owner changed') f.change();
    if (reason === 'cancelled') f.parent.abort();
    const ticks = reason === 'hard lifetime' ? 9 : reason === 'renewal stalled' ? 3 : reason === 'queue deadline' ? 2 : 1;
    for (let i = 0; i < ticks; i++) { t.mock.timers.tick(10_000); await flush(); }
    await rejected;
    assert.equal(f.signal.aborted, true);
    const before = f.renewals;
    t.mock.timers.tick(120_000); await flush();
    assert.equal(f.renewals, before, 'no renewal survives completion/cancellation');
  });
}
