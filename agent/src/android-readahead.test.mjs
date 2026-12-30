import test, { after } from 'node:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { AgentControl, loadControlConfig } from './agent-control.mjs';
import { eligibleImage, readAndroidImage } from './android-readahead.mjs';

const repository = 'farm.example.test:5000/rdf-emulator';
const digest = 'sha256:' + 'a'.repeat(64);
const image = repository + '@' + digest;
const imageId = 'sha256:' + 'b'.repeat(64);
const identityLabel = 'remote-device-farm.image-check';
const metadata = { Id: imageId, RepoDigests: [image], Config: { Labels: {
  'remote-device-farm.contract': 'emulator-v1', 'remote-device-farm.persistence': 'avd-v1',
  'remote-device-farm.system-image': 'system-images;android-37;google_apis;x86_64',
} } };
// Keep both the image cache and the build ledger outside the agent's real state.
const stateDir = mkdtempSync(join(tmpdir(), 'rdf-readahead-'));
after(() => rmSync(stateDir, { recursive: true, force: true }));
const config = loadControlConfig({ AGENT_IMAGE_BUILD_STATE_DIR: stateDir,
  AGENT_ID: 'node1', AGENT_SLOTS: '2', AGENT_ANDROID_READ_AHEAD: '1',
  AGENT_SERVER_URL: 'https://farm.example.test:5000', AGENT_IO_CONTAINER_ID: 'io-container' });

// Only Docker and the host are simulated. Exercise real admission, preemption,
// ownership checks and the post-delete inspection, including lost responses.
function fixture({ step, readAhead = true, result = { StatusCode: 0 } } = {}) {
  const events = [], inspections = [], bodies = [];
  let name, container;
  const host = { slots: 2, cpuCores: 8, memoryTotalMb: 16384, memoryAvailableMb: 14000 };
  const docker = {
    async ensureImage() { events.push('pull'); },
    async listManaged() { return []; },
    async createEmulator() { events.push('launch'); return { containerId: 'session-container', name: 'rdf-session' }; },
    async inspect(id) {
      inspections.push(id);
      if (!container) throw new Error('No such container');
      assert.ok(id === name || id === container.Id);
      return container;
    },
    async request(method, path, body, options = {}) {
      if (method === 'GET' && path === '/images/' + encodeURIComponent(image) + '/json') return metadata;
      if (method === 'POST' && path.startsWith('/containers/create?name=')) {
        assert.equal(container, undefined);
        name = path.split('=')[1];
        bodies.push(body);
        container = { Id: 'reader-id', Config: { Labels: { ...body.Labels } } };
        events.push('create');
        await step?.('create', options, container);
        return { Id: container.Id };
      }
      if (method === 'POST' && ['/containers/reader-id/start', '/containers/reader-id/wait'].includes(path)) {
        const action = path.split('/').at(-1);
        events.push(action);
        await step?.(action, options, container);
        options.signal?.throwIfAborted();
        return action === 'wait' ? result : {};
      }
      assert.equal(method, 'DELETE');
      assert.equal(path, '/containers/reader-id?force=1&v=1');
      events.push('delete');
      await step?.('delete', options, container);
      container = undefined;
    },
  };
  const control = new AgentControl({ ...config, readAhead }, docker);
  control.capacity = async () => ({ host, occupied: [] });
  control.hostInfo = async () => ({ kvm: true });
  control.cache.touch = async () => { events.push('touch'); };
  return { control, host, docker, events, inspections, bodies };
}

