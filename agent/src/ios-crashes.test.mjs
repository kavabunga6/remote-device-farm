import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, writeFile, utimes, rm } from 'node:fs/promises';
import { collectLeaseCrashes, leaseCrash, symbolicate } from './ios-crashes.mjs';

const id = '818e7c7c-020a-4975-8df4-55b31ac1ef14';
const container = '/lab/Library/Developer/CoreSimulator/Devices/' + id + '/data/Containers/Bundle/Application/' + id + '/Example.app';
const apps = new Map([[id.toUpperCase(), { bundle: 'Example.app', executable: 'Example', bundleId: 'org.example.QA', installedAt: Date.UTC(2026, 10, 1) }]]);
const incident = { incident: id, bundleInfo: { CFBundleIdentifier: 'org.example.QA' }, captureTime: '2026-11-02 12:01:02.1234 +0300',
  procPath: container.replace('/lab', '/redacted') + '/Example', exception: { type: 'EXC_CRASH', signal: 'SIGABRT' },
  usedImages: [{ name: 'Example', uuid: id, arch: 'arm64', base: 4096 }], threads: [{ triggered: true, frames: [{ imageIndex: 0, imageOffset: 32 }] }] };
const parse = data => leaseCrash('{}\n' + JSON.stringify(data), apps);

test('IPS report belongs to the installed application container and current installation', () => {
  const report = parse(incident);
  assert.equal(report.frames[0].address, 4128);
  assert.equal(report.when, '2026-11-02T09:01:02.123Z');
  assert.equal(report.bundleId, 'org.example.QA');
  assert.ok(!JSON.stringify(report).includes('/redacted/'));
  assert.equal(parse({ ...incident, procPath: '/Applications/Example.app/Example' }), null);
  assert.equal(parse({ ...incident, procPath: incident.procPath.replace('/Application/' + id, '/Application/00000000-0000-0000-0000-000000000000') }), null);
  assert.equal(parse({ ...incident, captureTime: '2026-10-25 01:00:00 +0000' }), null);
  assert.equal(parse({ ...incident, bundleInfo: { CFBundleIdentifier: 'another.app' } }), null);
});

test('symbolication runs atos only on matching UUID and architecture, and passes the relocated addresses', async () => {
  const commands = [];
  const execute = async (_file, args) => {
    commands.push(args);
    return args[0] === 'dwarfdump' ? 'UUID: ' + id + ' (arm64) /tmp/Example\n' : 'Example.crash() (Example.swift:42)\n';
  };
  const report = await symbolicate(parse(incident), ['/tmp/Example'], execute, new AbortController().signal);
  assert.deepEqual(commands[1], ['atos', '-arch', 'arm64', '-o', '/tmp/Example', '-l', '0x1000', '0x1020']);
  assert.equal(report.resolved, 1);
  assert.match(report.frames[0].symbol, /Example.swift:42/);
  for (const [uuid, arch] of [[id, 'x86_64'], ['00000000-0000-0000-0000-000000000000','arm64']]) {
    const mismatch = await symbolicate(parse(incident), ['/tmp/Other'], async (_, args) => {
      assert.equal(args[0], 'dwarfdump'); return 'UUID: ' + uuid + ' (' + arch + ') Other\n';
    }, new AbortController().signal);
    assert.deepEqual([mismatch.matched, mismatch.resolved, mismatch.frames[0].symbol], [false, 0, '']);
  }
});

test('discovery returns a summary list then a scoped stack by incident ID', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rdf-ios-crashes-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'Example-2026-11-02.ips'), '{}\n' + JSON.stringify(incident));
  await writeFile(join(dir, 'Example-2026-11-03.ips'), JSON.stringify({ ...incident, procPath: '/Applications/Other.app/Example' }));
  const timestamp = new Date('2026-11-03T00:00:00Z');
  await utimes(join(dir, 'Example-2026-11-02.ips'), timestamp, timestamp);
  const signal = new AbortController().signal;
  const list = await collectLeaseCrashes(dir, apps, undefined, signal);
  assert.equal(list.length, 1); assert.equal(list[0].incident, id.toUpperCase()); assert.equal(list[0].frames, undefined);
  const [report] = await collectLeaseCrashes(dir, apps, id.toUpperCase(), signal);
  assert.equal(report.frames[0].address, 4128);
});

test('Xcode resolves a real dSYM function and source line using the reported load address', { skip: process.platform !== 'darwin' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rdf-ios-symbols-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const execute = async (file, args, options) => (await promisify(execFile)(file, args, options)).stdout;
  const source = join(dir, 'Fixture.c'), binary = join(dir, 'Fixture'), symbols = binary + '.dSYM';
  await writeFile(source, '__attribute__((noinline)) int diagnostic_marker(int n) { return n + 3; }\nint main(void) { return diagnostic_marker(2); }\n');
  // Keep the object file alive for dsymutil, just as an Xcode build does.
  const object = binary + '.o';
  await execute('/usr/bin/xcrun', ['clang', '-g', '-O0', '-c', source, '-o', object]);
  await execute('/usr/bin/xcrun', ['clang', object, '-o', binary]);
  await execute('/usr/bin/xcrun', ['dsymutil', binary, '-o', symbols]);
  const dwarf = join(symbols, 'Contents', 'Resources', 'DWARF', 'Fixture');
  const identity = await execute('/usr/bin/xcrun', ['dwarfdump', '--uuid', binary]);
  const [, imageUUID, arch] = /UUID:\s*([\da-f-]+)\s+\(([^)]+)\)/i.exec(identity);
  const names = await execute('/usr/bin/xcrun', ['nm', '-n', binary]);
  const addressOf = name => parseInt(new RegExp('^([a-f0-9]+)\\s+\\S\\s+' + name + '$', 'mi').exec(names)[1], 16);
  const offset = addressOf('_diagnostic_marker') - addressOf('__mh_execute_header');
  const base = 0x104000000;
  const report = await symbolicate({ frames: [{ uuid: imageUUID.toUpperCase(), arch, address: base + offset, base }] },
    [dwarf], execute, new AbortController().signal);
  assert.equal(report.resolved, 1);
  assert.match(report.frames[0].symbol, /diagnostic_marker.*Fixture\.c:1/);
});
