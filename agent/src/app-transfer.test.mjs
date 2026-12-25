import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { AppTransfers, recoverUploadDirectories } from './app-transfer.mjs';
import { uploadTimeoutMs } from './android-upload.mjs';
import { apkTransferError } from './apk-install.mjs';

const fakeAdb = (calls, exitCode = 0) => ({
  connect: async () => {},
  run: async (serial, argv) => {
    calls.push({ serial, argv });
    return exitCode ? { exitCode, stderr: 'adb: failed to install /private/app.apk: Failure [INSTALL_FAILED_VERSION_DOWNGRADE]' }
      : { exitCode, stdout: 'Success' };
  },
});
const b64 = (text) => Buffer.from(text).toString('base64');

test('chunks are assembled, verified and installed, then the temp file is removed', async () => {
  const calls = [];
  const transfers = new AppTransfers(fakeAdb(calls));
  const sha256 = createHash('sha256').update('hello world').digest('hex');
  const { transferId } = await transfers.begin('s1', { name: 'a.apk', size: 11, sha256 });
  const local = transfers.active.get(transferId).local;
  await transfers.chunk('s1', { transferId, index: 0, contentBase64: b64('hello ') });
  assert.equal((await transfers.chunk('s1', { transferId, index: 1, contentBase64: b64('world') })).received, 11);
  const result = await transfers.finish('s1', 'emu:1', { transferId });
  assert.equal(result.installed, true);
  assert.deepEqual(calls[0].argv.slice(0, 2), ['install', '-r']);
  assert.equal(existsSync(local), false);
  assert.equal(transfers.active.size, 0);
});

test('bad input aborts the transfer and cleans up', async () => {
  const transfers = new AppTransfers(fakeAdb([]));
  await assert.rejects(transfers.begin('s1', { name: '../x.apk', size: 5 }));
  await assert.rejects(transfers.begin('s1', { name: 'x.txt', size: 5 }));
  await assert.rejects(transfers.begin('s1', { name: 'x.apk', size: 0 }));
  const { transferId } = await transfers.begin('s1', { name: 'x.apk', size: 4 });
  await assert.rejects(transfers.begin('s1', { name: 'y.apk', size: 4 }), /in progress/);
  await assert.rejects(transfers.chunk('s2', { transferId, index: 0, contentBase64: b64('ab') }), /Unknown/);
  await assert.rejects(transfers.chunk('s1', { transferId, index: 1, contentBase64: b64('ab') }), /order/);
  assert.equal(transfers.active.size, 0);
  const second = await transfers.begin('s1', { name: 'x.apk', size: 4 });
  await assert.rejects(transfers.chunk('s1', { transferId: second.transferId, index: 0, contentBase64: b64('abcde') }), /exceeds/);
  assert.equal(transfers.active.size, 0);
});

