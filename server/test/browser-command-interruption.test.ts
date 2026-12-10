import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test, { type TestContext } from 'node:test';
import type { Request, Response } from 'express';
import type { Pool } from 'pg';
import type WebSocket from 'ws';
import { AgentHub } from '../src/agent.js';
import { runBrowserCommand } from '../src/browser-command-lifetime.js';
import { revokeAccessConnections } from '../src/access-connections.js';
import type { Session } from '../src/http-common.js';
import type { ServerContext } from '../src/server-context.js';

const flush = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };
function fixture(t: TestContext, failure: 'failed' | 'hung') {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1_700_000_000_000 });
  const permissions = ['sessions.control', 'sessions.files', 'sessions.console'];
  const user = { id: 'interrupted-owner', role: 'user', permissions };
  const auth = { user, via: 'token' };
  const session = { id: 'original-lease', ownerId: user.id, hostId: 'original-host', profileId: 'device-browser',
    deviceKind: 'browser', deviceId: 'chrome-1', containerId: 'original-container', state: 'running',
    leaseExpiresAt: new Date(Date.now() + 60_000).toISOString() } as Session;
  let finishWrite!: () => void;
  const writes: string[] = [];
  const pool = { query: async (sql: string) => {
    writes.push(sql);
    assert.match(sql, /UPDATE sessions SET state='stopping'/);
    if (failure === 'failed') throw new Error('synthetic database outage');
    return new Promise(resolve => { finishWrite = () => resolve({ rowCount: 0 }); });
  } } as unknown as Pool;
  const hub = new AgentHub(pool), internal = hub as any;
  const original: any[] = [], replacement: any[] = [];
  const socket = (messages: any[]) => ({ readyState: 1, send(text: string) { messages.push(JSON.parse(text)); }, terminate() {} }) as unknown as WebSocket;
  const originalSocket = socket(original), replacementSocket = socket(replacement);
  internal.agents.set(session.hostId, { ws: originalSocket, hostId: session.hostId, lastHeartbeat: Date.now() });
  const context = { current: () => auth, auth: { authenticate: async () => auth },
    ownedSession: async () => ({ ...session }), pool, hub } as unknown as ServerContext;
  const req = { method: 'POST', path: '/api/sessions/original-lease/browser/input' } as Request;
  const res = Object.assign(new EventEmitter(), { writableFinished: false }) as unknown as Response;
  return { hub, internal, session, user, writes, original, replacement,
    finishWrite: () => finishWrite?.(),
    replaceLink() { internal.agents.set(session.hostId, { ws: replacementSocket, hostId: session.hostId, lastHeartbeat: Date.now() }); },
    acknowledge(id: string) { return internal.onResultMessage(originalSocket, { id, ok: true, data: { stopped: true } }); },
    run: () => runBrowserCommand(context, req, res, session, permissions, Date.now() + 30_000,
      signal => hub.command(session.hostId, session.id, 'browser-input', {}, 30_000, undefined, signal)),
    async close() { finishWrite?.(); internal.agents.clear(); await hub.dispose(); },
  };
}

for (const failure of ['failed', 'hung'] as const) test(`worker interruption does not wait for a ${failure} durable cancellation write`, async t => {
  const f = fixture(t, failure);
  try {
    const pending = f.run(); await flush();
    assert.equal(f.original.length, 1);
    const result = assert.rejects(pending, { status: 403 });
    revokeAccessConnections([f.user.id]); await flush();
    assert.equal(f.original.length, 2, 'kill is sent on the captured socket before SQL can succeed');
    assert.equal(f.original[1].action, 'kill'); assert.equal(f.original[1].sessionId, f.session.id);
    assert.equal(f.writes.length, 1);
    await f.acknowledge(f.original[1].id); await flush();
    if (failure === 'hung') { t.mock.timers.tick(3000); await flush(); }
    await result;
    assert.equal(f.session.state, 'running', 'an unavailable database still holds the original reservation');
    assert.ok(f.writes.every(sql => !/DELETE|session_id=NULL/.test(sql)), 'an interruption ack alone never releases the lease');
    revokeAccessConnections([f.user.id]);
    assert.equal(f.original.length, 2, 'interruption is single flight');
    f.finishWrite(); await flush();
    assert.equal(f.original.length, 2, 'a late failed identity match must not issue another kill');
  } finally { await f.close(); }
});

test('cancellation remains bound to the original pending RPC and never targets a replacement agent link', async t => {
  const f = fixture(t, 'failed');
  try {
    const pending = f.run(); await flush();
    const result = assert.rejects(pending, { status: 403 });
    f.replaceLink(); revokeAccessConnections([f.user.id]); await flush();
    assert.equal(f.original.length, 2); assert.equal(f.replacement.length, 0);
    await f.acknowledge(f.original[1].id); await result;
    assert.equal(f.replacement.length, 0);
    assert.equal(f.internal.pending.get(f.original[0].id), undefined, 'late original command results are fenced');
    await f.acknowledge(f.original[0].id);
    assert.equal(f.replacement.length, 0);
  } finally { await f.close(); }
});
