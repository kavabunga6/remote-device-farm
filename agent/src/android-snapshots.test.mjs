import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { AgentControl } from './agent-control.mjs';
import { ControlClient, createControlServer, validateControlRequest } from './control-ipc.mjs';
import { EmulatorProvider } from './providers/emulator.mjs';
import { ProviderRegistry } from './providers/registry.mjs';

const sessionId = 'session-001';
const repository = 'farm.test/rdf-emulator';
const digest = 'sha256:' + 'b'.repeat(64);
const deviceId = '47197501-3ef0-4dc8-9840-b722caf102aa';
const volume = 'rdf-avd-' + deviceId;
const containerId = 'c'.repeat(64);
const virtualDevice = { id: deviceId, ownerId: '81877748-13e7-48d0-bcb0-34b0234258c4', imageDigest: digest };
const agentId = 'agent-1';
const config = { agentId, slots: 2, trustedPrefixes: [repository] };

function frame(output) {
  const header = Buffer.alloc(8);
  header[0] = 1;
  header.writeUInt32BE(Buffer.byteLength(output), 4);
  return Buffer.concat([header, Buffer.from(output)]);
}

// Model both the console protocol and the separately inspected AVD directory.
function fixture() {
  const labels = {
    'remote-device-farm.managed': 'true', 'remote-device-farm.agent': agentId, 'remote-device-farm.session': sessionId,
    'remote-device-farm.role': 'avd-v1', 'remote-device-farm.virtual-device': deviceId,
    'remote-device-farm.owner': virtualDevice.ownerId, 'remote-device-farm.image-digest': digest,
  };
  const writer = {
    Id: containerId, Image: digest, Name: '/rdf-writer-' + deviceId, State: { Status: 'running', Running: true },
    Config: { Labels: labels, Env: ['RDF_SNAPSHOTS=1', 'RDF_RAM_MB=3072'], Image: digest },
    Mounts: [{ Type: 'volume', Destination: '/rdf-data', Name: volume, RW: true }],
  };
  const state = { names: new Set(), diskRows: [], mutations: 0, mode: 'writable', free: 4096 * 1024, writer };
  const docker = {
    inspect: async () => writer,
    async request(method, path, body) {
      if (path === '/volumes/' + volume) return { Name: volume, Scope: 'local', Driver: 'local', Labels: labels };
      if (path.startsWith('/containers/json?')) return [writer];
      if (path.startsWith('/images/')) return { Id: digest, RepoDigests: [repository + '@' + digest], Config: { Labels: {
        'remote-device-farm.contract': 'emulator-v1', 'remote-device-farm.persistence': 'avd-v1',
        'remote-device-farm.snapshots': 'avd-snapshots-v1',
      } } };
      if (path === '/containers/' + containerId + '/exec') {
        state.cmd = body.Env[0];
        if (state.cmd?.startsWith('EMU_CMD=avd snapshot save ')) {
          assert.ok(body.Env.includes('EMU_TIMEOUT_SECONDS=103'));
        }
        if (!state.cmd) state.script = body.Cmd[2];
        return { Id: '12345678' };
      }
      if (path === '/exec/12345678/json') return { Running: false, ExitCode: state.offline ? 69 : 0 };
      assert.fail(method + ' ' + path);
    },
    async requestRaw() {
      if (!state.cmd) {
        const rows = [...state.names].map(name => 'complete ' + name + (state.sizes?.has(name) ? ' ' + state.sizes.get(name) : ''));
        return frame([state.free, state.mode, ...rows, ...state.diskRows].join('\n') + '\n');
      }
      if (state.cmd === 'EMU_CMD=avd snapshot list') {
        const rows = [...state.names].map((s, i) => i + ' rdf_' + s + ' 4G');
        return frame(['ID TAG SIZE', '0 default_boot 2G', ...rows, state.extra ?? '', 'OK', ''].join('\r\n'));
      }
      const [, action, name] = /^EMU_CMD=avd snapshot (save|delete) rdf_([A-Za-z0-9][A-Za-z0-9_-]{0,31})$/.exec(state.cmd);
      state.mutations++;
      if (state.mutate) return frame(await state.mutate());
      if (action === 'save') state.names.add(name);
      else state.names.delete(name);
      return frame('OK\r\n');
    },
  };
  const agent = new AgentControl(config, docker);
  agent.knownContainers.set(sessionId, { id: containerId, disk: true });
  const control = new ControlClient();
  control.request = (op, params, timeout) => {
    assert.equal(timeout, params.params.action === 'save' ? 130_000 : 55_000);
    return agent.handle(validateControlRequest({ op, ...params }));
  };
  const provider = new EmulatorProvider({ control, config });
  provider.sessions.set(sessionId, { virtualDevice, containerId });
  const registry = new ProviderRegistry([provider]);
  const run = (action, name) => registry.execute('android-snapshots', sessionId, name === undefined ? { action } : { action, name });
  return { state, run, agent };
}

