import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { artifactFixture } from './support/artifact-fixture.js';

test('delayed recording admission revalidates login, permissions, owner and active identity before subscribing', async t => {
  for (const change of ['login', 'sessions.view', 'sessions.files', 'sessions.control', 'owner', 'device', 'container', 'state', 'capability', 'deadline']) {
    await t.test(change, async () => {
      const f = await artifactFixture();
      const create = f.service.store.files.create.bind(f.service.store.files);
      let entered!: () => void, release!: () => void;
      const waiting = new Promise<void>(resolve => { entered = resolve; });
      const gate = new Promise<void>(resolve => { release = resolve; });
      let subscriptions = 0;
      const register = f.hub.registerMediaConsumer.bind(f.hub);
      f.hub.registerMediaConsumer = (...args) => { subscriptions++; return register(...args); };
      f.service.store.files.create = async (id, suffix) => {
        if (suffix === '.h264') { entered(); await gate; }
        return create(id, suffix);
      };
      const pending = f.request('POST', `/api/sessions/${f.id}/artifacts/video/start`);
      try {
        await Promise.race([waiting, pending.then(response => { throw new Error('Response arrived before admission pause: ' + response.status); })]);
        assert.equal(subscriptions, 0);
        if (change === 'login') await f.pool.query('DELETE FROM browser_sessions WHERE user_id=$1', [f.ownerId]);
        else if (change.startsWith('sessions.')) await f.pool.query("UPDATE access_roles SET permissions=array_remove(permissions,$1) WHERE builtin='user'", [change]);
        else if (change === 'owner') await f.pool.query("UPDATE sessions SET owner_user_id=(SELECT id FROM users WHERE role='admin' LIMIT 1) WHERE id=$1", [f.id]);
        else if (change === 'device') await f.pool.query('UPDATE sessions SET device_id=$2 WHERE id=$1', [f.id, randomUUID()]);
        else if (change === 'container') await f.pool.query("UPDATE sessions SET container_id='replacement' WHERE id=$1", [f.id]);
        else if (change === 'state') await f.pool.query("UPDATE sessions SET state='stopping' WHERE id=$1", [f.id]);
        else if (change === 'capability') await f.pool.query("UPDATE sessions SET capabilities=ARRAY['webdriver'] WHERE id=$1", [f.id]);
        else await f.pool.query("UPDATE sessions SET lease_ttl_seconds=300,lease_expires_at=now()-interval '1 second' WHERE id=$1", [f.id]);
        release();
        const response = await pending;
        assert.equal(response.status, change === 'login' ? 401 : change.startsWith('sessions.') ? 403 : change === 'owner' ? 404 : 409, await response.text());
        assert.equal(subscriptions, 0, 'revoked request never adds recording media demand');
        const row = (await f.pool.query('SELECT state,failure_code,reserved_bytes FROM session_artifacts WHERE session_id=$1', [f.id])).rows[0];
        assert.equal(row.state, 'failed'); assert.equal(row.failure_code, 'video_start_cancelled');
        assert.equal(Number(row.reserved_bytes), 0); assert.deepEqual(await readdir(f.dir), []);
      } finally { release(); await pending.catch(() => {}); await f.close(); }
    });
  }
});

test('a revoked idempotent start does not stop an existing recorder', async () => {
  const f = await artifactFixture();
  const start = f.service.startVideo.bind(f.service);
  try {
    const id = await start(f.id, 'contract-node', f.ownerId);
    f.service.startVideo = async (...args) => {
      const existing = await start(...args);
      await f.pool.query("UPDATE access_roles SET permissions=array_remove(permissions,'sessions.control') WHERE builtin='user'");
      return existing;
    };
    const response = await f.request('POST', `/api/sessions/${f.id}/artifacts/video/start`);
    assert.equal(response.status, 403); await response.arrayBuffer();
    assert.equal((await f.pool.query('SELECT state FROM session_artifacts WHERE id=$1', [id])).rows[0].state, 'pending');
    assert.equal(await f.service.stopVideo(f.id, randomUUID(), true), null);
    assert.equal((await f.pool.query('SELECT state FROM session_artifacts WHERE id=$1', [id])).rows[0].state, 'pending');
  } finally { await f.close(); }
});

test('a disconnected start request is cancelled before recording media demand is activated', async () => {
  const f = await artifactFixture();
  const create = f.service.store.files.create.bind(f.service.store.files);
  let entered!: () => void, release!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  let subscriptions = 0;
  const register = f.hub.registerMediaConsumer.bind(f.hub);
  f.hub.registerMediaConsumer = (...args) => { subscriptions++; return register(...args); };
  f.service.store.files.create = async (id, suffix) => {
    if (suffix === '.h264') { entered(); await gate; }
    return create(id, suffix);
  };
  const controller = new AbortController();
  const pending = fetch(f.url + `/api/sessions/${f.id}/artifacts/video/start`, {
    method: 'POST', headers: { cookie: f.member, origin: f.url }, signal: controller.signal,
  }).catch(error => error);
  try {
    await waiting; controller.abort(); await pending;
    await new Promise(resolve => setTimeout(resolve, 50)); release();
    let state: string | undefined;
    for (let attempt = 0; attempt < 100; attempt++) {
      state = (await f.pool.query('SELECT state FROM session_artifacts WHERE session_id=$1', [f.id])).rows[0]?.state;
      if (state === 'failed') break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(state, 'failed'); assert.equal(subscriptions, 0);
  } finally { release(); await f.close(); }
});

test('rollback uses the created artifact identity and leaves a replacement recorder running', async () => {
  const f = await artifactFixture();
  const start = f.service.startVideo.bind(f.service);
  let replacement!: string;
  try {
    f.service.startVideo = async (...args) => {
      const original = await start(...args);
      await f.service.stopVideo(f.id, original, true);
      replacement = await start(f.id, 'contract-node', f.ownerId);
      await f.pool.query("UPDATE access_roles SET permissions=array_remove(permissions,'sessions.control') WHERE builtin='user'");
      return original;
    };
    const response = await f.request('POST', `/api/sessions/${f.id}/artifacts/video/start`);
    assert.equal(response.status, 403); await response.arrayBuffer();
    assert.equal((await f.pool.query('SELECT state FROM session_artifacts WHERE id=$1', [replacement])).rows[0].state, 'pending');
  } finally { await f.close(); }
});

test('video stop revalidates permissions and active identity after finalization', async t => {
  for (const change of ['permission', 'identity']) await t.test(change, async () => {
    const f = await artifactFixture();
    const stop = f.service.stopVideo.bind(f.service);
    try {
      await f.service.startVideo(f.id, 'contract-node', f.ownerId);
      f.service.stopVideo = async (...args) => {
        const id = await stop(...args);
        if (change === 'permission') await f.pool.query("UPDATE access_roles SET permissions=array_remove(permissions,'sessions.control') WHERE builtin='user'");
        else await f.pool.query('UPDATE sessions SET device_id=$2 WHERE id=$1', [f.id, randomUUID()]);
        return id;
      };
      const response = await f.request('POST', `/api/sessions/${f.id}/artifacts/video/stop`);
      assert.equal(response.status, change === 'permission' ? 403 : 409); await response.arrayBuffer();
    } finally { f.service.stopVideo = stop; await f.close(); }
  });
});
