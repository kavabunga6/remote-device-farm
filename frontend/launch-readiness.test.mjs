import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
const bundle = await build({ entryPoints: [fileURLToPath(new URL('./src/launch-readiness.ts', import.meta.url))], bundle: true, write: false, format: 'esm', platform: 'node', logLevel: 'silent' });
const { profileSettingsHref, profileLaunchIssues, hostLaunchIssues, hostGpuBackend, launchCpuLimit, launchReadiness } = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'));
const launchBundle = await build({ stdin: { contents: "export * from './src/launch-options'; export { planLaunch } from './src/launch-plan';", resolveDir: fileURLToPath(new URL('.', import.meta.url)) }, bundle: true, write: false, format: 'esm', platform: 'node', logLevel: 'silent' });
const { planLaunch, parseLaunchDraft, snapshotConflict, effectiveLaunchProfile, launchResourceError, hasLaunchDraftChanges } = await import('data:text/javascript;base64,' + Buffer.from(launchBundle.outputFiles[0].contents).toString('base64'));
const profile = (patch = {}) => ({ id: 'android-29', name: 'Android 10', enabled: true, image: 'emulator:test', cpu: 4, memoryMb: 4096, abi: 'x86_64', ...patch });
const host = (id = 'node', patch = {}) => ({ id, name: id, status: 'online', disabled: false, maxSessions: 1, activeSessions: 0, slotCpu: 4, slotMemoryMb: 4096, nvidiaGpuAvailable: true, architecture: 'x64', policyPending: false, ...patch });
const codes = issues => issues.map(issue => issue.code);

test('only temporary CPU shortages can queue and the per-device ceiling does not fluctuate with usage', () => {
  for (let cores = 1; cores <= 32; cores++) {
    const budget = Math.floor(cores * 4 / 5);
    for (const used of [0, 1, Math.max(0, budget - 1), budget, budget + 1]) {
      for (const cpu of [1, 4, 9, 10, 16]) {
        const node = host('cpu', { cpuCores: cores, slotCpu: 16, allocatedCpu: used });
        const result = launchReadiness(profile(), [node], 'software', '', false, { cpu });
        const expected = cpu > budget ? 'blocked' : cpu + used > budget ? 'busy' : 'ready';
        assert.equal(result.state, expected, JSON.stringify({ cores, used, cpu }));
        assert.equal(launchCpuLimit(result), Math.min(16, budget));
        if (expected !== 'ready') assert.deepEqual(codes(result.issues), [expected === 'busy' ? 'host_cpu_busy' : 'host_cpu_exceeded']);
      }
    }
  }
});

test('automatic CPU limit includes larger compatible nodes and respects manual selection', () => {
  const small = host('small', { cpuBudget: 9, slotCpu: 10 });
  const large = host('large', { cpuBudget: 15, slotCpu: 12 });
  const nodes = [small, large, host('tiny-ram', { slotCpu: 16, slotMemoryMb: 2048 }), host('offline', { slotCpu: 16, status: 'offline' })];
  const result = launchReadiness(profile({ cpu: 10 }), nodes, 'software');
  assert.equal(result.host.id, large.id);
  assert.equal(launchCpuLimit(result, undefined, 4096), 12);
  assert.equal(launchCpuLimit(result, small, 4096), 9);
  assert.equal(launchReadiness(profile({ cpu: 10 }), nodes, 'software', small.id).state, 'blocked');
});

test('model selection survives draft parsing, blocks stale models and targets compatible agents', () => {
  const hardware = { id: 'phone-qhd', resolution: '1440x3200', density: 560, form: 'phone' };
  const p = profile({ hardwareModels: [hardware], resolution: '1080x2400' });
  const draft = { model: hardware.id };
  const { options } = parseLaunchDraft(draft);
  assert.deepEqual(options, draft);
  assert.equal(hasLaunchDraftChanges(p, draft), true);
  assert.equal(effectiveLaunchProfile(p, options).resolution, hardware.resolution);
  assert.equal(p.resolution, '1080x2400');
  const current = host('current', { androidHardwareModels: true });
  const select = (profile, nodes) => launchReadiness(profile, nodes, 'software', '', false, options);
  assert.equal(select(p, [host()]).state, 'blocked');
  assert.equal(select(p, [host(), current]).host.id, 'current');
  assert.equal(select(p, [host(), { ...current, activeSessions: 1 }]).state, 'busy');
  assert.equal(select(profile(), [current]).state, 'blocked');
  assert.equal(launchReadiness(profile(), [host()], 'software').state, 'ready');
});

