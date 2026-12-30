import test from 'node:test';
import assert from 'node:assert/strict';
import type { PoolClient } from 'pg';
import { removeCacheBatch } from '../src/image-cache-cleanup.js';

const day = 24 * 60 * 60_000;

test('generated cache batches share one day, checkpoint in order and stop before the next expired command', async t => {
  let now = 0, seed = 0xcac4e;
  t.mock.method(performance, 'now', () => now);
  const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  for (const count of [2, 22, 100]) for (const pastDeadline of [-1, 0, 1]) {
    const ids = Array.from({ length: count }, (_, n) => 'sha256:' + n.toString(16).padStart(64, '0'));
    const items = ids.map(id => ({ id, tags: [], digests: [], sizeBytes: 128 * 1024 ** 3, package: null,
      firstSeenAt: '2026-01-01T00:00:00Z', lastUsedAt: null, containers: [], blockers: [] }));
    const start = now;
    const offsets = [0, ...Array.from({ length: count - 2 }, () => next() % (day - 1)).sort((a, b) => a - b), day + pastDeadline];
    const sent: string[] = [];
    let checks = 0, written = 0;
    const client = {
      async query(_sql: string, [jobId, snapshot]: string[]) {
        assert.equal(jobId, 'job');
        assert.deepEqual(JSON.parse(snapshot!), { removed: ids.slice(0, ++written), failed: [] });
        return { rowCount: 1 };
      },
    } as unknown as PoolClient;
    const work = removeCacheBatch(client, {
      async command(host, target, action, params, timeoutMs) {
        assert.equal(host, 'agent');
        assert.equal(target, host);
        assert.equal(action, 'image-cache-remove');
        assert.equal(checks, sent.length + 1);
        assert.equal(written, sent.length);
        const id = ids[sent.length]!;
        assert.deepEqual(params.ids, [id]);
        assert.equal(params.timeoutMs, day - (now - start));
        assert.equal(timeoutMs, day - (now - start) + 120_000);
        sent.push(id);
        now = start + (offsets[sent.length] ?? day);
        return { removed: [id], failed: [] };
      },
    }, 'job', 'agent', items, async () => { checks++; return []; });
    if (pastDeadline < 0) assert.deepEqual(await work, { removed: ids, failed: [] });
    else await assert.rejects(work, /image_cache_timeout/);
    assert.deepEqual(sent, pastDeadline < 0 ? ids : ids.slice(0, -1));
    assert.equal(written, count - 1);
  }
});