test('read-ahead is opt-in and accepts only a pinned farm repository, AVD contract and immutable image without volumes', async () => {
  for (const value of [undefined, '', '0', 'true', '1']) {
    const { readAhead } = loadControlConfig({ AGENT_ID: 'node1', AGENT_SLOTS: '1', AGENT_ANDROID_READ_AHEAD: value });
    assert.equal(readAhead, value === '1');
  }
  const { control, events } = fixture({ readAhead: false });
  assert.equal((await control.prewarmImage(image)).ready, true);
  assert.deepEqual(events, ['pull', 'touch']);

  const eligible = (ref, data = metadata) => eligibleImage(ref, config.trustedPrefixes, data);
  for (const suffix of ['', ':android-36.1', ':android-37', '-copy', '/child']) {
    for (const length of [0, 63, 64, 65]) {
      const hash = 'sha256:' + 'a'.repeat(length);
      assert.equal(eligible(repository + suffix + '@' + hash), length === 64 && (!suffix || suffix.startsWith(':')));
      assert.equal(eligible(image, { ...metadata, Id: hash }), length === 64);
    }
  }
  for (const ref of [repository + ':latest', image.replace('farm.', 'other.'), image.replace(digest, digest.toUpperCase())]) {
    assert.equal(eligible(ref), false);
  }
  for (const key of ['remote-device-farm.contract', 'remote-device-farm.persistence']) {
    const changed = structuredClone(metadata);
    delete changed.Config.Labels[key];
    assert.equal(eligible(image, changed), false);
  }
  const volume = structuredClone(metadata);
  volume.Config.Volumes = { '/rdf-data': {} };
  assert.equal(eligible(image, volume), false);
});

test('the helper runs only bounded SDK reads, with no devices, network, guest credentials or volumes', async () => {
  const { control, events, bodies, inspections } = fixture();
  const auth = { username: 'test', password: 'registry-pull-only', serveraddress: 'farm.example.test:5000' };
  assert.deepEqual(await control.prewarmImage(image, auth), { image, ready: true });
  assert.deepEqual(events, ['pull', 'touch', 'create', 'start', 'wait', 'delete']);
  assert.deepEqual(inspections, ['reader-id', 'reader-id']);
  const [body] = bodies;
  assert.equal(body.Image, imageId);
  assert.equal(body.User, '65534:65534');
  assert.deepEqual(body.Env, ['NVIDIA_VISIBLE_DEVICES=void']);
  assert.deepEqual(body.Healthcheck.Test, ['NONE']);
  assert.deepEqual(body.Entrypoint, ['/usr/bin/timeout']);
  assert.deepEqual(body.Cmd.slice(0, -1), ['-k', '3s', '180s', '/bin/sh', '-c']);
  assert.match(body.Cmd.at(-1), /system\.img\.qcow2/);
  assert.match(body.Cmd.at(-1), /head -c 5368709120/);
  assert.doesNotMatch(JSON.stringify(body), /registry-pull-only|ADBKEY|\/rdf-data|\/android-home|\/dev\/kvm/);
  assert.match(body.Labels[identityLabel], /^[0-9a-f-]{36}$/);
  assert.equal(body.Labels['remote-device-farm.managed'], 'true');
  assert.equal(body.Labels['remote-device-farm.read-ahead'], 'true');
  assert.equal(body.Labels['remote-device-farm.session'], undefined);
  const host = body.HostConfig;
  assert.equal(host.NetworkMode, 'none');
  assert.equal(host.ReadonlyRootfs, true);
  assert.deepEqual(host.CapDrop, ['ALL']);
  assert.deepEqual(host.SecurityOpt, ['no-new-privileges:true']);
  assert.equal(host.Memory, 6144 * 1048576);
  assert.equal(host.MemorySwap, host.Memory);
  assert.equal(host.NanoCpus, 1e9);
  assert.equal(host.PidsLimit, 20);
  assert.equal(host.LogConfig.Type, 'none');
  for (const key of ['Privileged', 'Binds', 'Mounts', 'Devices', 'DeviceRequests', 'PortBindings', 'VolumesFrom', 'CapAdd']) {
    assert.ok(!host[key], key);
  }
});

const shell = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : '/bin/sh';

