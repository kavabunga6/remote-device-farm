import test from 'node:test';
import assert from 'node:assert/strict';
import { emulatorSerial } from './emulator-identity.mjs';
import { configureEmulatorRadios, emulatorRadios, RADIO_LABEL, RADIO_VERSION, validateRadioEnvironment } from './emulator-radios.mjs';
import { validateEmulatorParams } from './emulator-params.mjs';
import { validateProfile } from './config.mjs';

const image = { Config: { Labels: { 'remote-device-farm.contract': 'emulator-v1', [RADIO_LABEL]: RADIO_VERSION } } };

test('new synthetic radios are independent of session order and stable across retries and restores', () => {
  let state = 0x7d13a45b;
  const next = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0);
  const slots = new Map(), macs = new Set(), ports = new Set(), numbers = new Set();
  for (let step = 0; step < 10000; ++step) {
    const slot = step < 5 ? step : next() % 5;
    const replace = step < 5 || next() % 3 === 0;
    const serial = replace ? emulatorSerial('new-disk-' + step) : slots.get(slot).serial;
    const radios = emulatorRadios(serial);
    if (!replace) assert.deepEqual(radios, slots.get(slot).radios);
    else {
      assert.ok(!macs.has(radios.bluetooth));
      macs.add(radios.bluetooth);
      ports.add(radios.adbPort);
      numbers.add(radios.phone);
    }
    slots.set(slot, { serial, radios });
    assert.match(radios.bluetooth, /^06(:[0-9A-F]{2}){5}$/);
    assert.equal(parseInt(radios.bluetooth.slice(-2), 16) & 3, 2);
    assert.match(radios.phone, /^1555521[0-9]{4}$/);
    assert.ok(radios.adbPort >= 20001 && radios.adbPort <= 32767 && radios.adbPort % 2 === 1);
    const body = { Env: ['RDF_DEVICE=phone', 'RDF_EXTRA_ARGS=-adb-path /bin/false'] };
    configureEmulatorRadios(body, image, serial, { hasRadios: true, existing: !replace });
    assert.deepEqual(body.Env, ['RDF_DEVICE=phone', 'RDF_EXTRA_ARGS=-adb-path /bin/false',
      'RDF_RADIO_ADB_PORT=' + radios.adbPort, 'RDF_RADIO_BT=' + radios.bluetooth, 'RDF_RADIO_PHONE=' + radios.phone]);
    if (step === 4) assert.deepEqual([macs.size, ports.size, numbers.size], [5, 5, 5]);
  }
  // Both the Wi-Fi port and phone suffix have finite ranges, so repeats
  // across thousands of unrelated devices are normal.
  assert.ok(macs.size > 3000 && ports.size > 2200 && numbers.size > 2200);
});

test('legacy images, disks and caller-provided radio parameters cannot silently change the route', () => {
  const serial = emulatorSerial('one');
  for (const [metadata, key, disk] of [
    [{ Config: {} }, serial], [{ Config: { Labels: { [RADIO_LABEL]: RADIO_VERSION } } }, serial],
    [image, undefined], [image, serial, {}], [image, serial, { hasRadios: false }],
  ]) {
    const body = { Env: ['RDF_DEVICE=phone'] };
    configureEmulatorRadios(body, metadata, key, disk);
    assert.deepEqual(body.Env, ['RDF_DEVICE=phone']);
  }
  for (const value of ['', 5, null, ['RDF0123456789ABCDEF'], 'rdf0123456789abcdef', 'RDF0123456789ABCDEFX']) {
    assert.throws(() => emulatorRadios(value), /invalid_emulator_id/);
  }
  for (const key of ['RDF_RADIO_ADB_PORT', 'RDF_RADIO_BT', 'RDF_RADIO_PHONE']) {
    const override = [key + '=5555'];
    assert.throws(() => validateRadioEnvironment({ Env: override }, image), /invalid_emulator_id/);
    assert.throws(() => validateRadioEnvironment({ Env: [] }, { Config: { ...image.Config, Env: override } }),
      /invalid_emulator_id/);
    assert.throws(() => validateProfile({ image: 'registry.test/emu:1', cpu: 2, memoryMb: 4096,
      containerEnv: { [key]: '5555' } }, ['registry.test/']));
  }
  for (const flags of ['-phone-number 1234567890', '-ports 5556,5557', '-wifi-mac-address 06:00:00:00:00:01']) {
    assert.throws(() => validateEmulatorParams(flags));
  }
});
