import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync } from 'node:fs';
import { AdbClient } from './adb.mjs';
import { AppTransfers } from './app-transfer.mjs';
import { apkTransferError } from './apk-install.mjs';
import { zip } from './test-support/zip.mjs';

const apk = { name: 'Example (2).apk', contentBase64: Buffer.from('apk').toString('base64'), install: true };

test('direct APK upload recognizes either architecture failure on stdout or stderr without disclosing the path', async () => {
  for (const [status, channel, exitCode] of [
    ['INSTALL_FAILED_NO_MATCHING_ABIS', 'stderr', 1], ['INSTALL_FAILED_CPU_ABI_INCOMPATIBLE', 'stdout', 0],
  ]) {
    let path, launched = false;
    const adb = new AdbClient(async (cmd, argv) => {
      assert.equal(cmd, 'adb');
      assert.deepEqual(argv.slice(0, -1), ['-s', 'serial', 'install', '-r']);
      path = argv.at(-1);
      return { exitCode, [channel]: 'adb: failed to install ' + path + ': Failure [' + status + ': private detail]' };
    });
    await assert.rejects(adb.file('serial', apk, () => { launched = true; }), { code: 'apk_abi_mismatch', message: status });
    assert.equal(launched, false);
    assert.equal(existsSync(path), false);
  }
});

test('ZIP with multiple APKs maps the install-multiple failure and cleans the selected files', async () => {
  const entries = [{ name: 'base.apk', data: 'base' }, { name: 'config.arm64_v8a.apk', data: 'split' }];
  const contentBase64 = zip(entries).toString('base64');
  const calls = [];
  const adb = new AdbClient(async (cmd, argv) => {
    if (cmd === 'unzip') return { exitCode: 0, stdout: Buffer.from(entries.find(e => e.name === argv.at(-1)).data) };
    calls.push(argv);
    return { exitCode: 1, stderr: 'Failure [INSTALL_FAILED_NO_MATCHING_ABIS: /tmp/selected/base.apk]' };
  });
  await assert.rejects(adb.file('serial', { ...apk, name: 'demo.zip', contentBase64 }), {
    code: 'apk_abi_mismatch', message: 'INSTALL_FAILED_NO_MATCHING_ABIS',
  });
  assert.deepEqual(calls[0].slice(0, 4), ['-s', 'serial', 'install-multiple', '-r']);
  assert.equal(calls[0].slice(4).some(path => existsSync(path)), false);
});

test('app-finish reports Android install failures without leaking host paths', async () => {
  for (const code of ['apk_abi_mismatch', 'apk_install_failed']) {
    const transfers = new AppTransfers({ connect: async () => {}, run: async () => {
      if (code === 'apk_abi_mismatch') throw new Error('Failure [INSTALL_FAILED_CPU_ABI_INCOMPATIBLE: /tmp/private]');
      throw new Error('spawn failed /tmp/private');
    } });
    const { transferId } = await transfers.begin('session', { name: apk.name, size: 3 });
    const local = transfers.active.get(transferId).local;
    await transfers.chunk('session', { transferId, index: 0, contentBase64: apk.contentBase64 });
    await assert.rejects(transfers.finish('session', 'serial', { transferId }), error => error.code === code && !error.message.includes('private'));
    assert.equal(existsSync(local), false);
    assert.equal(transfers.active.size, 0);
  }
});

test('file and app-finish expose only the Android install codes and safe transfer diagnostics', () => {
  for (const code of ['apk_abi_mismatch', 'apk_install_failed']) {
    const error = Object.assign(new Error('adb stderr /tmp/private.apk'), { code });
    for (const action of ['file', 'app-finish']) {
      const result = apkTransferError(action, error);
      assert.equal(result.code, code);
      assert.doesNotMatch(result.error, /stderr|private/);
    }
    for (const action of ['app-begin', 'app-chunk', 'app-abort']) assert.deepEqual(apkTransferError(action, error), { error: 'File transfer failed' });
    for (const action of ['adb', 'start']) assert.equal(apkTransferError(action, error), null);
  }
  assert.deepEqual(apkTransferError('file', { code: 'ENOENT', message: 'open /tmp/private.apk' }), { error: 'File transfer failed' });
  assert.deepEqual(apkTransferError('app-finish', new Error('Checksum mismatch')), { error: 'Checksum mismatch' });
});

test('direct pushes and installations distinguish a full device from other adb errors', async () => {
  for (const install of [true, false]) {
    const adb = new AdbClient(async () => ({
      exitCode: 1, stderr: install ? 'Failure [INSTALL_FAILED_INSUFFICIENT_STORAGE: private data]' : 'remote write failed: No space left on device',
    }));
    await assert.rejects(adb.file('serial', { ...apk, install }), { code: 'upload_storage_full', message: 'upload_storage_full' });
  }
});