test('SDK read-ahead selects at most one executable, preferring headless and skipping unsafe files', { skip: !existsSync(shell) }, async () => {
  const { control, bodies } = fixture();
  await control.prewarmImage(image);
  // Exercise the real shell selection against synthetic files. Intercept head to
  // record byte limits and paths; no emulator or SDK executable is launched.
  const script = `exec 3>&1
head() { echo "$2 $3" >&3; }
for sdk in "$@"; do
  (
    cd "$sdk" || exit 1
${bodies[0].Cmd.at(-1).replaceAll('/opt/android', '.')}
  ) || exit 1
done`;
  const qemu = './emulator/qemu/linux-x86_64/qemu-system-x86_64';
  const system = './system-images/platform/tag/abi/system.img';
  const directories = [], expected = [];
  const kinds = ['missing', 'valid', 'empty', 'directory'];
  if (process.platform !== 'win32') kinds.push('symlink', 'nonexec');
  for (const headless of kinds) for (const legacy of kinds) {
    const directory = 'sdk-' + headless + '-' + legacy;
    directories.push(directory);
    const cwd = join(stateDir, directory);
    mkdirSync(join(cwd, 'emulator/qemu/linux-x86_64'), { recursive: true });
    mkdirSync(join(cwd, 'system-images/platform/tag/abi'), { recursive: true });
    writeFileSync(join(cwd, system), 'test', { mode: 0o755 });
    for (const [file, kind] of [[qemu + '-headless', headless], [qemu, legacy]]) {
      const path = join(cwd, file);
      if (kind === 'directory') mkdirSync(path);
      else if (kind === 'symlink') symlinkSync(join(cwd, system), path);
      else if (kind !== 'missing') writeFileSync(path, kind === 'empty' ? '' : '#!/bin/sh\nexit 1\n', { mode: kind === 'nonexec' ? 0o644 : 0o755 });
    }
    const selected = headless === 'valid' ? qemu + '-headless' : legacy === 'valid' ? qemu : null;
    if (selected) expected.push('268435456 ' + selected);
    expected.push('5368709120 ' + system);
  }
  const reads = execFileSync(shell, ['-c', script, 'test', ...directories], { cwd: stateDir, encoding: 'utf8', timeout: 10000 });
  assert.deepEqual(reads.trim().split(/\r?\n/), expected);
});

test('admission preserves at least 2 GiB and 20% of host RAM, rounding fractional MiB up', async () => {
  const { control, host, bodies } = fixture();
  for (const total of [8191, 8192, 10239, 10240, 10241, 16384, 32768, 65536]) {
    host.memoryTotalMb = total;
    const min = 6144 + Math.max(2048, Math.ceil(total / 5));
    for (const available of [0, min - 1, min, min + 1, total, undefined]) {
      host.memoryAvailableMb = Math.min(available, total);
      const before = bodies.length;
      await control.prewarmImage(image);
      assert.equal(bodies.length - before, Number(host.memoryAvailableMb >= min), JSON.stringify(host));
      assert.equal(control.imageCheckFlight, null);
      assert.equal(control.imageCheckController, null);
      assert.equal(control.cachePulls, 0);
    }
  }
  assert.equal(new Set(bodies.map(body => body.Labels[identityLabel])).size, bodies.length);
});

test('a busy node, unconfirmed cleanup or a user arriving during capacity sampling skips only the optional read', async () => {
  for (const busy of ['occupied', 'preparing', 'arriving', 'validator', 'cleanup', 'builder']) {
    const { control, host, events } = fixture();
    if (busy === 'preparing') control.preparing.set('session-id', new AbortController());
    if (busy === 'builder') control.images.builder.active = 'active-builder';
    if (busy === 'cleanup') control.imageCheckCleanupError = new Error('cleanup pending');
    if (busy === 'validator') {
      control.imageCheckController = new AbortController();
      control.imageCheckFlight = Promise.resolve();
    }
    const original = control.imageCheckController;
    control.capacity = async () => {
      if (busy === 'arriving') control.preparing.set('session-id', new AbortController());
      return { host, occupied: busy === 'occupied' ? [{}] : [] };
    };
    assert.deepEqual(await control.prewarmImage(image), { image, ready: true });
    assert.deepEqual(events, ['pull', 'touch'], busy);
    assert.equal(control.imageCheckController, original);
  }
});

