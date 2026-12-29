import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import type { Pool } from 'pg';
import { AgentCleanup } from '../src/agent-cleanup.js';

function setup() {
  const dispatched: string[] = [], revoked: string[] = [], tracked: Promise<void>[] = [];
  const blocked = new Set<string>();
  const pool = { query: async () => ({ rows: [] }) } as unknown as Pool;
  const cleanup = new AgentCleanup(pool, { hasAction: id => blocked.has(id) }, {
    command: async (_host, id, action) => { dispatched.push(action + id); return {}; },
    hasAgent: () => true,
    releaseSession: async id => { dispatched.push('release' + id); },
  }, (_host, id) => { revoked.push(id); }, task => tracked.push(task));
  return { cleanup, dispatched, revoked, tracked, blocked };
}

test('generated stop sequences revoke first, never duplicate work and share four workers per host', async () => {
  const { cleanup, revoked, tracked } = setup();
  const running = new Map<string, () => void>();
  const queued = new Map<string, string[]>();
  const starts: string[] = [];
  let seed = 0xa9182;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  const check = () => {
    for (const [host, ids] of queued) {
      assert.deepEqual([...running.keys()].filter(id => id.startsWith(host)), ids.slice(0, 4));
      for (const id of ids) assert.ok(cleanup.has(id));
    }
  };
  const finish = async () => {
    const id = [...running.keys()][random() % running.size]!;
    const ids = queued.get(id[0]!)!;
    ids.splice(ids.indexOf(id), 1);
    running.get(id)!();
    running.delete(id);
    await tick();
    assert.equal(cleanup.has(id), false);
    check();
  };
  for (let i = 0; i < 80; i++) {
    const host = ['x', 'y', 'z'][random() % 3]!;
    const id = host + i;
    const ids = queued.get(host) ?? [];
    ids.push(id);
    queued.set(host, ids);
    const task = cleanup.schedule(host, id, async () => {
      starts.push(id);
      await new Promise<void>(resolve => running.set(id, resolve));
      if (i % 5 === 0) throw new Error('injected stop failure');
    });
    assert.ok(task);
    assert.equal(revoked.at(-1), id);
    assert.equal(cleanup.schedule(host, id, async () => {}), undefined);
    assert.equal(revoked.length, i + 1);
    check();
    if (random() % 3 === 0) await finish();
  }
  while (running.size) await finish();
  await Promise.all(tracked);
  assert.equal(starts.length, 80);
  assert.equal(new Set(starts).size, 80);
});

test('shutdown never dispatches queued cleanup or releases an unconfirmed lease', async () => {
  const { cleanup, tracked, dispatched, revoked, blocked } = setup();
  blocked.add('busy');
  cleanup.stopSession('a', 'busy', true);
  assert.deepEqual(revoked, []);
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  for (let i = 0; i < 4; i++) cleanup.schedule('a', String(i), () => gate);
  cleanup.stopSession('a', 'queued');
  assert.equal(cleanup.has('queued'), true);
  cleanup.dispose();
  cleanup.stopSession('a', 'after', true);
  finish();
  await Promise.all(tracked);
  assert.equal(cleanup.has('queued'), false);
  assert.deepEqual(revoked, ['0', '1', '2', '3', 'queued']);
  assert.deepEqual(dispatched, []);
});
