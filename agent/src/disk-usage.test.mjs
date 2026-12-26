import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, lstatSync, writeFileSync, rmSync, linkSync, truncateSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AgentControl } from './agent-control.mjs';
import { allocatedSpace } from './disk-usage-reader.mjs';
import { recoverDiskReaders } from './disk-reader.mjs';
import { deleteDisk, prepareDisk } from './virtual-disk.mjs';
import { validateControlRequest } from './control-ipc.mjs';

const virtualDevice = {
  id: '47197501-3ef0-4dc8-9840-b722caf102aa', ownerId: '81877748-13e7-48d0-bcb0-34b0234258c4',
  imageDigest: 'sha256:' + 'a'.repeat(64),
};
const agentId = 'node-1';
const request = { op: 'virtualDeviceUsage', virtualDevice };
const image = 'sha256:' + 'b'.repeat(64);
const holder = 'c'.repeat(64);
const name = 'rdf-avd-' + virtualDevice.id;
const marker = 'remote-device-farm.disk-usage-reader';

test('seeded allocations count blocks once, including hard links and Quick Boot', t => {
  const temp = mkdtempSync(join(tmpdir(), 'rdf-space-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const root = join(temp, 'volume');
  const snapshots = join(root, 'device', 'avd', 'rdf.avd', 'snapshots');
  mkdirSync(snapshots, { recursive: true });
  assert.equal(allocatedSpace(root).snapshotBytes, 0);
  const sparse = join(root, 'sparse');
  writeFileSync(sparse, 'marker');
  // POSIX truncate creates holes. NTFS files are not sparse by default.
  if (process.platform !== 'win32') truncateSync(sparse, 1 << 29);
  linkSync(sparse, join(root, 'another-name'));
  const other = join(temp, 'outside');
  mkdirSync(other);
  writeFileSync(join(other, 'secret'), Buffer.alloc(65536));
  symlinkSync(other, join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  const bytes = p => Number(lstatSync(p, { bigint: true }).blocks * 512n);
  const base = allocatedSpace(root).usedBytes - bytes(snapshots);
  assert.ok(base < 65536);
  const names = ['default_boot', 'rdf_A', 'rdf_B', 'rdf_3'];
  let seed = 41;
  for (let i = 0; i < 50; i++) {
    seed = (1664525 * seed + 1013904223) >>> 0;
    const dir = join(snapshots, names[seed % names.length]);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'ram.bin'), Buffer.alloc(seed % 8193));
    const measured = allocatedSpace(root);
    const expected = names.map(k => join(snapshots, k)).map(p =>
      lstatSync(p, { throwIfNoEntry: false }) ? bytes(p) + bytes(join(p, 'ram.bin')) : 0);
    assert.equal(measured.quickBootBytes, expected[0]);
    assert.equal(measured.snapshotBytes, expected.reduce((sum, n) => sum + n, 0));
    assert.equal(measured.usedBytes, base + bytes(snapshots) + measured.snapshotBytes);
    for (const entry of measured.snapshots) assert.equal(entry.usedBytes, expected[names.indexOf('rdf_' + entry.name)]);
  }
});

function fixture() {
  const config = { agentId, selfContainerId: 'control', slots: 1 };
  const labels = {
    'remote-device-farm.managed': 'true', 'remote-device-farm.agent': agentId, 'remote-device-farm.role': 'avd-v1',
    'remote-device-farm.virtual-device': virtualDevice.id, 'remote-device-farm.owner': virtualDevice.ownerId,
    'remote-device-farm.image-digest': virtualDevice.imageDigest,
  };
  const state = { labels, calls: [], self: image };
  const docker = {
    async inspect(id) {
      if (id === 'control') return { Image: state.self, Config: { Labels: { [marker]: '1' } } };
      assert.equal(id, holder);
      return { Id: id, Image: image, Name: '/rdf-usage-' + name, Config: state.body,
        HostConfig: state.body.HostConfig,
        Mounts: [{ Name: name, Type: 'volume', Destination: '/disk', RW: Boolean(state.write) }] };
    },
    async request(method, path, body) {
      state.calls.push([method, path]);
      if (path === '/volumes/' + name) {
        if (state.deleted) throw Object.assign(new Error('missing'), { statusCode: 404 });
        if (method === 'DELETE') state.deleted = true;
        return { Name: name, Scope: 'local', Driver: 'local', Labels: labels };
      }
      if (path.startsWith('/containers/json?')) {
        return state.busy ? [{ Id: 'other' }] : state.body ? [{ Id: holder, Labels: state.body.Labels }] : [];
      }
      if (path === '/containers/create?name=rdf-usage-' + name) {
        state.body = body;
        if (state.onCreate) await state.onCreate();
        return { Id: holder };
      }
      if (path === '/containers/' + holder + '/start') { state.started = true; return; }
      if (path === '/containers/' + holder + '/wait?condition=not-running') return { StatusCode: state.exit ?? 0 };
      if (method === 'DELETE' && path === '/containers/' + holder + '?force=true&v=false') {
        if (state.deleteFailures > 0) { state.deleteFailures--; throw new Error('timeout'); }
        state.removed = state.body;
        if (state.racingWriter) state.busy = true;
        state.body = undefined;
        return;
      }
      throw new Error('unexpected Docker operation ' + method + ' ' + path);
    },
    async requestRaw() { return Buffer.from('{"usedBytes":8192,"snapshotBytes":0,"quickBootBytes":0,"snapshots":[]}'); },
  };
  return { state, control: new AgentControl(config, docker) };
}

test('reader restricts volume, image, capabilities, host and return data, with no side effects on failure', async () => {
  for (const bad of [null, 'missing', { ...virtualDevice, id: '..' }]) {
    assert.throws(() => validateControlRequest({ ...request, virtualDevice: bad }));
  }
  assert.throws(() => validateControlRequest({ ...request, path: '/' }));
  for (const fault of ['', 'image', 'owner', 'agent', 'role', 'image-digest', 'busy', 'writable', 'error']) {
    const { state, control } = fixture();
    if (fault === 'image') state.self = 'untrusted:latest';
    else if (fault === 'busy') state.busy = true;
    else if (fault === 'writable') state.write = true;
    else if (fault === 'error') state.exit = 1;
    else if (fault) state.labels['remote-device-farm.' + fault] = 'other';
    if (fault) await assert.rejects(control.handle(request));
    else assert.equal((await control.handle(request)).storage.usedBytes, 8192);
    assert.equal(state.body, undefined);
    assert.equal(Boolean(state.started), ['', 'error'].includes(fault));
    assert.equal(control.diskReader, null);
    if (!state.removed) continue;
    assert.equal(state.removed.Image, image);
    const host = state.removed.HostConfig;
    assert.deepEqual(host.CapDrop, ['ALL']);
    assert.equal(host.NetworkMode, 'none');
    assert.equal(host.ReadonlyRootfs, true);
    assert.deepEqual(host.Mounts, [{ Type: 'volume', Source: name, Target: '/disk', ReadOnly: true, VolumeOptions: { NoCopy: true } }]);
    // Recover a reader left by a dead control process.
    state.body = state.removed;
    state.write = false;
    await recoverDiskReaders(control.docker, agentId);
    assert.equal(state.body, undefined);
  }
});

test('lost create acknowledgement is reconciled by label and ID without deleting a volume', async () => {
  const { state, control } = fixture();
  state.onCreate = () => { throw new Error('timeout'); };
  await assert.rejects(control.handle(request), /timeout/);
  assert.equal(state.body, undefined);
  assert.ok(state.removed);
  assert.equal(state.calls.filter(([method]) => method === 'DELETE').length, 1);
});

test('a concurrent writer preempts a reader and only enters after cleanup', async () => {
  const { state, control } = fixture();
  const started = Promise.withResolvers(), proceed = Promise.withResolvers();
  state.onCreate = () => { started.resolve(); return proceed.promise; };
  const reading = control.handle(request);
  await started.promise;
  await assert.rejects(control.handle(request), /busy/);
  const writing = control.withDisk(virtualDevice, () => {
    assert.equal(state.body, undefined);
    assert.ok(state.removed);
  });
  proceed.resolve();
  await Promise.all([writing, assert.rejects(reading)]);
  assert.equal(control.busyDisks.size, 0);
});

const deviceImage = {
  Id: image, RepoDigests: ['rdf-emulator@' + virtualDevice.imageDigest],
  Config: { Labels: { 'remote-device-farm.contract': 'emulator-v1', 'remote-device-farm.persistence': 'avd-v1' } },
};

function afterCrash(control, op) {
  if (op === 'delete') return deleteDisk(control.docker, agentId, { virtualDevice, confirmId: virtualDevice.id });
  return prepareDisk(control.docker, agentId,
    { image: deviceImage.RepoDigests[0], virtualDevice: { ...virtualDevice, requireExisting: true } },
    deviceImage, { HostConfig: {}, Env: [], Labels: {} });
}

async function delayedReader(failure) {
  const { state, control } = fixture();
  if (failure === 'lost-create') {
    // The creation finishes after the first recovery GET returned no matches.
    let pending;
    state.onCreate = () => {
      pending = state.body;
      state.body = undefined;
      throw new Error('timeout');
    };
    await assert.rejects(control.handle(request), /timeout/);
    state.body = pending;
  } else {
    state.deleteFailures = 2;
    await assert.rejects(control.handle(request), /timeout/);
  }
  assert.ok(state.body);
  state.calls.length = 0;
  return { state, control };
}

test('only the targeted orphan is removed, with one holder recheck on writer start and disk deletion', async () => {
  for (const failure of ['lost-create', 'lost-cleanup']) for (const op of ['start', 'delete']) {
    const { state, control } = await delayedReader(failure);
    const result = await afterCrash(control, op);
    assert.ok(op === 'delete' ? result.deleted : result.existing);
    assert.equal(state.body, undefined);
    const lists = state.calls.filter(([, path]) => path.startsWith('/containers/json?'));
    assert.equal(lists.length, 2);
    assert.ok(lists.every(([, path]) => decodeURIComponent(path).includes('"volume":["' + name + '"]')));
    assert.equal(state.calls.filter(([method, path]) => method === 'DELETE' && path.includes(holder)).length, 1);
    assert.equal(Boolean(state.deleted), op === 'delete');
  }
});

test('unexpected holders and stale labels cannot authorize removal, including a race after cleanup', async () => {
  for (const op of ['start', 'delete']) {
    for (const kind of ['foreign', 'disk', 'agent', 'writable', 'command', 'race']) {
      const { state, control } = await delayedReader('lost-create');
      if (kind === 'foreign') state.busy = true;
      if (kind === 'disk') state.body.Labels[marker] = name.slice(0, -1) + 'b';
      if (kind === 'agent') state.body.Labels['remote-device-farm.agent'] = 'another';
      if (kind === 'writable') state.write = true;
      if (kind === 'command') state.body.Cmd = ['other'];
      if (kind === 'race') state.racingWriter = true;
      await assert.rejects(afterCrash(control, op), /virtual_device_disk_busy/);
      assert.equal(state.calls.filter(([method]) => method === 'DELETE').length, kind === 'race' ? 1 : 0);
      assert.equal(state.deleted, undefined);
    }
  }
});

test('startup without any supported reader does not require the reader image or alter other containers', async () => {
  const { control, state } = fixture();
  state.self = null;
  await recoverDiskReaders(control.docker, agentId);
  state.busy = true;
  await recoverDiskReaders(control.docker, agentId);
  assert.ok(state.calls.every(([method, path]) => method === 'GET' && path.startsWith('/containers/json?')));
});
