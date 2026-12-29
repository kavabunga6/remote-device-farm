import test from 'node:test';
import { emulatorSerial } from './emulator-identity.mjs';
import { emulatorRadios, RADIO_LABEL, RADIO_VERSION } from './emulator-radios.mjs';
import assert from 'node:assert/strict';
import { DockerClient, contractEnv } from './docker.mjs';
import { ANDROID_HARDWARE } from './generated/android-hardware.mjs';
import { validateProfile } from './config.mjs';
import { validateControlRequest } from './control-ipc.mjs';

const CONTRACT = { Labels: { 'remote-device-farm.contract': 'emulator-v1' }, Env: ['PATH=/usr/bin'] };
const CURRENT = { ...CONTRACT, Labels: { ...CONTRACT.Labels, [RADIO_LABEL]: RADIO_VERSION } };

async function create(profile, imageConfig = CONTRACT, extra = {}) {
  const docker = new DockerClient('/unused');
  const calls = [];
  docker.ensureSessionNetworks = async () => ({ management: 'm', egress: 'e' });
  docker.request = async (method, path, body) => {
    calls.push({ path, body });
    if (path.startsWith('/images/')) return { Config: imageConfig };
    return path.startsWith('/containers/create') ? { Id: 'c1' } : {};
  };
  await docker.createEmulator({ sessionId: 's', agentId: 'h', selfContainerId: 'a', adbPublicKey: 'KEY\n', ...extra,
    profile: { image: 'rdf-emulator:34-google_apis-x86_64', cpu: 4, memoryMb: 6144, guestMemoryMb: 4096, guestCores: 2, diskGb: 8,
      emulatorParams: '', containerEnv: {}, dockerOptions: {}, gpuMode: 'software', ...profile } });
  return calls.find((call) => call.path.startsWith('/containers/create')).body;
}

test('rebuilt images get per-AVD radios, with a simulated line only for phones and no exposed loopback listener', async () => {
  for (const form of ['phone', 'tablet', 'tv', 'automotive', 'wear', 'desktop']) {
    const body = await create({ form, deviceType: form }, CURRENT);
    const { adbPort, bluetooth, phone } = emulatorRadios(emulatorSerial('s'));
    assert.ok(body.Env.includes('RDF_RADIO_ADB_PORT=' + adbPort));
    assert.ok(body.Env.includes('RDF_RADIO_BT=' + bluetooth));
    assert.deepEqual(body.Env.filter(value => value.startsWith('RDF_RADIO_PHONE=')),
      form === 'phone' ? ['RDF_RADIO_PHONE=' + phone] : []);
    assert.deepEqual(body.ExposedPorts, { '5555/tcp': {}, '8554/tcp': {} });
    assert.equal(body.HostConfig.PortBindings, undefined);
  }
  const old = await create({});
  assert.ok(!old.Env.some(value => value.startsWith('RDF_RADIO_')));
  assert.ok(old.Env.includes('RDF_EXTRA_ARGS=-adb-path /bin/false'));
});

test('a contract image gets only RDF_* variables, no farm flags and no entrypoint override', async () => {
  const body = await create({ emulatorParams: '-no-audio', sdCardMb: 2048,
    dockerOptions: { entrypoint: ['/x'], command: ['y'], emulatorParamsEnv: 'EXTRA_FLAGS' } }, CURRENT);
  for (const value of ['ADBKEY_PUB=KEY', 'RDF_RAM_MB=4096', 'RDF_CORES=2', 'RDF_DATA_MB=8192', 'RDF_SDCARD_MB=2048', 'RDF_DEVICE=phone',
    'RDF_GPU=off', `RDF_EXTRA_ARGS=-android-serialno ${emulatorSerial('s')} -no-audio -adb-path /bin/false`, 'NVIDIA_VISIBLE_DEVICES=void']) assert.ok(body.Env.includes(value), value + ' in ' + body.Env.join('|'));
  assert.ok(!body.Env.some((value) => /^(EMULATOR_PARAMS|AVD_CONFIG|EXTRA_FLAGS|RDF_SD_CARD_MB)=/.test(value)), body.Env.join('|'));
  assert.equal(body.Entrypoint, undefined);
  assert.equal(body.Cmd, undefined);
  assert.deepEqual(body.HostConfig.Devices, [{ PathOnHost: '/dev/kvm', PathInContainer: '/dev/kvm', CgroupPermissions: 'rwm' }]);
  assert.deepEqual(body.HostConfig.Mounts, [{ Type: 'volume', Target: '/android-home', VolumeOptions: { Labels: {
    'remote-device-farm.avd': 'true', 'remote-device-farm.agent': 'h', 'remote-device-farm.session': 's',
  } } }]);
  assert.equal(body.HostConfig.Memory, 6144 * 1024 * 1024);
});