test('display edits use untouched profile fields, reject invalid drafts and reset without an override', () => {
  const defaults = Object.freeze({ width: 1080, height: 2400, dpi: 420 });
  const p = Object.freeze(profile({ resolution: '1080x2400', deviceModel: 'Phone', displayDefaults: defaults }));
  const cases = {
    width: ['', '-1', '319', '320', '1080', '1440', '4096', '4097', '360.5', '1e3'],
    height: ['', '319', '320', '2400', '3200', '4096', '4097', 'Infinity'],
    dpi: ['', '119', '120', '420', '560', '640', '641', '420.5', '420px'],
  };
  let seed = 20261225;
  const pick = list => list[(seed = Math.imul(1664525, seed) + 1013904223 >>> 0) % list.length];
  let draft = {};
  for (let step = 0; step < 1000; step++) {
    const field = pick(['width', 'height', 'dpi', 'reset', 'restore']);
    if (field === 'reset') draft = {};
    else if (field === 'restore') draft = { width: '1080', height: '2400', dpi: '420' };
    else draft[field] = pick(cases[field]);
    const expected = { ...defaults };
    const invalid = Object.keys(defaults).find(key => {
      if (!(key in draft)) return false;
      const n = expected[key] = Number(draft[key]);
      return String(n) !== draft[key] || !Number.isInteger(n) || (key === 'dpi' ? n < 120 || n > 640 : n < 320 || n > 4096);
    });
    const parsed = parseLaunchDraft(draft, defaults);
    assert.equal(parsed.field, invalid, JSON.stringify(draft));
    assert.equal(Boolean(parsed.error), Boolean(invalid));
    const changed = Object.keys(defaults).some(key => expected[key] !== defaults[key]);
    assert.equal(hasLaunchDraftChanges(p, draft), Boolean(invalid) || changed);
    assert.deepEqual(parsed.options, !invalid && changed ? { display: expected } : {});
    if (invalid) continue;
    const effective = effectiveLaunchProfile(p, parsed.options);
    assert.equal(effective.resolution, expected.width + 'x' + expected.height);
    assert.equal(effective.deviceModel, 'Phone');
  }
  assert.ok(parseLaunchDraft({ dpi: '320' }).error);
  assert.ok(parseLaunchDraft({ model: 'phone-qhd', dpi: '320' }, defaults).error);
});

test('stream sizes are independent of Android geometry, and only explicit choices reach launch options', () => {
  const defaults = Object.freeze({ width: 1080, height: 2400, dpi: 420 });
  const p = Object.freeze(profile({ resolution: '1080x2400', displayDefaults: defaults }));
  const allowed = [0, 720, 960, 1280, 1600, 1920, 2400].map(String);
  const variants = [undefined, '', ...allowed, ...allowed.flatMap(s => [String(+s - 1), String(+s + 1), '0' + s]),
    ' 720', '1e3', '720px', '720.0', 'NaN', 'Infinity', null, false, 0];
  for (const streamMaxSize of variants) for (const dpi of [undefined, '440']) {
    const draft = Object.freeze({ streamMaxSize, dpi });
    const parsed = parseLaunchDraft(draft, defaults);
    const auto = streamMaxSize === undefined || streamMaxSize === '';
    assert.equal(hasLaunchDraftChanges(p, draft), !auto || dpi !== undefined);
    if (!auto && !allowed.includes(streamMaxSize)) {
      assert.equal(parsed.field, 'streamMaxSize');
      assert.ok(parsed.error);
      assert.equal(Object.hasOwn(parsed.options, 'streamMaxSize'), false);
      continue;
    }
    const size = auto ? {} : { streamMaxSize: Number(streamMaxSize) };
    const display = dpi ? { display: { ...defaults, dpi: 440 } } : {};
    assert.deepEqual(parsed, { error: '', options: { ...size, ...display } });
    assert.equal(effectiveLaunchProfile(p, parsed.options).resolution, p.resolution);
    assert.deepEqual(parseLaunchDraft({ streamMaxSize }).options, size, 'profiles without Android geometry');
  }
});

