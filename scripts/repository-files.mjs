import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

export const repositoryRoot = fileURLToPath(new URL('../', import.meta.url));

function validateScope(staged, includeUntracked) {
  if (includeUntracked === undefined) return;
  if (staged) throw new Error('--staged cannot be combined with --include-untracked');
  if (!Array.isArray(includeUntracked) || !includeUntracked.length) throw new Error('--include-untracked requires a nonempty prefix list');
  for (const prefix of includeUntracked) {
    if (typeof prefix !== 'string' || !prefix || prefix.trim() !== prefix || /[\\:*?\[\]\x00-\x1f\x7f-\x9f]/u.test(prefix)
        || prefix.split('/').some(part => !part || part === '.' || part === '..')) {
      throw new Error('Invalid --include-untracked repository-relative prefix: ' + JSON.stringify(prefix));
    }
  }
}

export function parseRepositoryFileArgs(args = process.argv.slice(2)) {
  const options = { staged: false, selfTest: false };
  const seen = new Set();
  for (const arg of args) {
    const flag = arg.split('=')[0];
    if (seen.has(flag)) throw new Error('Duplicate option: ' + flag);
    seen.add(flag);
    if (arg === '--staged') options.staged = true;
    else if (arg === '--self-test') options.selfTest = true;
    else if (arg.startsWith('--include-untracked=')) options.includeUntracked = arg.slice('--include-untracked='.length).split(',');
    else throw new Error('Unknown option: ' + arg);
  }
  validateScope(options.staged, options.includeUntracked);
  if (options.selfTest && (options.staged || options.includeUntracked)) throw new Error('--self-test cannot be combined with scan options');
  return options;
}

export function readRepositoryFiles(staged = false, { includeUntracked, root = repositoryRoot } = {}) {
  validateScope(staged, includeUntracked);
  const args = staged ? ['ls-files', '--cached', '-z'] : ['ls-files', '--cached', '--others', '--exclude-standard', '-z'];
  const list = args => execFileSync('git', args, { cwd: root }).toString().split('\0').filter(Boolean);
  const files = [...new Set(includeUntracked
    ? [...list(['ls-files', '--cached', '-z']), ...list(['ls-files', '--others', '--exclude-standard', '-z'])
      .filter(file => includeUntracked.some(prefix => file === prefix || file.startsWith(prefix + '/')))]
    : list(args))];
  if (!staged) {
    const present = files.filter(file => existsSync(resolve(root, file)));
    // Preflight every selected file before allocating any content buffers.
    const limit = 64 * 1024 * 1024;
    for (const file of present) {
      const size = statSync(resolve(root, file)).size;
      if (size > limit) throw new Error(`${JSON.stringify(file)}: ${size} bytes exceeds the working-tree file limit of ${limit} bytes (64 MiB); no content was skipped`);
    }
    return new Map(present.map(file => [file, readFileSync(resolve(root, file))]));
  }
  if (!files.length) return new Map();
  // Read the index, including binary files, in one subprocess. Working-tree edits
  // made after staging must not change what the commit checks examine.
  const batch = execFileSync('git', ['cat-file', '--batch'], {
    cwd: root,
    input: files.map(file => ':' + file + '\n').join(''),
    maxBuffer: 128 * 1024 * 1024,
  });
  const data = new Map();
  let offset = 0;
  for (const file of files) {
    const end = batch.indexOf(10, offset);
    const header = batch.toString('utf8', offset, end);
    const match = /^[a-f\d]+ blob (\d+)$/.exec(header);
    if (!match) throw new Error(file + ': cannot read staged file');
    const size = Number(match[1]);
    offset = end + 1;
    if (offset + size >= batch.length || batch[offset + size] !== 10) throw new Error(file + ': invalid staged blob');
    data.set(file, batch.subarray(offset, offset + size));
    offset += size + 1;
  }
  return data;
}
