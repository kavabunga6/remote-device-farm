import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

test('Android disk backup, offline restore and failure sequences', {
  skip: process.platform !== 'linux' && 'Linux volume and pipe semantics',
}, () => {
  const script = fileURLToPath(new URL('./test_android_disk.py', import.meta.url));
  const result = spawnSync('python3', ['-B', script], { encoding: 'utf8', timeout: 60000 });
  assert.equal(result.status, 0, result.error?.message || result.stderr);
});
