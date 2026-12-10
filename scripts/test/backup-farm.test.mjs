import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
const script = fileURLToPath(new URL('../backup-farm.sh', import.meta.url)).replaceAll('\\', '/');
const bash = process.env.RDF_TEST_BASH || (process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'bash');
const path = Object.entries(process.env).find(([key]) => key.toLowerCase() === 'path')?.[1] || '';
const unix = value => value.replaceAll('\\', '/').replace(/^([A-Za-z]):/, (_, drive) => '/' + drive.toLowerCase());
const fakeDocker = String.raw`#!/usr/bin/env bash
set -euo pipefail
{ printf '%s|' "$@"; printf '\n'; } >> "$FAKE_LOG"
if [[ $1 == inspect ]]; then
 case $3 in '{{.Image}}') printf 'sha256:%s\n' "$4" ;;
 *'.State.Status'*) printf '%s\n' "$FAKE_SERVER_EXIT" ;;
 *'.Config.Env'*)
   if [[ $FAKE_FAIL == environment ]]; then exit 19; fi
   printf '%s\0' 'APP_STORE_DIR=/custom/apps' $'SECRET_VALUE=not-for-archive\nARTIFACTS_DIR=/not-the-artifact-root' 'AGENT_TOKEN=private-token'
   if [[ $FAKE_ARTIFACTS_DIR != __unset__ ]]; then printf 'ARTIFACTS_DIR=%s\0' "$FAKE_ARTIFACTS_DIR"; fi
   printf '\n' ;;
 *'.Mounts'*)
   if [[ $FAKE_FAIL == inspect ]]; then exit 19; fi
   while IFS= read -r type && IFS= read -r destination; do
     printf '%s\0%s\0' "$type" "$destination"
   done <<< "$FAKE_MOUNTS"
   printf '\n' ;;
 *) exit 24 ;; esac
elif [[ $1 == compose ]]; then
 [[ $2 == --project-name && $3 == 'test project [*]' && $4 == -f && $5 == 'compose test.yaml' && $6 == --env-file && $7 == 'operator env file' ]] || exit 25
 if [[ " $* " == *' ps -a -q registry '* ]]; then printf 'registry-id\n'
 elif [[ " $* " == *' ps -a -q server '* ]]; then printf 'server-id\n'
 elif [[ " $* " == *' ps --status running --services '* ]]; then printf '%s\n' "$FAKE_RUNNING"
 elif [[ " $* " == *'psql '* ]]; then
   if [[ $FAKE_FAIL == query ]]; then exit 18; fi
   printf '%s\n' "$FAKE_TABLE"
 elif [[ " $* " == *' exec -T postgres sh '* ]]; then printf 'database-fixture'
 elif [[ " $* " == *' exec -T postgres pg_restore '* ]]; then
   cat >/dev/null
   if [[ $FAKE_FAIL == validation ]]; then exit 20; fi
 fi
elif [[ $1 == run ]]; then
 if [[ $FAKE_FAIL == registry && " $* " == *'registry-id:ro'* ]]; then exit 17; fi
 if [[ $FAKE_FAIL == artifacts && " $* " == *" -C $FAKE_ARTIFACTS_DIR "* ]]; then exit 17; fi
 tar -C "$FAKE_CONTENT" -cf - .
else exit 23
fi
`;

