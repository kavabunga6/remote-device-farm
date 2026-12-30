import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { DockerClient } from './docker.mjs';
import { FRAME_CAPACITY, FrameStore, verifyFrameMount } from './frame-store.mjs';

const root = '/run/rdf-frames';
const sid = '3b852944-c845-4d05-bd16-ff50607a9aa0';
const fileName = id => 'rdf-' + id + '.rgba';
const filePath = id => root + '/' + fileName(id);
const pool = 'farm_agent_frames';
const project = 'com.docker.compose.project';
const labels = { [project]: 'farm', 'remote-device-farm.frames': 'v1' };

function fixture() {
  const files = new Map(), live = new Set();
  const volume = { Name: pool, Scope: 'local', Driver: 'local', Labels: { ...labels },
    Options: { type: 'tmpfs', device: 'tmpfs', o: 'size=128m,mode=0755,noexec,nodev,nosuid' } };
  const shared = { Type: 'volume', Destination: root, Name: pool };
  const control = { Mounts: [{ ...shared, RW: true }], Config: { Labels: { ...labels } } };
  const io = { Mounts: [{ ...shared, RW: false }] };
  const docker = {
    apiPrefix: '/v1.45',
    inspect: async id => id === 'control' ? control : io,
    request: async (method, path) => {
      assert.equal(method, 'GET');
      assert.equal(path, '/volumes/' + pool);
      return volume;
    },
    listManaged: async (agent, id) => live.has(id) ? [{ Id: 'still-live' }] : [],
  };
  const fs = {
    statfs: async () => ({ type: 0x01021994, bavail: 5625, bsize: 4096 }),
    lstat: async path => {
      if (path === root) return { uid: 0, mode: 0o755, isDirectory: () => true };
      if (!files.has(path)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return files.get(path);
    },
    open: async (path, flags, mode) => {
      assert.equal(flags, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW);
      assert.equal(mode, 0o600);
      if (files.has(path)) throw new Error('EEXIST');
      const stat = { size: 0, blocks: 0, uid: 0, gid: 10001, nlink: 1, mode, isFile: () => true };
      files.set(path, stat);
      return {
        async writeFile(b) {
          fs.beforeWrite?.(stat);
          stat.size += b.length;
          stat.blocks = Math.floor(stat.size / 512);
        },
        stat: async () => stat,
        chmod: async mode => { stat.mode = mode; },
        close: async () => { stat.closed = true; },
      };
    },
    unlink: async path => { assert.equal(files.get(path)?.closed, true); assert.ok(files.delete(path)); },
  };
  return { files, fs, docker, volume, control, io, live, store: new FrameStore(docker, 'control', fs) };
}

function mounted(mount) {
  return { HostConfig: { Mounts: [structuredClone(mount)] },
    Mounts: [{ Type: 'volume', Destination: '/tmp/rdf-frame', RW: true, Name: pool }] };
}

test('capture pool is opt-in and its path and size agree with the native helper', async () => {
  assert.equal(new DockerClient('/unused').frames, null);
  const native = await readFile(new URL('../nvenc/frame-file.h', import.meta.url), 'utf8');
  assert.match(native, /frameCapacity = 2400u \* 2400 \* 4;/);
  const valid = fixture();
  const mount = await valid.store.prepare(sid, 'io');
  assert.equal(mount.Target, '/tmp/rdf-frame');
  assert.ok(native.includes('frameUri = "file://' + mount.Target + '"'));
  await valid.store.remove(sid, 'node');
  assert.equal(FRAME_CAPACITY, 2400 * 2400 * 4);
  const { store, files } = fixture();
  for (const id of [null, 17, [sid], '', '../' + sid, sid + '/', sid.toUpperCase(), sid.slice(1), sid + '\n']) {
    assert.equal(await store.prepare(id, 'io'), null);
    await store.remove(id, 'node');
  }
  assert.equal(files.size, 0);
});

test('conflicting tmpfs directories fall back before allocation and unrelated paths still map', async () => {
  for (const prefix of ['/tmp/', '/tmp/./']) {
    for (const suffix of ['', '/child', '/.', '/child/dir', '-other', '.tmp']) {
      const { store, files } = fixture();
      const path = prefix + 'rdf-frame' + suffix;
      const frame = await store.prepare(sid, 'io', undefined, { '/tmp': 'rw', [path]: 'rw' });
      const collision = !suffix || suffix.startsWith('/');
      assert.equal(!!frame, !collision, path);
      assert.equal(files.size, collision ? 0 : 1);
      await store.remove(sid, 'node');
    }
  }
});

test('missing, old, writable or untrusted mounts cannot select shared capture', async () => {
  for (const change of [
    f => { f.docker.apiPrefix = '/v1.44'; },
    f => { f.docker.apiPrefix = null; },
    f => { f.control.Mounts[0].RW = false; },
    f => { f.io.Mounts[0].RW = true; },
    f => { f.io.Mounts[0].Name = 'other_agent_frames'; },
    f => { f.control.Mounts[0].Type = 'bind'; },
    f => { f.io.Mounts = []; },
    f => { f.volume.Labels[project] = 'other'; },
    f => { f.volume.Options.o = 'size=128m'; },
    f => { f.volume.Options.type = 'ext4'; },
    f => { f.fs.statfs = async () => ({ type: 0x01021994, bavail: 5624, bsize: 4096 }); },
    f => { f.fs.lstat = async () => ({ uid: 0, mode: 0o777, isDirectory: () => true }); },
    f => { f.fs.beforeWrite = stat => { if (stat.size > 0) throw new Error('ENOSPC'); }; },
  ]) {
    const f = fixture();
    change(f);
    assert.equal(await f.store.prepare(sid, 'io'), null);
    assert.equal(f.files.size, 0);
  }
  const f = fixture();
  const abort = new AbortController();
  f.fs.beforeWrite = () => abort.abort();
  await assert.rejects(f.store.prepare(sid, 'io', abort.signal), { name: 'AbortError' });
  assert.equal(f.files.size, 0);
});

test('cancellation interrupts a pending Docker lookup and cleanup never crosses volume identity', async () => {
  const f = fixture();
  const abort = new AbortController();
  const inspect = f.docker.inspect;
  f.docker.inspect = async (id, options) => {
    if (id === 'io') {
      abort.abort();
      options.signal.throwIfAborted();
    }
    return inspect(id);
  };
  await assert.rejects(f.store.prepare(sid, 'io', abort.signal), { name: 'AbortError' });
  assert.equal(f.files.size, 0);
  f.docker.inspect = inspect;
  assert.ok(await f.store.prepare(sid, 'io'));
  f.volume.Labels[project] = 'foreign';
  await f.store.remove(sid, 'node');
  assert.equal(f.files.size, 1);
  f.volume.Labels[project] = 'farm';
  f.io.Mounts = [];
  f.fs.statfs = async () => ({ type: 0x01021994, bavail: 0, bsize: 4096 });
  f.files.get(filePath(sid)).size = 32;
  await f.store.remove(sid, 'node');
  assert.equal(f.files.size, 0);
});

test('randomized reservations, stops and retries never release a live or adjacent frame', async () => {
  const { store, files, live } = fixture();
  let seed = 0x2d0b;
  const rand = n => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 12) % n;
  const ids = Array.from({ length: 9 }, (_, i) => sid.slice(0, -1) + i);
  const expected = new Set();
  for (let step = 0; step < 300; ++step) {
    const id = ids[rand(ids.length)];
    const op = rand(5);
    if (!expected.has(id) && op < 3) {
      const mount = await store.prepare(id, 'io');
      assert.deepEqual(mount, { Type: 'volume', Source: pool, Target: '/tmp/rdf-frame',
        VolumeOptions: { NoCopy: true, Subpath: fileName(id) } });
      verifyFrameMount(mounted(mount), mount);
      expected.add(id);
    } else if (op === 1) live.add(id);
    else if (op === 2) live.delete(id);
    else if (live.has(id)) await assert.rejects(store.remove(id, 'node'), /capture buffer/);
    else { await store.remove(id, 'node'); expected.delete(id); }
    assert.equal(files.size, expected.size);
    for (const leased of expected) {
      const stat = files.get(filePath(leased));
      assert.equal(stat.size, FRAME_CAPACITY);
      assert.equal(stat.mode, 0o640);
      assert.equal(stat.closed, true);
    }
  }
  live.clear();
  for (const id of ids) await store.remove(id, 'node');
  assert.equal(files.size, 0);
  const attempts = await Promise.all([store.prepare(sid, 'io'), store.prepare(sid, 'io')]);
  assert.equal(attempts.filter(Boolean).length, 1);
  assert.equal(files.get(filePath(sid)).size, FRAME_CAPACITY);
  await store.remove(sid, 'node');
});

