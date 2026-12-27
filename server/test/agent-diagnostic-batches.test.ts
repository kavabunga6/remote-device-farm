import assert from 'node:assert/strict';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type { Pool } from 'pg';
import type WebSocket from 'ws';
import { AgentDiagnostics } from '../src/agent-diagnostics.js';
import type { AgentLink } from '../src/agent-link.js';
import { AgentRequests } from '../src/agent-requests.js';
import { ApplicationLog } from '../src/application-log.js';
import { connectServiceLog } from '../src/service-log.js';

const sessionId = '55555555-5555-4555-8555-555555555555';
const ws = {} as WebSocket;
const link = { ws, hostId: 'node' } as AgentLink;
const line = (n: number) => ({
  service: 'emulator', severity: 'info', code: n % 2 ? 'container.stderr' : 'container.stdout',
  message: "line '" + n + "' password=confidential", occurredAt: '1997-01-01',
});

function fixture(query: (text: string, values: string[]) => Promise<unknown>) {
  const pool = { query } as unknown as Pool;
  const tail = new ApplicationLog(5000);
  connectServiceLog(pool, tail);
  const requests = new AgentRequests();
  const logs = new AgentDiagnostics(pool, requests, new Map(), new Map(), () => {});
  function open(action = 'stop') {
    const controller = new AbortController();
    let requestId = '';
    const result = requests.request({ ws, hostId: link.hostId, sessionId, action }, 15_000,
      id => { requestId = id; }, controller.signal);
    const send = (event: unknown, socket = ws, host = link, session = sessionId) =>
      logs.onSessionLogMessage(socket, host, { requestId, sessionId: session, event });
    const finish = () => requests.complete(requestId, entry => entry.resolve({ ok: true }));
    return { send, finish, result, controller, requestId };
  }
  return { open, tail, logs };
}

test('159 Docker lines use one parameterized INSERT with ordered IDs, database time and redaction', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`CREATE TABLE service_logs (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    occurred_at timestamptz NOT NULL DEFAULT now(), service text, severity text, code text,
    host_id text, session_id uuid, message text CHECK (length(message) <= 4096))`);
  const queries: string[] = [];
  const { open, tail } = fixture(async (sql, values) => {
    queries.push(sql);
    return db.query(sql, values);
  });
  const call = open();
  for (let i = 0; i < 159; i++) await call.send(line(i));
  await call.finish();
  assert.deepEqual(await call.result, { ok: true });
  assert.equal(queries.length, 1);
  assert.doesNotMatch(queries[0]!, /line '|confidential|occurred_at/i);
  const rows = (await db.query('SELECT code, message, session_id FROM service_logs ORDER BY id')).rows;
  assert.deepEqual(rows, Array.from({ length: 159 }, (_, n) => ({
    code: line(n).code, message: "line '" + n + "' password=[REDACTED]", session_id: sessionId,
  })));
  assert.equal(tail.tail().records.length, 159);

  // A malformed line must not poison its neighbours or split a secret's name.
  const mixed = open();
  for (const message of ['before', '\uD800a\uDC00 🚀 pass\0word=confidential', 'after']) {
    await mixed.send({ ...line(0), message });
  }
  await mixed.finish();
  assert.deepEqual(await mixed.result, { ok: true });
  assert.equal(queries.length, 2);
  const recent = await db.query('SELECT message FROM service_logs ORDER BY id OFFSET 159');
  assert.deepEqual(recent.rows, ['before', '\uFFFDa\uFFFD 🚀 password=[REDACTED]', 'after'].map(message => ({ message })));
  assert.doesNotMatch(JSON.stringify(tail.tail()), /confidential/);
});

