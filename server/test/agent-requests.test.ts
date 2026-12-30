import assert from 'node:assert/strict';
import test from 'node:test';
import type WebSocket from 'ws';
import { AgentRequests } from '../src/agent-requests.js';
const meta = (action = 'adb') => ({ ws: {} as WebSocket, hostId: 'host', sessionId: 'session', action });
test('only an in-flight image inventory RPC sends a cancellation on its own socket', async () => {
  for (const action of ['image-cache', 'image-cache-remove', 'image-cache-untag', 'start']) {
    for (const phase of ['before', 'during', 'after']) {
      const requests = new AgentRequests(), controller = new AbortController();
      const messages: unknown[] = [];
      const ws = { readyState: 1, send: (data: string) => messages.push(JSON.parse(data)) } as unknown as WebSocket;
      let sent = '';
      if (phase === 'before') controller.abort();
      const task = requests.request({ ...meta(action), ws }, 2000, id => { sent = id; }, controller.signal);
      if (phase === 'after') requests.take(sent)!.resolve({});
      controller.abort();
      if (phase === 'after') await task;
      else await assert.rejects(task, { name: 'AbortError' });
      assert.equal(Boolean(sent), phase !== 'before');
      assert.deepEqual(messages, action === 'image-cache' && phase === 'during' ? [{ type: 'cancel-image-cache', id: sent }] : []);
      assert.equal(requests.hasAction('session', action), false);
    }
  }
});
test('RPC timeout, send failure and response settle once and release their timers', async () => {
  const requests = new AgentRequests();
  let id = '';
  const pending = requests.request(meta(), 1000, value => { id = value; });
  requests.take(id)!.resolve({ ok: true });
  assert.deepEqual(await pending, { ok: true });
  assert.equal(requests.take(id), undefined);
  await assert.rejects(requests.request(meta(), 1000, () => { throw Error('send failed'); }), /send failed/);
  await assert.rejects(requests.request(meta(), 5, () => {}), /timed out/);
  assert.equal([...requests].length, 0);
});
test('disconnect preserves starts for recovery and disposal rejects all outstanding requests', async () => {
  const requests = new AgentRequests();
  const start = requests.request(meta('start'), 1000, () => {});
  const command = requests.request(meta(), 1000, () => {});
  const failed = assert.rejects(command, /disconnected/);
  requests.rejectWhere(entry => entry.action !== 'start', Error('disconnected'));
  await failed;
  assert.equal([...requests].length, 1);
  const stopped = assert.rejects(start, /shutdown/);
  requests.rejectWhere(() => true, Error('shutdown'));
  await stopped;
  assert.equal([...requests].length, 0);
});

test('a result waiting on diagnostics still has a deadline and cannot settle twice', async () => {
  const requests = new AgentRequests();
  let id = '';
  let written!: () => void;
  const rpc = requests.request(meta('stop'), 15, value => { id = value; });
  requests.get(id)!.diagnosticWrites = new Promise<void>(resolve => { written = resolve; });
  const completing = requests.complete(id, entry => entry.resolve({ stopped: true }));
  await requests.complete(id, () => assert.fail('duplicate result won the race'));
  await assert.rejects(rpc, /timed out/);
  assert.equal(requests.get(id), undefined);
  written();
  await completing;
});

test('generated RPC sequences preserve the session index across overlapping actions and all removal paths', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests = new AgentRequests();
  const active = new Map<string, { sessionId: string; action: string; controller: AbortController }>();
  const settled: Promise<unknown>[] = [];
  let seed = 0x681b2;
  const rand = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  const sessions = ['a', 'b', 'c', 'd', '__proto__'];
  const actions = ['start', 'stop', 'kill', 'adb'];
  for (let i = 0; i < 500; i++) {
    const sessionId = sessions[rand() % sessions.length]!;
    const action = actions[(rand() >>> 16) % actions.length]!;
    const op = i === 499 ? 9 : rand() % 10;
    if (op < 6) {
      const controller = new AbortController();
      if (op === 4) controller.abort();
      const p = requests.request({ ...meta(action), sessionId }, 5000, id => {
        if (op === 5) throw Error('send');
        assert.equal(op === 4, false);
        active.set(id, { sessionId, action, controller });
      }, controller.signal);
      settled.push(p.catch(() => {}));
    } else if (op === 6 || op === 7) {
      const id = [...active.keys()][rand() % active.size];
      if (id) {
        if (op === 6) active.get(id)!.controller.abort();
        else await requests.complete(id, entry => entry.resolve({}));
        active.delete(id);
        assert.equal(requests.take(id), undefined);
      }
    } else if (op === 8) {
      requests.rejectWhere(entry => entry.sessionId === sessionId, Error('disconnect'));
      for (const [id, entry] of active) if (entry.sessionId === sessionId) active.delete(id);
    } else {
      t.mock.timers.tick(5001);
      active.clear();
    }
    const model = [...active.values()];
    assert.equal([...requests].length, model.length);
    for (const session of sessions) for (const wanted of [...actions.map(a => [a]), ['stop', 'kill']]) {
      assert.equal(requests.hasAction(session, ...wanted),
        model.some(entry => entry.sessionId === session && wanted.includes(entry.action)), 'step ' + i);
    }
  }
  await Promise.all(settled);
});