test('real control sockets allow slow saves while keeping short commands bounded', async () => {
  const socketPath = process.platform === 'win32' ? '\\\\.\\pipe\\rdf-snap-' + randomUUID()
    : join(tmpdir(), 'rdf-snap-' + randomUUID() + '.sock');
  const handled = [];
  let socket;
  const server = await createControlServer({ handle(request) {
    handled.push(request.params);
    return { timeout: socket.timeout };
  } }, socketPath);
  server.on('connection', connection => { socket = connection; });
  try {
    const client = new ControlClient(socketPath);
    const send = params => client.androidSnapshots(sessionId, containerId, virtualDevice, params);
    for (const size of [1, 2, 15, 31, 32, 33]) {
      for (const action of ['save', 'list', 'delete']) {
        const params = action === 'list' ? { action } : { action, name: 'S'.repeat(size) };
        const before = handled.length;
        if (params.name?.length > 32) {
          await assert.rejects(send(params), /snapshot_invalid/);
          assert.equal(handled.length, before);
          continue;
        }
        const { timeout } = await send(params);
        assert.equal(timeout, action === 'save' ? 130_000 : 55_000);
        assert.deepEqual(handled.slice(before), [params]);
      }
    }
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('reproducible command sequences preserve namespace, single-write and capacity invariants', async () => {
  for (let seed = 1; seed <= 6; seed++) {
    const { state, run } = fixture();
    const expected = new Set();
    let value = seed;
    for (let i = 0; i < 50; i++) {
      value = (Math.imul(value, 1664525) + 1013904223) >>> 0;
      const name = ['A', 'a', 's-1', 's_2', 'X'.repeat(32), '5', 'default_boot'][value % 7];
      const action = value % 4 === 1 ? 'delete' : 'save';
      const error = action === 'save'
        ? expected.has(name) ? /snapshot_exists/ : expected.size === 5 && /snapshot_limit/
        : !expected.has(name) && /snapshot_missing/;
      const before = state.mutations;
      if (error) await assert.rejects(run(action, name), error);
      else {
        assert.deepEqual(await run(action, name), { ok: true });
        if (action === 'save') expected.add(name);
        else expected.delete(name);
      }
      assert.equal(state.mutations - before, error ? 0 : 1);
      assert.ok(state.names.size <= 5);
      assert.deepEqual(await run('list'), { snapshots: [...expected].sort() });
    }
  }
});

test('reject untrusted input, inconsistent inventories, low space and changed bindings', async () => {
  const { state, run } = fixture();
  for (const params of [{}, { action: 'list', name: 's1' }, { action: 'load', name: 's1' },
    { action: 'delete' }, { action: 'save', name: 's1\nkill' }, { action: 'save', name: 's1', force: true }]) {
    assert.throws(() => validateControlRequest({ op: 'androidSnapshots', sessionId, containerId, virtualDevice, params }));
  }
  const { agent } = fixture();
  const request = { op: 'androidSnapshots', sessionId, containerId, virtualDevice, params: { action: 'list' } };
  await assert.rejects(agent.handle({ ...request, containerId: 'a'.repeat(64) }), /snapshot_unavailable/);
  await assert.rejects(agent.handle({ ...request, virtualDevice: { ...virtualDevice, ownerId: deviceId } }), /mount_mismatch/);
  state.free--;
  await assert.rejects(run('save', 's1'), /snapshot_space/);
  state.free++;
  state.writer.Config.Env.push('RDF_QUICK_BOOT=1');
  await assert.rejects(run('save', 's1'), /snapshot_space/);
  state.free += 3072 * 1024;
  state.extra = '1 rdf_s1 4G';
  await assert.rejects(run('save', 's1'), /snapshot_unconfirmed/);
  state.extra = '';
  state.mode = 'readonly';
  await assert.rejects(run('save', 's1'), /snapshot_unavailable/);
  assert.equal(state.mutations, 0);
  state.names.add('old');
  assert.deepEqual(await run('delete', 'old'), { ok: true });
});

test('KO, missing updates and lost acknowledgement never result in an automatic retry', async () => {
  for (const result of ['KO: cannot save\r\nOK\r\n', 'OK\r\n', '']) {
    const { state, run } = fixture();
    state.mutate = () => {
      if (result === '') { state.names.add('s1'); throw new Error('timeout'); }
      return result;
    };
    await assert.rejects(run('save', 's1'), /snapshot_unconfirmed|timeout/);
    assert.equal(state.mutations, 1);
    assert.deepEqual(await run('list'), { snapshots: result === '' ? ['s1'] : [] });
  }
});

test('a concurrent mutation cannot queue behind a save; shutdown waits for its result', async () => {
  const { state, run, agent } = fixture();
  const hold = Promise.withResolvers(), entered = Promise.withResolvers();
  let stopped = false;
  agent.stop = async () => { stopped = true; };
  state.mutate = async () => {
    entered.resolve();
    await hold.promise;
    state.names.add('s1');
    return 'OK\n';
  };
  const save = run('save', 's1');
  await entered.promise;
  await assert.rejects(run('save', 's2'), /snapshot_busy/);
  const stop = agent.handle({ op: 'stop', sessionId });
  assert.equal(stopped, false);
  hold.resolve();
  await save;
  await stop;
  assert.equal(stopped, true);
  assert.equal(agent.sessionLocks.size, 0);
});

test('a partial directory consumes quota but cannot hide or block healthy snapshots', async () => {
  for (const reportsPartial of [false, true]) {
    const { state, run } = fixture();
    state.names = new Set(['A', 'B', 'C', 'D']);
    state.diskRows = ['partial pending'];
    if (reportsPartial) state.extra = '10 rdf_pending 1G';
    assert.deepEqual(await run('list'), { snapshots: ['A', 'B', 'C', 'D'] });
    await assert.rejects(run('save', 'pending'), /snapshot_unconfirmed/);
    await assert.rejects(run('delete', 'pending'), /snapshot_missing/);
    await assert.rejects(run('save', 'E'), /snapshot_limit/);
    assert.equal(state.mutations, 0);
    assert.deepEqual(await run('delete', 'C'), { ok: true });
    assert.deepEqual(await run('save', 'E'), { ok: true });
    assert.deepEqual(await run('list'), { snapshots: ['A', 'B', 'D', 'E'] });
  }
});

test('partial save or incomplete deletion cannot be acknowledged or repeated', async () => {
  for (const action of ['save', 'delete']) {
    const { state, run } = fixture();
    state.names.add('good');
    if (action === 'delete') state.names.add('pending');
    state.mutate = () => {
      state.names.delete('pending');
      state.diskRows = ['partial pending'];
      if (action === 'save') state.extra = '5 rdf_pending 1G';
      return 'OK\n';
    };
    await assert.rejects(run(action, 'pending'), /snapshot_unconfirmed/);
    assert.deepEqual(await run('list'), { snapshots: ['good'] });
    await assert.rejects(run('save', 'pending'), /snapshot_unconfirmed/);
    assert.equal(state.mutations, 1);
  }
});

test('an unavailable console must not expose stale disk entries or mutate the disk', async () => {
  const { state, run } = fixture();
  state.names.add('good');
  state.diskRows = ['partial pending'];
  state.offline = true;
  await assert.rejects(run('list'), /emu-console-unavailable/);
  await assert.rejects(run('save', 'new'), /emu-console-unavailable/);
  await assert.rejects(run('delete', 'good'), /emu-console-unavailable/);
  assert.equal(state.mutations, 0);
  state.offline = false;
  assert.deepEqual(await run('list'), { snapshots: ['good'] });
});

test('only confirmed names expose optional physical byte counts, including zero', async () => {
  const { run, state } = fixture();
  state.names.add('A');
  state.names.add('B');
  state.diskRows = ['complete unseen 100'];
  for (const bytes of [0, 512, 2 ** 32, Number.MAX_SAFE_INTEGER]) {
    state.sizes = new Map([['A', bytes]]);
    assert.deepEqual(await run('list'), { snapshots: ['A', 'B'], snapshotSizes: { A: bytes } });
  }
});

const bash = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : '/bin/bash';

test('the actual AVD inventory script checks completion and detects a stale binding', { skip: !existsSync(bash) }, async t => {
  const { state, run } = fixture();
  await run('list');
  const root = mkdtempSync(join(tmpdir(), 'rdf-index-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const script = state.script.replaceAll('/rdf-data', '.').replaceAll('/android-home', '.');
  const execute = () => execFileSync(bash, ['-c', script], { cwd: root, encoding: 'utf8' }).trim().split(/\r?\n/);
  const dir = join(root, 'device', 'avd', 'rdf.avd', 'snapshots', 'rdf_S1-abc');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'snapshot.pb'), 'metadata');
  assert.deepEqual(execute().slice(1), ['writable', 'partial S1-abc']);
  writeFileSync(join(dir, 'ram.img'), '');
  assert.deepEqual(execute().slice(1), ['writable', 'partial S1-abc']);
  const unfinished = join(dir, '..', 'rdf_Z2');
  mkdirSync(unfinished);
  writeFileSync(join(unfinished, 'ram.bin'), 'memory');
  writeFileSync(join(dir, 'ram.img'), 'mapped');
  assert.deepEqual(execute().slice(1), ['writable', 'partial S1-abc', 'partial Z2']);
  rmSync(join(dir, 'ram.img'));
  writeFileSync(join(dir, 'ram.bin'), '');
  assert.deepEqual(execute().slice(1), ['writable', 'partial S1-abc', 'partial Z2']);
  writeFileSync(join(dir, 'ram.bin'), 'memory');
  assert.deepEqual(execute().slice(1), ['writable', 'partial S1-abc', 'partial Z2']);
  writeFileSync(join(dir, 'textures.bin'), 'textures');
  writeFileSync(join(dir, 'ram.img.dirty'), '');
  assert.equal(execute()[2], 'partial S1-abc');
  rmSync(join(dir, 'ram.img.dirty'));
  const [free, ...rows] = execute();
  assert.ok(Number(free) > 0);
  if (process.platform !== 'win32' && existsSync('/usr/bin/timeout')) {
    const measured = execFileSync(bash, ['-c', script, 'rdf-index', '1'], { cwd: root, encoding: 'utf8' });
    assert.match(measured, /complete S1-abc [0-9]+\n/);
  }
  assert.deepEqual(rows, ['writable', 'complete S1-abc', 'partial Z2']);
  writeFileSync(join(root, '.rdf-snapshot-readonly'), '');
  assert.deepEqual(execute().slice(1), ['readonly', 'complete S1-abc', 'partial Z2']);
  if (process.platform !== 'win32') {
    symlinkSync(join(dir, 'ram.bin'), join(dir, 'ram.img'));
    assert.equal(execute()[2], 'partial S1-abc');
    rmSync(join(dir, 'ram.img'));
    symlinkSync(dir, join(dir, '..', 'rdf_link'));
    symlinkSync(join(dir, 'snapshot.pb'), join(unfinished, 'snapshot.pb'));
    assert.deepEqual(execute().slice(2), ['complete S1-abc', 'partial Z2', 'partial link']);
  }
});
