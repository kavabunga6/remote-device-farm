// Exercise the documented shell control flow in a scratch directory with no live services.
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const bash = process.env.RDF_TEST_BASH || (process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'bash');
const digest = text => createHash('sha256').update(text).digest('hex');

function example(language, file, marker) {
  const url = new URL('../../docs/' + language + file + '.md', import.meta.url);
  const blocks = [...readFileSync(url, 'utf8').replace(/\r\n/g, '\n').matchAll(/^```bash\n([\s\S]*?)^```\s*$/gm)];
  const matches = blocks.filter(([, code]) => code.includes(marker));
  assert.equal(matches.length, 1, file + ' example missing or ambiguous');
  return matches[0][1];
}

function sandbox(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'rdf-guide-'));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  return {
    write: (name, data) => writeFileSync(join(cwd, name), data),
    read: name => readFileSync(join(cwd, name), 'utf8'),
    exists: name => existsSync(join(cwd, name)),
    run(script, success, { input = '', ...variables } = {}) {
      const result = spawnSync(bash, ['--noprofile', '--norc', '-c', script], {
        cwd, input, windowsHide: true, timeout: 10000, encoding: 'utf8',
        env: {
          PATH: process.platform === 'win32' ? 'C:/Program Files/Git/usr/bin;C:/Program Files/Git/bin' : '/usr/bin:/bin',
          ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}),
          ...variables,
        },
      });
      assert.ifError(result.error);
      assert.notEqual(result.status, null);
      assert.equal(result.status === 0, success, result.stderr);
    },
  };
}