test('only custom displays require a compatible profile and a capable agent', () => {
  const p = profile({ displayDefaults: { width: 1080, height: 2400, dpi: 420 } });
  const options = { display: { width: 1440, height: 3200, dpi: 560 } };
  const old = host('old', { androidHardwareModels: true });
  const current = host('current', { androidCustomDisplay: true });
  const select = (profile, nodes) => launchReadiness(profile, nodes, 'software', '', false, options);
  assert.equal(launchReadiness(p, [old], 'software').state, 'ready');
  assert.equal(select(p, [old]).state, 'blocked');
  assert.equal(select(p, [old, current]).host.id, 'current');
  assert.equal(select(p, [old, { ...current, activeSessions: 1 }]).state, 'busy');
  assert.equal(select(profile(), [current]).state, 'blocked');
  assert.ok(launchResourceError(p, { ...options, model: 'phone-qhd' }));
});

test('all profiles can use GPU when the node supports it, ignoring old profile restrictions', () => {
  for (const gpuSupport of [undefined, 'none', 'cuda', 'gpu']) {
    const p = profile({ gpuSupport });
    assert.equal(launchReadiness(p, [host()], 'nvidia').state, 'ready');
    assert.equal(launchReadiness(p, [host()], 'software').state, 'ready');
  }
  assert.equal(profileSettingsHref('a&b'), '#/admin/profiles?profile=a%26b');
});

test('all node blockers are shown together with precise node links and the selected mode memory', () => {
  const p = profile({ memoryMb: 6144 });
  const h = host('gpu & lab', { disabled: true, status: 'offline', architecture: 'aarch64', nvidiaGpuAvailable: false, slotCpu: 2 });
  const result = launchReadiness(p, [h], 'nvidia', '', true);
  assert.equal(result.state, 'blocked');
  assert.deepEqual(codes(result.issues), ['host_disabled', 'host_offline', 'host_architecture', 'host_gpu_unavailable', 'host_resources', 'host_privileged_unavailable']);
  assert.ok(result.issues.every(issue => issue.message.startsWith('gpu & lab: ') && issue.remedy && issue.href === '#/admin/nodes?host=gpu%20%26%20lab'));
  assert.match(result.issues.find(issue => issue.code === 'host_resources').message, /6 ГБ.*4 ГБ/);
  assert.equal(hostLaunchIssues(p, h, 'software').find(issue => issue.code === 'host_resources').message.includes('6 ГБ'), true);
});

test('busy GPU node offers queue even while an incompatible CPU node has a free slot', () => {
  const result = launchReadiness(profile(), [host('cpu', { nvidiaGpuAvailable: false }), host('gpu', { activeSessions: 1 })], 'nvidia');
  assert.equal(result.state, 'busy'); assert.equal(result.host.id, 'gpu');
  assert.deepEqual(codes(result.issues), ['slots_busy']);
  assert.deepEqual(codes(result.nodes[0].issues), ['host_gpu_unavailable']);
  assert.deepEqual(codes(result.nodes[1].issues), ['slots_busy']);
  assert.equal(launchReadiness(profile(), [host('gpu', { activeSessions: 1 }), host('gpu-free')], 'nvidia').host.id, 'gpu-free');
});

test('disabled, offline, stale and zero-capacity nodes do not masquerade as a busy compatible node', () => {
  for (const patch of [{ disabled: true }, { status: 'offline' }, { lastSeenAt: new Date(Date.now() - 60_000).toISOString() }, { maxSessions: 0 }]) {
    assert.equal(launchReadiness(profile(), [host('unavailable', patch)], 'nvidia').state, 'blocked');
  }
  assert.equal(launchReadiness(profile(), [host('fresh', { lastSeenAt: new Date().toISOString() })], 'nvidia').state, 'ready');
  assert.equal(launchReadiness(profile(), [host('legacy-without-timestamp')], 'nvidia').state, 'ready');
  assert.equal(launchReadiness(profile(), [host('pending', { policyPending: true })], 'nvidia').state, 'ready');
});