test('generated bursts preserve RPC binding, order, row bounds, and a single truncation notice', async () => {
  let seed = 0x5c31;
  const next = () => (seed = Math.imul(seed, 1664525) + 1013904223 >>> 0);
  for (const count of [0, 1, 255, 256, 257, 3999, 4000, 4001, 4012, ...Array.from({ length: 8 }, () => next() % 600)]) {
    const rows: string[][] = [];
    const sizes: number[] = [];
    const { open } = fixture(async (_sql, values) => {
      sizes.push(values.length / 6);
      for (let i = 0; i < values.length; i += 6) rows.push(values.slice(i, i + 6));
    });
    const call = open(['start', 'stop', 'kill'][next() % 3]);
    const invalid = [
      () => call.send(line(-1), {} as WebSocket),
      () => call.send(line(-1), ws, { ...link, hostId: 'other' }),
      () => call.send(line(-1), ws, link, '55555555-5555-4555-8555-555555555556'),
      () => call.send({ ...line(-1), service: ['agent'] }),
      () => call.send({ ...line(-1), severity: ['info'] }),
      () => call.send({ ...line(-1), message: 'x'.repeat(4097) }),
    ];
    for (let i = 0; i < count; i++) {
      if (next() % 4 === 0) await invalid[next() % invalid.length]!();
      await call.send(line(i));
    }
    await call.send({ ...line(count), code: 'session.cleanup_complete', message: 'x'.repeat(4096) });
    const finishing = call.finish();
    await call.send(line(-1));
    await Promise.all([finishing, call.result]);
    const accepted = Math.min(4000, count);
    assert.deepEqual(rows.slice(0, accepted).map(row => row[5]),
      Array.from({ length: accepted }, (_, i) => "line '" + i + "' password=[REDACTED]"));
    assert.deepEqual(rows.slice(accepted).map(row => row[2]), [
      ...(count > 4000 ? ['container.output_limited'] : []), 'session.cleanup_complete',
    ]);
    assert.ok(sizes.every(size => size <= 256));
    assert.equal(sizes.length, Math.ceil(rows.length / 256));
  }
});

test('the total log wait is bounded after acknowledgement even if the first batch stalls', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let release!: () => void, entered!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const writing = new Promise<void>(resolve => { entered = resolve; });
  let inserts = 0;
  const { open, tail } = fixture(async () => { inserts++; entered(); await barrier; });
  const call = open('stop');
  for (let i = 0; i < 600; i++) await call.send(line(i));
  const finished = call.finish();
  await writing;
  t.mock.timers.tick(3000);
  await finished;
  assert.deepEqual(await call.result, { ok: true });
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(inserts, 1);
  assert.equal(tail.tail().records.length, 600);
  assert.doesNotMatch(JSON.stringify(tail.tail()), /confidential/);
});

test('late arrivals, SQL failure, abort and competing results never skip the flush barrier or replay a write', async t => {
  const error = t.mock.method(console, 'error', () => {});
  for (const outcome of ['success', 'failure', 'abort']) {
    let entered!: () => void, release!: () => void;
    const writing = new Promise<void>(resolve => { entered = resolve; });
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const seen: string[] = [];
    const { open, logs, tail } = fixture(async (sql, values) => {
      if (!sql.startsWith('INSERT')) return;
      seen.push(...values.filter((_, n) => n % 6 === 2));
      if (seen.length === 1) {
        entered();
        await barrier;
        if (outcome === 'failure') throw Error('diagnostic storage unavailable');
      }
    });
    const call = open('start');
    await call.send(line(1));
    await writing;
    await logs.onStartupProgressMessage(ws, link, { requestId: call.requestId, sessionId, progress: { stage: 'booting' } });
    await call.send(line(2));
    const finishing = call.finish();
    let settled = false;
    const observed = call.result.then(() => { settled = true; }, reason => { throw reason; });
    await call.finish();
    assert.equal(settled, false);
    assert.deepEqual(seen, ['container.stderr']);
    if (outcome === 'abort') {
      call.controller.abort(Error('cancelled'));
      await assert.rejects(observed, /cancelled/);
    }
    release();
    await finishing;
    if (outcome !== 'abort') await observed;
    assert.equal(settled, outcome !== 'abort');
    assert.deepEqual(seen, outcome === 'abort' ? ['container.stderr'] : ['container.stderr', 'session.booting', 'container.stdout']);
    assert.equal(tail.tail().records.length, seen.length);
  }
  assert.equal(error.mock.callCount(), 1);
});
