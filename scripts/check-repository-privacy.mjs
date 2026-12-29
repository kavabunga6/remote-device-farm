import { readRepositoryFiles } from './repository-files.mjs';
import { checkText, checkPng } from './public-file-checks.mjs';
import assert from 'node:assert/strict';

if (process.argv.includes('--self-test')) {
  assert.deepEqual(checkText('README.md', ['C:', 'Users', 'example', 'Documents', 'log.txt'].join('/')), ['personal filesystem path']);
  assert.deepEqual(checkText('docs/example.md', 'https://192.168.50.20'), ['private IP in documentation or demo data']);
  assert.deepEqual(checkText('docs/example.md', 'https://192.0.2.20'), []);
  assert.deepEqual(checkText('deploy/emulator/verified-image-20261007.json', '{"sessionId":"example"}'), ['deployment identifiers in a public report']);
  assert.deepEqual(checkText('frontend/dev/mock-api.mjs', "cpuModel: 'Example CPU'"), []);
  assert.deepEqual(checkText('frontend/dev/mock-api.mjs', "cpuModel: 'Real host model'"), ['hardware inventory in demo data']);
  assert.deepEqual(checkText('server/src/routes/example.ts', "'/api/admin/users/123/password'"), []);
  assert.deepEqual(checkText('compose.agent.yaml', '/home/agent/.android'), []);
  assert.deepEqual(checkText('agent/Dockerfile', '/android-home/home/.android'), []);
  console.log('9 privacy guard cases passed');
} else {
  const staged = process.argv.includes('--staged');
  const repository = readRepositoryFiles(staged);
  const failures = [];
  let screenshots = 0;
  for (const [file, data] of repository) {
    if (/(?:^|\/)(?:\.env(?:\..+)?|adbkey(?:\.pub)?|[^/]+\.(?:pem|key|p12|pfx|crt))$/i.test(file) && !/^\.env\.(?:agent\.)?example$/.test(file)) failures.push(file + ': sensitive file');
    if (file.startsWith('docs/screenshots/') && file.endsWith('.png')) { checkPng(file, data); screenshots++; }
    if (data.includes(0)) continue;
    for (const reason of checkText(file, data.toString('utf8'))) failures.push(file + ': ' + reason);
  }
  if (failures.length) throw new Error(failures.join('\n'));
  console.log(`${staged ? 'Staged: ' : ''}${repository.size} files; ${screenshots} screenshot metadata checked`);
}
