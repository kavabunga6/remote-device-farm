import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, openSync, closeSync, ftruncateSync, rmSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { parseRepositoryFileArgs, readRepositoryFiles } from '../repository-files.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'repository-files-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.excludesFile=', ...args], { cwd: root });
  git('init', '--quiet');
  const write = (file, data) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), data);
  };
  write('.git/info/exclude', '');
  for (const name of ['repository-files.mjs', 'check-public-content.mjs', 'check-repository-privacy.mjs']) {
    mkdirSync(join(root, 'scripts'), { recursive: true });
    copyFileSync(new URL('../' + name, import.meta.url), join(root, 'scripts', name));
  }
  git('add', '--', 'scripts');
  const read = (staged = false, options = {}) => readRepositoryFiles(staged, { root, ...options });
  const check = (name, ...args) => spawnSync(process.execPath, ['scripts/check-' + name + '.mjs', ...args], {
    cwd: root, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.excludesFile', GIT_CONFIG_VALUE_0: '' },
  });
  return { root, git, write, read, check };
}

test('default and boolean callers keep all Git-visible working-tree files', t => {
  const { root, git, write, read } = fixture(t);
  write('tracked.txt', 'index');
  write('gone.txt', 'deleted');
  write('.gitignore', 'ignored.txt\n');
  git('add', '--', 'tracked.txt', 'gone.txt', '.gitignore');
  write('tracked.txt', 'working tree');
  write('unrelated-root.bin', Buffer.from([0, 1, 2]));
  write('ignored.txt', 'ignored');
  unlinkSync(join(root, 'gone.txt'));
  for (const files of [read(), read(false)]) {
    assert.equal(files.get('tracked.txt').toString(), 'working tree');
    assert.deepEqual(files.get('unrelated-root.bin'), Buffer.from([0, 1, 2]));
    assert.equal(files.has('ignored.txt'), false);
    assert.equal(files.has('gone.txt'), false);
  }
  assert.equal(read(true).get('tracked.txt').toString(), 'index');
  assert.equal(read(true).get('gone.txt').toString(), 'deleted');
});

test('scoping filters only untracked files at exact path boundaries', t => {
  const { git, write, read } = fixture(t);
  write('outside/tracked.key', Buffer.from([0, 7]));
  git('add', '--', 'outside/tracked.key');
  write('outside/tracked.key', Buffer.from([0, 9]));
  for (const file of ['docs/new.md', 'docs/nested/new.md', 'docs-backup/new.md', 'README.md', 'README.md.extra', 'other.txt']) write(file, 'fixture');
  const files = read(false, { includeUntracked: ['docs', 'README.md'] });
  for (const file of ['docs/new.md', 'docs/nested/new.md', 'README.md', 'scripts/repository-files.mjs']) assert.equal(files.has(file), true, file);
  for (const file of ['docs-backup/new.md', 'README.md.extra', 'other.txt']) assert.equal(files.has(file), false, file);
  assert.deepEqual(files.get('outside/tracked.key'), Buffer.from([0, 9]));
});

test('arguments reject ambiguous, incompatible and unsafe scopes', () => {
  assert.deepEqual(parseRepositoryFileArgs([]), { staged: false, selfTest: false });
  assert.deepEqual(parseRepositoryFileArgs(['--include-untracked=docs,README.md']), { staged: false, selfTest: false, includeUntracked: ['docs', 'README.md'] });
  for (const prefix of ['', ',docs', 'docs,', 'docs,,agent', '/docs', '//host/share', 'C:/docs', 'C:docs', '\\docs', 'docs\\nested', '.', '..', '../docs', 'docs/../agent', 'docs/./a', 'docs//a', 'docs/', 'docs\nfile', 'docs\x00file', 'docs\x7ffile', 'docs/*', ' docs']) {
    assert.throws(() => parseRepositoryFileArgs(['--include-untracked=' + prefix]), /prefix|nonempty/);
  }
  for (const args of [['--unknown'], ['--include-untracked'], ['--staged=true'], ['--staged', '--staged'], ['--include-untracked=docs', '--include-untracked=agent'], ['--self-test', '--staged'], ['--self-test', '--include-untracked=docs'], ['--staged', '--include-untracked=docs'], ['--include-untracked=docs', '--staged']]) {
    assert.throws(() => parseRepositoryFileArgs(args), /option|combined/);
  }
  assert.throws(() => readRepositoryFiles(true, { includeUntracked: ['docs'] }), /cannot be combined/);
  for (const includeUntracked of [[], '', [''], ['../docs'], ['/docs']]) assert.throws(() => readRepositoryFiles(false, { includeUntracked }), /prefix/);
});