function fixture(t, { fail = '', table = 'f', artifactsDir = '__unset__', mounts = 'volume\n/data/artifacts', running = 'server\nregistry', serverExit = 'exited 0 false' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rdf-backup-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'bin'), content = join(dir, 'content');
  const backup = join(dir, 'backups'), log = join(dir, 'docker.log');
  for (const path of [bin, content, backup]) mkdirSync(path);
  writeFileSync(join(bin, 'docker'), fakeDocker, { mode: 0o755 });
  writeFileSync(join(content, 'data.txt'), 'archive fixture');
  writeFileSync(join(dir, '.env'), 'SECRET_VALUE=not-for-archive\nAGENT_TOKEN=private-token\n');
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.toLowerCase() === 'path') delete env[key];
  Object.assign(env, {
    PATH: [bin, ...(process.platform === 'win32' ? ['C:/Program Files/Git/usr/bin'] : []), path].join(delimiter),
    FAKE_BIN: unix(bin), FAKE_CONTENT: unix(content), FAKE_LOG: unix(log), FAKE_FAIL: fail,
    FAKE_TABLE: table, FAKE_ARTIFACTS_DIR: artifactsDir, FAKE_MOUNTS: mounts, FAKE_RUNNING: running,
    FAKE_SERVER_EXIT: serverExit,
  });
  const result = spawnSync(bash, [
    '--noprofile', '--norc', '-c', 'export PATH="$FAKE_BIN:$PATH"; exec bash "$@"',
    'backup-test', script, unix(backup), '--project-name', 'test project [*]', '-f', 'compose test.yaml', '--env-file', 'operator env file',
  ], { env, encoding: 'utf8', timeout: 15000 });
  return { result, child: join(backup, readdirSync(backup)[0]), calls: readFileSync(log, 'utf8').trim().split('\n') };
}

function assertArchives(f, count) {
  assert.equal(f.result.status, 0, f.result.stderr + f.result.stdout);
  const runs = f.calls.filter(line => line.startsWith('run|'));
  assert.equal(runs.length, count);
  for (const run of runs) {
    assert.ok(run.includes('--log-driver|none|'));
    assert.ok(run.includes('--network|none|--read-only|'));
    assert.ok(run.includes('--cpus|1|--memory|256m|--pids-limit|64|'));
    assert.ok(run.includes('--cap-drop|ALL|--cap-add|DAC_READ_SEARCH|'));
    assert.ok(run.includes('--pull|never|'));
    assert.ok(run.includes('--user|0:0|'));
    assert.ok(run.includes('--security-opt|no-new-privileges|'));
    assert.equal(run.includes('not-for-archive'), false);
    assert.equal(run.includes('private-token'), false);
    assert.equal(run.includes('--env'), false);
    assert.equal(run.includes('--privileged'), false);
  }
  assert.ok(runs[0].includes('--volumes-from|registry-id:ro|--entrypoint|tar|sha256:registry-id|'));
  assert.ok(runs[1].includes('--volumes-from|server-id:ro|--entrypoint|tar|sha256:server-id|-C|/custom/apps|'));
  const sums = readFileSync(join(f.child, 'SHA256SUMS'), 'utf8').trim().split('\n');
  assert.equal(sums.length, count + 1);
  const expected = ['SHA256SUMS', 'postgres.dump', 'registry-data.tar.gz', 'app-store.tar.gz'];
  if (count === 3) expected.push('artifacts-data.tar.gz');
  assert.deepEqual(readdirSync(f.child).sort(), expected.sort());
  assert.equal(f.result.stdout.includes('not-for-archive') || f.result.stderr.includes('not-for-archive'), false);
  assert.equal(f.result.stdout.includes('private-token') || f.result.stderr.includes('private-token'), false);
  const check = spawnSync(bash, ['--noprofile', '--norc', '-c', 'cd -- "$1" && sha256sum --check SHA256SUMS', 'checksum-test', unix(f.child)], { encoding: 'utf8' });
  assert.equal(check.status, 0, check.stderr);
  for (const name of expected.filter(name => name.endsWith('.tar.gz'))) {
    const list = spawnSync(bash, ['--noprofile', '--norc', '-c', 'tar -tzf "$1"', 'tar-test', unix(join(f.child, name))], { encoding: 'utf8' });
    assert.equal(list.status, 0, list.stderr);
    assert.equal(list.stdout, './\n./data.txt\n');
  }
  assert.match(f.result.stdout, new RegExp(`restore all ${count + 1} payload files together`));
  const stop = f.calls.findIndex(line => line.includes('|stop|'));
  const query = f.calls.findIndex(line => line.includes('psql '));
  const dump = f.calls.findIndex(line => line.includes('pg_dump '));
  assert.ok(stop >= 0 && query > stop && dump > query);
  assert.ok(f.calls[query].includes('default_transaction_read_only=on'));
  assert.ok(f.calls[query].includes('-X -A -t -v ON_ERROR_STOP=1'));
  assert.ok(f.calls[query].includes("to_regclass('session_artifacts')"));
  assert.ok(f.calls.some(line => line.endsWith('|stop|server|registry|')));
  assert.ok(f.calls.some(line => line.endsWith('|start|server|registry|')));
  assert.equal(f.calls.some(line => line.includes('|start|') && line.includes('|web|')), false);
}