test('both modes use the same memory and ignore legacy GPU memory overrides', () => {
  const p = profile({ gpuMemoryMb: 6144 });
  assert.equal(launchReadiness(p, [host()], 'software').state, 'ready');
  assert.equal(launchReadiness(p, [host()], 'nvidia').state, 'ready');
  assert.equal(launchReadiness(profile({ memoryMb: 6144 }), [host()], 'nvidia').state, 'blocked');
});

test('host capability inventory matches CUDA and GPU and overrides old booleans', () => {
  const nodes = [host('cuda', { gpuCapabilities: ['cuda'], nvidiaGpuAvailable: false, driGpuAvailable: true }), host('gpu', { gpuCapabilities: ['gpu'], nvidiaGpuAvailable: true, driGpuAvailable: false })];
  assert.equal(launchReadiness(profile(), nodes, 'nvidia').host.id, 'cuda');
  assert.equal(launchReadiness(profile(), [nodes[1]], 'nvidia').host.id, 'gpu');
  assert.equal(hostGpuBackend(nodes[0]), 'cuda');
  assert.equal(hostGpuBackend(nodes[1]), 'gpu');
  assert.equal(hostGpuBackend(host('both', { gpuCapabilities: ['gpu', 'cuda'] })), 'cuda');
  assert.equal(launchReadiness(profile(), [host('none', { gpuCapabilities: [] })], 'nvidia').state, 'blocked');
  assert.equal(launchReadiness(profile(), [host('legacy')], 'nvidia').state, 'ready');
});

test('manual host choice stays authoritative and closest blocked candidate preserves tie order', () => {
  const nodes = [host('poor', { nvidiaGpuAvailable: false, slotCpu: 2 }), host('closest', { slotMemoryMb: 2048 }), host('same', { slotMemoryMb: 2048 })];
  assert.equal(launchReadiness(profile(), nodes, 'nvidia').host.id, 'closest');
  assert.equal(launchReadiness(profile(), [host('chosen', { nvidiaGpuAvailable: false }), host('other')], 'nvidia', 'chosen').state, 'blocked');
  assert.equal(launchReadiness(profile(), [host('other')], 'nvidia', 'missing').issues[0].code, 'host_missing');
  assert.equal(launchReadiness(profile(), [], 'nvidia').issues[0].code, 'hosts_missing');
});

test('profile and node issues combine; missing fields and legacy graphics modes do not promise readiness', () => {
  const result = launchReadiness(profile({ enabled: false, gpuSupport: 'none' }), [host('cpu', { nvidiaGpuAvailable: false })], 'nvidia');
  assert.deepEqual(codes(result.issues), ['profile_disabled', 'host_gpu_unavailable']);
  assert.equal(profileLaunchIssues(undefined, 'software')[0].code, 'profile_missing');
  assert.ok(codes(profileLaunchIssues(profile({ image: '', memoryMb: undefined }), 'software')).includes('profile_image_missing'));
  assert.ok(codes(profileLaunchIssues(profile({ memoryMb: undefined }), 'software')).includes('profile_resources_invalid'));
  assert.equal(launchReadiness(profile({ gpuMode: 'nvidia', gpuSupport: 'none' }), [host()], 'nvidia').state, 'ready');
  assert.deepEqual(profileLaunchIssues(profile({ gpuMode: 'nvidia', gpuSupport: 'none' }), 'software'), []);
});

test('ABI comparison follows server rules and allows missing legacy metadata', () => {
  assert.equal(launchReadiness(profile({ abi: 'arm64-v8a,x86_64' }), [host()], 'nvidia').state, 'ready');
  assert.equal(launchReadiness(profile({ abi: null }), [host()], 'nvidia').state, 'ready');
  for (const abi of ['amd64', 'X86_64', 'unknown']) {
    assert.ok(codes(hostLaunchIssues(profile({ abi }), host(), 'software')).includes('host_architecture'));
  }
});

