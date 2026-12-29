import test from 'node:test';
import assert from 'node:assert/strict';
import { emulatorSerial } from '../emulator-identity.mjs';
import { initializeEmulator } from './emulator-setup.mjs';

test('startup checks the actual guest serial and name without disclosing guest output', async () => {
  for (const existingDisk of [true, false]) for (const reusedContainer of [true, false]) {
    for (const serialMode of ['valid', 'missing', 'wrong', 'truncated', 'unavailable']) {
      for (const nameMode of ['valid', 'rejected', 'wrong', 'timeout']) {
        const serial = 'test:5555', androidSerial = emulatorSerial('new-disk');
        const logs = [], writes = [], reads = [];
        const adb = { run: async (target, argv, options) => {
          assert.equal(target, serial);
          assert.equal(options.expectedSerial, undefined);
          if (argv[1] === 'getprop') {
            if (serialMode === 'unavailable') throw new Error('confidential');
            const value = serialMode === 'wrong' ? 'confidential' : androidSerial;
            const key = serialMode === 'missing' ? 'ro.other' : 'ro.serialno';
            return { exitCode: 0, stdout: `[ro.build.version.sdk]: [37]\r\n[${key}]: [${value}]\r\n`,
              truncated: serialMode === 'truncated' };
          }
          if (argv[4] === 'get') {
            reads.push(argv.slice(4));
            if (nameMode === 'timeout') throw new Error('confidential');
            return { exitCode: 0, stdout: nameMode === 'wrong' ? 'confidential' : androidSerial + '\n' };
          }
          writes.push(argv.slice(4));
          return { exitCode: Number(argv[6] === 'device_name' && nameMode === 'rejected') };
        } };
        const details = await initializeEmulator(adb, ['keys'], 'new-lease',
          { serial, androidSerial, existingDisk, reusedContainer }, undefined, (...args) => logs.push(args));
        const fresh = !existingDisk && !reusedContainer;
        assert.equal(details.sdkLevel, serialMode === 'unavailable' ? null : 37);
        assert.equal(writes.length, fresh ? 3 : 0);
        if (fresh) assert.deepEqual(writes.at(-1), ['put', 'global', 'device_name', androidSerial]);
        assert.deepEqual(reads, fresh && nameMode !== 'rejected' ? [['get', 'global', 'device_name']] : []);
        assert.equal(logs.length, Number(serialMode !== 'valid') + Number(fresh && nameMode !== 'valid'));
        assert.equal(logs.some(([, message]) => message.includes('ro.serialno')), serialMode !== 'valid');
        assert.equal(logs.some(([, message]) => message.includes('device_name')), fresh && nameMode !== 'valid');
        for (const [code, , level] of logs) {
          assert.equal(level, 'warning');
          assert.equal(code, 'session.android_identity_unconfirmed');
        }
        assert.doesNotMatch(JSON.stringify({ logs, details }), /confidential|RDF|serialConfirmed/);
      }
    }
  }
});

test('cancellation while verifying the Android name drains the read instead of reporting readiness', async () => {
  const controller = new AbortController();
  const logs = [];
  let drain = false;
  const adb = { run: async (_, argv, { signal }) => {
    if (argv[4] === 'get') {
      controller.abort(new Error('cancelled'));
      await new Promise(resolve => setImmediate(resolve));
      drain = true;
      signal.throwIfAborted();
    }
    return { exitCode: 0 };
  } };
  await assert.rejects(initializeEmulator(adb, [], 'new-lease', { serial: 'adb:5555' },
    controller.signal, (...args) => logs.push(args)), /cancelled/);
  assert.equal(drain, true);
  assert.deepEqual(logs, []);
});
