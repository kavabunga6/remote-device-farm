import test from 'node:test';
import assert from 'node:assert/strict';
import { diskUsage, snapshotSizes, storageFields } from '../src/android-disk-usage.js';
import type { User } from '../src/auth.js';
import type { ServerContext } from '../src/server-context.js';

test('seeded allocations cannot exceed the volume, overcount Quick Boot or expose extra properties', () => {
  let seed = 59;
  function next() { seed = (1664525 * seed + 1013904223) >>> 0; return seed; }
  for (let i = 0; i < 180; i++) {
    const snapshots = Array.from({ length: next() % 6 }, (_, index) => ({ name: 'S-' + index, usedBytes: next() }));
    const quickBootBytes = next();
    const snapshotBytes = snapshots.reduce((total, item) => total + item.usedBytes, quickBootBytes);
    const good = { snapshots, quickBootBytes, snapshotBytes, usedBytes: snapshotBytes + next() };
    assert.deepEqual(diskUsage({ ...good, path: 'hidden' }), good);
    assert.equal(diskUsage({ ...good, usedBytes: snapshotBytes - 1 }), undefined);
    assert.equal(diskUsage({ ...good, snapshotBytes: snapshotBytes - 1 }), undefined);
    if (snapshots.length) assert.equal(diskUsage({ ...good, snapshots: [...snapshots, snapshots[0]] }), undefined);
    for (const bad of [null, -1, 0.1, '1', Infinity, 2 ** 53, NaN]) {
      assert.equal(diskUsage({ ...good, quickBootBytes: bad }), undefined);
      assert.deepEqual(snapshotSizes({ A: bad }, ['A']), {});
    }
  }
  assert.deepEqual(snapshotSizes({ A: 0 }, ['A']), { snapshotSizes: { A: 0 } });
  assert.deepEqual(snapshotSizes({ private: 1 }, ['A']), {});
  assert.deepEqual(snapshotSizes({ A: 1, B: 2 }, ['A']), {});
});

test('measurements never disclose another owner or outdated lease, names require control and create', () => {
  const size = { usedBytes: 120, snapshotBytes: 64, quickBootBytes: 0, measuredAt: new Date().toISOString() };
  const snapshots = [{ name: 'private', usedBytes: 64 }];
  const context = {} as ServerContext;
  const row = { booted: true, state: 'off', can_measure: false, id: 'phone', host_id: 'node', owner_user_id: 'user',
    request_id: 'run', disk_id: 'disk', pinned_image: 'pinned', disk_usage: { ...size, snapshots, diskId: 'disk', requestId: 'run' } };
  const user = { id: 'user', permissions: ['sessions.view', 'sessions.control', 'sessions.create'] } as User;
  assert.deepEqual(storageFields(context, user, row), { storage: { ...size, snapshots } });
  for (const permissions of [['sessions.view'], ['sessions.view', 'sessions.control'], ['sessions.view', 'sessions.create']]) {
    assert.deepEqual(storageFields(context, { ...user, permissions }, row), { storage: size });
  }
  assert.deepEqual(storageFields(context, { ...user, permissions: [] }, row), {});
  for (const change of [{ owner_user_id: 'other' }, { request_id: 'next' }, { disk_id: 'replacement' }, { booted: false },
    ...['running', 'starting', 'stopping', 'deleting', 'queued'].map(state => ({ state }))]) {
    assert.deepEqual(storageFields(context, user, { ...row, ...change }), {});
  }
});