test('offline and disabled GPU nodes explain availability instead of missing hardware', () => {
  for (const [patch, code] of [[{ status: 'offline' }, 'host_offline'], [{ disabled: true }, 'host_disabled'], [{ lastSeenAt: new Date(Date.now() - 60_000).toISOString() }, 'host_stale']]) {
    const result = launchReadiness(profile(), [host('cpu', { gpuCapabilities: [] }), host('gpu', patch)], 'nvidia');
    assert.equal(result.state, 'blocked');
    assert.equal(result.host.id, 'gpu');
    assert.deepEqual(codes(result.issues), [code]);
  }
});


test('resource drafts preserve omitted profile defaults, explicit Android image defaults and integer overrides', () => {
  const options = { cpu: 3, memoryMb: 4096, guestCores: 2, guestMemoryMb: 2048, diskGb: 8, sdCardMb: 0, emulatorParams: '', privileged: false };
  assert.deepEqual(parseLaunchDraft({ ...options, cpu: '3', memoryMb: '4096', guestCores: '2', guestMemoryMb: '2048', diskGb: '8', sdCardMb: '0' }), { options, error: '' });
  assert.deepEqual(parseLaunchDraft({ cpu: '', memoryMb: '', guestCores: '', guestMemoryMb: '' }), { options: {}, error: '' });
  const imageDefaults = { guestCores: null, guestMemoryMb: null };
  assert.deepEqual(parseLaunchDraft(imageDefaults), { options: imageDefaults, error: '' });
  for (const [field, min, max] of [['cpu', 1, 16], ['memoryMb', 1024, 65536], ['guestCores', 1, 16], ['guestMemoryMb', 1024, 64512]]) {
    for (const value of [String(min), String(max)]) assert.equal(parseLaunchDraft({ [field]: value }).error, '');
    for (const value of ['1.5', '-1', 'NaN', 'Infinity', '1e3', String(min - 1), String(max + 1), '9007199254740993']) {
      assert.ok(parseLaunchDraft({ [field]: value }).error, field + ': ' + value);
    }
  }
});

test('resource allowance uses resulting container limits and keeps null image defaults distinct', () => {
  const p = profile({ cpu: 4, memoryMb: 4096, guestCores: 2, guestMemoryMb: 2048 });
  assert.equal(launchResourceError(p, { cpu: 3, memoryMb: 3072 }), '');
  assert.match(launchResourceError(p, { cpu: 1 }), /Ядра Android/);
  assert.match(launchResourceError(p, { memoryMb: 2048 }), /1024/);
  assert.match(launchResourceError(p, { cpu: 8 }), /лимиту профиля/);
  assert.match(launchResourceError(p, { memoryMb: 8192 }), /лимиту профиля/);
  assert.equal(launchResourceError(p, { cpu: 8, memoryMb: 8192, guestCores: 8, guestMemoryMb: 7168 }, true), '');
  assert.equal(launchResourceError(p, { guestCores: 4, guestMemoryMb: 3072 }), '');
  assert.equal(launchResourceError(p, { cpu: 1, memoryMb: 1024, guestCores: null, guestMemoryMb: null }), '');
  assert.ok(launchResourceError(p, { guestMemoryMb: 65536 }, true));
  const effective = effectiveLaunchProfile(p, { cpu: 2, guestCores: null });
  assert.equal(effective.cpu, 2); assert.equal(effective.guestCores, null); assert.equal(effective.guestMemoryMb, 2048);
  assert.equal(p.cpu, 4); assert.equal(p.guestCores, 2);
});

test('host readiness checks requested resources and rejects conflicting Android allocation', () => {
  const p = profile({ cpu: 8, memoryMb: 8192, guestCores: 4, guestMemoryMb: 4096 });
  assert.equal(launchReadiness(p, [host()], 'software').state, 'blocked');
  const smaller = { cpu: 4, memoryMb: 4096, guestCores: 2, guestMemoryMb: 2048 };
  assert.equal(launchReadiness(p, [host()], 'software', '', false, smaller).state, 'ready');
  const nodes = [host('small'), host('large', { slotCpu: 8, slotMemoryMb: 8192 })];
  assert.equal(launchReadiness(profile(), nodes, 'nvidia', '', false, { cpu: 8, memoryMb: 8192 }).host.id, 'large');
  assert.equal(launchReadiness(profile(), [host('busy', { activeSessions: 1 })], 'software', '', false, { cpu: 2, memoryMb: 2048 }).state, 'busy');
  assert.ok(codes(launchReadiness(p, [host()], 'software', '', false, { cpu: 2, memoryMb: 2048 }).issues).includes('launch_resources_invalid'));
  assert.match(hostLaunchIssues(profile(), host(), 'software', false, { cpu: 8, memoryMb: 8192 })[0].message, /8 CPU.*8 ГБ/);
});


