import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { checkGuard, GUARD_LABEL, recoverGuardWorkers, workerSpec } from './guard-worker.mjs';

const guest = 'a'.repeat(64), worker = 'b'.repeat(64);
const image = 'sha256:' + 'c'.repeat(64);
const owner = 'guard-tests';
const httpError = statusCode => Object.assign(new Error('Docker unavailable'), { statusCode });

function delayedDocker({ misses, change, retry, acknowledged = false }) {
  const ops = { creates: 0, inspections: 0, starts: 0, removals: [] };
  let row, id;
  const docker = {
    async request(method, path, body, options) {
      if (method === 'POST' && path.startsWith('/containers/create?name=')) {
        ops.creates++;
        assert.ok(options.timeoutMs > 5000 && options.timeoutMs < 27000);
        const name = '/rdf-guard-' + body.Labels[GUARD_LABEL];
        id = acknowledged ? worker : name.slice(1);
        assert.equal(path, '/containers/create?name=' + name.slice(1));
        row = { Id: worker, Name: name, Image: image, State: { Status: 'created', Running: false },
          Config: structuredClone(body), HostConfig: { ...body.HostConfig, Privileged: false } };
        if (acknowledged) return { Id: worker };
        throw httpError(504); // No confirmation, even though the daemon is still creating it.
      }
      if (method === 'DELETE') {
        ops.removals.push(path);
        if (retry && ops.removals.length === 1) throw httpError(retry);
        return;
      }
      ops.starts++;
      throw Error('A lost create must never be started');
    },
    async inspect(key) {
      assert.equal(key, id);
      ops.inspections++;
      if (acknowledged && ops.inspections === 1) throw httpError(503);
      const attempt = ops.inspections - Number(acknowledged);
      if (attempt <= misses) throw httpError(attempt % 2 ? 404 : 503);
      // A lookup by name pins the immutable ID for subsequent inspections.
      id = worker;
      const current = structuredClone(row);
      change?.(current, attempt - misses);
      return current;
    },
  };
  return { docker, ops };
}

test('lost and delayed Docker replies only reap this exact dormant job, without starting it or retrying create', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const mutations = [
    null, row => { row.Name += '-other'; },
    row => { row.Config.Labels[GUARD_LABEL] = 'different'; },
    row => { row.Config.Labels['remote-device-farm.agent'] = 'another'; },
    row => { row.HostConfig.NetworkMode = 'host'; },
    row => { row.HostConfig.NetworkMode = 'container:' + '9'.repeat(64); },
    row => { row.Image = 'sha256:' + '8'.repeat(64); },
    row => { row.State = { Status: 'running', Running: true }; },
    row => { row.Id = guest; },
    row => { row.HostConfig.Privileged = true; },
    row => { row.Mounts = [{ Type: 'bind' }]; },
  ];
  for (const acknowledged of [false, true]) {
    for (let misses = 0; misses <= 5; misses++) {
      for (const change of mutations) {
        const { docker, ops } = delayedDocker({ misses, change, acknowledged });
        await assert.rejects(checkGuard(docker, image, guest, {}, 'verify', owner), { statusCode: acknowledged ? 503 : 504 });
        for (let step = 0; step < 7; step++) {
          await setImmediate();
          assert.equal(ops.creates, 1);
          assert.equal(ops.starts, 0);
          const attempts = Math.min(step + 1, 5, misses + 1);
          assert.equal(ops.inspections, attempts + Number(acknowledged));
          const clean = !change && attempts > misses;
          assert.deepEqual(ops.removals, clean ? ['/containers/' + worker + '?force=false&v=false'] : []);
          t.mock.timers.tick(60_000);
        }
      }
    }
  }
});

test('a concurrent start or changed identity prevents a second removal after an uncertain delete', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const acknowledged of [false, true]) for (const retry of [404, 409, 504]) {
    for (const drift of ['none', 'running', 'namespace', 'id']) {
      const change = (row, n) => {
        if (n === 1) return;
        if (drift === 'running') row.State = { Status: 'running', Running: true };
        if (drift === 'namespace') row.HostConfig.NetworkMode = 'none';
        if (drift === 'id') row.Id = '5'.repeat(64);
      };
      const { docker, ops } = delayedDocker({ misses: 1, change, retry, acknowledged });
      await assert.rejects(checkGuard(docker, image, guest, {}, 'install', owner), { statusCode: acknowledged ? 503 : 504 });
      for (let i = 0; i < 6; i++) {
        await setImmediate();
        t.mock.timers.tick(60_000);
      }
      assert.equal(ops.inspections, Number(acknowledged) + 2 + Number(retry === 504));
      const repeat = retry === 504 && drift === 'none';
      assert.equal(ops.starts, 0);
      assert.equal(ops.creates, 1);
      assert.deepEqual(ops.removals, Array(repeat ? 2 : 1).fill('/containers/' + worker + '?force=false&v=false'));
    }
  }
});

test('maintenance only reaps old dormant jobs, including creates later than the retry window', async () => {
  const cutoff = 1780000000;
  const ticket = '65ada58d-4949-4b6a-8114-a946cc84e1d6';
  const config = workerSpec(image, guest, ticket, owner);
  const item = { Id: worker, State: 'created', ImageID: image, Labels: config.Labels };
  const row = { Id: worker, Config: config, HostConfig: { ...config.HostConfig, Privileged: false },
    Name: '/rdf-guard-' + ticket, Image: image, State: { Status: 'created', Running: false } };
  for (const created of [undefined, null, '', true, -1, 0, cutoff + 1, cutoff, cutoff - 1]) {
    const attempts = [];
    const docker = {
      async request(method, path) {
        if (method === 'GET') return [{ ...item, Created: created }];
        attempts.push([method, path]);
      },
      async inspect(id) { assert.equal(id, worker); return row; },
    };
    await recoverGuardWorkers(docker, owner, cutoff);
    assert.deepEqual(attempts, created === cutoff - 1 ? [['DELETE', '/containers/' + worker + '?force=false&v=false']] : []);
  }
});

test('a cancelled request never starts the worker or hands out a release after cleanup', async () => {
  for (const phase of ['before', 'creating', 'removing']) {
    const cancel = new AbortController();
    const events = [];
    let row;
    const docker = {
      async request(method, path, body) {
        if (method === 'DELETE') {
          events.push('remove');
          if (phase === 'removing') cancel.abort();
        } else if (method === 'POST' && path.startsWith('/containers/create?')) {
          events.push('create');
          row = { Id: worker, Name: '/rdf-guard-' + body.Labels[GUARD_LABEL], Image: image, State: { Running: false },
            Config: body, HostConfig: { ...body.HostConfig, Privileged: false } };
          if (phase === 'creating') cancel.abort();
          return { Id: worker };
        } else if (path === '/containers/' + worker + '/start') {
          events.push('start');
          row.State.Running = true;
        } else if (path.endsWith('/exec')) return { Id: 'e'.repeat(64) };
        else if (path.endsWith('/json')) return { Running: false, ExitCode: 0 };
        else assert.fail(path);
      },
      async requestRaw() {
        const header = Buffer.alloc(8);
        header[0] = 1;
        header.writeUInt32BE(8, 4);
        return Buffer.concat([header, Buffer.from('verified')]);
      },
      async inspect() { return row; },
    };
    if (phase === 'before') cancel.abort();
    await assert.rejects(checkGuard(docker, image, guest, {}, 'install', owner, cancel.signal), { name: 'AbortError' });
    assert.deepEqual(events, phase === 'before' ? [] : phase === 'creating' ? ['create', 'remove'] : ['create', 'start', 'remove']);
  }
});