test('device type and screen select the contract device preset', () => {
  const base = { memoryMb: 6144, guestMemoryMb: null, guestCores: null, cpu: 4, diskGb: 8, emulatorParams: '' };
  const env = (profile) => contractEnv({ ...base, ...profile }, 'KEY', 'off');
  assert.ok(env({ deviceType: 'tv' }).includes('RDF_DEVICE=tv'));
  assert.ok(env({ deviceType: 'automotive', resolution: '1408x792' }).includes('RDF_SCREEN=1408x792'));
  assert.ok(env({ deviceType: 'mobile', resolution: '2560x1600' }).includes('RDF_DEVICE=tablet'));
  assert.ok(env({ deviceType: 'mobile', resolution: '1080x2400' }).includes('RDF_DEVICE=phone'));
  assert.ok(env({}).includes('RDF_RAM_MB=5120'), 'without guest memory the emulator keeps 1 GiB of the container');
  assert.ok(env({}).includes('RDF_CORES=4'));
});

test('every phone preset survives validation and contract generation as a unit', async () => {
  const base = { image: 'rdf-emulator:34-google_apis-x86_64', cpu: 4, memoryMb: 6144, diskGb: 8, deviceType: 'mobile' };
  const labels = { ...CONTRACT.Labels, 'remote-device-farm.system-image': 'system-images;android-34;google_apis;x86_64' };
  for (const { id: model, form, density, resolution } of ANDROID_HARDWARE) {
    const input = { ...base, model, form, resolution, density };
    const validated = validateProfile(input, ['rdf-emulator']);
    const { Env } = await create(validated, { Labels: labels });
    for (const expected of ['RDF_DEVICE=phone', 'RDF_SCREEN=' + resolution, 'RDF_DENSITY=' + density]) {
      assert.deepEqual(Env.filter(line => line.split('=')[0] === expected.split('=')[0]), [expected]);
    }
    for (const change of [{ density: density + 1 }, { density: String(density) }, { density: undefined },
      { model: '__proto__' }, { model: undefined }, { resolution: '100x100' }, { form: 'tablet' },
      { form: undefined }, { deviceType: 'tv' }, { deviceType: null }]) {
      assert.throws(() => validateProfile({ ...input, ...change }, ['rdf-emulator']));
    }
    for (const config of [{ Env: [] }, CONTRACT, { Labels: { ...labels,
      'remote-device-farm.system-image': 'system-images;android-34;android-tv;x86_64' } }]) {
      await assert.rejects(create(validated, config), /hardware model/i);
    }
  }
});

const custom = {
  image: 'rdf-emulator:34-google_apis-x86_64', cpu: 4, memoryMb: 6144, diskGb: 8,
  deviceType: 'mobile', form: 'phone', customDisplay: true, resolution: '970x2160', density: 382,
};
const mobileImage = { Labels: { ...CONTRACT.Labels, 'remote-device-farm.system-image': 'system-images;android-34;google_apis;x86_64' } };
const throughSocket = profile => validateControlRequest({ op: 'start', sessionId: 'session-1234', profile, adbPublicKey: 'QUJDRA==' }).profile;

test('generated screen sizes preserve the profile form and DPI through both agents and the Docker request', async () => {
  const edges = [319, 320, 720, 1440, 3200, 4096, 4097];
  for (const form of ['phone', 'tablet']) {
    for (const w of edges) for (const h of edges) for (const density of [119, 120, 375, 640, 641]) {
      const resolution = w + 'x' + h;
      const input = { ...custom, form, resolution, density };
      if (w < 320 || w > 4096 || h < 320 || h > 4096 || density < 120 || density > 640) {
        assert.throws(() => validateProfile(input, ['rdf-emulator']));
        assert.throws(() => throughSocket(input));
        continue;
      }
      const forwarded = throughSocket(validateProfile(input, ['rdf-emulator']));
      const checked = validateProfile(forwarded, ['rdf-emulator']);
      assert.deepEqual(checked, forwarded);
      assert.equal(checked.customDisplay, true);
      assert.equal(checked.model, undefined);
      const { Env } = await create(checked, mobileImage);
      for (const [key, value] of [['RDF_DEVICE', form], ['RDF_SCREEN', resolution], ['RDF_DENSITY', density]]) {
        assert.deepEqual(Env.filter(line => line.startsWith(key + '=')), [key + '=' + value]);
      }
    }
  }
});