test('reset compares resource and argument values with the selected profile', () => {
  const p = profile({ guestCores: 2, guestMemoryMb: 2048, emulatorParams: '-no-snapshot -no-audio' });
  for (const draft of [{}, { cpu: '4' }, { cpu: '004', memoryMb: '4096', guestCores: '2', guestMemoryMb: '2048' },
    { privileged: false }, { emulatorParams: '  -no-snapshot   -no-audio  ' }]) {
    assert.equal(hasLaunchDraftChanges(p, draft), false);
  }
  for (const draft of [{ cpu: '3' }, { memoryMb: '3072' }, { guestCores: null }, { guestMemoryMb: null },
    { cpu: '' }, { cpu: 'invalid' }, { privileged: true }, { emulatorParams: '' }]) {
    assert.equal(hasLaunchDraftChanges(p, draft), true);
  }
  assert.equal(hasLaunchDraftChanges(profile(), { guestCores: null, guestMemoryMb: '' }), false);
  assert.equal(hasLaunchDraftChanges(undefined, { cpu: '1' }), false);
});

test('cold launch is the default across generated edits, incompatible nodes are never chosen', () => {
  const p = profile();
  const legacy = host('old');
  const current = host('ready', { androidSnapshots: true });
  const queued = { ...current, activeSessions: 1 };
  const names = ['quickBoot', 'snapshots'];
  // Enumerate all sequences of five independent toggles and resets.
  for (let seed = 0; seed < 3 ** 5; seed++) {
    let draft = {}, bits = 0;
    for (let step = -1; step < 5; step++) {
      const op = step < 0 ? 2 : Math.floor(seed / 3 ** step) % 3;
      if (op === 2) { draft = {}; bits = 0; }
      else { draft[names[op]] = !draft[names[op]]; bits ^= 1 << op; }
      const { options } = parseLaunchDraft(draft);
      assert.equal(hasLaunchDraftChanges(p, draft), bits !== 0);
      assert.equal(options.quickBoot, bits & 1 ? true : undefined);
      assert.equal(options.snapshots, bits & 2 ? true : undefined);
      const ready = nodes => launchReadiness(p, nodes, 'software', '', false, options);
      assert.equal(ready([legacy, current]).host.id, bits ? 'ready' : 'old');
      assert.equal(ready([legacy, queued]).state, bits ? 'busy' : 'ready');
      assert.equal(ready([legacy]).state, bits ? 'blocked' : 'ready');
    }
  }
});

test('snapshot restrictions use effective options without rejecting unrelated flags', () => {
  for (const flag of ['-no-snapshot', '-no-snapshot-save', '-no-snapshot-load', '-change-country FR', '-change-language fr', '-wipe-data']) {
    const emulatorParams = '-no-audio  ' + flag + ' -no-boot-anim';
    assert.equal(snapshotConflict(profile({ emulatorParams }), {}), true);
    assert.equal(snapshotConflict(profile({ emulatorParams }), { emulatorParams: '' }), false);
    assert.equal(snapshotConflict(profile(), { emulatorParams }), true);
  }
  assert.equal(snapshotConflict(profile(), { privileged: true }), true);
  assert.equal(snapshotConflict(profile(), { emulatorParams: '-no-boot-anim' }), false);
});

const launchInput = (patch = {}) => ({
  selectedProfile: profile({ launchOverridesAllowed: true, diskGb: 8, diskMaxGb: 16, sdcardMaxGb: 2 }),
  hosts: [host('agent', { androidSnapshots: true })], hostId: '', gpuChoice: 'auto',
  draft: {}, storageChoice: null, canConfigureContainer: false, allowOverrides: true, ...patch,
});

