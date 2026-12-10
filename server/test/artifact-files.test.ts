import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, link, lstat, mkdtemp, open, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ArtifactFiles } from '../src/artifact-files.js';

/** Trigger a filesystem race after the real descriptor has opened and fstat succeeded. */
async function afterArtifactStat(files: ArtifactFiles, id: string,
  interrupt: (file: FileHandle) => Promise<void>) {
  const probe = await open(files.name(id), 'r');
  const identity = await probe.stat();
  const prototype = Object.getPrototypeOf(probe);
  const original = prototype.stat;
  await probe.close();
  let observed: FileHandle | undefined;
  prototype.stat = async function (...args: unknown[]) {
    const stat = await original.apply(this, args);
    if (stat.ino === identity.ino && stat.dev === identity.dev) {
      observed = this;
      await interrupt(this);
    }
    return stat;
  };
  try {
    return { error: await files.read(id).then(async file => {
      await file.close();
      throw new Error('Artifact read unexpectedly succeeded');
    }, error => error), fd: observed?.fd };
  } finally {
    prototype.stat = original;
    await observed?.close();
  }
}

test('artifact reader transfers the open descriptor to the successful caller', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rdf-artifact-fd-'));
  const files = new ArtifactFiles(dir), id = randomUUID();
  try {
    const output = await files.create(id, '');
    await output.writeFile('artifact contents');
    await output.close();
    const input = await files.read(id);
    try { assert.equal(await input.readFile('utf8'), 'artifact contents'); }
    finally { await input.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('artifact reader closes its descriptor when retention removes the pathname during admission', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rdf-artifact-fd-'));
  const files = new ArtifactFiles(dir), id = randomUUID();
  try {
    await (await files.create(id, '')).close();
    const result = await afterArtifactStat(files, id, async () => { await unlink(files.name(id)); });
    assert.equal(result.error.code, 'ENOENT');
    assert.equal(result.fd, -1, 'a failed download must not retain an open descriptor');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('artifact reader preserves a filesystem failure and closes the opened descriptor', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rdf-artifact-fd-'));
  const files = new ArtifactFiles(dir), id = randomUUID();
  const failure = Object.assign(new Error('synthetic filesystem failure'), { code: 'EIO' });
  try {
    await (await files.create(id, '')).close();
    const result = await afterArtifactStat(files, id, async () => { throw failure; });
    assert.equal(result.error, failure);
    assert.equal(result.fd, -1, 'fstat failure must not retain an open descriptor');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('POSIX artifact directories and files are private and unsafe existing permissions are rejected',
  { skip: process.platform === 'win32' ? 'POSIX permission acceptance requires Linux' : false }, async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'rdf-artifact-posix-'));
    const files = new ArtifactFiles(path.join(dir, 'storage')), id = randomUUID();
    try {
      const output = await files.create(id, '');
      await output.close();
      assert.equal((await lstat(files.root)).mode & 0o777, 0o700);
      assert.equal((await lstat(files.name(id))).mode & 0o777, 0o600);
      await chmod(files.root, 0o755);
      await assert.rejects(files.check(), /artifact_root_unsafe/);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

test('POSIX artifact storage rejects symlink parents, symlink files and multiply-linked files',
  { skip: process.platform === 'win32' ? 'POSIX symlink acceptance requires Linux' : false }, async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'rdf-artifact-posix-'));
    const files = new ArtifactFiles(path.join(dir, 'storage')), id = randomUUID();
    const outside = path.join(dir, 'outside.txt'), alias = path.join(dir, 'alias');
    try {
      await files.check();
      await writeFile(outside, 'outside contents', { mode: 0o600 });
      await symlink(files.root, alias);
      await assert.rejects(new ArtifactFiles(alias).check(), /artifact_root_unsafe/);
      await assert.rejects(new ArtifactFiles(path.join(alias, 'nested')).check(), /artifact_root_unsafe/);
      await symlink(outside, files.name(id));
      await assert.rejects(files.read(id), /artifact_file_unsafe/);
      await assert.rejects(files.create(id, ''), { code: 'EEXIST' });
      await files.remove(id);
      await link(outside, files.name(id));
      await assert.rejects(files.read(id), /artifact_file_unsafe/);
      await files.remove(id);
      assert.equal(await readFile(outside, 'utf8'), 'outside contents');
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
