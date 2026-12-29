import assert from 'node:assert/strict';
import test from 'node:test';
import { assignEmulatorIdentity, emulatorSerial } from './emulator-identity.mjs';
import { AdbClient } from './adb.mjs';
import { androidOps } from './providers/android-ops.mjs';
import { parseDeviceInfo } from './device-info.mjs';
import { validateEmulatorParams } from './emulator-params.mjs';

test('five fresh AVDs with identical profiles have stable, visibly synthetic serials over generated restart sequences', () => {
  let seed = 0x185d4542;
  const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  const known = new Map(), assigned = new Set();
  for (let step = 0; step < 4096; step++) {
    const index = step < 5 ? step : next() % 5;
    if (step < 5 || next() % 7 === 0) known.set(index, { id: 'disk-' + step });
    const target = known.get(index);
    const profile = { virtualDevice: { id: target.id } };
    const body = { Env: ['RDF_EXTRA_ARGS=-no-audio -adb-path /bin/false'] };
    const serial = assignEmulatorIdentity(body, 'session-' + step, profile, true, { hasIdentity: true });
    assert.match(serial, /^RDF[0-9A-F]{16}$/);
    assert.deepEqual(body.Env, [`RDF_EXTRA_ARGS=-android-serialno ${serial} -no-audio -adb-path /bin/false`]);
    if (target.serial) assert.equal(serial, target.serial);
    else {
      assert.ok(!assigned.has(serial));
      assigned.add(serial);
      target.serial = serial;
    }
    assert.equal(new Set([...known.values()].map(item => item.serial)).size, known.size);
  }
  assert.ok(assigned.size > 400);
});

test('temporary instances, restricted third-party flags, collisions and pre-upgrade disk behavior', () => {
  const values = new Set();
  for (let i = 0; i < 128; i++) {
    const body = { Env: ['CUSTOM=-gpu host'] };
    const serial = assignEmulatorIdentity(body, 'temp-' + i, { dockerOptions: {
      emulatorParamsEnv: 'CUSTOM', farmFlags: ['android-serialno'],
    } }, false);
    assert.match(body.Env[0], /^CUSTOM=-android-serialno RDF[0-9A-F]{16} -gpu host$/);
    values.add(serial);
  }
  assert.equal(values.size, 128);
  const legacy = { Env: ['RDF_EXTRA_ARGS=-adb-path /bin/false'] };
  const expected = structuredClone(legacy);
  assert.equal(assignEmulatorIdentity(legacy, 'lease', {}, true, { hasIdentity: false }), undefined);
  assert.deepEqual(legacy, expected);
  const custom = { Env: ['EMULATOR_PARAMS='] };
  assert.equal(assignEmulatorIdentity(custom, 'id', {}, false), undefined);
  assert.equal(assignEmulatorIdentity(custom, 'id', { dockerOptions: { farmFlags: [] } }, false), undefined);
  assert.equal(custom.Env[0], 'EMULATOR_PARAMS=');
  for (const Env of [[], ['RDF_EXTRA_ARGS=', 'RDF_EXTRA_ARGS='], ['RDF_EXTRA_ARGS=-android-serialno x']]) {
    assert.throws(() => assignEmulatorIdentity({ Env }, 'id', {}, true));
  }
  for (const key of ['', 'x'.repeat(129), null, 123]) assert.throws(() => emulatorSerial(key));
  assert.throws(() => validateEmulatorParams('-android-serialno user-supplied'));
});

test('device details show actual guest values, including a renamed device, never calculated substitutes', () => {
  const sample = '##props\n[ro.serialno]: [RDF0123456789ABCDEF]\n[ro.product.name]: [sdk_phone]\n';
  const info = parseDeviceInfo(sample + '##deviceName\n@QA Android 3\n');
  assert.equal(info.device.displayName, 'QA Android 3');
  assert.equal(info.device.name, 'sdk_phone');
  assert.equal(info.device.serial, 'RDF0123456789ABCDEF');
  for (const name of ['', '@null', '@', '@test\u0001']) {
    assert.equal(parseDeviceInfo('##deviceName\n' + name).device.displayName, undefined);
  }
  assert.equal(parseDeviceInfo('').device.serial, null);
});

test('the editable name is queried only by the emulator provider', async () => {
  const commands = [];
  const adb = new AdbClient();
  adb.connect = async () => {};
  adb.run = async (target, argv) => {
    commands.push({ target, argv });
    return { exitCode: 0, stdout: '##props\\n' };
  };
  for (const opts of [{}, { emulator: false }, { emulator: true }]) {
    const ops = androidOps({ adb, ...opts });
    const target = 'device-' + commands.length;
    await ops['device-info']({ serial: target });
    const { target: actual, argv } = commands.at(-1);
    assert.equal(actual, target);
    assert.equal(argv[0], 'shell');
    assert.equal(argv[1].includes('settings get global device_name'), Boolean(opts.emulator));
    assert.doesNotMatch(argv[1], /settings (put|delete)/);
  }
  assert.equal(commands.length, 3);
});