test('a change of account permissions or profile never leaks previous disk settings into a launch', () => {
  const storageChoice = { profileId: profile().id, diskGb: 12, sdcardGb: 0.125 };
  const draft = Object.freeze({ cpu: '3', snapshots: true });
  for (const allowOverrides of [true, false]) for (const canConfigureContainer of [true, false]) {
    for (const launchOverridesAllowed of [true, false, undefined]) for (const id of [profile().id, 'other']) {
      const selectedProfile = Object.freeze(profile({ id, launchOverridesAllowed, diskGb: 8, diskMaxGb: 16, sdcardMaxGb: 2 }));
      const expected = canConfigureContainer || (allowOverrides && launchOverridesAllowed === true);
      const plan = planLaunch(launchInput({ storageChoice, draft, selectedProfile, allowOverrides, canConfigureContainer }));
      assert.equal(plan.canEditLaunch, expected);
      assert.equal(plan.launchError, '');
      assert.deepEqual(plan.launchOptions, !expected ? {} : {
        cpu: 3, snapshots: true, ...(id === storageChoice.profileId ? { diskGb: 12, sdCardMb: 128 } : {}),
      });
      assert.equal(plan.launchSettingsChanged, expected);
    }
  }
  assert.deepEqual(planLaunch(launchInput({ storageChoice, selectedProfile: undefined, draft })).launchOptions, {});
  const forbidden = planLaunch(launchInput({ draft: { privileged: true } }));
  assert.ok(forbidden.launchError);
  assert.deepEqual(forbidden.launchOptions, {});
});

test('storage validation uses whole GiB for disk and whole MiB for an optional SD card', () => {
  for (const diskGb of [NaN, -1, 0, 1, 2, 2.5, 8, 16, 17, Infinity]) {
    for (const sdcardGb of [-1, 0, 127/1024, 0.125, 129/1024, 0.501, 2, 2.125, NaN]) {
      const plan = planLaunch(launchInput({ storageChoice: { profileId: profile().id, diskGb, sdcardGb } }));
      const disk = [2, 8, 16].includes(diskGb);
      const card = [0, 0.125, 129/1024, 2].includes(sdcardGb);
      assert.equal(plan.invalidField, !disk ? 'diskGb' : !card ? 'sdCardMb' : undefined);
      assert.equal(Boolean(plan.launchError), !(disk && card));
      assert.deepEqual(plan.launchOptions, disk && card ? { diskGb, sdCardMb: sdcardGb * 1024 } : {});
    }
  }
});

test('live capacity and GPU changes respect manual selection, queue state and launch mode', () => {
  let seed = 0x7d09;
  for (let step = 0; step < 300; step++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const nvidiaGpuAvailable = Boolean(seed & 64);
    const activeSessions = (seed >>> 4) % 2;
    const disabled = Boolean(seed & 128);
    const hosts = [host('pinned', { disabled, activeSessions, nvidiaGpuAvailable }), host('spare')];
    const gpuChoice = ['auto', 'software', 'nvidia'][seed % 3];
    const plan = planLaunch(launchInput({ hosts, hostId: 'pinned', gpuChoice, canConfigureContainer: true }));
    const expectedMode = gpuChoice === 'auto' ? (!disabled && !activeSessions && nvidiaGpuAvailable ? 'nvidia' : 'software') : gpuChoice;
    const blocked = disabled || (expectedMode === 'nvidia' && !nvidiaGpuAvailable);
    assert.equal(plan.host.gpuMode, expectedMode);
    assert.equal(plan.host.readiness.state, blocked ? 'blocked' : activeSessions ? 'busy' : 'ready');
    assert.equal(plan.host.hasAlternativeHost, blocked);
    assert.equal(plan.host.selectedHost?.id, blocked || activeSessions ? undefined : 'pinned');
  }
  for (const flag of ['quickBoot', 'snapshots']) {
    const conflict = planLaunch(launchInput({ draft: { [flag]: true, emulatorParams: '-wipe-data' } }));
    assert.ok(conflict.launchError);
    assert.deepEqual(conflict.launchOptions, {});
    assert.equal(planLaunch(launchInput({ hosts: [host()], draft: { [flag]: true } })).host.readiness.state, 'blocked');
  }
});