test('checksum mismatch, install failure and idle timeout clean up', async () => {
  const transfers = new AppTransfers(fakeAdb([], 1), { idleMs: 30 });
  let t = await transfers.begin('s1', { name: 'x.apk', size: 2, sha256: 'a'.repeat(64) });
  await transfers.chunk('s1', { transferId: t.transferId, index: 0, contentBase64: b64('ab') });
  await assert.rejects(transfers.finish('s1', 'e', { transferId: t.transferId }), /Checksum/);
  t = await transfers.begin('s1', { name: 'x.apk', size: 2 });
  await transfers.chunk('s1', { transferId: t.transferId, index: 0, contentBase64: b64('ab') });
  await assert.rejects(transfers.finish('s1', 'e', { transferId: t.transferId }),
    { code: 'apk_install_failed', message: 'INSTALL_FAILED_VERSION_DOWNGRADE' });
  t = await transfers.begin('s1', { name: 'x.apk', size: 2 });
  const local = transfers.active.get(t.transferId).local;
  // Timer firing starts async filesystem cleanup; wait for its completion under parallel load.
  const deadline = Date.now() + 5_000;
  while (existsSync(local) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(transfers.active.size, 0);
  assert.equal(existsSync(local), false);
});

test('concurrent begins and chunks cannot corrupt a session transfer', async () => {
  const transfers = new AppTransfers(fakeAdb([]));
  const first = transfers.begin('s1', { name: 'x.apk', size: 4 });
  await assert.rejects(transfers.begin('s1', { name: 'y.apk', size: 4 }), /in progress/);
  const { transferId } = await first;
  const writing = transfers.chunk('s1', { transferId, index: 0, contentBase64: b64('ab') });
  await assert.rejects(transfers.chunk('s1', { transferId, index: 0, contentBase64: b64('cd') }), /busy/);
  await writing;
  assert.equal((await transfers.chunk('s1', { transferId, index: 1, contentBase64: b64('cd') })).received, 4);
  await assert.rejects(transfers.abort('s2', transferId), /Unknown transfer/);
  await assert.rejects(transfers.finish('s2', 'emu:2', { transferId }), /Unknown transfer/);
  await transfers.abort('s1', transferId);
  assert.equal(transfers.active.size, 0);
});

test('ordinary files keep their exact names and selected mode, including APKs sent without installation', async () => {
  const calls = [];
  const adb = { connect: async () => {}, run: async (serial, argv, options) => {
    const local = argv[0] === 'push' ? argv[1] : argv[2];
    calls.push({ serial, argv, options, local, bytes: await readFile(local, 'utf8') });
    return { exitCode: 0, stdout: local + ': 1 file pushed.\nSuccess\n' };
  } };
  const transfers = new AppTransfers(adb);
  for (const [name, install] of [['Снимок (2) 🧩.jpg', false], ['Игра (2).apk', false], ['临时 (3).zip', false],
    ['Запуск (4).apk', true], ['Старый сервер (5).apk', undefined]]) {
    const begun = await transfers.begin('session', { name, size: 6, install });
    const expected = install ?? true;
    assert.equal(begun.install, expected);
    const { transferId } = begun;
    await transfers.chunk('session', { transferId, index: 0, contentBase64: b64('one') });
    await transfers.chunk('session', { transferId, index: 1, contentBase64: b64('two') });
    const before = calls.length;
    const result = await transfers.finish('session', 'usb', { transferId, install: !expected });
    assert.equal(calls.length, before + 1, 'one adb operation per admitted file');
    const call = calls.at(-1);
    assert.equal(call.serial, 'usb');
    assert.equal(path.basename(call.local), name);
    assert.equal(call.bytes, 'onetwo');
    assert.equal(existsSync(call.local), false);
    assert.equal(call.options.timeoutMs, 301000);
    assert.equal(result.installed, expected);
    assert.equal(call.argv[0], expected ? 'install' : 'push', 'finish cannot override the admitted mode');
    if (expected) {
      assert.deepEqual(call.argv, ['install', '-r', call.local]);
      assert.deepEqual(result, { installed: true, output: 'Success' });
    } else {
      assert.deepEqual(call.argv, ['push', call.local, '/sdcard/Download/' + name]);
      assert.deepEqual(result, { installed: false, output: '', path: '/sdcard/Download/' + name });
    }
  }
});

test('admission checks safe integers, filenames, installation mode and the transfer filesystem, with no total byte ceiling', async () => {
  const size = 5 * 1024 ** 3;
  const transfers = new AppTransfers(fakeAdb([]), { stat: async (directory, options) => {
    assert.equal(directory, transfers.tmpRoot);
    assert.equal(options.bigint, true);
    return { bsize: 4096n, bavail: BigInt(size / 4096) };
  } });
  const input = { name: 'Фильм (1).mkv', install: false, size };
  for (const invalid of [{ size: Number.MAX_SAFE_INTEGER + 1 }, { size: 0.5 }, { install: 'false' }, { install: null },
    { name: '../a' }, { name: '..\\a' }, { name: 'x\n' }, { name: 'Ж'.repeat(121) }, { name: '.' }]) {
    await assert.rejects(transfers.begin('one', { ...input, ...invalid }));
  }
  await assert.rejects(transfers.begin('one', { ...input, size: size + 1 }), { code: 'upload_storage_full' });
  const first = await transfers.begin('one', input);
  await transfers.abort('one', first.transferId);
  const apk = await transfers.begin('one', { name: 'Игра (2).apk', size, install: true });
  assert.equal(apk.install, true);
  await transfers.discardSession('one');
  assert.equal(transfers.active.size, 0);
  assert.equal(uploadTimeoutMs(size), 300000 + 5120000);
  assert.equal(uploadTimeoutMs(Number.MAX_SAFE_INTEGER), 2147483647);
});

test('parallel admissions reserve only the unwritten bytes and release them on abort', async () => {
  let free = 10n;
  const transfers = new AppTransfers(fakeAdb([]), { stat: async () => ({ bsize: 1n, bavail: free }) });
  const input = { name: 'photo.bin', install: false, size: 7 };
  const [first, second] = await Promise.allSettled([transfers.begin('a', input), transfers.begin('b', input)]);
  assert.equal(first.status, 'fulfilled');
  assert.equal(second.reason.code, 'upload_storage_full');
  await transfers.chunk('a', { transferId: first.value.transferId, index: 0, contentBase64: b64('abcd') });
  free = 6n;
  await assert.rejects(transfers.begin('b', { ...input, size: 4 }), { code: 'upload_storage_full' });
  const other = await transfers.begin('b', { ...input, size: 3 });
  await transfers.abort('a', first.value.transferId);
  await transfers.abort('b', other.transferId);
  const next = await transfers.begin('c', { ...input, size: 6 });
  await transfers.abort('c', next.transferId);
});

test('no space on the agent or Android device is safe to report and leaves no reservation or partial local file', async () => {
  const denied = () => { throw Object.assign(new Error('private /tmp/upload'), { code: 'ENOSPC' }); };
  const input = { name: 'file.apk', install: false, size: 3 };
  const full = { code: 'upload_storage_full', message: 'upload_storage_full' };
  const failed = new AppTransfers(fakeAdb([]), { stat: denied });
  await assert.rejects(failed.begin('a', input), full);
  assert.equal(failed.opening.size, 0);
  for (const stage of ['write', 'datasync', 'push', 'install']) {
    const transfers = new AppTransfers({ connect: async () => {}, run: async () => ({
      exitCode: 1, stderr: stage === 'install' ? 'Failure [INSTALL_FAILED_INSUFFICIENT_STORAGE: /tmp/private]' :
        "adb: remote couldn't create file /tmp/private: No space left on device",
    }) });
    const { transferId } = await transfers.begin('a', { ...input, install: stage === 'install' });
    const { handle, local } = transfers.active.get(transferId);
    if (stage === 'write' || stage === 'datasync') handle[stage] = denied;
    const write = transfers.chunk('a', { transferId, index: 0, contentBase64: b64('one') });
    if (stage === 'write') await assert.rejects(write, full);
    else {
      await write;
      await assert.rejects(transfers.finish('a', 'usb', { transferId }), full);
    }
    assert.equal(existsSync(local), false);
    assert.equal(transfers.active.size, 0);
  }
  for (const action of ['file', 'app-begin', 'app-chunk', 'app-finish']) {
    const reply = apkTransferError(action, { code: 'EDQUOT', message: 'private /tmp/upload' });
    assert.deepEqual(reply, { code: full.code, error: full.message });
  }
  assert.equal(apkTransferError('adb', full), null);
});

test('startup removes only private owned transfer directories inside the dedicated volume', async () => {
  const root = '/var/lib/rdf-transfers';
  const removed = [];
  const fs = {
    realpath: async value => value,
    readdir: async () => ['rdf-app-Xy1m42', 'other', 'rdf-app-short', 'rdf-app-1234567', 'rdf-app-abcdef',
      'rdf-app-AbCdEf', 'rdf-app-ABCDEF', 'rdf-app-123456', 'rdf-app-../abc'].map(name =>
      ({ name, isDirectory: () => name !== 'rdf-app-abcdef' })),
    lstat: async name => ({
      uid: name.endsWith('AbCdEf') ? 999 : 10001, mode: name.endsWith('ABCDEF') ? 0o755 : 0o700,
      isDirectory: () => !name.endsWith('123456'),
    }),
    rm: async (name, options) => removed.push([name, options]),
  };
  for (const path of [undefined, '/tmp', '/var/lib/custom', root + '/../rdf-transfers']) await recoverUploadDirectories(path, {});
  await recoverUploadDirectories(root, { ...fs, realpath: async () => '/tmp' });
  assert.equal(removed.length, 0);
  await recoverUploadDirectories(root, fs);
  assert.deepEqual(removed, [[root + '/rdf-app-Xy1m42', { recursive: true, force: true }]]);
});