for (const language of ['', 'en/']) {
  test((language || 'ru/') + 'kit extraction and publication stop on errors', t => {
    const dir = sandbox(t);
    const kit = readFileSync(new URL('../../deploy/emulator/image-kit/README' +
      (language ? '.en' : '') + '.md', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    const prepare = example(language, 'guides/image-kit', 'sha256sum --strict');
    assert.ok(kit.includes(prepare), 'standalone instructions match the wiki');
    const script = `
      tar() { echo extracted > rdf-image-kit/extracted; [[ "$FAIL" != tar ]]; }
      docker() { [[ "$*" == "build --target image-kit -t rdf-image-kit:v1 ." ]] && echo built > built; }
      readonly -f tar docker
    ` + prepare;
    const file = 'rdf-image-kit-v1.tar.gz';
    dir.write(file, 'fixture');
    dir.write(file + '.sha256', digest('wrong') + '  ' + file + '\n');
    dir.run(script, false);
    assert.equal(dir.exists('rdf-image-kit'), false);
    const checksum = digest('fixture') + '  ' + file + '\n';
    dir.write(file + '.sha256', checksum);
    dir.run(script, true);
    assert.equal(dir.read('rdf-image-kit/built'), 'built\n');
    dir.write('rdf-image-kit/extracted', 'original');
    dir.run(script, false);
    assert.equal(dir.read('rdf-image-kit/extracted'), 'original');
    const broken = sandbox(t);
    broken.write(file, 'fixture');
    broken.write(file + '.sha256', checksum);
    broken.run(script, false, { FAIL: 'tar' });
    assert.equal(broken.exists('rdf-image-kit/built'), false);

    const publish = `
      docker() {
        [[ "$1" == tag ]] && { return "$TAG_RESULT"; }
        [[ "$*" == "push $DESTINATION" ]] && echo pushed > pushed
      }
      readonly -f docker
    ` + example(language, 'guides/image-kit', 'docker push');
    const DESTINATION = 'registry.example.org/team/image:tested';
    dir.run(publish, false, { DESTINATION, TAG_RESULT: '1' });
    assert.equal(dir.exists('pushed'), false);
    dir.run(publish, true, { DESTINATION, TAG_RESULT: '0' });
    assert.equal(dir.read('pushed'), 'pushed\n');
  });

  test((language || 'ru/') + 'setup and upgrade only proceed after each Compose step succeeds', t => {
    const dir = sandbox(t);
    const install = example(language, 'deployment/first-run', 'up -d --build');
    const update = example(language, 'deployment/maintenance', 'up -d --no-build');
    const config = example(language, 'deployment/maintenance', 'farm=(').split('\n')[0];
    const stub = `
      docker() {
        [[ "$*" == "compose -f compose.yaml -f compose.agent.yaml -f compose.override.yaml "* ]] || return 40
        shift 7
        echo "$1" >> actions
        [[ "$1" != "$FAIL" ]]
      }
      readonly -f docker
    `;
    for (const [command, steps] of [
      [install, ['config', 'up', 'ps', 'exec']],
      [config + '\n' + update, ['config', 'build', 'up', 'ps', 'logs']],
    ]) {
      for (const [index, FAIL] of [...steps, ''].entries()) {
        dir.write('actions', '');
        dir.run(stub + command, FAIL === '', { FAIL });
        assert.deepEqual(dir.read('actions').trim().split('\n'), steps.slice(0, index + 1));
      }
    }
  });

  test((language || 'ru/') + 'agent download checks the archive before extraction', t => {
    const dir = sandbox(t);
    const code = example(language, 'deployment/agent', 'rdf-download.').replace('/tmp/rdf-download.', './rdf-download.');
    const script = `
      curl() { printf 'fixture' > "$archive"; return "$RESULT"; }
      tar() { printf verified > rdf-agent/extracted; }
      readonly -f curl tar
    ` + code;
    for (const [hash, RESULT] of [['', '0'], ['f'.repeat(64), '0'], [digest('fixture'), '22']]) {
      dir.run(script, false, { input: hash + '\n', RESULT });
      assert.equal(dir.exists('rdf-agent'), false);
    }
    const valid = { input: digest('fixture') + '\n', RESULT: '0' };
    dir.run(script, true, valid);
    assert.equal(dir.read('rdf-agent/extracted'), 'verified');
    dir.write('rdf-agent/extracted', 'original');
    dir.run(script, false, valid);
    assert.equal(dir.read('rdf-agent/extracted'), 'original');
  });

  test((language || 'ru/') + 'registry preview is safe to copy on its own', t => {
    const dir = sandbox(t);
    const preview = example(language, 'deployment/registry', 'garbage-collect --dry-run');
    const stub = `
      docker() {
        echo "$*" >> calls
        [[ "$*" != "compose stop registry" ]] || return "$STOP_RESULT"
      }
      readonly -f docker
    `;
    for (const STOP_RESULT of ['0', '1']) {
      dir.write('calls', '');
      dir.run(stub + preview, STOP_RESULT === '0', { STOP_RESULT });
      const calls = dir.read('calls').trim().split('\n');
      assert.equal(calls[0], 'compose stop registry');
      assert.equal(calls.length, STOP_RESULT === '0' ? 2 : 1);
      if (STOP_RESULT === '0') assert.match(calls[1], / garbage-collect --dry-run \/etc\/docker\/registry\/config.yml$/);
    }
    const plan = example(language, 'deployment/registry', 'exec -T server node dist/registry-cleanup.js');
    assert.doesNotMatch(plan, /--apply|--maintenance/);
  });

  test((language || 'ru/') + 'restore refuses existing resources and stops at the first error', t => {
    const dir = sandbox(t);
    const files = ['postgres.dump', 'registry-data.tar.gz', 'app-store.tar.gz'];
    for (const name of files) dir.write(name, name);
    dir.write('SHA256SUMS', files.map(name => digest(name) + '  ' + name + '\n').join(''));
    const code = example(language, 'deployment/server', 'project=rdf-rehearsal').replace(/^  BACKUP=.+$/m, '  BACKUP="$PWD"');
    const script = `
      docker() {
        [[ "$HTTP_PORT" == 127.0.0.1:18088 ]] || return 40
        if [[ "$*" == "volume ls -q" ]]; then
          step=volumes
          printf '%s\\n' "$VOLUMES"
        else
          [[ "$*" == "compose -p rdf-rehearsal -f compose.yaml -f compose.restore.yaml "* ]] || return 41
          shift 7
          case "$*" in
            "config --quiet") step=config ;;
            "ps -a -q") step=check; printf '%s\\n' "$CONTAINERS" ;;
            "build server registry web") step=build ;;
            "up -d --wait --wait-timeout "*" postgres") step=postgres ;;
            "exec -T postgres "*"pg_restore "*"--exit-on-error") step=database; [[ $(cat) == postgres.dump ]] || return 42 ;;
            "run --rm --no-deps -T --entrypoint tar registry "*) step=registry; [[ $(cat) == registry-data.tar.gz ]] || return 43 ;;
            "run --rm --no-deps -T --entrypoint sh server "*) step=apps; [[ $(cat) == app-store.tar.gz ]] || return 44 ;;
            "up -d --no-build --wait "*" server registry web") step=services ;;
            "ps -a") step=finish ;;
            *) return 45 ;;
          esac
        fi
        echo "$step" >> actions
        [[ "$step" != "$FAIL" ]]
      }
      readonly -f docker
    ` + code;
    const steps = 'config check volumes build postgres database registry apps services finish'.split(' ');
    const run = (success, limit, env = {}) => {
      dir.write('actions', '');
      dir.run(script, success, { FAIL: '', CONTAINERS: '', VOLUMES: 'another_project', ...env });
      assert.deepEqual(dir.read('actions').split('\n').filter(Boolean), steps.slice(0, limit));
    };
    run(true, steps.length);
    for (const [i, FAIL] of steps.entries()) run(false, i + 1, { FAIL });
    run(false, 3, { CONTAINERS: 'existing' });
    for (const name of ['app_store', 'postgres_data', 'registry_data']) {
      const volume = 'rdf-rehearsal_' + name;
      for (const VOLUMES of [volume, 'unrelated\n' + volume + '\nother']) run(false, 3, { VOLUMES });
    }
    for (const name of files) {
      dir.write(name, 'corrupted');
      run(false, 0);
      dir.write(name, name);
    }
  });
}