test('each interrupted Docker stage releases the exact helper, even if the create response was lost', async () => {
  for (const action of ['create', 'start', 'wait']) {
    for (const mode of ['failure', 'cancel']) {
      const abort = new AbortController();
      const { control, events, inspections, bodies } = fixture({ step(stage, options) {
        if (stage !== action) return;
        if (mode === 'failure') throw new Error('Docker unavailable');
        if (action === 'create') assert.equal(options.signal, undefined);
        abort.abort(new Error('cancelled'));
      } });
      await assert.rejects(control.prewarmImage(image, null, { signal: abort.signal }),
        mode === 'failure' ? /Docker unavailable/ : /cancelled/);
      const steps = ['pull', 'touch', 'create', 'start', 'wait'];
      assert.deepEqual(events, [...steps.slice(0, steps.indexOf(action) + 1), 'delete']);
      const lost = action === 'create' && mode === 'failure';
      assert.deepEqual(inspections, [lost ? 'rdf-read-ahead-' + bodies[0].Labels[identityLabel] : 'reader-id', 'reader-id']);
      assert.equal(control.imageCheckFlight, null);
      assert.equal(control.imageCheckController, null);
      assert.equal(control.cachePulls, 0);
    }
  }
  const { control, docker, events } = fixture();
  await assert.rejects(readAndroidImage(docker, control.imageValidator, imageId, AbortSignal.abort()), { name: 'AbortError' });
  assert.deepEqual(events, []);
});

test('unsuccessful or malformed Docker wait responses always trigger cleanup and fail prewarm', async () => {
  for (const result of [null, {}, { StatusCode: 1 }, { StatusCode: 124 }, { StatusCode: 0, Error: { Message: 'wait failed' } }]) {
    const { control, events } = fixture({ result });
    await assert.rejects(control.prewarmImage(image), /android_image_read_failed/);
    assert.equal(events.at(-1), 'delete');
  }
});

test('changed ownership prevents deletion and blocks further reads until cleanup is confirmed', async () => {
  for (const key of [identityLabel, 'remote-device-farm.agent', 'remote-device-farm.role']) {
    const { control, events } = fixture({ step(action, options, container) {
      if (action === 'wait') container.Config.Labels[key] = 'foreign';
    } });
    await assert.rejects(control.prewarmImage(image), { code: 'image_check_cleanup' });
    assert.equal(control.imageCheckCleanupError.code, 'image_check_cleanup');
    await control.prewarmImage(image);
    assert.deepEqual(events, ['pull', 'touch', 'create', 'start', 'wait', 'pull', 'touch']);
  }
});

test('a real start preempts an active read and waits for deletion, including cleanup failure', { timeout: 5000 }, async () => {
  for (const fail of [false, true]) {
    const waiting = Promise.withResolvers(), removing = Promise.withResolvers(), release = Promise.withResolvers();
    const { control, events } = fixture({ async step(action, options) {
      if (action === 'wait') {
        waiting.resolve();
        await new Promise(resolve => options.signal.addEventListener('abort', resolve, { once: true }));
      }
      if (action === 'delete') {
        removing.resolve();
        await release.promise;
        if (fail) throw new Error('cannot delete helper');
      }
    } });
    const read = control.prewarmImage(image);
    await waiting.promise;
    const start = control.handle({ op: 'start', sessionId: 'session-user',
      profile: { image, cpu: 2, memoryMb: 4096 }, adbPublicKey: 'QUJDRA==' });
    await removing.promise;
    await setImmediate();
    assert.equal(events.at(-1), 'delete');
    release.resolve();
    if (fail) {
      await Promise.all([read, start].map(work => assert.rejects(work, { code: 'image_check_cleanup' })));
      assert.ok(!events.includes('launch'));
      control.images.builder.recover = () => assert.fail('runtime cleanup must leave live builders alone');
      control.imageValidator.recover = async () => { events.push('recover-checks'); };
      const next = await control.handle({ op: 'start', sessionId: 'session-next',
        profile: { image, cpu: 2, memoryMb: 4096 }, adbPublicKey: 'QUJDRA==' });
      assert.equal(next.containerId, 'session-container');
      assert.ok(events.indexOf('recover-checks') >= 0);
      assert.equal(control.imageCheckCleanupError, null);
    } else {
      assert.equal((await read).ready, true);
      assert.equal((await start).containerId, 'session-container');
      assert.equal(events.at(-1), 'launch');
    }
    assert.equal(control.preparing.size, 0);
    assert.equal(control.imageCheckFlight, null);
  }
});