test('oversized sparse files fail clearly before content allocation', t => {
  const { root, git, write, read } = fixture(t);
  const size = 64 * 1024 * 1024 + 1;
  const sparse = file => {
    const fd = openSync(join(root, file), 'w');
    try { ftruncateSync(fd, size); } finally { closeSync(fd); }
  };
  sparse('unrelated-root.bin');
  const tooLarge = error => error.message.includes('unrelated-root.bin') && error.message.includes(String(size)) && error.message.includes('64 MiB') && !error.message.includes('ERR_FS_FILE_TOO_LARGE');
  assert.throws(() => read(), tooLarge);
  assert.equal(read(false, { includeUntracked: ['docs'] }).has('unrelated-root.bin'), false);
  assert.throws(() => read(false, { includeUntracked: ['unrelated-root.bin'] }), tooLarge);
  write('tracked.bin', Buffer.from([0, 1]));
  git('add', '--', 'tracked.bin');
  sparse('tracked.bin');
  assert.throws(() => read(false, { includeUntracked: ['docs'] }), /tracked\.bin.*67108865 bytes/);
  assert.deepEqual(read(true).get('tracked.bin'), Buffer.from([0, 1]));
});

test('staged binary data remains the index snapshot', t => {
  const { git, write, read } = fixture(t);
  const image = Buffer.from([137, 80, 78, 71, 0, 10, 255]);
  write('image.png', image);
  git('add', '--', 'image.png');
  write('image.png', Buffer.from([0, 42]));
  write('untracked.txt', 'not staged');
  const files = read(true);
  assert.deepEqual(files.get('image.png'), image);
  assert.equal(files.has('untracked.txt'), false);
});

test('both checkers announce partial scope and enforce argument validation', t => {
  const { git, write, check } = fixture(t);
  write('README.md', '**Not tested**\n[New document](docs/new.md)\n');
  write('shared/messages.json', '{}');
  write('docs/screenshots/manifest.json', JSON.stringify({ source: 'Current UI with mock API and demo data', screens: [{ file: 'fixture.png', horizontalOverflow: false, browserErrors: [] }] }));
  const image = Buffer.alloc(33);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(image);
  image.writeUInt32BE(13, 8);
  image.write('IHDR', 12);
  image.writeUInt32BE(1600, 16);
  image.writeUInt32BE(1000, 20);
  write('docs/screenshots/fixture.png', image);
  git('add', '--', 'README.md', 'shared', 'docs');
  write('docs/new.md', '# Fixture');
  for (const name of ['public-content', 'repository-privacy']) {
    const result = check(name, '--include-untracked=docs');
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /PARTIAL SCOPE.*not a full repository check/);
    assert.match(result.stdout, /PARTIAL SCOPE.*untracked prefixes: docs/);
    for (const args of [['--staged', '--include-untracked=docs'], ['--unknown'], ['--include-untracked=../docs']]) {
      const rejected = check(name, ...args);
      assert.notEqual(rejected.status, 0);
      assert.doesNotMatch(rejected.stdout, /checked/);
    }
  }
});

test('default and scoped privacy checks still reject binary secrets', t => {
  const { git, write, check } = fixture(t);
  write('outside/credential.key', Buffer.from([0, 1]));
  git('add', '--', 'outside/credential.key');
  write('docs/credential.pem', Buffer.from([0, 2]));
  write('.env.browser.example', 'PUBLIC_URL=https://farm.example.com');
  write('.env.browser.local', 'fixture');
  for (const args of [[], ['--include-untracked=docs,.env.browser.example,.env.browser.local']]) {
    const result = check('repository-privacy', ...args);
    assert.notEqual(result.status, 0);
    for (const file of ['outside/credential.key', 'docs/credential.pem', '.env.browser.local']) assert.ok(result.stderr.includes(file + ': sensitive file'), file);
    assert.equal(result.stderr.includes('.env.browser.example: sensitive file'), false);
  }
});
