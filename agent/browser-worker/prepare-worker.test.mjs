import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, stat, mkdir, writeFile, readdir, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { prepareWorker } from './prepare-worker.mjs';
import { verifyArtifacts } from './worker-lock.mjs';
import { fakeFetch, fixtureLock, temporary, version } from './worker-test-support.mjs';

test('explicit enrollment produces hashes, restricted files and no local paths', async t => {
  const directory = await temporary(t);
  const lockPath = join(directory, 'lock.json');
  const artifacts = join(directory, 'archives');
  const calls = [];
  const lock = await prepareWorker({ browser: 'chrome', version, lockPath, artifacts }, fakeFetch(calls));
  assert.deepEqual(lock, fixtureLock('chrome'));
  assert.deepEqual(JSON.parse(await readFile(lockPath, 'utf8')), lock);
  assert.ok(!(await readFile(lockPath, 'utf8')).includes(directory));
  assert.equal(calls.length, 2);
  assert.ok(calls.every(call => call.options.redirect === 'error' && call.url.startsWith('https://storage.googleapis.com/')));
  await verifyArtifacts(artifacts, lock);
  if (process.platform !== 'win32') {
    for (const path of [lockPath, join(artifacts, 'browser.archive'), join(artifacts, 'driver.zip')]) assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.equal((await stat(artifacts)).mode & 0o777, 0o700);
  }
});

test('existing operator lock verified without overwriting it', async t => {
  const directory = await temporary(t);
  const lockPath = join(directory, 'lock.json');
  await writeFile(lockPath, 'operator-owned');
  const options = { browser: 'edge', version, lockPath, artifacts: join(directory, 'archives'), lock: fixtureLock() };
  await prepareWorker(options, fakeFetch());
  assert.equal(await readFile(lockPath, 'utf8'), 'operator-owned');
  await verifyArtifacts(options.artifacts, options.lock);
  await assert.rejects(prepareWorker(options, fakeFetch()));
  assert.equal(await readFile(join(options.artifacts, 'browser.archive'), 'utf8'), 'browser');
});

test('never overwrites locks or artifact directories', async t => {
  const directory = await temporary(t);
  const lockPath = join(directory, 'lock.json');
  const artifacts = join(directory, 'archives');
  await writeFile(lockPath, 'original');
  const calls = [];
  await assert.rejects(prepareWorker({ browser: 'edge', version, lockPath, artifacts }, fakeFetch(calls)));
  assert.equal(calls.length, 0);
  assert.equal(await readFile(lockPath, 'utf8'), 'original');
  await mkdir(artifacts);
  await writeFile(join(artifacts, 'keep'), 'original');
  await assert.rejects(prepareWorker({ browser: 'edge', version, lock: fixtureLock(), artifacts }, fakeFetch(calls)));
  assert.equal(await readFile(join(artifacts, 'keep'), 'utf8'), 'original');
});

test('HTTP errors, redirects, mismatches and interrupted transfers fail closed and clean new files', async t => {
  const directory = await temporary(t);
  const lockPath = join(directory, 'lock.json');
  const artifacts = join(directory, 'archives');
  for (const fetcher of [async () => new Response('', { status: 404 }), async () => new Response('', { status: 302 }),
    async () => ({ status: 200, url: 'https://evil.example/archive', body: [] }),
    async () => { throw new Error('interrupted'); }, async () => new Response('')]) {
    await assert.rejects(prepareWorker({ browser: 'edge', version, lockPath, artifacts }, fetcher));
    assert.deepEqual(await readdir(directory), []);
  }
  await assert.rejects(prepareWorker({ browser: 'edge', version, artifacts, lock: fixtureLock() }, async () => new Response('tampered')), /SHA-256/);
  assert.deepEqual(await readdir(directory), []);
});

test('untrusted lock fails before fetch; extra artifacts and tampering fail offline', async t => {
  const directory = await temporary(t);
  const artifacts = join(directory, 'archives');
  const calls = [];
  await assert.rejects(prepareWorker({ browser: 'edge', version, artifacts, lock: { ...fixtureLock(), driverUrl: 'https://localhost/x' } }, fakeFetch(calls)));
  assert.equal(calls.length, 0);
  await assert.rejects(prepareWorker({ browser: 'edge', version, artifacts, baseImage: 'debian:latest' }, fakeFetch(calls)));
  assert.equal(calls.length, 0);
  await prepareWorker({ browser: 'edge', version, artifacts, lock: fixtureLock() }, fakeFetch());
  await writeFile(join(artifacts, 'driver.zip'), 'tampered');
  await assert.rejects(verifyArtifacts(artifacts, fixtureLock()), /SHA-256/);
  await writeFile(join(artifacts, 'secret'), 'not forwarded');
  await assert.rejects(verifyArtifacts(artifacts, fixtureLock()), /only/);
});

test('stream interruption cleans a partially written archive and reserved lock', async t => {
  const directory = await temporary(t);
  await assert.rejects(prepareWorker({ browser: 'edge', version, lockPath: join(directory, 'lock.json'), artifacts: join(directory, 'archives') },
    async () => ({ status: 200, body: (async function* () { yield Buffer.from('partial'); throw new Error('interrupted body'); })() })));
  assert.deepEqual(await readdir(directory), []);
});

test('symlink artifacts are rejected before Docker context admission', { skip: process.platform === 'win32' }, async t => {
  const directory = await temporary(t);
  const artifacts = join(directory, 'archives');
  await mkdir(artifacts);
  await writeFile(join(directory, 'outside'), 'browser');
  await symlink(join(directory, 'outside'), join(artifacts, 'browser.archive'));
  await writeFile(join(artifacts, 'driver.zip'), 'driver');
  await assert.rejects(verifyArtifacts(artifacts, fixtureLock()), /regular file/);
});
