import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { checkGuard, guardImage, GUARD_LABEL, recoverGuardWorkers, workerSpec } from './guard-worker.mjs';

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

function workerDocker(events, { create, remove, inspect } = {}) {
  let row;
  return {
    async request(method, path, body) {
      if (method === 'DELETE') {
        assert.equal(path, '/containers/' + worker + '?force=true&v=false');
        events.push('remove');
        return remove?.(row);
      }
      if (method === 'POST' && path.startsWith('/containers/create?')) {
        events.push('create');
        row = { Id: worker, Name: '/rdf-guard-' + body.Labels[GUARD_LABEL], Image: image, State: { Running: false },
          Config: body, HostConfig: { ...body.HostConfig, Privileged: false, RestartPolicy: { Name: 'no' } } };
        create?.();
        return { Id: worker };
      }
      if (path === '/containers/' + worker + '/start') {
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
    async inspect(id) {
      assert.equal(id, worker);
      return inspect && events.includes('remove') ? inspect(structuredClone(row)) : row;
    },
  };
}

test('slow guard image checks and creates share the operation deadline and never start after expiry', async () => {
  for (const imageMs of [3999, 4000, 4001, 6500]) for (const createMs of [11999, 12000, 12001, 14440, 20500]) {
    const events = [], cancel = new AbortController();
    const docker = workerDocker(events);
    const inspect = docker.inspect, request = docker.request;
    docker.inspect = async (id, opts) => {
      if (id !== 'control') return inspect(id);
      assert.equal(opts.signal, cancel.signal);
      return { Image: image };
    };
    docker.request = async (method, path, body, options) => {
      if (path.startsWith('/images/')) {
        assert.equal(options.signal, cancel.signal);
        assert.ok(options.timeoutMs > imageMs);
        return { Id: image, Config: { Labels: { [GUARD_LABEL]: '1', 'remote-device-farm.proxy-gateway': '1' } } };
      }
      if (path.startsWith('/containers/create?')) {
        assert.equal(options.signal, cancel.signal);
        assert.ok(options.timeoutMs > createMs && options.timeoutMs < 27000);
        if (imageMs + createMs >= 27000) cancel.abort();
      }
      return request(method, path, body, options);
    };
    const checked = await guardImage(docker, 'control', cancel.signal);
    const result = checkGuard(docker, checked, guest, {}, 'verify', owner, cancel.signal);
    if (imageMs + createMs >= 27000) {
      await assert.rejects(result, { name: 'AbortError' });
      assert.deepEqual(events, ['create', 'remove']);
    } else {
      await result;
      assert.deepEqual(events, ['create', 'start', 'remove']);
    }
  }
});

test('a cancelled request never starts the worker or hands out a release after cleanup', async () => {
  for (const phase of ['before', 'creating', 'removing']) {
    const cancel = new AbortController();
    const events = [];
    const docker = workerDocker(events, {
      create() { if (phase === 'creating') cancel.abort(); },
      remove() { if (phase === 'removing') cancel.abort(); },
    });
    if (phase === 'before') cancel.abort();
    await assert.rejects(checkGuard(docker, image, guest, {}, 'install', owner, cancel.signal), { name: 'AbortError' });
    assert.deepEqual(events, phase === 'before' ? [] : phase === 'creating' ? ['create', 'remove'] : ['create', 'start', 'remove']);
  }
});

test('slow removal only releases a verified, stopped worker and never replays DELETE', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const drift = [
    row => { row.Id = guest; },
    row => { row.Config.Labels[GUARD_LABEL] = 'other'; },
    row => { row.HostConfig.NetworkMode = 'host'; },
    row => { row.HostConfig.AutoRemove = false; },
    row => { row.HostConfig.RestartPolicy.Name = 'always'; },
    row => { row.State.Status = 'exited'; },
    row => { row.State.Pid = 5; },
    row => { row.State.Running = true; },
    row => { row.State.Dead = true; },
    row => { row.State.Paused = true; },
    row => { row.State.Restarting = true; },
    row => { row.State.FinishedAt = '0001-01-01T00:00:00Z'; },
    row => { delete row.State.Running; },
    row => { delete row.State.Pid; },
    () => { throw httpError(503); },
  ];
  for (const mode of ['verify', 'install']) for (const first of [0, 1, 2]) {
    for (const change of [...drift, 'gone', 'stopped', 'abort']) {
      const events = [], cancel = new AbortController();
      const deletion = Promise.withResolvers();
      let probes = 0, outcome = 'pending';
      const docker = workerDocker(events, {
        remove: () => deletion.promise,
        inspect(row) {
          if (probes++ < first) return row;
          if (change === 'gone') throw httpError(404);
          row.State = { Status: 'removing', Running: false, Pid: 0, Dead: false,
            Paused: false, Restarting: false, FinishedAt: '2026-01-01T01:00:00Z' };
          if (change === 'abort') cancel.abort();
          if (typeof change === 'function') change(row);
          return row;
        },
      });
      const result = checkGuard(docker, image, guest, {}, mode, owner, cancel.signal)
        .then(() => { outcome = 'released'; }, error => { outcome = error.name; });
      await setImmediate();
      for (let step = 0; step < 3; step++) {
        assert.equal(outcome, 'pending');
        t.mock.timers.tick(2500);
        await setImmediate();
        const stopped = step >= first && typeof change === 'string';
        assert.equal(outcome, stopped ? (change === 'abort' ? 'AbortError' : 'released') : 'pending');
        if (stopped) break;
      }
      deletion.reject(httpError(504));
      await result;
      await setImmediate();
      if (typeof change === 'function') assert.equal(outcome, 'Error');
      assert.deepEqual(events, ['create', 'start', 'remove']);
    }
  }
});
