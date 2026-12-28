import test from 'node:test';
import assert from 'node:assert/strict';
import { AdbClient, validateAdbArgv } from './adb.mjs';

test('rotation uses the emulator natural display axes for phones and landscape tablets', async () => {
  for (const [size, landscape, portrait] of [['1080x2400', '1', '0'], ['1920x1080', '0', '1']]) {
    const values = [];
    const adb = new AdbClient();
    adb.connect = async () => {};
    adb.run = async (_serial, args) => {
      if (args.includes('user_rotation')) values.push(args.at(-1));
      return { exitCode: 0, stdout: 'Physical size: ' + size, stderr: '' };
    };
    for (const orientation of ['landscape', 'portrait']) {
      assert.deepEqual(await adb.rotate('test', orientation, { emulator: true }), { orientation });
    }
    assert.deepEqual(values, [landscape, portrait]);
  }
});

test('manual rotation overrides an emulator launcher that requests portrait', async () => {
  const commands = [];
  const adb = new AdbClient();
  adb.connect = async () => {};
  adb.run = async (_serial, args) => {
    commands.push(args);
    const stdout = args.includes('help') ? '  user-rotation [free|lock]\n  fixed-to-user-rotation [enabled|disabled]' : 'Physical size: 1080x2400';
    return { exitCode: 0, stdout };
  };
  await adb.rotate('test', 'landscape', { emulator: true });
  assert.deepEqual(commands.slice(-2), [
    ['shell', 'wm', 'fixed-to-user-rotation', 'enabled'],
    ['shell', 'wm', 'user-rotation', 'lock', '1'],
  ]);
});

test('REST ADB commands cannot choose another serial or host file path', () => {
  assert.deepEqual(validateAdbArgv(['shell', 'getprop', 'ro.build.version.release']), ['shell', 'getprop', 'ro.build.version.release']);
  assert.throws(() => validateAdbArgv(['-s', 'other-device', 'shell', 'id']));
  assert.throws(() => validateAdbArgv(['push', '/etc/passwd', '/sdcard/passwd']));
  assert.throws(() => validateAdbArgv(['forward', 'tcp:5037', 'tcp:5037']));
});

test('ADB console permits scoped diagnostics but rejects host-level verbs and extra flags', () => {
  assert.deepEqual(validateAdbArgv(['devices']), ['devices']);
  assert.deepEqual(validateAdbArgv(['version']), ['version']);
  assert.deepEqual(validateAdbArgv(['logcat', '-d', '-t', '200']), ['logcat', '-d', '-t', '200']);
  assert.throws(() => validateAdbArgv(['devices', '-l']));
  assert.throws(() => validateAdbArgv(['version', '-s', 'other']));
  assert.throws(() => validateAdbArgv(['get-state', '-s', 'other']));
  for (const verb of ['connect', 'install', 'pull', 'push', 'forward', 'tcpip', 'kill-server']) {
    assert.throws(() => validateAdbArgv([verb]));
  }
});

test('devices and version return only the selected session and strip agent paths', async () => {
  const calls = [];
  const client = new AdbClient(async (_command, args) => {
    calls.push(args);
    if (args[0] === 'connect') return { stdout: 'connected to rdf-current:5555', stderr: '', exitCode: 0 };
    if (args[0] === 'devices') return {
      stdout: 'List of devices attached\nother:5555\tdevice\nrdf-current:5555\tdevice\n',
      stderr: '', exitCode: 0,
    };
    if (args[0] === 'version') return {
      stdout: 'Android Debug Bridge version 1.0.41\nVersion 36.0.2-14143358\nInstalled as /usr/bin/adb\nRunning on Linux\n',
      stderr: '', exitCode: 0,
    };
    throw new Error('Unexpected command');
  });
  const devices = await client.command('rdf-current:5555', ['devices']);
  assert.equal(devices.stdout, 'List of devices attached\nrdf-current:5555\tdevice\n');
  assert.equal(devices.stdout.includes('other:5555'), false);
  const version = await client.command('rdf-current:5555', ['version']);
  assert.equal(version.stdout, 'Android Debug Bridge version 1.0.41\nVersion 36.0.2-14143358\n');
  assert.equal(version.stdout.includes('/usr/bin'), false);
  assert.deepEqual(calls, [['connect', 'rdf-current:5555'], ['devices'], ['version']]);
});

test('reboot takes no arguments, so a phone cannot be sent to the bootloader or recovery', () => {
  assert.deepEqual(validateAdbArgv(['reboot']), ['reboot']);
  for (const mode of ['bootloader', 'recovery', 'sideload', 'fastboot']) assert.throws(() => validateAdbArgv(['reboot', mode]));
});

test('USB serials are never passed to adb connect, which only applies to network endpoints', async () => {
  const calls = [];
  const adb = new AdbClient(async (cmd, args) => { calls.push(args); return { exitCode: 1, stdout: 'failed to connect', stderr: '' }; });
  await adb.connect('R58M123ABC');
  assert.deepEqual(calls, []);
  await assert.rejects(Promise.race([adb.connect('rdf-abc:5555'), new Promise((_, reject) => setTimeout(() => reject(new Error('stalled')), 200))]), /stalled|not ready/);
  assert.deepEqual(calls[0], ['connect', 'rdf-abc:5555']);
});

test('ADB TV navigation preserves Android OK and Enter as distinct keycodes', async () => {
  const calls = []; const adb = new AdbClient(async (_command, args) => { calls.push(args); return { exitCode: 0, stdout: '', stderr: '' }; });
  for (const code of [19, 20, 21, 22, 23, 66]) await adb.input('tv-fixture', { kind: 'key', keyCode: code });
  assert.deepEqual(calls, [19, 20, 21, 22, 23, 66].map(code => ['-s', 'tv-fixture', 'shell', 'input', 'keyevent', String(code)]));
});

test('fallback text is one quoted device argument and failures never echo typed content', async () => {
  const adb = new AdbClient();
  let argv;
  adb.connect = async () => {};
  adb.run = async (_serial, args) => { argv = args; return { exitCode: 0 }; };
  const corpus = ["'two words'", 'https://example.test/?q=2&v=1', 'a "b"', 'Привет, мир!', ' '.repeat(1000)];
  let seed = 0x4adb;
  const symbols = Array.from("abc 12+'\"/?.;()-!&$@<>=,\\ЁЯ");
  for (let i = 1; i < 80; i++) {
    corpus.push(Array.from({ length: i }, () => {
      seed = Math.imul(seed, 1664525) + 1013904223 >>> 0;
      return symbols[seed % symbols.length];
    }).join(''));
  }
  for (const text of corpus) {
    await adb.input('mine', { kind: 'text', text });
    assert.equal(argv.length, 4);
    assert.deepEqual(argv.slice(0, 3), ['shell', 'input', 'text']);
    const word = argv[3];
    if (/^[A-Za-z0-9_.:/@%+=,-]+$/.test(word)) assert.equal(word, text.replaceAll(' ', '%s'));
    else {
      assert.ok(word.startsWith("'") && word.endsWith("'"));
      const parts = word.slice(1, -1).split("'\\''");
      assert.ok(parts.every(s => !s.includes("'")));
      assert.equal(parts.join("'"), text.replaceAll(' ', '%s'));
    }
  }
  adb.run = async () => ({ exitCode: 1, stderr: 'error includes my-private-text' });
  await assert.rejects(adb.input('mine', { kind: 'text', text: 'my-private-text' }),
    error => !error.message.includes('my-private-text'));
});