test('reject incomplete, noncanonical and mixed screen overrides and incompatible system images', async () => {
  for (const patch of [
    ...[false, null, 1, 'true'].map(customDisplay => ({ customDisplay })),
    ...[undefined, null, '382', 382.5, NaN, [382]].map(density => ({ density })),
    ...[undefined, null, ['970x2160'], '0970x2160', '970X2160', '970x2160 ', '970x2160.0', '970x2e3'].map(resolution => ({ resolution })),
    { model: 'phone-fhd', resolution: '1080x2400', density: 420 },
    { form: undefined }, { form: 'tv' }, { deviceType: 'wear' }, { deviceType: ['mobile'] }, { deviceType: undefined },
  ]) {
    const input = { ...custom, ...patch };
    assert.throws(() => validateProfile(input, ['rdf-emulator']));
    assert.throws(() => throughSocket(input));
  }
  for (const image of [{ Env: [] }, CONTRACT, { Labels: { ...mobileImage.Labels, 'remote-device-farm.contract': 'old' } },
    { Labels: { ...mobileImage.Labels, 'remote-device-farm.system-image': 'system-images;android-34;android-tv;x86_64' } }]) {
    await assert.rejects(create(validateProfile(custom, ['rdf-emulator']), image), /display/i);
  }
});

test('GPU on a contract image uses the node backend and the NVIDIA runtime', async () => {
  const body = await create({ gpuMode: 'nvidia', gpuBackend: 'cuda' });
  assert.ok(body.Env.includes('RDF_GPU=nvidia'));
  assert.equal(body.HostConfig.Runtime, 'nvidia');
  assert.ok(body.Env.some((value) => value.startsWith('NVIDIA_DRIVER_CAPABILITIES=')));
  const dri = await create({ gpuMode: 'nvidia', gpuBackend: 'gpu' }, CONTRACT, { driDevice: '/dev/dri/renderD128' });
  assert.ok(dri.Env.includes('RDF_GPU=dri'));
  assert.ok(dri.HostConfig.Devices.some((device) => device.PathOnHost === '/dev/dri/renderD128'));
});

test('images without the label keep the legacy launch path', async () => {
  const body = await create({}, { Env: [] });
  assert.ok(body.Env.some((value) => value.startsWith('EMULATOR_PARAMS=')));
  assert.ok(!body.Env.some(value => value.includes('-android-serialno')));
  assert.ok(!body.Env.some((value) => value.startsWith('RDF_')));
});

test('profiles carry device type and resolution to the agent, validated', () => {
  const base = { image: 'rdf-emulator:34-google_apis-x86_64', cpu: 4, memoryMb: 6144, diskGb: 8 };
  assert.deepEqual([validateProfile({ ...base, deviceType: 'tv', resolution: '1920x1080' }, ['rdf-emulator']).deviceType,
    validateProfile({ ...base, deviceType: 'tv', resolution: '1920x1080' }, ['rdf-emulator']).resolution], ['tv', '1920x1080']);
  assert.throws(() => validateProfile({ ...base, deviceType: 'fridge' }, ['rdf-emulator']), /device type/);
  assert.throws(() => validateProfile({ ...base, resolution: '1080 x 2400' }, ['rdf-emulator']), /resolution/);
});


test('farm headless launches disable SDK helper ADB without injecting any private key', async () => {
  const body = await create({}, CURRENT);
  assert(body.Env.includes(`RDF_EXTRA_ARGS=-android-serialno ${emulatorSerial('s')} -adb-path /bin/false`));
  assert(!body.Env.some(value => /PRIVATE.*KEY|BEGIN.*PRIVATE KEY/.test(value)));
  const generic = await create({}, { Env: [] });
  assert(!generic.Env.some(value => value.includes('-adb-path')), 'Other image entrypoints retain their declared launch behavior');
});

test('NVIDIA contract exposes video libraries without forcing VPX decoding or overwriting explicit settings', async () => {
  const flag = 'ANDROID_EMU_MEDIA_DECODER_CUDA_VPX';
  for (const backend of ['software', 'gpu', 'cuda']) for (const contract of [false, true]) {
    for (const profileSetting of [undefined, '0', '1']) for (const imageSetting of [undefined, '0', '1']) {
      const body = await create({
        gpuMode: backend === 'software' ? 'software' : 'nvidia',
        gpuBackend: backend === 'software' ? null : backend,
        containerEnv: profileSetting === undefined ? {} : { [flag]: profileSetting },
      }, { ...(contract ? CONTRACT : {}), Env: imageSetting === undefined ? [] : [flag + '=' + imageSetting] },
      { driDevice: '/dev/dri/renderD128' });
      const hardware = contract && backend === 'cuda';
      assert.deepEqual(body.Env.filter(v => v.startsWith(flag + '=')), profileSetting === undefined ? [] : [flag + '=' + profileSetting]);
      const caps = body.Env.filter(v => v.startsWith('NVIDIA_DRIVER_CAPABILITIES='));
      assert.equal(caps.length, Number(backend === 'cuda'));
      assert.equal(caps.some(v => v.split(',').includes('video')), hardware);
      assert.deepEqual(body.HostConfig.CapDrop, ['ALL']);
      assert.deepEqual(body.HostConfig.SecurityOpt, ['no-new-privileges:true']);
      assert.equal(body.HostConfig.Privileged, undefined);
      assert.equal(body.HostConfig.MemorySwap, body.HostConfig.Memory);
    }
  }
});