test('legacy schema keeps three payloads without a fabricated artifact archive', t => {
  const f = fixture(t, { mounts: '' });
  assertArchives(f, 2);
  assert.equal(f.calls.some(line => line.includes('.Mounts')), false);
});

test('new schema archives artifacts as the third bounded archive with default path', t => {
  const f = fixture(t, { table: 't' });
  assertArchives(f, 3);
  assert.ok(f.calls.filter(line => line.startsWith('run|'))[2].includes('--volumes-from|server-id:ro|--entrypoint|tar|sha256:server-id|-C|/data/artifacts|-cf|-|.|'));
});

for (const [name, artifactsDir, mounts] of [
  ['configured path with shell metacharacters', '/private/my artifacts [*];$x', 'volume\n/private/my artifacts [*];$x'],
  ['parent volume', '/data/artifacts', 'volume\n/data'],
  ['parent bind with whitespace', '/private farm/artifacts', 'bind\n/private farm'],
  ['unrelated mount with tabs and shell metacharacters', '/data/artifacts', 'bind\n/other\t[*];$x\nvolume\n/data/artifacts'],
  ['root bind', '/data/artifacts', 'bind\n/'],
  ['trailing slash', '/data/artifacts/', 'volume\n/data/artifacts'],
  ['empty environment fallback', '', 'volume\n/data/artifacts'],
]) {
  test(`new schema accepts ${name}`, t => {
    const f = fixture(t, { table: 't', artifactsDir, mounts });
    assertArchives(f, 3);
    const target = artifactsDir.replace(/\/+$/, '') || '/data/artifacts';
    assert.ok(f.calls.filter(line => line.startsWith('run|'))[2].includes(`|-C|${target}|`));
  });
}

for (const [name, mounts] of [
  ['no mount even with an empty artifact table', ''],
  ['sibling prefix', 'volume\n/data/artifacts-other'],
  ['child mount only', 'bind\n/data/artifacts/child'],
  ['tmpfs', 'tmpfs\n/data/artifacts'],
  ['tmpfs shadows durable parent', 'volume\n/data\ntmpfs\n/data/artifacts'],
]) {
  test(`new schema refuses ${name}`, t => {
    const f = fixture(t, { table: 't', mounts });
    assert.notEqual(f.result.status, 0);
    assert.match(f.result.stderr, /no durable volume\/bind mount/);
    assert.equal(f.calls.some(line => line.includes('pg_dump ')), false);
    assert.equal(f.calls.some(line => line.startsWith('run|')), false);
    assert.equal(existsSync(join(f.child, 'SHA256SUMS')), false);
    assert.equal(f.result.stdout.includes('Backup complete:'), false);
    assert.ok(f.calls.some(line => line.endsWith('|start|server|registry|')));
  });
}

test('failed archive cannot be marked complete and resumes only previously running services', t => {
  const f = fixture(t, { fail: 'registry' });
  assert.notEqual(f.result.status, 0);
  assert.equal(existsSync(join(f.child, 'SHA256SUMS')), false);
  assert.ok(f.calls.some(line => line.endsWith('|start|server|registry|')));
  assert.equal(f.calls.filter(line => line.startsWith('run|')).length, 1);
  assert.equal(f.result.stdout.includes('Backup complete:'), false);
});

