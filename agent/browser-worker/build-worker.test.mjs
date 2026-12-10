import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { main, parseOptions } from './build-worker.mjs';
import { prepareWorker } from './prepare-worker.mjs';
import { fakeFetch, fixtureLock, temporary, version, writeLock } from './worker-test-support.mjs';

test('strict flags and required vendor inputs', () => {
  for (const args of [[], ['--browser', 'safari'], ['--browser', 'chrome', '--image', 'worker:1'],
    ['--browser', 'chromium', '--image', 'worker:1', '--unknown'],
    ['--browser', 'chromium', '--image', 'worker:1', '--browser', 'edge'],
    ['--browser', 'firefox', '--image', 'worker:1', '--prepare'],
    ['--browser', 'chromium', '--image', 'worker:1', '--lock', 'x']]) assert.throws(() => parseOptions(args));
  const args = ['--browser', 'chrome', '--image', 'worker:1', '--version', version, '--lock', 'x', '--artifacts', 'y'];
  assert.throws(() => parseOptions([...args, '--prepare', '--dry-run']));
  assert.throws(() => parseOptions([...args, '--base-image', 'debian:latest']));
});

test('distribution dry runs are offline and select unchanged recipes', async () => {
  for (const browser of ['chromium', 'firefox']) {
    const output = [];
    await main(['--browser', browser, '--image', 'worker:1', '--dry-run'], {
      log: value => output.push(value), run: () => assert.fail('Docker forbidden'), fetcher: () => assert.fail('Network forbidden'),
    });
    assert.deepEqual(JSON.parse(output[0]), ['docker', 'build', '--file', browser === 'chromium' ? 'Dockerfile' : 'Dockerfile.firefox', '--tag', 'worker:1', '.']);
  }
});

test('vendor dry run verifies bytes, redacts directories, uses lock digest', async t => {
  const directory = await temporary(t);
  const artifacts = join(directory, 'archives');
  const lock = { ...fixtureLock(), baseImage: `debian:bookworm-slim@sha256:${'a'.repeat(64)}` };
  const lockPath = await writeLock(directory, lock);
  await prepareWorker({ browser: 'edge', version, artifacts, lock }, fakeFetch());
  const args = ['--browser', 'edge', '--image', 'worker:142', '--version', version, '--lock', lockPath, '--artifacts', artifacts];
  const output = [];
  await main([...args, '--dry-run'], { log: value => output.push(value), fetcher: () => assert.fail('Network forbidden'), run: () => assert.fail('Docker forbidden') });
  assert.ok(!output[0].includes(directory));
  const command = JSON.parse(output[0]);
  assert.ok(command.includes('vendor=<artifacts>'));
  assert.ok(command.includes(`BASE_IMAGE=${lock.baseImage}`));
  assert.ok(command.includes('--platform=linux/amd64'));
  let invoked = false;
  await main(args, { run: (command, cliArgs, options) => {
    invoked = true;
    assert.equal(command, 'docker');
    assert.equal(options.shell, false);
    assert.ok(cliArgs.includes(`vendor=${artifacts}`));
    const child = new EventEmitter();
    queueMicrotask(() => child.emit('exit', 0));
    return child;
  }, fetcher: () => assert.fail('Network forbidden') });
  assert.ok(invoked);
});

test('prepare never invokes Docker and missing locks never download implicitly', async t => {
  const directory = await temporary(t);
  const args = ['--browser', 'chrome', '--image', 'worker:142', '--version', version,
    '--lock', join(directory, 'lock.json'), '--artifacts', join(directory, 'archives')];
  await assert.rejects(main(args, { fetcher: () => assert.fail('Implicit download'), run: () => assert.fail('Docker forbidden') }));
  const logs = [];
  await main([...args, '--prepare'], { fetcher: fakeFetch(), run: () => assert.fail('Docker forbidden'), log: value => logs.push(value) });
  assert.match(logs[0], /not upstream signatures/);
});

test('CLI errors do not disclose lock paths or transport details', async t => {
  const directory = await temporary(t);
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('build-worker.mjs', import.meta.url)),
    '--browser', 'edge', '--image', 'worker:142', '--version', version, '--lock', join(directory, 'private-lock.json'),
    '--artifacts', join(directory, 'private-artifacts'), '--dry-run'], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.ok(!result.stderr.includes(directory));
  assert.ok(!result.stderr.includes('private-lock'));
});