test('an ignored subpath or a second exposure aborts before Docker start and cleans up', async () => {
  for (const mutate of [null,
    detail => { delete detail.HostConfig.Mounts[0].VolumeOptions.Subpath; },
    detail => { detail.HostConfig.Mounts[0].VolumeOptions.Subpath = 'other'; },
    detail => { detail.HostConfig.Mounts[0].Target = '/rdf-frame'; },
    detail => { detail.Mounts[0].Destination = '/rdf-frame'; },
    detail => { detail.Mounts.push({ Name: 'other', Destination: '/tmp/rdf-frame' }); },
    detail => { detail.Mounts.push({ Name: pool, Destination: '/all' }); },
    detail => { detail.Mounts[0].RW = false; },
  ]) {
    const { store, files } = fixture();
    const docker = new DockerClient('/unused');
    let body, started = false, removed = false;
    docker.frames = store;
    docker.ensureSessionNetworks = async () => ({ management: 'm', egress: 'e' });
    docker.request = async (method, path, config) => {
      if (path.startsWith('/images/')) return { Config: { Labels: { 'remote-device-farm.contract': 'emulator-v1' } } };
      if (path.startsWith('/containers/create')) { body = config; return { Id: 'container' }; }
      if (path.endsWith('/start')) started = true;
      return {};
    };
    docker.inspect = async () => {
      const detail = mounted(body.HostConfig.Mounts.find(m => m.Target === '/tmp/rdf-frame'));
      mutate?.(detail);
      return detail;
    };
    docker.captureDiagnostics = async () => {};
    docker.removeManaged = async () => { removed = true; };
    docker.removeSessionNetworks = async () => store.remove(sid, 'node');
    const start = docker.createEmulator({ sessionId: sid, agentId: 'node', selfContainerId: 'io', adbPublicKey: 'KEY\n',
      profile: { image: 'rdf-emulator:34-google_apis-x86_64', cpu: 4, memoryMb: 6144, guestMemoryMb: 4096,
        guestCores: 2, diskGb: 8, emulatorParams: '', containerEnv: {}, dockerOptions: {},
        gpuMode: 'nvidia', gpuBackend: 'cuda' } });
    if (mutate) {
      await assert.rejects(start, /isolated capture buffer/);
      assert.ok(removed && !started);
      assert.equal(files.size, 0);
    } else {
      assert.equal((await start).frameMapped, true);
      assert.ok(started && !removed);
      assert.equal(files.size, 1);
    }
  }
});
