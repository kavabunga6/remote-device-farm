import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

const result = await build({ entryPoints: [fileURLToPath(new URL('./src/build-jobs.ts', import.meta.url))],
  bundle: true, write: false, format: 'esm', platform: 'node' });
const { activeBuild, canCancelBuild, catalogBuild, buildQueue, applyBuildUpdate, newlyRecordedBuild, validBuildSnapshot } =
  await import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].contents).toString('base64'));

const job = (id, state) => Object.freeze({ id: String(id), package: 'image-' + (id % 3), state });
const terminal = ['done', 'cancelled', 'failed'];
const snapshot = (jobs, recorded = [], id = 'node-1') => ({ builder: { id, name: id }, jobs, recorded });

test('only valid, unambiguous snapshots can replace the last known list', () => {
  const running = job(1, 'building');
  for (const invalid of [null, {}, false, [null], [running, job(1, 'queued')], [{ ...running, package: null }],
    [{ ...running, id: '' }], [job(2, 'unknown')], [{ ...running, log: 'broken' }], [{ ...running, log: [{}] }]]) {
    assert.equal(validBuildSnapshot(snapshot(invalid)), false);
  }
  assert.equal(validBuildSnapshot({ builder: null, jobs: [], recorded: [] }), true);
  assert.equal(validBuildSnapshot({ builder: null, jobs: [running], recorded: [] }), false);
  assert.equal(validBuildSnapshot(snapshot([running]), 'node-2'), false);
  assert.equal(validBuildSnapshot(snapshot([running]), 'node-1'), true);
  assert.equal(validBuildSnapshot(snapshot([running], [3])), false);
  for (const length of [0, 1, 2, 31, 32, 33, 50, 100]) {
    const jobs = Array.from({ length }, (_, i) => job(i, 'queued')).reverse();
    assert.equal(validBuildSnapshot(snapshot(jobs)), true);
    assert.deepEqual([...buildQueue(jobs).positions.values()], Array.from({ length }, (_, i) => i + 1));
  }
});

test('generated starts, cancellations, completions and late replies preserve FIFO and job identity', () => {
  const next = {
    queued: ['building', 'cancelled', 'failed'], building: ['validating', 'failed', 'cancelling'],
    validating: ['pushing', 'cancelling', 'failed'], pushing: ['done', 'cancelling', 'failed'],
    cancelling: ['cancelled', 'failed', 'done'],
  };
  for (let seed = 0; seed < 32; seed++) {
    let state = seed;
    const pick = values => values[((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) >>> 8) % values.length];
    const model = new Map();
    let jobs = [];
    for (let i = 0; i < 128; i++) {
      if (!jobs.length || pick([true, false, false, false])) {
        const created = job(i, 'queued');
        model.set(created.id, created);
        jobs = [created, ...jobs];
      } else {
        const current = pick(jobs);
        const update = job(current.id, pick(next[current.state] ?? ['cancelling', 'queued']));
        const before = Object.freeze(jobs);
        jobs = applyBuildUpdate(before, update);
        if (!terminal.includes(current.state)) model.set(current.id, update);
        const previous = snapshot(before);
        const pushed = snapshot(jobs);
        assert.equal(newlyRecordedBuild(previous, pushed), false);
        if (update.state === 'done') {
          const recorded = snapshot(jobs, [update.id]);
          assert.equal(newlyRecordedBuild(pushed, recorded), true);
          assert.equal(newlyRecordedBuild(recorded, recorded), false);
          assert.equal(newlyRecordedBuild(recorded, snapshot(jobs, [update.id], 'node-2')), true);
        }
      }
      const expected = [...model.values()].filter(item => !terminal.includes(item.state));
      const queued = expected.filter(item => item.state === 'queued');
      const queue = buildQueue(jobs);
      assert.deepEqual(jobs, [...model.values()].reverse());
      assert.deepEqual(queue.jobs, [...expected.filter(item => item.state !== 'queued'), ...queued]);
      assert.deepEqual([...queue.positions], queued.map((item, index) => [item.id, index + 1]));
      for (const item of jobs) {
        assert.equal(activeBuild(item), !terminal.includes(item.state));
        assert.equal(canCancelBuild(item), !terminal.includes(item.state) && item.state !== 'cancelling');
      }
    }
  }
});

test('catalog availability follows the registry across job, deletion and profile changes', () => {
  const digest = 'sha256:' + 'a'.repeat(64);
  for (const address of ['farm.example:5050', 'external.example:443/team', null]) {
    for (const profiles of [[], [{ enabled: false }], [{ enabled: false }, { enabled: true }]]) {
      for (const built of [false, true]) {
        const image = Object.freeze({ built, tag: 'android-36', digest, profiles });
        for (const phase of [undefined, 'queued', 'building', 'validating', 'pushing', 'cancelling', ...terminal]) {
          const attempt = phase && job(1, phase);
          const row = catalogBuild(image, attempt, address, false);
          const working = !!phase && !terminal.includes(phase);
          assert.equal(row.active, working);
          assert.equal(row.state === 'built', built && (!phase || phase === 'done'));
          assert.equal(row.state === 'missing', !built && (!phase || phase === 'done'));
          assert.equal(row.statusJob, phase === 'done' ? undefined : attempt);
          assert.equal(row.historyOnly, phase === 'done' && !built);
          assert.equal(row.needsProfile, built && !working && !profiles.length);
          assert.deepEqual(row.disabledProfiles, built && !working ? profiles.filter(p => !p.enabled) : []);
          assert.equal(row.reference, row.needsProfile && address ? address + '/rdf-emulator:android-36@' + digest : undefined);
        }
        const complete = job(1, 'done');
        const checking = catalogBuild(image, complete, address, true);
        assert.equal(checking.state, 'checking');
        assert.equal(checking.reference, undefined);
        assert.equal(catalogBuild(image, { ...complete, digest: 'sha256:' + 'b'.repeat(64) }, address, false).historyOnly, true);
        for (const invalid of [null, '', 'not-a-digest', digest.slice(0, -1), digest + 'a']) {
          assert.equal(catalogBuild({ ...image, digest: invalid }, complete, address, false).reference, undefined);
        }
      }
    }
  }
});