for (const fail of ['artifacts', 'inspect', 'query', 'validation']) {
  test(`${fail} failure leaves no completed backup and resumes only previously running services`, t => {
    const f = fixture(t, { fail, table: 't', artifactsDir: '/data/artifacts' });
    assert.notEqual(f.result.status, 0, f.result.stdout);
    assert.equal(existsSync(join(f.child, 'SHA256SUMS')), false);
    assert.equal(f.result.stdout.includes('Backup complete:'), false);
    assert.ok(f.calls.some(line => line.endsWith('|start|server|registry|')));
    assert.equal(f.calls.some(line => line.includes('|start|web|')), false);
    if (fail === 'artifacts') assert.equal(f.calls.filter(line => line.startsWith('run|')).length, 3);
  });
}

test('services already stopped remain stopped even on backup failure', t => {
  const f = fixture(t, { fail: 'registry', running: '' });
  assert.notEqual(f.result.status, 0);
  assert.equal(f.calls.some(line => line.includes('|start|') || line.includes('|stop|')), false);
});

test('successful backup also preserves services that were already stopped', t => {
  const f = fixture(t, { table: 't', running: 'web\nregistry' });
  assert.equal(f.result.status, 0, f.result.stderr);
  assert.ok(f.calls.some(line => line.endsWith('|stop|web|registry|')));
  assert.ok(f.calls.some(line => line.endsWith('|start|web|registry|')));
  assert.equal(f.calls.some(line => line.includes('|start|') && line.includes('|server|')), false);
  assert.equal(f.calls.some(line => line.includes('.State.Status')), false);
});

test('unexpected schema answer fails closed', t => {
  const f = fixture(t, { table: 'unexpected' });
  assert.notEqual(f.result.status, 0);
  assert.equal(existsSync(join(f.child, 'SHA256SUMS')), false);
  assert.match(f.result.stderr, /Could not determine/);
});

test('environment inspect failure cannot silently use fallback paths or stop services', t => {
  const f = fixture(t, { fail: 'environment', table: 't' });
  assert.notEqual(f.result.status, 0);
  assert.match(f.result.stderr, /Could not inspect server storage environment/);
  assert.equal(f.calls.some(line => line.includes('|stop|') || line.includes('|start|')), false);
  assert.equal(existsSync(join(f.child, 'SHA256SUMS')), false);
  assert.equal(f.result.stdout.includes('Backup complete:'), false);
});

for (const serverExit of ['exited 137 false', 'exited 1 false', 'exited 0 true', 'running 0 false']) {
  test(`unclean server state ${serverExit} prevents a complete backup`, t => {
    const f = fixture(t, { table: 't', serverExit });
    assert.notEqual(f.result.status, 0);
    assert.match(f.result.stderr, /did not shut down cleanly/);
    assert.equal(f.calls.some(line => line.includes('psql ') || line.includes('pg_dump ')), false);
    assert.equal(existsSync(join(f.child, 'SHA256SUMS')), false);
    assert.equal(f.result.stdout.includes('Backup complete:'), false);
    assert.ok(f.calls.some(line => line.endsWith('|start|server|registry|')));
  });
}

test('backup script passes Bash syntax validation', () => {
  const result = spawnSync(bash, ['-n', script], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

for (const compose of ['../../compose.yaml', '../../deploy/homelab/compose.yaml']) {
  test(`${compose} persists artifacts with default image copy-up`, () => {
    const source = readFileSync(new URL(compose, import.meta.url), 'utf8');
    const server = source.split('\n  server:\n')[1].split(/\n  [a-z][a-z-]*:\n/)[0];
    assert.match(server, /^      - artifacts_data:\$\{ARTIFACTS_DIR:-\/data\/artifacts\}$/m);
    assert.match(source, /^volumes:\n(?:[^\n]*\n)*?  artifacts_data:\s*$/m);
    assert.equal(server.includes('nocopy'), false);
  });
}

test('documented restore example passes Bash syntax validation without executing commands', () => {
  const doc = readFileSync(new URL('../../docs/deployment/server.md', import.meta.url), 'utf8');
  const examples = [...doc.matchAll(/```bash\n([\s\S]*?)```/g)]
    .filter(([, input]) => input.includes('scripts/backup-farm.sh') || input.includes('HAS_ARTIFACTS='));
  assert.equal(examples.length, 2);
  for (const [, input] of examples) {
    const result = spawnSync(bash, ['-n'], { input, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  }
});
